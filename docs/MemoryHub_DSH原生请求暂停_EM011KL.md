# EM-011-K/L DSH 原生请求暂停

最终验证日期 2026-11-09。

## What Changed

EM-011-K 在原版 DSH 验证了六个暂停边界。`pre-step` 拒绝或取消可能消耗已取出的输入。`running` 通知里取消能保留队列，但撤销守卫不会主动唤醒它。维护抛错后，排队输入仍会继续处理。观察与原版指纹已归档。 K 的边界证据（本地 `evals/results/request-gate-boundaries-2026-11-08/preview.md`）

EM-011-L 按用户批准的决定 0014，为本地固定版 `0.2.2-rc.1` 增加原生 `pauseRequests(reasonCode)`。暂停在轮次开启和取出输入之前生效。维护结束、维护失败或插件卸载都不会解除暂停。释放最后一个凭据时，原生 driver 唤醒既有队列，保留消息 ID 和原生处理顺序。测试确认暂停中的 Agent 正常停止后，待处理输入仍在合成 JSONL 中。同进程手动恢复并重建暂停后，每条输入只处理一次。 [决定 0014](decisions/0014-local-native-request-pause.md) · L 的验证证据（本地 `evals/results/request-pause-2026-11-09/preview.md`）

## Files Changed

新增 19 个仓库文件。

| File Path | Original Code | New Code | Reason |
| --- | --- | --- | --- |
| `evals/cases/request-gate-boundaries.md` | 无 | 原版六个边界的预期 | 在观测前固定验收口径 |
| `experiments/dsh-local/spikes/request-gate-boundaries.mjs` | 无 | 原版运行时探针 | 区分未处理、已取出和已记录的输入 |
| `experiments/dsh-local/spikes/request-gate-boundaries.test.mjs` | 无 | 原版探针测试与证据 CLI 检查 | 重复验证实际边界 |
| `experiments/dsh-local/scripts/probe-request-gate-boundaries.mjs` | 无 | K 证据运行器 | 记录原版行为和指纹 |
| `evals/results/request-gate-boundaries-2026-11-08/evidence.json` | 无 | K 的结构化证据 | 独立保留原版结果 |
| `evals/results/request-gate-boundaries-2026-11-08/preview.md` | 无 | K 的可读结果 | 便于比较插件方案 |
| `docs/MemoryHub_请求暂停最小接入方案_EM011K.md` | 无 | 接入边界评审方案 | 给用户确认具体变更范围 |
| `docs/decisions/0014-local-native-request-pause.md` | 无 | 用户批准记录 | 明确本地补丁范围 |
| `experiments/dsh-local/native-patches/request-pause-v1.json` | 无 | 原文、改动、版本及前后指纹 | 让补丁可审查和回滚 |
| `experiments/dsh-local/native-patches/request-pause.mjs` | 无 | 全量预检、应用、回滚 | 阻止覆写未知版本或本地修改 |
| `experiments/dsh-local/scripts/patch-request-pause.mjs` | 无 | 补丁命令入口 | 重复安装、检查和恢复 |
| `evals/cases/request-pause.md` | 无 | L 的预期 | 固定暂停和恢复验收口径 |
| `experiments/dsh-local/spikes/request-pause.mjs` | 无 | 12 个原生验证场景 | 覆盖顺序、异常、卸载及 JSONL 恢复 |
| `experiments/dsh-local/spikes/request-pause.test.mjs` | 无 | 原生暂停及证据 CLI 测试 | 只对已应用补丁的运行时执行专属用例 |
| `experiments/dsh-local/spikes/request-pause-patch.test.mjs` | 无 | 6 项补丁工具检查 | 验证字节级回滚、版本与未知文件保护 |
| `experiments/dsh-local/scripts/probe-request-pause.mjs` | 无 | L 证据运行器 | 归档逐项结果及运行时指纹 |
| `evals/results/request-pause-2026-11-09/evidence.json` | 无 | 最终证据及各次回归摘要 | 保留失败、对照和最终通过的轨迹 |
| `evals/results/request-pause-2026-11-09/preview.md` | 无 | L 的可读结果 | 核对测试范围和边界 |
| `docs/MemoryHub_DSH原生请求暂停_EM011KL.md` | 无 | 本记录 | 提供完整文件清单和复验方式 |

修改 4 个仓库文档和本地运行时的 3 个文件。删除文件 0 个。

| File Path | Original Code | New Code | Reason |
| --- | --- | --- | --- |
| `README.md` | 最新记录为 J | 增加 K/L 入口 | 同步工程进度 |
| `AGENTS.md` | 最新事实记录为 J | 增加 K/L 结果及后续边界 | 保留已验证事实 |
| `docs/MemoryHub_工程记忆分阶段实施方案_v0.1.md` | 下一步为原生暂停验证 | 增加已完成的原生暂停及下一项前置条件 | 指向最小后续任务 |
| `experiments/dsh-local/README.md` | 无暂停补丁操作说明 | 增加应用、验证和回滚命令 | 方便复验 |
| `experiments/dsh-local/node_modules/@deepseek-ai/dsh-agent-loop/lib/index.js` | `wakeDriver` 直接开始或登记唤醒。已就绪 Agent 停止时清空 inbox | 在 `wakeDriver` 前检查暂停凭据。最后凭据释放后唤醒原队列。暂停中的停止保留 inbox，旧 Agent 无法重新驱动 | 防止丢失或重复处理输入 |
| `experiments/dsh-local/node_modules/@deepseek-ai/dsh-agent/lib/types/runtime-types.d.ts` | Agent 接口没有暂停能力 | 声明 `pauseRequests`、无正文状态与释放凭据 | 给适配器明确的接入契约 |
| `experiments/dsh-local/node_modules/@deepseek-ai/dsh-agent-loop/lib/types/agent.d.ts` | 具体 driver 声明没有暂停接口 | 同步 driver 类型声明 | 保持类型和实现一致 |

## Why

DSH 先取出一批输入，再运行 `pre-step`。在这个阶段才阻断请求，已经取出的输入可能无法恢复。在 driver 唤醒前处理暂停，可以继续用 DSH 原生队列、持久化记录和排序，无须复制消息或补发一条用于唤醒的消息。独立凭据使一次维护退出不会解除另一个尚未处理的暂停原因。

## How to Test

在 `D:\computer\MemoryHub\experiments\dsh-local` 运行以下单行命令。切换补丁前先关闭使用该运行时的 DSH 进程。

| 用途 | 命令 |
| --- | --- |
| 核对三个目标的状态 | `node scripts/patch-request-pause.mjs --mode status` |
| 应用 | `node scripts/patch-request-pause.mjs --mode apply` |
| 定向检查 | `node --test spikes/request-pause.test.mjs spikes/request-pause-patch.test.mjs` |
| 完整回归 | `node --experimental-strip-types --test plugins/history-preview/test/*.test.mjs plugins/memory-tools/test/*.test.mjs plugins/turn-analysis/test/*.test.mjs plugins/turn-capture/test/*.test.mjs plugins/turn-probe/test/*.test.mjs plugins/service-bridge/test/*.test.mjs evals/*.test.mjs spikes/*.test.mjs` |
| 字节级回滚 | `node scripts/patch-request-pause.mjs --mode revert` |

K 完成 7 项定向检查，原版当时完整回归 311 项通过。L 最终定向 **19 项通过**，包含 12 个原生场景、6 项补丁工具检查及 1 项证据 CLI 检查。允许访问本机回环地址后，最终完整回归 **330 项通过**。原版和补丁版均曾复现旧 Host 启动超时。一次受限运行另记录本机连接拒绝。最终运行中的 Host 用例通过。此前后端 110 项属于 J 的验证，本次未重复。 完整运行记录与指纹（本地 `evals/results/request-pause-2026-11-09/evidence.json`）

## Known Limitations

- 暂停凭据只存在于进程内。JSONL 验证使用正常停止、同进程手动恢复和显式重新暂停。进程崩溃后的自动对账与恢复仍待实现。
- 显式释放最后一个凭据会唤醒全部待处理输入，包括只有 `inject` 输入的队列。运行中的 Agent 会拒绝取得凭据，已发出的请求也不会被撤回。
- 该接口针对这个原生 Agent 的 driver。正式故障状态、启动时接管及真实上下文替换仍待接入。
- 补丁限固定版本。升级或重装依赖后需重新核对。工具逐个替换文件，若进程在多个文件之间中止，可以从精确匹配的混合状态重新应用或回滚。

## Architecture Impact

决定 0014 将固定版 DSH 的本地原生暂停接口纳入接入边界。可审查补丁保存在仓库，本地安装结果位于受控运行时。实验使用合成资料和离线模型替身，共零次外部模型请求。Phase 1 的当前交付范围仍为工程记忆核心实现。 [决定 0014](decisions/0014-local-native-request-pause.md)

## Suggested Next Smallest Step

把未解决操作的暂停状态持久化到 SQLite，为后续启动前对账提供依据。
