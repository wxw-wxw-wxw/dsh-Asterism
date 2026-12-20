# EM-011-G：DSH 原生空闲维护边界验证

日期：2026-11-08。Phase 1 保持不变。

## What Changed

用固定 DSH `0.2.2-rc.1` 的真实 AgentRegistry / AgentLoop、SessionStore、投影、Prompt、Tools 和空工具原生执行器，验证空闲维护接入边界。所有输入均为内存合成资料，轮次在 pre-step 被拒绝，模型入口另设强制拒绝计数；不创建真实任务、加载用户 profile 或执行历史替换。

[Expected](../evals/cases/maintenance-boundaries.md)在对应探针运行前固定。逐项观察（本地 `evals/results/maintenance-boundaries-2026-11-08/preview.md`）与事件轨迹、实现及原生包指纹（本地 `evals/results/maintenance-boundaries-2026-11-08/evidence.json`）已独立归档。

### 已确认的接入行为

| 观察 | 工程含义 |
| --- | --- |
| runMaintenance 回调在同步取得阶段后立即开始；维护时公开仍 idle | 使用该 API 原子争取阶段，不能先看 idle 就直接修改 |
| 重复维护或 driver running 时同步抛错 | 捕获获取失败，保留待检查状态，等待后续机会；不并行跑同一 Agent 的维护 |
| followup / steer 在维护后才唤醒；inject 本身不唤醒 | 已输入消息保留在原生 inbox，不需要自己另造输入队列 |
| whenIdle 等待维护及之后释放的 driver，但不预留阶段 | 等待返回后仍可能被别的输入抢先；最终以 runMaintenance 成功取得阶段为准 |
| turn/end 通知时 driver 仍 running | 归档/封存通知只标记待检查，不能把该通知当执行许可 |
| 维护抛错传给调用方，但 whenIdle 不转报它 | 分别处理维护 Promise 和静止等待，不能把静止等同成功 |
| cancel 只发送 signal，可选择清空或保留 inbox；不强制结束回调 | 每次异步等待后及后续变更前核对取消；任务不配合会继续占用维护阶段 |
| dispose 取消并等待维护，再注销 Agent | 卸载不能假装同步完成；应停止安排新维护并等待已有任务退出 |
| 直接 Session.append 仍可改变日志和有效节点 | 维护仅互斥同一 Agent driver；输入快照必须在取得窗口后重新读取，变更前再次核对 seq、surface 等观察 |
| 已注销但仍被持有的旧 Agent 对象可调用 runMaintenance | API 不提供对象存活证明；需核对注册表当前对象和插件生命周期 |
| 另一 Agent 可同时驱动 | 这是会话级互斥，不是整个项目或进程的锁 |

这些是原生行为和后续接入约束，没有新增生产锁、后台监听器或自动预检链路。直接 Session 写入及跨服务状态变化仍可能发生，重新复核也不能被宣传为跨系统原子事务。

## Files Changed

Created：

| File Path | Original Code | New Code / 内容 | Reason |
| --- | --- | --- | --- |
| `evals/cases/maintenance-boundaries.md` | 无 | M1—M14 固定预期 | 先定义可观察行为 |
| `experiments/dsh-local/spikes/maintenance-boundaries.mjs` | 无 | 隔离原生服务、14 项探针、可手动释放的等待、零模型/零替换及无 Agent 错误断言 | 验证真实调度器，不模拟锁 |
| `experiments/dsh-local/spikes/maintenance-boundaries.test.mjs` | 无 | 14 项探针与 CLI 防覆盖检查 | 可重复验证 |
| `experiments/dsh-local/scripts/probe-maintenance-boundaries.mjs` | 无 | 执行观察并保存轨迹/指纹/预览，已有目录拒绝覆盖 | 人工审查与版本追溯 |
| `evals/results/maintenance-boundaries-2026-11-08/evidence.json` | 无 | 14 项 PASS 观察、事件轨迹及指纹 | 记录本次原生事实 |
| `evals/results/maintenance-boundaries-2026-11-08/preview.md` | 无 | 人类可读逐项结果 | 回顾边界 |
| `docs/MemoryHub_空闲维护边界验证_EM011G.md` | 无 | 本记录 | 汇报结果与限制 |

Modified：

| File Path | Original Code / 内容 | New Code / 内容 | Reason |
| --- | --- | --- | --- |
| `README.md` | 最新为 F | 增加 G 事实与独立测试范围 | 不将原生接口等同完整生产接入 |
| `AGENTS.md` | 无 G 事实记录 | 仅追加原生观察及未实现边界 | 供后续任务遵守 |
| `docs/MemoryHub_工程记忆分阶段实施方案_v0.1.md` | 维护边界待验证 | G 已观察，下一步只读触发接线 | 保持推进顺序准确 |
| `experiments/dsh-local/README.md` | 无 G 入口 | 增加探针/证据命令 | 支持复跑 |
| `experiments/dsh-local/evals/README.md` | 最新为 F | 增加本组说明和证据入口 | 区分快照、原生调度与模型验证 |
| `docs/MemoryHub_旧事件推进_EM011F.md` | 下一步验证维护边界 | 仅追加带日期的 G 后续记录 | 保留原 F 结果 |

Deleted：无。没有修改任何既有生产源码、快照预检实现/测试、DSH 发布包、依赖、后端、Schema、默认启动配置、DOCX 基线或旧证据工件。

## Why

只读快照中的 idle 字段无法保证接下来不会开始新轮次。原生接口已经具备会话阶段互斥，先验证并复用它，避免另造与原生调度不一致的锁。同时明确它不保护哪些写入，避免后续把“取得维护阶段”误当作完整安全提交。

## How to Test

在 `D:\computer\MemoryHub\experiments\dsh-local`：

```powershell
node --test spikes/maintenance-boundaries.test.mjs spikes/history-exit-boundaries.test.mjs spikes/history-replacement.test.mjs
```

结果 **25 passed / 0 failed**：14 项新原生观察、1 项 CLI 保护、10 项既有原生替换边界。每个新观察核对模型入口计数为零、无 request/header、step/start、assistant/message 或 replace，所有 Agent 与作用域结束后释放。

初版组合缺少原生工具执行器，进入 pre-step 前失败；已补齐当前已安装的原生服务，并增加独立 Agent 错误捕获，防止把异常轮次当成调度成功。Session 普通 append 不增加 contentGeneration，验证改用实际日志位置及节点列表变化；Expected 中的“日志/有效历史可变化”未改变。旧结果未改判。

```powershell
node scripts/probe-maintenance-boundaries.mjs
```

只写新建 `.state/maintenance-boundaries-随机标识/`；旧 run-id 拒绝覆盖。保存事件类型、位置、操作元信息和合成消息 ID，不保存正文或供应商配置。十四项原生结果均 PASS。

本次只增加实验探针和文档，未重复此前 **259 项完整回归**或 80 项后端测试；不把本次 25 项与旧 259 项相加宣称已运行新的全套。

## Known Limitations

- 使用真实原生调度器，但没有启动完整 Host/UI、远程 Client 或真实模型。pre-step 拒绝并非正常编码任务完成。
- runMaintenance 只管同一 Agent driver；同进程 Session 写入、其他进程、SQLite 状态变更与持久化失败未被锁住。
- 取消是协作式的；超时或 AbortSignal 不能硬中止任意 JavaScript 工作，更不自动回滚已产生的副作用。
- whenIdle 不是某条消息的交付凭证或错误报告；公开 idle 不证明没有维护任务，旧对象可调用方法不证明仍被注册。
- 没有生产触发器、待检查状态、最终状态复核、来源依据托管、真实替换或崩溃恢复。长期状态权限、必要信息识别和预算治理尚未因此完成。
- 没有新增模型请求、正式库写入、召回率或 Token 节省证据；既有真实模型 PARTIAL 保持不变。

## Architecture Impact

None。验证既有 EM-011-A 推荐的原生维护入口及其限制，不新增架构决定，不改变 DOCX 基线或 Phase。

## Suggested Next Smallest Step

接入最小只读维护触发器：封存通知只标记待检查，取得空闲阶段后读取最新资料重新预检，不执行历史替换。

## 2026-11-08 后续记录：EM-011-H

[H 只读维护触发](MemoryHub_只读维护触发_EM011H.md)已接通可选链路，必要项/预算按用户确认来自人工文件；新增 26 项、采集/预检组 51 项、完整相关回归 300 项通过。仍未执行替换、启用正式项目或改变 G 原生探针、源码和既有工件指纹。原生维护并非全局写锁、存活证明或跨服务事务的限制继续适用。
