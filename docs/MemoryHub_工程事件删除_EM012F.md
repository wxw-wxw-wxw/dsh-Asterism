# EM-012-F 工程事件删除

## What Changed

DSH 事件详情提供「删除事件」。确认前会说明将清理本库中的事件、摘要、原文副本、检索资料和依赖该事件的操作正文。DSH 原始会话和无正文审计记录仍会保留。进行中的事件会额外提示归档关联将解除。

成功后界面返回时间线，按原筛选、排序和页码刷新，并显示删除结果。如果确认期间事件发生变化，界面重新读取详情，由用户重新核对并确认。响应中断时，界面提示结果未确认并重新读取当前状态。

## Files Changed

| 文件 | 原有行为 → 新行为 |
| --- | --- |
| `backend/app/api/engineering.py`、`backend/app/services/engineering.py` | DELETE 只按项目和事件查找 → 可用详情版本做条件删除，核对通过才在原事务中清理。 |
| `experiments/dsh-local/plugins/service-bridge/src/{index,event-detail}.ts` | Host 支持元信息、退出和恢复 → 增加登录保护下的固定删除入口，只对启动配置绑定的项目转发。 |
| `experiments/dsh-local/plugins/service-bridge/src/{client,event-detail-client}.ts` | 详情提供退出和恢复 → 增加删除确认、取消、结果反馈及列表刷新。 |
| `backend/tests/test_engineering.py`、`experiments/dsh-local/plugins/service-bridge/test/{bridge,host-bridge}.test.mjs` | 增加旧版本保护、项目范围、结果核对和原生登录保护的验证。 |
| `backend/README.md`、`experiments/dsh-local/plugins/service-bridge/README.md`、`docs/MemoryHub_工程记忆分阶段实施方案_v0.1.md` | 更新接口、使用说明和实施进度。 |
| `docs/MemoryHub_工程事件删除_EM012F.md` | 新增本次实施记录。 |

## Why

删除需要用户看清影响并明确确认。请求附带详情版本，可防止在确认期间新归档的内容被一并删除。后端沿用现有原子清理，相关操作的直接及传递依赖正文随事件删除，审计仍可核对删除结果。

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

按 [DSH 启动说明](../experiments/dsh-local/plugins/service-bridge/README.md) 打开临时项目的事件详情。点击「删除事件」，先取消并检查仍能回查原文。再打开确认并删除，检查详情返回时间线、原筛选保留、事件从结果消失。可在另一个窗口先保存元信息，验证旧详情提交时要求重新读取和确认。

后端 **142 项通过**，DSH 桥接 **16 项通过**。使用真实 DSH Host、FastAPI 和临时 SQLite，在浏览器验证了清理范围、取消后原文可读、第二窗口更新后旧确认被拒绝、重新确认后返回原筛选，以及另一事件仍可见。测试使用合成数据，无模型请求。

## Known Limitations

界面一次绑定一个项目。删除作用于 MemoryHub 本库，已发送到模型的历史内容无法撤回，DSH 原始会话按宿主自己的规则管理。时间线保留当前页码，最后一行被移除时可返回上一页。

## Architecture Impact

None

复用 DSH 登录、SQLite 事务和既有删除规则。旧接口调用仍可省略版本。

## Suggested Next Smallest Step

核对 EM-013 的记录点，先区分检索命中与实际提供给模型。
