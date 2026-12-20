# EM-014-Z DSH 事件内线索回读

## What Changed

`memory_read` 接受 `event_id` 和短线索 `query`，在本地按该事件的逐轮关键词、别名和可见文本匹配。唯一匹配时，同一次工具调用返回该轮首段可见原文。`data.next` 携带已定位的轮次引用和分页位置，可直接续读。多轮匹配返回 `ambiguous`、命中轮次总数和最多三个可直接使用的 `matches[].request`。无匹配返回 `empty` 与 `no_matching_turn`。

搜索与读取继续核对项目范围、事件生命周期和具体来源位置。查询不可与显式轮次引用或分页参数一起提交。现有摘要、直接按轮次读取和整事件分页入口保持兼容。

用 EM-014-Y 的同一个合成冲突任务、相同模型和 `0.581` 门槛复验。Agent 自己选择 `memory_read` 的 `query=asset-policy`，一次调用定位日志位置 `6–8` 的轮次并取得编号 `ASSET_CACHE_RULE_8D3`，用时 132 毫秒。原文使它正确拒绝把「彻底禁止缓存」当作历史依据。 逐步证据（本地 `evals/results/dashscope-reranked-clue-read-zh-v1.json`）

| 同一合成任务 | 首次原文到达时的模型请求数 | 总模型请求 | 工具调用 | 模型报告 Token |
| --- | ---: | ---: | ---: | ---: |
| EM-014-Y 工具说明 | 3 | 6 | 9 | 23,407 |
| 线索回读 | 2 | 4 | 4 | 10,194 |

机械回查通过。最终答复的核心拒绝有原文支撑，结尾把「本次没有找到」扩大成了「历史里没有讨论过」，超出已查范围。两次对照都只有一次真实运行，Token 包含缓存读取。

## Files Changed

| 文件 | 变更 |
| --- | --- |
| `experiments/dsh-local/plugins/memory-tools/src/client.ts` | 复用事件内搜索与原文读取，增加唯一匹配、歧义及无命中的返回。 |
| `experiments/dsh-local/plugins/memory-tools/src/index.ts` | 注册线索参数和模型可见说明。 |
| `experiments/dsh-local/plugins/memory-tools/test/tools.test.mjs` | 覆盖原生调用、续读、歧义、无匹配、参数冲突、跨项目和退出竞争。 |
| `experiments/dsh-local/plugins/memory-tools/README.md` | 增加调用示例。 |
| `experiments/dsh-local/evals/live-reranked-recall.ts` | 检查实际交付的轮次并记录证据抵达时的模型请求数。 |
| `evals/results/dashscope-reranked-clue-read-zh-v1.json`、本文、分阶段方案 | 保存合成对照和实施记录。 |

## Why

把定位与首次回读放进同一个工具调用，可以让 Agent 更早看到证据，减少一次请求模型来传递轮次引用。多个匹配时将选择依据交给 Agent，避免随意读取其中一轮。

## How to Test

在 `experiments/dsh-local` 运行下列本机回归。36 项通过，覆盖真实临时 FastAPI 和 DSH 工具注册表。

```powershell
node --experimental-strip-types --test plugins/memory-tools/test/tools.test.mjs plugins/memory-tools/test/usage.test.mjs plugins/memory-tools/test/host-load.test.mjs evals/memory-recall.test.mjs
```

已有证据可复核真实 DSH 流程。复跑同一合成任务时需要新的 `--run-id`，使用既有启动器的 `--reranked --reject-conflict --live` 选项。

## Known Limitations

线索定位单位是轮次。正文很长或线索出现在后续记录时，仍需按页读取。实测只覆盖了一个带明确线索的合成任务。真实工程任务的总调用数、Token 和判断质量仍需测量。

## Architecture Impact

None。复用已有本地 API、词表、范围检查及原文分页。

## Suggested Next Smallest Step

用一个线索落在长轮次后段的独立样例，检查首次返回的位置及额外分页成本。
