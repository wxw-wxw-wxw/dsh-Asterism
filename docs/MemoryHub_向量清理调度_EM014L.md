# EM-014-L 精确清理自动调度

## What Changed

启用 Chroma 且启动配对通过后，FastAPI 启动一个后台清理线程。它从 SQLite 读取有待清理任务的项目，复用单条精确清理执行器。已有任务会在启动后开始处理，服务运行期间新提交的任务也会被下一轮发现。每条任务仍在操作 Chroma 前复查配对，读回确认目标不存在后才移除 SQLite 记录。

每轮最多处理每个项目 16 条任务，轮末等待 5 秒。同一项目的最早任务遇到故障时保留原任务，下一轮重试，当前轮继续其他项目。配对问题会暂停整轮清理。服务关闭时停止派发，等待已开始的单条操作退出。

## Files Changed

| 文件 | 原有行为 → 本次变化及原因 |
| --- | --- |
| `backend/app/repositories/engineering.py` | 可按项目读取待清理任务 → 增加从任务表发现待处理项目的查询，让启动后可以恢复积压。 |
| 新增 `backend/app/services/vector_cleanup_worker.py` | 增加定时检查、逐项目派发、失败重试和停止信号。 |
| `backend/app/main.py` | 启动时核对库配对 → 验证通过后启动清理线程，随应用关闭回收。 |
| 新增 `backend/tests/test_vector_cleanup_worker.py` | 验证启动资格、故障隔离与重试，以及真实 Chroma 的积压恢复和运行期清理。 |
| `backend/README.md`、分阶段方案、本文 | 记录启用条件、处理规则和复验方式。 |

## Why

SQLite 中的任务本身可以跨重启恢复。直接轮询这张表也能发现服务运行期间提交的删除，避免依赖进程内通知。清理线程复用单条操作的事务和配对检查。有限批量给其他项目处理机会，连续失败时每轮只尝试该项目的第一条任务。

## How to Test

在 `backend` 运行以下专项回归。装有 Chroma 的环境额外运行真实启动用例。该用例在启动前放入一条待清理任务，启动后再通过删除 API 登记一条，分别核对队列清空、向量实际删除和关闭时线程退出。

```powershell
python -m pytest -q tests/test_vector_cleanup_worker.py tests/test_vector_cleanup.py tests/test_vector_store.py
```

基础环境的调度、健康检查与清理专项 **14 项通过，4 项 Chroma 用例跳过**。向量环境完整后端回归 **218 项通过**，包含 5 项新增用例。测试均使用临时数据，有 1 条现有测试客户端弃用提示。

## Known Limitations

当前只处理已登记的精确清理任务。没有任务记录的历史孤立向量由后续对账发现。同一项目的最早任务持续失败时，后续任务继续等待。服务关闭会等待正在运行的本地 Chroma 操作完成。

## Architecture Impact

沿用决定 0017 的 SQLite 与 Chroma 配对和既有单进程部署。无需新增表、依赖或公开 API。

## Suggested Next Smallest Step

实现一次只读的 SQLite 与 Chroma 双向核对，识别没有清理任务的孤立向量，以及 SQLite 已就绪但 Chroma 缺失的向量。
