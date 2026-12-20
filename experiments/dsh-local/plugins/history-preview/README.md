# 封存后的预检与可选历史退出

接收 `memoryhub/turn-archived` 的真实封存标识，等待原生维护窗口后，读取人工必要信息文件及最新日志和独立档案。默认只发出 `memoryhub/history-preview` 进程内事件和脱敏状态日志。

默认启动器不加载本插件。没有额外模型调用；已经启用的自动采集/分析仍按原规则工作。

## 人工文件

使用 UTF-8 JSON，最多 64 KiB，最多 64 个会话。每个会话明确填写必要信息和估算预算；下例 ID、节点位置和文本都必须替换成实际资料：

```json
{
  "version": 1,
  "project_id": "00000000-0000-0000-0000-000000000000",
  "sessions": [{
    "session_id": "actual-dsh-session-id",
    "estimated_token_limit": 1800,
    "required": [
      {"id": "constraint", "kind": "project_constraint", "seq": 3, "text": "实际原文中的项目约束"},
      {"id": "task", "kind": "current_task", "seq": 42, "text": "实际原文中的当前任务"}
    ]
  }]
}
```

seq 是日志记录位置，不是对话轮次号；text 必须仍出现在该有效节点中。必须有且仅有一个 current_task，并有 project_constraint；可额外标注 current_work。不会自动换成最近一条用户消息，也不会修改正式 Active Task / Anchor。预算只衡量声明的必要文本和候选检查点估算，不是整轮模型请求的精确上限。

文件缺失、项目/会话不符或预算无效，输出 preview-paused；必要项过期由已有预检输出 blocked。已暂停的同一输入不会持续重试；后续原生日志或已归档位置变化、新封存通知可重新安排。仅改文件不保证立刻重试，没有管理页上的“重试”按钮。

## 配置与加载

入口为 `src/index.mjs`，需要原生 agents / sessions / sessionQuery / workingDirectory 服务。配置字段包括 projectId、绝对 planFile、可选的本地 HTTP backendUrl（默认 8000）及 intervalMs（默认 2000，至少 100）。后端项目需 capture_enabled=true，Session 主目录和当前工作目录均须精确匹配项目根目录。

可在本实验 `.state/history-preview.patch.yml` 保存以下 JSON 形式的 DSH patch，替换占位项目 ID 和文件路径：

```json
[{"insert":[{"id":"memoryhub-history-preview","name":"D:/computer/MemoryHub/experiments/dsh-local/plugins/history-preview/src/index.mjs","config":{"projectId":"00000000-0000-0000-0000-000000000000","planFile":"D:/computer/MemoryHub/experiments/dsh-local/.state/preview-plan.json"}}]}]
```

在 `D:\computer\MemoryHub\experiments\dsh-local`，停止已占用 3080 的实验实例后，以隔离配置加载：

```powershell
$env:DSH_HOME='D:\computer\MemoryHub\experiments\dsh-local\.state'; $env:DSH_AGENTS_HOME='D:\computer\MemoryHub\experiments\dsh-local\.state\agents'; node node_modules/@deepseek-ai/dsh/lib/bin.js web --patch .state/history-preview.patch.yml --host 127.0.0.1 --port 3080 --no-open
```

这条命令只加载预检插件。自动封存通知需要另外明确加载已有 turn-capture 并启用分析；不会替用户启用。手动封存检测通过只读轮询实现：仅观察当前存活、绑定会话，首次只建立基线；观察到原当前事件变化后，回读原事件确为 active + sealed 才通知。Release/Delete 不冒充封存；未承诺断网、重启期间的漏通知恢复。

### 显式执行模式

使用受控测试项目，事先准备有效会话计划，并确认两个原生补丁已经应用。以下命令将同一项目用于自动归档、记忆工具、启动恢复及历史退出。启用 `-AnalyzeEvents` 会使用会话模型分析新轮次。历史退出自身不调用模型。

```powershell
$projectId = Read-Host 'Project ID bound to test-workspace'; .\start-dsh.ps1 -CaptureProjectId $projectId -MemoryProjectId $projectId -StartupGateProjectId $projectId -AnalyzeEvents -HistoryExitPlanFile .state/preview-plan.json
```

执行模式另需同项目、同后端的启动恢复服务。成功后可从最新日志继续预检下一个片段。无有效依据、用户消息已排队或任一边界条件变化时停止。处于未解决暂停的会话仍保留输入；重新打开时最多自动对账一次。 [S5 实施与验收](../../../../docs/MemoryHub_S5_上下文工作集实施与验收.md)

## 边界与调试

- `preview-ready` 记录状态、候选事件 ID 和阻止代码，不打印原文/必要文本。完整报告通过 `memoryhub/history-preview` 进程内事件提供，尚无管理页或持久审计历史。
- 同一会话重复封存合并；普通归档只刷新已有待检查的处理位置，不自行创建封存触发。
- 取得维护阶段后读取最新清单、日志、收据、事件和原文，再复核清单指纹、项目/流/事件状态和原生观察。原生锁不管其他直接写入，复核也不是跨系统事务；报告仍固定 executable=false / live_state_checked=false。
- 预览使用 5 秒取消信号，执行窗口使用 12 秒。文件和原生读写仍需自身返回。最多 64 个完整轮次、4096 条独立记录，每页 100 条，完整预检输入 1 MiB。当前档案收集最多 4 MiB，先前冻结依据按每份 1 MiB、最多 16 份单独读取。超限停止。
- 执行模式用已提交回执复核生产检查点。未知原生替换或实验检查点会阻止退出。
- 待检查通知只在当前进程保存。启动恢复只针对已登记的持久暂停。

## 验证

```powershell
node --experimental-strip-types --test plugins/history-preview/test/*.test.mjs plugins/turn-capture/test/*.test.mjs
```

51 项通过，包括真实临时 FastAPI / SQLite、原生 Agent 维护和真实 DSH Host 加载；完整相关离线回归 300 项通过。测试写入只在设置阶段发生于隔离库，预检访问仅 GET，原会话/档案不变。见[实施记录](../../../../docs/MemoryHub_只读维护触发_EM011H.md)和合成预览（本地 `evals/results/history-preview-trigger-2026-11-08/preview.md`）。
