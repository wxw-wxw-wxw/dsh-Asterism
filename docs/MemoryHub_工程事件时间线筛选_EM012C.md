# EM-012-C 工程事件时间线筛选

## What Changed

DSH 时间线可按关键词、检索别名、文本和发生日期筛选。检索和日期可独立使用，也可与状态组合。筛选后从第一页开始，结果仍按所选时间方向排列。返回详情前的列表时保留筛选。

## Files Changed

| 文件 | 原有行为 → 新行为 |
| --- | --- |
| `backend/app/api/engineering.py`、`backend/app/schemas/retrieval.py` | 时间线只接受状态、排序和分页 → 增加可选检索词、通道及带时区日期边界。 |
| `backend/app/repositories/engineering.py`、`backend/app/services/{engineering,retrieval}.py` | 时间线直接分页 → 查询先按事件时间约束，再复用现有文字匹配，按事件去重后分页。Agent 搜索沿用原有命中轮次、分数和时间规则。 |
| `experiments/dsh-local/plugins/service-bridge/src/{client,timeline}.ts` | 浏览器和 Host 只处理列表排序与状态 → 增加检索表单、本地日期转换及允许转发的参数。 |
| `backend/tests/test_engineering_timeline.py`、`experiments/dsh-local/plugins/service-bridge/test/bridge.test.mjs` | 增加项目隔离、事件去重、通道、时间边界及参数拒绝回归。 |
| `backend/README.md`、`experiments/dsh-local/plugins/service-bridge/README.md`、`docs/MemoryHub_工程记忆分阶段实施方案_v0.1.md`、本文 | 记录入口、匹配范围与分页语义。 |

## Why

人回顾事件时通常在找某段时间发生过的事。日期按事件发生区间重叠判断，因此跨日事件仍能找到。文本复用现有的 Unicode 规范化与字面匹配，并保留时间线的原有排序和固定项目边界。

## How to Test

在 `backend` 运行后端回归。

```powershell
.\.venv\Scripts\python.exe -m pytest -q
```

在 `experiments/dsh-local` 构建并运行桥接回归。

```powershell
node plugins/service-bridge/scripts/build-client.mjs
```

```powershell
node --test --test-concurrency=1 plugins/service-bridge/test/*.test.mjs
```

按 [DSH 启动说明](../experiments/dsh-local/plugins/service-bridge/README.md) 打开时间线，展开「搜索和日期筛选」，可分别验证关键词、别名和日期，也可叠加状态。

后端全量 **139 项通过**，DSH 桥接 **13 项通过**。使用真实 DSH Host、FastAPI 和临时 SQLite 的浏览器验收覆盖了关键词匹配、别名筛选、同一天的起止日期组合、返回后保留条件和清除筛选。

## Known Limitations

别名需要事先保存，匹配采用字面子串。尚无索引的旧事件可以通过标题或摘要查找，其历史原文没有自动回填索引。界面使用浏览器时区，日期筛选与文本命中分别约束整个事件。没有来源的事件按创建时间参与筛选。

## Architecture Impact

None

复用现有 SQLite 和轮次索引，无新增依赖、数据表或模型调用。

## Suggested Next Smallest Step

在事件详情中接通类型、标签和保留标记的编辑。
