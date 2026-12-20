# EM-014-S 中文交叉编码器离线验收

## What Changed

在合成临时库中比较当前字面搜索、当前向量搜索、两者的 RRF 混合，以及相同混合候选池接交叉编码器。字面和向量部分使用当前后端代码。模型使用现有的 `BAAI/bge-small-zh-v1.5` 及官方 `BAAI/bge-reranker-base` ONNX 权重，全程本地 CPU 推理。重排模型的 ONNX 文件为 1,112,459,588 字节，另有 17,098,107 字节的 tokenizer。 [BAAI ONNX 文件](https://huggingface.co/BAAI/bge-reranker-base/tree/2cfc18c9415c912f9d8155881c133215df768a70/onnx)

预先固定 16 条有效事件、3 条范围对照事件、12 条校准查询及 16 条留出查询。模型运行前的样例 SHA-256 为 `4f1df33cb20e2c270cc9cca651c49427b1a92053d8f0229f33d742a5e49e4237`，与结果文件核对一致。候选最多 8 条，最终最多返回 3 条。分数下限由校准无目标查询确定，随后锁定并评估留出组。 [验收口径](../evals/cases/vector-reranker-zh.md) · 逐条结果（本地 `evals/results/vector-reranker-zh-v1.json`）

| 留出组方案 | 正确记录进候选 | 未筛分数时首位 | 未筛分数时前三 | 筛后保留正确记录 | 无目标误报 | CPU p50 / p95 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 字面 | 1/8 | 1/8 | 1/8 | 1/8 | 0/8 | 3.3 / 6.8 ms |
| 向量 | 7/8 | 7/8 | 7/8 | 1/8 | 0/8 | 45.5 / 61.1 ms |
| 字面加向量 | 8/8 | 8/8 | 8/8 | 0/8 | 0/8 | 49.2 / 67.3 ms |
| 混合加 reranker | 8/8 | 8/8 | 8/8 | 5/8 | 0/8 | 1462.3 / 1959.2 ms |

范围泄漏为零。重排在相同候选池上持平于混合排序，接收后保留 5 条正确记录。预设初筛要求为无目标误报 `0/8` 且保留至少 `6/8` 条正确记录，本次差 1 条，结果为 **未通过自动采用初筛**。RRF 分数主要反映名次，直接套用统一接收下限会令本组混合结果全空。

校准组最强的误报是「翻页保持随机顺序」命中「游标分页补齐唯一排序键」，把重排接收线推到 3.2313。留出组漏掉的三条正确记录是密钥轮换、令牌生效时间容差、表情符号高亮错位，它们都已排在各自的首位。两条的正确分数还低于留出组最高负例。留出分数仅用于事后诊断，验收仍使用校准锁定的规则。

## Files Changed

| 文件 | 用途 |
| --- | --- |
| `evals/cases/vector-reranker-zh.json`、`evals/cases/vector-reranker-zh.md` | 固定合成查询、标签、数据划分和验收标准。 |
| `evals/compare_vector_reranking.py` | 构建临时索引，复用后端检索，运行本地重排并计算指标。 |
| `evals/results/vector-reranker-zh-v1.json` | 保存逐条候选、原始分数、接收结果和延迟。 |
| 分阶段方案、本文 | 记录本次结果、复验方式和后续边界。 |

## Why

候选覆盖、排序和接收可以各自出错。固定候选池后，才能看出重排带来的是名次变化还是更可分的接收分数。用留出组核验接收，可以同时观察错误历史进入 Agent 的风险和正确转述被挡下的代价。

## How to Test

在有向量依赖和两个本地快照的环境，从仓库根目录执行以下命令。它会使用临时 SQLite 和 Chroma，并将复跑结果写入新文件。

```powershell
& 'experiments/dsh-local/.state/em014-b/venv/Scripts/python.exe' evals/compare_vector_reranking.py 'experiments/dsh-local/.state/em014-b/model-cache/models--Qdrant--bge-small-zh-v1.5/snapshots/46fbe35fd4374a00fee7de77dfddaeb6dd6a2c59' 'experiments/dsh-local/.state/em014-b/reranker-cache/models--BAAI--bge-reranker-base/snapshots/2cfc18c9415c912f9d8155881c133215df768a70' --output evals/results/vector-reranker-zh-rerun.json
```

新增离线对照完整运行。现有后端字面检索与向量候选专项 **23 项通过**。

## Known Limitations

样例规模小，来自单个合成工程项目。延迟是这台机器单 CPU 线程、模型预热后按查询测得。现有产品搜索仍使用字面和别名通道，重排权重只用于本地实验。

## Architecture Impact

None

## Suggested Next Smallest Step

用新一组同项目难负例和被挡下的中文转述类型，验证少量候选的证据复核能否在维持低误报的同时保住更多正确记录。
