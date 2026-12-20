# EM-012-B 工程事件只读详情

## What Changed

时间线的事件标题可以打开只读详情。详情区分封存摘要和进行中状态，分别展示事实、决定、建议、假设、结果和下一步。只有用户展开原文才读取来源页，长文本可按页续读。返回时间线时保留原筛选与页码。

## Files Changed

| 文件 | 原有行为 → 新行为 |
| --- | --- |
| `backend/app/{api,schemas,services}/retrieval.py` | 已有查询与轮次原文接口 → 新增固定项目和事件的可见原文分页，复用已有归档和文本投影。 |
| `experiments/dsh-local/plugins/service-bridge/src/{index,timeline}.ts`，新增 `src/event-detail.ts` | Host 只转发时间线与健康检查 → 增加受原有 DSH 登录保护的事件详情和来源读取，并复核返回范围。 |
| `experiments/dsh-local/plugins/service-bridge/src/client.ts`、`scripts/build-client.mjs`，新增 `src/event-detail-client.ts` | 只显示列表 → 可进入详情、展开原文及续页，沿用宿主 React。 |
| 新增 `backend/tests/test_event_source_page.py`，更新 `experiments/dsh-local/plugins/service-bridge/test/{bridge,host-bridge}.test.mjs` | 验证跨项目拒绝、Release 与 Delete 区别、长文本续页、上游白名单投影及 DSH 登录。 |
| `backend/README.md`、`experiments/dsh-local/plugins/service-bridge/README.md`、`docs/MemoryHub_工程记忆分阶段实施方案_v0.1.md`、本文 | 记录入口、分页语义和验收方式。 |

## Why

列表请求维持轻量。审阅时先看冻结后的摘要，需要核对时再展开来源。直接读取 SQLite 独立副本，故原 DSH 会话不必在线。已退出使用的事件仍可供人回顾，删除后接口不再返回该事件。

## How to Test

在 `backend` 目录运行后端回归。

```powershell
.\.venv\Scripts\python.exe -m pytest -q
```

在 `experiments/dsh-local` 目录构建 Client 并运行桥接回归。

```powershell
node plugins/service-bridge/scripts/build-client.mjs
```

```powershell
node --test --test-concurrency=1 plugins/service-bridge/test/*.test.mjs
```

按 [DSH 启动说明](../experiments/dsh-local/plugins/service-bridge/README.md) 打开时间线，点击封存事件，验证摘要、展开原文、上一页和下一页。返回列表后核对筛选与页码。

后端全量 **136 项通过**，DSH 桥接 **12 项通过**。浏览器使用隔离的 DSH Host、FastAPI 和临时 SQLite，验证了进行中状态提示、已退出事件的封存摘要、展开后跨页读取长原文及返回列表时保留筛选。

## Known Limitations

详情只展示可见文本，不输出内部推理、系统注入或非文本附件。来源的顺序按 DSH 会话和日志位置。日志位置不代表对话轮次。列表绑定仍为单项目，详情没有编辑或使用计数。

## Architecture Impact

None

复用现有归档、DSH Host 登录和 React 构建，无新增依赖或数据表。

## Suggested Next Smallest Step

给时间线接上关键词、别名和时间范围筛选。
