import os
import re
from urllib.parse import urlsplit

import httpx

from app.config import BACKEND_ROOT


RERANK_MODEL = "qwen3-rerank"
RERANK_ENV_FILE = BACKEND_ROOT / ".env.rerank"
_RERANK_PATH = "/services/rerank/text-rerank/text-rerank"
_OFFICIAL_HOST = re.compile(r"(?:(?:cn-hongkong\.)?dashscope(?:-intl|-us)?|[a-z0-9-]+\.[a-z0-9-]+\.maas)\.aliyuncs\.com")
_KEYS = ("DASHSCOPE_API_KEY", "DASHSCOPE_HTTP_BASE_URL", "MEMORYHUB_RERANK_MIN_SCORE")


class RerankUnavailable(Exception):
    """A body-free error safe for the local API boundary."""


def _settings() -> dict[str, str]:
    """Read the three local assignments without executing or exporting the file."""
    values = {}
    try:
        lines = RERANK_ENV_FILE.read_text(encoding="utf-8-sig").splitlines()
    except FileNotFoundError:
        lines = []
    except (OSError, UnicodeError):
        raise RerankUnavailable from None
    for line in lines:
        key, separator, value = line.partition("=")
        key = key.strip()
        if separator and key in _KEYS:
            value = value.strip()
            if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
                value = value[1:-1]
            values[key] = value
    return {key: os.getenv(key, values.get(key, "")).strip() for key in _KEYS}


class DashScopeReranker:
    def __init__(self, url: str, key: str, cutoff: float) -> None:
        self.url, self.key, self.cutoff = url, key, cutoff

    @classmethod
    def from_environment(cls, *, for_calibration: bool = False) -> "DashScopeReranker":
        values = _settings()
        key = values["DASHSCOPE_API_KEY"]
        base = values["DASHSCOPE_HTTP_BASE_URL"].rstrip("/")
        try:
            cutoff = 0.0 if for_calibration else float(values["MEMORYHUB_RERANK_MIN_SCORE"])
            parts = urlsplit(base)
            if (not key or (not for_calibration and not 0 < cutoff <= 1) or parts.scheme != "https"
                or _OFFICIAL_HOST.fullmatch(parts.hostname or "") is None
                or parts.username is not None or parts.port not in (None, 443)
                or parts.path != "/api/v1" or parts.query or parts.fragment):
                raise ValueError
        except ValueError:
            raise RerankUnavailable from None
        return cls(base + _RERANK_PATH, key, cutoff)

    def rank(self, query: str, documents: list[str]) -> list[tuple[int, float]]:
        if not documents:
            return []
        try:
            response = httpx.post(self.url, headers={"Authorization": f"Bearer {self.key}"}, json={
                "model": RERANK_MODEL,
                "input": {"query": query, "documents": documents},
                "parameters": {"top_n": len(documents), "return_documents": False},
            }, timeout=3.0, follow_redirects=False)
            response.raise_for_status()
            payload = response.json()
            if not isinstance(payload, dict) or payload.get("code"):
                raise ValueError
            results = payload["output"]["results"]
            if not isinstance(results, list) or len(results) != len(documents):
                raise ValueError
            scores = {}
            for result in results:
                index, score = result["index"], result["relevance_score"]
                if (type(index) is not int or not 0 <= index < len(documents) or index in scores
                    or type(score) not in (int, float) or not 0 <= score <= 1):
                    raise ValueError
                scores[index] = float(score)
        except (httpx.HTTPError, KeyError, TypeError, ValueError):
            raise RerankUnavailable from None
        # The provider score is relative. The local cutoff is an empirically chosen filter.
        return sorted(((i, score) for i, score in scores.items() if score >= self.cutoff),
                      key=lambda row: (-row[1], row[0]))
