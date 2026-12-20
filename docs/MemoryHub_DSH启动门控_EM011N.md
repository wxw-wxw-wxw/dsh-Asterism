# EM-011-N DSH 启动时接管暂停

验证日期 2026-11-09。

## What Changed

本地 Web 启动器新增 `-StartupGateProjectId`。启用后，AgentLoop 依赖门控就绪服务。门控先核对补丁指纹、项目 ID 和项目根目录，安装监听器后才发布就绪。缺少门控时，受保护的 Web Host 无法启动 AgentLoop。

DSH 在原生启动维护阶段等待 `agent/created`。对匹配项目的根会话，监听器在队列处理前读取 SQLite 暂停。已有记录时取得原生暂停，原消息继续保留。范围完全匹配且返回 `pause: null` 时，按原生唤醒行为继续。查询失败、超时、错误范围或查询期间目录变化都会使本次打开会话失败，未处理的队列仍可用于下次恢复。

绑定使用显式项目 ID、登记根目录、会话原始目录和有效目录。其他可识别的项目和子 Agent 跳过当前项目的查询。目录冲突或无法验证时阻止打开。请求只走本机 GET，禁止重定向和缓存，限制响应体大小。关闭工程记录不会改变已登记暂停。

## Files Changed

新增 5 个文件，修改 7 个文件，删除 0 个。

| File Path | Original Code | New Code | Reason |
| --- | --- | --- | --- |
| `evals/cases/startup-request-gate.md` | 无 | 启动、恢复、范围和异常验收预期 | 测试前固定预期 |
| `experiments/dsh-local/plugins/startup-gate/src/index.mjs` | 无 | 绑定检查、只读查询和启动监听 | 在原生队列取出前接管暂停 |
| `experiments/dsh-local/plugins/startup-gate/test/startup.test.mjs` | 无 | 15 项原生启动检查 | 验证查询等待、原生唤醒、JSONL 恢复及故障保留 |
| `experiments/dsh-local/plugins/startup-gate/test/host-load.test.mjs` | 无 | 2 项真实 Web Host 检查 | 核对依赖存在与缺失时的实际启动行为 |
| `docs/MemoryHub_DSH启动门控_EM011N.md` | 无 | 本记录 | 汇报交付和复验边界 |
| `experiments/dsh-local/start-dsh.ps1` | 可选加载 Probe、Bridge、采集和记忆工具 | 增加显式启动门控、补丁预检及 AgentLoop 依赖 | 防止已选择门控的 Host 跳过安装继续驱动 |
| `experiments/dsh-local/plugins/history-preview/test/preview.test.mjs` | 真实 SQLite 与原生维护的预检测试 | 增加按需 JSONL 夹具及 1 项 SQLite 到恢复会话的联测 | 验证真实持久记录和原生队列同时生效 |
| `README.md` | 进度到 M 的暂停存储 | 增加 N 入口 | 同步状态 |
| `backend/README.md` | 启动接管尚待完成 | 链接启动门控和后续范围 | 保持 API 使用说明准确 |
| `AGENTS.md` | 最新事实记录为 M | 追加 N 的验收结果 | 保存已验证范围 |
| `docs/MemoryHub_工程记忆分阶段实施方案_v0.1.md` | 待做启动接管 | 记录 N 与下一项只读对账 | 衔接实施顺序 |
| `experiments/dsh-local/README.md` | 无显式门控启动说明 | 增加启用与排错方式 | 便于本机复验 |

## Why

原生 AgentLoop 会在维护阶段等待 `agent/created`，这时新消息仍在队列。让 AgentLoop 依赖门控就绪，可以消除依赖插件加载顺序的窗口。查询成功且没有暂停时无需先拿凭据再释放，避免凭据释放主动唤醒本应待命的 `inject` 输入。查询失败时由原生工厂撤回会话初始化并保留队列，用户可在服务恢复后重试。

## How to Test

在 `D:\computer\MemoryHub\experiments\dsh-local` 运行以下单行命令。真实 Host 和 SQLite 联测使用临时目录及本机回环连接。

| 用途 | 命令 |
| --- | --- |
| 核对原生补丁 | `node scripts/patch-request-pause.mjs --mode status` |
| 原生启动定向检查 | `node --experimental-strip-types --test plugins/startup-gate/test/startup.test.mjs` |
| 完整 DSH 回归 | `node --experimental-strip-types --test --test-concurrency=4 plugins/startup-gate/test/*.test.mjs plugins/history-preview/test/*.test.mjs plugins/memory-tools/test/*.test.mjs plugins/turn-analysis/test/*.test.mjs plugins/turn-capture/test/*.test.mjs plugins/turn-probe/test/*.test.mjs plugins/service-bridge/test/*.test.mjs evals/*.test.mjs spikes/*.test.mjs` |

完整 DSH 回归 **348 项通过**，包含本次新增 **18 项**。真实临时 SQLite 通过现有 API 冻结依据并登记暂停。原生 JSONL 关闭后重新打开，门控接管记录，恢复前和恢复后排队的消息 ID 都保持原样。实验未发出真实模型请求。后端 119 项是 M 的验证，本任务使用其 API 完成联测。 [验收预期](../evals/cases/startup-request-gate.md)

首轮负向 Host 检查原本预期 Host 启动后拒绝创建会话。实际 Host 更早退出，并明确报告 `agent-loop` 缺少 `memoryhubStartupGate`。最终测试直接断言该启动失败，正向 Host 和真实 SQLite 恢复也在完整回归中通过。

## Known Limitations

- 门控需要显式开启。当前启动器保护已绑定 `test-workspace` 的项目，启动时本地服务必须可达。
- 这是会话打开和恢复时的检查。已运行会话的故障门控还需由后续提交流程接管。
- 当前已接管的暂停会保留到 Agent 结束。对账、解除以及真实替换属于后续任务。JSONL 验证覆盖正常关闭和恢复。

## Architecture Impact

沿用决定 0013 的持久暂停和决定 0014 的原生暂停接口。新增 DSH Host 适配层，使用已验证的本地运行时。 [决定 0013](decisions/0013-uncertain-commit-gate-and-sqlite-evidence.md) · [决定 0014](decisions/0014-local-native-request-pause.md)

## Suggested Next Smallest Step

实现按操作 ID 的只读对账，核对原生日志中的记录与已保存依据，确认之前保留暂停。
