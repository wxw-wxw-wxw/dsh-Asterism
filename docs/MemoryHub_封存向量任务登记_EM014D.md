# EM-014-D 封存向量任务登记

## What Changed

事件首次封存时，在同一个 SQLite 事务登记 `pending` 向量任务。手动事件封存、DSH 切换话题封存和 DSH 手动关闭走同一处逻辑。封存提交后，事件照常进入现有的关键词检索范围。

任务保存项目和事件 ID、任务 ID、输入格式、SHA-256 指纹、状态和时间。`title-summary-v1` 使用标题和结构化封存摘要生成固定的 JSON 文本。任务表只保存指纹。模型标识和维度在这一步留空，执行时再绑定。

内部失败登记可把任务标为 `failed`，保存失败阶段、短原因码和时间，例如 `chroma_write` 阶段的 `timeout`。阶段区分向量生成、写入和写后核验。原因码只接受简短标识，方便后续按原因决定重试，避免保存提供商异常原文。表同时为后续核验通过的 `ready` 留出状态。

## Files Changed

| 文件 | 原有行为 → 本次变化 |
| --- | --- |
| 新增 `backend/app/models/event_vector_job.py`，更新 `backend/app/models/__init__.py` | 原事件表独立保存 → 新增项目范围内的无正文任务表。 |
| `backend/app/schemas/engineering.py` | 提供稳定 JSON 序列化 → 加入固定向量输入的构造规则。 |
| `backend/app/repositories/engineering.py`、`backend/app/services/engineering.py` | 共享封存只写事件和流 → 同事务登记向量任务，并提供项目内失败记录。 |
| 新增 `backend/tests/test_event_vector_jobs.py` | 验证封存入口、关键词、重试、失败持久化和回滚。 |
| `backend/README.md`、分阶段方案和本文 | 记录当前边界与复验入口。 |

## Why

同一事务提交事件和待办，可以覆盖 SQLite 提交后进程立刻退出的情况。重复封存返回已经封存的事件，数据库唯一约束为相同输入再提供一道保护。任务依赖事件的项目和 ID，删除事件会级联清理本地建索引任务。独立的 Chroma 删除任务在后续接入时实现。

## How to Test

在 `backend` 运行定向测试。

```powershell
python -m pytest -q tests/test_event_vector_jobs.py
```

新增 **5 项**定向测试通过，含 DSH 轮次已经登记任务、后续归档写入失败时的整轮回滚、SQLite 重开后的失败状态，以及旧库启动建表。装有 Chroma 的独立测试环境全量回归 **158 项通过**。测试使用临时数据库。

## Known Limitations

当前只登记新封存事件，已有封存事件的补建留给后续对账。任务可以在 Chroma 未配置时登记。后台领取、模型绑定、重试调度、Chroma 写入和 DSH 状态展示仍需接线。

## Architecture Impact

沿用已确认的 SQLite 与 Chroma 一致性规则。新增一张 SQLite 表，由服务正常启动时创建。现有 API 响应格式沿用原契约。

## Suggested Next Smallest Step

为事件详情提供项目范围内的只读索引状态，让 DSH 能显示待建或失败。
