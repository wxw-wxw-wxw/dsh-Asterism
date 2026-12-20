"""Conservative navigation filtering for ranked Knowledge results."""

import re


def page_navigation(passage: dict) -> bool:
    """Match only a complete Markdown import header with a recognizable navigation bar."""
    if passage["start_line"] != 1 or not passage["filename"].endswith(".md"):
        return False
    lines = [line.strip() for line in passage["text"].split("\n") if line.strip()]
    if len(lines) != 4:
        return False
    heading, source, title, bar = lines
    cells = [cell.strip() for cell in bar.removeprefix("|").removesuffix("|").split("|")]
    return (heading == "# " + passage["filename"][:-3] and re.fullmatch(r"Source: https?://\S+", source) is not None
            and title.startswith("|") and title.count("|") == 1 and bool(title[1:].strip())
            and bar.startswith("|") and len(cells) == 5 and cells[:2] == ["Prev", "Up"]
            and bool(cells[2]) and cells[3:] == ["Home", "Next"])


def omit_navigation_from_results(result: dict) -> dict:
    """Keep the ranked body and keep retrieval metadata consistent with retained citations."""
    original = result["matches"]
    matches = [hit for hit in original if not page_navigation(hit)]
    if len(matches) == len(original):
        return result
    filtered = {**result, "matches": matches}
    if (retrieval := result.get("retrieval")) is not None:
        if not matches:
            filtered["retrieval"] = {"mode": "empty"}
        elif (heading := retrieval.get("heading_citation_id")) and all(hit["citation_id"] != heading for hit in matches):
            filtered["retrieval"] = {key: value for key, value in retrieval.items() if key != "heading_citation_id"}
    return filtered
