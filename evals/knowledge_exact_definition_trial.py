"""Local A/B backend for reserving one Knowledge result for an exact definition."""

from collections import defaultdict
from functools import wraps
import json
from os import environ
from pathlib import Path
from runpy import run_path
from threading import Lock

from app.api import knowledge
from app.main import app as app
from compare_knowledge_retrieval import current_passages
from replay_knowledge_exact_definition import catalog, choose_definition, key, reserve


def definition_endpoint(targets, emit, prior=None):
    """Apply the experimental selector to explicitly enrolled prompts after ordinary retrieval."""
    seen = defaultdict(set)
    lock = Lock()

    @wraps(knowledge.search_for_prompt)
    def search(**params):
        result = knowledge.search_for_prompt(**params)
        request_id = str(params["request_id"])
        target = targets.get(request_id)
        if not target or target["sessionId"] != str(params["session_id"]) or params["mode"] != "keyword":
            return result
        if (result.get("source_scope", {}).get("status") == "missing"
                or result["retrieval"].get("heading_citation_id") or params["required_term"]):
            return result
        session = params["service"].repository.session
        knowledge.prompt_access(params["session_id"], params["request_id"], params["service"], params["response"])
        selector = target.get("selector", "current")
        build_catalog, select = (prior["catalog"], prior["choose_definition"]) if selector == "prior" else (
            catalog, choose_definition)
        names, syntax = build_catalog(current_passages(session))
        args = {"query": params["q"], "source_product": params["source_product"], "source_release": params["source_release"]}
        candidate = select(target["question"], args, params["mode"], names, syntax, "clause", target["releases"])
        hits = result["matches"]
        with lock:
            selected = reserve(hits, candidate, seen[request_id])
            seen[request_id].update(key(hit) for hit in selected)
        if selected is hits:
            return result
        if args["source_release"]:
            assert (candidate["source_product"], candidate["source_release"]) == (args["source_product"], args["source_release"])
        retrieval = result["retrieval"]
        if retrieval["mode"] == "empty":
            retrieval = {"mode": "exact"} if candidate["source_product"] == "postgresql" else {
                "mode": "api_heading", "heading_citation_id": candidate["citation_id"],
            }
        emit({"requestId": request_id, "query": params["q"], "selector": selector, "filename": candidate["filename"],
              "sourceRelease": candidate["source_release"], "citationId": candidate["citation_id"],
              "dropped": [hit["citation_id"] for hit in hits if hit not in selected]})
        return {**result, "matches": selected, "retrieval": retrieval}

    return search


def install_definition_trial(targets, emit, prior=None):
    route, = [route for route in knowledge.router.routes if getattr(route, "name", None) == "search_for_prompt"]
    endpoint = definition_endpoint(targets, emit, prior)
    route.endpoint = route.dependant.call = endpoint


if target_path := environ.get("ASTERISM_EXACT_DEFINITION_TARGETS"):
    prior_path = environ.get("ASTERISM_EXACT_DEFINITION_PRIOR")
    install_definition_trial(json.loads(Path(target_path).read_bytes()),
                             lambda event: print("knowledge-exact-definition " + json.dumps(event), flush=True),
                             run_path(prior_path) if prior_path else None)
