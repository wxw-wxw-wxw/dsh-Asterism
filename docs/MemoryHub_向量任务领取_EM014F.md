# EM-014-F 向量任务领取与模型绑定

## What Changed

内部服务 `claim_next_vector_job` 接收项目 ID、Embedding 模型标识和维度以及领取时长。它按登记顺序选择一条可处理的待建任务。任务首次绑定模型与发放限时凭据在同一个 SQLite 写入事务提交。

凭据有效期内，其他执行者可领取其他待建任务。凭据到期后，同一模型可以接回任务，新凭据取代旧凭据。旧凭据无法登记失败。有效凭据提交失败时，SQLite 同事务保存失败阶段、原因码和时间，并清除领取记录。

只要仍存在且已封存，退出使用的事件也可被领取。删除事件会级联清理该任务及其领取记录。

## Files Changed

| 文件 | 原有行为 → 本次变化 |
| --- | --- |
| `backend/app/models/event_vector_job.py`、`backend/app/models/__init__.py` | 独立向量任务表 → 新增可到期的任务领取记录。 |
| `backend/app/repositories/engineering.py` | 可按 ID 找任务 → 按项目、状态、模型和到期时间选择一条任务。 |
| `backend/app/services/engineering.py` | 登记任务和失败 → 增加原子领取、模型绑定和已绑定任务的失败凭据校验。 |
| 新增 `backend/tests/test_event_vector_job_claims.py`，更新 `backend/tests/test_event_vector_jobs.py` | 验证竞争、故障回滚、数据库重开、删除和旧库升级。 |
| `backend/README.md`、分阶段方案和本文 | 记录当前范围和复验步骤。 |

## Why

SQLite 的写入事务覆盖任务选择、模型绑定和凭据保存，两个连接争抢同一任务时只有一个能获得有效凭据。进程中断时，存储中的到期时间决定何时可以接回。模型绑定保留在任务中，让重领沿用同一套向量空间。

## How to Test

在 `backend` 运行以下命令。

```powershell
python -m pytest -q tests/test_event_vector_job_claims.py tests/test_event_vector_jobs.py
```

两个连接会同时争抢一个临时 SQLite 任务。重开数据库后，测试验证到期前仍占用，到期后凭据更换。另一个测试在写入已发送到 SQLite、事务尚未提交时注入故障，核对模型绑定和凭据均回滚。

新增 **5 项**专项测试通过。装有 Chroma 的独立环境全量后端回归 **165 项通过**。测试使用临时数据库。

## Known Limitations

当前提供内部领取接口。后台执行器启动、实际模型配置、向量生成、Chroma 写入核验和失败重试调度留给后续步骤。任务在领取期间仍显示待建。限时凭据保护 SQLite 中的任务状态，Chroma 操作前后的资格复查仍需在执行阶段接通。

## Architecture Impact

新增一张 SQLite 领取表，由正常启动创建。沿用已确认的双库一致性规则，无新依赖。

## Suggested Next Smallest Step

接通一个显式配置的 Embedding 执行器，读取已领取任务并生成向量。
