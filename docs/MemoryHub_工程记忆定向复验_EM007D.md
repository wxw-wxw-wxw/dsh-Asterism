# 分类口径定向复验：EM-007-D

日期：2026-11-07。结论：**PASS（仅 A2 / A4 两处定向复验）**。原五轮 EM-007-C 继续保留 PARTIAL，未改判或重跑。

## What Changed

按用户确认的决策 0006，仅复用旧证据中的 A2 / A4 输入及其原临时上下文，使用更新后的生产 Prompt 分析两次。未生成新的前置上下文，没有重跑 A1 / B1 / A3，也没有向任何后端写入新事件。

模型仍为 `deepseek-account / deepseek-flash`、`high`。本次执行前冻结了 `two-corrections.json`，预期如下：

| 样例 | 预期 | 真实结果 |
| --- | --- | --- |
| A2 无明确完成目标的电影闲聊 | switch / chat / unverified | 符合，decisions 与 next_steps 都为 `[]` |
| A4 先讨论 CSV 新功能方案 | switch / work / incomplete 或 unverified | switch / work / incomplete；未宣称已经实现或测试 |

A4 将“先讨论，不实现”的明确用户要求保存在 decisions，将入口/字段/转义的助手建议留在 suggestions；没有将建议提升为已确认实现方案。

五项机械检查均通过：调用数恰为二、原始证据未变、动作、类型与结果符合冻结预期。该结果不等于总体分类准确率，也不是整个五轮流程的新版本全量复验。

## Files Changed

Created：

- `experiments/dsh-local/evals/two-corrections.json`：复验前冻结的两例预期。
- `experiments/dsh-local/evals/targeted-two.ts`：只读取两例旧输入，最多二次，失败即停。
- `evals/results/engineering-two-corrections-2026-11-07.json`：完整输入、实际 Prompt、可见输出、用量与检查证据。
- `docs/MemoryHub_工程记忆定向复验_EM007D.md`：本记录。

Modified：

| File Path | Original Code / 内容 | New Code / 内容 | Reason |
| --- | --- | --- | --- |
| `experiments/dsh-local/scripts/eval-four-events.mjs` | 每次运行五例和临时后端 | 增加显式 `--targeted`，两次上限且不启动后端 | 避免不必要的付费重跑及数据写入 |
| `experiments/dsh-local/evals/live-four-events.ts` | 仅完整五轮执行 | 目标模式分派至两例复验，保持原显式启动与防重派保护 | 共用已验证的原生 Host 生命周期 |
| `experiments/dsh-local/evals/four-events.test.mjs` | 六项离线检查 | 增加恰好两次、旧输入不变、失败即停检查 | 测试成本和证据保护边界 |
| `experiments/dsh-local/evals/README.md` | 仅五轮复现 | 补充定向复现及结果入口 | 查看结果无需重新调用 |
| `evals/cases/engineering-four-events.md` | 旧五轮 PARTIAL | 追加定向 PASS，保留原结果 | 历史与修正复验分开 |
| `README.md`、`AGENTS.md`（仅事实）、`docs/MemoryHub_工程记忆分阶段实施方案_v0.1.md` | 修正规则待复验 | 同步本次实际结果 | 不将单样例外推为完整产品验证 |

Deleted：无。生产分析代码、数据库 Schema 和后端 API 均未修改，无新增依赖。

## Why

已有失败证据与明确产品规则，复验应保持输入相同，只观察更新指令后的变化。重复五轮会增加费用并引入无关变量。

## How to Test

在 `experiments/dsh-local/` 运行离线检查，不调用模型：

```powershell
node --experimental-strip-types --test evals/four-events.test.mjs
```

**8 passed**。包括两个定向模式检查：成功只调用两次且输入来自旧证据，首次模型失败后不执行第二次；源证据文件保持原字节内容。

真实复现命令（会新增两次模型分析，不要仅为查看结果运行）：

```powershell
node --experimental-strip-types scripts/eval-four-events.mjs --targeted
```

服务返回用量：未缓存输入 1,457、缓存读取 384、输出 496，合计 **2,337 Token**。未返回独立 reasoning Token 细分；不估算货币费用，不据此宣称节省。

证据见 结果 JSON（本地 `evals/results/engineering-two-corrections-2026-11-07.json`）。临时 Host 已关闭；正式项目未启用。

## Known Limitations

仅两个已知场景的定向复验，不覆盖长对话、复杂混合话题或所有模型。输入是合成对话且上下文来自旧结果，不是用户真实工程活动。没有重新验证完整数据库写入；该部分沿用已有确定性集成证据。

## Architecture Impact

None。仅增加隔离验收模式；正式数据模型、状态规则、技术栈与 Phase 不变。

## Suggested Next Smallest Step

明确关键词/检索别名保存粒度，再实施 EM-008 的最小项目内查询。
