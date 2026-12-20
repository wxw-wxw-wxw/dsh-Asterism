# EM-011-D：实验检查点核对与重复预检

日期：2026-11-08。Phase 1 保持不变。

## What Changed

实现实验检查点的来源核对。在同一份规划资料不变的合成快照中，第一次替换后的记录可以继续预检同一旧事件的后续片段。仍无真实 Host 执行器、监听器、维护锁或持久化恢复。

### 1. 不凭名称认可检查点

仅在 preserve_injections 模式下识别当前实验格式 memoryhub-history-checkpoint-eval。需要同时具备：

- 独立于消息正文提供的 checkpoint_receipts 条目，包含版本、唯一操作 ID、检查点位置、原输入/候选/完整记录指纹。
- 原生 foldSurface 能确认这条记录确实是 replacement，而非普通 append 或名称相似的历史消息。
- 将完整日志截到这次替换之前，仅带更早的收据，用同一预检重新得到当时的合格候选。
- 重算的输入/候选指纹、正文、项目/会话/事件归属、覆盖端点、sourceEventSeqs 与实际被遮蔽节点全部一致。

所以，正文或 source.kind 看起来像 MemoryHub 并不足够；只重算记录哈希也不能让错误正文、范围或归属通过。原生压缩、旧 spike 路标和未知 replacement 继续阻止，不自动迁移。

**独立数据结构不等于独立可信身份。** 当前输入和收据均由实验调用者提供，不能防止控制全部输入的调用者伪造一致数据。这里只验证协议/快照一致性，没有签名、身份认证、生产托管日志或落盘证明。正式执行前仍需另行明确收据的托管与访问边界。

### 2. 核对后的行为

核对通过的检查点单独进入 checkpoint_audit，标记 verified_snapshot_only，原位保留并作为分段边界。不会将其冒充已接受原始轮次，也不会写回后端事件或覆盖封存摘要。

下一次预检仍只考虑同一最早旧事件中的原始普通对话节点：

- 有另一安全且有收益片段时，提出该片段；不再次选择已退出节点或检查点本身。
- 没有普通对话节点残余时，返回 no_candidates，并在该事件审计标记 no_original_conversation_remaining。原生注入、必要信息、检查点和其他事件仍保留。
- 仍有短小、无收益或受保护的原文时，明确保留，不因已有检查点而宣告整个事件整理完毕。

目前不自动越过最早旧事件推进其他事件，因此 no_candidates 不是“全项目没有候选”或“事件已删除”的证明。

### 3. 前缀重算的约束

重算使用当前输入提供的归档/范围/必要项等资料重建原规划。当前只保证这些规划依据保持不变时的重复预检；新轮次或元信息变化导致原输入指纹不再匹配时停止，不擅自迁移旧计划。

一次输入最多 16 份按位置递增的检查点收据；原 1 MiB 输入限制不变。一次预检内复用相同前缀的核对结果，避免检查点链重复展开；结束后不保留缓存，不增加服务或正式存储。

### 4. 可审查的产出

- 继续下一片段（本地 `evals/results/history-checkpoints-2026-11-08/next-fragment.md`）：已核对一条检查点，提出同一旧事件另一片段。
- 当前事件无新候选（本地 `evals/results/history-checkpoints-2026-11-08/finished-originals.md`）：两条检查点均核对，普通原文已无残余，没有重复路标。
- 检查点正文改动（本地 `evals/results/history-checkpoints-2026-11-08/tampered-checkpoint.md`）：记录指纹不一致，blocked。
- 完整证据（本地 `evals/results/history-checkpoints-2026-11-08/evidence.json`）：三份纯合成输入/报告、实现和原生 Session 指纹，零真实模型调用；authenticatedOwnership=false。

样例中第一次移出前段长问题，第二次移出后段完整助手/工具证据。每次“应用”只发生在脱离宿主的合成 Session 副本中，再将实际返回的记录与单独收据加入实验输入；原夹具会话及其独立原文快照不变。这不是生产执行 API。

## Files Changed

Created：

| File Path | Original Code | New Code / 内容 | Reason |
| --- | --- | --- | --- |
| `evals/cases/history-checkpoints.md` | 无 | 首次运行前固定 Expected | 不依据输出反改条件 |
| `experiments/dsh-local/evals/history-checkpoints-fixture.mjs` | 无 | 合成检查点应用副本和独立收据 | 验证回放后的继续预检，不触碰真实会话 |
| `experiments/dsh-local/evals/history-checkpoints.test.mjs` | 无 | 27 项核对、异常、兼容及重复检查 | 不能只验证一条正常来源 |
| `experiments/dsh-local/scripts/preview-history-checkpoints.mjs` | 无 | 三份只读核对预览，目录拒绝覆盖 | 展示继续、停止和异常行为 |
| `evals/results/history-checkpoints-2026-11-08/evidence.json` | 无 | 合成输入/收据/报告和版本指纹 | 可以复查版本与证据范围 |
| `evals/results/history-checkpoints-2026-11-08/next-fragment.md` | 无 | 已核对检查点后的下一候选 | 展示保留/退出关系 |
| `evals/results/history-checkpoints-2026-11-08/finished-originals.md` | 无 | 当前最早旧事件无新候选 | 防止重复追加路标 |
| `evals/results/history-checkpoints-2026-11-08/tampered-checkpoint.md` | 无 | 正文改动的阻止结果 | 明确失败证据 |
| `docs/MemoryHub_自有检查点核对_EM011D.md` | 无 | 本记录 | 说明实现及其限制 |

Modified：

| File Path | Original Code / 内容 | New Code / 内容 | Reason |
| --- | --- | --- | --- |
| `experiments/dsh-local/evals/history-exit.mjs` | 任何 replacement 均阻止 | 分段模式下核对实验收据及前缀；已核对检查点保留、可继续选原文；默认模式仍拒绝替换；旧报告兼容渲染 | 放行可重现的实验检查点，不放宽其他原生替换 |
| `experiments/dsh-local/evals/history-exit-fixture.mjs` | 第一轮使用固定短问题 | 增加可选长问题参数，默认不变 | 构造两个均有收益的安全片段 |
| `README.md` | 最新为 C | D 的结果、范围与证据入口 | 同步进展 |
| `AGENTS.md` | 无 D 事实记录 | 仅追加已实现核对与限制 | 不扩大长期状态权限 |
| `docs/MemoryHub_工程记忆分阶段实施方案_v0.1.md` | 下一步识别自有检查点 | D 支持规划资料不变的重复预检，新轮次复核仍待处理 | 不把静态实验当生产可用 |
| `experiments/dsh-local/README.md` | 无检查点核对入口 | 增加无模型 CLI/测试与边界 | 可本地复查 |
| `experiments/dsh-local/evals/README.md` | 所有 replacement 均拒绝 | 说明实验例外及旧工件版本边界 | 不误改 C 原始结论 |
| `docs/MemoryHub_原生上下文保留分段_EM011C.md` | 下一步为检查点识别 | 仅追加带日期的 D 后续说明 | 保留原始结果 |

Deleted：无。生产插件、Python 后端、Schema、依赖、默认启动配置、架构基线与旧证据均未改，没有正式检查点数据库或生产收据存储。

## Why

一律阻止替换会在第一片段后卡住；只识别来源名称则可能把不完整或被改写的路标当成已处理证明。重算原候选可以沿用已有来源/范围/必要项/工具保护，避免另造一个仅检查哈希是否自洽的宽松通道。

代价是当前资料变化即保守停止。要跨新轮次可靠复核，还需要保存/定位原规划依据并核对当前状态，不能把这个问题混进一次原始片段识别里静默解决。

## How to Test

在 `D:\computer\MemoryHub\experiments\dsh-local`：

```powershell
node --test evals/history-checkpoints.test.mjs evals/history-exit-segments.test.mjs evals/history-exit.test.mjs
```

结果：**82 passed**（此前 55 + 本次 27）。覆盖两次合成应用后的继续/停止、输入与原会话不变、缺失/重复/错误收据、正文及重算指纹/范围/归属修改、来源/必要项变化、资源限制、未知替换和旧报告兼容。既有两种模式的真实临时 API 来源核对继续通过；本次没有新增生产接口。

生成三份合成预览：

```powershell
node scripts/preview-history-checkpoints.mjs
```

仅写 `.state/history-checkpoints-随机标识/`。不读取真实 profile、不调用模型或连接正式库，旧 run-id 拒绝覆盖。三份结果符合固定 Expected 才返回 0；无新候选及改动拒绝均是预期结果。

完整相关离线回归：

```powershell
node --experimental-strip-types --test plugins/memory-tools/test/*.test.mjs plugins/turn-analysis/test/*.test.mjs plugins/turn-capture/test/*.test.mjs plugins/turn-probe/test/*.test.mjs plugins/service-bridge/test/*.test.mjs evals/*.test.mjs spikes/*.test.mjs
```

结果：**219 passed**（192 + 27）。后端生产源码未变，不重复此前 80 项后端测试。正式工程库各表仍为 0，测试临时进程已退出；无模型费用。

## Known Limitations

- 核对的是调用者提供的快照与实验收据，不是签名、身份认证、真实提交或落盘证明。不能把自称有效的收据作为安全边界。
- 原规划依据必须保持一致；跨新轮次、事件元信息或必要项变化后的持续复核尚未实现，也没有自动迁移旧计划。
- 检查点仍全部保留，不合并；最多 16 份实验收据，非实验格式及原生压缩仍阻止。短小/无收益原文残余不会被自动认定完成，不自动跨事件推进。
- 仍无真实监听器、空闲接纳、操作托管、请求门控、持久化/崩溃恢复或 Release / Delete 后工作集刷新。
- 必要信息仍依赖显式标注，Scope 核对针对输入路径/证据，不替代实时状态及权限检查。
- 未更新旧真实模型结论，EM-010-B 仍为 PARTIAL；没有新增模型语义、长任务效果或 Token 节省证据。

## Architecture Impact

None。沿用决定 0008 / 0009，仅实现实验级来源核对与重复预检，不改变长期 Memory 生命周期、Mandatory / Scope Invariant、存储架构或 Phase。没有改写 DOCX 基线。

## Suggested Next Smallest Step

支持新轮次改变规划资料后的检查点复核：明确原规划依据如何保存/定位、哪些变化需要阻止。先完成此项，再考虑真实自动预检或提交接线。

后续记录（2026-11-08）：[EM-011-E](MemoryHub_跨轮次检查点复核_EM011E.md) 已增加独立原规划索引，并按用户确认的[决定 0010](decisions/0010-frozen-planning-bases-and-current-metadata.md) 分离历史与当前条件。新轮次和分类元信息变化可继续预检，Release/Delete 等当前阻止仍保留；缺失依据不回退。新增 22 项，预检共 104 项、完整相关回归 241 项通过，没有真实执行或正式证据托管。本记录和 D 原始工件/指纹保持当时版本，不能将后续能力改写为 D 已实现。
