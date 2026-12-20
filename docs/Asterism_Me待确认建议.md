# Me 待确认建议

用 `-SessionLibraries` 启动 DSH，在已绑定记忆库的会话发送「记忆建议：我偏好简洁回复」。Agent 可根据这条消息提交一项偏好或个人资料。打开「记忆库 → Me · 个人记忆 → 待确认建议」，点击「审阅建议」修改类型、标题或内容，再点「确认保存」。也可以「丢弃建议」并确认。面板提供跳回来源会话的入口和原始日志位置。

只有一条明确用 `记忆建议：`、`Me 建议：` 或 `Me suggestion:` 开头的普通文本时，Agent 才能调用 `memory_me_suggest`。手动选库发送不开放提议工具。提议不需要授权查询 Me。待确认内容仅出现在用户的审核面板，确认后才进入个人记忆和可授权的搜索范围。同一消息重复调用最多排入一次，待确认队列最多容纳 20 条。审核完成后清空建议正文，保留身份和处理结果用于去重。

提议轮次不参与自动归档，也不触发 Chat 意图分类。原始用户消息和工具记录由 DSH 本身保存。打开来源会话后可按日志位置核对正文。此版本由用户通过消息前缀发起提议，后台自动提取未接入。

| 修改范围 | 文件 |
| --- | --- |
| SQLite 建议与人工审核 | `backend/app/models/me.py`、`backend/app/models/__init__.py`、`backend/app/api/me.py` |
| DSH 提议、采集及边界识别 | `experiments/dsh-local/plugins/memory-tools/src/{client,index}.ts`、`experiments/dsh-local/plugins/turn-capture/src/collector.ts`、`experiments/dsh-local/plugins/me-suggestion-request.mjs` |
| 面板和 Host 桥接 | `experiments/dsh-local/plugins/service-bridge/src/{client,me-client,me,index}.ts` |
| 回归与文档 | `backend/tests/test_me.py`、`experiments/dsh-local/plugins/memory-tools/test/tools.test.mjs`、`experiments/dsh-local/plugins/turn-capture/test/capture.test.mjs`、本页、Me 使用说明与开发路线 |

沿用现有 SQLite 初始化和 DSH 工具注册。新增一张建议表，无新依赖或架构切换。

Chrome 通过离线模型实际提交两条建议，验证一条经编辑后确认，另一条经确认丢弃。后端回归 231 项通过、31 项跳过。验收使用临时库。
