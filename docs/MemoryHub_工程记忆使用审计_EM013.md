# EM-013 工程记忆使用审计

## What Changed

事件详情可以展开分项计数与最近 20 条记录。审计写入由 `-UsageAudit` 显式开启，项目范围取自已有绑定。模型工具的检索命中、读取摘要或原文、已进入请求，以及人工打开详情分别可查。

工具取得有效结果时先登记观察。固定版 DSH 发出的原生 Agent 请求包含同一工具结果且流成功结束时，再为该条观察记录提交时间。失败、取消、空结果和被动重复携带不会增加已提交次数。历史检查点使用已提交的 S5 操作核对来源，每个检查点记录一次事件引用。规划候选与替换准备仍在 S5 的操作记录中，使用次数从请求确认开始。

## Files Changed

| 文件 | 原有行为 → 本次变化 |
| --- | --- |
| 新增 `backend/app/models/event_usage.py`、`backend/app/api/event_usage.py`，更新 `backend/app/models/__init__.py`、`backend/app/main.py` | 增加无正文观察、提交标记、项目内计数和最近记录。 |
| 新增 `experiments/dsh-local/plugins/usage-client.mjs`、`plugins/memory-tools/src/usage.ts`，更新 `plugins/memory-tools/src/index.ts` | 从工具输出和原生模型请求记录两个阶段。 |
| `experiments/dsh-local/plugins/service-bridge/src/{event-detail,event-detail-client,index}.ts`、`start-dsh.ps1` | 增加受登录保护的使用记录、详情查看与显式启用选项。 |
| 新增 `backend/tests/test_event_usage.py`、`experiments/dsh-local/plugins/memory-tools/test/usage.test.mjs`，更新 `plugins/service-bridge/test/bridge.test.mjs`、`plugins/history-preview/test/preview.test.mjs` | 验证范围、去重、提交边界、删除和十步任务实际输入。 |
| `backend/README.md`、两个 DSH 插件 README、`AGENTS.md`、分阶段方案和本文 | 记录启用方式、审计口径和进度。 |

## Why

检索只说明哪些事件有资格被参考。实际提交需要相同的结果到达下一次原生请求并取得成功终态。存储只包含事件、会话、观察标识、类型和时间，避免为审计再复制用户问题、模型请求或历史正文。

工具按会话、调用和结果去重。续读的新工具调用会形成一条新读取记录。一次打开详情的重新读取共用同一标识。Release 后可回顾既有记录，Delete 同事务清除该事件的使用记录。

## How to Test

在 `backend` 运行后端回归。

```powershell
.\.venv\Scripts\python.exe -m pytest -q
```

在 `experiments/dsh-local` 运行构建、桥接和模型边界验证。

```powershell
node plugins/service-bridge/scripts/build-client.mjs
```

```powershell
node --test --test-concurrency=2 plugins/service-bridge/test/*.test.mjs plugins/memory-tools/test/*.test.mjs
```

```powershell
node --test --test-name-pattern 'ten-step task' plugins/history-preview/test/preview.test.mjs
```

在测试项目用 `-TimelineProjectId` 和 `-UsageAudit` 启动 DSH，打开某个事件并展开使用记录。折叠后再次展开，查看计数应保持一次。返回列表重新打开事件，用户查看应累加一次。

后端最终回归 **145 项通过**，其中包含 EM-014-A 基线检查。DSH 历史退出、记忆工具与桥接的相关回归 **74 项通过**。十步任务使用真实 DSH 请求链、临时 SQLite 和离线模型替身，确认摘要与原文分别进入请求，两个检查点在后续请求中各只计一次。浏览器在临时项目核对了首次打开计一次、重复展开仍为一次、返回列表后再次打开计两次。

## Known Limitations

提交依据是 DSH 的原生 Agent 请求及成功结束的适配器流。记录不能证明服务商的最终请求字节或模型采纳结果。审计失败时工具和浏览可继续，离线或启用前的观察不会自动补录。当前历史列表展示最近 20 条，每类总计数包含更早的已存记录。

## Architecture Impact

沿用同一个 SQLite 服务和 DSH 原有扩展点。新增一张无正文表，由后端正常启动时创建，无原生补丁或新依赖。

## Suggested Next Smallest Step

用固定的工程检索用例测量现有关键词和别名覆盖率。
