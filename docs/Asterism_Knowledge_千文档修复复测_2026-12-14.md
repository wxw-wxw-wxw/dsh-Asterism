# Asterism Knowledge · 千文档两层检索修复与复测

2026-12-14 · DeepSeek Flash · 1,000 份资料 · 1,543 个片段 · 12 题

**最新插件和原生 DSH 都答对 11/12，有完整证据的正确回答都为 9/10。** 在两者都完成且用量齐全的 11 题上，插件少用了 38.3% 的总 Token。原生仍多读到一条关键事实。两组在同一道跨文档题上超时。

## 质量

| 同一题集 | 原生 A | 原插件 B0 | 修正必含词 B1 | 再修正文档内定位 B2 |
|---|---:|---:|---:|---:|
| 按题答对，含两道无答案题 | 11/12 | 10/12 | 10/12 | 11/12 |
| 有答案题答对 | 9/10 | 8/10 | 8/10 | 9/10 |
| 答对且所有事实都有实际收到的原文及有效引用 | 9/10 | 7/10 | 8/10 | 9/10 |
| 无答案题没有编造实际值 | 2/2 | 2/2 | 2/2 | 2/2 |
| 第一批候选包含所有目标文件 | — | 6/10 | 8/10 | 8/10 |
| 合并至多两批候选后包含所有目标文件 | — | 9/10 | 10/10 | 10/10 |
| 进入后续模型请求的目标事实 | 15/15 | 12/15 | 14/15 | 14/15 |
| 收齐所有事实的有答案题 | 10/10 | 7/10 | 9/10 | 9/10 |
| 模型请求 / 工具调用 | 92 / 155 | 78 / 131 | 64 / 106 | 64 / 99 |
| 工具返回 `invalid_arguments` 次数 | — | 3 | 5 | 0 |
| 超时题 | f-x02 | f-x02 | f-x08 | f-x02 |
| 12 题已回执总 Token 下限 | 1,513,507 | 1,225,848 | 911,570 | 897,552 |

按[原始对照](Asterism_Knowledge_千文档插件开关对照_2026-12-13.md)保留的题目、资料哈希、事实锚点、提示和评分规则。原生组仅限冻结目录中的 glob、grep、read。插件组显式选中 Knowledge，每题独立 DSH 会话，最多两次选文档，每次至多五份，文档内可以继续查读。B2 共 24 次选文档均使用就绪的向量索引。工具正文中的参数错误与传输失败分开统计。

B1 和 B2 各新跑整组 12 题，使用校验过原始记录哈希和提示的同一份 A，保留 A 的超时。三轮分别计分，不拼接最佳答案。每轮各有一次末次请求缺用量，按原实验 75 秒超时计失败，不设额外回答 Token 上限。人工审阅核对指定结论及引用，不评估所有补充解释。样本已用于调试，且千份文件中有 950 份短 API 说明，结论仅适用于本轮。没有证明效果稳定持平或适用于千本长书。

## Token 与耗时

A、B0、B2 同时完整的 11 题均只排除 f-x02。计入已完成但答错的题。耗时从发出问题到会话结束，不含初次建库。

| 11 题 | A | B0 | B2 |
|---|---:|---:|---:|
| 总 Token | 1,231,496 | 919,894 | 760,173 |
| 缓存读取 | 1,017,472 | 728,320 | 583,424 |
| 未缓存输入 | 168,573 | 145,672 | 135,729 |
| 输出 | 45,451 | 45,902 | 41,020 |
| 单题耗时中位数 | 19.91 秒 | 13.94 秒 | 16.16 秒 |

B2 比 A 少 471,323 Token，其中 434,048 来自缓存读取。未缓存输入减少 19.5%，耗时中位数降低 18.8%。与 B0 比总 Token 低 17.4%，耗时中位数增加 2.22 秒。不同调用时间、缓存状态和模型路径会影响结果，总 Token 降幅不能当作账单降幅。

若同时比较四组，必须再排除 B1 超时的 f-x08。以下各列均为同样的 10 题。

| 10 题 | A | B0 | B1 | B2 |
|---|---:|---:|---:|---:|
| 总 Token | 1,038,542 | 835,159 | 568,436 | 592,286 |
| 缓存读取 | 854,656 | 671,616 | 418,304 | 440,448 |
| 未缓存输入 | 144,879 | 129,706 | 120,819 | 118,905 |
| 输出 | 39,007 | 33,837 | 29,313 | 32,933 |
| 模型请求 / 工具调用 | 70 / 118 | 58 / 94 | 44 / 70 | 46 / 70 |
| 单题耗时中位数 | 19.85 秒 | 13.78 秒 | 12.66 秒 | 15.59 秒 |

B2 在这 10 题上比 B1 多用 4.2% Token。第二项修复解决了参数拒绝，暂时看不到独立的成本优势。

## 修复与失败定位

1. **模型猜测的必含词会挡住原文。** B0 将「停车费」「过路费」等猜词作为硬条件，挡住了写着「停车收据」「高速通行费」的原文。B1 核对当前提问，只接受明确要求的字面词。固定五次历史查询，能沿候选读到相关事实的次数从 1 变为 5，仅 2 次在默认最佳位置直接命中。B1、B2 的报销题都引用了正确的第 3 行，`sync.Pool` 题也都读到并引用了第 893 行。规则只识别有限中英文表达，模型省略参数时不会主动补齐。
2. **文档内查询曾被工具拒绝。** B2 允许 `locate` 带新线索，在选定修订和原过滤条件内重新按词项排序。`grep` 允许把查询串原样重复成唯一必含词。回放 B1 的五次被拒调用，三个定位都命中依据，两个宽泛的查词只恢复了执行，未直接命中。B2 实测没有参数拒绝，f-x08 从超时变为正确引用两处证据。但这次 f-x08 没调用带线索的定位，也没重复填词，无法将答对完全归因于参数修复。
3. **剩余失败在文档内续读。** f-x02 同时问 PostgreSQL 序列化失败与 Go 事务取消。B2 的首批就含两份目标文件，新线索定位使 Go 第 1249 行进入模型。查 `40001` 命中 PostgreSQL 第 259 行。模型在同一批并行调用中从片段 22 开读、查 `retry`，后者只返回前三处和 `next_chunk=21`。随后模型从片段 25 往下读，未使用续读位置。离线对同一修订执行 `grep(query="retry", start_chunk=21)`，只返回片段 21（第 253–254 行），含重试及丢弃已回滚读取结果的依据。此离线命中未计入实测。原生 A 收到两处证据后也超时。

**下一步只建议**离线验证在查词结果里明确提示「还有命中」并提供同一文档、同一查询的续读参数，观察能否减少漏读。保留现有排序、候选数、向量模型和版本限制。

## 变更与复核

| 路径 | 变更及原因 |
|---|---|
| `experiments/dsh-local/plugins/memory-tools/src/index.ts` | 原先直接传递模型猜测的必含词，现在按用户提问校验，说明带线索定位的用法。 |
| `experiments/dsh-local/plugins/memory-tools/src/client.ts` | 原先拒绝所有额外查词参数和定位线索，现在仅兼容等值重复项，按原候选转发新线索。 |
| `backend/app/api/knowledge.py`、`backend/app/services/knowledge_documents.py` | 原先只能读原始最佳位置。新增可选定位词，复用关键词排序，保留原模式，拒绝混用游标、字面查词或指定位置。 |
| `backend/tests/test_knowledge_documents.py`、`experiments/dsh-local/plugins/memory-tools/test/tools.test.mjs` | 补充过滤、修订、定位顺序、无命中和工具入参回归。 |
| `experiments/dsh-local/evals/knowledge-large-ab.mjs` | 新增只重跑插件的模式，避免重复支付原生组费用。 |
| `evals/replay_knowledge_literals.py`、`evals/replay_knowledge_navigation.py` | 新增两份固定请求的离线回放，区分候选可读与实际命中。 |
| [Knowledge 使用说明](Asterism_Knowledge文档库.md)、本文 | 同步用法，保存分轮结果与复测限制。 |

新增可核对的结果文件如下。原始会话与评测库只在本机隔离目录。未删除文件，未修改存储结构、架构基线、正式库或依赖清单。

- B1 固定回放（本地 `evals/results/asterism-knowledge-literals-2026-12-13-replay.json`） · 逐题判定（本地 `evals/results/asterism-knowledge-literals-2026-12-13-review.json`） · 分数与用量（本地 `evals/results/asterism-knowledge-literals-2026-12-13.json`）
- B2 固定回放（本地 `evals/results/asterism-knowledge-navigation-2026-12-14-replay.json`） · [逐题判定](../evals/results/asterism-knowledge-navigation-2026-12-14-review.json) · [分数与用量](../evals/results/asterism-knowledge-navigation-2026-12-14.json)

从仓库根目录运行以下各单行命令，无需新增模型调用。当前环境加载本地 Chroma 依赖后的 Knowledge 后端测试 58 项通过，memory-tools 目录下 58 项通过。后端有既有 Starlette 弃用警告。

```powershell
$env:PYTHONPATH="$PWD/backend/.venv/Lib/site-packages;$PWD/experiments/dsh-local/.state/em014-b/venv/Lib/site-packages"; $env:HF_HUB_OFFLINE="1"; $env:ANONYMIZED_TELEMETRY="FALSE"; Push-Location backend; try { .venv/Scripts/python.exe -X utf8 -m pytest -q tests -k knowledge -rs } finally { Pop-Location }
```

```powershell
node --test --test-reporter=spec "experiments/dsh-local/plugins/memory-tools/test/*.test.mjs"
```

在保留本地原始会话和冻结目录的机器上，可重新评分。输出文件必须尚不存在。

```powershell
backend/.venv/Scripts/python.exe -X utf8 evals/score_knowledge_large_ab.py experiments/dsh-local/.state/large-ab-dec14-navigation/report.json evals/results/asterism-knowledge-navigation-2026-12-14-review.json experiments/dsh-local/.state/large-ab-dec14-navigation/recheck.json
```
