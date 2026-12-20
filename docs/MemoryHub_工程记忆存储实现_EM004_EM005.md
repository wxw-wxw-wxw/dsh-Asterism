# 工程事件最小存储：EM-004 / EM-005

日期：2026-11-06。范围：S2 人工可调用的事件持久化，不代表自动采集或上下文管理已经完成。项目仍处于 Phase 1。

## What Changed

在既有 SQLite 中增加项目、工程事件和原文副本三个独立模型，保留原有 MemoryItem 与 `/memories` API。新增项目绑定、记录开关、事件创建、原文写入与回查、临时摘要、只读封存、元信息修改和生命周期接口。

本地服务不自动创建项目，也未把真实 DSH 对话导入正式事件库。原文使用人工构造的测试数据验证，S1 的真实轮次读取结果仍属于独立接入证据。

### 模型与状态

| 对象 | 当前字段与边界 |
| --- | --- |
| Project | 稳定 ID、名称、规范化主目录、`capture_enabled`、创建和修改时间；目录必须是现有绝对目录，不能通过 PATCH 重绑 |
| EngineeringEvent | 项目 ID、标题、类型、阶段、有效状态、标签、保留标记、临时摘要、正式摘要、原始发生时间范围、创建/修改/封存/Release 时间 |
| EventRecord | 项目和事件 ID、DSH Session ID、event seq、事件类型、可获得的 Message ID / role / source kind、来源头、完整原始 JSON 事件、原始发生时间和入库时间 |

`phase = sealed` 表示历史记录封存，`summary.outcome = incomplete` 可以同时成立。封存不代表任务成功。`status = released` 保留历史和副本，事件列表默认排除；Delete 删除本库内该事件及其副本。

正式摘要当前采用：

```json
{
  "goal": "排查构建失败",
  "facts": ["已复现错误，但尚未完成修复验证"],
  "decisions": [],
  "suggestions": ["助手建议核对构建配置"],
  "hypotheses": ["配置冲突可能是原因，尚未验证"],
  "outcome": "incomplete",
  "outcome_detail": "讨论切换到其他话题，排查未完成",
  "next_steps": ["继续验证配置冲突假设"]
}
```

这些分类减少把建议写成事实的歧义，校验通过本身不证明摘要真实。当前未实现逐项证据绑定或自动适用性判断。

### 写入与只读边界

1. 创建 Project 时记录开关默认关闭；显式开启后才能创建事件或追加新来源。关闭后仍可回查、封存已保存记录和进行管理操作。
2. 来源 `cwd` 的规范化路径必须与绑定目录一致。原文保留 JSON 字段和值，包括未知扩展字段；不声称保留原文件的空白或字节布局。
3. `(project_id, dsh_session_id, event_seq)` 唯一。同一原文和来源头的重试返回原 ID；同一来源换正文、换来源头或移到另一个事件均拒绝。批次中任一冲突回滚整批新增内容。
4. 封存要求调用方提交 `expected_record_count`，且它与实际保存数量一致。数量不一致拒绝封存。该检查可阻止已知缺片段，不证明调用方已经枚举了全部 DSH 原始事件；增量采集游标和完整轮次校验属于 S3。
5. 同一正式摘要与相同数量的封存重试可成功，封存时间不变；改写摘要或追加新原文被拒绝。原文没有修改或重新分配接口。
6. 元信息 PATCH 仅接受类型、标签、保留标记。标题本版在创建后固定。元信息更新不改原始发生时间与封存时间，保留标记不等于 Anchor 或 Mandatory Context。
7. 一个原始来源只归属一个事件，不建立跨事件共享副本。删除当前事件不会删除其他事件或 DSH 源文件。

只读语义由服务接口保证；拥有数据库文件修改权限的本地管理员仍能直接改库。接口本身尚无身份认证。

### 事务与项目隔离

每次状态写入使用短 `BEGIN IMMEDIATE` 事务，先获得 SQLite 写入权，再读取开关和封存状态，避免追加与封存同时依据旧状态提交。读取显式刷新可能缓存的 Project / Event；跨连接测试覆盖了另一个连接已经封存或停用记录的情况。事务里不进行模型或网络调用。

SQLite 每个连接启用外键。原文使用包含项目 ID 的复合外键关联事件，即使绕开 API，也不能把 A 项目的副本挂到 B 项目事件。事件与副本读取均显式包含项目范围。

实现依据：[SQLite 事务说明](https://www.sqlite.org/lang_transaction.html)、[SQLAlchemy SQLite 外键配置](https://docs.sqlalchemy.org/en/20/dialects/sqlite.html#foreign-key-support)。当前连接行为在本机 Python 3.13 / SQLite 环境验证，不支持在已有外层写事务中嵌套调用该服务。

## Files Changed

### Created

| 文件 | 职责 |
| --- | --- |
| `backend/app/models/engineering.py` | 三个表、来源唯一约束、复合外键及阶段一致性约束 |
| `backend/app/schemas/engineering.py` | 请求/响应、结构化摘要、来源校验和 UTC 时间输出 |
| `backend/app/repositories/engineering.py` | 项目范围读写、短写事务、分页、来源去重 |
| `backend/app/services/engineering.py` | 目录绑定、记录门槛、不可变与生命周期规则 |
| `backend/app/api/engineering.py` | `/projects` 路由及领域错误映射 |
| `backend/tests/test_engineering.py` | 新功能、隔离、原文保留、回滚、兼容和重启测试 |
| `docs/decisions/0002-independent-engineering-events.md` | 用户批准的独立建模决定 |
| `docs/MemoryHub_工程记忆存储实现_EM004_EM005.md` | 本实施记录 |

### Modified

| File Path | Original Code / 内容 | New Code / 内容 | Reason |
| --- | --- | --- | --- |
| `backend/app/database.py` | 普通 SQLite engine，无显式外键监听 | 新连接执行 `PRAGMA foreign_keys=ON` | 让复合范围约束及级联删除实际生效 |
| `backend/app/models/__init__.py` | 注册 MemoryItem | 同时注册三个工程模型 | 在已有初始化入口增量创建新表 |
| `backend/app/main.py` | Health 与 Memory 路由 | 增加独立 Engineering 路由 | 保留旧入口并提供事件接口 |
| `backend/tests/conftest.py` | 测试引擎未开启外键 | 使用与应用相同的外键配置 | 测试实际数据库约束，而非仅测试业务判断 |
| `backend/README.md` | 仅通用 Memory API | 增加工程事件工作流、请求示例与限制 | 提供可重复的手工验证入口 |
| `README.md` | 实现状态仅 Task 001 / 002 | 增加 S2 存储现状及记录链接 | 避免把规划与已实现功能混淆 |
| `AGENTS.md` | 已有工程基础仅 Task 001 / 002 | 仅同步第 2 / 18 节的已实现事实 | 保留现有规则、Phase 和权限边界 |
| `docs/MemoryHub_工程记忆最小数据模型_讨论稿.md` | 独立模型待确认 | 记录已批准及首版实际契约 | 保留讨论入口，明确当前状态 |
| `docs/MemoryHub_工程记忆分阶段实施方案_v0.1.md` | 下一步为 EM-004 | 标记 S2 人工存储完成、S3 待细化 | 同步实际推进位置 |
| `docs/MemoryHub_工程记忆设计总览_v0.1.md` | 模型与来源归属待定 | 链接首版实现、明确无共享来源 | 同步已确定事项，保留后续产品目标 |

Deleted：无。既有 Memory 模型、Schema、Repository、Service、API 未修改；没有新增依赖。

本地数据库、虚拟环境、日志、PID 和变更前数据库快照属于被忽略的运行材料，不作为源文件提交。

## Why

用户已批准 [独立事件模型](decisions/0002-independent-engineering-events.md) 和 [独立原文副本](decisions/0001-engineering-event-source-copy.md)。本任务先落实可测试的持久化边界，避免将可编辑的通用知识与不可改写的历史事件混用；暂不把分类、模型生成、查询和上下文替换捆绑到一次变更中。

## How to Test

在 `backend/` 目录运行：

```powershell
.\.venv\Scripts\python.exe -m pytest -q
```

结果：**40 passed**，包括原有 7 项测试与新增 33 项测试；另有 1 条既有 Starlette / httpx 弃用提示。

关键覆盖：默认关闭记录、目录重复绑定、完整 JSON 回查、精确重试、整批回滚、项目隔离、封存数量检查与只读、未完成结果、元信息时间语义、Release / Reactivate、级联删除、源文件删除后副本可读、文件数据库重启回查、已有 Memory 数据保留、跨连接状态刷新。

手工验证入口为 [本地 API 文档](http://127.0.0.1:8000/docs)。按 [Backend 说明](../backend/README.md) 创建测试项目、启用记录、创建事件、保存一条测试来源并封存；再尝试改摘要或追加新来源，应被拒绝。读取与生命周期接口也可在同一页面操作。Delete 会删除所选测试事件及其本库副本。

本地服务已更新。实际检查结果：四张表（含原有 `memories`）存在、SQLite 外键为 1，`/health` 返回 `ok`，`/memories` 与 `/projects` 返回空列表，OpenAPI 包含事件封存路由；工程事件和原文记录数量也为 0。向不存在的测试路径提交布尔型预期数量，在请求校验阶段得到 422 / `int_type`，确认运行进程已加载最后的严格校验，未写入数据。DSH 认证健康桥接返回 `connected: true`。未运行额外付费模型诊断。

## Known Limitations

- 当前是人工可调用的存储核心；没有自动 DSH 采集、事件切分、摘要生成、关键词/向量检索、使用审计、管理页或三维图。
- 未改变 DSH 的有效历史，不能由“事件已保存”宣称已节省 Token 或消除上下文漂移。
- 项目范围校验和记录开关已存在，身份认证、Agent Policy 与完整长期写入确认流程尚未实现；不能把传入项目 ID 当作身份授权证明。
- 首次创建事件尚无客户端幂等键。自动采集前需补齐创建重试、处理游标与删除后不被历史重放复活的规则；现有来源追加和封存幂等不覆盖整个采集流程。
- 当前仅绑定一个主目录，不支持重绑、项目删除、跨项目关联和封存后拆分/合并。多会话自动切分边界仍需共同决定。
- `source_header.version` 是 DSH 记录格式版本，不是代码适用版本。时效性、工程版本、摘要事实和依据仍待后续查询与 Eval 核验。
- Release / Delete 仅改变本库状态，不能撤回已经发送给模型的内容，也不清理 DSH 已有历史或检查点；受控上下文更新属于 S5。
- 当前通过 `create_all` 增量创建新表，无额外迁移框架。未来修改已有表结构时需要单独处理，不以此首版证明完整升级迁移能力。

## Architecture Impact

按用户批准的增量决定新增独立事件域，共用原 SQLite，保留 MemoryItem 与旧 API。没有新增依赖、替换技术栈、改写 DOCX 基线或切换 Phase。Anchor、Active Task、Mandatory Context 与长期状态控制规则继续有效。

## Suggested Next Smallest Step

细化 EM-006：先共同确定多会话时按哪个连续对话流分段，再实现项目明确启用后的增量轮次采集；不在该任务内同时实现自动语义分类或上下文替换。
