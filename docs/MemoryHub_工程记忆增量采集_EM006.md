# 工程记忆增量轮次采集：EM-006

日期：2026-11-06。范围：S3 的采集前置部分；事件话题判断与摘要生成属于 EM-007。项目仍处于 Phase 1。

## What Changed

新增可选 DSH Host 采集插件，按用户批准的“每个会话独立分段、统一进入项目库”边界维护处理位置。当前先保存完整轮次的待整理副本，尚不把它们自动归入正式 EngineeringEvent。

使用现有 FastAPI 项目接口读取绑定与记录开关，复用原生 SessionQuery 读取在线及持久化来源。只有明确启用的项目可保存正文；默认启动不加载采集插件。实际受管的 3080 实例继续保持原 Probe / Bridge 配置，没有启用真实项目自动记录。

## Files Changed

### Created

| 文件 | 用途 |
| --- | --- |
| `experiments/dsh-local/plugins/turn-capture/src/index.ts` | 原生生命周期、扫描串行化、只读项目开关请求及插件卸载 |
| `experiments/dsh-local/plugins/turn-capture/src/collector.ts` | 按会话基线、完整轮次、范围检查、重试及回补 |
| `experiments/dsh-local/plugins/turn-capture/src/journal.ts` | 独立 JSON 副本、处理位置发布和单进程拥有者检查 |
| `experiments/dsh-local/plugins/turn-capture/test/capture.test.mjs` | 固定对话、故障、冷热恢复与原生插件装配测试 |
| `experiments/dsh-local/plugins/turn-capture/test/host-load.test.mjs` | 实际发布版 CLI 加载与关闭状态拒绝采集 |
| `experiments/dsh-local/plugins/turn-capture/package.json` | 插件包标识与既有版本要求，无新增依赖 |
| `experiments/dsh-local/plugins/turn-capture/README.md` | 启用方式、文件语义、恢复和限制 |
| `docs/decisions/0003-session-local-event-streams.md` | 记录本次用户确认的会话边界 |
| `docs/MemoryHub_工程记忆增量采集_EM006.md` | 本实施记录 |

### Modified

| File Path | Original Code / 内容 | New Code / 内容 | Reason |
| --- | --- | --- | --- |
| `experiments/dsh-local/start-dsh.ps1` | 仅可选 Probe / Bridge | 增加可选 `CaptureProjectId` 和运行目录内的 overlay | 显式选项目才加载，不更改默认启动 |
| `experiments/dsh-local/README.md` | 仅 S1 接入实验 | 增加 EM-006 与默认关闭说明 | 区分暂存、正式归档和上下文替换 |
| `backend/README.md` | 采集全部列为未实现 | 链接 Host 采集暂存，保留正式归档未实现边界 | 后端 API 未变 |
| `README.md` | 仅 S1 / S2 实现状态 | 增加增量采集的实际范围 | 避免误称事件自动形成已完成 |
| `AGENTS.md` | 第 18 节仅 S2 事实 | 增加 EM-006 事实与剩余边界 | 不改变规则、权限或 Phase |
| `docs/MemoryHub_工程记忆分阶段实施方案_v0.1.md` | EM-006 待实现 | 标记采集前置完成、EM-007 待推进 | 同步当前顺序 |
| `docs/MemoryHub_工程记忆最小数据模型_讨论稿.md` | 采集暂存与游标待定 | 链接 Host 恢复材料，保留 SQLite 正式模型 | 不增加临时数据库表 |
| `docs/MemoryHub_工程记忆设计总览_v0.1.md` | S1 / S2 状态 | 同步会话边界与 S3 部分结果 | 产品目标和实现分开 |

Deleted：无。未修改后端源码、表结构、既有 Memory API 或依赖锁文件。测试生成的运行材料位于已忽略的 `.state/`。

## Why

先确认完整轮次能按会话可靠保存与恢复，再实现语义分段。否则“每轮保存一个事件”会违背连续话题规则，模型分析失败也容易造成原文丢失或重复归档。

确定性保障包括：

- 项目目录精确匹配；副本保存前重新检查开关与状态修订。
- 首次启用建立水位，半轮和历史不被误记为新完整轮次。
- 先写副本、刷新、回读，再发布该会话处理位置；崩溃后的重复写使用相同文件并核对内容。
- JSON 路径使用项目/会话 ID 的哈希；一个项目暂存目录只允许一个活跃进程持有。
- 暂存输入和正式事件分开，不自动修改 Anchor、Active Task 或长期知识。

真实冷读取测试暴露了 DSH 对缺省 `delegationDepth` 补零的差异。实现仅兼容这一已有原生等价规则，并保持首次来源头稳定；不放宽其他头字段的冲突检查。

## How to Test

在 `experiments/dsh-local/` 运行全部相关回归：

```powershell
node --experimental-strip-types --test plugins/turn-capture/test/*.test.mjs plugins/turn-probe/test/*.test.mjs plugins/service-bridge/test/*.test.mjs spikes/history-replacement.test.mjs
```

本轮结果：**35 passed**，其中新增采集测试 16 项，既有 Probe / Bridge / 替换实验 19 项；测试不调用模型。启动脚本通过 PowerShell 语法检查。后端代码未变，本任务不重复执行已经通过的 40 项后端测试。

关键恢复用例使用真实 DSH JSONL 持久化与原生冷读取：先保存副本，再模拟处理位置提交失败；关闭第一个 Context，创建没有在线会话的新 Context，从磁盘回读同一来源并完成处理位置提交，副本仍只有一份。

本插件完整复现说明见 [README](../experiments/dsh-local/plugins/turn-capture/README.md)。真实项目需要用户明确建立绑定、开启记录并指定项目 ID；本轮未执行这些长期启用操作。

## Known Limitations

- 这是待整理轮次采集，不是完整自动事件归档。没有话题判断、摘要生成、事件创建幂等、消费确认、暂存清理与正式事件删除联动；这些在 EM-007 中先细化后实现。
- 恢复只覆盖已登记会话；未登记、离线期间新建又结束的会话不会自动全量导入。原始来源也丢失且没有副本时无法回补。
- `updated_at` 暂作保守的授权变化指示。项目改名也会让未采集部分重新建立基线，跨基线半轮会跳过；如需独立授权世代，应作为明确的小任务增加，不偷偷改变既有表。
- 关闭是采集器观察开关后的停止行为，保存前会复查；它不是数据库开关与文件写入之间的跨系统原子事务。
- 读取的是 DSH 回放校验后的逻辑事件；DSH 自身可能平衡中断历史，不承诺与底层文件逐字节相同。轮外设置不收集，子 Agent 辅助会话暂不自动收集。
- 暂存目录目前没有管理 UI 或自动清理；不能宣称正式事件 Delete 已清理这些尚未归档的输入。原文仍留在 DSH，有效上下文未被替换。
- 持久化验证覆盖进程重启与写入失败；未证明断电、磁盘损坏、网络文件系统和 PID 重用下的自动接管。

## Architecture Impact

按 [决策 0003](decisions/0003-session-local-event-streams.md) 明确流边界。正式项目/事件/原文仍用原 SQLite；Host JSON 仅是 EM-006 规划中的本地恢复状态与待处理输入，不替换正式存储。未新增依赖、队列服务、云服务或自动 Resolver，不改写 DOCX 基线，不切换 Phase。

## Suggested Next Smallest Step

细化 EM-007 的单轮分析契约：输入当前事件临时摘要与新增完整轮次，输出延续或切换及结构化摘要。用户已确认先复用 DSH 当前会话模型，每轮额外一次分析；随后用固定样例验证四事件规则。
