# EM-014-C 本地 Chroma 向量库接入

## What Changed

FastAPI 可以在启动时打开独立的本地 Chroma 持久化目录。内部适配器按项目、模型版本和维度分集合，接受已计算的向量，支持按事件 ID 重复写入、余弦近邻查询和删除。集合只持久化事件 ID、向量及范围元信息。服务提供独立的向量索引状态检查。

## Files Changed

| 文件 | 原有行为 → 本次变化 |
| --- | --- |
| 新增 `backend/requirements-vector.txt`，更新 `backend/.gitignore` | 默认后端安装 → 可选安装固定版 Chroma，默认数据目录忽略提交。 |
| `backend/app/config.py`、`backend/app/main.py` | SQLite 启动和通用健康检查 → 按配置加载向量索引并独立报告状态。 |
| 新增 `backend/app/repositories/vector_index.py` | 增加项目和模型隔离的本地向量存储接口。 |
| `backend/tests/test_health.py`，新增 `backend/tests/test_vector_index.py` | 验证默认模式、状态检查、隔离、输入校验和新进程重开持久化。 |
| `backend/README.md`、`AGENTS.md`、分阶段方案，新增决定 0016 和本文 | 记录启用方法、实现范围和用户决定。 |

## Why

将相似度索引与事件事实分开，使系统可以先验证存储与隔离，再讨论如何可靠地维护派生数据。模型及输入格式的标识由调用方提供，维度相同的不同版本各用自己的集合。由应用提供向量，避免索引自行选择模型或保存正文。 [Chroma 客户端](https://docs.trychroma.com/reference/python/client) · [用户决定](decisions/0016-local-chroma-event-index.md)

## How to Test

在 `backend` 目录执行以下命令。

```powershell
python -m pip install -r requirements-vector.txt
```

```powershell
python -m pytest -q tests/test_health.py tests/test_vector_index.py
```

向量集成测试使用临时目录。重开测试在三个依次退出的进程里分别写入、读取并删除、核对删除结果。

默认环境全量回归 **147 项通过**，跳过一组需要 Chroma 的专项测试。装有 Chroma 的独立环境全量回归 **153 项通过**，最终向量和健康检查定向复验 **10 项通过**。未启用现有项目的索引。

## Known Limitations

当前只支持单个本地后端进程访问持久化目录。返回值是 Chroma 的候选事件 ID 和距离。工程事件当前状态、历史版本有效性、模型生成、DSH 语义检索和派生索引清理仍需接线。

## Architecture Impact

新增一个显式启用的派生索引。原有 SQLite 仍保存事件事实与生命周期。无需修改 SQLite 表结构。 [决定 0016](decisions/0016-local-chroma-event-index.md)

## Suggested Next Smallest Step

一起确定事件封存、退出和删除后，Chroma 更新失败时如何阻止过期候选被采用及如何恢复索引。
