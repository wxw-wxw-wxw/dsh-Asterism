# DSH 会话自动归档

## What Changed

用 `-SessionLibraries` 启动后，会话绑定项目库或自建库即自动登记归档。每个 DSH 会话独立划分事件。登记后采集符合条件的完整轮次，复用当前会话的模型分析、原文副本、去重收据和事件封存。普通工程对话写入绑定库，明确闲聊写入 Chat。单次选库影响该轮的新查询范围，写入目标继续由会话绑定及意图决定。

## Files Changed

- `experiments/dsh-local/start-dsh.ps1`：多库模式载入自动归档和 Chat 判定，同时由 DSH 管理本地服务。
- `experiments/dsh-local/plugins/turn-capture/src/{session-capture,collector,processor}.ts`：按会话复用采集、暂存、分析和收据；无用户输入的轮次不触发分析。
- `experiments/dsh-local/plugins/service-bridge/src/{index,session-libraries,session-library-client}.ts`：显示绑定库的归档说明和用量提示。
- `backend/app/{api,schemas,services}`、`backend/tests/test_session_library_bindings.py`：提供并验证按绑定收录及封存。逐文件说明见 [归档入口](MemoryHub_DSH会话库归档入口.md)。

## Why

搜索范围和保存位置有不同用途。用户为一条工程消息查看 Chat 时，该对话依然归入当前项目。明确的闲聊会归入 Chat。

## How to Test

```powershell
pwsh -NoProfile -File D:\computer\MemoryHub\experiments\dsh-local\start-dsh.ps1 -Port 3081 -SessionLibraries
```

用「新建记忆会话」绑定项目库并直接发送。可以选择 Chat 再点「按所选库发送」，发送一条工程消息，核对实际写入绑定项目库。随后发送明确闲聊，核对项目事件封存、闲聊写入 Chat。

首版后端完整回归 225 项通过、31 项按环境跳过；DSH 工具 30 项、桥接 21 项、采集 26 项通过。首版 Chrome 验收使用本地模型替身和临时 SQLite。

改为恒开启后，后端 314 项回归通过，DSH 相关 74 项通过、1 项按环境跳过。隔离启动检查确认多库模式同时加载归档和意图识别。DSH 调度器回归验证了后台绑定查询尚未完成时可采集第一个新轮次，先前对话没有补录。本轮没有调用真实模型或写入正式库。

## Known Limitations

- 每个符合条件的归档轮次追加一次模型分析。首次登记只采集新轮次，旧对话仍在 DSH 会话中。
- 最后一个事件保持进行中，切换话题或通过本地封存接口才成为可检索的历史。Knowledge 及受保护的 Me 操作沿用既有的归档排除规则。
- 分析失败保留诊断和待处理记录，后台不会反复调用模型。可以在多库时间线查看已归档事件。

## Architecture Impact

使用现有 SQLite 和 DSH 原生会话日志。复用已有事件与归档事务，无 DSH 原生改动、无新增依赖。

