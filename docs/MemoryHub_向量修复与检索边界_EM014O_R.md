# EM-014-O 至 R 向量修复与检索边界

## What Changed

- **EM-014-O**　SQLite 显示就绪但 Chroma 向量缺失或不匹配时，重新核对封存输入、模型、配对和任务状态，再将同一任务改回待建。已绑定模型的失败任务支持按任务 ID 显式重试，保留失败原因。
- **EM-014-P**　服务在配对通过后恢复每日对账日程。首次启用时安排在 24 小时后，重启沿用已保存的下次时间。对账成功时，每个集合只自动处理单条差异。多处差异、集合缺失、未登记向量和读取故障留待检查。
- **EM-014-Q**　配置了本地快照才启动后台索引。按项目领取与所选模型兼容的任务，模型推理在 SQLite 事务外，Chroma 写入后读回确认就绪。精确清理仍有独立线程。
- **EM-014-R**　内部候选选择先由 SQLite 给出本项目有效、已封存且最新索引任务就绪的 ID。Chroma 仅在允许 ID 内计算排名。返回前重新检查状态、任务身份和 Chroma 输入指纹，可少于请求的数量。

## Files Changed

| 文件 | 原有行为 → 本次变化及原因 |
| --- | --- |
| `backend/app/services/engineering.py` | 领取流程内部核对封存内容 → 共用输入核对供索引重排使用。 |
| `backend/app/services/vector_reconciliation.py`、`backend/app/reconcile_vector_store.py` | 孤立向量可登记清理 → 支持重排失效向量及显式重试失败任务。 |
| `backend/app/models/event_vector_job.py`、`backend/app/models/__init__.py`、新增 `backend/app/services/vector_reconciliation_worker.py` | 只有按需对账 → 持久化每日计划并后台运行。 |
| `backend/app/config.py`、`backend/app/main.py`、新增 `backend/app/services/vector_indexing_worker.py` | 由内部调用方领取并执行 → 显式配置本地模型后由后台处理。 |
| `backend/app/repositories/engineering.py`、`backend/app/repositories/vector_index.py`、新增 `backend/app/services/vector_candidates.py` | Chroma 可在集合内无范围排序 → 支持 SQLite 给出的精确允许 ID，并复查排序结果。 |
| 新增 `backend/tests/test_vector_repairs.py`、`backend/tests/test_vector_candidates.py` | 验证真实补建、本地后台、持久日程、排名前隔离和并发 Release。 |
| `backend/README.md`、分阶段方案、本文 | 记录启用、复验和当前边界。 |

## Why

修复沿用原任务 ID、模型标识及输入指纹，使领取、重试和幂等读回延续现有规则。对账可发现精确清理队列缺少依据的情况，但集合级异常可能需要项目级重建，后台只处理能独立复核的单条差异。项目与状态的范围核对在 Chroma 排名之前执行，因此被 Release 的近邻不会占用候选名额。返回前再检查，可处理排序期间发生的 Release、删除或索引重排。

## How to Test

在 `backend` 运行以下专项测试。

```powershell
python -m pytest -q tests/test_vector_repairs.py tests/test_vector_candidates.py
```

安装向量依赖并设置 `MEMORYHUB_TEST_FASTEMBED_MODEL_DIR` 后，测试会在真实 FastAPI 生命周期中加载本地模型，封存事件并等待 Chroma 就绪。失效重排测试使用临时 Chroma，核对同一任务的状态变化和恢复后的指纹。

向量环境新增专项 **13 项通过**，全量后端回归 **244 项通过**。测试使用临时数据库，有 1 条现有测试客户端弃用提示。

离线复测沿用 `evals/compare_embeddings.py` 的 8 条合成事件和 5 条查询。用每条事件的首句作标题及摘要目标，其余文字作事实，封存结果设为 `unverified`，再通过 `render_event_vector_input` 使用实际索引格式。查询使用同一本地快照的 `query_embed`，按余弦相似度排序。

| 查询 | 预期 | 实测 |
| --- | --- | --- |
| 缓存穿透转述 | 缓存穿透事件 | 第 1，0.57047 |
| CSV 串租户转述 | CSV 串租户事件 | 第 6，0.50269 |
| Webhook 重放转述 | Webhook 幂等事件 | 第 2，0.54691 |
| 只有进行中记录的限流实验 | 无结果 | 最高错误候选 0.44753 |
| 不存在的图片解码故障 | 无结果 | 构建故障排首位，0.56242 |

这组数据中，单一相似度阈值无法同时保留正确候选并拒绝两个无目标查询。样例仍为合成数据，范围隔离通过也不能代表语义相关性通过。语义候选接入现有搜索前，需要单独确认接受口径。

## Known Limitations

自动对账先保存下次日期，再开始本轮扫描。若进程在扫描中退出，本轮由下一个计划窗口或手动对账补上。已经失败的索引任务由用户显式重试。待建任务只由兼容的模型处理，换模型的迁移独立决策。候选选择目前是内部接口，现有工程事件搜索继续使用字面和别名通道。

## Architecture Impact

新增一张 SQLite 日程表，由既有启动流程创建。延续用户确认的本地配对、独立索引和 Scope 规则。Chroma 与 FastEmbed 仍是可选依赖，HTTP 搜索契约保持原样。

## Suggested Next Smallest Step

用固定中文正负例验证语义结果的接收和拒答，再决定如何将合格候选接入现有搜索。
