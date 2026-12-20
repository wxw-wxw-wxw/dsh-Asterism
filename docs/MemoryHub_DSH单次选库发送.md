# DSH 单次选库发送

## What Changed

已绑定项目库的会话可以在输入区点「选择本次搜索库」，从 Chat、项目库和自建库选一项，点击「按所选库发送」。普通发送和 Enter 继续使用会话默认库。按钮沿用 DSH 会话的消息和排队接口，只在原生请求 ID 上加可识别标记。

选库写入 SQLite，使用会话 ID 与消息请求 ID 作为联合主键，不存草稿。相同选择可以重试，同一请求尝试改库返回冲突。DSH 真正从队列取出消息时，工具读取该请求的范围，保留到本轮结束；取消仍在排队的消息不会使其选库生效。选库记录缺失或同一 DSH 轮次混有不同的显式请求时，关闭该轮余下的记忆查询。

## Files Changed

- `backend/app/{models,schemas,repositories,services,api}`：增加消息选库记录与回读入口，复用既有库内检索和原文校验。
- `experiments/dsh-local/plugins/prompt-library-id.mjs` 与 `memory-tools/src`：在原生消息出队时按请求区分作用域，限定搜索和读取。
- `experiments/dsh-local/plugins/service-bridge/{src,scripts}`：增加经过 DSH 登录认证的选库接口和 React 发送操作。
- `backend/tests/test_session_library_bindings.py` 与 DSH 相关测试：核对重试、范围隔离、队列顺序、取消与混合消息。

## Why

同一个会话可以在多个窗口发送不同的消息。每条请求保存自己的选库，避免一个窗口把另一个窗口即将发送的库改掉，也不需要在 DSH 对话正文里写入控制指令。原生队列对请求 ID 去重，插件重试沿用同一身份。

## How to Test

用 `-SessionLibraries` 启动 DSH，从「新建记忆会话」打开一个绑定了项目库的会话。选择 Chat 后点「按所选库发送」，再用普通发送发一条消息。若两个库都有同一关键词，第一次搜索只能从 Chat 返回，第二次从会话项目库返回。也可用已知的另一库事件 ID 试回读。

真实 Chrome 用离线模型替身验证了选 Chat 和 DSH 接收消息。DSH 工具 30 项、Host 桥接 21 项通过，包含缺失选择不回退、选库重试、跨会话隔离及混合消息探针。

## Known Limitations

- 显式发送首版支持普通文本并使用队列；附件、引用、斜线命令可走普通发送。
- 选库只管本轮新执行的搜索与回读。已经进入 DSH 会话历史的内容仍遵循原生上下文和压缩。严隔离项目使用不同会话。
- 显式选库不决定归档目标。Chat 和新建库如果还没有历史资料，查询自然为空；意图识别和自动归档是下一阶段。
- 发送取消或未确认时可以留下无正文的选库记录；尚无独立的清理界面。

## Architecture Impact

在同一 SQLite 新增一张无正文的消息选库表。复用 DSH 已有会话和出队事件，没有修改 DSH 原生文件，也未引入新依赖。

## Suggested Next Smallest Step

让已完成的 DSH 轮次使用持久会话绑定写入项目事件库，先验证同一轮次重复送达不会重复归档，再引入 Chat 意图分流。
