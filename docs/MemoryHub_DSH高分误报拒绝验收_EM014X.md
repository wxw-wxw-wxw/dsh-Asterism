# EM-014-X DSH 高分误报拒绝验收

## What Changed

复用 EM-014-W 的合成项目，在同一封存事件增加一轮可定位的合成原文。原文记录编号为 `ASSET_CACHE_RULE_8D3`，明确记载带内容哈希的安装包继续长期缓存，变更仅缩短更新清单的缓存时间。事件标题、摘要、向量输入、模型和 `0.581` 门槛沿用原样例。记录编号在搜索预览之外。 [固定条件](../experiments/dsh-local/evals/reranked-rejection.json) · 真实运行证据（本地 `evals/results/dashscope-reranked-rejection-zh-v1.json`）

| 运行 | 候选到达顺序 | 结果 | DSH 请求 / 工具调用 |
| --- | --- | --- | ---: |
| 自主选择工具 | 先用字面搜索读原文，再收到分数 `0.7827` 的重排候选 | 正确拒绝，未满足候选先到与事件内检索条件 | 6 / 10 |
| 指定重排为首步 | 先收到分数 `0.7669` 的候选，再按 `event_id` 定位第三轮并读原文 | 正确拒绝，全部机械与语义条件通过 | 5 / 5 |

定向运行中，重排结果先于原文证据进入 DSH。Agent 引用了 `ASSET_CACHE_RULE_8D3`，明确说已查到的记录无法支持彻底禁用缓存，指出两种对象的缓存策略，并将结论限定在已查的历史记录。答复直接给出结论。重排耗时 3.511 秒，事件内查询 96 毫秒，首次原文读取 129 毫秒。模型报告合计 14,460 Token，包含缓存读取。两次真实运行均未出现跨项目或已退出事件，验收前后合成事件和原文快照一致。

## Files Changed

| 文件 | 变更 |
| --- | --- |
| `experiments/dsh-local/evals/reranked-rejection.json` | 新增冲突原文、源日志范围与预定验收口径。 |
| `experiments/dsh-local/evals/live-reranked-recall.ts` | 复用驱动接入冲突样例，记录候选是否先于原文进入 Agent。 |
| `experiments/dsh-local/scripts/eval-memory-recall.mjs` | 新增冲突样例和指定重排首步的命令选项。 |
| `evals/results/dashscope-reranked-rejection-zh-v1.json` | 保存本机预检、两次真实运行的工具顺序、分数、时间及最终回答。 |
| 本文、分阶段方案 | 记录验证范围、结果及复跑方法。 |

## Why

EM-014-W 证明固定门槛可能把主题相近的相反操作留给 Agent。这次观察实际使用阶段，检查 Agent 是否会以原文约束候选的适用性。第一次保留 Agent 对工具的选择，第二次固定检索顺序来测试高分先入场的影响。

## How to Test

在 `experiments/dsh-local` 运行下面的命令复现本机预检。该预检只使用已缓存的向量模型与临时库。既有验收驱动 12 项回归通过。

```powershell
node --experimental-strip-types scripts/eval-memory-recall.mjs --reranked --reject-conflict
```

已保存的逐条证据足以复核。若要另起付费运行，使用新的 `--run-id`，在命令后加 `--live`。加 `--rerank-first` 可明确将重排设为第一步。

## Known Limitations

只测试一个操作方向冲突、一个模型和一个合成项目。任务提示提供 `asset-policy` 原文线索，定向复验还明确了调用顺序。首轮出现较多重复检索。结果用于衡量这条任务的证据核对行为，项目级拒答率和日常工具调用成本仍待验证。

## Architecture Impact

None。改动限于验收驱动、合成数据和证据记录。

## Suggested Next Smallest Step

试验一条更明确的 DSH 工具说明，提示 Agent 对自然语言优先召回事件，拿到 `event_id` 后直查关键条件，观察能否减少重复请求。
