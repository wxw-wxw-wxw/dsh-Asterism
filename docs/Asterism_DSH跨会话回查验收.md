# Asterism · DSH 跨会话回查验收

2026-11-13 使用同一 DeepSeek Flash 模型对照两条回查路径。两组从空白会话开始，拿到同一份合成缓存排查任务。历史包括目标记录、同一工作区另一个记忆库的相似记录，以及另一工作区的相似记录。DSH 组启用本地版本随附的会话全文搜索工具。Asterism 组使用绑定库的 `memory_search` 和 `memory_read`。每组最多四次模型请求，正式会话和数据库未参与。

| 观察项 | DSH 原生历史 | Asterism |
| --- | --- | --- |
| 找到正确历史原文 | 找到 | 找到 |
| 最终答复 | 六个事实和原始会话、日志位置正确。JSON 前后带有额外说明 | 在四次请求后仍发起工具调用，未提交最终答复 |
| 同工作区其他库的记录进入模型可见结果 | 是。最终答复识别出它属于另一个项目 | 否 |
| 不同工作区的记录进入工具结果 | 否 | 否 |
| 工具调用数 | 8，含两次读取不存在的日志位置 | 7，其中四次调用发生在已取得证据之后 |
| 模型请求数、总 Token | 4 次，12,122 Token | 4 次，12,240 Token |
| 发出任务到结束 | 12.05 秒，交出答复 | 9.20 秒，触及请求上限 |

Asterism 组第二次模型请求调用了原文读取，已取得全部必要证据。随后模型尝试翻到同一轮的结束位置、从起点回读，并改用已取得的文件名和错误码再次搜索。原生组也做了额外回查，但在同样的请求上限内交出了答案。按固定预期保留这次未完成的结果。现有样例显示按记忆库过滤有效，尚未证明减少模型调用、节省 Token 或提高接手任务的完成率。

首次评分器只解析纯 JSON 或包裹整个答案的代码块，因此原始记录把 DSH 原生组的正确字段和引文记为失败。人工从答复的唯一 JSON 块核对了全部字段和引文。复验脚本已把内容正确性和是否只有 JSON 分开计分。 原始观测（本地 `evals/results/asterism-cross-session-recall-zh-v1.json`） · [固定任务](../experiments/dsh-local/evals/cross-session-recall.json)

最终离线复验中，两组均按预设工具顺序回查，各调用模型替身三次、工具两次。两组的六个字段、引文和隔离检查均符合预设。这个复验检查工具接线和评分，真实模型的额外查询保留在首次观测中。

从仓库根目录运行离线对照。追加 `--live` 和一个新 `--run-id` 会调用已配置的 DSH 模型，两组共最多八次请求。

```powershell
node .\experiments\dsh-local\scripts\eval-memory-recall.mjs --cross-session --run-id offline-handoff
```

| 变更 | 文件 |
| --- | --- |
| 新增验收脚本、固定任务及观测 | `experiments/dsh-local/evals/cross-session-recall.ts`、`experiments/dsh-local/evals/cross-session-recall.json`、`evals/results/asterism-cross-session-recall-zh-v1.json` |
| 接入已有验收入口 | `experiments/dsh-local/scripts/eval-memory-recall.mjs` |
| 对外更名 | `README.md`、`backend/README.md`、`backend/app/config.py`、`experiments/dsh-local/README.md`、`experiments/dsh-local/plugins/service-bridge/src/client.ts`、`experiments/dsh-local/plugins/service-bridge/src/event-detail-client.ts` |
| 文档 | 本页及个人记忆库开发路线 |

现有目录、配置键和 API 标识继续提供兼容。无架构变更。

## 原文分页修正后的定向复验

首次 Asterism 读取已返回整条证据，却还给出了一个指向步骤结束和轮次结束记录的游标。模型随后翻到空页、从轮次开头再读，并用已取得的文件名和错误码重新搜索。修正后，`memory_read` 在选定轮次内最多额外检查四条记录。若后面只有不可见的控制记录且已经到达轮次末尾，就直接返回 `next: null`。若后面有可见原文，或尚未确认剩余范围，则返回可继续使用的游标。工具说明同时要求模型在已取得所需证据时给出带引文的回答，只为缺失或冲突的事实继续查询。

使用原任务、同一模型和同样的四次请求上限，只复验修改过的 Asterism 组。原生组沿用前面的实测记录。复验仍在临时库中运行。

| 指标 | 原 Asterism | 修正后 |
| --- | ---: | ---: |
| 完成答复 | 否 | 是，六个字段和原文位置正确 |
| 模型请求 | 4 | 3 |
| 工具调用 | 7 | 3 |
| 取得完整证据后的工具调用 | 4 | 0 |
| 总 Token | 12,240 | 6,953 |
| 单次耗时 | 9.20 秒，触及上限 | 9.03 秒，完成 |

复验仍有一次备用搜索，最终回复在 JSON 块前后也带了说明。两个组外标记均未进入 Asterism 的结果。Token 为提供方报告的总用量，包含缓存读取。本次只有一个合成任务和一次真实复验，不能把 Token 差值外推到常规会话。 逐条观测（本地 `evals/results/asterism-cross-session-recall-read-stop-zh-v1.json`）

工具回归 31 项通过，覆盖已知轮次的隐藏尾部、仍有可见原文时继续分页，以及向后检查期间事件退出使用时丢弃结果。变更集中在 `experiments/dsh-local/plugins/memory-tools/src/{client,index}.ts`、`test/tools.test.mjs` 和跨会话验收入口。后端、数据表和 Agent 权限沿用现有实现。
