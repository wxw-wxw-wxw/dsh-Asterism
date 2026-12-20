# 多库身份与 SQLite 迁移演练

正式实现见 [多库迁移与库目录](MemoryHub_正式多库迁移与库目录.md)。本页保留迁移设计和副本演练的结果。

## What Changed

建议把库 ID 作为事件归属的长期标识。已有工程项目的库 ID 沿用原项目 UUID。存储层暂沿用 `projects` 表名和现有的 `project_id` 引用，给范围增加 `library_kind`，支持 `project`、`chat` 和 `custom`。Chat 在每个本地库内创建一次。新库可以没有目录，已有项目的目录继续作为旧入口的工作区关联。以后会话绑定保存所选库与获准的工作区，多个会话可以在同一工作区选择不同的库。

项目 ID 当前被工程事件、原文、收据、逐轮检索、使用审计、操作依据和向量任务引用。保留旧 ID 可让已有引用继续指向同一条历史，也避免迁移时重写原文或摘要。 [后端存储说明](../backend/README.md)

### 副本验证

| 验证 | 实际结果 |
| --- | --- |
| 仓库默认 SQLite 的只读备份 | 备份创建了唯一 Chat，完整性和外键检查通过。默认库当时有零个项目、零个事件，源文件指纹前后相同。 |
| 含旧数据的独立副本 | 先用现有 API 创建并封存事件，生成原文、收据和检索词。迁移后旧项目响应、搜索结果、原文分页和线索位置均相同。范围表外的记录逐行相同。 |
| 多库检索 | 在副本里加入同一关键词的 Chat 和自建库样例，三个库分别返回自己的事件。用其他库 ID 回读旧事件原文，返回 404。 |
| 重复与回滚 | 再跑一次保持原 Chat ID。强制让索引创建失败后，表结构和记录完整回滚，外键开关恢复。 |

演练按 SQLite 的表重建流程在单个事务中复制、替换和校验范围表。旧 `root_path` 唯一约束可继续保护已绑定的目录，SQLite 允许不同库同时使用空目录值。 [SQLite 表变更流程](https://www.sqlite.org/lang_altertable.html#otheralter) · [SQLite 唯一索引语义](https://www.sqlite.org/lang_createindex.html#unique_indexes)

## Files Changed

- `backend/tests/test_library_migration_rehearsal.py` 新增临时 SQLite 的迁移候选、真实 API 验证与失败回滚检查。
- 本文记录设计、证据和正式接入边界，开发路线增加演练链接。

## Why

复用现有事件结构的主要代价在于分离目录与库身份。演练复现了直接上迁移的兼容问题。旧 `/projects` 列表把每条记录序列化为必须包含目录的项目，加入无目录的 Chat 后会返回 500。当前归档协调也使用项目根目录核对原始会话，直接用它向 Chat 写入无法满足现有契约。 [旧项目接口与事件接口](../backend/README.md)

正式接入建议一次交付迁移和目录兼容层。旧 `/projects` 继续返回可按旧方式绑定目录的工程项目，新库目录使用 `/libraries`。两边共享按 ID 划定范围的事件查询与原文服务。会话绑定和工具路由在后续接入，按本轮获准的库校验搜索和回读，归档也沿用本轮已确定的目标。

## How to Test

在 `backend` 目录运行临时副本演练和已有接口回归：

```powershell
.\.venv\Scripts\python.exe -m pytest -q tests/test_library_migration_rehearsal.py tests/test_retrieval.py tests/test_turns.py tests/test_context_operations.py
```

本次 74 项通过，包含 2 项新的迁移演练及已有接口回归。

## Known Limitations

- 仓库默认 SQLite 只有架构样本。旧数据兼容性来自现有 API 生成的合成事件和原文。
- Chat 和自建库的写入用 SQL 构造演练数据，真实 DSH 会话绑定和自动归档是后续任务。
- 向量库与生产数据迁移需要独立验收。此次只检查 SQLite 副本及真实 SQLite API 读取。

## Architecture Impact

本次交付范围是候选设计和副本演练。正式版须给迁移加可审计的版本标记，把迁移、Chat 初始化和旧 API 兼容一起验收后再接入 DSH 启动。

## Suggested Next Smallest Step

实施正式的库目录和迁移入口。验收旧 `/projects`、新 `/libraries`、原有事件链接和失败回滚，再继续会话绑定。
