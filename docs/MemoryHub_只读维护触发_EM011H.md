# EM-011-H：封存后的只读维护预检

日期：2026-11-08。Phase 1 保持不变。

## What Changed

接通显式可选的只读链路：正式收据确认封存 → 标记待检查 → 取得原生维护阶段 → 重新读取人工清单、日志与独立档案 → 现有预检 → 复核后发布报告。默认启动器不加载，正式项目未启用，没有真实替换、注入、删除或新增摘要请求。

用户确认首版通过按会话填写的人工文件提供项目约束、当前任务和预算，缺失/失效即停止，见[决定 0012](decisions/0012-explicit-session-plan-for-readonly-maintenance.md)。不会根据最新消息猜测必要项，文件不改变正式 Active Task / Anchor。

### 触发和调度

- TurnProcessor 仅在 accepted POST 或恢复收据确认、清理暂存后报告 projectId/endSeq；真实 sealed_event_id 才附带封存标识。deleted、不确定写入及普通 continue 不冒充封存。
- Capture 插件发出 memoryhub/turn-archived 进程内通知；可选 history-preview 仅对显式绑定项目接收。普通归档只刷新已有待检查的归档位置，避免后续轮次尚未归档造成的临时失败一直停住。
- 同一会话通知合并，成功后重复通知不重复读取；新封存可重新安排。忙或其他维护占用时不消耗尝试，后续状态/轮询再尝试。
- 手动 close 无推送，使用已观察会话的只读流状态变化检测，确认原事件仍 active + sealed 才标记。首次只建基线，不把已有历史全部当成新触发；不承诺漏通知恢复。

### 读取和发布

在 runMaintenance 内读取人工文件、原生 Query 快照、当前项目/流、完整轮次收据、事件及每页 100 条独立原文。项目、主目录、当前目录、会话与状态均受已有预检及适配器约束。

发布前重新核对文件指纹、项目/流/事件响应和原生位置/有效节点/内容代数，以及当前注册 Agent 对象、通知版本和取消信号。清单编辑、直接日志写入、Release/Delete、新封存或归档位置变化会停止或丢弃结果。卸载只取消并等待本插件在途读取，不取消用户 Agent 的其他活动。

完整报告经 memoryhub/history-preview 进程内事件发布；日志仅有状态、候选事件 ID 和阻止代码，不输出原文或必要文本。报告继续标记 executable=false / live_state_checked=false：这是有当前读取复核的预览，不是提交权限或跨系统原子快照。

### 证据

- 合成候选（本地 `evals/results/history-preview-trigger-2026-11-08/preview.md`）：真实临时 FastAPI / SQLite 档案和原生内存 Agent 的候选。
- 输入、报告、GET 列表、前后观察及指纹（本地 `evals/results/history-preview-trigger-2026-11-08/evidence.json`）：设置阶段写入合成资料；预检请求仅 GET，后端档案及原会话不变，模型入口零计数。
- [配置、人工文件与 patch 示例](../experiments/dsh-local/plugins/history-preview/README.md)：使用前需替换占位 ID、日志位置和原文。

## Files Changed

Created：

| File Path | Original Code | New Code / 内容 | Reason |
| --- | --- | --- | --- |
| `docs/decisions/0012-explicit-session-plan-for-readonly-maintenance.md` | 无 | 用户确认的人工文件输入规则 | 不自动推断长期必要项 |
| `evals/cases/history-preview-trigger.md` | 无 | 实现/首次运行前固定 Expected | 明确真实触发与停止条件 |
| `experiments/dsh-local/plugins/history-preview/src/index.mjs` | 无 | 显式插件、归档通知/手动封存发现、生命周期清理 | 接入当前 DSH 服务 |
| `experiments/dsh-local/plugins/history-preview/src/scheduler.mjs` | 无 | 有界按会话待检查、去重、原生维护、版本/取消/身份核对 | 不并行处理同一会话或发布旧结果 |
| `experiments/dsh-local/plugins/history-preview/src/source.mjs` | 无 | 人工清单、有界 GET、当前档案组装与复核 | 实际调用既有预检 |
| `experiments/dsh-local/plugins/history-preview/test/preview.test.mjs` | 无 | 24 项临时 API / 原生 Agent / 竞态保护 | 验证可用候选和保守停止 |
| `experiments/dsh-local/plugins/history-preview/test/host-load.test.mjs` | 无 | 实际 Host 可选加载及记录关闭检查 | 验证发布包真实加载 |
| `experiments/dsh-local/plugins/history-preview/README.md` | 无 | 文件契约、显式 patch、调试与限制 | 可操作说明 |
| `evals/results/history-preview-trigger-2026-11-08/evidence.json` | 无 | 合成当前输入/报告/只读核对/源码指纹 | 保存本次证据 |
| `evals/results/history-preview-trigger-2026-11-08/preview.md` | 无 | 人类可读候选 | 审查产出 |
| `docs/MemoryHub_只读维护触发_EM011H.md` | 无 | 本记录 | 汇报范围和限制 |

Modified：

| File Path | Original Code / 内容 | New Code / 内容 | Reason |
| --- | --- | --- | --- |
| `experiments/dsh-local/plugins/turn-capture/src/processor.ts` | POST 返回值忽略；恢复/成功报告无封存 ID | 核对 accepted 返回归属/位置，清理后提供项目和实际封存标识；恢复收据同样报告 | 区分归档轮次与封存事件，保留响应丢失后的通知 |
| `experiments/dsh-local/plugins/turn-capture/src/index.ts` | 仅打印处理状态 | 定义并发送 accepted 的进程内归档通知 | 给可选消费者接线，默认不加载新插件 |
| `experiments/dsh-local/plugins/turn-capture/test/processor.test.mjs` | 9 项协调检查 | 原四事件检查核对封存标识；新增丢响应恢复，共 10 项 | 不多次分析或虚报封存 |
| `experiments/dsh-local/plugins/turn-capture/README.md` | 无通知契约 | 追加封存/普通归档区别 | 明确现有采集范围 |
| `README.md` | 最新为 G | 增加 H 能力和 300 项结果 | 同步事实 |
| `AGENTS.md` | 无 H 事实记录 | 仅追加规则、结果和未实现边界 | 保持下一任务范围准确 |
| `docs/MemoryHub_工程记忆分阶段实施方案_v0.1.md` | 只读触发待实现 | H 已接通，提交/恢复仍待设计 | 不把预检当成生产退出 |
| `experiments/dsh-local/README.md` | 无 H 入口 | 增加配置/验证入口 | 可复查 |
| `experiments/dsh-local/evals/README.md` | 最新为 G | 增加证据与各层验证范围 | 不夸大 Host/模型验收 |
| `docs/MemoryHub_空闲维护边界验证_EM011G.md` | 下一步接触发 | 仅追加带日期的 H 后续记录 | 旧探针和工件不改判 |

Deleted：无。没有修改后端、Schema、依赖、预检算法、DSH 发布包、默认启动脚本、DOCX 基线或旧证据工件。

## Why

G 证明了原生维护接口，现有预检仍只有手工输入。H 用正式封存标识和显式人工资料把两者接通，同时保留只读边界。复用现有收据和 GET API，不新增后端事件总线、数据库表或外部队列。

## How to Test

在 `D:\computer\MemoryHub\experiments\dsh-local`：

```powershell
node --experimental-strip-types --test plugins/history-preview/test/*.test.mjs plugins/turn-capture/test/*.test.mjs
```

**51 passed**。新增 25 项新插件检查与 1 项原协调器收据恢复检查。覆盖真实临时来源、原生维护竞争、清单错误、必要项失效、读取中清单/日志/事件变更、新通知、卸载、旧身份、手动封存、普通归档不触发及真实 Host 加载。

Host 测试只验证显式插件能加载及项目记录关闭时不读历史；正常候选通过真实原生 Agent / 临时 API 组合验证。所有正常预检访问仅 GET，记录和原生观察前后相同；设置阶段 POST 仅写隔离库。没有发送真实模型请求。

读取中删除的首个测试失败来自测试 API helper 对 204 空响应解析 JSON，修正 helper 后原“删除即不发布”预期通过；没有放宽来源保护。

```powershell
node --experimental-strip-types --test plugins/history-preview/test/*.test.mjs plugins/memory-tools/test/*.test.mjs plugins/turn-analysis/test/*.test.mjs plugins/turn-capture/test/*.test.mjs plugins/turn-probe/test/*.test.mjs plugins/service-bridge/test/*.test.mjs evals/*.test.mjs spikes/*.test.mjs
```

完整相关回归 **300 passed / 0 failed**：此前 F 全套 259 + G 新增 15 + 本次 26。后端生产源码未变，未另跑此前 80 项后端测试。正式工程库未写入，临时服务和 Host 已结束。

## Known Limitations

- 当前只产生可选预检报告，未执行真实替换，未启用正式项目，没有管理页或持久输入审计历史。
- 必要项仍由人填写原文节点和文本；不证明已识别所有语义约束。人工文件不等于正式 Anchor / Active Task 治理。
- 只在进程内保存待检查/尝试状态，不保证重启、漏通知、长时间断网恢复。手动封存仅检测已观察会话变化；已封存旧历史不会在启动时全部重扫。
- 同一失败输入不无限重试；新日志/归档位置或新封存可重新安排。仅编辑文件不保证立即重试，没有专用重试 UI。
- 使用 5 秒取消信号，HTTP 遵守取消；文件/原生读取仍需返回，不能硬终止。原生维护不锁住其他直接写入或后端事务，多次复核仍不是原子保证。
- 最多 64 个待检查会话、64 个完整轮次、4096 条来源记录；人工文件 64 KiB，预检输入 1 MiB。超限停止，无静默裁剪。
- 不自动接收实验自报收据或 planningBases；尚无生产检查点依据托管，已有 replacement 仍保守停止。
- 新增流程不增加模型调用，但已开启的采集分析仍有原本费用；不产生新的语义准确率、总体召回率或 Token 节省结论。旧真实模型 PARTIAL 保留。

## Architecture Impact

人工文件按用户确认记录为决定 0012，仅为当前可选只读适配器输入。不改变正式存储、长期状态权限、Scope / Mandatory Invariant、DOCX 基线或 Phase。

## Suggested Next Smallest Step

设计真实替换的最小提交与恢复协议，明确规划依据/收据保存和失败对账顺序，先讨论再实施。

## 2026-11-08 后续记录：EM-011-I

[提交/恢复协议](MemoryHub_真实替换提交与恢复协议_v0.1.md)已形成；用户确认结果不确定时暂停后续模型请求、同库独立操作依据和 Delete 联动清理（决定 0013）。新增 3 项真实落盘观察、原生边界共 28 项通过，未改 H 源码、测试或工件指纹；H 仍只读。正式操作表、门控和真实执行仍未实现，未重复此前 300 项全套。
