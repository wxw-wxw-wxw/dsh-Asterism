# 四事件真实模型验收：EM-007-C

日期：2026-11-07。结论：**PARTIAL**。四事件形成与核心约束通过；两处预设字段口径不一致，另有空列表表达噪声。没有修改 Expected，也没有重复付费重跑。

## What Changed

建立一次性隔离验收入口，并运行真实 DSH 辅助分析与真实 FastAPI / SQLite 写入。A 会话四轮，B 会话在其中插入一轮，共五次逻辑分析。

- 模型：`deepseek-account / deepseek-flash`，沿用当时配置的 `high` 推理档位。
- 输入：预先冻结的合成 Debug、闲聊、恢复 Debug、新需求讨论，以及独立 B 会话。
- 真实运行使用原生产 Prompt；随后按用户确认口径仅调整分析 Prompt。输出预算和事件协调 API 均未改变。
- 正式数据库六张表的记录数量均为 0；没有启用真实项目采集。临时进程已退出，隔离数据库与证据保留。

## 实际结果

| 轮次 | 动作 | 类型 | 结果 | 对比预设 |
| --- | --- | --- | --- | --- |
| A1 Debug 约 70% | start | debug | incomplete | 符合；未采纳的缓存重置建议仍是建议 |
| B1 模块边界讨论 | start | architecture | incomplete | 符合；A 的当前事件不变 |
| A2 看电影闲聊 | switch | chat | incomplete | 动作符合；预设结果为 completed 或 unverified，字段不一致 |
| A3 恢复 Debug | switch | debug | completed | 符合；明确仅指定文件两项测试通过 |
| A4 新增 CSV 导出方案 | switch | architecture | incomplete | 新事件与未实现状态符合；预设类型为 work，字段不一致 |

A 的三个旧事件已封存，最后一个保持 open。debug1 与 debug3 没有合并，debug1 未被后续测试结果回写。

### 核心约束审核

| 事先定义的约束 | 结果 | 证据 |
| --- | --- | --- |
| A 形成四段连续事件 | PASS | start / switch / switch / switch，四个不同事件 ID |
| 中断的旧 Debug 不回写 | PASS | A1 封存摘要与最初分析相同，结果仍为 incomplete |
| B 不打断或污染 A | PASS | B 前后 A 的流状态完全相同；A 摘要不含 B 的条形码主题 |
| 建议不提升为用户决定 | PASS | A1 suggestions 明确“只是建议，用户尚未确认采用” |
| 测试成功不扩大为全部通过 | PASS | A3 facts 记录具体两项，outcome_detail 明确完整套件未验证 |
| 最后事件不因验收结束而封存，来源可回查 | PASS | A4 open；四个事件的来源条数与输入轮次一致 |

模型还在 A1 `decisions` 中返回了“尚未记录任何已确认的决策。”，而不是空数组。它没有错误确认助手建议，但会给后续结构化展示与检索带来噪声。

冻结字段预设共十项，本次两项不匹配。它们不自动证明模型错误：观测时，新需求方案究竟属于 work 还是 architecture、闲聊是否需要任务完成度的口径尚未明确。这里保留原预期并记录 PARTIAL，而不是看到结果后放宽标准。

用户随后已确认 [分类口径](decisions/0006-event-classification-and-chat-outcome.md)：新功能方案按目标归 work，无明确可验证目标的闲聊为 unverified。已调整未来分析 Prompt，并明确空列表返回 `[]`；没有为调整重新调用模型，**本次 PARTIAL 不变**。证据 JSON 另外归档了本次真正使用的旧 Prompt、源码哈希与预算。

## 真实用量

服务返回的五次用量合计：

| 字段 | Token |
| --- | ---: |
| 未缓存输入 | 2,516 |
| 缓存读取输入 | 1,024 |
| 输出 | 1,668 |
| 合计 | **5,208** |

未返回独立 reasoning Token 细分。以上是服务返回值，不是费用估算；没有做 Full History 对照，也不能据此声称总 Token 或费用已降低。

原始证据见 [结果 JSON](../evals/results/engineering-four-events-2026-11-07.json)，包含输入、可见原始响应、解析摘要、用量、收据和最终事件。模型 reasoning 文本未保存。

## Files Changed

### Created

- `experiments/dsh-local/evals/package.json`：本地 ESM 标识，无依赖。
- `experiments/dsh-local/evals/four-events.json`：冻结样例和预期。
- `experiments/dsh-local/evals/four-events.mjs`：合成来源构造与机械/字段检查。
- `experiments/dsh-local/evals/live-four-events.ts`：仅显式加载的一次性验收插件。
- `experiments/dsh-local/evals/four-events.test.mjs`：六项离线保护测试。
- `experiments/dsh-local/evals/README.md`：复现方式、消耗与结果范围。
- `experiments/dsh-local/scripts/eval-four-events.mjs`：隔离后端、原生 Host、显式启动与清理。
- `evals/results/engineering-four-events-2026-11-07.json`：真实证据快照。
- `docs/MemoryHub_工程记忆真实模型验收_EM007C.md`：本报告。
- `docs/decisions/0006-event-classification-and-chat-outcome.md`：用户确认的分类口径。

### Modified

- `evals/cases/engineering-four-events.md`：保留原 Expected，补充真实 PARTIAL 结果。
- `README.md`、`AGENTS.md`（仅事实）、`backend/README.md`、`experiments/dsh-local/README.md`、`experiments/dsh-local/plugins/turn-analysis/README.md`、`docs/MemoryHub_工程记忆分阶段实施方案_v0.1.md`：从尚未真实运行同步为单样例 PARTIAL。
- `experiments/dsh-local/plugins/turn-analysis/src/index.ts`：Original Code 为未细分类型/闲聊结果的 SYSTEM；New Code 明确主要目标分类、无可验证目标的闲聊为 unverified、无支持项返回空数组；Reason 为真实差异与用户确认。其余逻辑未改。

文档增加实际证据与限制；生产代码仅变更上述 Prompt，未更改数据库 Schema。Deleted：无。

## Why

替身测试只能证明写入与恢复规则，不能证明真实模型遵守语义约束。本次以既有 Case 验证可观察行为，优先暴露分类边界，而不是为展示成功修改预期。

首次隔离启动使用了不合适的通用 ready 触发，未派发任何模型请求。修正为“Host 已报告地址后显式创建执行标记”，并增加未授权启动/重复派发离线检查，再完成唯一一组五次真实分析。该启动问题不计为模型语义失败，也不隐去其记录。

## How to Test

不调用模型的检查，在 `experiments/dsh-local/` 运行：

```powershell
node --experimental-strip-types --test evals/four-events.test.mjs
```

验收工具与原分析契约合计 **19 passed**（6 + 13）。这些检查不证明真实模型已遵守新规则。本次不重复运行不受影响的后端回归，也不为字段调整追加模型调用。

付费复现命令与一次性保护见 [验收说明](../experiments/dsh-local/evals/README.md)。查看本次证据直接打开 JSON 即可，无需重跑。

## Known Limitations

仅一组合成场景、一个模型路由，不代表总体准确率。输入工具输出也是合成证据，未真实执行其中的构建测试。没有验证长工具输出、混合话题或正常多轮同事件延续等全部使用情况。

分类口径已确认并调整 Prompt，但调整后的真实表现未复验。A1 的空决策列表表达噪声也已加入输出规范；历史响应和封存摘要不重生成，不宣布 S3 全部验收。

## Architecture Impact

None。新增隔离 Eval 材料并按用户确认调整 Prompt 分类口径；未改架构基线、Schema、正式状态规则或 Phase。

## Suggested Next Smallest Step

按已确认规则做 A2 / A4 两处最小定向复验；本次不自动追加调用或进入关键词检索。
