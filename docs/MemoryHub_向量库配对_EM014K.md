# EM-014-K 向量库持久配对

## What Changed

Chroma 通过一个保留集合的 UUID 标识索引库。SQLite 用独立表保存固定配对，在向量写入之前单独提交。库整体搬到新路径后，UUID 随 Chroma 数据保留。重建的空库没有原 UUID。

服务启动时核对配对。全新数据库或只有尚未绑定模型的索引任务时，首次启用 Chroma 可自动建立配对。已有已绑定模型的索引任务或精确清理任务时，首次配对需通过命令确认原库。错误目录会导致向量健康检查返回 `503`，SQLite 工程事件及关键词查询可继续使用。索引写入和清理执行前也各自检查配对，失败时保留已有任务。

## Files Changed

| 文件 | 原有行为 → 本次变化及原因 |
| --- | --- |
| `backend/app/models/event_vector_job.py`、`backend/app/models/__init__.py` | 向量相关表依赖当前配置定位库 → 新增单条持久配对，启动时随其他模型建表。 |
| `backend/app/repositories/vector_index.py` | 客户端只按路径打开 → 读取或创建保留集合的 UUID，以便在重开或搬目录后识别库。 |
| 新增 `backend/app/services/vector_store.py`、`backend/app/confirm_vector_store.py` | 无配对规则和迁移入口 → 增加首次配对、核验及显式确认原库。 |
| `backend/app/main.py` | 启动和健康检查验证 Chroma 连接 → 同时验证库配对，向量健康单独报告配对问题。 |
| `backend/app/services/vector_indexing.py`、`backend/app/services/vector_cleanup.py` | 校验任务及事件后操作当前库 → Chroma 操作前复查配对，避免写入或确认错误的库。 |
| 新增 `backend/tests/test_vector_store.py`，更新 `backend/tests/test_vector_indexing.py` 和 `backend/tests/test_vector_cleanup.py` | 覆盖旧库确认、跨进程启动、搬目录、错误库和旧链路回归。 |
| `backend/README.md`、分阶段方案、决定 0017、本文 | 记录使用方式、用户决定和当前边界。 |

## Why

事件 ID 的读回只对当前库成立。路径可能变更或被清空后重建，持久库标识可以确认「不存在」这一结果来自正确的库。先提交配对再写向量，后续的任务就绪确认即使回滚，库归属仍然可查。

## How to Test

在 `backend` 运行以下回归。装有 Chroma 的环境会使用临时数据库执行真实写入、清理和子进程迁移。

```powershell
python -m pytest -q tests/test_vector_store.py tests/test_vector_cleanup.py tests/test_vector_indexing.py tests/test_vector_index.py
```

基础环境全量 **188 项通过，20 项按依赖跳过**。向量环境全量 **213 项通过**，包含 5 项新增用例、本地模型真实推理、旧库升级和跨进程搬目录验证。测试均使用临时数据库，有 1 条现有测试客户端弃用提示。

迁移操作仅用于历史上实际使用同一个 Chroma 库的 SQLite。先停止服务，确认两个数据库的配置均指向原有文件，再在 `backend` 执行命令并重启。确认命令拒绝覆盖已有配对。

```powershell
python -m app.confirm_vector_store --confirm-original
```

## Known Limitations

首次迁移由用户确认历史归属。已有历史任务曾写入多个独立库时，需要先厘清归属，任务可继续留待处理。库目录复制品会继承原标识，当前规则以一份启用的 Chroma 库为边界。清理执行仍由内部调用方发起。

## Architecture Impact

新增 SQLite 单行表和 Chroma 保留集合，旧数据库由现有建表逻辑升级。沿用决定 0016 的双库职责，本次配对约束见 [决定 0017](decisions/0017-vector-store-pairing.md)。

## Suggested Next Smallest Step

接入启动后的精确清理调度，只在配对验证通过时恢复持久化的清理任务。
