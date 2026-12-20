# Asterism Me 个人记忆

用 `-SessionLibraries` 启动 DSH。从「记忆库」下拉框切到「Me · 个人记忆」，可以新建偏好或个人资料、编辑、退出使用、恢复或确认删除。也可以从项目库、Chat 或自建库的归档原文选择「保存为个人记忆」或「审阅并保存助手建议」。编辑好标题和内容，点击「确认保存」后条目才可用。带出处的条目可回看对应 DSH 会话、原文日志位置和归档事件。

在会话输入框附近点击「允许本会话查询 Me」后，同一会话的 Agent 可按需调用 `memory_me_search`。权限随会话保存。其他会话默认关闭，退出使用的条目不参与查询。手动使用「按所选库发送」的当轮只查选择的库。Me 首版按标题和内容匹配连续文字，每次返回最多三条。

权限撤回后，工具会重新校验权限，已经取得的结果仍存在 DSH 会话历史中。直接调用 Me 的轮次会跳过 Asterism 自动归档，下一轮正常恢复。后续对话仍可能引用已经进入 DSH 历史的内容。手动输入的个人资料若出现在普通闲聊或工程讨论里，仍可能按普通轮次归档。需要把资料直接写入 Me 时，可在 Me 面板创建条目。 [待确认建议用法](Asterism_Me待确认建议.md)

存储复用 `MemoryItem`，用独立关系登记 Me 成员及来源，通用记忆接口过滤这些成员。Me 每条最多 120 字标题和 1,000 字正文，修改校验版本及更新时间。归档纠正后原文关系跟随记录，删除原文时清除引用。本人确认保存的 Me 条目继续保留，可以单独删除。沿用现有 SQLite 初始化，无新依赖。

```powershell
.\experiments\dsh-local\start-dsh.ps1 -SessionLibraries
```

测试时在 Me 新建一条容易定位的偏好。用新会话确认查询默认关闭，授权后让 Agent 查该偏好，撤回后检查工具查询被拒。可在临时归档来源上验证确认保存、原文回查和切库后的引用。

| 修改范围 | 文件 |
| --- | --- |
| 条目、授权、来源 | `backend/app/{api,models}/me.py`、`backend/app/models/__init__.py`、`backend/app/main.py`、`backend/app/repositories/memory.py`、`backend/app/{schemas,services}/retrieval.py` |
| DSH 面板及桥接 | `experiments/dsh-local/plugins/service-bridge/src/{me,me-client,index,client,session-library-client,event-detail,event-detail-client}.ts`、`scripts/build-client.mjs`（相对于该插件） |
| 只读工具和采集 | `experiments/dsh-local/plugins/memory-tools/src/{client,index}.ts`、`experiments/dsh-local/plugins/turn-capture/src/collector.ts` |
| 回归与文档 | `backend/tests/test_me.py`、`experiments/dsh-local/plugins/memory-tools/test/tools.test.mjs`、`experiments/dsh-local/plugins/turn-capture/test/capture.test.mjs`、开发路线及本页 |

后端回归 230 项通过、31 项跳过，DSH 相关回归 48 项通过。Agent 工具测试使用临时 SQLite 和 DSH 执行器，验证授权后读取、撤回后拒绝，以及直接调用 Me 的轮次被略过。未使用正式库或付费模型。架构沿用本地服务、SQLite 和 DSH 插件。
