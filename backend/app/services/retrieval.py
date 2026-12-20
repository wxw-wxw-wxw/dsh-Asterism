from datetime import timedelta
from itertools import chain, groupby, islice
from urllib.parse import quote

from pydantic import ValidationError
from sqlalchemy import and_, case, distinct, func, select

from app.models.engineering import EngineeringEvent, EventRecord
from app.models.event_usage import EventUsage
from app.models.memory import utc_now
from app.models.turn_search import TurnSearch
from app.schemas.engineering import EventSummary, TimelineActivity, TimelineEvent, TimelineResponse, as_utc, source_time
from app.schemas.retrieval import (
    EventSearchHit, EventSearchResponse, EventSourcePage, RetrievalTerms, SearchChannel, SearchQuery,
    SourceCursor, SourceExcerpt, TimelineQuery, TurnMatch, TurnSearchResponse, normalized,
)
from app.services.engineering import EngineeringNotFoundError, EngineeringService, EngineeringValidationError


SOURCE_SCAN_LIMIT = 12
SOURCE_PAGE_CHARS = 6000


def visible_text(events: list[dict]) -> str:
    """Search visible dialogue/tool evidence, excluding provider streams and native context injections."""
    parts = []
    for event in events:
        data = event["data"]
        if not isinstance(data, dict):
            continue
        if event["type"] == "tool/call":
            parts.extend(str(data[key]) for key in ("name", "arguments") if isinstance(data.get(key), str))
            continue
        if event["type"] == "user/message":
            source = data.get("source")
            if not isinstance(source, dict) or source.get("kind") != "user":
                continue
            message = data
        elif event["type"] in ("assistant/message", "tool/result"):
            message = data.get("message")
        else:
            continue
        if not isinstance(message, dict) or not isinstance(message.get("content"), list):
            continue
        parts.extend(block["text"] for block in message["content"] if isinstance(block, dict)
                     and block.get("type") == "text" and isinstance(block.get("text"), str))
    return "\n".join(parts)


def make_turn_search(project_id: str, event_id: str, session_id: str, events: list[dict], terms: RetrievalTerms | None):
    terms = terms or RetrievalTerms()
    times = [source_time(event) for event in events]
    return TurnSearch(project_id=project_id, event_id=event_id, session_id=session_id,
                      start_seq=events[0]["seq"], end_seq=events[-1]["seq"], keywords=terms.keywords,
                      aliases=terms.aliases, search_text=visible_text(events),
                      occurred_start_at=min(times), occurred_end_at=max(times))


def summary_text(event: EngineeringEvent) -> str:
    value = event.summary
    if value is None and event.working_summary:
        try:
            value = EventSummary.model_validate_json(event.working_summary).model_dump()
        except ValidationError:
            # The older manual draft API also accepts plain text and arbitrary JSON.
            return event.working_summary
    if not isinstance(value, dict):
        return ""
    labels = {"goal": "目标", "facts": "事实", "decisions": "用户决定", "suggestions": "建议",
              "hypotheses": "假设", "outcome": "结果", "outcome_detail": "结果说明", "next_steps": "下一步"}
    return "\n".join(f"{label}：{'；'.join(value[key]) if isinstance(value[key], list) else value[key]}"
                     for key, label in labels.items() if value.get(key))


def match_turn(row: TurnSearch, needle: str, channel: SearchChannel) -> tuple[dict[str, int], list[str]]:
    scores, matched = {}, []
    for field, exact, partial in (("keywords", 60, 40), ("aliases", 50, 30)):
        if channel not in ("all", field):
            continue
        for term in getattr(row, field):
            candidate = normalized(term)
            if needle in candidate:
                reason = field + ("_exact" if needle == candidate else "_partial")
                scores[reason] = exact if needle == candidate else partial
                if term not in matched:
                    matched.append(term)
    if channel in ("all", "text") and needle in normalized(row.search_text):
        scores["source_text"] = 10
    return scores, matched


def match_event(title: str, summary: str, needle: str, channel: SearchChannel) -> dict[str, int]:
    if channel not in ("all", "text"):
        return {}
    return {field: score for field, value, score in (("title", title, 20), ("summary", summary, 15))
            if needle in normalized(value)}


def matching_timeline_events(rows, needle: str, channel: SearchChannel):
    # Chronological event ordering keeps all joined turns of one event adjacent.
    for _, group in groupby(rows, key=lambda pair: pair[0].id):
        event, first_turn = next(group)
        if channel in ("all", "text") and match_event(event.title, summary_text(event), needle, channel):
            yield event
        elif any(turn is not None and match_turn(turn, needle, channel)[0]
                 for turn in chain((first_turn,), (turn for _, turn in group))):
            yield event


class RetrievalService:
    """Literal/alias retrieval for small local projects, with explicit scope before scanning."""

    def __init__(self, core: EngineeringService, *, library_scope: bool = False) -> None:
        self.core = core
        self.library_scope = library_scope
        self.repository = core.repository
        self.db = core.repository.session

    def turn(self, project_id: str, event_id: str, session_id: str, end_seq: int) -> TurnSearch:
        self.core.event(project_id, event_id, library_scope=self.library_scope)
        row = self.db.scalar(select(TurnSearch).where(
            TurnSearch.project_id == project_id, TurnSearch.event_id == event_id,
            TurnSearch.session_id == session_id, TurnSearch.end_seq == end_seq,
        ).execution_options(populate_existing=True))
        if row is None:
            raise EngineeringNotFoundError("Searchable turn was not found in this event.")
        return row

    def update_terms(self, project_id: str, event_id: str, session_id: str, end_seq: int, terms: RetrievalTerms):
        with self.repository.write():
            row = self.turn(project_id, event_id, session_id, end_seq)
            row.keywords, row.aliases = terms.keywords, terms.aliases
            row.updated_at = utc_now()
        return TurnSearchResponse.model_validate(row)

    def _turn_records(self, turn: TurnSearch):
        return select(EventRecord).where(
            EventRecord.project_id == turn.project_id, EventRecord.event_id == turn.event_id,
            EventRecord.dsh_session_id == turn.session_id,
            EventRecord.event_seq >= turn.start_seq, EventRecord.event_seq <= turn.end_seq,
        ).order_by(EventRecord.event_seq)

    def records(self, project_id: str, event_id: str, session_id: str, end_seq: int, limit: int, offset: int):
        turn = self.turn(project_id, event_id, session_id, end_seq)
        return list(self.db.scalars(self._turn_records(turn).offset(offset).limit(limit)))

    def source_anchor(self, turn: TurnSearch, clue: str) -> SourceCursor | None:
        """Resolve a literal in one visible record using original Unicode offsets."""
        query = self._turn_records(turn).with_only_columns(EventRecord.raw_event).execution_options(yield_per=1)
        with self.db.scalars(query) as records:
            for index, raw_event in enumerate(records):
                position = visible_text([raw_event]).find(clue)
                if position >= 0:
                    return SourceCursor(record_offset=index, text_offset=position)
        return None

    def source_page(self, project_id: str, event_id: str, cursor: SourceCursor) -> EventSourcePage:
        """Project archived dialogue for human review, including events that have been released."""
        rows = self.core.records(project_id, event_id, SOURCE_SCAN_LIMIT + 1, cursor.record_offset,
                                 library_scope=self.library_scope)
        if not rows and cursor.text_offset:
            raise EngineeringValidationError("Source continuation no longer resolves to a record.")
        remaining = SOURCE_PAGE_CHARS
        excerpts = []
        next_cursor = None
        for index, row in enumerate(rows[:SOURCE_SCAN_LIMIT]):
            offset = cursor.record_offset + index
            if not remaining:
                next_cursor = SourceCursor(record_offset=offset)
                break
            text = visible_text([row.raw_event])
            start = cursor.text_offset if index == 0 else 0
            if start and start >= len(text):
                raise EngineeringValidationError("Source text offset is outside the visible record.")
            if not text:
                continue
            end = min(start + remaining, len(text))
            excerpts.append(SourceExcerpt(record_id=row.id, session_id=row.dsh_session_id, event_seq=row.event_seq,
                event_type=row.raw_event["type"], occurred_at=row.occurred_at, text=text[start:end],
                text_offset=start, total_chars=len(text)))
            remaining -= end - start
            if end < len(text):
                next_cursor = SourceCursor(record_offset=offset, text_offset=end)
                break
        else:
            if len(rows) > SOURCE_SCAN_LIMIT:
                next_cursor = SourceCursor(record_offset=cursor.record_offset + SOURCE_SCAN_LIMIT)
        return EventSourcePage(project_id=project_id, event_id=event_id, records=excerpts, next=next_cursor)

    def timeline(self, project_id: str, query: TimelineQuery) -> TimelineResponse:
        project = self.core.library(project_id) if self.library_scope else self.core.project(project_id)
        statement = self.repository.event_statement(project_id, query.status, newest_first=query.order == "newest",
            from_time=as_utc(query.from_time) if query.from_time else None,
            until_time=as_utc(query.until_time) if query.until_time else None)
        if query.event_type is not None:
            statement = statement.where(EngineeringEvent.event_type == query.event_type)
        if query.retained is not None:
            statement = statement.where(EngineeringEvent.retained.is_(query.retained == "true"))
        if query.q is None:
            rows = list(self.db.scalars(statement.offset(query.offset).limit(query.limit + 1)))
        else:
            # Keep unindexed events available for title/summary lookup without manufacturing turn terms.
            statement = statement.add_columns(TurnSearch).outerjoin(TurnSearch, and_(
                TurnSearch.project_id == EngineeringEvent.project_id, TurnSearch.event_id == EngineeringEvent.id,
            ))
            with self.db.execute(statement.execution_options(yield_per=50)) as candidates:
                matches = matching_timeline_events(candidates, normalized(query.q), query.channel)
                rows = list(islice(matches, query.offset, query.offset + query.limit + 1))
        page = rows[:query.limit]
        response = TimelineResponse(project_id=project.id, project_name=project.name,
            events=[TimelineEvent.model_validate(row) for row in page],
            next_offset=query.offset + query.limit if len(rows) > query.limit else None)
        if query.activity:
            response.activity = self._timeline_activity(project_id, [row.id for row in page])
        return response

    def _timeline_activity(self, project_id: str, event_ids: list[str]) -> dict[str, TimelineActivity]:
        if not event_ids:
            return {}
        # Count UTC dates, so continuation pages and repeated reads on one date add no extra weight.
        today = utc_now().date()
        start = (today - timedelta(days=29)).isoformat()
        day = func.date(EventUsage.observed_at)
        recent = day.between(start, today.isoformat())
        rows = self.db.execute(select(EventUsage.event_id, func.max(EventUsage.observed_at),
            func.count(distinct(case((recent, day)))))
            .where(EventUsage.project_id == project_id, EventUsage.event_id.in_(event_ids),
                   EventUsage.kind.in_(("summary_read", "source_read")))
            .group_by(EventUsage.event_id))
        return {event_id: TimelineActivity(last_used_at=last_used, active_days_30d=days)
                for event_id, last_used, days in rows}

    def search(self, project_id: str, query: SearchQuery, *, source_base: str | None = None) -> EventSearchResponse:
        if self.library_scope:
            self.core.library(project_id)
        else:
            self.core.project(project_id)
        source_base = source_base or f"/projects/{quote(project_id, safe='')}"
        statement = select(EngineeringEvent, TurnSearch).join(TurnSearch, (
            (TurnSearch.project_id == EngineeringEvent.project_id) & (TurnSearch.event_id == EngineeringEvent.id)
        )).where(EngineeringEvent.project_id == project_id, TurnSearch.project_id == project_id)
        if query.event_id is not None:
            statement = statement.where(EngineeringEvent.id == str(query.event_id))
        if query.status != "all":
            statement = statement.where(EngineeringEvent.status == query.status)
        if query.phase != "all":
            statement = statement.where(EngineeringEvent.phase == query.phase)
        if query.event_type:
            statement = statement.where(EngineeringEvent.event_type == query.event_type)
        if query.after:
            statement = statement.where(TurnSearch.occurred_end_at >= as_utc(query.after))
        if query.before:
            statement = statement.where(TurnSearch.occurred_start_at <= as_utc(query.before))
        statement = statement.order_by(TurnSearch.occurred_end_at.desc(), TurnSearch.session_id, TurnSearch.end_seq)
        needle = normalized(query.q)
        grouped = {}
        for event, row in self.db.execute(statement.execution_options(yield_per=50)):
            scores, matched = match_turn(row, needle, query.channel)
            summary = summary_text(event)
            event_scores = match_event(event.title, summary, needle, query.channel) if query.event_id is None else {}
            if not scores and not event_scores:
                continue
            score = max([*scores.values(), *event_scores.values()])
            if event.id not in grouped:
                grouped[event.id] = {"event": event, "summary": summary, "score": score,
                                     "fields": set(), "count": 0, "matches": []}
            item = grouped[event.id]
            item["score"] = max(item["score"], score)
            item["fields"].update(event_scores)
            # Event-wide summaries cannot prove which individual turn contained a fact.
            if not scores:
                continue
            text = normalized(row.search_text)
            at = text.find(needle)
            begin = max(at - 60, 0)
            excerpt = ("…" if begin else "") + text[begin:begin + 240] + ("…" if len(text) > begin + 240 else "")
            path = f"{source_base}/events/{quote(event.id, safe='')}/turns/{quote(row.session_id, safe='')}/{row.end_seq}"
            hit = TurnMatch(session_id=row.session_id, start_seq=row.start_seq, end_seq=row.end_seq,
                           occurred_start_at=row.occurred_start_at, occurred_end_at=row.occurred_end_at,
                           matched_fields=sorted(scores), matched_terms=matched[:4], excerpt=excerpt,
                           metadata_path=path, records_path=path + "/records")
            item["count"] += 1
            item["matches"].append((max(scores.values()), as_utc(row.occurred_end_at).timestamp(), row.session_id, row.end_seq, hit))
            item["matches"].sort(key=lambda match: (-match[0], -match[1], match[2], match[3]))
            del item["matches"][3:]
        ordered = sorted(grouped.values(), key=lambda item: (
            -item["score"], -as_utc(item["event"].occurred_end_at or item["event"].created_at).timestamp(), item["event"].id,
        ))
        results = []
        for item in ordered[query.offset:query.offset + query.limit]:
            event = item["event"]
            preview = item["summary"][:600] + ("…" if len(item["summary"]) > 600 else "")
            results.append(EventSearchHit(event_id=event.id, title=event.title, event_type=event.event_type,
                phase=event.phase, status=event.status, occurred_start_at=event.occurred_start_at,
                occurred_end_at=event.occurred_end_at, summary_preview=preview, score=item["score"],
                matched_fields=sorted(item["fields"]),
                matched_turn_count=item["count"], matches=[match[-1] for match in item["matches"]]))
        return EventSearchResponse(project_id=project_id, query=query.q, total=len(ordered),
                                   limit=query.limit, offset=query.offset, events=results)
