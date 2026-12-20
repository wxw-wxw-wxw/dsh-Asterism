# Knowledge 与 DSH 原生原文回查

2026-12-11。在冻结的公开文档和虚构手写资料上，对照 11 道题。题组包括上轮 6 道漏证据题、2 道上一轮整体评测之外的技术题、1 道手写正例和 2 道无答案题。每题每组用全新的 DSH 会话和同一个 DeepSeek Flash。

- A 用 DSH 原生 `glob`、`grep`、`read` 查冻结语料目录。
- B 用当前 Knowledge 默认检索。
- C 在 B 的基础上开放一次定向原文核对。模型读过首查结果后，可以把第二次搜索指向一个允许的文件和字面词。工具内部调用原生 `grep`、`read`，将最多三段短原文连同行号返回给模型。字面词按字面匹配，文件名必须属于已冻结清单，显式版本范围沿用原有校验。`glob` 在 A 组使用，C 组本次只试原文定位与回读。

B 和 C 均沿用两次搜索和每次最多三条结果。C 在原接口上消耗一次搜索机会，原生子操作不会增加一次模型请求。没有给模型提供标准答案、预设原文位置或必须走原文核对的指令。C 的工具说明里提供可选查找的文件名。

真实测试前，以离线模型替身跑通 DSH Agent 轮次，验证 PostgreSQL 16 的普通检索与 PostgreSQL 17 的原文定位都发生在规定预算内。17 版的原生窗口是第 21–45 行，包含所需的 `WHEN NOT MATCHED BY SOURCE` 语法。探针使用同一份冻结资料和真实的 DSH 文件工具，模型请求为 0。

评分沿用整体评测。关键事实、全部证据确实送到模型、最终完整可回查答案和无答案说明分别记录。读取窗按文档行号和实际进入模型的工具结果核对。

第一批运行后发现实验工具说明包装丢失了 DSH 请求身份。已保留 A、B 的有效记录，只补跑标记修正后的 C。首批 C 仅作为诊断留档。正式比较中三组的执行时间与缓存状态可能不同，Token 和延迟应按本轮观测值解读。

## 结果

| 指标 | 原生 DSH | 当前 Knowledge | 有原文核对入口的 Knowledge |
|---|---:|---:|---:|
| 整体通过 | 10/11 | 4/11 | 6/11 |
| 有答案题的关键事实正确 | 8/9 | 8/9 | 8/9 |
| 有答案题正确且出处齐全 | 8/9 | 2/9 | 4/9 |
| 有答案题全部核心证据送达模型 | 9/9 | 2/9 | 4/9 |
| 无答案题说明证据不足 | 2/2 | 2/2 | 2/2 |
| 未缓存输入加输出 Token | 235,651 | 60,664 | 73,652 |
| 单题耗时中位数 | 27.06 秒 | 11.84 秒 | 11.64 秒 |

最终纳入 33 个回合。另有 11 个首批 C 回合作为诊断，表中的 Token 和耗时按最终纳入的回合计算。原生 DSH 的 `Conn.Close` 加 PostgreSQL 行锁题在 75 秒等待上限结束，模型已经收到两份证据，但没有生成最终回答。

C 的 11 道题中，模型发起定向原文核对的次数为 0。C 新通过的序列回滚和 `NOWAIT` / `SKIP LOCKED` 两题来自常规关键词检索。两组在同一道题上生成的关键词可以不同，因此这两题只代表本次观测的分数变化。用量方面，C 的未缓存输入加输出比 B 多 21.4%，总 Token 多 2.1%。C 没有执行原生原文核对，这组数据只衡量提供可选入口时的整轮开销。

离线探针证明已知文件名和定位词时，原生 `grep` 和 `read` 可以在一次工具结果里送回此前缺失的语法证据。这轮没有看到模型自发使用该能力。下一个最小实验是在文件与版本已明确且首查只返回间接描述时，自动用一次定向回读替代第二次搜索，先在固定语法题上验证触发，再用留出的新题测收益。

## 证据与验证

- 技术题逐项评分（本地 `evals/results/asterism-knowledge-native-source-tech-2026-12-11.json`）和手写题逐项评分（本地 `evals/results/asterism-knowledge-native-source-synthetic-2026-12-11.json`）含原始记录路径及 SHA-256。
- 新增 [原生回读实验](../experiments/dsh-local/evals/knowledge-native-source-check.mjs)，修改 [评测运行器](../experiments/dsh-local/evals/knowledge-plugin-ab.mjs) 与 [评分器](../evals/score_asterism_rag.py)，以及各自的 [Node 测试](../experiments/dsh-local/evals/knowledge-plugin-ab.test.mjs) 和 [Python 测试](../evals/test_score_asterism_rag.py)。生产插件与数据库架构不受此评测改动影响。
- `node --test experiments/dsh-local/evals/knowledge-plugin-ab.test.mjs` 与 `python -m unittest discover -s evals -p test_score_asterism_rag.py` 共 27 项通过。离线 DSH 探针记录位于 `experiments/dsh-local/.state/knowledge-plugin-ab-native-source-probe-r2-dec11/report.json`。
