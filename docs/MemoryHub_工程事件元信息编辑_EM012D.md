# EM-012-D 工程事件元信息编辑

## What Changed

可从 DSH 事件详情编辑类型、标签和保留标记。类型支持预置项和自定义值。保存成功后，详情和时间线会显示更新结果。已封存摘要和归档原文以只读方式展示。

## Files Changed

| 文件 | 原有行为 → 新行为 |
| --- | --- |
| `backend/app/api/engineering.py`、`backend/app/services/engineering.py` | 事件元信息 PATCH → 可在同一写入事务内检查读取时的版本。 |
| `experiments/dsh-local/plugins/service-bridge/src/{event-detail,index,timeline}.ts` | Host 提供项目范围内的事件读取 → 增加受 DSH 登录保护的条件保存，并限定可写字段。 |
| `experiments/dsh-local/plugins/service-bridge/src/{client,event-detail-client}.ts` | 详情展示元信息 → 用户可编辑和保存，成功后更新当前列表中的事件类型和保留标记。 |
| `backend/tests/test_engineering.py`、`experiments/dsh-local/plugins/service-bridge/test/{bridge,host-bridge}.test.mjs` | 验证旧版本冲突、写入白名单、浏览器登录和来源校验。 |
| `backend/README.md`、`experiments/dsh-local/plugins/service-bridge/README.md`、`docs/MemoryHub_工程记忆分阶段实施方案_v0.1.md`、本文 | 记录保存规则和测试入口。 |

## Why

写入沿用固定项目和既有元信息接口。保存只提交有改动的字段，并用详情版本发现并发更新，避免旧表单覆盖已经保存的信息。重新读取详情会放弃该次草稿。

## How to Test

在 `backend` 运行后端回归。

```powershell
.\.venv\Scripts\python.exe -m pytest -q
```

在 `experiments/dsh-local` 构建并运行桥接回归。

```powershell
node plugins/service-bridge/scripts/build-client.mjs
```

```powershell
node --test --test-concurrency=1 plugins/service-bridge/test/*.test.mjs
```

按 [DSH 启动说明](../experiments/dsh-local/plugins/service-bridge/README.md) 打开事件详情。编辑并保存后，返回时间线检查事件类型和保留标记，再打开详情核对标签与封存摘要。

后端全量 **140 项通过**，DSH 桥接 **14 项通过**。浏览器使用真实 DSH Host、FastAPI 和临时 SQLite 验证了保存自定义类型、含逗号的标签和保留标记。返回时间线可见新类型和保留标记，重新打开详情可见已保存标签，取消编辑后仍显示已保存值。

## Known Limitations

编辑使用单项目绑定，每次提交上限为 64 KiB。事件在编辑期间被其他操作更新时，需要重新读取后再编辑。

## Architecture Impact

None

复用 DSH 登录和 SQLite 事件表，条件保存沿用现有事件更新时间。

## Suggested Next Smallest Step

在详情中接通退出使用与恢复。
