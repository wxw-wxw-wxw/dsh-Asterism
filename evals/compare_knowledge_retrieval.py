"""Compare lexical searches and an optional cached encoder on isolated Knowledge documents."""

import argparse
from collections import Counter
from hashlib import sha256
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
from threading import Event
from uuid import uuid4


ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "backend"))

from fastapi.testclient import TestClient
from sqlalchemy import and_, create_engine, select
from sqlalchemy.orm import sessionmaker

from app.api.knowledge import KNOWLEDGE_PROMPT_PREFIX, source_view
from app.database import Base, configure_sqlite_foreign_keys, get_db
from app.main import app
from app.models.knowledge import KnowledgeChunk, KnowledgeDocument, KnowledgeVersion


FIXTURE = ROOT / "evals/cases/knowledge-retrieval-expanded.json"
CONFLICT_DISTRACTORS = ROOT / "evals/cases/knowledge-conflict-distractors.json"
CONFLICT_BASELINE = ROOT / "evals/results/asterism-knowledge-conflict-top2-2026-11-14.json"
CONFLICT_KEYWORD_CONTROL = ROOT / "evals/results/asterism-knowledge-conflict-tool-2026-11-14.json"
CONFLICT_REWRITE_TRIALS = 8
LIMIT = 3


def upload(client, filename, content, **parameters):
    response = client.post("/knowledge/documents", params={"filename": filename, **parameters},
                           content=content.encode(), headers={"Content-Type": "application/octet-stream"})
    response.raise_for_status()
    return response.json()


def seed(client, fixture):
    versions = {}
    for name, content in fixture["documents"].items():
        previous = fixture["old_versions"].get(name)
        source = fixture.get("source_labels", {}).get(name, {})
        if previous is None:
            document = upload(client, name, content, **source)
        else:
            old = upload(client, name, previous)
            document = upload(client, name, content, document_id=old["id"], expected_version=1, **source)
        versions[name] = document["current_version"]
    return versions


def project_hit(row):
    return {field: row[field] for field in ("filename", "section", "version", "chunk")}


def matching_rank(case, hits):
    if case["target"] is None:
        return None
    filename, section, fact = case["target"]
    return next((i for i, hit in enumerate(hits, 1) if hit["filename"] == filename and hit["section"] == section
                 and fact in hit["text"]), None)


def empty_success(output):
    return not output["matches"] and output.get("http_status", 200) == 200


def current_passages(session):
    active = select(KnowledgeDocument, KnowledgeVersion, KnowledgeChunk).join_from(KnowledgeChunk, KnowledgeVersion, and_(
        KnowledgeVersion.document_id == KnowledgeChunk.document_id, KnowledgeVersion.version == KnowledgeChunk.version,
    )).join_from(KnowledgeVersion, KnowledgeDocument, and_(KnowledgeDocument.id == KnowledgeVersion.document_id,
        KnowledgeDocument.current_version == KnowledgeVersion.version,
    )).order_by(KnowledgeVersion.filename, KnowledgeChunk.number)
    return [source_view(*row) for row in session.execute(active)]


def knowledge_encoder(snapshot, *, threads=None):
    from app.services.vector_embedding import FastEmbedEncoder

    return FastEmbedEncoder(model_name="BAAI/bge-small-zh-v1.5", revision=snapshot.name,
                            model_directory=snapshot, threads=threads)


def passage_matrix(encoder, texts):
    import numpy as np

    return np.asarray([encoder.space.unit_vector(encoder.embed_passage(text)) for text in texts], dtype=np.float32)


def rank_passages(encoder, passages, passage_vectors, text, limit=LIMIT):
    import numpy as np

    if not passages:
        return []
    query = np.asarray(encoder.space.unit_vector(encoder.embed_query(text)), dtype=np.float32)
    scores = passage_vectors @ query
    top = np.argsort(-scores, kind="stable")[:limit]
    return [{**passages[index], "cosine": round(float(scores[index]), 6)} for index in top]


def semantic_results(snapshot, passages, cases):
    encoder = knowledge_encoder(snapshot)
    passage_vectors = passage_matrix(encoder, (row["text"] for row in passages))

    def rank(text, limit=LIMIT):
        return rank_passages(encoder, passages, passage_vectors, text, limit)

    results = {case["id"]: rank(case["query"]) for case in cases}
    return {"model": "BAAI/bge-small-zh-v1.5", "revision": snapshot.name, "dimensions": passage_vectors.shape[1],
            "score_threshold": None}, results, rank


def summarize(rows):
    summary = {}
    for row in rows:
        for arm, result in row["arms"].items():
            totals = summary.setdefault(arm, {}).setdefault(row["group"], {"count": 0, "top1": 0, "top3": 0, "returned_any": 0})
            totals["count"] += 1
            totals["top1"] += result["rank"] == 1
            totals["top3"] += result["rank"] is not None
            totals["returned_any"] += bool(result["hits"])
            if result.get("http_status") == 422:
                totals["query_rejected"] = totals.get("query_rejected", 0) + 1
            if result.get("from_vector"):
                totals["vector_used"] = totals.get("vector_used", 0) + 1
                totals["vector_target"] = totals.get("vector_target", 0) + (result["rank"] is not None)
    return summary


def replay_agent_queries(evidence, cases, search, rank, verify_hit):
    """Replay the last emitted query only when all preceding lexical attempts were empty."""
    by_id = {case["id"]: case for case in cases}
    replay = []
    for observed in evidence["cases"]:
        case = by_id[observed["id"]]
        queries = [call["query"] for call in observed["searches"]]
        outputs = [search(query, True) for query in queries]
        if not outputs:
            raise ValueError(f"Missing recorded queries for {case['id']}")
        eligible = all(map(empty_success, outputs))
        # The last-query ranking also shows what a broader policy would have exposed.
        vector = rank(queries[-1])
        for hit in vector:
            verify_hit(hit)
        replay.append({"id": case["id"], "group": case["group"], "queries": queries,
            "lexical_matches": [len(output["matches"]) for output in outputs], "vector_eligible": eligible,
            "last_query_vector_rank": matching_rank(case, vector),
            "last_query_vector_hits": [project_hit(hit) | {"cosine": hit["cosine"]} for hit in vector]})
    return replay


def replay_paired_queries(evidence, cases, search, rank, verify_hit):
    """Use both observed Agent sequences, with identical queries for both retrieval policies."""
    by_id = {case["id"]: case for case in cases}
    queries = {}
    sequences = []
    origins_by_case = {}
    for observed in evidence["cases"]:
        case_id, origin = observed["id"], observed["arm"]
        case = by_id[case_id]
        recorded = observed["searches"]
        origins = origins_by_case.setdefault(case_id, set())
        if origin in origins or not observed["completed"] or not recorded or len(recorded) > evidence["maxToolSearches"]:
            raise ValueError(f"Invalid completed Agent sequence: {case_id}/{origin}")
        origins.add(origin)
        sequence_keys = []
        for call in recorded:
            query = call["query"]
            if not isinstance(query, str) or not query.strip() or call["status"] not in ("ok", "empty"):
                raise ValueError(f"Invalid recorded Knowledge search: {case_id}/{origin}")
            query_key = (case_id, query)
            sequence_keys.append(query_key)
            if query_key in queries:
                continue
            lexical = search(query, True)
            eligible = empty_success(lexical) and lexical.get("retrieval", {}).get("mode") == "empty"
            vector = rank(query, limit=1) if eligible else []
            for hit in lexical["matches"] + vector:
                verify_hit(hit)
            queries[query_key] = {
                "case_id": case_id, "query": query, "answerable": case["target"] is not None,
                "keyword_status": lexical.get("http_status", 200), "keyword_mode": lexical.get("retrieval", {}).get("mode"),
                "keyword_hits": [project_hit(hit) for hit in lexical["matches"]],
                "keyword_target_rank": matching_rank(case, lexical["matches"]),
                "vector_top1": project_hit(vector[0]) | {"cosine": vector[0]["cosine"]} if vector else None,
                "vector_has_target": matching_rank(case, vector) == 1,
            }
        sequence = [queries[query_key] for query_key in sequence_keys]
        keyword_first = next((i for i, row in enumerate(sequence, 1) if row["keyword_target_rank"]), None)
        fallback_first = next((i for i, row in enumerate(sequence, 1) if row["keyword_target_rank"] or row["vector_has_target"]), None)
        sequences.append({"case_id": case_id, "query_origin": origin, "answerable": case["target"] is not None,
                          "queries": [query for _, query in sequence_keys],
                          "keyword_first_target_step": keyword_first, "fallback_first_target_step": fallback_first,
                          "vector_candidates": sum(row["vector_top1"] is not None for row in sequence)})

    if not sequences or any(origins != {"lexical", "vector_top1"} for origins in origins_by_case.values()):
        raise ValueError("Expected both observed sequences for each replayed case.")

    answer_sequences = [row for row in sequences if row["answerable"]]
    no_answer_sequences = [row for row in sequences if not row["answerable"]]
    vector_queries = [row for row in queries.values() if row["vector_top1"] is not None]
    rescued = [row for row in answer_sequences if row["keyword_first_target_step"] is None
               and row["fallback_first_target_step"] is not None]
    earlier = [row for row in answer_sequences if row["keyword_first_target_step"] is not None
               and row["fallback_first_target_step"] < row["keyword_first_target_step"]]
    summary = {
        "unique_case_queries": len(queries), "search_steps_with_duplicates": sum(len(row["queries"]) for row in sequences),
        "vector_candidates": len(vector_queries), "vector_candidates_with_target": sum(row["vector_has_target"] for row in vector_queries),
        "vector_candidates_without_target_on_answerable_cases": sum(row["answerable"] and not row["vector_has_target"] for row in vector_queries),
        "vector_candidates_on_no_answer_cases": sum(not row["answerable"] for row in vector_queries),
        "answerable_sequences": len(answer_sequences),
        "keyword_sequences_with_target": sum(row["keyword_first_target_step"] is not None for row in answer_sequences),
        "fallback_sequences_with_target": sum(row["fallback_first_target_step"] is not None for row in answer_sequences),
        "rescued_sequences": [{"case_id": row["case_id"], "query_origin": row["query_origin"]} for row in rescued],
        "earlier_evidence_sequences": [{"case_id": row["case_id"], "query_origin": row["query_origin"]} for row in earlier],
        "no_answer_sequences": len(no_answer_sequences),
        "no_answer_sequences_with_vector_candidate": sum(row["vector_candidates"] > 0 for row in no_answer_sequences),
    }
    return {"summary": summary, "queries": list(queries.values()), "sequences": sequences}


def evaluate(fixture, directory, snapshot, evidence=None, paired=None, conflict_cases=None, conflict_rewrites=None,
             keyword_trial=None, production_vector_snapshot=None):
    engine = create_engine("sqlite:///" + (directory / "evaluation.db").as_posix(), connect_args={"check_same_thread": False})
    configure_sqlite_foreign_keys(engine)
    sessions = sessionmaker(bind=engine)
    Base.metadata.create_all(engine)

    def db():
        with sessions() as session:
            yield session

    app.dependency_overrides[get_db] = db
    prior_index = getattr(app.state, "knowledge_vectors", ("disabled", None))
    store = None
    try:
        # Leaving the app lifespan off keeps all vector workers and the production database out of this run.
        client = TestClient(app)
        versions = seed(client, fixture)
        session_id = str(uuid4())
        request = KNOWLEDGE_PROMPT_PREFIX + str(uuid4())[len(KNOWLEDGE_PROMPT_PREFIX):]
        client.put(f"/session-library-bindings/{session_id}", json={"workspace_root": str(directory),
                   "new_library_name": "Knowledge evaluation"}).raise_for_status()
        access = f"/knowledge/sessions/{session_id}/prompts/{request}"
        client.put(access).raise_for_status()
        with sessions() as session:
            passages = current_passages(session)
        for case in fixture["cases"]:
            if case["target"] and matching_rank(case, passages) is None:
                raise ValueError(f"Gold passage missing for {case['id']}")
        ranking_cases = [] if paired or conflict_cases else fixture["cases"]
        encoder, vectors, rank = semantic_results(snapshot, passages, ranking_cases) if snapshot else (None, {}, None)

        if production_vector_snapshot:
            from app.repositories.vector_index import ChromaEventIndex
            from app.services.knowledge_vector_cleanup import knowledge_vector_scope
            from app.services.knowledge_vector_search import KnowledgeVectorSearch
            from app.services.vector_store import bind_vector_store

            store = ChromaEventIndex(directory / "chroma")
            with sessions() as session:
                bind_vector_store(session, store)
                scope = knowledge_vector_scope(session, store)
            production_index = KnowledgeVectorSearch(knowledge_encoder(production_vector_snapshot, threads=1), store, scope)
            index_stop = Event()
            while production_index.fill(sessions, index_stop):
                pass
            app.state.knowledge_vectors = ("indexing", production_index)
            status = client.get("/knowledge/vector-status").json()
            assert status == {"status": "ready", "indexed_chunks": len(passages), "current_chunks": len(passages)}

        def search(query, fallback, *, mode="keyword", source=None, language_hints=False, required_terms=None,
                   go_context=None):
            response = client.get(access + "/search", params={"q": query, "fallback": fallback, "mode": mode,
                                                                "language_hints": language_hints, **(source or {}),
                                                                **({"go_context": go_context} if go_context is not None else {}),
                                                                **({"required_term": required_terms} if required_terms else {})})
            if response.status_code == 422 and response.json().get("detail") == "Enter at most 12 space-separated search terms.":
                return {"matches": [], "http_status": 422}
            response.raise_for_status()
            return response.json()

        rows = []
        checked = set()

        def verify_hit(hit):
            assert hit["is_current"] and versions[hit["filename"]] == hit["version"]
            if hit["citation_id"] not in checked:
                citation = client.get(f"/knowledge/sources/{hit['document_id']}/{hit['version']}/{hit['chunk']}")
                citation.raise_for_status()
                assert citation.json() == {key: value for key, value in hit.items() if key != "cosine"}
                checked.add(hit["citation_id"])

        if keyword_trial:
            result = keyword_trial(passages, search, verify_hit)
            return {"current_passages": len(passages), "unique_citations_verified": len(checked), **result}

        if paired:
            result = replay_paired_queries(paired, fixture["cases"], search, rank, verify_hit)
            return {"current_passages": len(passages), "unique_citations_verified": len(checked), "encoder": encoder, **result}

        if conflict_cases:
            result = (measure_conflict_rewrites(conflict_cases, conflict_rewrites, search, verify_hit) if conflict_rewrites
                      else measure_conflict_coverage(conflict_cases, len(passages), search, rank, verify_hit))
            return {"current_passages": len(passages), "unique_citations_verified": len(checked), "encoder": encoder, **result}

        for case in fixture["cases"]:
            attempts = {"raw_exact": search(case["query"], False), "raw_fallback": search(case["query"], True),
                        "edited_exact": search(case["terms"], False), "edited_fallback": search(case["terms"], True)}
            if snapshot:
                attempts["local_vector"] = {"matches": vectors[case["id"]]}
                lexical = attempts["raw_fallback"]
                attempts["vector_if_raw_empty"] = ({"matches": vectors[case["id"]], "from_vector": True}
                                                   if empty_success(lexical) else lexical)
            arm_results = {}
            for arm, output in attempts.items():
                hits = output["matches"]
                for hit in hits:
                    verify_hit(hit)
                arm_results[arm] = {"rank": matching_rank(case, hits), "hits": [project_hit(hit) | (
                    {"cosine": hit["cosine"]} if "cosine" in hit else {}) for hit in hits]}
                if "retrieval" in output:
                    arm_results[arm]["retrieval"] = output["retrieval"]
                if "http_status" in output:
                    arm_results[arm]["http_status"] = output["http_status"]
                if output.get("from_vector"):
                    arm_results[arm]["from_vector"] = True
            rows.append({"id": case["id"], "group": case["group"], "arms": arm_results})
        replay = replay_agent_queries(evidence, fixture["cases"], search, rank, verify_hit) if evidence else []
        return {"current_passages": len(passages), "unique_citations_verified": len(checked), "encoder": encoder,
                "summary": summarize(rows), "cases": rows, "agent_replay": replay}
    finally:
        if production_vector_snapshot:
            app.state.knowledge_vectors = prior_index
        if store is not None:
            store.close()
        if "client" in locals():
            client.close()
        app.dependency_overrides.pop(get_db, None)
        engine.dispose()


def measure_conflict_coverage(cases, passage_count, search, rank, verify_hit):
    """Measure exact clause coverage separately from the keyword-first tool policy."""
    rows = []
    for case in cases:
        lexical = search(case["searchQuery"], True)
        uses_fallback = empty_success(lexical) and lexical.get("retrieval", {}).get("mode") == "empty"
        ranked = rank(case["searchQuery"], limit=passage_count)
        target_ranks = [
            matching_rank({"target": (target["filename"], target["section"], target["expectedQuote"])}, ranked)
            for target in case["passages"]
        ]
        if any(position is None for position in target_ranks):
            raise ValueError(f"Missing current clause for {case['id']}")
        for hit in lexical["matches"] + ranked[:max(5, max(target_ranks))]:
            verify_hit(hit)
        targets = [project_hit(ranked[position - 1]) | {"rank": position, "cosine": ranked[position - 1]["cosine"]}
                   for position in target_ranks]
        coverage = {}
        for k in (1, 2, 3, 5):
            delivered = ranked[:k] if uses_fallback else lexical["matches"]
            covered = sum(matching_rank({"target": (
                target["filename"], target["section"], target["expectedQuote"],
            )}, delivered) is not None for target in case["passages"])
            coverage[str(k)] = {"delivered": len(delivered), "clauses": covered,
                                "other_passages": len(delivered) - covered,
                                "passage_text_bytes": sum(len(hit["text"].encode()) for hit in delivered)}
        rows.append({"id": case["questionId"], "query": case["searchQuery"],
                     "keyword_status": lexical.get("http_status", 200), "keyword_mode": lexical.get("retrieval", {}).get("mode"),
                     "keyword_hits": [project_hit(hit) for hit in lexical["matches"]], "fallback_used": uses_fallback,
                     "target_ranks": targets, "vector_top5": [project_hit(hit) | {"cosine": hit["cosine"]} for hit in ranked[:5]],
                     "tool_policy": coverage})
    summary = {}
    for k in ("1", "2", "3", "5"):
        summary[k] = {"fully_covered_cases": sum(row["tool_policy"][k]["clauses"] == 2 for row in rows),
                      **{key: sum(row["tool_policy"][k][key] for row in rows)
                         for key in ("delivered", "clauses", "other_passages", "passage_text_bytes")}}
    return {"fallback_queries": sum(row["fallback_used"] for row in rows), "coverage_by_top_k": summary, "cases": rows}


def measure_conflict_rewrites(cases, shared_queries, search, verify_hit):
    # Freeze one question-derived rewrite per case, without searching by a value or filename.
    question_terms = {
        "equal-authority": "员工离职 生产账号 吊销",
        "different-scope": "生产环境 同步作业 首次重试",
        "explicit-priority": "支付网关 普通附件 上传上限",
    }
    rows = []
    for case in cases:
        question_id = case["questionId"]
        original = search(case["searchQuery"], True)
        if not empty_success(original) or original.get("retrieval", {}).get("mode") != "empty":
            raise ValueError(f"Original paraphrase did not reach the rewrite trigger: {question_id}")
        targets = [{"target": (hit["filename"], hit["section"], hit["expectedQuote"])} for hit in case["passages"]]
        rewrites = {}
        for arm, query in (("shared_topic", shared_queries[question_id]), ("question_terms", question_terms[question_id])):
            result = search(query, True)
            hits = result["matches"]
            for hit in hits:
                verify_hit(hit)
            target_ranks = [matching_rank(target, hits) for target in targets]
            rewrites[arm] = {
                "query": query, "http_status": result.get("http_status", 200), "retrieval": result.get("retrieval"),
                "hits": [project_hit(hit) | {"text": hit["text"]} for hit in hits],
                "targets": [project_hit(target) | {"rank": position}
                            for target, position in zip(case["passages"], target_ranks, strict=True)],
                "coverage": {
                    str(k): {"target_clauses": sum(position is not None and position <= k for position in target_ranks),
                             "delivered": min(len(hits), k)}
                    for k in (2, 3)
                },
            }
        rows.append({"id": question_id, "question": case["question"], "original_query": case["searchQuery"],
                     "original_keyword_mode": original["retrieval"]["mode"], "rewrites": rewrites})
    summary = {}
    for arm in ("shared_topic", "question_terms"):
        summary[arm] = {}
        for k in ("2", "3"):
            counts = [row["rewrites"][arm]["coverage"][k] for row in rows]
            summary[arm][k] = {
                "both_clauses": sum(item["target_clauses"] == 2 for item in counts),
                "target_clauses": sum(item["target_clauses"] for item in counts),
                "other_passages": sum(item["delivered"] - item["target_clauses"] for item in counts),
            }
    return {"summary": summary, "cases": rows}


def conflict_corpora(background):
    baseline_bytes = CONFLICT_BASELINE.read_bytes()
    baseline = json.loads(baseline_bytes)
    extra_bytes = CONFLICT_DISTRACTORS.read_bytes()
    distractors = json.loads(extra_bytes)["documents"]
    cases = baseline["cases"]
    if (baseline["state"] != "complete" or not baseline["synthetic"]
            or baseline["evidence"]["fallbackTopK"] != 2 or len(cases) != 3
            or any(not row["completed"] or len(row["passages"]) != 2 for row in cases)):
        raise ValueError("Expected the three completed synthetic conflict Top-2 cases.")
    clauses = {hit["filename"]: hit["text"] for case in cases for hit in case["passages"]}
    all_names = Counter([*clauses, *distractors, *background["documents"]])
    if len(clauses) != 6 or any(count != 1 for count in all_names.values()):
        raise ValueError("Each clause and distractor must have a distinct document name.")
    corpora = [
        ("clauses_only", clauses, {}),
        ("with_same_topic", clauses | distractors, {}),
        ("with_background", clauses | distractors | background["documents"], background["old_versions"]),
    ]
    provenance = {"baseline_sha256": sha256(baseline_bytes).hexdigest(), "distractors_sha256": sha256(extra_bytes).hexdigest()}
    return baseline, corpora, provenance


def stress_conflict_retrieval(directory, snapshot, background, *, rewrite=False):
    baseline, corpora, provenance = conflict_corpora(background)
    cases = baseline["cases"]
    if rewrite:
        control_bytes = CONFLICT_KEYWORD_CONTROL.read_bytes()
        control = json.loads(control_bytes)
        if control["state"] != "complete" or control["evidence"]["fixtureSha256"] != baseline["evidence"]["fixtureSha256"]:
            raise ValueError("The archived keyword control uses a different conflict fixture.")
        queries = {row["questionId"]: row["searchQuery"] for row in control["cases"] if row["arm"] == "lexical" and row["completed"]}
        if queries.keys() != {case["questionId"] for case in cases}:
            raise ValueError("Missing archived shared terms for the conflict cases.")
        name, documents, old_versions = corpora[-1]
        fixture = {"documents": documents, "old_versions": old_versions, "cases": []}
        # The real keyword route uses generated document IDs to break ties.
        trials = []
        for trial in range(CONFLICT_REWRITE_TRIALS):
            isolated = directory / str(trial)
            isolated.mkdir()
            trials.append(evaluate(fixture, isolated, None, conflict_cases=cases, conflict_rewrites=queries))
        measured = trials[0]
        arm_summary = {}
        for arm in measured["summary"]:
            arm_summary[arm] = {}
            for k in measured["summary"][arm]:
                metrics = arm_summary[arm][k] = {}
                for metric in measured["summary"][arm][k]:
                    values = [trial["summary"][arm][k][metric] for trial in trials]
                    metrics[metric] = {"min": min(values), "max": max(values)}
        orderings = [
            {case["id"]: {arm: [project_hit(hit) for hit in result["hits"]] for arm, result in case["rewrites"].items()}
             for case in trial["cases"]}
            for trial in trials
        ]
        return {**provenance, "keyword_control_sha256": sha256(control_bytes).hexdigest(), "corpus": name,
                "documents": len(documents), "current_passages": measured["current_passages"],
                "reimports": len(trials), "summary": arm_summary, "cases": measured["cases"], "trial_orderings": orderings}

    results = {}
    for name, documents, old_versions in corpora:
        isolated = directory / name
        isolated.mkdir()
        fixture = {"documents": documents, "old_versions": old_versions, "cases": []}
        results[name] = {"documents": len(documents), **evaluate(fixture, isolated, snapshot, conflict_cases=cases)}

    sanity = results["clauses_only"]
    if sanity["current_passages"] != 6 or sanity["fallback_queries"] != 3:
        raise ValueError("The archived six-clause baseline could not be reproduced.")
    for replay, case in zip(sanity["cases"], cases, strict=True):
        projected = [project_hit(hit) | {"cosine": hit["cosine"]} for hit in case["toolProbe"]["candidates"]]
        for actual, expected in zip(replay["vector_top5"][:2], projected, strict=True):
            if project_hit(actual) != project_hit(expected) or abs(actual["cosine"] - expected["cosine"]) > 0.000001:
                raise ValueError(f"Original Top-2 ranking drift for {case['id']}.")
    return {**provenance, "corpora": results}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--snapshot", type=Path, help="Existing BGE snapshot. No download or network inference.")
    replay = parser.add_mutually_exclusive_group()
    replay.add_argument("--replay", type=Path, help="Archived Agent report for the same frozen fixture.")
    replay.add_argument("--paired-replay", type=Path, help="Archived autonomous vector experiment. Compare both policies on every recorded query.")
    replay.add_argument("--conflict-stress", action="store_true", help="Repeat the conflict queries with additional distractor documents.")
    replay.add_argument("--conflict-rewrite", action="store_true", help="Measure frozen keyword rewrites on the largest conflict corpus.")
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    data = FIXTURE.read_bytes()
    digest = sha256(data).hexdigest()
    evidence = paired = None
    if args.replay:
        if not args.snapshot:
            parser.error("--replay requires --snapshot")
        evidence = json.loads(args.replay.read_bytes())
        if evidence.get("state") != "complete" or evidence.get("fixtureSha256") != digest:
            parser.error("--replay requires a complete archived run using this exact fixture")
    if args.paired_replay:
        if not args.snapshot:
            parser.error("--paired-replay requires --snapshot")
        data_bytes = args.paired_replay.read_bytes()
        paired = json.loads(data_bytes)
        if (paired.get("state") != "complete" or paired.get("queryPolicy") != "agent-selected"
                or paired.get("evidence", {}).get("fixtureSha256") != digest or not paired.get("synthetic")):
            parser.error("--paired-replay requires a complete synthetic autonomous run using this exact fixture")
    if args.conflict_stress and not args.snapshot:
        parser.error("--conflict-stress requires --snapshot")
    with TemporaryDirectory() as directory:
        fixture = json.loads(data)
        results = (stress_conflict_retrieval(Path(directory), args.snapshot, fixture, rewrite=args.conflict_rewrite)
                   if args.conflict_stress or args.conflict_rewrite
                   else evaluate(fixture, Path(directory), args.snapshot, evidence, paired))
    report = {"fixture_sha256": digest, "synthetic": True, "external_calls": 0, **results}
    if args.replay:
        report["replay_source"] = {"file": args.replay.name, "sha256": sha256(args.replay.read_bytes()).hexdigest()}
    if args.paired_replay:
        report["replay_source"] = {"file": args.paired_replay.name, "sha256": sha256(data_bytes).hexdigest()}
    if args.output:
        args.output.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    if args.conflict_stress:
        print(json.dumps({name: {key: value for key, value in corpus.items() if key != "cases"}
                          for name, corpus in report["corpora"].items()}, ensure_ascii=False, indent=2))
    else:
        print(json.dumps({key: value for key, value in report.items()
                          if key not in ("cases", "agent_replay", "queries", "sequences", "trial_orderings")},
                         ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
