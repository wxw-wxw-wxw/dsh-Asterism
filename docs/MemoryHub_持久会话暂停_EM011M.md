# EM-011-M 持久会话暂停

验证日期 2026-11-09。

## What Changed

SQLite 现在能保存未解决操作的暂停义务。每个项目会话最多一条记录，包含操作标识、固定原因码 `replacement_unresolved` 和创建时间。提交成功后，同一操作的重试返回原记录，其他操作无法抢占。关闭数据库后重新打开，仍能查到同一条记录。

`PUT /projects/{project_id}/operations/{operation_id}/request-pause` 从已保存的操作确定会话。`GET /projects/{project_id}/operations/request-gate?session_id=...` 按项目和会话原样查询。成功返回 `{project_id, session_id, pause}`，没有已登记记录时 `pause` 为 `null`。成功响应都设置 `Cache-Control: no-store`。数据库读取失败以请求错误返回，给后续启动接管保留与空记录的区别。

首次创建要求项目记录开启，且所有直接和传递来源仍有效。已写入的暂停在 Release、Delete 或关闭记录后继续保留。同操作重试优先返回这条已写入的记录。Delete 仍按原事务清除相关依据正文。

## Files Changed

新增 3 个文件。

| File Path | Original Code | New Code | Reason |
| --- | --- | --- | --- |
| `evals/cases/persistent-session-pause.md` | 无 | 固定验收预期 | 在测试前定义预期行为 |
| `backend/tests/test_session_request_pauses.py` | 无 | 9 项后端检查 | 核对幂等、并发、来源变化、回滚及重新打开 SQLite |
| `docs/MemoryHub_持久会话暂停_EM011M.md` | 无 | 本实施记录 | 记录边界、变更和复验方式 |

修改 11 个文件，删除 0 个。

| File Path | Original Code | New Code | Reason |
| --- | --- | --- | --- |
| `backend/app/models/context_operation.py` | 操作依据与来源引用 | 独立 `SessionRequestPause`，复合主键和同项目外键 | 保证项目会话只能有一个未解决操作，清除正文时保留暂停 |
| `backend/app/models/__init__.py` | 注册 J 阶段模型 | 注册暂停模型 | 让现有 `create_all` 添加新表 |
| `backend/app/repositories/context_operations.py` | 操作与依赖查询 | 按复合主键读取暂停 | 按精确范围查询单条记录 |
| `backend/app/schemas/context_operations.py` | 依据请求与审计响应 | 无正文暂停和查询响应 | 将恢复标识与规划正文隔离 |
| `backend/app/services/context_operations.py` | 冻结与核对操作依据 | 暂停写入与读取 | 复用 SQLite 写事务和来源检查，区分重试与竞争 |
| `backend/app/api/context_operations.py` | 操作依据 API | 按操作写入和按会话查询 | 为后续适配器提供可复验入口 |
| `backend/tests/test_context_operations.py` | 模拟旧数据库时排除 J 的新表 | 同时排除本任务新增表 | 让旧版升级用例继续从真实旧表集合开始 |
| `backend/README.md` | 无暂停 API 说明 | 路径、状态及失败语义 | 便于适配器按契约接入 |
| `README.md` | 进度到原生暂停 | 增加持久暂停记录 | 同步当前实现范围 |
| `AGENTS.md` | 最新事实记录为 K/L | 追加 M 的实现与验证 | 保留已验证事实和后续边界 |
| `docs/MemoryHub_工程记忆分阶段实施方案_v0.1.md` | 待做暂停持久化 | 记录 M 与启动接管前置任务 | 衔接下一项验证 |

## Why

原生暂停凭据随 DSH 进程消失。单独保存暂停义务，使后续启动流程可以根据项目和会话查到待对账操作。暂停记录与正文分开，避免事件删除后因找不到正文而误认为可以继续发送模型请求。现有 `BEGIN IMMEDIATE` 在读取和写入之间保留写入权，数据库主键再约束唯一占用。

## How to Test

在 `D:\computer\MemoryHub\backend` 运行下面的单行命令。FastAPI 测试客户端在 Windows 上需要可用的本机回环连接。

| 用途 | 命令 |
| --- | --- |
| M 定向检查 | `.\.venv\Scripts\python.exe -m pytest -q tests/test_session_request_pauses.py` |
| 后端完整回归 | `.\.venv\Scripts\python.exe -m pytest -q` |

后端完整回归 **119 项通过**，包含本次新增的 9 项检查。旧版升级夹具更新后单独复验通过。两个真实 SQLite 连接并发竞争同一会话，只有一个操作成功。测试还核对了来源删除、写入失败后回滚、已存在 J 数据库追加建表、关闭并重新打开后的相同暂停。验收预期见 [M 验收案例](../evals/cases/persistent-session-pause.md)。

受限执行环境的本机连接等待未返回。获准使用本机回环后完成上述回归。后端保留既有 Starlette 测试客户端弃用提示。本次读取正式库确认新表尚未创建，运行验证使用临时库。DSH 相关 330 项是 L 阶段的记录。

## Known Limitations

- 记录存在表示待处理的暂停义务。DSH 启动前查询、获取原生暂停凭据和核对错误处理仍待接入。
- 当前 API 提供登记和读取。对账验证、解除暂停、执行阶段转换和真实替换属于后续任务。
- 项目和会话绑定由服务端从操作记录推导。后续适配器还须核对自己绑定的项目和精确会话。`pause: null` 只表示该查询范围当时没有记录。
- 本地 API 沿用现有信任边界。只有适配器完成查验并取得原生暂停，才具备真实接入条件。

## Architecture Impact

沿用决定 0013，在现有 SQLite 保存未解决暂停。通过新增表和原有启动建表机制支持已有数据。具体操作仍使用 J 阶段的 `evidence_only`。 [决定 0013](decisions/0013-uncertain-commit-gate-and-sqlite-evidence.md)

## Suggested Next Smallest Step

验证 DSH 在启动驱动前读取会话暂停记录，取得对应的原生暂停凭据。查询失败时阻止驱动。
