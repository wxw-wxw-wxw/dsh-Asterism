# EM-012-E 工程事件退出与恢复

## What Changed

DSH 事件详情可将有效事件「退出使用」，也可将已退出事件「恢复使用」。操作成功后，详情更新状态，时间线按当前筛选、排序和页码刷新。已退出事件仍可在「全部状态」或「已退出使用」中回顾，默认工程记忆查询会排除该事件。

## Files Changed

| 文件 | 原有行为 → 新行为 |
| --- | --- |
| `backend/app/api/engineering.py`、`backend/app/services/engineering.py` | 事件状态接口按当前状态写入 → 也可在同一写入事务内校验读取时的版本。 |
| `experiments/dsh-local/plugins/service-bridge/src/{index,event-detail}.ts` | DSH Host 支持元信息保存 → 增加登录保护下的退出和恢复，绑定启动配置中的项目。 |
| `experiments/dsh-local/plugins/service-bridge/src/event-detail-client.ts` | 详情展示状态 → 可执行退出和恢复并刷新时间线，进行中的事件退出前显示确认。 |
| `backend/tests/{test_retrieval,test_turns}.py` | 增加旧版本冲突、有效筛选、原文保留和进行中事件解除归档关联的验证。 |
| `experiments/dsh-local/plugins/service-bridge/test/{bridge,host-bridge}.test.mjs` | 增加操作白名单、结果校验和 DSH 原生登录保护的验证。 |
| `backend/README.md`、`experiments/dsh-local/plugins/service-bridge/README.md`、`docs/MemoryHub_工程记忆分阶段实施方案_v0.1.md` | 更新接口、使用说明和实施进度。 |
| `docs/MemoryHub_工程事件退出与恢复_EM012E.md` | 新增本次实施记录。 |

## Why

退出使用让用户控制哪些历史可以继续参与记忆查询，同时保留摘要和原文供审计。界面写入附带详情版本，其他操作已更新事件时，后端返回冲突，界面重新读取详情和列表。遇到无法确认写入结果的情况，同样重新读取当前状态供用户核对。

## How to Test

在 `backend` 运行后端回归。

```powershell
.\.venv\Scripts\python.exe -m pytest -q
```

在 `experiments/dsh-local` 构建插件并运行桥接回归。

```powershell
node plugins/service-bridge/scripts/build-client.mjs
```

```powershell
node --test --test-concurrency=1 plugins/service-bridge/test/*.test.mjs
```

按 [DSH 启动说明](../experiments/dsh-local/plugins/service-bridge/README.md) 打开工程记忆。按「有效」筛选，进入一个封存事件并退出使用。返回后确认有效列表已移除该事件，再按「已退出使用」找到同一事件，核对其摘要和原文并恢复。返回后确认该事件重新出现在有效列表。

后端 **141 项通过**，DSH 桥接 **15 项通过**。使用真实 DSH Host、FastAPI 和临时 SQLite，在浏览器验证了封存事件的退出和恢复、状态筛选刷新、摘要和原文回查，以及进行中事件的退出提示和取消。测试使用合成数据，无模型请求。

## Known Limitations

界面一次绑定一个项目。进行中的事件退出时会解除当前会话的归档关联，恢复使用只恢复有效状态。工程记忆工具仍只查询有效且已封存的事件。已进入 DSH 会话的内容继续按现有工作集规则处理。

## Architecture Impact

None

复用 DSH 登录、事件表、归档规则和时间线查询。旧接口调用仍可省略版本。

## Suggested Next Smallest Step

在事件详情单独接通删除操作，并在确认时展示会清理的内容范围。
