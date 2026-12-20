# 工程事件独立建模，保留现有 MemoryItem

状态：用户已确认；最小持久化已实现。日期：2026-11-06。

## 现有假设

现有 `MemoryItem` 是可编辑正文的通用 Memory 模型。工程事件此前尚未确定采用扩展 MemoryItem，还是新增独立模型。技术基础仍为 Python + FastAPI、SQLAlchemy 和 SQLite。

## 真实证据

当前 `MemoryUpdate` 允许修改 `content`。工程事件则要求封存后摘要与来源归属固定，并独立保存 DSH 原文副本；两者的更新契约不同。

用户明确选择：

> 独立事件模型：分别保证事件封存、原文副本和项目隔离，保持现有 Memory API 兼容。

这是用户确认的设计决定，不是摘要准确率或节省 Token 的实验结论。

## 为什么需要改变

直接复用通用正文更新入口，容易让历史事件的封存约束与普通 Memory 编辑语义相互影响。独立建模可以明确这条边界，同时保留现有接口行为。

## 新设计

- 新增 `Project`、`EngineeringEvent`、`EventRecord`，与 `MemoryItem` 共用现有 SQLite 数据库。
- Project 显式绑定一个主目录，记录开关默认关闭。
- Event 区分 `open / sealed`、`active / released` 与任务结果，三者互不替代。
- Open Event 可更新临时摘要；正式摘要封存后只读，不提供修订或重生成接口。
- 原始 DSH 事件以独立 JSON 副本保存，保留来源头和事件信封；同一项目内按 Session ID + event seq 去重，一条来源只归属一个事件。
- 用户可修改事件类型、标签、保留标记，另用显式接口执行 Release、Reactivate 或 Delete。
- 所有事件和副本接口均带项目范围；保留既有 `/memories` API。

首版允许先人工调用这些接口，不据此自动启用 DSH 采集。`capture_enabled` 是显式配置门槛，不是身份认证或完整授权系统。

## 影响范围

新增三个表及 `/projects` API，补充 SQLite 外键配置、测试和文档。现有 MemoryItem 表、Memory API 和原有测试保持兼容，不增加依赖。

本次未实现自动分类、自动摘要、检索、Context Resolver、上下文替换、管理界面或三维图。事件不是 Anchor，也不改变 Active Task。项目仍处于 Phase 1，DOCX 架构基线不在本次直接改写；本决定作为已批准的增量设计记录。

实现与验证见 [EM-004 / EM-005 实施记录](../MemoryHub_工程记忆存储实现_EM004_EM005.md)。
