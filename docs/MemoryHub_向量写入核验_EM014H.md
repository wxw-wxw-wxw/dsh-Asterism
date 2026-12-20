# EM-014-H 向量写入与核验

## What Changed

`VectorJobIndexer` 接收一条已领取任务。它先按事件 ID 在该项目和模型空间中读回 Chroma。存在格式、SHA-256 输入指纹和维度均匹配的有效向量时，直接确认 SQLite 就绪并清除凭据。缺少匹配记录时，执行 Embedding，按同一个事件 ID 写入，再读回核验。Chroma 中只存事件 ID、向量、输入格式和输入指纹，项目和模型由集合隔离并校验。

写入报错后仍尝试读回。读回证实写入成功时确认就绪。确定写入失败或写完读回不匹配时，分别保存 `chroma_write / upsert_failed` 或 `chroma_verify / readback_mismatch`，状态为 `failed`。读回操作异常时保存 `chroma_verify / read_failed`，状态仍为 `pending`，有效凭据可再试，凭据到期后可重领。故障正文不会写入任务。成功恢复后最近一次故障记录仍可内部查询。

## Files Changed

| 文件 | 原有行为 → 本次变化 |
| --- | --- |
| `backend/app/repositories/vector_index.py` | 只按 ID 写向量 → 可记录输入指纹，并按 ID 校验元数据及存储向量。 |
| `backend/app/services/engineering.py` | 核对领取输入与登记失败 → 增加就绪事务及读回结果不确定时保留待建资格。 |
| 新增 `backend/app/services/vector_indexing.py` | 增加单任务查重、生成、写入、读回和就绪确认。 |
| 新增 `backend/tests/test_vector_indexing.py` | 验证真实 Chroma、故障恢复、删除竞争以及本地模型链路。 |
| `backend/tests/test_vector_index.py` | 重开进程验证向量持久化 → 同时核对记录的输入指纹。 |
| `backend/README.md`、`docs/MemoryHub_工程记忆分阶段实施方案_v0.1.md`、本文 | 记录内部调用方式、阶段进度及复验步骤。 |

## Why

Chroma 的成功应答可能丢失，SQLite 的最终提交也可能回滚。按同一 ID 查证当前输入后，可复用已持久化的向量，避免重复推理与重复记录。SQLite 先验证任务与当前凭据，在本机 Chroma 的单条写入和读回期间保留写入事务，以便与删除及凭据更换串行。Chroma 读回后、SQLite 确认就绪前再次检查凭据。模型推理在事务外执行。

## How to Test

在 `backend` 的 Chroma 环境中运行专项测试。

```powershell
python -m pytest -q tests/test_vector_indexing.py tests/test_vector_index.py tests/test_event_vector_job_claims.py
```

在同时安装 Chroma 与 FastEmbed 的环境中指定本地快照，可覆盖真实模型到索引的完整链路。

```powershell
$env:MEMORYHUB_TEST_FASTEMBED_MODEL_DIR = (Resolve-Path '../experiments/dsh-local/.state/em014-b/model-cache/models--Qdrant--bge-small-zh-v1.5/snapshots/46fbe35fd4374a00fee7de77dfddaeb6dd6a2c59').Path; python -m pytest -q
```

新增专项 **11 项通过**，含真实本地模型到 Chroma 的链路。向量环境全量后端回归 **192 项通过**，含新进程重开索引并验证指纹。基础环境 **174 项通过，13 项按配置跳过**。两种环境均使用临时数据，各有 1 条现有测试客户端弃用提示。

## Known Limitations

SQLite 与 Chroma 分别提交。Chroma 已写入而 SQLite 尚未确认时，下一次有效领取可以读回复用。确认就绪后再删除事件，残留向量需由后续精确清理处理。Chroma 操作慢时，同一个 SQLite 文件的其他写入会等待。当前入口由内部调用方显式执行，失败任务重排、后台调度、清理和 DSH 语义检索都留给后续任务。

## Architecture Impact

沿用已确认的双库职责与一致性规则，无 SQLite 表结构、公开 API 或依赖变化。Chroma 单条记录新增无正文的输入格式与指纹元数据，缺少这些元数据的旧记录可由当前输入重建。

## Suggested Next Smallest Step

将事件删除和精确清理任务登记放入同一个 SQLite 事务，为后续按项目与事件 ID 清理 Chroma 建立可恢复的依据。
