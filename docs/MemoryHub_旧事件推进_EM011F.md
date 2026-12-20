# EM-011-F：已覆盖旧事件之间推进

日期：2026-11-08。Phase 1 保持不变。

## What Changed

实验预检在最早旧事件的全部普通原文均由已核对检查点覆盖后，可以继续检查下一旧事件；有无法继续处理的普通原文残留时停止，不跳过。规则经用户确认，见[决定 0011](decisions/0011-advance-only-after-verified-conversation-exit.md)。

原生注入、指令和检查点继续原位保留，必要项、进行中事件及最近封存事件的保留规则不变。每次仍最多提出一个普通对话片段，固定 preview_only=true / executable=false，没有真实自动执行。

### 推进依据

1. 先完成当前范围、状态、收据、独立原文、必要项及历史检查点复核，任意阻止均不启动事件扫描。
2. 按接受轮次的实际顺序扫描旧封存事件，不按时间戳、频率、retained 或输入数组顺序排名。
3. 有普通对话节点时，仅在该事件内运行原有片段选择；无收益、超预算、必要信息或工具边界使其无法继续时停止。
4. 没有可见普通对话时，逐条核对原始普通对话是否包含于该事件已重算操作的退出范围。不能仅凭“看不见”或“有一条检查点”推断完成；缺少覆盖停止。
5. 覆盖全部确认后，将事件记为 no_original_conversation_remaining，列出原文及保留节点位置，再推进。注入和指令不需要退出，因此这不表示事件全部节点已退出。

报告新增 progression：策略、已检查事件、已覆盖事件、当前检查对象及是否完成本快照扫描。全部旧事件已覆盖时返回 no_candidates，不宣称任务完成、事件删除或全项目完成。

### 预览

- 下一旧事件（本地 `evals/results/history-event-progression-2026-11-08/next-event.md`）：E1 两个普通对话片段均已覆盖，保留注入和指令，提出 E2 的一个片段。
- 当前快照旧事件均覆盖（本地 `evals/results/history-event-progression-2026-11-08/all-covered.md`）：E1—E3 普通原文均有覆盖，保留 E4 最近封存、E5 当前事件；没有新候选。
- 短残留停止（本地 `evals/results/history-event-progression-2026-11-08/short-residual.md`）：E1 仍有短原文，不能减小估算占用，停止而不选择后面的长事件。
- 完整合成证据（本地 `evals/results/history-event-progression-2026-11-08/evidence.json`）：输入、独立依据、报告及实现/原生指纹，无真实用户资料或模型请求。

## Files Changed

Created：

| File Path | Original Code | New Code / 内容 | Reason |
| --- | --- | --- | --- |
| `docs/decisions/0011-advance-only-after-verified-conversation-exit.md` | 无 | 用户确认的推进/残留停止规则 | 明确策略边界 |
| `evals/cases/history-event-progression.md` | 无 | 首次运行前固定 Expected，随后落实用户选择 | 预期独立于结果 |
| `experiments/dsh-local/evals/history-event-progression-fixture.mjs` | 无 | 四/五事件、独立合成原文和规划依据链 | 构造保留窗口外后继事件 |
| `experiments/dsh-local/evals/history-event-progression.test.mjs` | 无 | 17 项顺序、覆盖、停止、保留和 CLI 检查 | 验证显式推进规则 |
| `experiments/dsh-local/scripts/preview-history-event-progression.mjs` | 无 | 三份合成预览，新目录拒绝覆盖 | 可人工审查 |
| `evals/results/history-event-progression-2026-11-08/evidence.json` | 无 | 输入、结果、检查数量和版本指纹 | 保留本次证据 |
| `evals/results/history-event-progression-2026-11-08/next-event.md` | 无 | 下一事件预览 | 显示正常推进 |
| `evals/results/history-event-progression-2026-11-08/all-covered.md` | 无 | 旧事件全部覆盖预览 | 明确扫描范围 |
| `evals/results/history-event-progression-2026-11-08/short-residual.md` | 无 | 短残留反例 | 不绕过阻止 |
| `docs/MemoryHub_旧事件推进_EM011F.md` | 无 | 本记录 | 说明行为、验证与限制 |

Modified：

| File Path | Original Code / 内容 | New Code / 内容 | Reason |
| --- | --- | --- | --- |
| `experiments/dsh-local/evals/history-exit.mjs` | 最早事件没有普通原文即返回无候选 | 逐条核对覆盖，按顺序推进；增加 progression 与覆盖节点审计/渲染 | 不把单事件完成当成全快照无候选 |
| `experiments/dsh-local/evals/history-checkpoint-bases.test.mjs` | 跨轮次双检查点后预期无候选 | 历史仍通过，预期检查下一短事件并停止 | 明确有意变化，不放宽旧来源保护 |
| `experiments/dsh-local/evals/history-exit.test.mjs` | 三种临时 API 场景、36 项 | 增加第四种跨事件检查点链，37 项 | 兼容真实分页原文和收据 |
| `README.md` | 最新进度为 E | 增加 F 行为、结果和入口 | 同步当前能力 |
| `AGENTS.md` | 无 F 事实记录 | 仅追加确认规则与结果/限制 | 保持后续任务边界准确 |
| `docs/MemoryHub_工程记忆分阶段实施方案_v0.1.md` | 事件间推进待实现 | F 完成实验验证；维护互斥仍待验证 | 区分快照与生产行为 |
| `experiments/dsh-local/README.md` | 无 F 入口 | 增加预览与测试命令 | 支持复跑 |
| `experiments/dsh-local/evals/README.md` | 最新为 E | 增加 F 语义、测试与证据版本说明 | 保留旧结果解释 |
| `docs/MemoryHub_跨轮次检查点复核_EM011E.md` | 下一步推进规则 | 仅追加带日期的 F 后续记录 | 不回改旧结论和工件 |

Deleted：无。生产插件、后端、Schema、依赖、默认启动配置、DOCX 基线和旧证据工件未改。

## Why

原来的 no_candidates 只代表第一个旧事件没有普通原文，可能遗漏后续旧事件。推进需要可核对的覆盖证据；把无收益残留直接跳过则会改变用户确认的处理顺序和停止语义，因此采用明确的顺序扫描与残留停止。

没有引入独立进度表、持久队列或自动 Resolver：当前快照、接受轮次和已核对范围已经足够证明这一个需求。

## How to Test

在 `D:\computer\MemoryHub\experiments\dsh-local`：

```powershell
node --test evals/history-event-progression.test.mjs evals/history-checkpoint-bases.test.mjs evals/history-checkpoints.test.mjs evals/history-exit-segments.test.mjs evals/history-exit.test.mjs
```

预检组在完整回归中共 **122 passed**（104 + 17 项合成检查 + 1 项真实临时 API 检查）。覆盖多个旧事件、跨事件检查点链、新轮次、元信息变化、乱序输入、无收益/预算/必要项/工具保护，以及来源缺失、篡改、Release 和范围变更等前置停止。

初始推进回归在未改实现时得到 no_candidates，与预设 candidate_preview 不符；修复后通过。两个初版测试构造违反了原生 surface marker 或工具边界约束，已修正构造，未放宽预检或降低 Expected。

临时 API 场景使用独立 SQLite，真实提交四个完整轮次，按每页 2 条读取原文；仅在脱离宿主的合成日志副本生成检查点。复核 E1 后提出 E2，进一步验证 E2 检查点并返回当前快照无新候选。预检不发 HTTP 或改变原档案、原会话；测试设置写入仅发生在隔离库。

```powershell
node scripts/preview-history-event-progression.mjs
```

生成三份合成输入/报告/Markdown；只写新建 `.state/history-event-progression-随机标识/`，不读取用户 profile、不调用模型、不写正式库。旧 run-id 拒绝覆盖。

```powershell
node --experimental-strip-types --test plugins/memory-tools/test/*.test.mjs plugins/turn-analysis/test/*.test.mjs plugins/turn-capture/test/*.test.mjs plugins/turn-probe/test/*.test.mjs plugins/service-bridge/test/*.test.mjs evals/*.test.mjs spikes/*.test.mjs
```

完整相关离线回归 **259 passed**（241 + 18），零失败。后端生产源码未变，未重复此前 80 项后端测试。没有新增真实模型请求或 Token 节省结论。

## Known Limitations

- 仍是调用者提供的快照与独立依据，不是可信身份、落盘或实时并发安全证明。
- 无收益或受保护残留可能挡住后续长事件，这是决定 0011 的有意行为；不自动强制压缩、合并或跳过。
- 普通原文退出不清除注入和检查点，它们仍可能持续占用上下文；没有合并检查点或整理原生资料。
- 继续遵守最多 16 条收据/依据、每项输入 1 MiB；没有生产依据托管、删除级联或留存治理。
- 当前覆盖不证明历史技术结论在当前代码版本仍有效。没有完整必要信息识别、正式 Anchor / Active Task 或生产 Resolver。
- 没有真实封存监听、维护互斥、执行器或崩溃恢复。既有真实模型结果及 EM-010-B 的 PARTIAL 保持不变。
- E 的跨轮次双检查点旧证据对应旧实现；新规则会继续检查下一短事件并停止。旧工件和指纹不覆盖，历史核对通过与当前候选结果分开理解。

## Architecture Impact

推进策略按用户确认记录为决定 0011。其余为实验预检增量；不改变长期状态权限、Mandatory / Scope Invariant、正式存储架构、DOCX 基线或 Phase。

## Suggested Next Smallest Step

用无模型探针验证 DSH 会话空闲判定及维护期间的新轮次互斥边界，先确定真实接入点，不提交真实历史替换。

## 2026-11-08 后续记录：EM-011-G

[G 原生维护验证](MemoryHub_空闲维护边界验证_EM011G.md)已完成，新增 15 项、与旧原生探针共 25 项通过。确认 runMaintenance 可复用，公开 idle、turn/end、whenIdle 不代替原子占用；直接 Session 写入、取消协作及旧对象存活核对仍需调用方处理。未改 F 的预检源码、测试、工件或指纹，未接生产维护监听和执行。
