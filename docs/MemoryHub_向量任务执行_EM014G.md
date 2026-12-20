# EM-014-G 向量任务执行

## What Changed

内部调用方以模型名称、修订号和本地模型快照目录初始化 `FastEmbedEncoder`，以该编码器报告的模型标识与维度领取任务。`VectorJobEmbeddingExecutor.execute` 从 SQLite 读取封存标题和摘要，重算 `title-summary-v1` 指纹。它核对项目、任务、事件、模型、领取凭据和到期时间，随后关闭数据库会话，再进行 CPU 推理。返回结果前重新读取同一任务。事件已删除、凭据到期或被替换时，本次结果作废。已 Release 的封存事件仍可完成生成。

成功时返回有限、非零、维度正确的归一化向量，任务保持 `pending`，领取凭据供下一个步骤使用。当前凭据下的推理错误或无效向量分别记录 `embedding / encoding_failed` 或 `embedding / invalid_embedding`，并清除凭据。错误正文和原始对话均不进入向量任务。

## Files Changed

| 文件 | 原有行为 → 本次变化 |
| --- | --- |
| `backend/app/repositories/engineering.py` | 分别读取任务和领取记录 → 增加项目内的单次关联读取，同时取得封存事件。 |
| `backend/app/services/engineering.py` | 登记、领取和记录失败 → 增加对有效领取凭据和封存输入指纹的核对。 |
| 新增 `backend/app/services/vector_embedding.py` | 增加本地模型适配器和单任务执行器，负责生成、复查和错误映射。 |
| 新增 `backend/requirements-embedding.txt` | 单独声明执行本地模型所需的 FastEmbed 0.9.1。 |
| 新增 `backend/tests/test_vector_embedding.py` | 覆盖输入边界、失败写入、竞争，以及本地模型真实推理。 |
| `backend/README.md`、`docs/MemoryHub_工程记忆分阶段实施方案_v0.1.md`、本文 | 记录配置、阶段进度和复验方式。 |

## Why

在模型执行前校验数据来源，可以避免把其他项目的内容或过期任务交给编码器。推理可能比一次数据库读写长，因此数据库会话在推理前关闭。推理后的复查让执行器可以丢弃并发删除或重新领取之后的旧结果。Chroma 写入步骤仍需在自己的写入边界复查资格。

本次沿用 EM-014-B 已下载的 BGE 中文模型作为首个适配器的验证对象。配置者显式指定模型和本地快照，修订号应与实际快照对应，模型变化后应使用新的修订号。FastEmbed 从该目录离线加载。模型初始化在领取前完成，配置或文件缺失时调用方可以直接修正配置。

## How to Test

在 `backend` 运行离线回归。常规测试使用临时 SQLite 和可控编码器。

```powershell
python -m pytest -q tests/test_vector_embedding.py tests/test_event_vector_job_claims.py
```

复用 EM-014-B 的模型快照时，在装有 `requirements-embedding.txt` 的 Python 环境运行下列命令。

```powershell
$env:MEMORYHUB_TEST_FASTEMBED_MODEL_DIR = (Resolve-Path '../experiments/dsh-local/.state/em014-b/model-cache/models--Qdrant--bge-small-zh-v1.5/snapshots/46fbe35fd4374a00fee7de77dfddaeb6dd6a2c59').Path; python -m pytest -q tests/test_vector_embedding.py
```

基础环境专项回归 **20 项通过**，跳过 1 项需本地快照的测试。安装了 FastEmbed 与 Chroma 的环境全量后端回归 **181 项通过**，包括合成封存事件的真实 CPU 推理，生成了 512 维单位向量。验证使用临时 SQLite 和 Chroma 目录。

## Known Limitations

这一环节的输出保留在进程内。Chroma 持久化与读回核验、任务重试和后台调度由后续任务接入。模型自身会截断超长输入，现有规范 JSON 中的标题位于摘要之后，长摘要可能使标题超出模型窗口。本次沿用已登记的输入格式和指纹，长摘要的向量召回效果留待语义检索评估。

## Architecture Impact

沿用 SQLite 管理任务与状态、Chroma 保存派生向量的设计。无表结构或 API 变化。FastEmbed 通过单独依赖文件安装，应用启动时不加载模型。

## Suggested Next Smallest Step

将当前凭据生成的向量写入 Chroma，按稳定 ID 读回并核对模型和输入指纹，再在 SQLite 确认任务就绪。
