# EM-014-J 单条向量精确清理

## What Changed

`VectorCleanupExecutor.execute_next(project_id)` 处理指定项目最早的一条任务。先复核源事件已删除，再按任务中的项目、模型空间和事件 ID 执行 Chroma 删除。随后仅按 ID 读回，确认不存在时移除 SQLite 任务。向量的指纹或内容损坏也不会被当作 ID 已不存在。

Chroma 删除调用报错后仍尝试读回。目标已经不存在时可以完成任务。读回异常、目标仍在或源事件仍存在时，执行器保留任务，并以简短原因码向调用方报告失败。调用方可重新执行，SQLite 确认回滚后也可安全重试。

## Files Changed

| 文件 | 原有行为 → 本次变化及原因 |
| --- | --- |
| `backend/app/repositories/vector_index.py` | 按固定 ID 删除 → 增加独立的 ID 存在性检查，避免依赖向量内容或指纹来核验删除。 |
| 新增 `backend/app/services/vector_cleanup.py` | 接通单条任务的源事件检查、Chroma 删除与读回、SQLite 完成确认。 |
| 新增 `backend/tests/test_vector_cleanup.py` | 验证删除范围、读回与写入故障、SQLite 确认回滚和真实 Chroma 删除。 |
| `backend/README.md`、`docs/MemoryHub_工程记忆分阶段实施方案_v0.1.md`、本文 | 记录调用方式、实施边界和复验步骤。 |

## Why

SQLite 的写入锁将索引写入和清理串行化。清理期间先确认源事件已经删除，再等待本机 Chroma 的删除及核验，最后提交 SQLite 任务完成。Chroma 已删除而 SQLite 还未完成时，下一次执行会通过固定 ID 确认目标已经不存在。其他 SQLite 写操作可能在该窗口内等待。

## How to Test

在 `backend` 运行专项测试。装有 Chroma 的环境会同时验证实际索引文件。

```powershell
python -m pytest -q tests/test_vector_cleanup.py tests/test_vector_cleanup_tasks.py
```

基础环境专项 **11 项通过，5 项 Chroma 用例跳过**。向量环境的 9 项新增用例均通过。首次全量运行中，一项既有 Chroma 近邻查询返回 `Nothing found on disk`。将该用例与新增用例合跑三次，每次 **10 项通过**，随后完整复跑 **208 项通过**。测试均使用临时数据。

## Known Limitations

调用方须传入任务对应的 Chroma 库。任务当前只有集合坐标。如果换成空目录，读取也会返回目标不存在，原库的向量可能仍在。启动自动调度需要先定义如何识别对应的库，以及如何处理既有无库标识任务。错误码由单次调用返回，持续调度和失败监控属于后续任务。

## Architecture Impact

沿用既定的双库删除一致性规则，无表结构、公开 API 或依赖变化。

## Suggested Next Smallest Step

- **现有假设**　调用方传入写入时使用的 Chroma 库。
- **真实证据**　两个临时 Chroma 目录对同一目标返回不同结果。原库仍有向量，空目录返回不存在。
- **为什么需要改变**　如果自动执行器只依赖当前目录，切换目录后可能移除清理任务，原库中的向量仍会保留。
- **拟议设计**　用持久的库标识约束自动执行。只有归属匹配时才核验清理。既有无标识任务的处理规则待用户确认。
- **影响范围**　后续涉及 Chroma 初始化、SQLite 任务的库归属以及启动调度。当前执行器继续由内部调用方显式传入库。
