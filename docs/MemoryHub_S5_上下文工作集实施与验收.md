# S5 工程记忆工作集

## What Changed

- 在明确启用的固定版 DSH 中，归档确认封存后由会话空闲维护触发。最早旧事件逐段退出有效历史。人工声明的必要节点、原生注入、当前事件和最近一个封存事件保留。最早事件仍有无法安全退出的普通对话时停止。
- 一次操作先核对归档、冻结依据并取得会话暂停，再登记写入意图。单次原生追加完成后，通过实际写者绑定、flush 和独立 JSONL 回读确认。SQLite 在同一事务登记无正文终态并清除本操作的持久暂停。进程内只释放本操作取得的暂停凭据。
- 重启先接管持久暂停，再为同一操作最多执行一次自动对账。已登记意图而日志无匹配记录时保持暂停。确认尚未调用 append，或重启时事务能确认从未登记应用意图，才允许标记 aborted。响应丢失按同一操作 ID 回查，不重放 append。
- 原生检查点只显示事件 ID 和核对当前代码、版本的提示。Agent 需要证据时可用项目内 `memory_search` 获取限量摘要预览，再用 `memory_read` 读结构化摘要或按页回查原文。连续退出重算此前已提交操作的冻结规划，验证记录指纹、范围和事件依赖。

## Files Changed

| 文件 | 原有行为 → 本次变化 |
| --- | --- |
| `backend/app/models/{context_operation,__init__}.py`、`backend/app/schemas/context_operations.py`、`backend/app/repositories/context_operations.py`、`backend/app/services/context_operations.py`、`backend/app/api/context_operations.py` | 已有冻结依据、暂停和意图 → 新增终态和一次恢复尝试，加上生产检查点依赖核对。 |
| `experiments/dsh-local/plugins/history-preview/src/{index,scheduler,source}.mjs`、新增 `{checkpoints,execute}.mjs`、`experiments/dsh-local/evals/history-exit.mjs` | 只读预检 → 显式执行、提交后继续预检、生产检查点回验。 |
| `experiments/dsh-local/plugins/operation-readback/src/index.mjs`、新增 `{client,reconcile}.mjs`、`experiments/dsh-local/plugins/startup-gate/src/index.mjs` | 只读屏障与启动时暂停 → 在现有维护窗口内核对并按终态恢复。 |
| `experiments/dsh-local/start-dsh.ps1`、`experiments/dsh-local/plugins/history-preview/README.md`、`backend/README.md`、`AGENTS.md`、`docs/MemoryHub_工程记忆分阶段实施方案_v0.1.md` | 更新显式配置、审计接口与当前验收边界。 |
| 新增 `backend/tests/test_operation_commits.py`，更新 `backend/tests/{test_context_operations,test_session_request_pauses}.py`、`experiments/dsh-local/evals/history-exit-fixture.mjs`、`experiments/dsh-local/plugins/history-preview/test/preview.test.mjs`、`experiments/dsh-local/plugins/startup-gate/test/host-load.test.mjs` | 验证终态事务、重启、实际模型入口和 Web Host 加载，并保留旧行为回归。 |

## Why

原生 JSONL 和 SQLite 各自独立提交。把意图、观察和终态分开，才能在失败时知道是否可以恢复。检查点只保留引用，使 Release / Delete 后不会继续从检查点发送历史摘要。未归档的 inbox 正文只有在逐字匹配独立归档的用户消息时才能进入冻结依据，避免将未接收或撤回的文本带进操作存储。

## How to Test

在 `backend` 运行后端回归。

```powershell
.\.venv\Scripts\python.exe -m pytest -q
```

在 `experiments/dsh-local` 运行 DSH 回归。真实替换和恢复测试需要已审阅的两层可回滚补丁。

```powershell
node --experimental-strip-types --test --test-concurrency=2 plugins/operation-readback/test/*.test.mjs plugins/startup-gate/test/*.test.mjs plugins/history-preview/test/*.test.mjs plugins/memory-tools/test/*.test.mjs plugins/turn-analysis/test/*.test.mjs plugins/turn-capture/test/*.test.mjs plugins/turn-probe/test/*.test.mjs plugins/service-bridge/test/*.test.mjs evals/*.test.mjs spikes/*.test.mjs
```

十步用例检查第八步的原生请求，随后让替身走真实的工具调用、分页和原生回合继续。合成结果写入本次测试目录的 `s5-ten-step.json`。可通过同一用例比较旧历史未退出时与退出后的模型入口消息。

| 检查 | 结果 |
| --- | --- |
| 后端全量及最终定向回归 | 132 项通过。最终相关 39 项复验通过。 |
| DSH 全量及最终定向回归 | 376 项通过，包含真实 Web Host 的启动依赖验证。之后新增的追加后抛错用例和 3 项关键联测复验通过。 |
| 十步任务第八步首个请求 | 退出两个旧事件后，消息 JSON 从 10,810 降到 3,632 字节。项目约束和当前任务仍在，旧排查原文和闲聊均退出。 |
| 按需回查 | 先读摘要，再沿续读位置取到历史排查细节。后续请求持续保留必要项，任务完成到第十步。 |

## Known Limitations

- 仍用人工会话清单声明必要项。首个请求可以看见事件引用，摘要和原文按需获取。默认每轮的摘要自动选择、预注入和真实模型自主召回率没有验收。
- 无可靠依据时保留原文并停止退出。范围包括未知原生替换、原生压缩交错、冻结输入超过 1 MiB、会话超过 64 个接受轮次或 16 个生产检查点等。DSH 自身的压缩继续按原机制工作。
- Release / Delete 禁止再从相关工具提供该事件。已经交给 DSH 的工具结果或其衍生内容仍可能出现在原生历史中；历史指针、DSH 原始日志和此前已发送内容另有生命周期。
- 自动恢复只尝试一次。结果不明时继续暂停，保留原消息与审计供人工核对。此次没有提供通用强制解锁。端点只供受信任的本地适配器使用，当前本地 API 无认证。
- 结果使用合成任务、真实本地 FastAPI / SQLite / JSONL 和模型替身。输入大小是消息 JSON 字节数，估算预算也独立于服务商计费。未启用正式项目或写正式库。

## Architecture Impact

沿用已批准的决定 0008–0015 和既有提交协议。只新增两张 SQLite 表，复用已有的本地服务和原生补丁。没有新增 DSH 原生接口。

## Suggested Next Smallest Step

代码审核先沿 `executeHistoryExit` 和 `reconcileApplied` 检查追加前的最终复核、终态事务及释放暂停的顺序。
