# EM-014-M 向量只读双向对账

## What Changed

SQLite 提供已就绪的向量地址，Chroma 提供项目与模型集合中的实际事件 ID。对账核对配对后，从两个方向收集候选地址，再逐条复查。

| 报告类型 | 判断依据 |
| --- | --- |
| `missing` | SQLite 同一事件和模型空间的最新任务已就绪，Chroma 返回该 ID 不存在。 |
| `mismatch` | ID 存在，但封存任务的输入格式、输入指纹或向量有效性校验不通过。 |
| `orphan` | Chroma 有记录，SQLite 没有对应事件，也没有登记对应的精确清理任务。 |
| `untracked` | Chroma 有记录且 SQLite 事件仍存在，但该模型空间没有绑定的索引任务。 |

仍在排队、已失败或等候精确清理的地址保留原有处理路径。有效的 Release 向量保留匹配资格。索引读取故障、无效集合和库配对失败单独报告。集合内的 ID 清单读取失败时，跳过该集合的差异判断。报告只包含地址、差异类型和简短故障代码。

## Files Changed

| 文件 | 原有行为 → 本次变化及原因 |
| --- | --- |
| `backend/app/repositories/engineering.py` | 按任务或事件读取状态 → 增加就绪地址清单与按模型空间查最新任务。 |
| `backend/app/repositories/vector_index.py` | 可按已知地址读写 → 增加集合和 ID 清单读取，并区分缺失、匹配与不匹配。 |
| 新增 `backend/app/services/vector_reconciliation.py` | 汇总两个清单，逐条核对并生成差异和读取故障报告。 |
| 新增 `backend/app/reconcile_vector_store.py` | 增加一次性本地对账命令，使用已存在的库并以验证模式打开 Chroma。 |
| 新增 `backend/tests/test_vector_reconciliation.py` | 覆盖真实双向差异、读取故障、命令行及对账后数据完整性。 |
| `backend/README.md`、分阶段方案、本文 | 记录对账边界和复验方式。 |

## Why

从 SQLite 单向查会漏掉孤立向量，从 Chroma 单向查会漏掉已就绪但未存入的向量。初步清单只用于枚举地址。逐条核对时沿用写入及清理使用的 SQLite 写入保留锁，可避免并发清理导致已删除的地址被误报。对账不更新 SQLite 行，也不改变 Chroma 向量或集合。锁只在单条复查期间占用。

## How to Test

在 `backend` 运行专项回归。安装 Chroma 的环境会运行双向核对和命令行的真实库测试。

```powershell
python -m pytest -q tests/test_vector_reconciliation.py tests/test_vector_index.py
```

向量环境全量回归 **226 项通过**，其中 8 项为本步新增，包含真实 Chroma 差异、候选清单变化及命令行复跑。首次专项运行时，既有近邻查询再次出现 `Nothing found on disk`，随新增用例复跑 **9 项通过**，后续全量运行未再出现该错误。测试使用临时数据。

手动检查时先停止后端，确保 `MEMORYHUB_DATABASE_URL` 和 `MEMORYHUB_CHROMA_PATH` 指向已存在且配对的库，再执行以下命令。正常完成时退出码为 `0`，即使发现数据差异。读取故障时退出码为 `1`。结果中可同时存在已确认的差异和其他地址的读取故障。

```powershell
python -m app.reconcile_vector_store
```

## Known Limitations

本步按需生成一次报告，结果反映各地址被逐条核对时的状态。每日运行、自动登记修复和大范围重建属于后续步骤。集合和候选地址清单会在本次运行中暂存在内存。

## Architecture Impact

沿用决定 0017 的双库配对。无需新增 SQLite 表、公开 HTTP API 或依赖。

## Suggested Next Smallest Step

将已确认的孤立向量接入现有精确清理队列，入队前重新核对事件和任务状态。
