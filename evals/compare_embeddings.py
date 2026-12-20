"""Compare embeddings using only the synthetic events and queries in this file."""

import argparse
import json
import os
from pathlib import Path
from time import perf_counter

import numpy as np


LOCAL = "BAAI/bge-small-zh-v1.5"
REMOTE = "BAAI/bge-m3"
EVENTS = {
    "cache": "缓存穿透排查。非法 ID 反复回源，增加空值缓存。空键查询。",
    "tenant": "CSV 导出串租户。导出查询缺失 tenant_id 条件。",
    "webhook": "Webhook 幂等修复。按 event_id 约束重复处理。重放去重。",
    "expiry": "缓存批量过期。热点商品在同一时间重建缓存，加入过期时间抖动。",
    "format": "CSV 导出格式调整。补齐表头，修复 Excel 打开后的中文乱码。",
    "callback": "支付通知漏发。服务收到请求后返回 500，修改重试间隔。",
    "migration": "租户表迁移。旧客户和新客户分批迁移数据库，保留备份。",
    "build": "构建链故障。锁定 Python 版本，修复构建依赖解析。",
}
QUERIES = {
    "上次大量不存在的键请求打满数据库那次": "cache",
    "商家把下载表格发给别人以后才发现里面是另一家的订单": "tenant",
    "第三方把同一个通知投了两遍导致业务动作也执行了两遍": "webhook",
    "限流实验只在进行中的记录": None,
    "不存在的图片解码故障": None,
}


def measure(documents, queries):
    documents = np.asarray(documents, dtype=np.float32)
    queries = np.asarray(queries, dtype=np.float32)
    distances = (queries / np.linalg.norm(queries, axis=1, keepdims=True)) @ (
        documents / np.linalg.norm(documents, axis=1, keepdims=True)).T
    results = []
    for (query, target), scores in zip(QUERIES.items(), distances, strict=True):
        top = np.argsort(-scores)[:3]
        results.append({"query": query, "target": target,
                        "top": [{"event": list(EVENTS)[i], "cosine": round(float(scores[i]), 5)} for i in top]})
    return {"rows": results, "dimensions": documents.shape[1], "positive_top_1": sum(
        row["top"][0]["event"] == row["target"] for row in results if row["target"]), "positive_top_3": sum(
        any(hit["event"] == row["target"] for hit in row["top"]) for row in results if row["target"])}


def run_local(cache):
    from fastembed import TextEmbedding

    start = perf_counter()
    model = TextEmbedding(model_name=LOCAL, cache_dir=str(cache), threads=1)
    load = perf_counter() - start
    start = perf_counter()
    documents = list(model.passage_embed(EVENTS.values()))
    queries = list(model.query_embed(QUERIES))
    return {"model": LOCAL, "setup_seconds": load, "embedding_seconds": perf_counter() - start,
            "cache_bytes": sum(path.stat().st_size for path in cache.rglob("*") if path.is_file() and not path.is_symlink()),
            **measure(documents, queries)}


def run_remote():
    import requests

    key = os.environ.get("SILICONFLOW_API_KEY")
    if not key:
        return {"model": REMOTE, "state": "no_api_key"}
    start = perf_counter()
    inputs = [*EVENTS.values(), *QUERIES]
    response = requests.post("https://api.siliconflow.cn/v1/embeddings",
                             headers={"Authorization": f"Bearer {key}"},
                             json={"model": REMOTE, "input": inputs}, timeout=(5, 30), allow_redirects=False)
    if response.status_code != 200:
        return {"model": REMOTE, "state": "http_error", "http_status": response.status_code}
    rows = sorted(response.json()["data"], key=lambda row: row["index"])
    if [row["index"] for row in rows] != list(range(len(inputs))):
        raise ValueError("Unexpected response indexes")
    embeddings = [row["embedding"] for row in rows]
    return {"model": REMOTE, "batch_seconds": perf_counter() - start,
            **measure(embeddings[:len(EVENTS)], embeddings[len(EVENTS):])}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("cache", type=Path)
    parser.add_argument("--remote", action="store_true", help="Send only this fixed synthetic fixture to SiliconFlow")
    args = parser.parse_args()
    result = {"synthetic": True, "local": run_local(args.cache)}
    if args.remote:
        result["remote"] = run_remote()
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
