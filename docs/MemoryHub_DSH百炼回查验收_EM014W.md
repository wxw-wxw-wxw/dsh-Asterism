# EM-014-W DSH 百炼回查验收

## What Changed

在新的桌面发布合成项目里，用真实临时 FastAPI、SQLite、Chroma、缓存的 512 维 BGE 快照、百炼 `qwen3-rerank` 与 DSH `deepseek-flash` 验收 EM-014-V。固定试用门槛 `0.581`，先跑四条查询，再让 Agent 找到桌面更新故障并读取指定轮次。错误码和缓存响应头只出现在第二轮原文。跨项目和已退出事件已生成向量，用于检查实际查询范围。 [样例](../experiments/dsh-local/evals/reranked-recall.json) · 逐条证据（本地 `evals/results/dashscope-reranked-recall-zh-v1.json`）

| 查询 | 重排工具结果 | 首位分数 | 完整工具耗时 |
| --- | --- | ---: | ---: |
| P1 发布新版后仍拿到旧安装包 | 找到更新清单缓存事件 | 0.9267 | 3.530 秒 |
| P2 离线安装文件验签缺可信链 | 找到签名证书链事件 | 0.9132 | 3.202 秒 |
| N1 带哈希的安装包彻底禁止缓存 | 误返回更新清单事件，其摘要明确记录安装包继续长期缓存 | 0.7669 | 3.303 秒 |
| N2 离线安装包通过短信码核验身份 | `unavailable`，无法判定是否应返回空 | 未返回 | 5.017 秒 |

两条有答案查询都被正确召回，原字面查询均为空。四条结果未出现跨项目或已退出事件。N1 表明试用门槛会放过触发或操作方向不同的近似历史。N2 在 DSH 约五秒的工具时限内未返回，单次记录无法定位耗时阶段。

首次 Agent 运行前三次模型流返回错误，后三次完成工具选择并取得精确原文。六次请求上限用尽，未生成最终答复。保留该次结果。随后仅复验 Agent 路径，沿用相同样例、门槛和六次上限。第二次在五次模型请求内完成，Agent 自己选择了百炼重排，然后用 `manifest.json` 定位 `session_id=release-fixture-manifest`、日志位置 `3–5` 的第二轮，读出 `DIST_MANIFEST_STALE_62A` 和 `Cache-Control: max-age=60`，最终答复明确限定为历史。重排工具耗时 3.727 秒，事件内定位 122 毫秒，首次原文回读 192 毫秒。模型返回的用量合计 14,748 Token，含缓存读取。两次运行前后，已封存事件和原文快照一致。

整体为 PARTIAL。正向 Agent 回查复验通过。无答案拒收在一条查询上失败，另有一条查询不可用。

## Files Changed

| 文件 | 变更 |
| --- | --- |
| `experiments/dsh-local/evals/reranked-recall.json` | 新增独立合成项目、正负查询和原文证据标注。 |
| `experiments/dsh-local/evals/live-reranked-recall.ts` | 新增本地预检、真实查询记录、模型请求限制和原文核对。 |
| `experiments/dsh-local/scripts/eval-memory-recall.mjs` | 既有启动器增加该样例和仅复验 Agent 的选项，继续管理临时 Host 与后端。 |
| `evals/results/dashscope-reranked-recall-zh-v1.json` | 保存四条查询和两次 Agent 运行的可见证据。 |
| 分阶段方案、本文 | 记录结果和验证方法。 |

## Why

独立样例用于验证门槛能否复现。把答案放在事件摘要和搜索预览之外，可以观察 Agent 是否真的完成事件内定位与原文回读。

## How to Test

从 `experiments/dsh-local` 运行下列命令可复现本机预检。它使用缓存的 BGE 快照和临时库。

```powershell
node --experimental-strip-types scripts/eval-memory-recall.mjs --reranked
```

既有验收驱动 12 项离线检查通过。真实结果可直接查看逐条证据。若重新执行付费验收，使用新的 `--run-id`，以 `--reranked --live` 跑完整范围，或加 `--agent-only` 仅复验 Agent。两次真实运行和本机预检使用独立临时数据库。

## Known Limitations

样例只有两个正例、两个无目标查询和一个带原文线索的 Agent 任务。延迟取工具整体用时，单个超时缺少分段耗时。任务提示要求先找事件再回原文，并提供短词线索。真实项目中的触发比例、证据采用率和 Token 节省仍待衡量。

## Architecture Impact

None。实施范围为独立验收与证据记录。正式项目的启用和生产门槛仍由原配置控制。

## Suggested Next Smallest Step

用 DSH Agent 跑一条像 N1 的无答案任务，验证高分候选进入工具结果后，Agent 能否根据原文发现条件冲突并拒绝采用。
