# DSH 回答前的 Chat 意图分流

用 `-SessionLibraries` 启动后，已绑定的会话自动启用回答前的 Chat 意图判断和完成轮次的归档。仍由 DSH 启动 MemoryHub 本地服务。DSH 原生输入框、Enter、消息队列和压缩保持原样。

| 本轮情况 | Agent 的新检索范围 | 符合归档条件时的写入目标 |
| --- | --- | --- |
| 明确闲聊 | 绑定库、Chat | Chat |
| 工程任务、闲聊夹带工程任务、无法确认 | 绑定库 | 绑定库 |
| 点击「按所选库发送」 | 只查手动选择的库 | 仍按意图决定 |

回答前，插件用当前会话的提供方和模型读取本次用户文本，要求只回答 `CHAT`、`PROJECT` 或 `UNCERTAIN`。分类不传入历史、项目文件、搜索结果、附件或完整上下文。输入超过 8 KiB、没有可辨认的普通请求、分类返回异常或超时，默认使用绑定库；明确支持关闭思考的模型会在这次分类调用关闭思考，主回答配置不变。分类输出上限 64 Token，分类及查已有决定共享 3.5 秒时限，写入决定另有 1 秒时限。单条合格消息产生一次额外分类调用，搜索和读取工具共享结果。归档时另有原有摘要分析调用。

SQLite 按「DSH 会话 ID、请求 ID」保存分类标签，不保存分类请求正文。Agent 只会看到当轮授权的 `memory_search` / `memory_read` 结果；不会自动注入摘要，也不会清理此前已经进入 DSH 历史的工具结果。双库检索仍是现有字面检索，共用最多三个结果，Chat 有命中时保留一个位置；本轮双库结果不提供跨库翻页。按事件 ID 仍可回读获准的封存摘要和原文。

完成轮次后，归档再次用原始记录中的请求 ID 验证去向。多个人类输入合在同一轮时，该轮不会跨到 Chat。归档授权始终来自会话绑定库，Chat 没有全局录制开关。同一会话变更写入库时，前一个进行中的事件先在同一 SQLite 事务里封存。Debug → Chat → Debug 因此形成三个事件；切库、去重和归档一起提交，失败不会留下半封存状态。不同会话保持自己的事件边界。

手工验证用 `-SessionLibraries` 启动，新建并绑定库，再依次发送工程任务、明确闲聊和继续工程任务，核对工具结果及三个事件。已封存的错库事件可从时间线纠正。真实分类的逐条结果、延迟和 Token 用量另见 [Chat 意图真实模型验收](MemoryHub_DSH_Chat意图真实模型验收.md)。

首版后端 227 项通过、31 项跳过；DSH 工具、归档与服务桥接 78 项通过。Chrome 中实际使用原生 Enter 发送闲聊，临时库显示项目事件已封存、闲聊进入 Chat；手动选 Chat 搜索的工程消息仍归档到项目库。未调用付费模型或写入正式库。

本步变更文件：

| 范围 | 文件 |
| --- | --- |
| 新增分类与说明 | `experiments/dsh-local/plugins/memory-tools/src/prompt-intent.ts`、本页、`docs/MemoryHub_Chat意图分流验收草案.md`、`evals/cases/session-library-intent-zh.json` |
| SQLite 决定、项目隔离、归档事务 | `backend/app/models/{engineering,__init__}.py`、`backend/app/schemas/{libraries,turns}.py`、`backend/app/repositories/engineering.py`、`backend/app/services/{engineering,turns}.py`、`backend/app/api/libraries.py` |
| DSH 搜索与归档接线 | `experiments/dsh-local/start-dsh.ps1`、`plugins/memory-tools/src/{index,client,prompt-scope}.ts`、`plugins/turn-capture/src/{processor,session-capture}.ts`（插件路径相对于 `experiments/dsh-local`） |
| React 提示和测试 | `plugins/service-bridge/src/{index,session-library-client}.ts`、`plugins/memory-tools/test/tools.test.mjs`、`backend/tests/test_session_library_bindings.py`、开发路线链接 |

新增一张无正文 SQLite 表，沿用现有本地服务启动流程；无新依赖、无 DSH 原生补丁、无架构基线或阶段变更。
