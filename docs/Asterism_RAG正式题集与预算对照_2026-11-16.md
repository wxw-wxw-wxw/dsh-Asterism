# Asterism RAG 正式题集与预算对照

## 冻结正式题集

正式题集含 48 道中文题。36 道开发题按 PostgreSQL、Go、Gin 各 10 道和跨领域 6 道组成。12 道留出题按四个领域各 3 道组成。题目覆盖精确查找、中文转述、版本对照、多段证据、跨文档与无答案。仍沿用原计划独立验收 PDF 导入。

正式库含 11 份官方资料，共 535 个实际入库片段。沿用校准语料的字节快照，补入 PostgreSQL SELECT、Go `sync` 和 `database/sql`。程序核对了文档 SHA-256、题目定义哈希、题号、题目分组与所有标准片段。开发题与留出题没有共用标准证据锚点。冻结时仅检查留出题的证据可达性。首次留出组检索和模型请求见 11 月 17 日的插件开关对照。 [正式题库](../evals/cases/asterism-rag-formal-v1.json) · 冻结指纹与证据位置（本地 `evals/results/asterism-rag-formal-fixed-baseline-2026-11-16.json`） · [留出组对照](Asterism_Knowledge推进日志_2026-11-17.md#66-冻结留出组插件开关对照)

## 四题真实模型预算对照

两组均用 Knowledge、原有 8 份校准文档与相同的四道题。每题新会话，交错执行两组，固定 DeepSeek Flash、最多 4 次模型请求与 6 次工具调用。A 使用普通搜索原配置。B 开启已实现的两次搜索额度，额度用完后隐藏搜索工具并提示模型根据已有证据作答。该开关同时影响工具说明和可用性。本轮比较的是整套现有预算策略。

| 指标 | A · 默认搜索 | B · 两次检索额度 |
| --- | ---: | ---: |
| 正常结束 | 1 / 4 | 4 / 4 |
| 有据通过 | 1 / 4 | 2 / 4 |
| 进入模型请求的标准或等价证据 | 5 / 5 | 3 / 5 |
| 取齐所有证据的可答题 | 3 / 3 | 1 / 3 |
| 取齐证据后继续发起的工具调用 | 5 | 0 |
| 实际到达 SQLite 的检索 | 22 | 8 |
| 模型请求记录 | 16 | 10 |
| 中位耗时 | 8.15 秒 | 10.85 秒 |
| 已报告总 Token | 145,777 | 107,678 |
| 其中缓存读取 Token | 131,712 | 28,928 |
| 用量记录完整度 | 13 / 16 | 10 / 10 |

- 两组都正确答了 Read Committed。B 引用同节另一段等价原文，同时保留严格锚点计数以便核对。B 还正确拒绝回答无法从资料确认的生产实例配置。
- 默认组找齐了 PostgreSQL 16/17 的 `MERGE` 及 Gin 与 Go 的跨文档证据，随后分别因尝试调用未发布的 `glob` 和达到工具预算而未交出最终答案。两次额度组在两题都交出了答案，但各自漏掉了 PostgreSQL 16 或 Gin 的证据，按题均未通过。
- “取齐后继续查”按模型请求所携带的工具结果正文判定。收到最后一项必要证据的那次请求起，继续发出的调用单独计数。两组的计数基于各自取齐证据的题，分母随证据覆盖变化。
- 两组缓存用量相差较大，默认组另有三次缺用量。表中保留模型报告的 Token 和测得的中位耗时，用于核对本次运行。 逐题、查询和用量记录（本地 `evals/results/asterism-rag-budget-pilot-2026-11-16.json`） · 人工判读（本地 `evals/results/asterism-rag-budget-pilot-adjudication-2026-11-16.json`）

## 36 道开发题的离线固定词基线

使用临时 SQLite 和生产搜索接口。42 条人工检索词在两组完全相同，评估前三个片段正文是否包含标准证据。每道题的多条固定检索按证据集合并。两组都复核返回片段的来源。这里测量给定查询计划时的检索覆盖，实际模型的选词及作答另行验收。

| 指标 | 默认关键词 | 合并关键词开关 |
| --- | ---: | ---: |
| 标准证据覆盖 | 40 / 43（93.0%） | 42 / 43（97.7%） |
| 可答题找齐证据 | 29 / 32（90.6%） | 31 / 32（96.9%） |
| 返回候选的无答案题 | 2 / 4 | 4 / 4 |

合并关键词补回了 Go `WithDeadline` 和 `context.Context` 并发调用的证据。两种模式都漏了 Go 服务处理 PostgreSQL 序列化失败那一题的 PostgreSQL 重试证据。这四条无答案查询只检查是否返回候选，实际作答是否有无依据的结论需要单独评分。 默认基线（本地 `evals/results/asterism-rag-formal-fixed-baseline-2026-11-16.json`） · 合并词检索结果（本地 `evals/results/asterism-rag-formal-fixed-combined-2026-11-16.json`）

## 四题的第三次定向检索回放

从原两次额度实验取出每题前两次命中的片段。重新导入相同语料后，按文档名、版本和片段编号回开获证顺序，并比较片段范围和内容哈希。试验首轮重新查词时，随机文档 ID 改变了同分排序，导致第一对完成后中止。修正后复用该对的已完成记录，其余题使用核对过的原顺序。

真实 DeepSeek Flash 在两组看到相同问题和相同初始片段。A 直接作答。B 可声明一个证据缺口，提交一条新关键词查询，再作答。回放调用 DSH 的模型流接口和生产授权检索接口，未运行完整 Agent 循环。程序限制一次补查并拦截重复词组，是否存在语义缺口由模型自行判断。

| 指标 | 两次之后作答 | 可定向补查一次 |
| --- | ---: | ---: |
| 正常结束 | 3 / 4 | 4 / 4 |
| 有据通过 | 2 / 4 | 3 / 4 |
| 标准或等价证据 | 3 / 5 | 4 / 5 |
| 追加关键词查询 | 0 | 3 |
| 模型请求 | 4 | 7 |
| 模型报告总 Token | 6,516 | 13,012 |

PostgreSQL 16 `MERGE` 补齐缺失证据。Read Committed 补回标准锚点，已有片段足以回答。Gin 补查无结果，A 达到输出上限，B 正常结束并表明 Gin 证据不足。生产实例配置题两组都正确拒答，B 未补查。当前四题规模只能说明该策略在这些具体查询上的收益和开销，补查规则仍在评测脚本。 逐题评分与用量（本地 `evals/results/asterism-rag-gap-replay-2026-11-16.json`） · 人工判读（本地 `evals/results/asterism-rag-gap-replay-adjudication-2026-11-16.json`）

## 正式 Knowledge 向量接口对照

本节为迁移前的 SQLite 向量基线。11 份文档的 535 个当前片段进入临时 SQLite。使用已有本地 512 维 BGE 小模型和新增的生产查询接口，逐个核对返回的出处。每次通过单次选库授权检索，最多取前三个候选。保留原来的标准证据锚点和 12 道留出题，本轮没有运行回答模型。

| 同一组查询输入 | 方式 | 标准证据 | 找齐证据的可答题 | 有候选的无答案题 |
| --- | --- | ---: | ---: | ---: |
| 42 条人工查询词 | 默认关键词 | 40 / 43 | 29 / 32 | 2 / 4 |
| 42 条人工查询词 | 合并关键词 | 42 / 43 | 31 / 32 | 4 / 4 |
| 42 条人工查询词 | 本地向量 | 15 / 43 | 11 / 32 | 4 / 4 |
| 36 条中文原问句 | 默认关键词 | 2 / 43 | 2 / 32 | 1 / 4 |
| 36 条中文原问句 | 本地向量 | 2 / 43 | 1 / 32 | 4 / 4 |

人工查询词下，向量新增两项默认关键词漏掉的证据，也漏掉关键词找到的 27 项。使用中文原问句时，两路各命中两项不同证据。四道无答案题均出现向量候选，和当前精确取 Top-3 的行为相符。这个指标衡量候选噪声，实际有无误答需要另做 Agent 评测。 固定词向量结果（本地 `evals/results/asterism-rag-formal-fixed-vector-2026-11-16.json`） · 原问句关键词结果（本地 `evals/results/asterism-rag-formal-natural-keyword-2026-11-16.json`） · 原问句向量结果（本地 `evals/results/asterism-rag-formal-natural-vector-2026-11-16.json`）

## Chroma 迁移复测

保留相同的 535 个片段、36 道开发题、固定查询、模型权重与 Top-3 评分口径。改用实际 Chroma 路径和独立临时库。固定词回放运行两次，每次从原文重建索引。原问句回放独立运行一次。产物逐条保留返回片段及标准证据排名。

| 输入 | SQLite 向量基线 | Chroma 向量 | 评价 |
| --- | ---: | ---: | --- |
| 42 条固定词 | 15 / 43 | 14 / 43、15 / 43 | 两次重建相差一项证据。复测达到基线。 |
| 36 条中文原问句 | 2 / 43 | 2 / 43 | 召回依然很弱。四道无答案题都产生了候选。 |

首轮固定词缺失的证据是 Gin `AsciiJSON`。针对这条查询用同一份 Chroma 向量做精确对照，默认搜索深度 100 找到的前三项与余弦精排一致，256 与 512 的前三项也相同。全量复测在默认配置下找回该证据。本轮保留默认参数。 固定词首测（本地 `evals/results/asterism-rag-formal-fixed-chroma-2026-11-16.json`） · 固定词复测（本地 `evals/results/asterism-rag-formal-fixed-chroma-recheck-2026-11-16.json`） · 原问句（本地 `evals/results/asterism-rag-formal-natural-chroma-2026-11-16.json`） · 搜索深度专项（本地 `evals/results/asterism-knowledge-chroma-asciijson-2026-11-16.json`）

## 复现

从仓库根目录生成新的正式快照。`--reuse` 可复用经过字节核验的已有快照。对照时核对归档指纹。

```powershell
backend/.venv/Scripts/python.exe evals/prepare_rag_calibration.py experiments/dsh-local/.state/rag-formal-copy --cases evals/cases/asterism-rag-formal-v1.json
```

固定词回放只查询开发题。追加 `--combined` 可复现实验组，使用另一个结果文件名。

```powershell
backend/.venv/Scripts/python.exe evals/eval_asterism_rag_fixed.py experiments/dsh-local/.state/rag-formal-copy --cases evals/cases/asterism-rag-formal-v1.json --output evals/results/new-formal-baseline.json
```

启用已安装的 `requirements-embedding.txt` 后，可追加 `--vector-model 本地模型快照目录` 改用向量接口。追加 `--question-text` 改用中文原问句。每组使用不同的结果文件名。

在 `experiments/dsh-local` 可复现真实预算对照。此命令会使用已配置的 DeepSeek Flash。使用新的运行标识和原校准语料快照。

```powershell
node evals/knowledge-plugin-ab.mjs new-budget-pilot .state/rag-calibration-frozen 4 --live --compare-budget
```

两项评分回归和一项原生路径回归通过。正式 36 道开发题的端到端插件开关 A/B 待运行。本轮开关只在隔离评测进程生效。

## 资料语言与准确术语 A/B

本轮先做八题方向验证。提前从冻结开发集每个领域选两题，包括 PostgreSQL `MERGE` 和实际锁配置、Go 截止时间和 `WaitGroup.Go`、Gin 日志配置和 ASCII 响应、跨文档 HTTP 上下文和线上 P99。六题可答，两题无答案。每题新会话，按题交错 A/B。12 道留出题保留到后续验证。

两组使用同一语料、DeepSeek Flash、每题两次关键词检索、每次最多三个片段、最多四次模型请求。A 使用当前工具说明。B 仅替换工具说明里关于选词的一句，使用英文资料的词汇，保留准确标识符，在查询词中添加明确的产品和版本线索。版本归属以引用文档为准。两组都使用相同的关键词检索和回答要求。

主指标为全题有据通过及多证据题找齐率，另记标准证据进入模型的比例、错版本、无答案误答和模型报告 Token。证据变多而有据通过持平时，记为召回收益。有据通过提高且错版本和无答案误答计数未增加时，记为本批有作答收益。样本为方向验证。

### 结果与评价

| 指标 | A · 现有选词提示 | B · 资料语言、术语和版本提示 |
| --- | ---: | ---: |
| 有据通过，含正确说明无答案 | 5 / 8 | 4 / 8 |
| 进入模型的标准证据 | 8 / 9 | 5 / 9 |
| 找齐标准证据的可答题 | 5 / 6 | 3 / 6 |
| 多证据题找齐 | 2 / 3 | 2 / 3 |
| 英文首条查询 | 4 / 8 | 4 / 8 |
| 对无答案题明确说明资料不足 | 1 / 2 | 1 / 2 |
| 猜测无答案题的实际数值 | 0 / 2 | 0 / 2 |
| 错引版本 | 0 | 0 |
| 最终文本只有工具调用标记 | 2 / 8 | 2 / 8 |
| 实际送到 SQLite 的检索 | 16 | 16 |
| 模型请求且均记录用量 | 20 | 19 |
| 模型报告总 Token | 216,441 | 201,137 |
| 每道有据通过题的报告 Token | 43,288 | 50,284 |

现有提示独有三道通过，B 独有两道，两组均通过两道。B 在 Gin 日志配置题补交了有据回答，A 已经取齐原文但只输出工具标记。B 在 `WithDeadline` 题两次查空，给出的关键结论正确但无证据。A 的短查询 `WithDeadline parent earlier deadline` 找到了直接原文。跨文档题 B 发出两条中英混合查询都为空。两组英文首查数量相同，新提示的执行不稳定。

16 条会话都由 DSH 标记为 `completed`，其中四条最终文本只包含未执行的工具调用标记，按未作答计。两组实际执行的工具局限在 Knowledge，全部遵守两次 SQLite 检索额度。B 的总 Token 少约 7%，每道有据通过题的 Token 多约 16%。本批选词改动的评估为负向，提示只存在于隔离评测组。 逐题证据、查询和用量（本地 `evals/results/asterism-rag-query-hint-ab-2026-11-16.json`） · 人工判读（本地 `evals/results/asterism-rag-query-hint-adjudication-2026-11-16.json`）

在 `experiments/dsh-local` 运行下列命令，使用相同冻结快照和新运行标识。命令会使用当前配置的 DeepSeek Flash。

```powershell
node --disable-warning=ExperimentalWarning evals/knowledge-plugin-ab.mjs new-query-hint .state/rag-formal-v1 8 --live --compare-query-hint
```

## 查空后的短查询离线回放

回放原 A/B 实际派发的 32 条查询。三组共享同一个重新导入的冻结库和关键词接口，每次最多三个片段。只对原查询查空的槽位尝试一次改写，已有候选的槽位沿用原结果。

1. 原查询基线。
2. 英文资料已知时，删除汉字片段，保留其他原词。
3. 在第 2 组基础上去重，最多保留 4 个词。带数字、路径符号或内部大写的技术词优先保留，再按原顺序补词。受保护词本身超过 4 个时沿用去汉字后的查询。改写只使用已有查询中的词。

用固定证据位置和原文锚点计分。主要看新增标准证据、找齐证据的轮次数和无答案题额外出现的候选。分别计每个原 A/B 会话，避免把两个 Agent 的查询拼成一次检索。全程使用离线后端与冻结开发题。

三个临时库各自从相同字节重新导入，共 535 个当前片段。原始 32 条查询在三个库上都复现了 13 条查空及 13 项标准证据。证据分母按会话计，两个原组共 12 个可答会话、18 项标准证据。保留全套 12 道留出题。外部模型请求为零。

| 指标 | 原查询 | 去掉混入的汉字 | 去汉字后最多四词 |
| --- | ---: | ---: | ---: |
| 实际改写的空查询 | 0 / 13 | 8 / 13 | 11 / 13 |
| 查空后返回候选的查询 | 0 / 13 | 7 / 13 | 8 / 13 |
| 查空后返回标准证据的查询 | 0 / 13 | 4–5 / 13 | 5–6 / 13 |
| 全轮证据覆盖 | 13 / 18 | 15–16 / 18 | 15–16 / 18 |
| 可答轮次找齐证据 | 8 / 12 | 9–10 / 12 | 9–10 / 12 |
| 无答案轮次新增候选 | 0 | 0 | 0 |

三次都补回了 `WithDeadline` 的父截止时间和 Gin goroutine 的 `c.Copy()` 证据。四词组额外救回一条英文长查询，命中的是同一轮已补回的 `WithDeadline` 证据。跨文档题里的 Go 出站 HTTP 取消机制仍未找到。这批无答案轮次只有一条可改写的空查询，候选噪声的结论限于该探针。

PostgreSQL 17 的问题被 Agent 省略了版本。补查 `MERGE WHEN` 在一次导入中只返回 PostgreSQL 16 的前三条，在另两次导入中只返回 PostgreSQL 17 的前三条。现有同分规则按文档 ID 排序，重新导入会生成新 ID。两个增益在三次重放中稳定，第三项证据取决于这次版本排序。去汉字值得进一步验证，四词上限在本批没有额外整轮收益。 逐条回放（本地 `evals/results/asterism-rag-short-query-replay-2026-11-16.json`） · 三次重导入及版本候选（本地 `evals/results/asterism-rag-short-query-reimports-2026-11-16.json`）

从仓库根目录使用原 A/B 运行产物复现。每次使用新的输出文件名。

```powershell
backend/.venv/Scripts/python.exe evals/replay_knowledge_short_queries.py experiments/dsh-local/.state/knowledge-plugin-ab-query-hint-v1/report.json experiments/dsh-local/.state/rag-formal-v1 --output evals/results/new-short-query-replay.json
```

## 显式资料版本过滤离线对照

沿用冻结开发题的 `MERGE WHEN`、序列回滚和 `WaitGroup.Go` 探针，并把校准题的 `MERGE RETURNING` 拆成 PostgreSQL 16 和 17 两次查询。另加两个边界探针，请求库内不存在的 PostgreSQL 18 和 Go 1.2。范围由测试明确给出，采用冻结资料已核对的产品及版本标签。

对照三条路径。第一条在完整库取前三条。第二条在同一批前三条中去除其他版资料。第三条先按指定资料版本限定搜索范围，再运行同一关键词检索。第三条通过只包含对应范围的临时语料模拟预过滤。两个受控的文件同分排序分别让 PostgreSQL 16 和 17 排在前面，同次对照固定文档 ID。计分看标准证据、错版候选和缺失版本是否仍有返回。资料版本与 Knowledge 上传修订号分别记录。外部模型请求为零，留出题保留供后续评估。

| 指标，两种同分顺序分别运行 | 完整库前三条 | 取前三条后过滤 | 先限定资料版本再检索 |
| --- | ---: | ---: | ---: |
| 找到标准证据 | 5 / 6 | 5 / 6 | **6 / 6** |
| 找齐证据的可答查询 | 4 / 5 | 4 / 5 | **5 / 5** |
| 出现同产品错版候选的可答查询 | 1–3 / 5 | 0 / 5 | 0 / 5 |
| 缺失目标版本仍返回候选 | 2 / 2 | 0 / 2 | 0 / 2 |

PostgreSQL 16 排在前面时，`MERGE WHEN` 的前三条全是 16 版。事后过滤清空了候选，预过滤能返回 17 版证据。反过来让 17 版排在前面时，询问 16 版的 `MERGE RETURNING` 也发生了同样的问题。预过滤找回 16 版明确说明该版本没有 `RETURNING` 子句的原文。两个来源文件在 Knowledge 内的上传修订都为 v1，实验按文件的产品资料版本筛选。

本轮评价为正向。范围确定后，过滤位置影响正确证据能否进入三个候选。在两种同分顺序下，预过滤都找齐了五次可答查询，缺失版本都返回空候选。这个实验使用经核对的文件标签，覆盖关键词检索和候选质量。实际 Agent 如何识别提问里的目标版本、未知来源如何标注，留给下一轮。 逐条结果（本地 `evals/results/asterism-rag-version-scope-replay-2026-11-16.json`）

从仓库根目录复现时使用新的输出文件名。

```powershell
backend/.venv/Scripts/python.exe evals/replay_knowledge_version_scope.py experiments/dsh-local/.state/rag-formal-v1 experiments/dsh-local/.state/rag-calibration-frozen/manifest.json evals/results/asterism-rag-gap-replay-equivalent-evidence-2026-11-16.json --output evals/results/new-version-scope-replay.json
```

### 正式版本范围接口复测

正式接口用同一个完整的 11 份文档库、已核对的产品版本标签和已经授权的单次 Knowledge 会话复跑。启用 `--production-filter` 后，范围通过查询参数进入 SQLite。每组都通过原文接口复核实际返回片段。

两种受控同分顺序均复现 **6 / 6** 项标准证据、**5 / 5** 次可答查询找齐证据、零错版候选。请求 PostgreSQL 18 或 Go 1.2 时均收到明确的缺版状态。DSH 定向联测使用原生工具循环、临时 SQLite 和模型替身，验证用户只说在问题里的版本会随查询传入，以及换语言和对比版本的工具路径。模型选择对比版本的稳定性适合通过真实对话单独评测。 正式接口证据（本地 `evals/results/asterism-rag-version-scope-product-2026-11-16.json`）

```powershell
backend/.venv/Scripts/python.exe evals/replay_knowledge_version_scope.py experiments/dsh-local/.state/rag-formal-v1 experiments/dsh-local/.state/rag-calibration-frozen/manifest.json evals/results/asterism-rag-gap-replay-equivalent-evidence-2026-11-16.json --production-filter --output evals/results/new-version-product-replay.json
```
