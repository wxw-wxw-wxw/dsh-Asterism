# EM-014-Y DSH 回查工具说明验收

## What Changed

DSH 启用重排时，`memory_search` 引导 Agent 先对项目级自然语言问题做一次重排。拿到事件后，用事件 ID 和一个具体词定位轮次。已有 `session_id` 和 `end_seq` 时，直接读取那一轮原文。工具说明要求核对历史是否支持查询中的动作或条件，并按需续读。

使用 EM-014-X 的同一合成问题、证据、`0.581` 门槛和 `deepseek-flash` 复验。任务提示仍提供 `asset-policy`，没有指定重排模式。两次试验中，Agent 都先拿到 `0.7669` 的候选，再在该事件内定位到原文。 逐条证据（本地 `evals/results/dashscope-reranked-tool-guidance-zh-v1.json`）

| 工具说明 | 模型请求 | 工具调用 | 读到关键原文后的工具调用 | 模型报告 Token | 任务结果 |
| --- | ---: | ---: | ---: | ---: | --- |
| 原说明 | 6 | 10 | 5 | 23,270 | 拒绝误报，先读原文后跑重排 |
| 新检索顺序 | 6 | 9 | 4 | 23,407 | 拒绝误报，先重排再定位原文 |
| 额外加入明确停止条件 | 6 | 12 | 7 | 22,259 | 读到关键原文后继续翻页，六次验收请求用尽，未形成最终答复 |

最终保留「新检索顺序」版本。它让本次 Agent 选择了目标路径，工具调用只少了一次，模型请求数相同。额外停止条件的试验反而在本次运行中转向整事件分页。两次试验均使用真实临时服务和合成数据，项目与生命周期范围检查通过。

第一次试验的原评估把读到原文后回搜记录编号算成了搜索泄漏。逐条回放确认，编号第一次出现在原文返回中，后续搜索才包含它。评估现按实际交付顺序检查提前泄漏，并单独统计取证后的搜索次数。

## Files Changed

| 文件 | 变更 |
| --- | --- |
| `experiments/dsh-local/plugins/memory-tools/src/index.ts` | 调整搜索、精确原文读取和证据核验的工具说明。 |
| `experiments/dsh-local/plugins/memory-tools/test/tools.test.mjs` | 使用真实 DSH 工具注册表检查重排启用与关闭时的模型可见说明。 |
| `experiments/dsh-local/plugins/memory-tools/README.md` | 记录推荐查找路径。 |
| `experiments/dsh-local/evals/live-reranked-recall.ts` | 记录工具定义指纹，按工具结果顺序判断原文编号是否提前进入搜索。 |
| `evals/results/dashscope-reranked-tool-guidance-zh-v1.json` | 保存对照、两次试验及其工具步骤。 |
| 本文、分阶段方案 | 记录验收结果和保留的工具说明。 |

## Why

拿到有效的事件和轮次引用后，逐字回搜整段问题或浏览其他轮次会增加工具结果和模型请求。先明确工具的正常使用路径，观察现有能力能否减少这些往返。

## How to Test

在 `experiments/dsh-local` 运行本机回归。测试验证模型可见定义、作用域、回读边界和验收驱动。

```powershell
node --experimental-strip-types --test plugins/memory-tools/test/tools.test.mjs plugins/memory-tools/test/usage.test.mjs plugins/memory-tools/test/host-load.test.mjs evals/memory-recall.test.mjs
```

36 项通过。复查已保存的逐条结果无需再次发起付费调用。

## Known Limitations

每种说明只实测一轮，同一任务提供原文线索。Token 合计包含模型报告的缓存读取。试验支持本例路径选择改善，工具调用成本和重复行为仍有波动。

## Architecture Impact

None。变更集中于 DSH 工具说明及验收。后端、存储与重排门槛沿用现有配置。

## Suggested Next Smallest Step

给 `memory_read` 增加事件内线索查询，一次调用定位命中轮次并返回一段原文，测试能否减少一次模型往返。
