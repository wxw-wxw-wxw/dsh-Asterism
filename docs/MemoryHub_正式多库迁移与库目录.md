# 正式多库迁移与库目录

## What Changed

本地服务初始化时将旧 SQLite 从 `user_version=0` 升级到 `1`。在一个事务里重建项目归属表、初始化唯一的 Chat 库、检查外键并提交版本。已有项目沿用原 UUID，旧事件和原文的查询地址可以继续使用。并发启动使用同一个 SQLite 写入事务排队，重启能取回同一个 Chat ID。

新增 `GET /libraries`、`GET /libraries/{library_id}` 和 `POST /libraries`。用户可以创建项目库或自建库，新库初始目录为空、采集关闭。旧 `/projects` 继续提供绑定了目录的工程项目，旧 `/projects/{id}/…` 入口只接受这类项目。以后接入库绑定时，由新入口提供按会话授权的事件访问。 [演练与兼容问题](MemoryHub_多库身份与SQLite迁移演练.md)

## Files Changed

| 文件 | 修改和原因 |
| --- | --- |
| `backend/app/models/engineering.py` | 将范围表的目录设为可空，新增库类型和唯一 Chat 约束，复用原项目 ID 和外键。 |
| `backend/app/migrations.py`、`backend/app/database.py` | 把演练接入正式启动，加入版本识别、SQLite 写入序列化、外键检查与失败回滚。 |
| `backend/app/api/libraries.py`、`backend/app/schemas/libraries.py`、`backend/app/main.py` | 提供并注册库目录接口，校验可创建的类型和字段。 |
| `backend/app/repositories/engineering.py`、`backend/app/services/engineering.py` | 划分新版库目录和旧项目绑定的查询范围，旧路由继续执行目录绑定要求。 |
| `backend/tests/test_library_migration_rehearsal.py` | 用正式启动函数替换演练函数，回归旧数据、重启、并发、目录接口和回滚。 |
| 本文、后端 README、开发路线 | 补充接口使用、迁移范围和下一步。 |

## Why

旧项目 ID 被事件、原文、收据和向量任务共同引用。复用 ID 能保留历史引用。目录为可选字段后，Chat 和自建库可独立存在，同一工作区以后也可以由不同会话绑定到不同库。旧接口的目录语义由服务层显式保证。

## How to Test

在 `backend` 目录运行正式迁移回归：

```powershell
.\.venv\Scripts\python.exe -m pytest -q tests/test_library_migration_rehearsal.py
```

自动测试使用隔离的 SQLite。覆盖有旧数据的迁移、原项目与来源 URL、跨范围 404、唯一 Chat、两次并发初始化、重启及强制失败后的表结构和版本回滚。

仓库默认数据库使用 SQLite 只读备份做了两次应用启动验收。副本成功升到版本 1，两次返回同一个 Chat ID，源文件指纹前后相同。

后端全量回归 220 项通过、31 项跳过。已安装 Chroma 的环境中，迁移和向量存储、清理、对账定向回归 23 项通过。DSH 托管启动回归 3 项通过，覆盖已有时间线、重启、故障和进程退出。

## Known Limitations

- 这里交付本地库目录和迁移入口。DSH 中的会话绑定、选库 UI、按库归档及跨库授权属于后续里程碑。
- 正常启动会升级配置指向的 SQLite。升级时先退出使用同一文件的旧服务，之后使用新代码打开。若要切回旧代码，使用升级前的数据库备份。

## Architecture Impact

按已确认的多库方向扩展现有 SQLite 范围表和本地 API。事件及原文结构继续由现有模型承载。

## Suggested Next Smallest Step

设计并实现 DSH 会话的项目库绑定。先让已有或新建库的选择可保存、可恢复，再接入单次查询的范围选择。
