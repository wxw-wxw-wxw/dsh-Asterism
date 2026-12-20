# EM-014-I 向量清理任务登记

## What Changed

通过现有工程事件接口执行 `Delete` 时，SQLite 在删除事件的同一个事务内，将该事件已绑定的模型空间登记为 Chroma 清理目标。每条任务只保存项目 ID、事件 ID、模型标识、维度和登记时间。相同事件在同一模型空间内的多条索引任务合并为一个目标。不同版本或维度各自登记。

只要索引任务已绑定模型，即使它仍待建或已失败，也会登记目标。Chroma 可能已经收到写入，而 SQLite 还没确认就绪。没有绑定模型的事件没有已知精确目标。`Release` 和 `Reactivate` 继续通过原有生命周期路径处理。删除成功后，内部可按项目读取最早的清理任务，记录在 SQLite 重开后仍可用。

## Files Changed

| 文件 | 原有行为 → 本次变化及原因 |
| --- | --- |
| `backend/app/models/event_vector_job.py` | 只有依赖事件的建索引任务和凭据 → 新增独立清理任务表，保留删除后仍需使用的索引地址。 |
| `backend/app/models/__init__.py` | 导出建索引任务与凭据 → 同时导出清理任务模型，沿用启动建表流程。 |
| `backend/app/repositories/engineering.py` | 清除派生正文后删除事件 → 删除前登记去重后的模型空间，并提供按项目读取最早待处理目标的方法。 |
| 新增 `backend/tests/test_vector_cleanup_tasks.py` | 验证项目范围、删除回滚、SQLite 升级与重开，以及真实 Chroma 目标定位。 |
| `backend/README.md`、`docs/MemoryHub_工程记忆分阶段实施方案_v0.1.md`、本文 | 记录登记入口、当前范围和复验步骤。 |

## Why

建索引任务与凭据会随事件删除。先保存所需地址并与删除一起提交，可以避免事件已经删除但清理依据丢失，也避免删除回滚后仍留下指向有效事件的清理任务。Chroma 暂时不可用时，SQLite 仍能提交删除并保存清理依据。一次清理任务对应一个 Chroma 集合内的事件 ID，因此模型空间决定去重范围。

## How to Test

在 `backend` 运行专项测试。安装 `requirements-vector.txt` 的环境会额外验证真实 Chroma，SQLite 用例可在基础环境运行。

```powershell
python -m pytest -q tests/test_vector_cleanup_tasks.py tests/test_event_vector_jobs.py tests/test_event_vector_job_claims.py tests/test_context_operations.py
```

回滚用例先确认删除与清理目标已写入同一个尚未提交的 SQLite 事务，再注入错误，核对事件、原文、领取凭据和清理任务均回到删除前的状态。另一个用例用旧版表结构创建数据库，通过应用启动建表流程升级，删除事件后重开文件并读取清理目标。

基础环境专项回归 **47 项通过，2 项 Chroma 用例跳过**。向量环境完整后端回归 **199 项通过**，其中 7 项为本步新增。真实 Chroma 用例验证已就绪向量和 SQLite 尚未确认的向量都能通过登记地址定位。测试均使用临时数据，有 1 条现有测试客户端弃用提示。

## Known Limitations

本步只登记并读取待处理目标。Chroma 中的向量仍可留存，实际删除、读回核验和任务确认由后续执行器完成。定位依赖现有 Chroma 目录配置，任务中保存的是集合坐标。历史孤立向量或没有 SQLite 模型绑定记录的副本由后续扫描覆盖。

## Architecture Impact

新增一张 SQLite 表，服务正常启动时自动创建。沿用已确认的 SQLite 与 Chroma 职责和删除一致性规则，公开 API 与依赖保持原样。

## Suggested Next Smallest Step

实现单条精确清理执行器，按任务地址删除 Chroma 向量，核验该 ID 已不存在后确认任务完成。
