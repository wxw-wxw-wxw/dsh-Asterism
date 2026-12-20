# EM-014-U 中文指令式证据核验离线验收

## What Changed

冻结的混合检索与重排流程使用原接收线 `3.2313294410705566`。对照流程核验重排前两条候选，覆盖高分和低分，每条提供标题和两条摘要事实。模型只能给出一个事实编号或返回空。脚本核对该编号属于本次展示的候选，并从样例取回事实原文与序号。

核验使用 Qwen2.5-3B-Instruct 的 `Q4_K_M` 权重和 llama.cpp `b6800`，Windows CPU 运行，实测权重为 2,104,932,768 字节。模型服务仅监听本机回环地址。 [固定模型快照](https://huggingface.co/Qwen/Qwen2.5-3B-Instruct-GGUF/blob/7dabda4d13d513e3e842b20f0d435c732f172cbe/qwen2.5-3b-instruct-q4_k_m.gguf) · [运行时版本](https://github.com/ggml-org/llama.cpp/releases/tag/b6800)

推理前固定 15 条有效事件、3 条范围对照事件和 16 条留出查询，样例 SHA-256 为 `71f99b4ade79c7263dcb574f28529f9c7b2f218b0970b19e9ac907f7100fa202`。通过条件为至少 6/8 条正例同时选对事件和事实，8 条无目标查询误报为零，无越界和无效输出。 [验收口径](../evals/cases/vector-instruction-evidence-zh.md) · 逐条结果（本地 `evals/results/vector-instruction-evidence-zh-v1.json`）

| 留出组方案 | 选对事件 | 同时选对事件和事实 | 无目标误报 | 预热后 p95 |
| --- | ---: | ---: | ---: | ---: |
| 冻结的混合检索与重排 | 5/8 | 未评分 | 1/8 | 1.91 秒 |
| 对前两条候选做指令式核验 | 3/8 | 3/8 | 0/8 | 7.33 秒 |

8 条正例的正确事件都排在第一位。核验补回断网续传和翻页快照两条低分正例，同时对原先命中的 5 条正例中的 4 条返回空。比如 `U05` 的摘要明确写着网页预览已遮住证件号、导出的 PDF 暴露完整号码，核验仍返回空。`U10` 要找把请求有效窗口延长到三十分钟的事件，候选写的是维持五分钟，核验挡住了这条高分误报。范围泄漏和无效输出均为零。核验阶段本身的 p95 为 5.64 秒。整体未通过预设门槛。

固定回放复用了 EM-014-T 的候选次序和摘要。密钥轮换 `T01` 和全角连接号 `T04` 仍返回空，取消上传保留进度的高分误报 `T12` 被挡住。三条回放不计入留出组指标。

## Files Changed

| 文件 | 变更 |
| --- | --- |
| `evals/cases/vector-instruction-evidence-zh.json` | 新增固定项目、查询和证据标注。 |
| `evals/cases/vector-instruction-evidence-zh.md` | 新增实验协议和预设通过条件。 |
| `evals/evaluate_instruction_evidence.py` | 新增本地指令核验、引用校验和计分。 |
| `evals/results/vector-instruction-evidence-zh-v1.json` | 新增逐条候选、模型原始输出、支持事实和延迟。 |
| `docs/MemoryHub_工程记忆分阶段实施方案_v0.1.md` | 补记实验结果。 |
| `docs/MemoryHub_中文指令核验离线验收_EM014U.md` | 新增本报告。 |

## Why

上一轮的空结果核验会跳过高分误报。这次让高分和低分候选都接受同一套事实核验，直接测量拦住误报需要付出多少召回和响应时间。正确候选已在首位，损失发生在核验的接收环节。

## How to Test

在已有实验环境和本地权重的机器上，从仓库根目录执行。复跑使用临时 SQLite 与 Chroma，并写入单独的结果文件。

```powershell
& 'experiments/dsh-local/.state/em014-b/venv/Scripts/python.exe' evals/evaluate_instruction_evidence.py 'experiments/dsh-local/.state/em014-b/model-cache/models--Qdrant--bge-small-zh-v1.5/snapshots/46fbe35fd4374a00fee7de77dfddaeb6dd6a2c59' 'experiments/dsh-local/.state/em014-b/reranker-cache/models--BAAI--bge-reranker-base/snapshots/2cfc18c9415c912f9d8155881c133215df768a70' 'experiments/dsh-local/.state/em014-b/llama-b6800/llama-server.exe' 'experiments/dsh-local/.state/em014-b/instruction-cache/models--Qwen--Qwen2.5-3B-Instruct-GGUF/snapshots/7dabda4d13d513e3e842b20f0d435c732f172cbe/qwen2.5-3b-instruct-q4_k_m.gguf' --output evals/results/vector-instruction-evidence-zh-rerun.json
```

完整离线跑通 16 条留出查询和 3 条诊断回放。复核了固定样例哈希、逐条候选范围、原始输出和证据编号。脚本会在候选越界时中止，拒绝无效 JSON 或未经展示的事实编号。

## Known Limitations

本次只测一款量化模型、一套提示词和小型合成库。8 条正例的目标事件均排第一，正确事实也都在各自候选的第一条，结果无法衡量次位候选或事实顺序的影响。核验输入来自摘要，未测试跨事实推理或原文回查。延迟取本机 16 条串行查询，检索使用 1 个 CPU 线程，指令模型使用 4 个 CPU 线程，计入各查询的检索与核验阶段，排除模型加载和预热。

## Architecture Impact

None。实验只使用合成项目及临时数据库，结论用于离线验收。

## Suggested Next Smallest Step

用一组新问题验收用户主动搜索的候选预览，测量用户能否从前几条候选和原文证据中确认正确事件。
