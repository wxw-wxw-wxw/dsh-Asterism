"""Fixed EM-014-A queries for the existing literal retrieval channels."""

from tests.test_engineering import project
from tests.test_retrieval import close, lookup, turn, url


# A semantic target is the expected historical episode. The literal expectation
# is fixed separately so known gaps remain visible when measuring a new channel.
CASES = [
    ("literal", "缓存穿透", "keywords", "cache", ["cache"]),
    ("literal", "tenant_id", "keywords", "tenant", ["tenant"]),
    ("literal", "event_id", "keywords", "webhook", ["webhook"]),
    ("alias", "空键查询", "all", "cache", ["cache"]),
    ("alias", "重放去重", "all", "webhook", ["webhook"]),
    ("paraphrase", "上次大量不存在的键请求打满数据库那次", "all", "cache", []),
    ("paraphrase", "商家把下载表格发给别人以后才发现里面是另一家的订单", "all", "tenant", []),
    ("paraphrase", "第三方把同一个通知投了两遍导致业务动作也执行了两遍", "all", "webhook", []),
    ("negative", "限流实验只在进行中的记录", "all", None, []),
    ("negative", "不存在的图片解码故障", "all", None, []),
]


def test_fixed_literal_baseline(client, tmp_path):
    owner = project(client, tmp_path)
    foreign = project(client, tmp_path, "foreign")

    def archive(scope, session, title, text, keywords, aliases=(), sealed=True):
        _, receipt = turn(client, scope, session=session, title=title, text=text,
                          keywords=list(keywords), aliases=list(aliases))
        if sealed:
            close(client, scope, receipt, session)
        return receipt["event_id"]

    ids = {
        "cache": archive(owner, "cache", "缓存穿透排查", "非法 ID 反复回源，增加空值缓存。", ["缓存穿透"], ["空键查询"]),
        "tenant": archive(owner, "tenant", "CSV 导出串租户", "导出查询缺失 tenant_id 条件。", ["tenant_id"]),
        "webhook": archive(owner, "webhook", "Webhook 幂等修复", "按 event_id 约束重复处理。", ["event_id"], ["重放去重"]),
    }
    archive(foreign, "foreign-cache", "别的项目的缓存穿透", "同样回源到数据库。", ["缓存穿透"], ["空键查询"])
    retired = archive(owner, "retired-cache", "已退出的旧缓存穿透方案", "本地旧版本。", ["缓存穿透"], ["空键查询"])
    assert client.post(url(owner, retired) + "/release").status_code == 200
    archive(owner, "unfinished", "限流实验只在进行中的记录", "草稿。", ["限流实验只在进行中的记录"], sealed=False)

    labels = {event_id: label for label, event_id in ids.items()}
    metrics = {}
    for group, query, channel, target, expected in CASES:
        hits = lookup(client, owner, query, channel=channel, status="active", phase="sealed", limit=3)["events"]
        actual = [labels.get(hit["event_id"], "out-of-scope") for hit in hits]
        assert actual == expected, query
        passed, total = metrics.get(group, (0, 0))
        metrics[group] = (passed + (target in actual if target else not actual), total + 1)
    print("EM-014-A", metrics)
