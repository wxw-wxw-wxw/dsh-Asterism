# 工程记忆最小数据模型讨论稿

日期：2026-11-06。状态：用户已确认独立事件模型；首版人工可调用的存储已实现。保留原文件名作为讨论入口，当前契约见本文与 [实施记录](MemoryHub_工程记忆存储实现_EM004_EM005.md)。

## 已确认的模型决定

工程事件独立建模，保留现有 `MemoryItem` 及其 API。两类内容共用既定 SQLite 数据库，不引入新存储服务。用户批准见 [决策 0002](decisions/0002-independent-engineering-events.md)。

当前 `MemoryUpdate` 允许更新 `content`，且 MemoryItem 面向多种 Scope 和通用生命周期。工程事件则要求封存摘要、原文来源边界只读，项目范围明确，并保存完整原文副本。直接复用同一个更新入口容易混淆这些约束。

首版新增 `Project`、`EngineeringEvent`、`EventRecord` 三张表。以下说明当前已实现的最小契约，不表示后续查询、自动采集和可视化字段已经全部确定。

## 当前最小组成

```text
Project
  └─ EngineeringEvent
       └─ 原文记录副本 + DSH 来源标识

既有 MemoryItem 继续保留
```

| 对象 | 首批职责 | 需要保留的信息 |
| --- | --- | --- |
| Project | 显式项目身份与目录绑定 | 稳定 ID、名称、主目录、是否明确启用记录 |
| EngineeringEvent | 连续相关讨论及其封存结果 | 项目、类型、形成阶段、有效状态、临时摘要、正式结构化摘要、发生时间、保留标记 |
| 原文记录 | 独立保存证据与来源 | 项目和事件归属、DSH Session ID / event seq / Message ID、角色、source kind、原始时间、原始事件内容 |

稳定项目 ID 与目录分开；目录相似不自动归并项目。首次实现只处理明确绑定的主目录，跨项目关联与多目录绑定另行细化。

原文副本已获用户确认，见 [决策 0001](decisions/0001-engineering-event-source-copy.md)。DSH 事件位置与消息 ID 分开保存；`role = user` 不等于人工输入，还需 `source kind`。真实短回复验收已观察到 1 条人工输入和 4 条原生注入。

数据库按“项目 + DSH Session ID + event seq”唯一约束去重，不靠正文相似判断。同一来源不能换正文或改归另一事件，不建立共享副本。Host 端待整理轮次是恢复材料；EM-007-B 已接入可选自动消费，以原子事务写入正式事件，见 [协调记录](MemoryHub_工程记忆正式事件协调_EM007B.md)。

后续新增 `EventStream`（项目/会话、当前事件 ID、最后已接受 end seq）与 `TurnReceipt`（项目/会话、来源范围、请求哈希、事件引用与状态）。它们共用 SQLite，不替换原有模型。Delete 清理引用与正文，但保留无正文收据阻止重放恢复；Host 尚未确认的副本在运行时根据收据清理。

## 状态分开

- 形成阶段：进行中 / 已封存。进行中临时摘要可滚动更新，正式摘要封存后只读，不做修订历史。
- 使用状态：当前有效 / Released。Release 保留历史和副本；Reactivate 恢复可用范围，不修改历史正文。
- Delete：明确删除本库范围内事件与对应副本、索引等内容，不作为 Release 的别名。
- 任务结果：完成、未完成、未验证等，来自证据，不由封存状态推断。

用户可调整类型、标签、保留标记和生命周期；这些操作不刷新事实发生或确认时间。来源归属在封存后固定。未知的工程版本适用性仍需标记待核验，不能用修改元信息的时间证明结论有效。

停聊、关闭 DSH 或重启保持进行中；话题切换使用此前已保存的临时摘要封存，用户手动结束也使用该摘要，不额外调用模型或编辑正文。

## 当前字段与校验

| 对象 | 首版实际字段 |
| --- | --- |
| Project | `id`、`name`、`root_path`、`capture_enabled`、`created_at`、`updated_at` |
| EngineeringEvent | `id`、`project_id`、`title`、`event_type`、`phase`、`status`、`tags`、`retained`、`working_summary`、`summary`、发生/创建/更新/封存/Release 时间 |
| EventRecord | `id`、`project_id`、`event_id`、`dsh_session_id`、`event_seq`、`event_type`、`message_id`、`role`、`source_kind`、`source_header`、`raw_event`、`occurred_at`、`created_at` |

正式摘要 `summary` 是 JSON 对象，区分 `goal`、`facts`、`decisions`、`suggestions`、`hypotheses`、`outcome`、`outcome_detail`、`next_steps`。结果值为 `completed / incomplete / unverified`；结构通过不证明内容真实。

封存请求另带 `expected_record_count`，要求与本事件已保存的来源数量一致；成功后清空临时摘要。相同摘要和数量可安全重试，不覆盖正式摘要或改变封存时间。数量一致不证明全部历史已枚举；EM-007-B 对增量来源增加完整单轮、连续 seq 与处理位置校验，仍按首次基线后的授权范围采集。

目录必须是已存在的绝对目录，规范化后唯一，不提供重绑入口。记录默认关闭；只有明确启用的项目可以创建事件和追加新来源。关闭后可继续读取和管理已有历史。

全部事件与来源接口带项目 ID，复合外键进一步保证副本与事件项目一致；这些约束不替代身份认证。原文保存完整 JSON 内容和来源头，不保证源文件字节布局。`source_header.version` 是 DSH 格式版本，不是工程代码适用版本。

元信息 PATCH 只允许类型、标签、保留标记，标题在本版创建后固定。来源追加、封存和生命周期操作均为显式接口，未知字段与显式 null 元信息更新被拒绝。

## 首次实施边界

已用人工 fixture 测试 Project、事件保存、原文回查、封存不可改、项目隔离和生命周期；现有 Memory API 与原有测试保持兼容。后端合计 40 项测试通过，包括文件数据库重启、源文件删除后副本保留、批次回滚和跨连接状态刷新。

关键词、检索别名需要在模型讨论中留出语义，但搜索索引、Embedding、使用记录、三维活跃度和自动分类不与首次数据落地捆绑。按对应阶段逐项增加真正需要的字段与接口。

事件不会因保存成功就自动升级成 Anchor、项目规范或当前任务。自动归档只在用户明确启用的项目与已确认授权边界内执行；现有长期状态控制规则继续保留。

本次按已批准决定增量创建 SQLite 表，不改写 DOCX 架构基线、不切换项目 Phase。未启用真实 DSH 自动归档，也未改变用户会话的有效上下文。接口与可重复验证步骤见 [Backend 说明](../backend/README.md)。
