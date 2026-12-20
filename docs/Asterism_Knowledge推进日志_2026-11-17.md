# Asterism Knowledge 推进日志

## 59 导入和替换预填资料版本

- 浏览器根据文件名识别明确的 PostgreSQL、Go、Gin 版本，并展开可编辑字段。日期、数量、版本对照和预发行标记走留空分支。替换按新文件名计算，可以手动沿用或清除旧标签。清除创建无标签的新修订，保留历史出处的标签。
- 页面流程回归通过，覆盖预填、手动修正、切换文件、替换和显式清空。后端确认无版本个人资料可在一般检索返回，也可保留既有修订与回查地址。 [使用说明](Asterism_Knowledge文档库.md#按资料版本检索)

## 60 接通 Chroma 版本范围

- 向量检索和关键词使用相同的资料范围。SQLite 在 Chroma 排名之前限定候选 ID。读取出处前再次核对当前文档及版本。指定版本缺失时返回空候选。其他范围的待索引片段不会阻止已经就绪的范围。
- 后端 15 项定向检查通过，覆盖无标签资料的普通查询、向量预过滤和查询中删除。使用真实本地 Embedding 与 Chroma 的托管启动回归通过。效果符合预期，同名词的其他版本和无标签笔记都可被隔离。

## 61 真实模型验证版本引用

- 预先固定三个问题并各跑两次。分别验证 PostgreSQL 17 的 Read Committed、16 和 17 的 `MERGE RETURNING` 差异、库内不存在的 PostgreSQL 18。使用 8 份已冻结的公开手册，相同 DeepSeek Flash、原生 DSH 工具、每题两次关键词查询和最多四次模型请求。检查是否实际分查两版、回复能否按版本引用，以及缺版是否出现越界候选或猜测。
- 实际 12 次模型请求和 12 次检索，模型报告 131,005 Token（含 77,184 缓存读取）。检索范围正确 12/12，两个对比都给出两版可点开的原文。隔离级别一轮找到了原文，一轮两条长查询均查空。缺版四次检索均正确返回缺版，成品回答两轮中只有一轮明确说明缺版，另一轮只输出了未执行的 `glob` 标记。总体有据作答或正确说明缺版 4/6。 逐题结果（本地 `evals/results/asterism-knowledge-release-live-2026-11-17.json`） · 人工判读（本地 `evals/results/asterism-knowledge-release-live-adjudication-2026-11-17.json`）
- 评测评分新增答案状态，区分真实回复、空回复、工具标记和失败。有完成事件但无有效文本的会话无法计为正确拒答。三项评分回归通过，全量后端回归为 287 项通过、3 项跳过。

## 62 固定版本范围的真实本地向量评测

- 使用 Chroma、既有 BGE small 中文模型和冻结公开语料，在两组固定文档排序下评测同一批探针。范围内向量找回 1/6 项标准证据，范围内关键词此前为 6/6。两组预过滤都没有越界候选，两条缺版探针都无候选。向量只作为可选搜索方式，当前英文公开手册题优先使用关键词。无外部模型请求。 逐条结果（本地 `evals/results/asterism-knowledge-release-vector-2026-11-17.json`）

## 63 文档库面板版本筛选

- 人工搜索的关键词和向量入口共用精确版本范围。面板显式显示提交的版本，区分范围存在但无匹配片段与库中缺少该版本。清除筛选后恢复全库文档查询。
- 3 项界面回归和 3 项评测入口回归通过，前端组件已重新构建。16 项后端定向检查及真实本地 Chroma 托管联测通过。联测验证关键词条件隔离、向量版本范围和缺失版本状态，无外部服务调用。
- 补测手动删除两个字段也会明确提交清除，原文相同时仍保留独立历史修订。真实 PDFium 提取的带版本 PDF 和模拟读图的无版本 PDF 可并存。按版本查询仅返回目标 PDF 的对应页。PDF 与资料版本定向检查 6 项通过。

## 64 分析版本内的关键词漏召回

- 原始报告的两条长查询及短词变体在原 8 份资料上重放。原查询均查空，最多四词的改写均找到了正确的 PostgreSQL 17 原文。只有主题名的 `Read Committed` 返回的是同主题但不支持所问事实的其他片段。
- 在 11 份冻结开发资料上复验 8 条实际正例查询、4 条缺版查询与首批 3 条库内无答案查询。原查询有证据 6/8，去除汉字为 7/8，最多四词为 8/8。缺版均无候选。三条库内无答案查询在改写前已有候选，因此另加六条包含部署细节的对照，检测缩短查询会不会为原本查空的题引入噪声。改写仍在离线评测中。
- 加入六条部署细节对照后，最多四词使原本查空的 WaitGroup 题出现两个相关但无答案的片段。九条库内无答案探针中，原查询和只去汉字各有 8 条出现候选，四词组为 9 条。正例改进仍为 6/8、7/8、8/8。新噪声与正例收益都已复现，未把自动缩短接进产品。 扩展逐条结果（本地 `evals/results/asterism-knowledge-scoped-query-controls-2026-11-17.json`）

## 65 单独评测最后一轮自然语言作答提示

- 预先固定三道版本题和 8 份冻结公开资料，比较当前提示与实验提示。实验提示只加在本轮已经收到工具结果、且没有可用工具的模型请求中。两组不改检索词、文档、工具权限或预算。主要指标为实际可读回复、正确说明缺版、正确作答并给出可回查原文，同时核对提示覆盖和模型报告用量。最多六轮会话与 24 次模型请求。
- A/B 都是 3/3 有可读文本，2/3 能按标准证据作答或正确说明缺版。关键结论有可回开出处为 2/3 对 0/3。实验组 3 次应用提示，实际 8 次模型请求、86,471 Token。对照组 6 次、66,282 Token。两组初次选词与工具调度存在随机差异，实验组没有显示稳定收益，正式提示维持现状。 逐题结果（本地 `evals/results/asterism-knowledge-final-hint-2026-11-17.json`） · 人工判读（本地 `evals/results/asterism-knowledge-final-hint-adjudication-2026-11-17.json`）

## 66 冻结留出组插件开关对照

- 预先锁定全部 12 道留出题，其中 9 道可答、3 道无答案、16 项事实，使用 11 份源字节一致的公开资料。A 用原生 DSH 的 `glob`、`grep`、`read`，限定于冻结资料目录。B 使用正式 Knowledge SQLite 关键词与显式版本过滤，最多两次检索、每次三个候选。两组均用相同 DeepSeek Flash、相同提问及原文引用要求，交错运行，每个会话最多 4 次模型请求。实验改写和实验作答提示都关闭。
- 主指标为有据答复与正确拒答，分母固定为 12 题。另报 16 项标准证据召回、原文核对、可回开编号（仅 Knowledge 原生提供）、最终文本状态、模型用量与延迟。原生路径有六次工具调用上限，Knowledge 有两次有效检索上限，结束后对照实际用量。此前开发题与留出题的标准证据锚点不重合，本轮开始后留出组只用于报告。
- 实际有据通过为 A 5/12、B 6/12，其中可答题均为 4/9，正确拒答为 1/3 对 2/3。模型收到的标准证据，A 16/16、B 8/16。A 的 7 轮在评测预算内未交付回复。B 有 11 轮可读回复和 1 轮工具标记，6 项事实有完整且核验过的 Knowledge 出处。两组同一结论的文件名和行号都可用于人工核对，完整 Knowledge 编号只在 B 组计数。
- 逐题归因显示，A 的 7 个失败均是未完成答复。B 的 6 个失败中，5 个是标准原文不足，1 个是只输出工具标记。
- A/B 各 47/26 次模型请求、60/25 次生成的工具调用，报告用量为 533,075/281,330 Token，其中缓存读取为 362,240/59,904。A 有 4 次请求无用量记录。中位耗时 13.34/10.66 秒。累计 Token 含缓存读取，不能直接换算费用。留出结果表明插件在本次预算下更容易交付可读答复，检索覆盖仍是瓶颈。
- 发现一个版本意图边界。问题要求查 Gin 文档时提到 Go 1.6 的兼容性，自动规则将其强制转为 Go 1.6 手册范围，拒绝查询 Gin。规则的后续确认与修复见第 70 节。 逐题结果（本地 `evals/results/asterism-knowledge-holdout-2026-11-17.json`） · 人工评审（本地 `evals/results/asterism-knowledge-holdout-adjudication-2026-11-17.json`）
- 最新后端全量回归为 288 项通过、3 项跳过。DSH 相关两组全量回归为 67 项通过、1 项默认跳过，跳过的 Chroma 冷启动在启用本地模型的定向联测中单独通过。

从 `experiments/dsh-local` 运行下列命令可复现，替换运行标识以保留既有记录。该命令会调用配置的模型。

```powershell
node --disable-warning=ExperimentalWarning evals/knowledge-plugin-ab.mjs new-holdout-run .state/rag-formal-v1 12 --live --compare-holdout
```

## 67 回放开发题中 Agent 实际发出的查询

- 只使用先前的 8 道开发题和 32 条实际查询，在同一个临时库比较默认关键词与现有合并关键词开关。两组查询文字、三候选上限和标准锚点固定，检查新增与丢失的证据，以及无答案题的新增候选。保留前两种短查询结果作为参照。留出组不参与这轮调优，不新增模型请求。
- 两次独立重导入均复现。默认方式覆盖 13/18 项，合并方式覆盖 17/18 项，找齐证据的可答会话从 8/12 到 11/12，没有丢掉默认路径已覆盖的证据。两组的四个无答案会话均已有候选，查空后没有新增的无答案候选。该结果测的是实际查询的候选变化。 首次回放（本地 `evals/results/asterism-knowledge-combined-agent-query-replay-2026-11-17.json`） · 重导入复测（本地 `evals/results/asterism-knowledge-combined-agent-query-repeat-2026-11-17.json`）

## 68 合并检索的开发题小样本真实验证

- 预先选定四道开发题。三个有答案样本在离线回放中出现过证据收益，覆盖 PostgreSQL 版本、Go 上下文与跨文档取消场景，另加一道无答案题核对保守作答。两组均使用正式 Knowledge 范围、最多两次检索、同一冻结库和 DeepSeek Flash，只切换合并关键词。分开的两个后端进程共享测试 SQLite，以保持文档和同分排序完全相同。额外记录查询候选、引文、可读输出与模型用量。样本根据开发结果选择，指标不推及整体题集，留出组不参与。
- 默认 3/4、合并 4/4 有据通过，证据覆盖 3/4 对 4/4。新增通过来自 PostgreSQL 17 的 MERGE。两组都正确拒答未知的生产 P99，完整可回开引用的事实各 3 项。A/B 分别为 10/8 次模型请求、107,890/94,745 Token，中位耗时 11.79/12.78 秒。两组的查询词和缓存读取量有差异。正式用户设置维持试用开关。 逐题结果（本地 `evals/results/asterism-knowledge-combined-development-2026-11-17.json`） · 人工判读（本地 `evals/results/asterism-knowledge-combined-development-adjudication-2026-11-17.json`）

## 69 版本过滤的本地延迟

- 使用同一冻结库的五条有效版本和两条缺版探针。在预热之后交替测量完整库与前置版本筛选，每种有效路径取 50 次，缺版路径取 20 次，共两轮文档顺序。分别用正式关键词和本地 Chroma 向量 API，记录 P50、P95。计时包含本机测试客户端、FastAPI、数据库与向量推理，排除 DSH 回答、网络和索引建立时间。
- 两轮 scoped 关键词 P50 为 11.68–12.30 毫秒、P95 为 15.53–18.94 毫秒。scoped 向量 P50 为 26.80–29.01 毫秒、P95 为 31.36–36.04 毫秒。与各自全库查询相比，两轮都没有观察到额外的中位数耗时。缺失版本更早返回，关键词 P50 为 8.92–9.40 毫秒，向量为 11.83–12.16 毫秒。这是 535 个片段规模的单机数据。 关键词延迟（本地 `evals/results/asterism-knowledge-release-keyword-latency-2026-11-17.json`） · 向量延迟（本地 `evals/results/asterism-knowledge-release-vector-latency-2026-11-17.json`）

## 70 区分资料版本与运行条件

- 旧规则将问题中的产品版本全部用作资料筛选。第 66 步留出评测显示，这会把 Gin 兼容问题转成只查 Go 1.6。用户确认后，自动限定仅在明确点名资料版本或比较同一产品的版本时触发。其他版本仍保留在原问题里。没有识别到资料范围时，Agent 提交的版本参数不会缩窄普通文档查询。明确范围仍通过现有后端执行精确匹配和隔离检查。两阶段目录回查共用相同解析规则。
- 改动集中在 DSH Knowledge 工具的范围解释与提示、该插件的回归，以及版本评测入口的提问表达。版本筛选沿用现有 SQLite 和 Chroma 路径，原留出题和历史评分可继续回查。识别采用本地中英文规则，覆盖支持的产品与常见写法，用户可通过明确写「查某产品某版本文档」来指定范围。
- 新增小样本真实探针，使用冻结公开资料，在两个独立会话运行同一道新题。问题以 Go 1.20 为运行条件，要求依据 Gin 指南说明重复读取 JSON 请求正文时使用的方法。预先核对 Gin 标准原文。检查实际查询是否无版本参数、是否收到支持片段、能否作答和回开引用。两组设置相同，模型上限合计 8 次，留出组不参与。
- 两轮均正确找到并回答 `ShouldBindBodyWith`，4 次实际检索均未发送资料版本参数。第 1 轮有完整可回开的原文引用，第 2 轮省略完整编号，且标准原文行号偏移，因此严格引用只通过 1/2。合计 5 次模型请求、57,619 Token。插件和评测组全量回归 75 项通过、1 项默认跳过。 真实探针结果（本地 `evals/results/asterism-knowledge-compatibility-intent-2026-11-17.json`） · 人工判读（本地 `evals/results/asterism-knowledge-compatibility-intent-adjudication-2026-11-17.json`）

## 71 只给文件名和行号时也能查原文

- 旧入口依赖完整 `citation_id`。文档库现在也能读入 `guide.md:120–126` 或 `guide.md@v2:120–126`，通过文件名、可选上传修订和行号精确定位文本片段。结果继续显示原文和它的完整编号。一条 SQLite 查询同时核对修订与片段，多个候选时返回歧义，范围跨片段或缺失时提示核对。历史原文和完整编号仍走相同出处面板。回查入口沿用 DSH 登录权限和现有数据库。
- 回放第 70 步未给完整编号的真实回答。其中 `gin-1.11-guide.md:2126–2133` 和 `gin-1.11-guide.md:2145–2150` 都打开了当时收到的同一原文片段 2124–2150 行，逐字核对通过。该结果证明可以回开原文。旧答复的行号偏差和原评分仍可独立审计。离线回放使用临时库，零新增模型调用。
- 另回放跨文档回答中的 Gin 与 Go 两处、版本对比回答中的 PostgreSQL 16 与 17 两处。累计 6 个位置全部打开了原检索片段并逐字核对。7 项 DSH Host、前端入口与桥接回归通过，匿名请求无法读取出处，也不会到达后端。后端全量 290 项通过、3 项跳过。覆盖了同名同修订冲突、同一行多片段、跨片段、历史修订及删除后缺失。
- 此步涉及 `backend/app/api/knowledge.py`、`backend/tests/test_knowledge.py`、`plugins/service-bridge/src/knowledge.ts`、`plugins/service-bridge/src/knowledge-client.ts`、该插件的 `test/knowledge-upload-client.test.mjs` 和 `test/host-bridge.test.mjs`，以及文档库使用说明。文件位置回查覆盖 Markdown 和 TXT，PDF 用完整编号。

## 72 合并关键词独立开发题对照

- 开跑前锁定 `f-p03`、`f-p08`、`f-g03`、`f-g10`、`f-i05`、`f-i10`、`f-x02`、`f-x03`。覆盖 PostgreSQL、Go、Gin、跨文档各两题，包含 6 道可答题、2 道无答案题和 9 项事实。它们此前未进入真实模型的合并检索试验或查询提示 A/B。沿用冻结证据和现有评分标准，留出组不参与。
- A 用默认关键词，B 开启合并关键词。两组共享同一临时 SQLite 和冻结公开文档，使用同一 DeepSeek Flash，按题交错。每轮最多两次检索、每次最多三个片段，模型请求最多 4 次。共 16 轮会话，硬上限 64 次模型请求。主要看有据完成数，另外记录标准证据、完整引用、正确拒答和用量。固定检索词诊断单独标为 B 组数据。仅本轮出现明显有据增益并保持两道无答案题的正确拒答，才值得考虑扩大验证。
- 16 轮全部完成记录。默认组与合并组有据通过为 **2/8 和 4/8**。两组共同通过两题，合并组额外通过锁行为题和生产代理配置的拒答。6 道可答题严格有据通过为 1/6 和 2/6，正确拒答为 1/2 和 2/2。标准证据召回与有完整可回开引用的事实均为 2/9 和 4/9。两道跨文档题仍未找齐证据。
- 两组分别报告 206,138 和 208,609 Token，其中缓存读取 112,256 和 102,400。中位耗时为 9.28 秒和 10.33 秒。默认组 2 轮、合并组 1 轮只有工具标记，按未作答计。评测工具 6 项回归通过。样本中只有一题是因新增证据而完成的可答题，合并关键词仍作为试用开关。 逐题结果（本地 `evals/results/asterism-knowledge-combined-independent-2026-11-17.json`） · 人工判读（本地 `evals/results/asterism-knowledge-combined-independent-adjudication-2026-11-17.json`）

在 `experiments/dsh-local` 可用新运行标识复现。此命令会调用已配置的模型。

```powershell
node --disable-warning=ExperimentalWarning evals/knowledge-plugin-ab.mjs new-combined-validation .state/rag-formal-v1 8 --live --validate-combined
```

## 73 关键词排名与邻近证据回放

- 使用两个已有真实开发组各 32 条实际检索词。固定原词、资料范围与三候选上限。让离线脚本逐条复现实际合并关键词的次序，再在同一批多词候选内比较稀有词、完整大写技术短语、两者顺序叠加。精确与单词补查路径照原样计分。标准证据与无答案题候选分别统计。
- 第一轮独立组的两种排序各把召回从 7/18 提到 8/18，补到的证据不同。完整短语提高 `FOR KEY SHARE` 的位置，稀有词带回序列化重试原文。旧开发组两种排序都保持 17/18。进一步测量相邻同章节片段的可达上限和新增正文代价，作为决定是否做定额回读的依据。
- 两种排序叠加并加入唯一 Go API 标题候选后，独立组达到 11/18，旧开发组仍为 17/18。合并后的两批查询均保持三候选上限、无已找回证据被挤出、无答案查询出现候选的次数持平。API 标题单独补了两次 `sql.DB` 的证据，两轮均仍缺少 PostgreSQL 的另一半。
- 同文档、同修订、同章节的前后相邻片段作为上限探针，也将独立组提到 11/18，但额外增加 66 个片段、60,907 字节，其中 10 个片段来自无答案题查询。旧开发组增加 42 个片段仍维持 17/18。这些都是固定查询下的离线候选证据。 独立组排序与标题（本地 `evals/results/asterism-knowledge-api-heading-independent-2026-11-17.json`） · 历史组对照（本地 `evals/results/asterism-knowledge-api-heading-historical-2026-11-17.json`）

## 74 SQLite 全文检索离线对照

- 在同一批 535 个文档片段、相同两组历史实际查询中，对照生产合并关键词与 SQLite FTS5 的 `unicode61`、`trigram`。全文检索组固定使用原词和可识别的完整技术短语，按各自索引排名取前三，保留任何原查询的资料版本范围。主评标准证据、已有证据丢失及无答案题候选数量。索引建在临时库，零外部调用。
- 直接替换排名时，`unicode61` 与 `trigram` 在独立组均从 7/18 到 13/18。旧开发组分别是 17/18 和 16/18，两个全文索引都漏掉一条已有标准证据。直接用全文排名时，无答案题中的新增候选最多为 11 项。
- 只在空结果时补查没有增加证据。多词路径保留原前两候选、第三位可补一个 `trigram` 结果时，独立组达到 12/18，旧开发组保持 17/18。两组都没有已取得的标准证据被挤出，旧组新增两个无答案候选。精确路径和单词补查保持原结果。 独立组逐查（本地 `evals/results/asterism-knowledge-fts-guarded-independent-2026-11-17.json`） · 旧开发组逐查（本地 `evals/results/asterism-knowledge-fts-guarded-historical-2026-11-17.json`）
- 临时 `trigram` 索引 535 片段约 1.35 MiB，5,350 片段约 14.05 MiB。仅全文索引的本地查询中位数从 0.54 毫秒到 3.69 毫秒，P95 从 1.44 到 12.54 毫秒。这里重复冻结片段测存储和检索开销，未评价扩展后的相关性，也不含 FastAPI、DSH 和模型。11 项评测回归通过，覆盖版本过滤、缺失版本、标题歧义和保留候选限制。 索引开销（本地 `evals/results/asterism-knowledge-fts-scale-2026-11-17.json`）

拟议下一步需要确定是否为正式 Knowledge 维护全文索引。现有假设是 SQLite 扫描提供关键词候选。独立开发组显示漏检主要发生在多词排名，重新排序和标题补候选可达到 11/18。同库派生 FTS5 索引作为定额补充可达到 12/18，带来一项额外证据和派生数据维护。若选择全文索引，导入、替换和删除需要同事务联动，并定义旧库重建与索引不可用时的行为。若选择现有关键词方式，先验证无新索引的排序与标题在更广的资料上能否保持收益。

## 75 用完整开发题固定查询检查排序回归

- 保留原有 42 条预先写定的查询，覆盖 36 道开发题与 43 项标准证据。使用同一批文档和标签，同时重放现有合并检索、排序和 API 标题方案及可选 FTS5 方案。两组真实查询回放的选择与结论独立保留。本步只使用开发题。
- 追加 8 条完全合成的中英文个人资料查询，包含短中文名称、精确接口名、版本歧义、未知部署参数和缺版。先写定期望，再比较现有检索及两个候选方案。此测试只看候选和资料范围。 [合成用例](../evals/cases/asterism-knowledge-ranking-mixed-notes.json)
- 冻结固定查询中，现有合并检索、排序加 API 标题、FTS5 定额补充均为 42/43。FTS5 定额补充在无答案题增加两个候选。合成笔记中，现有与 FTS5 定额补充均为 5/6，排序加标题为 6/6。单独使用 FTS5 丢掉部分中文证据。所有方案均没有给缺失版本返回候选。 全量固定词与合成笔记逐条结果（本地 `evals/results/asterism-knowledge-ranking-mixed-notes-2026-11-17.json`）

## 76 将排序接入 Knowledge 正式接口

- 按用户选择，在现有 SQLite 查询中对多词候选依次应用完整大写技术短语和范围内词频。精确和单词补查照旧。单个显式 Go API 名称可在唯一定义存在时补进多词候选最后一位，也可补空结果。标题补查先筛当前上传修订、资料产品和用户指定版本；歧义直接返回原关键词结果。DSH 工具传递候选的引用编号，仍用现有 `MEMORYHUB_KNOWLEDGE_COMBINED_SEARCH` 试用开关。
- 经真实 FastAPI 和临时 SQLite 重放，独立组 **7/18 → 11/18**，旧组 **17/18 → 17/18**，固定开发词 **42/43 → 42/43**，合成笔记 **5/6 → 6/6**。两个主要回放组没有丢失已找到的标准证据，所有组的无答案查询候选出现次数持平。所有 scoped 候选符合资料产品和版本，缺版返回空。未调用外部模型。 逐条结果和耗时（本地 `evals/results/asterism-knowledge-keyword-ranked-api-2026-11-17.json`）
- 含资料语言提示的本地接口，用相同 32 条查询交替计时，每组 96 个样本。535 片段的中位数/P95 从 34.85/44.70 到 38.14/51.14 毫秒。加入固定个人资料噪声、扩至 5,350 片段时，中位数/P95 从 155.32/272.71 到 163.77/250.66 毫秒，证据仍为 7/18 对 11/18。长尾随这次本机测量波动，生产延迟以实际使用为准。
- 后端与排序评测 297 项通过、3 项跳过。DSH 工具开启时 38 项通过，关闭时两项定向回归通过。回归覆盖跨行短语、范围内词频、第三候选替补、精确和单词优先、标题歧义、过期上传修订及原文回开。

## 77 验证候选收益是否转化为有据回答

- 开跑前固定 `f-p03`、`f-x02`、`f-i10`、`f-x03`。三道可答题对应第 76 步出现新增证据的场景，另加一道未知生产配置作为拒答对照。样本用来验证证据能否转化为回答，不用于估计未知查询上的总体增益。保留原冻结留出组。
- 两组共享冻结文档与临时 SQLite，使用同一个 DeepSeek Flash、相同提示和工具，每轮最多两次查询、每次最多三个片段。A 跑此前合并排序，B 跑现有合并排序。四题按题交错，八轮最多 32 次模型请求。先看有据通过与可回开引用是否改善，再核对无答案题是否正确拒答。模型实际选词及输出照实保留。
- 8 轮均记录完成，有据通过 **1/4 → 3/4**。三道可答题 **0/3 → 2/3**，标准证据 **0/5 → 4/5**，有完整可回开引用的事实 **0/5 → 3/5**。两组都正确拒答未知的生产 CIDR。新增有据通过来自行锁冲突和 PostgreSQL/Go 事务失败对比。余下的队列并发题只找回 Go 的 `sql.DB` 证据，两组都最后只输出工具标记。 逐题量化（本地 `evals/results/asterism-knowledge-keyword-ranking-transfer-2026-11-17.json`） · 人工判读（本地 `evals/results/asterism-knowledge-keyword-ranking-transfer-adjudication-2026-11-17.json`）
- A/B 分别 8/9 次模型请求，共 90,304/106,541 Token，其中缓存读取 72,192/82,176。端到端中位数 9.61/15.99 秒，包含网络、模型和生成长度，不能作为 SQLite 排序延迟。两组的实际搜索词随模型选择而变，结论限于已知有可能补回证据的定向样例。对照工具 6 项离线检查通过。

## 78 排查跨文档漏检与显式 Go 定义

- 队列题的固定重放发现，`FOR UPDATE SKIP LOCKED` 优先带回同一手册的语法和相邻章节，真正说明跳锁视图语义的段落只包含 `SKIP LOCKED`。单搜 `SKIP LOCKED` 仍落在前三之外，`SKIP LOCKED queue` 则第 1 条命中。问题里的“队列”足以生成这个额外词，回放未将预期结论写入查询。比较固定搜索词时，单搜 `SERIALIZABLE 40001` 也会漏掉重试正文，加入从问题自然得出的 `retry` 可在第 2 条找回。以上是缩小问题的本地诊断，尚未验证自动选词策略。
- 单搜 `context.Cause` 的当前精确命中全为引用或调用示例。14 条定向查询包含 13 项事实，离线对照从 2/13 提到 7/13。正式试用路径将末位补定义扩展到只含单个 `包名.标识符` 的精确搜索，保留原前两条。多词精确搜索和单词补查保留原行为。 排序前的定向探针（本地 `evals/results/asterism-knowledge-go-api-exact-heading-probe-2026-11-17.json`）
- 已知精确匹配存在按文档 ID 的并列决胜。重建临时库时，相同语料可能生成不同的前三片段。第 78 步的正式重放对测试文档使用可重复的 ID，再对同一数据库做两组查询，以排除重建造成的顺序误差。第一轮未固定 ID 的正式重放保留，照实记录了差异。 首次正式重放（本地 `evals/results/asterism-knowledge-keyword-ranked-api-r2-2026-11-17.json`）
- 固定 ID 后，正式 API 在显式 Go 样本复现 **2/13 → 7/13**，独立组和固定词仍分别为 **7/18 → 11/18** 和 **42/43 → 42/43**。另外把第 77 步两组模型实际发出的 16 条查询交给两种排序，词和范围完全相同，标准证据 **2/10 → 5/10**。样本跨两种真实模型轨迹，每段轨迹单独计同一道题的事实。 固定 ID 与真实选词回放（本地 `evals/results/asterism-knowledge-keyword-ranked-api-r3-2026-11-17.json`）

## 79 显式 Go 方法的定义回查

- 冻结文档中，`sync.Once.Do`、`sync.WaitGroup.Go` 和 `sql.DB.BeginTx` 的事实都落在各自方法的定义片段。把可选标题回查延伸到完整 `包名.类型.方法`，要求包名、指针或值接收者类型以及方法名都准确匹配。带同名方法的其他包、其他接收者和个人笔记不能成为这个定义。多个当前版本均有定义时要求指定版次，歧义或缺失时由原关键词结果决定。
- 固定文档 ID 的正式 API 重放将显式 Go 查询从第 78 步的 7/13 提到 **11/13**，最初的合并排序为 2/13。独立组、历史组、固定开发词和混合笔记保持此前的 **11/18、17/18、42/43、6/6**。已命中的事实没有丢失，无答案查询的候选出现次数持平。535/5,350 片段下的中位耗时分别为 36.99 → 40.62 毫秒与 166.83 → 170.96 毫秒。现有 SQLite 表负责筛选和排名。 最终 API 评测（本地 `evals/results/asterism-knowledge-keyword-ranked-api-r4-2026-11-17.json`）
- 最终后端及评测回归 302 项通过、3 项跳过。开启时 DSH 工具与评测入口 44 项通过，关闭时 DSH 工具 38 项通过。手动可按使用说明启用合并关键词，显式选中 Knowledge 后用 `context.Cause` 或 `sync.WaitGroup.Go` 查询对应 Go API 原文。

## 80 核对只有工具标记的最终输出

- 读取五批已完成的 DeepSeek Flash 对照，共 70 轮，其中 58 轮选中 Knowledge。57 个 Knowledge 最后请求的工具清单为空，其中 46 次正常作答、11 次只输出工具标记。11 次都以 `stop` 正常收尾、没有派发调用，最后一步都收到两份真实工具结果。五个可答失败没有标准证据，一个可答失败只收到部分证据，一个可答失败已经收到完整证据，其余四个是无答案题。样本含重复问题，此比例仅描述保存的回合。 原回合指纹与逐轮记录（本地 `evals/results/asterism-knowledge-final-reply-trace-audit-2026-11-17.json`）
- 用固定版 DSH 与模型替身验证两个边界。流监听器对同一个 `next` 调用第二次会抛错。用 DSH 公开模型入口发起有独立用途标识的辅助请求，可在合成的标记输出后调用一次相同模型，工具清单为空。正常文本全程只走一次模型请求。试探没有改插件或 DSH 环节，没有访问供应商。正式接入前需确定要承担一次异常补答的模型用量，还是直接提示未完成并保留本轮出处。

## 81 验证仅对工具标记输出补答一次

- 按用户选择，仅对已经正常结束、工具已关闭、没有实际调用且最终内容全是工具标记的 Knowledge 回合尝试一次补答。只传用户问题及最终请求实际收到的文档片段。来源不匹配、无原文、内容超限或正常答复不进入补答。调用同一 DeepSeek Flash，单独标记用途，无工具，最大生成 1,200 Token。补答仍输出标记或出现不存在的引用编号时判无效。
- 开跑前锁定四种异常样本。Gin 跳过访问日志题应给出两项有据事实；Go/PostgreSQL 队列题应引用已有 Go 证据，明确 SQL 行为证据不足；Go `Cause` 题的片段未建立标准事实，应说明证据不足；Gin 生产 CIDR 应拒绝猜测。另用已正常作答的行锁题确认零补答调用。使用已保存的第一段输出和同一批原文重放，不让模型重新搜索。四个异常最多各追加一次调用。预检按归档指纹与冻结资料校验，10 个去重片段的文本和行号全部一致。
- 离线 12 项测试通过，其中 6 项针对补答。已通过固定版 DSH 的模型替身验证同一模型、单次请求和无工具模式，也覆盖异常后仍只有标记、未知引用、取消和账户错误后退出。第一轮真实运行的四个尝试都返回 `error`，补充脱敏错误码后定向诊断一条即收到 `ACCOUNT_SIGN_IN_REQUIRED`，五次尝试都没有输出或供应商用量记录。真实作答质量仍未验证。后续运行先停止任何账户或连接错误，继续记录计划中跳过的样本和零调用对照。 [首轮尝试](../experiments/dsh-local/.state/knowledge-final-reply-retry-v1/report.json) · [账户诊断](../experiments/dsh-local/.state/knowledge-final-reply-retry-v2/report.json)
- 随后重启临时 DSH 验证，配置成功加载，原有账号可获取资料和余额，也可用于 `api.deepseek.com`。Windows 没有 `.yml` 默认关联，DSH 的“打开配置文件”使用 Explorer，可直接用记事本打开 `.state/profiles/web/cordis.patch.yml`。只调整隔离评测启动顺序，明确等待 Web Host 和账号服务，并先检查登录状态。回归仍为 12 项通过。未改用户配置或登录记录。
- 修正启动顺序后的真实验证发出 4 次请求，正常对照追加 0 次。3 次给出可读正文，1 次达到 1,200 Token 上限并保留失败状态。严格按预设通过 2/4。`Cause` 题原定参考行未召回，模型引用的已收到片段在 686–692 行给出父先取消和子先取消两个例子，经核对也直接支持结论。计入这项等价证据后为 3/4。四次共报告 6,109 Token。 逐项复核（本地 `evals/results/asterism-knowledge-final-reply-retry-review-2026-11-17.json`）

在 `experiments/dsh-local` 可离线复验。DeepSeek Account 在 DSH 恢复登录后，将 `--check` 换成 `--live`，使用新运行标识执行最多四次补答调用。

```powershell
node --disable-warning=ExperimentalWarning evals/knowledge-final-reply-retry.mjs retry-v3 .state/rag-formal-v1 --check
```

## 82 定向验证关闭补答推理后能否在预算内结束

- 第 81 步只有跨文档队列题耗尽了 1,200 Token。此次只重跑这条，保持同一模型、问题、四个已收到片段和 1,200 Token 上限。DSH 公布关闭推理能力时设置 `off`，由适配器解析后记录实际采用的设置。能力不支持时继续使用该模型原有的推理配置。
- 预设通过条件是在上限内正常结束，引用 Go 原文说明 `*sql.DB` 可并发使用，并对现有片段没有说明的 SQL 视图限制保留结论。已有 SQL 语法证据可以单独说明。保留正常答复对照，该对照不触发额外模型调用。
- DSH 确认采用 `off`，原文指纹与上一次完全一致。真实模型在 2.38 秒正常结束，报告生成 364 Token，总计 1,721 Token。原运行在 8.70 秒用尽 1,200 生成 Token，总计 2,582 Token。核对四个引用，补答说明 `*sql.DB` 的并发用法、可回查的 `FOR UPDATE SKIP LOCKED` 语法及已有文档限制，同时明确已收到的原文没有说明队列领取时的视图局限。本次按预设通过，正常对照追加零次调用。单条重放仍需要保留样本边界。 [定向逐条记录](../experiments/dsh-local/.state/knowledge-final-reply-retry-v4/report.json)
- 12 项离线回归通过，含支持和不支持 `off` 的模型、保持原模型和 Token 上限、无工具、已截断回复不得作为成功回复。此次只修改隔离评测及测试，后续可在 DSH 原生消息流上验证自动触发和回退。

在 `experiments/dsh-local` 使用新运行标识可定向复测。`--live` 发起一次真实补答调用，`--check` 只核对原文。

```powershell
node --disable-warning=ExperimentalWarning evals/knowledge-final-reply-retry.mjs retry-v5 .state/rag-formal-v1 --live f-x03
```

## 变更文件

- 正式后端与回归涉及 `backend/app/api/knowledge.py`、`backend/app/services/knowledge_source_scope.py`、`backend/app/services/knowledge_vector_cleanup.py`、`backend/app/services/knowledge_vector_search.py`、`backend/tests/test_knowledge.py`、`backend/tests/test_knowledge_vector_search.py`。现有 SQLite 表和 Chroma 索引结构兼容。
- DSH 涉及 `plugins/service-bridge/src/knowledge-client.ts`、`plugins/service-bridge/src/knowledge.ts`、`plugins/service-bridge/test/knowledge-upload-client.test.mjs`、`plugins/service-bridge/test/managed-backend.test.mjs`、`plugins/memory-tools/src/client.ts`、`plugins/memory-tools/src/index.ts` 和 `plugins/memory-tools/test/tools.test.mjs`，路径均相对于 `experiments/dsh-local`。
- 资料版本意图细化新增 `plugins/memory-tools/test/knowledge-source-scope.test.mjs`，并修改同一插件的 `src/knowledge-source-scope.ts`。
- 评测涉及 `experiments/dsh-local/evals/knowledge-plugin-ab.mjs`、同目录的 `knowledge-plugin-ab.test.mjs`、`evals/replay_knowledge_version_scope.py`、`evals/replay_knowledge_short_queries.py`、`evals/replay_knowledge_scoped_queries.py`、`evals/score_asterism_rag.py`、`evals/test_score_asterism_rag.py`。逐题结果和人工判读见各步链接。
- 第 73–75 步的离线评测工具是 `evals/replay_knowledge_keyword_rank.py`、`evals/replay_knowledge_fts.py`、`evals/replay_knowledge_rank_controls.py` 与 `evals/test_replay_knowledge_keyword_rank.py`，另有 `evals/cases/asterism-knowledge-ranking-mixed-notes.json`。实验索引和数据库都是临时文件。
- 第 76–79 步修改 `backend/app/database.py`、`backend/app/services/knowledge_keyword_search.py`、`backend/tests/test_knowledge_retrieval_baseline.py` 和 DSH 插件 `plugins/memory-tools/src/client.ts`、`plugins/memory-tools/test/tools.test.mjs`。新增 `evals/verify_knowledge_keyword_ranking.py` 和 `evals/knowledge_prior_keyword_app.py`。`evals/compare_knowledge_retrieval.py` 增加与正式工具一致的语言提示参数。`evals/knowledge_keyword_live.py`、`evals/replay_knowledge_keyword_rank.py`、`evals/replay_knowledge_fts.py` 和 `evals/replay_knowledge_rank_controls.py` 显式使用旧排序，便于复现之前的报告。实时对照使用 `experiments/dsh-local/evals/knowledge-plugin-ab.mjs` 和 `experiments/dsh-local/evals/knowledge-plugin-ab.test.mjs`。新增的逐步报告和人工判读见第 76–80 步链接。
- 第 81 步新增 `experiments/dsh-local/evals/knowledge-final-reply-retry.mjs` 和对应的 `.test.mjs`。这两个文件用于隔离验证，正式插件的补答接入需依据本步结果评估。
- 使用说明与记录涉及 `docs/Asterism_Knowledge文档库.md`、`docs/Asterism_RAG正式题集与预算对照_2026-11-16.md` 和本日志。真实测试使用临时库与冻结的公开资料。没有变更 Architecture Baseline、安装依赖或写入用户的知识库。
