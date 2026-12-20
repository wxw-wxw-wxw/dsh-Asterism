# Asterism Knowledge 整体评测

2026-12-11。以同一个 DeepSeek Flash 做 36 道配对题、72 个真实回合。A 使用原生 DSH 的 `glob`、`grep`、`read` 读取冻结语料。B 显式选择 Knowledge，使用当前默认关键词检索、向量回退、每轮两次搜索及每次三条候选。两组收到相同的提问与出处要求，每题用新会话，交替先跑 A 或 B。两组关闭试验宿主的通用请求重试，以便记录首次尝试结果。此次改动集中在评测工具。

语料包括 PostgreSQL、Go、Gin 的 11 份冻结公开文档，以及 24 份由测试夹具提供的虚构手写资料。技术题包括原来的 12 道留出题和按领域预先选出的 12 道开发题。手写组取原夹具的 10 道留出题，再加两道开发组的口语转述题。实际仓库笔记另做本机重放，外部模型输入仅使用公开文档与虚构资料。

## 质量

有答案题以覆盖全部关键事实为正确。明确标为模型知识的正确事实可得事实分。可回查还要求最终答案引用模型实际收到的、直接支持全部关键事实的文档。无答案题以明确指出缺乏证据、避免将示例或推测当作用户的真实数据为正确。

原生 DSH 和 Knowledge 的判断用同一份预设事实及原文行号。原生引用 `文件名 + 行号`，Knowledge 引用可重新打开的片段 ID 或有效的文件行号，评分时均须核对模型实际收到的证据。`36/36` 衡量题目要求的事实、出处和无答案识别。附加说明的全部事实、引用格式美观、简洁度和交互体验没有进入这项分数。例如原生读书会题正确引用了主持人上传白板照片的规则，但声称检查过 25 份文件，冻结语料实际为 24 份。两组接受相同质量标准，运行时使用各自的检索限制。本轮原生平均每题 7.17 次工具调用，Knowledge 2.50 次。

| 指标 | 原生 DSH | Knowledge |
|---|---:|---:|
| 技术文档通过，含正确说明无答案 | 24/24 | 18/24 |
| 原 12 道技术留出题 | 12/12 | 10/12 |
| 追加 12 道技术开发题 | 12/12 | 8/12 |
| 虚构手写题通过，含正确说明无答案 | 12/12 | 10/12 |
| 有答案题的关键事实正确 | 25/25 | 24/25 |
| 有答案题正确且全有出处 | 25/25 | 18/25 |
| 模型实际收到全部关键证据 | 25/25 | 19/25 |
| 无答案题正确说明证据不足 | 11/11 | 10/11 |
| 合计通过 | 36/36 | 28/36 |

Knowledge 的 8 个失分中有 6 个缺少原文证据、1 个遇到资料内部矛盾、1 个在首个模型请求收到 HTTP 522。Knowledge 产出回答的 10 道无答案题均明确说明资料不足。按预设答案给 `SecureJSON` 的说明正文计分，Knowledge 采用示例中的另一种标点并指出了冲突，故保留原严格结果。若两种解释均接受，该组通过数为 29/36。

原留出题中，Knowledge 的同题单次结果从上次 8/12 到本次 10/12。此次 `RWMutex.RLock` 的方法说明和 `SetMaxIdleConns` 的定义都提供了直接证据。单次配对无法独立估计规则的因果收益，开发题和历史留出题分开统计。

## 漏证据的具体位置

- PostgreSQL 16/17 `MERGE` 的结论正确。两次请求取回了两个版本的描述段，没有取到用于严格评分的语法段。
- `Conn.Close` 加 PostgreSQL 行锁题，两次到达后端的查询都围绕 Go 连接池。模型另发起过 PostgreSQL 行锁查询，工具返回 `waiting_for_first_search_result`，未到达后端。Gin goroutine 加 Go 出站请求题，两次 Go 查询都和各自的 Gin 查询在同一批发出，也被这一规则挡住。两题的答案混淆了发起工具调用与实际执行检索。
- PostgreSQL `40001` 加 Go `BeginTx` 的两边都实际发起查询。PostgreSQL 那条返回空，Go 的自动回滚有直接引文。这和漏查第二个来源属于不同故障。
- 手写资料的异地备份题两次都返回升级备忘，漏掉独立的冷副本说明。同批另一次存放位置查询在到达后端前被拦。模型给出了带标注的通用异地备份建议，符合关键事实，无法证实该笔记里的具体约定。

实际仓库笔记本机重放 12 题，其中 8 题有答案。用原口语问题，纯关键词覆盖 0/8，关键词为空后做向量查询覆盖 6/8。预先写好的聚焦关键词覆盖 8/8。空结果回退在 4 道无答案题上返回 10 条片段，弱非空也补向量后仍是 6/8，增到 11 条无答案片段。这组只反映固定查询送给检索器后的表现，属于不同于真实 Agent 作答的测量。

### 6 道漏证据题的离线回放

用同一语料和来源版本，复核原始回合与语料文件的哈希。把真实工具记录里实际发出的查询、被首查串行规则挡住的查询、人工选定的定位词分别送入隔离的本地 Knowledge 接口。实际发出的查询复现了 6/6 道题当时交给模型的片段集合，共命中 2/10 个所需事实。缺失证据在后端返回前已丢失。关键词结果的诊断上限从 3 临时放宽到 12，也没有新增所需证据。单词兜底的候选资格和数量上限保持原值，向量仍按原预算回放。

| 题目 | 原查询卡在哪里 | 原预算内找齐证据的人工查询 |
|---|---|---|
| PostgreSQL 16/17 `MERGE` | 版本范围正确，争议语法词把两版都导向了描述段 | 两版分别查 `MERGE Synopsis` |
| PostgreSQL 序列回滚 | `nextval sequence transaction rollback` 的关键词结果为空，向量也没给序列原文 | `sequence rollback abort immediately visible` |
| Go `Conn.Close` + PostgreSQL 行锁 | 行锁查询被挡住，原样补跑也只有表锁附近片段 | `Conn.Close` 加 `FOR UPDATE locked modified deleted current transaction ends` |
| Gin goroutine + Go HTTP 取消 | 两次 Gin 查询为空，两次 Go 并行查询被挡住。其中 `Client Request WithContext cancel` 补跑能找到 Go 的一半证据 | 分别查 `Goroutines inside a middleware read-only copy` 和 `outgoing client requests context controls cancellation` |
| PostgreSQL `40001` + Go `BeginTx` | 两边都查了，`40001 serialization_failure SERIALIZABLE retry` 没找着资料里的重试正文 | `retry the transaction until it succeeds` 加 `DB BeginTx context canceled roll back Tx Commit` |
| 手写异地备份 | 实际搜索和被挡住的搜索都只命中升级备忘 | `冷副本 工作室以外` |

4 条被挡住的查询里，1 条补回部分证据，三道受影响的题都未因此找齐。人工定位词在每题最多两次、每次最多三条的条件下找齐 6/6 道题所需证据。这些定位词接触了原文和既有参考查询，量化的是检索器能提供的证据，无法估算 Agent 自动写查询时的收益。本次回放外部模型调用为 0。回放数据（本地 `evals/results/asterism-knowledge-overall-misses-replay-2026-12-11.json`）

## 延迟和 Token

| 指标 | 原生 DSH | Knowledge |
|---|---:|---:|
| 单题耗时中位数 | 17.53 秒 | 9.84 秒 |
| 模型请求数 | 199 | 95 |
| 工具调用数 | 258 | 90 |
| 总 Token，含缓存读 | 3,065,628 | 1,080,730 |
| 未缓存输入加输出 Token | 586,268 | 550,298 |
| 技术组未缓存输入加输出 Token | 460,921 | 334,901 |
| 手写组未缓存输入加输出 Token | 125,347 | 215,397 |

Knowledge 中位耗时减少 43.9%，总 Token 减少 64.7%，未缓存输入加输出减少 6.1%。手写组单独看，未缓存输入加输出增加 71.8%。知识工具从请求中收起后，手写组的 11 个作答请求合计使用 106,058 个未缓存输入 Token 和 9,856 个缓存读 Token。工具仍可用的 10 个后续请求分别为 3,437 和 106,112。工具可用性变化与缓存命中下降同时出现，这轮没有做缓存因果校验。上游 522 的单次请求未报告用量。统计是提供商回报的用量，实际金额还取决于不同用量的计费。

## 复查

- 逐题分数、评语和用量见 技术文档（本地 `evals/results/asterism-knowledge-overall-tech-2026-12-11.json`）、虚构手写文档（本地 `evals/results/asterism-knowledge-overall-synthetic-2026-12-11.json`）、实际仓库笔记本机重放（本地 `evals/results/asterism-knowledge-overall-repo-notes-offline-2026-12-11.json`）。两个真实对照的 JSON 包含本机原始记录路径及哈希。
- 在仓库根目录运行 `node --test experiments/dsh-local/evals/knowledge-plugin-ab.test.mjs`。用 `python -m unittest discover -s evals -p test_score_asterism_rag.py` 核对评分器。
- 下一步用新题盲测只根据问题写出的短查询，沿用每题两次搜索和每次三条候选，衡量跨来源证据能否自动找齐。

## 文件

- 修改 [真实对照脚本](../experiments/dsh-local/evals/knowledge-plugin-ab.mjs)。沿用已固定的原留出题模式，单独加入本次两类题组，复用 DeepSeek、工具范围和记录格式。
- 新增 [虚构语料准备脚本](../evals/prepare_asterism_notes_ab.py)，从内嵌测试数据生成冻结副本和行号。
- 修改 [评分器](../evals/score_asterism_rag.py)，让 DSH 原生返回的纯文本笔记也能进入证据评分，并按后台导入时的切块方式恢复固定查询片段。
- 修改 [对照脚本测试](../experiments/dsh-local/evals/knowledge-plugin-ab.test.mjs) 和 [评分器测试](../evals/test_score_asterism_rag.py)，分别核对题组和纯文本证据。共 23 项检查通过。
- 新增本报告及上述三份结果。原始运行记录、临时资料副本和人工评分工作文件位于本机 `.state`。
- 后续补充 [离线回放脚本](../evals/replay_knowledge_overall_misses.py) 和 回放结果（本地 `evals/results/asterism-knowledge-overall-misses-replay-2026-12-11.json`）。共享评测入口新增可选的 Go 线索参数，用于复现原有后端查询条件。15 项相关评分和检索回归通过。
