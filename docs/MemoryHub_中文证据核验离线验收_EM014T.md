# EM-014-T 中文候选证据核验离线验收

## What Changed

用独立合成项目复跑上一轮锁定的混合召回和重排。仅当原接收线 `3.2313294410705566` 会返回空时，用本地多语言 NLI 核验排名前两条候选的摘要事实。模型逐条输出支持、中立或矛盾。补回时必须有一条原始事实超过校准门槛，报告保留原文和事实序号。实验使用 `MoritzLaurer/mDeBERTa-v3-base-mnli-xnli` 的量化 ONNX 权重，实测文件 338,679,133 字节。 [模型说明](https://huggingface.co/MoritzLaurer/mDeBERTa-v3-base-mnli-xnli) · [固定 ONNX 快照](https://huggingface.co/MoritzLaurer/mDeBERTa-v3-base-mnli-xnli/tree/8adb042d524ecd5c26d3e3ba0e3fbcf7e2d0864c/onnx)

推理前固定 17 条有效事件、3 条范围对照事件、12 条校准查询和 16 条留出查询。留出组有 8 条有目标和 8 条无目标查询。每条正例预先标明应命中的事件和支持事实。样例 SHA-256 为 `7dd6893608155beef4de911cfb762cae5437b7bc579fbbfce9298bdaaaa61a63`，与结果文件核对一致。 [验收口径](../evals/cases/vector-evidence-zh.md) · 逐条结果（本地 `evals/results/vector-evidence-zh-v1.json`）

| 留出组方案 | 保留正确事件 | 无目标误报 | 预热后 p50 / p95 |
| --- | ---: | ---: | ---: |
| 冻结的混合与重排 | 6/8 | 1/8 | 2.04 / 2.44 秒 |
| 原流程加空结果证据核验 | 6/8 | 1/8 | 2.29 / 2.88 秒 |

范围泄漏为零。16 条留出查询中有 9 条触发核验，核验本身的增量 p95 为 612 毫秒。两条被原门槛挡下的正例都在核验候选前两位。密钥轮换的正确事实被判中立，支持分 `0.05333`。全角连接号的正确事实也被判中立，支持分 `0.00937`。本次校准锁定的支持门槛是 `0.50`，没有补回正确或错误记录。

「取消大文件上传后保留已上传部分」是无目标查询。它被原重排错误关联到「大文件上传凭证签发过早」，重排得分 `3.6152`，高于原接收线，因此跳过空结果核验。实验要求无目标误报 `0/8` 且至少额外补回一条带正确事实的记录，两项均未达到。

事后诊断对原流程已经接收的 7 条留出查询应用同一个核验模型和 `0.50` 门槛。它会挡住那条上传误报，同时只保留 6 条正确记录中的 2 条。此诊断说明扩大这款核验器的适用范围会损失召回，原始验收指标仍按预先固定的空结果方案计算。

## Files Changed

| 文件 | 用途 |
| --- | --- |
| `evals/cases/vector-evidence-zh.json`、`evals/cases/vector-evidence-zh.md` | 固定查询、来源证据标注、分组和验收规则。 |
| `evals/evaluate_vector_evidence.py` | 复用已有检索实验，在空结果分支运行本地核验并计算指标。 |
| `evals/results/vector-evidence-zh-v1.json` | 保存候选、核验过的事实、分数、接收结果和延迟。 |
| 分阶段方案、本文 | 记录本次负面结果和复验方法。 |

## Why

当正确记录已进入前两条候选，仍可能因为接收规则被挡下。这次将候选范围、重排模型和原门槛固定，观察摘要事实级核验能否恢复这些记录，并检查空结果分支是否覆盖实际误报。

## How to Test

在已有向量依赖与三个模型快照的环境，从仓库根目录运行以下命令。复跑会使用临时 SQLite 和 Chroma，并将结果写入新文件。

```powershell
& 'experiments/dsh-local/.state/em014-b/venv/Scripts/python.exe' evals/evaluate_vector_evidence.py 'experiments/dsh-local/.state/em014-b/model-cache/models--Qdrant--bge-small-zh-v1.5/snapshots/46fbe35fd4374a00fee7de77dfddaeb6dd6a2c59' 'experiments/dsh-local/.state/em014-b/reranker-cache/models--BAAI--bge-reranker-base/snapshots/2cfc18c9415c912f9d8155881c133215df768a70' 'experiments/dsh-local/.state/em014-b/nli-cache/models--MoritzLaurer--mDeBERTa-v3-base-mnli-xnli/snapshots/8adb042d524ecd5c26d3e3ba0e3fbcf7e2d0864c' --output evals/results/vector-evidence-zh-rerun.json
```

实际模型已完整离线运行。核对了样例和上一轮报告的哈希、标注范围、触发条件、校准分支及脚本语法。

## Known Limitations

本次仅使用小型合成项目和单款量化 NLI 模型。模型逐条检查摘要事实，跨多条事实或依赖原文的判断留待后续实验。延迟是单 CPU 线程预热后记录的检索与核验阶段之和。结论用于离线评估，现有搜索继续使用字面和别名通道。

## Architecture Impact

None

## Suggested Next Smallest Step

用独立难例试一轮能引用原文或摘要证据的指令式核验，同时测低分正确候选和高分误报。
