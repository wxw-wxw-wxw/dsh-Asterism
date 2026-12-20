# EM-014-N 孤立向量清理入队

## What Changed

对账命令新增 `--enqueue-orphans`。启用时先运行对账，再从本次报告选择 `orphan` 地址。登记前逐条复核库配对、SQLite 事件与索引任务、现有清理任务和 Chroma 记录。只有 SQLite 仍无对应来源、没有重复任务且 Chroma 向量仍在时，才向现有 SQLite 精确清理队列写入。实际删除继续由既有清理执行器完成。

命令输出中的 `orphan_cleanup` 包含 `queued`、`already_queued`、`source_exists`、`vector_missing` 或 `failed`。单条读写故障会保留该地址的当前状态，其他已确认地址可以继续处理。配对不符会停止余下登记。省略参数时，命令仍只输出只读报告。

## Files Changed

| 文件 | 原有行为 → 本次变化及原因 |
| --- | --- |
| `backend/app/services/vector_reconciliation.py` | 生成只读差异 → 增加按地址复核并登记精确清理的内部服务。 |
| `backend/app/reconcile_vector_store.py` | 命令只输出报告 → 增加显式参数和独立的登记结果字段。 |
| 新增 `backend/tests/test_orphan_vector_cleanup.py` | 验证复用清理执行器、存活事件保护、重复登记、故障隔离和事务回滚。 |
| `backend/tests/test_vector_reconciliation.py` | 测试只读命令 → 验证显式入队后任务存在且向量仍在，供既有执行器处理。 |
| `backend/README.md`、分阶段方案、本文 | 记录运行命令、处理范围和验证方式。 |

## Why

对账结果反映核查当时的状态。每条登记都在原有 SQLite 写入保留锁下重新核对，可与工程事件删除、索引写入和精确清理串行。复用原有队列可以保留原有的跨重启恢复、库配对复查和删除后读回确认。每条任务独立提交，一个地址失败时其他已确认的地址仍可入队。

## How to Test

在 `backend` 运行专项回归。装有 Chroma 的环境会覆盖真实入队、重复登记和执行器删除。

```powershell
python -m pytest -q tests/test_orphan_vector_cleanup.py tests/test_vector_reconciliation.py
```

基础环境专项 **9 项通过，4 项 Chroma 用例跳过**。向量环境专项 **13 项通过**，全量 **231 项通过**，包括 5 项新增用例。测试使用临时数据，有 1 条现有测试客户端弃用提示。

手动运行时，沿用既有的单进程部署，先停止后端并选中已配对的库，在 `backend` 执行下列命令。若对账或登记有故障，命令返回退出码 `1`，报告仍列出本次已登记的任务。重启后端后，已有清理线程会继续处理这些任务。

```powershell
python -m app.reconcile_vector_store --enqueue-orphans
```

## Known Limitations

本步由显式命令登记孤立向量。每日对账、缺失向量补建和指纹不匹配修复仍由后续步骤接入。

## Architecture Impact

沿用已确认的 SQLite 与 Chroma 职责、持久配对和精确清理队列。无需新增表、公开 HTTP API 或依赖。

## Suggested Next Smallest Step

为 SQLite 显示已就绪但 Chroma 缺失的向量接入安全重排，重新进入现有建索引队列。
