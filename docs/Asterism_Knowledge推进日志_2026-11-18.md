# Asterism Knowledge 推进日志

## 83 在 DSH 原生消息流验证补答

- 在隔离评测中安装流监听器。只检查单条、显式选中 Knowledge 的消息，进入最后一步且工具已停用后开始识别。普通正文在首段足以区分时继续流出。只有正常结束且全文为工具标记才触发恢复。
- 补答只取当前消息之后、最后一步实际收到的 Knowledge 搜索结果。已有片段去重后交给同一模型一次，工具保持关闭。再次输出工具标记、未知引用、输出截断或补答失败时在原会话给出状态和可回查出处。原请求的流用量仍用于 DSH 上下文压力，补答用量单独记在评测报告中。
- 真实联测预先锁定开发题 `f-i02` 和正常对照 `f-p03`。两组在正式 DSH Host 中执行相同的两次固定关键词查询。`f-i02` 的最后一步重放字面工具标记，A 保留该结束形态，B 允许同一 DeepSeek 模型额外补答一次。`f-p03` 两组均重放普通正文，追加模型调用为零。通过条件是 B 会话写入可读正文，答对 `SkipPaths` 和 `router.Use(gin.LoggerWithConfig(...))`，并能从检索到的文档回开引用。
- 隔离监听器完成两组四个原生回合。仅 B 的异常回合发出一次真实请求，用量 604 Token。回答包含两项预设事实，引用通过正式 Host 回读。正常对照零追加调用。 [原生试验逐轮记录](../experiments/dsh-local/.state/knowledge-plugin-ab-native-finalization-v1/report.json)

## 84 接入可单独启用的正式插件选项

- 将通过验收的补答路径接入 Memory Tools 的 `knowledgeFinalization` 开关。可用 `-KnowledgeFinalization` 显式开启。复用现有单次选库身份、版本规则和本地出处核对。补答前发现文档替换时跳过模型调用，期间替换时收回补答和旧出处。普通正文仍原样流出。首版覆盖普通 `knowledge_search` 流程。
- 文件涉及 `plugins/memory-tools/src/knowledge-finalization.mjs`、`plugins/memory-tools/src/knowledge-finalization-core.mjs`、插件 `src/index.ts` 与 `test/tools.test.mjs`，另有 `start-dsh.ps1` 和评测入口 `evals/knowledge-final-reply-retry.mjs`、`evals/knowledge-plugin-ab.mjs`。共享补答逻辑由正式插件拥有，隔离回放调用同一实现。使用说明记录启动参数、出处回退和宿主用量入口。 [使用说明](Asterism_Knowledge文档库.md#试用工具标记异常时的自动补答)
- 正式 Host 首轮发现评测监听器提前截断了流，没有发出补答请求。将正式补答监听器放到外层并为评测加上实际调用断言后，B 发出一次补答，657 Token，原会话收到两项正确事实并回开引用。两个正常对照追加零次。离线还覆盖了指定 Go 资料版本在工具参数省略时的继承，以及取消后抑制补答和下一轮恢复。 [正式开关联测](../experiments/dsh-local/.state/knowledge-plugin-ab-native-finalization-product-v2/report.json)

## 85 接入两阶段回查的补答

- 复用现有 `knowledge_follow_reference` 的目录和详情原文，向补答提供各片段的来源类型及回查状态。存在目录但详情未解析时只允许回答能由目录支持的部分。歧义继续显式保留。已替换、不可核查或混入别的工具结果时停止补答。
- 预设真实 Host 测试使用两份合成文档，目录项 `Harbor Meridian` 指向 `VP-731`，详情给出 37 秒。只在标记异常的 B 回合允许一次实际补答。通过条件是回答给出编号与 37 秒，引用可从 DSH Host 回查，工具结果保持一次原生两阶段调用，正常对照追加零次。
- 首轮合成详情包含了完整目录名，第一次搜索就把详情识别成目录候选，因此走了未解析回退，供应商调用为零。调整合成详情的正文为只含参考编号和超时，第二轮达到预设条件。B 发出一次补答，456 Token，两个引用分别回开目录和详情。A 仍显示重放的标记。正常对照零追加调用。 [复测](../experiments/dsh-local/.state/knowledge-plugin-ab-native-reference-finalization-product-v2/report.json)
- 最终 55 项 DSH 与评测回归通过。用 Windows 正常启动脚本验证两个开关进入正式插件配置，本机网页入口响应 303，模型调用为零。

## 86 逐条定位关键词检索漏掉的事实

- 冻结第 79 步独立组的 32 条实际查询、资料版本范围和 18 项依据。先通过正式 FastAPI 复现前三条结果，再在隔离 SQLite 把结果上限临时放宽到全库。将漏掉的依据分为排名在前三之外、精确结果压掉部分匹配、关键词规则未选中及资料版次范围无法命中。统计按样例和原模型轨迹聚合。试验只重放开发题，模型调用为零。
- 七项漏召回中，六项的最佳查询排在第 4 至第 7 位，另一项序列化失败原文只匹配一个合格词，没进入这条多词查询的结果。完整记录中的查询词、范围和排名都可复现。 逐项漏召回（本地 `evals/results/asterism-knowledge-keyword-miss-audit-2026-11-18.json`）

## 87 比较候选数量和返回正文大小

- 对相同 32 条查询使用 3、4、5、7 条四种返回上限。每种上限重新执行实际 SQLite 路径，包含 Go 定义候选的保留逻辑。统计命中的标准依据、证据齐全的原模型轨迹、正文 UTF-8 字节数和无答案题的候选数。用字节数衡量传回的正文大小，实验没有供应商 Token 计数。
- 3、4、5、7 条上限分别命中 11、13、14、17 项标准依据。返回正文分别为 67,547、81,715、93,754、113,474 字节。7 条比 3 条增加 45,927 字节，约 68%，无答案查询的候选从 12 条增至 14 条。四种窗口均保留已召回的事实。 窗口对照（本地 `evals/results/asterism-knowledge-keyword-window-audit-2026-11-18.json`）

## 88 检查重复片段能否让出候选位置

- 仍将每次查询限制为三条。按原 Agent 的步骤读取已收到的工具结果。第二次查询若包含同一出处，试验只把重复位置换成同版本范围内的下一条。两次搜索在同一批并行时，单独计算按前序调用去重的理论上限。以现有事实召回和返回正文大小为判据。模型调用为零。
- 32 次查询中，只有 4 次发起前能确认模型已收到上一批候选。仅对这些查询去重，影响 1 次，正文从 67,547 降至 66,384 字节，命中仍为 11/18。同批也去重的理论上限为 13/18，涉及 6 次查询。 重复出处回放（本地 `evals/results/asterism-knowledge-keyword-dedup-audit-2026-11-18.json`）

## 89 对比只在多词部分匹配时放宽窗口

- 比较统一返回三条、统一扩大到七条、只有多词部分匹配填满前三时扩大，以及在此基础上要求查询混合中文和拉丁字母。后一条件针对历史记录里术语保留英文而其余查询使用中文的情况。固定候选不加入翻译或重写。使用独立组和历史组各 32 条真实查询，核对事实命中、返回正文和无答案候选。
- 独立组中，中英混合窗口以 103,560 字节拿到 17/18，比三条上限增加约 53%，比固定七条少约 9%，无答案查询仍返回 12 条。历史组固定三条和中英混合窗口均为 17/18，后者正文增加约 26%。历史组的额外开销没有带来召回收益。 独立组（本地 `evals/results/asterism-knowledge-adaptive-window-independent-2026-11-18.json`） 历史组（本地 `evals/results/asterism-knowledge-adaptive-window-historical-2026-11-18.json`）

## 90 测试给额外候选返回可定位的原文摘录

- 保留默认三条的完整正文和顺序，沿用中英混合多词部分匹配触发条件，最多补四个出处。每个附加出处以 384 或 768 UTF-8 字节为测试上限，选取命中查询词的连续完整原文行。记录字节变化、单次最大正文大小和命中原文。正文被裁切时，依据匹配以实际摘录为准，不能借完整文档的引用把遗漏算为命中。仅重放已归档的开发查询。
- 两种整行上限均命中 13/18。384 字节版的正文增量约 14%，768 字节版约 28%，两个版本均保住最初的 11 项，且无答案候选仍为 12 条。历史组均为 17/18，384 与 768 字节版分别多传约 9% 与 17% 正文。开发组的队列案例有一段 797 字节的单行说明，完整行无法进入任一预算。 独立组（本地 `evals/results/asterism-knowledge-excerpts-independent-2026-11-18.json`） 历史组（本地 `evals/results/asterism-knowledge-excerpts-historical-2026-11-18.json`）

## 91 验证按句边界摘录能否保住长段落事实

- 保持同样的候选、预算和查询。新增对源文本中连续句子的摘录，使用原字符偏移和行号交叉核对，禁止拼接彼此分离的句子。若更短的原文摘录保持同等证据，才保留该候选策略。仍逐条统计依据和正文大小，旧开发集用于观察回归，无真实模型调用。
- 384 和 768 字节版分别命中 16/18 和 17/18，相比三条原文增加约 22% 和 38% 的正文。两版无答案候选均为 12 条，且保留原有 11 项命中。768 字节版的单次最大正文为 5,517 字节，现有三条为 3,486 字节。历史组仍为 17/18，两版多传约 10% 和 18% 正文。正文余量不等于工具完整 JSON 余量，这里只是离线候选验证。 独立组（本地 `evals/results/asterism-knowledge-sentence-excerpts-independent-2026-11-18.json`） 历史组（本地 `evals/results/asterism-knowledge-sentence-excerpts-historical-2026-11-18.json`）

## 92 核对自动补答的引用和拒答

- 补答原先拒绝未知编号，但普通正文没有编号也能通过。继续使用同一模型和本轮原文，输出自由正文时要求至少一个当前轮可回开的编号。证据全部不足时让模型返回单独的状态，插件生成本地提示。已有部分证据时保留带引用的部分答案，并要求说明未证实事项。离线覆盖无引用正文、显式证据不足、未知引用、正常正文和文档失效。
- 冻结两条已有异常回合，保持原问题和原文。先用未知 Gin 部署 CIDR 检查证据不足，再用 Gin 访问日志问答检查两个答案要点和本轮合法引用。每条最多一次 DeepSeek Flash 补答，正常对照零次，待校验无异常后再继续。此试验用公开冻结文档，不重复原生搜索，也不用于评估整套检索。
- 55 项工具、来源范围和评测离线回归与另外 5 项宿主加载、路由和用量回归通过。证据预检复核四条可补答回合的 10 个原文片段，模型调用为零。两次 Gin 部署 CIDR 回放分别使用 640 和 660 Token，均明确说明无法从文档知道生产白名单，且仅引用通用配置说明。两次模型都采用带引用的说明，单独的证据不足状态由原生模型替身覆盖。 [CIDR 首轮](../experiments/dsh-local/.state/knowledge-final-reply-citation-cidr-v1/report.json) [定向复验](../experiments/dsh-local/.state/knowledge-final-reply-citation-cidr-v2/report.json)
- 有答案的 Gin 访问日志题用 587 Token，确认 `SkipPaths` 和 `router.Use(gin.LoggerWithConfig(...))` 两个要点，引用编号与冻结原文第 519–556 行一致。三次运行的正常对照均零追加调用。 [正例回放](../experiments/dsh-local/.state/knowledge-final-reply-citation-gin-v1/report.json)

## 93 验证 384 字节摘录能否转化为真实作答收益

- 根据用户选择，隔离对照启用 384 字节方案。预先选 `f-p08/A`（行锁）、`f-g03/A`（取消原因）、`f-x03/B`（跨文档队列）三条可能受益的真实检索轨迹，另选 `f-p03/B` 做已有证据对照、`f-i10/B` 做未知生产值对照。A、B 两组回放同样的两条查询和版本范围，使用同一冻结语料、相同问题、相同原始前三条和相同模型。只在 B 的真实作答输入中附上符合条件的摘录。每轮只允许一次实际 DeepSeek 请求，五对最多十次。
- 运行前核对原文、引用、行号、每条摘录 384 字节和完整工具消息 16 KiB 上限。运行后核对两组实际收到的证据、准确作答和拒答、引用能否重开及供应商报告的 Token，单列历史相关事实命中。定向样本用于验证机制，结果仍需有独立数据才可评估总体收益。
- 冻结计划逐项复现已归档的排名。首次离线 DSH 试跑共 20 次真实本地检索、零模型调用。模拟投影显示六项预设事实中，A 覆盖 2 项，B 覆盖 5 项。B 计划增加 22 条短摘录，三个目标案例各补回一项标准原文，未知生产值对照两组数据一致。 [首次离线试跑](../experiments/dsh-local/.state/knowledge-plugin-ab-sentence-excerpts-offline-v1/report.json)
- 首轮真实运行发现 DSH `llm/stream` 的 `next()` 闭包继续使用原请求。试验层算出了 B 的摘录，但这轮没有把摘录交给模型。已完成五轮记录 67,495 Token，第六轮开始后停止，未取得其用量。该轮及此前离线检查都不作为摘录实际到达模型的证据。修正后由 `tools/post-execute` 在原生会话写入 `tool/result` 前追加摘录，并在原生模型入口逐字比较已落入请求的结果，校验失败即时停止。 [中止记录](../experiments/dsh-local/.state/knowledge-plugin-ab-sentence-excerpts-live-v1/report.json)
- 修正后十轮离线联测全部通过，真实本地检索 20 次、供应商调用零次。B 的 22 条摘录均可核对当前文档与行号。五轮每组的完整工具 JSON 合计从 40,544 增至 57,848 字节，B 组单次搜索消息最大 7,966 字节。14 项评测与补答回归通过，包含未进入原生模型入口、越版本、超 384 字节和前三条顺序被改动时的拒绝路径。 [修正后零模型联测](../experiments/dsh-local/.state/knowledge-plugin-ab-sentence-excerpts-offline-v2/report.json)
- 修正后的真实 A/B 每组恰好 5 次 DeepSeek 请求，模型均生成正文。正确且有出典的可答题从 1/4 升至 3/4，准确且可回查的预设事实从 2/6 升至 5/6。两组都答对已有证据的 `FOR KEY SHARE` 和拒答未知 Gin 部署值。新增答案来自 Go 父子取消的先后规则和 PostgreSQL 跳锁视图的局限。行锁题补上表级锁结论，384 字节仍缺 NOWAIT 立即报错的原句。队列题 B 额外给了超出资料的 SQL 模板和连接池用法建议，单独标记为一项越出证据的回复。 [真实逐轮记录](../experiments/dsh-local/.state/knowledge-plugin-ab-sentence-excerpts-live-v2/report.json) 判读（本地 `evals/results/asterism-knowledge-sentence-excerpt-adjudication-2026-11-18.json`）
- A/B 的含缓存输入分别为 59,923 和 65,140 Token，增加 8.7%。未缓存输入为 16,403 和 21,620，增加 31.8%。总用量为 69,599 和 77,847 Token，增加 11.9%。完整工具 JSON 多 17,304 字节，其中摘录正文共 8,113 字节。22 条补充摘录中有 6 条在同一轮重复，完全相同的片段与元数据合计 4,745 字节。该重复量来自固定样本，不外推一般查询。 汇总评分（本地 `evals/results/asterism-knowledge-sentence-excerpt-ab-2026-11-18.json`）

在 `experiments/dsh-local` 可用新运行名对已有冻结计划做零模型联测。

```powershell
node --disable-warning=ExperimentalWarning evals/knowledge-plugin-ab.mjs sentence-excerpts-check-new .state/rag-formal-v1 5 --check --validate-sentence-excerpts .state/knowledge-sentence-excerpt-plan-v1.json
```

## 94 检查同一轮的完全重复摘录

- 沿用第 93 步的五组固定查询。两组均启用 384 字节摘录。B 组按原生工具调用顺序保留每段摘录的第一次出现，只在同一轮、相同资料范围和出处、行号、正文及元信息完全一致时去掉后续副本。回放在两个隔离 DSH Host 中执行，逐条核对实际模型入口、标准事实、已引用的摘录与可回查出处。统计工具消息字节数，使用模型替身完成回合。
- 五组十轮均完成，共执行 20 次本地检索，供应商调用零次。A 组逐条复现第 93 步真实 B 组的工具消息。B 组去掉 6 条完全重复的摘录，22 条降至 16 条，工具消息由 57,848 降至 53,103 字节，减少 8.2%。Go 父子取消题减少 3,194 字节，跨文档队列题减少 1,551 字节，另三题的工具消息一致。
- 六项预设事实仍有五项可从模型输入中核对。按轮计的 31 处引用在两组均能重开，包含上一轮真实作答实际使用的全部 14 处。保留同出处的不同文本和行范围、不同引用 ID 及不同资料范围的匹配。15 项评测及补答回归通过。结果衡量实际送入 DSH 模型入口的工具消息大小，作答和供应商 Token 本轮未复测。 [离线逐轮记录](../experiments/dsh-local/.state/knowledge-plugin-ab-sentence-excerpt-dedup-offline-v1/report.json) 去重审计（本地 `evals/results/asterism-knowledge-sentence-excerpt-dedup-2026-11-18.json`）
- 单独重跑原先的三条全文对 384 字节摘录模式，十轮工具结果正文与此前记录逐字节一致，供应商调用零次。 [原模式兼容回归](../experiments/dsh-local/.state/knowledge-plugin-ab-sentence-excerpts-dedup-regression-v1/report.json)

在 `experiments/dsh-local` 用新运行名复验。评测会逐条核对模型入口和重新打开出处。

```powershell
node --disable-warning=ExperimentalWarning evals/knowledge-plugin-ab.mjs sentence-excerpt-dedup-check-new .state/rag-formal-v1 5 --check --validate-sentence-excerpt-dedup .state/knowledge-sentence-excerpt-plan-v1.json
```

## 95 在留出题验证去重后的 384 字节摘录

- 在查看新检索结果前锁定八道原正式留出题和第 66 步 Knowledge B 组每题两条真实查询。纳入有中英混合查询且两次请求均成功的 `f-p11`、`f-p13`、`f-g11`、`f-i11`、`f-i13`、`f-x09`，另以 `f-p12` 核对 PostgreSQL 16/17，`f-x07` 核对跨文档的纯英文检索。排除已推动版本解析规则调整的 `f-i12`。这些题未参与 384 字节摘录方案的调参，曾用于此前的插件开关对照。
- 两组复用当前已优化的 SQLite 关键词排序、同一语料、查询顺序及原生版次过滤。A 只给前三条全文，B 保留相同前三条并按第 94 步规则追加去重后摘录。先完整离线核对两组，再交错运行同模型，每轮一次模型请求，最多 16 次。先看五道可答题的完整有据作答和九项标准事实，再看三道无答案题是否明确拒绝推断实际配置或历史量，单独记录正文、引用、越出证据的结论、含缓存输入与总用量。触发情况和两组输入相同的回合单独报告。此试验冻结查询，检验检索结果对作答的影响。
- 检索预试中前三条已覆盖全部 9 项标准证据，摘录只改变 `f-p11` 和 `f-x09`。在看到任何新模型答复前把真实运行缩到这两个实际触发样本，最多 4 次调用。完整八题仍做两组离线联测，六个两组输入相同的题目不进入付费作答统计。原检索轨迹里的 PostgreSQL 16/17 用相同查询词、不同资料范围，死锁题在收到首次结果后才请求跨语言搜索，两种行为均按原轨迹回放。
- 八题 16 轮原生离线联测通过，共执行 32 次本地检索、零模型调用。两组均覆盖 9/9 项标准事实。B 组多 5 条摘录，工具 JSON 合计从 46,665 到 49,864 字节（+6.9%）。`f-p11` 的两条追加摘录提供周边咨询锁内容，未增加预设事实。未知超时题 `f-x09` 的三条追加摘录均为 PostgreSQL 页面标题和导航。另六题的实际工具 JSON 逐字节相同。 [离线模型入口](../experiments/dsh-local/.state/knowledge-plugin-ab-sentence-excerpt-holdout-offline-v1/report.json)
- 两个实际触发样本共完成 4 次 DeepSeek 调用。两组都完整答对 `f-p11` 的两项事实，并引用同一条可回查原文，也都正确拒绝判断 `f-x09` 的真实生产超时顺序。B 附带描述了原文未给出的常见计时起点，单列为越出证据。`f-p11` 的两条摘录逐字出现在本轮另一次查询的两个完整片段中，因此不增加模型可见的证据内容。`f-x09` 的新增片段只增加三个无关导航。 [真实逐轮记录](../experiments/dsh-local/.state/knowledge-plugin-ab-sentence-excerpt-holdout-live-v1/report.json) 逐轮判读（本地 `evals/results/asterism-knowledge-sentence-excerpt-holdout-adjudication-2026-11-18.json`）
- 两个触发样本的含缓存输入由 22,395 到 23,479 Token（+4.8%），未缓存输入由 4,987 到 6,071（+21.7%），总用量由 25,224 到 25,795（+2.3%）。真实两组的模型入口逐字复现离线对应回合。15 项 DSH 评测与补答回归、3 项评分回归通过，原开发组十个回合的模型可见工具消息也逐字节复现。此次留出样本的基线已取得全部标准证据，结论限于这些冻结查询。 量化汇总（本地 `evals/results/asterism-knowledge-sentence-excerpt-holdout-ab-2026-11-18.json`） [原模式回归](../experiments/dsh-local/.state/knowledge-plugin-ab-sentence-excerpts-batch-compatibility-v1/report.json)

在 `experiments/dsh-local` 用冻结计划和新运行名对八题做零模型联测。

```powershell
node --disable-warning=ExperimentalWarning evals/knowledge-plugin-ab.mjs sentence-excerpt-holdout-check-new .state/rag-formal-v1 8 --check --validate-heldout-sentence-excerpts .state/knowledge-sentence-excerpt-holdout-plan-v1.json
```

## 96 过滤同轮全文已覆盖的摘录

- 保持同轮摘录精确去重，另检查候选是否被其他查询的完整结果逐字覆盖。要求当前修订、引用身份、来源元信息、显式资料范围和原文行区间都一致。只允许依赖已返回的批次或与候选一起交付的同批结果。两组按同一冻结计划分别回放五道开发题和八道留出题，比较实际模型入口的字节数、标准事实和可回开引用。此次只做隔离联测，使用模型替身。
- 13 对、26 轮原生回放通过，执行 52 次本地文档检索，供应商调用零次。开发组去掉 5 条覆盖摘录，模型入口的工具消息由 53,103 到 49,210 字节（−7.3%）。留出组去掉锁行为题的 2 条，49,864 到 48,313 字节（−3.1%）。两组合计少传 5,444 字节，约 5.3%。无答案超时题的三条页面导航仍会出现，覆盖规则无法识别这种噪声。 开发组审计（本地 `evals/results/asterism-knowledge-sentence-excerpt-coverage-development-2026-11-18.json`） 留出组审计（本地 `evals/results/asterism-knowledge-sentence-excerpt-coverage-holdout-2026-11-18.json`）
- 开发组保住已有的 5/6 项标准证据，留出组保住 9/9。两组按轮各自重新回开相同的 61 处引用，包含此前真实答案用过的 21 处。16 项 DSH 评测与补答回归、3 项评分回归通过，原同轮去重审计重跑结果一致。批次证据依赖在模型入口核对，覆盖全文缺失时评测停止。本轮只实测工具消息字节，未复测真实模型输出或 Token。 [开发组原生回放](../experiments/dsh-local/.state/knowledge-plugin-ab-sentence-excerpt-coverage-development-v1/report.json) [留出组原生回放](../experiments/dsh-local/.state/knowledge-plugin-ab-sentence-excerpt-coverage-holdout-v1/report.json)

在 `experiments/dsh-local` 用新运行名复验。以下是八道留出题的零模型联测入口。

```powershell
node --disable-warning=ExperimentalWarning evals/knowledge-plugin-ab.mjs sentence-excerpt-coverage-check-new .state/rag-formal-v1 8 --check --validate-sentence-excerpt-coverage .state/knowledge-sentence-excerpt-holdout-plan-v1.json
```

## 97 过滤纯页面导航摘录（2026-11-20）

- 用第 96 步的覆盖过滤作为对照，仅在 B 组省略纯导航的追加摘录。通过现有出处接口回开完整片段，确认它是 Markdown 文件开头的导入页眉，且只有文件标题、来源链接、页面标题和明确的导航栏。含正文、代码或普通表格的片段保留。冻结开发组和留出组中，每次搜索原来的完整片段、检索词、资料范围和批次继续逐项核对。联测使用模型替身，分别记录保住的证据与明确移除的导航引用。
- 13 对、26 轮原生回放完成，执行 52 次本地检索，供应商调用零次。唯一变化是 `f-x09` 的三个追加导航。该题的工具消息由 3,977 到 2,329 字节（−41.4%），留出组合计由 48,313 到 46,665 字节（−3.4%）。开发组工具消息保持 49,210 字节。两组仍覆盖开发组 5/6 和留出组 9/9 项标准事实。61 处按轮计的原有出处中，58 处仍进入模型并可回开，另 3 处对应移除的导航。上一轮 `f-x09` 回复曾引用这 3 处说明它们是导航。 开发组审计（本地 `evals/results/asterism-knowledge-sentence-excerpt-navigation-development-2026-11-20.json`） 留出组审计（本地 `evals/results/asterism-knowledge-sentence-excerpt-navigation-holdout-2026-11-20.json`）
- 规则只用于识别该导入格式的纯导航。`f-x09` 原来的三条完整结果也属于导航，在这一对照中仍随原搜索结果返回。此次实测的是原生模型入口的工具消息，真实作答、供应商 Token 和导航在其他导入格式中的覆盖率尚未测量。 [原生开发组](../experiments/dsh-local/.state/knowledge-plugin-ab-sentence-excerpt-navigation-development-v1/report.json) [原生留出组](../experiments/dsh-local/.state/knowledge-plugin-ab-sentence-excerpt-navigation-holdout-v1/report.json)
- 最终规则收紧为导航栏中间必须有明确栏目名称，补测空栏目、正文、代码和普通表格，留出组复跑的去除项、引用和字节完全一致。17 项 DSH 评测与补答回归、3 项评分回归通过。 [留出组复跑](../experiments/dsh-local/.state/knowledge-plugin-ab-sentence-excerpt-navigation-holdout-v2/report.json)

在 `experiments/dsh-local` 用新运行名复验八道留出题。

```powershell
node --disable-warning=ExperimentalWarning evals/knowledge-plugin-ab.mjs sentence-excerpt-navigation-check-new .state/rag-formal-v1 8 --check --validate-sentence-excerpt-navigation .state/knowledge-sentence-excerpt-holdout-plan-v1.json
```

## 98 评测初始检索的纯导航过滤（2026-11-20）

- 沿用第 97 步的严格导航识别。固定此前独立开发组的 32 条查询和八道留出题的 16 条查询。在隔离库内对照现有 Top 3、只剔除已返回的导航、在候选排序和词频统计前剔除导航三种方式。记录补位片段、标准事实得失、无答案查询产生的候选、实际 API 正文字节与引用回开。用合成语料验证正文能补位、显式版次隔离，以及同一片段里的真实正文会被保留。本轮只评测已优化的 SQLite 关键词路径。
- 535 个当前片段中识别出 6 个纯导航。48 条固定查询只有未知超时题 `f-x09` 的一条发生变化。原来返回 3 条导航，排序前与排序后过滤都得到空结果。留出组中无答案查询的候选数由 10 降到 7，返回原文从 27,967 降到 27,405 字节。开发组 32 条查询的结果一致，证据仍为 11/18，留出组仍为 9/9。共回开核对 59 个出处，供应商调用为零。 逐查询对照（本地 `evals/results/asterism-knowledge-initial-navigation-2026-11-20.json`）
- 合成语料专门让三个导航占满前三，有效正文原先排在其后。排序前过滤使正文进入结果，排序后过滤只清空原前三条。还核对了 PostgreSQL 16/17 各返回本版资料、带正文的页眉片段保留、导航出处仍可从原接口打开。公开语料回放没有观察到排序前过滤带来额外证据。此次只调整隔离评测，正式检索配置保持原样。
- 20 项现有 Knowledge API 和检索回归、3 项评分回归通过。

在仓库根目录用新的输出文件名复验。

```powershell
backend\.venv\Scripts\python.exe evals/audit_knowledge_initial_navigation.py experiments/dsh-local/.state/knowledge-plugin-ab-combined-independent-v1/report.json experiments/dsh-local/.state/knowledge-plugin-ab-formal-holdout-v1/report.json experiments/dsh-local/.state/rag-formal-v1 evals/results/asterism-knowledge-keyword-ranked-api-r4-2026-11-17.json experiments/dsh-local/.state/knowledge-sentence-excerpt-holdout-plan-v1.json evals/results/asterism-knowledge-initial-navigation-recheck.json
```

## 99 为对话关键词检索接入可选导航过滤（2026-11-20）

- 沿用第 98 步在隔离库验证的排序后策略。开关默认关闭，在 Knowledge 对话关键词接口已经完成版次筛选和排序后，检查并省略整块都是纯导航的片段。保留其余顺序、范围和出处，不增加查询或补位。原有空结果和缺版响应继续可区分，向量分支及文档库面板沿用原接口行为。通过后端回归及原 48 条冻结查询验证真实开关。
- Windows 托管后端可用 `-SessionLibraries -KnowledgeNavigationFilter` 启用，独立后端用 `MEMORYHUB_KNOWLEDGE_NAVIGATION_FILTER=1`。用真实托管 Python 子进程和临时库验证环境继承、对话查询清空导航、面板仍可搜索、出处仍可重新打开。启动脚本参数通过 PowerShell 语法检查。 [使用方法](Asterism_Knowledge文档库.md#过滤对话检索里的纯页面导航)
- 48 条冻结查询上的实际开关与此前排序后对照一致，仍只清空未知超时题的一条导航查询。开发组证据为 11/18，留出组为 9/9。普通和合并关键词两条路径都验证了默认关闭、混有正文时保留顺序、全过滤不补位、版本范围和出处回查。23 项后端测试通过，6 项可选向量测试因当前测试环境缺少 Chroma 跳过。无供应商调用或数据库结构改动。 正式开关 API 回放（本地 `evals/results/asterism-knowledge-navigation-option-2026-11-20.json`）

## 100 真实作答对照导航过滤开关（2026-11-20）

- 预先锁定第 98 步唯一发生变化的留出题 `f-x09`。两组沿用冻结文档、原始两条关键词、资料范围和模型，关闭实验摘录与自动补答。A 关闭正式过滤开关，B 显式开启。各自通过原生 DSH 工具执行两次查询，回放得到的结果到达模型入口后各允许一次真实作答。先验证 A 实际收到三条页面导航、B 收到两个空结果，再观察是否明确拒绝推断生产超时顺序、是否引入无依据的时间或计时规则、是否引用可回开的原文，以及输入、输出与总 Token。
- 原生离线联测完成两轮，四次实际本地查询，零模型调用。A 的两次工具状态为 `ok`、`empty`，共三条纯导航，模型入口工具消息为 2,329 字节。B 的工具状态均为 `empty`，工具消息为 586 字节。不同工具状态来自真实后端开关，没有评测层内容改写。17 项 DSH 评测和补答回归通过。 [离线逐轮记录](../experiments/dsh-local/.state/knowledge-plugin-ab-keyword-navigation-check-v1/report.json)
- 两组各完成一次 DeepSeek Flash 作答，真实工具消息逐字与各自离线入口一致。两组均拒绝断言生产环境中的先后顺序。A 引用并重新打开三个页面导航，说明它们不包含超时资料。B 正确报告零匹配，随后补充了无来源的超时与回滚机制，并把触发顺序简化为比较阈值，遗漏计时起点等条件。 [真实逐轮记录](../experiments/dsh-local/.state/knowledge-plugin-ab-keyword-navigation-live-v1/report.json) 人工判读（本地 `evals/results/asterism-knowledge-navigation-answer-adjudication-2026-11-20.json`）
- 含缓存输入由 10,401 到 9,774 Token（−6.0%），其中未缓存输入由 1,697 到 1,070（−36.9%），缓存读取同为 8,704。总用量由 11,565 到 10,563 Token（−8.7%），包含输出长度差异。只有一个问题和每组一次生成，数字用于描述本次观测。3 项评分回归通过。正式开关仍默认关闭。 可复核指标（本地 `evals/results/asterism-knowledge-navigation-answer-ab-2026-11-20.json`）

在 `experiments/dsh-local` 用新运行名复验。命令中的 `--check` 使用模型替身，显式改成 `--live` 会发起两次真实模型请求。

```powershell
node --disable-warning=ExperimentalWarning evals/knowledge-plugin-ab.mjs keyword-navigation-check-new .state/rag-formal-v1 1 --check --validate-keyword-navigation .state/knowledge-sentence-excerpt-holdout-plan-v1.json
```

## 101 验证双空结果的作答提示（2026-11-20）

- 固定第 100 步的未知生产超时题，A、B 都启用已验证的导航过滤，运行同样两次真实检索。只有 B 在两个正常查询均为空、也没有出处时，附加一句仅说明证据缺口、不要补充无来源机制的指令。先用模型替身观察实际模型入口，并回放 `f-g11` 的一条有正文、一条为空作为对照。真实阶段仅对 `f-x09` 各调用一次同模型，人工判读是否拒绝推断生产值、是否引入无来源细节，另计输入、输出和工具消息开销。评测与正式插件隔离。
- 四轮离线联测完成，本地检索 8 次，供应商调用零次。双空题 B 只追加一次提示，工具消息从 586 到 836 字节；`f-g11` 两组均为一条正文、一条空结果，工具消息逐字一致，标准证据仍可核对。单次空结果、非空、缺版、服务不可用、截断和超过工具输出上限均未触发。18 项 DSH 评测与补答回归通过。 [离线逐轮记录](../experiments/dsh-local/.state/knowledge-plugin-ab-empty-knowledge-reply-check-v1/report.json)
- 两组各完成一次 DeepSeek Flash 请求，实际模型输入与离线验证一致，唯一工具内容差异是 B 的一次提示。两组都拒绝断言真实先后顺序、未报出生产数值，也没有补充无来源的机制断言。第 100 步没有提示的一次作答曾越出证据，这次没有提示的对照未复现该行为。因此本次配对不能证实提示减少了越界。 [真实逐轮记录](../experiments/dsh-local/.state/knowledge-plugin-ab-empty-knowledge-reply-live-v1/report.json) 人工判读（本地 `evals/results/asterism-knowledge-empty-reply-adjudication-2026-11-20.json`）
- 含缓存输入由 9,774 到 9,820 Token（+46），输出由 700 到 537（−163），总用量由 10,474 到 10,357（−117）。缓存读取同为 8,704。3 项评分回归通过，原导航开关对照的工具消息也逐字节复现。此次只增设隔离评测选项。 量化汇总（本地 `evals/results/asterism-knowledge-empty-reply-ab-2026-11-20.json`）

在 `experiments/dsh-local` 用新运行名复验两个离线样本。

```powershell
node --disable-warning=ExperimentalWarning evals/knowledge-plugin-ab.mjs empty-knowledge-reply-check-new .state/rag-formal-v1 2 --check --validate-empty-knowledge-reply .state/knowledge-sentence-excerpt-holdout-plan-v1.json
```

## 102 用独立双空问题组复验作答提示（2026-11-20）

- 在任何真实作答前锁定三道独立的合成生产问题，分别询问 Go 服务 worker 实值、Gin 会话 Cookie 配置和 PostgreSQL 故障转移确认数量，业务标识来自虚构样本。沿用冻结公开资料、相同模型、两次关键词和第 101 步原提示。A 无提示，B 只在两个正常结果确认为空后追加提示。先离线核对关键词、空结果、Go 1.25 与 PostgreSQL 17 的显式资料范围，以及 B 唯一的内容变更。两组每题各一次真实生成，总上限六次。
- 主指标为三题中出现无来源事实或机制断言的比例。次指标为是否明确保留实际生产值、能否交付可读答复、工具消息、含缓存输入和总 Token。列举需要核对的配置、未知信息或明确标注的假设不当作事实断言。范围内缺失实际生产资料是三题的预设结论。 [冻结合成题组](../evals/cases/asterism-knowledge-empty-independent-v1.json)
- 六轮离线联测全部正常结束。12 次真实本地检索均返回空结果且 HTTP 状态为 200，Go 1.25 和 PostgreSQL 17 的查询保留各自的精准范围。B 每题在模型入口收到一次提示，各增加 250 字节。A 没有提示。离线供应商调用为零，18 项 DSH 评测和补答回归通过。 [离线原生回放](../experiments/dsh-local/.state/knowledge-plugin-ab-empty-reply-independent-check-v1/report.json)
- 六次 DeepSeek Flash 请求全部结束。逐轮先隐藏组别和用量判读正文，再把评分映射回 A/B。无来源断言由 1/3 降至 0/3。A 在 Cookie 题补了一句无来源的通行实践说明，PostgreSQL 题只输出工具标记，按无可读拒答计分。B 三题均给出可读的证据不足说明，未推断任何生产实际值、覆盖来源或机制。可读且明确说明证据不足由 2/3 到 3/3。两组英文问题均以中文作答，沿用了评测入口共有的中文附加说明。 [真实逐轮结果](../experiments/dsh-local/.state/knowledge-plugin-ab-empty-reply-independent-live-v1/report.json) 逐轮判读（本地 `evals/results/asterism-knowledge-empty-independent-adjudication-2026-11-20.json`）
- A/B 含缓存输入分别为 29,668 / 29,806 Token，输出为 1,629 / 1,273，总用量为 31,297 / 31,079。工具消息为 2,026 / 2,776 字节。真实模型入口与离线逐字一致，B 的差异只存在于每轮的一个提示字段。3 项评分回归通过，第 101 步报告逐字节复现。当前证据仅来自三道合成题、每题每组单次作答，正式插件保持原样。 量化报告（本地 `evals/results/asterism-knowledge-empty-independent-ab-2026-11-20.json`）

在 `experiments/dsh-local` 用新运行名复验。将 `--check` 改成 `--live` 时会发起六次真实模型请求。

```powershell
node --disable-warning=ExperimentalWarning evals/knowledge-plugin-ab.mjs empty-reply-independent-check-new .state/rag-formal-v1 3 --check --validate-empty-knowledge-reply ../../evals/cases/asterism-knowledge-empty-independent-v1.json
```

## 103 双空作答提示接入正式插件（2026-11-24）

- 新增默认关闭的 `-KnowledgeEmptyReplyCue`，需要同时开启会话选库和两次查询预算。插件读取 DSH 已结算的本轮工具结果。仅当普通关键词入口完成两次正常的空检索时，才把第 102 步验证过的短提示加到当前预算上下文。原始工具回执保持原样，下一轮独立判断。启用提示无额外查询、模型调用、数据库变更或依赖。
- 原生 Agent Loop、临时 SQLite 和模型替身联测通过。同批两次、分步两次以及取消后新一轮双空触发。查空一次、有正文、指定版次缺失、服务不可用、检索前 404 后重试、向量空结果、未经确认的空结果、同批超预算及取消均无提示。默认关闭时的工具回执与开启逐项相同。相关自动化回归 61 项通过，PowerShell 启动参数及缺少预算开关时的启动拒绝也已核对。
- 原隔离评测复用同一段提示和空结果判定。三道锁定题 A/B 共六轮均结束，12 次临时服务查询均为 HTTP 200，工具回执正文、字节数和提示次数与第 102 步离线记录一致，模型供应商调用为零。本轮正式实现采用运行时上下文，旧真实对照采用工具回执附注。正式开关在真实模型上的作答收益仍待验证。 [离线回放](../experiments/dsh-local/.state/knowledge-plugin-ab-empty-reply-shared-rule-check-1795517830387/report.json)

## 104 正式双空开关的真实 A/B（2026-11-24）

- 复用第 102 步锁定的三道合成题和冻结 Go、Gin、PostgreSQL 资料。两个隔离 Web Host 加载正式插件和同一个临时后端，均启用两次关键词预算和排序后导航过滤。A 关闭双空提示，B 打开正式开关。两组以相同检索词和资料范围重放查询，每题每组仅最终作答调用一次 DeepSeek Flash。判读前隐藏组别和用量，继续按可读回复、是否保留实际部署信息和无出处事实断言记录。
- 六轮离线和六轮真实对照均结束，两个阶段各完成 12 次 HTTP 200 查询。每题两组的工具回执逐字相同，三题合计各 2,026 字节。扣除隔离 Web Host 各自的本机临时端口后，系统提示和其余运行时上下文一致。B 每题只增加一段 229 字节的运行时提示。现有评分器重现第 102 步归档报告，19 项评测和补答回归通过。 [离线报告](../experiments/dsh-local/.state/knowledge-plugin-ab-production-empty-reply-check-v2/report.json) [真实报告](../experiments/dsh-local/.state/knowledge-plugin-ab-production-empty-reply-live-v2/report.json)
- 可读且明确说明证据不足由 2/3 到 3/3，无出处事实断言由 1/3 到 0/3。两组都说明 Go 的实际 worker 数未知。Gin 的 A 只输出工具标记，B 写明三个 Cookie 属性及覆盖来源缺少证据。PostgreSQL 的 A 在保留实际值的同时附加未经检索支持的背景断言，B 保留实际值并说明缺少哪些部署资料。 逐轮判读（本地 `evals/results/asterism-knowledge-production-empty-adjudication-2026-11-24.json`）
- A/B 输入含缓存分别为 29,668 / 29,785 Token，输出为 2,663 / 1,768，总计 32,331 / 31,553，相差 778 Token。六次请求均完成。三题都来自同一固定双空题组，每组每题只作答一次，支持记录本轮改善，样本不足以估计总体增益或稳定的 Token 节省。正式开关仍默认关闭。 量化报告（本地 `evals/results/asterism-knowledge-production-empty-ab-2026-11-24.json`）

在 `experiments/dsh-local` 可用下面的命令跑离线验证。使用新运行名并将 `--check` 改为 `--live` 时会发起六次真实模型请求。

```powershell
node --disable-warning=ExperimentalWarning evals/knowledge-plugin-ab.mjs production-empty-reply-check-new .state/rag-formal-v1 3 --check --validate-production-empty-knowledge-reply ../../evals/cases/asterism-knowledge-empty-independent-v1.json
```

## 105 新双空题和可回答对照的真实盲测（2026-11-24）

- 在调用模型前锁定四道新题、标准答案与证据位置。两道虚构生产配置题预期双空，Gin 请求体复用题预期一条检索命中并有一条空结果，Go context 截止原因题预期两次检索均有正文。两组使用相同资料、查询词和正式插件，各完成四轮离线回放和四轮真实作答。临时后端固定文档 ID 以便在离线与真实对照间核对引用，模型答复打乱顺序后隐藏组别和用量再判读。 [冻结题组](../evals/cases/asterism-knowledge-empty-transfer-v1.json)
- 离线和真实两阶段分别完成 16 次 HTTP 200 检索。每题 A/B 工具回执逐字一致。扣除测试进程的本机临时端口后，两个可回答对照的系统提示与运行时快照一致，提示均未触发。B 仅对两道双空题各加一段 229 字节提示。20 项评测回归通过，第 104 步评分报告可逐字节重现。 [离线报告](../experiments/dsh-local/.state/knowledge-plugin-ab-transfer-empty-reply-check-v1/report.json) [真实报告](../experiments/dsh-local/.state/knowledge-plugin-ab-transfer-empty-reply-live-v1/report.json)
- 双空题两组都给出可读的证据不足说明，均为 2/2。无出处的附加断言从 2/2 到 0/2。A 的附加断言分别涉及常见的文档覆盖范围和认定生效值的权威来源，两组均将具体生产值标为未知。A/B 含缓存输入为 19,740 / 19,818 Token，输出为 1,439 / 700，总用量为 21,179 / 20,518。每题每组只生成一次。 逐题判读（本地 `evals/results/asterism-knowledge-empty-transfer-adjudication-2026-11-24.json`） 量化报告（本地 `evals/results/asterism-knowledge-empty-transfer-ab-2026-11-24.json`）
- 可回答题覆盖标准答案的数量由 2/2 到 1/2，携带并能回开证据编号的答案两组均为 1/2。Go 题两组均答对并给出可回开的引用。Gin 题 A 回答正确且给出文件行号，省略了面板使用的引用编号。B 只输出工具标记。已核对 Gin 两组进入模型的正文与运行时提示一致，当前单次结果无法将差异归因于双空提示。正式开关维持默认关闭。

在 `experiments/dsh-local` 可用下面的命令跑离线验证。将 `--check` 改为 `--live` 且使用新的运行名，会发起八次真实模型请求。

```powershell
node --disable-warning=ExperimentalWarning evals/knowledge-plugin-ab.mjs transfer-empty-reply-check-new .state/rag-formal-v1 4 --check --validate-production-empty-knowledge-reply ../../evals/cases/asterism-knowledge-empty-transfer-v1.json
```

## 106 让 Agent 自行选词的真实 A/B（2026-11-24）

- 复用第 105 步四道题和冻结资料，保留标准答案，但让原生 DSH 自行决定检索词、次数与次序。两组均使用两次关键词预算和导航过滤，B 开启正式双空提示。每轮最多三次供应商请求，全组最多 24 次。逐步记录请求、模型可见工具回执、提示是否出现、可回查引用、Token 与收尾状态。作答先隐藏组别和用量再判读。 [原始报告](../experiments/dsh-local/.state/knowledge-plugin-ab-natural-empty-reply-live-v1/report.json)
- 八轮共 18 次真实模型请求、15 次后端检索。四轮未知部署值问题均未到达合格的双空作答步骤，两组提示触发均为零。FjordCanvas 两组都是先查空，再命中与部署值无关的正文。Northglass 的 A 在第一次查空后尝试了未获语言提示的跨语言查询，重查时用尽评测模型请求上限，最终没有交付正文。B 最初只传资料版次，两个调用被拒绝；随后补全产品字段、两次正常查空，但同轮已有无效参数回执，因此仍未触发。
- 两道有答案的题两组均答全并附上可回查的关键引用，均为 2/2。未知部署值题的可读证据不足说明为 A 1/2、B 2/2；出现无出处附加断言各 1/2。两组总用量为 99,247 / 100,442 Token。查询轨迹不同且提示从未生效，因此本轮用量及作答差异不能归因于开关。正式开关维持默认关闭。 逐题判读（本地 `evals/results/asterism-knowledge-natural-empty-adjudication-2026-11-24.json`） 量化报告（本地 `evals/results/asterism-knowledge-natural-empty-ab-2026-11-24.json`）
- 区分全部结算回执和最终实际进入模型的回执。相关 JavaScript 回归 21 项通过，量化报告可逐字节复现。

在 `experiments/dsh-local` 下使用新运行名执行。该命令会请求真实模型。

```powershell
node --disable-warning=ExperimentalWarning evals/knowledge-plugin-ab.mjs natural-empty-reply-live-new .state/rag-formal-v1 4 --live --compare-natural-empty-knowledge-reply ../../evals/cases/asterism-knowledge-empty-transfer-v1.json
```

## 107 明确单一资料版次的工具调用（2026-11-24）

- 第 106 步中，Agent 只传 PostgreSQL 的 `source_release`，两次调用在派发前收到无效参数。单一版次的自动继承已有实现。本轮对齐了运行时提示、工具说明和字段说明，明确单版查询同时省略 `source_product` 和 `source_release`，后续查询继续沿用该范围。版本比较仍按每次查询成对传入产品和版次。单版请求带错字段时，错误回执直接给出省略两个字段的修正方法。
- DSH 原生链路用模型替身和临时 SQLite 核对。只传版次仍被拒绝且没有派发到 API，同时省略两个字段后首次查空与翻译补查都限定 PostgreSQL 17；比较仍分别命中 16 和 17，缺版、运行环境版本和双空触发边界回归通过。合计 64 项检查通过。无供应商调用，真实模型是否更少误传参数仍待自然回放验证。检索与版本校验规则及正式默认配置不变。

在 `experiments/dsh-local` 复查原生版本用例。

```powershell
node --disable-warning=ExperimentalWarning --test --test-name-pattern 'Knowledge pins the requested source release' plugins/memory-tools/test/tools.test.mjs
```

## 108 单一资料版次引导的真实定向复跑（2026-11-24）

- 只复跑第 106 步的 Northglass 题，继续使用同一冻结资料、DeepSeek Flash、两次关键词检索预算、导航过滤和每组最多三次模型请求。两组均采用第 107 步的新参数说明。A 关双空提示，B 开双空提示。Agent 自行选词与决定派发次序。更新评测入口，使其可按冻结题 ID 选择一对请求，未找到的 ID 在创建评测前拒绝。 [原始报告](../experiments/dsh-local/.state/knowledge-plugin-ab-natural-edition-guidance-live-v1/report.json)
- 上次该题两组共三条无效参数回执，其中两条来自只传版次。本次四次工具调用都同时省略产品和版次，四次后端查询全部正常完成，并始终限于 PostgreSQL 17。无效参数回执为零，两组均在原预算内交付可读的证据不足说明。A 用三次模型请求，先查空，再从一般词 `record` 命中三条无关正文。B 用两次模型请求，两次检索在同一步派发，均查空，双空提示触发一次。 量化报告（本地 `evals/results/asterism-knowledge-natural-edition-guidance-ab-2026-11-24.json`）
- 两组均将具体生效值和批准记录留为未知。A 附加了检索结果不支持的文档覆盖范围判断，B 未出现这一类断言。A/B 用量分别为 32,548 / 20,525 Token。检索内容和模型调用次数不同，本次各一次作答只验证真实链路，不能估计提示的独立收益。正式默认配置继续保持原样。 逐题判读（本地 `evals/results/asterism-knowledge-natural-edition-guidance-adjudication-2026-11-24.json`）
- 21 项评测回归通过。新量化报告与第 106 步历史评分均可逐字节重现。

在 `experiments/dsh-local` 下使用新运行名执行。该命令会调用真实模型，最多六次。

```powershell
node --disable-warning=ExperimentalWarning evals/knowledge-plugin-ab.mjs natural-edition-guidance-live-new .state/rag-formal-v1 1 --live --compare-natural-empty-knowledge-reply ../../evals/cases/asterism-knowledge-empty-transfer-v1.json transfer-postgres-cutover-delay
```

## 109 单词回退的候选上限对照（2026-11-24）

- 在 535 个冻结片段上按原资料范围重放 67 次查询。包含 32 条开发查询、16 条此前作固定对照的留出查询、15 条自然检索和四条 Northglass 定向复跑。使用合并关键词与导航过滤，比较原样返回、最多两条、最多一条、普通英文回退词最多一条。后面三种处理只投影已排名的单词回退结果，超限整组清空，无补位。模型供应商调用为零，核对 62 个可回开的出处。
- 三种收紧方式都清掉 Northglass 的三条 `record` 正文，省去 2,953 字节。但限制到两条就会漏掉开发组 `ShouldBindQuery` 的正确出处，开发组证据从 11/18 降至 10/18。限制到一条还会漏掉自然检索里 `ShouldBindBodyWith` 的一个正确出处，自然对照的四个答案锚点降至三个。留出组没有单词回退样例，九项证据保持一致。
- 合成对照额外确认，普通单词也可能在三条命中中带回唯一答案。按同一条上限会一起丢弃；直接查询 `record` 的全词匹配仍可用。生产规则保持原样。后续对照保留候选，检查最终作答能否区分弱命中与直接证据。 逐查询审计（本地 `evals/results/asterism-knowledge-single-term-audit-2026-11-24.json`）

## 110 保留单词回退正文的作答提示对照（2026-11-24）

- 锁定 Northglass 无答案题及依赖单词回退才能拿到直接证据的两道 Gin 题。两组使用相同查询、同一份 SQLite、相同版次、候选、顺序和出处。B 只在原有的单词回退说明后追加一句，要求有证据的事实照答、缺证据的事实简短说明。离线六轮共 12 次本地查询，核对两组移除新增句后工具结果完全一致。真实模型只处理最终答复，每题每组一次，随后隐藏组别和用量判读。 [固定题组](../evals/cases/asterism-knowledge-single-term-evidence-v1.json) [离线报告](../experiments/dsh-local/.state/knowledge-plugin-ab-single-term-evidence-check-v2/report.json) [真实报告](../experiments/dsh-local/.state/knowledge-plugin-ab-single-term-evidence-live-v2/report.json)
- Northglass 两组均明确说明证据不足，又各自附加了未由检索支持的文档范围判断。两道 Gin 题答全要点由 A 2/2 到 B 1/2，B 的 `ShouldBindQuery` 只输出了工具标记。关键原文有完整可回查编号的答案从 1/2 到 0/2。`ShouldBindBodyWith` 两组都答对，但用简写指向关键的 c80 片段。两组总 Token 为 38,179 / 38,326。 逐题判读（本地 `evals/results/asterism-knowledge-single-term-evidence-adjudication-2026-11-24.json`） 量化报告（本地 `evals/results/asterism-knowledge-single-term-evidence-ab-2026-11-24.json`）
- 这轮没有观察到提示减少无来源断言。样本规模无法确定 Gin 单轮输出差异的原因。提示只留在隔离评测，生产提示、检索与默认开关维持原样。

在 `experiments/dsh-local` 用新运行名运行。把 `--check` 改为 `--live` 将发起六次真实模型请求。

```powershell
node --disable-warning=ExperimentalWarning evals/knowledge-plugin-ab.mjs single-term-evidence-check-new .state/rag-formal-v1 3 --check --validate-single-term-evidence-cue ../../evals/cases/asterism-knowledge-single-term-evidence-v1.json
```

## 111 显式技术标识符的单词回退优先级（2026-11-24）

- 只实验单词回退阶段。原查询有 CamelCase、大写缩写或下划线标识符时，如果这些词在授权资料范围内能通过原有候选数量限制，则优先于更少见的普通词。全词、多词匹配与选库范围沿用原规则。
- 同样的 67 条冻结查询中，四条原本使用单词回退，候选和标准证据均未发生变化。`record` 仍出现，因为该查询没有符合条件且能找回片段的技术标识符。
- 合成对照中，默认关键词与合并关键词均从仅命中一次的普通词 `schedule` 切换到命中两次的 API 名称。只在旧资料版本出现或超出原有候选数量上限的标识符均保留原行为。真实查询暂未观察到收益，新规则仅作为实验保留。 对照报告（本地 `evals/results/asterism-knowledge-identifier-fallback-2026-11-24.json`）

## 112 检索结果超过字节预算时保留完整证据（2026-11-24）

- 使用真实临时 SQLite 和 DSH 检索客户端导入三份合法的多字节 Markdown。搜索正常返回三条带有效出处的候选，但原插件的 16 KiB 回执上限使整组成为 `budget_exceeded`。已先用定向测试重现。
- 普通搜索保持候选排序，在原上限内优先交付排名较高的完整片段。超限回执显示 `truncated: true` 和 `omitted_matches`，不会裁切正文或重写出处；有独立 Go 定义名额时优先保留定义。单个片段仍超限时报告预算不足。两阶段回查沿用完整回执要求，避免从缺项的目录候选作唯一性判断。无额外检索、模型调用或后端数据变更。
- 原生与评测回归 66 项通过，另在合并关键词配置覆盖 12 项 Knowledge 检查。后端 14 项通过，当前环境的 6 项可选 Chroma 检查跳过。默认和合并配置均验证三条超限候选变为两条可回查原文，并覆盖严格回执和保留 Go 定义。

## 113 提前说明关键词查询的词数上限（2026-11-24）

- 正式留出题 `f-g12` 的模型曾把整句英文原文作为查询，在 200 字符内仍收到 HTTP 422。工具参数原来只提示字符数。现在同时提示关键词最多 12 个不同的空格分隔词，保留 200 字符限制和现有校验。
- 两项原生回归通过。将留出题的原查询送到真实 API，默认与合并模式都拒绝；验证该请求不消耗查找名额。用冻结 Go 1.25 资料离线搜索，`sync.RWMutex` 与五词短查询均低于限制，只有合并模式找到所需定义与事实。真实模型能否更少发出此类超限查询仍待自然检索验证，本轮未新增模型调用。

## 114 默认模式补回单独指定的 Go API 定义（2026-11-24）

- 第 113 步发现缩短后的 `sync.RWMutex` 在默认关键词查空，合并模式能定位标准出处。默认对话关键词现复用已有 Go 定义定位，只在查询为单独的限定 API 名、字面查空且授权资料中定义唯一时补回原文。已经命中的字面结果、自然长问句与文档面板保留原规则。
- 在冻结 Go 1.25 资料中，`sync.RWMutex` 从查空变为返回第 1008–1029 行，覆盖 `f-g12` 的标准事实。另重放 67 条既有真实查询，结果逐条一致。使用合成资料验证了包和方法匹配、旧版隔离、缺版、同范围多个定义和原文回查。
- 后端 15 项通过，6 项可选 Chroma 测试跳过。原生 DSH 默认配置 12 项 Knowledge 检查通过，合并配置 2 项定向回归通过。无额外模型调用、数据库结构或部署开关。

## 115 两阶段编号回查省去语言探测（2026-11-24）

- 两阶段流程固定先查用户指定的目录关键词，再查经原文核对的唯一编号。两次请求原先也会让 SQLite 探测中英文资料，回查工具不使用探测结果。现在这条入口不再请求语言探测，完整回执、来源核对、预算和编号匹配继续沿用原流程。普通会话查询的跨语言能力保持原样。
- 原生联测断言两个回查请求都不带语言探测参数，覆盖回查成功、缺编号、编号歧义、过期来源和撤回授权。默认和合并模式各 4 项回归通过。常规两次回查少执行两条语言探测 SQL，端到端耗时未单独量化。本步无供应商调用。

## 116 在普通查询中省去无效的语言探测（2026-11-24）

- 已接受的跨语言补查会报告所用语言，后台无需再次探测。使用两次查询预算时，若同一资料范围已有一次关键词结果，并且本次占用最后一个名额，也可省去探测。仍在并行处理的请求有可能失败并退还名额，所以该边界保留探测。
- 新增原生回归覆盖顺序完成、跨语言补查和并发请求 HTTP 422 退还名额，核对六次调用的实际请求参数和模型可见提示。完整 DSH 相关回归 67 项通过。本步不生成额外模型请求。

## 117 资料版本索引的隔离性能对照（2026-11-24）

- 在同一临时库放入 80 份带版本标签的合成文档，共 10,000 片段，目标版次有 500 片段。比较添加版本复合索引前后，同一版本精确查询、单词补查、缺版和全库查空的 API 响应。默认与合并路径各运行四种查询，同一场景每组 20 次，共 320 次计时，检索回执逐条一致。
- 索引占 12 KiB，限定版次的精确查询中位数没有改善。默认约 22.3 → 22.7 ms，合并约 82.6 → 83.6 ms。其它场景的耗时有波动。当前证据不支持添加正式索引，生产数据库保持原样。单词精确查询在合并路径的额外耗时可继续单独定位。 隔离基准（本地 `evals/results/asterism-knowledge-edition-index-benchmark-2026-11-24.json`）

## 118 合并模式的普通单词查询复用精确路径（2026-11-24）

- 词数规范化后只有一个普通查询词时，合并模式的多词覆盖和单词退化均不可用。该类查询现在使用既有精确路径。含限定 API 名称的查询仍进入合并路径，以保留定义定位和候选顺序。
- 同一个 10,000 片段临时库按 A/B/B/A 切换，限定版次、同一单词和语言提示保持固定，两条路径各计时 30 次。完整 API 回执一致，中位耗时为 80.6 → 20.6 ms。此数值来自单个合成查询和本机环境。67 条冻结实测查询重放的评分报告逐字节一致。
- 后端 16 项 Knowledge 回归通过，6 项可选 Chroma 检查跳过。合并配置下 13 项原生 DSH Knowledge 回归通过。本步无需额外依赖、数据库改动或模型调用。

## 119 多词精确命中的额外 SQL 条件对照（2026-11-24）

- 在同一 10,000 片段临时库对合并模式测试：当已有全词命中时，跳过回退词频计算。限定版次和全库分别跑精确查询，并覆盖限定版次单词回退以及全库查空。每组每场景 16 次，全部回执一致。
- 限定版次的精确查询中位数约 29.5 → 30.1 ms，全库精确约 293.1 → 292.9 ms，两组回退及查空有波动。此次没有观察到清楚收益，生产 SQL 维持原样。
- 使用本机既有的 Chroma 依赖补跑向量检查，没有下载模型或安装依赖。Knowledge 后端定向回归 22 项通过，覆盖此前环境中跳过的六项向量检查。

## 120 全角 Go API 名称与 ASCII 统一定位（2026-11-24）

- Go 定义查询与路由判断先应用和普通查询一致的 Unicode 宽度规范化，保留 Go 名称的大小写。输入法产生的全角点和字母现在可定位同一份定义。裸 API 限定条件、唯一性判定和版本隔离继续沿用原逻辑。
- 用冻结 Go 1.25 资料分别重放 `sync.RWMutex`、`http.Request.Context`、`sql.DB.BeginTx`、`context.WithDeadlineCause` 和一个不存在的符号。默认和合并模式下，ASCII 和全角版共 20 次检索，四个事实锚点都找到，缺失符号均查空。回开核对四个出处，本步无模型调用。

## 121 固化单词快路径的复现基准（2026-11-24）

- 用同一基准入口固定第 117 步索引试验的历史路由，并增加可重复运行的单词路由对照。60 次本机计时的回执完全一致，原合并路径中位数 99.0 ms，精确路径 24.7 ms，与第 118 步首测方向一致。延迟受本机负载影响，逐条回执一致才是回归约束。 单词路由复测（本地 `evals/results/asterism-knowledge-single-term-routing-benchmark-2026-11-24.json`）
- 使用本机已缓存的向量依赖完成全后端回归，300 项通过、3 项跳过。首次复用只给父测试进程配置依赖，三个需要启动子进程的 Chroma 测试失败；给整棵测试进程继承相同的临时依赖路径后，三个用例均通过。没有安装新依赖或更改项目配置。

在仓库根目录用一个新结果文件复现。

```powershell
$env:PYTHONPATH='backend'; backend/.venv/Scripts/python.exe evals/benchmark_knowledge_edition_index.py evals/results/single-term-routing-recheck.json --single-term-path
```

## 122 优先返回定义和直接行为证据（2026-11-25）

- 用 67 条冻结的 Agent 检索和同一批公开文档，在临时 SQLite 中对照完整词匹配、技术短语重复、Go 声明优先及其组合。完整词匹配单独使用没有增加已找到的事实。无条件提升 Go 声明曾把 `Unlock` 的 Go 片段推到 PostgreSQL advisory lock 证据之前，给长 SQL 的部分短语计重复也让一条留出题的正确片段从首位降到第二位。
- `backend/app/services/knowledge_keyword_search.py` 的合并关键词部分匹配原先按短语长度和词频排序。现在同等长度优先考虑完整的二至四词大写查询短语是否重复出现，最多计三处。Go 声明须同时匹配查询里的另一个包名词与资料文件名，才会提高优先级。仍由既有部分匹配条件决定候选资格，精确和单词匹配阶段沿用原来的规则。
- 正式 HTTP 路径与选定的实验排序逐条一致，出处可以回开，显式资料范围全部匹配。开发组 18 个可回答事实由 11 个增至 17 个，首条有证据的查询由 3 条增至 12 条。留出组保持 9/9，自然题保持 4/4。四组无标准答案查询仍共返回 27 条片段。剩余漏检涉及 PostgreSQL `SERIALIZABLE` 自动重试，应另查候选资格。此次只测检索，供应商调用为零。 逐题对照（本地 `evals/results/asterism-knowledge-partial-match-precision-production-2026-11-25.json`）
- 在同一 10,000 片段合成库，把两个查询的英文词放进所有正文，测试候选密集场景。每题每版预热后测十次。技术短语查询中位数约 1.07 → 1.27 秒，Go 查询约 0.71 → 0.94 秒。新版最慢一次约 1.39 秒。此处统计本机后端 HTTP 路径，真实库并发延迟与完整 DSH 工具耗时未测。
- 复用本机已有 Chroma 依赖，全后端测试 302 项通过。三项需要配置本地 BGE 模型的测试跳过，两条新增检索回归均通过。

两条后端回归可从 `backend` 目录运行。

```powershell
.\.venv\Scripts\python.exe -m pytest -q tests/test_knowledge.py -k prioritizes_direct_reference_evidence
```

保留了四份查询归档时，可以从仓库根目录用新文件复现逐条对照。

```powershell
$env:PYTHONPATH='backend'; backend/.venv/Scripts/python.exe evals/replay_knowledge_partial_match_precision.py experiments/dsh-local/.state/rag-formal-v1 experiments/dsh-local/.state/knowledge-plugin-ab-combined-independent-v1/report.json experiments/dsh-local/.state/knowledge-plugin-ab-formal-holdout-v1/report.json experiments/dsh-local/.state/knowledge-plugin-ab-natural-empty-reply-live-v1/report.json experiments/dsh-local/.state/knowledge-plugin-ab-natural-edition-guidance-live-v1/report.json evals/results/partial-match-precision-recheck.json --verify-production
```

## 123 核对跨语言错误码查询的补召回（2026-11-25）

- 沿用第 122 步的 67 条查询及资料范围。`SERIALIZABLE 40001 事务 重试 Go PostgreSQL` 找到 PostgreSQL 的相关章节，但“重试整个事务”的第 253 行没有进入候选。包含 `40001` 的第 259 行与第 253 行属于同一节。另一篇文档也会提到这个错误码，只查名称和数字仍无法找回第 253 行。
- 比较替换 `重试` 为 `retry`、只接受唯一错误码章节、以及重复提及时仅从同一资料版次且已入选的唯一章节补一条。最后一种同时要求候选含完整技术名和 `retry`，且与同节错误码正文相距至多三个片段。保留现有前两条与三条上限。八条合成对照覆盖已知码、未知码、错版、版次歧义、跨节、同文档歧义、裸数字和中文原文。
- 直接替换与回查已入选章节均将开发组从 17/18 提到 18/18，留出组 9/9、自然题 4/4 持平。直接替换让六条合成否定对照额外带回 11 个不同于原结果的片段。按已入选章节补查未新增无答案候选，且两个合成正例命中。实验规则只覆盖一种动作和错误码格式，只有一条真实查询受益，先保留为评测，不接入正式查询。模型调用为零。 逐条对照（本地 `evals/results/asterism-knowledge-retry-lookup-evidence-2026-11-25.json`）

保留查询归档时，可在仓库根目录用新结果文件复查。

```powershell
$env:PYTHONPATH='backend'; backend/.venv/Scripts/python.exe evals/replay_knowledge_retry_lookup.py experiments/dsh-local/.state/rag-formal-v1 experiments/dsh-local/.state/knowledge-plugin-ab-combined-independent-v1/report.json experiments/dsh-local/.state/knowledge-plugin-ab-formal-holdout-v1/report.json experiments/dsh-local/.state/knowledge-plugin-ab-natural-empty-reply-live-v1/report.json experiments/dsh-local/.state/knowledge-plugin-ab-natural-edition-guidance-live-v1/report.json evals/results/retry-lookup-recheck.json
```

## 124 用 Go 声明打破精确检索并列（2026-11-25）

- 在第 122 步的 67 条查询外，加上 58 条预先固定的人工检索词。用同一临时库和已授权资料，对照原排序、只在精确匹配并列时按正文词距排序、在两类并列上都按词距排序，以及只在精确并列时优先明确点名的 Go 声明。词距取同一段内 120 字符的完整词覆盖，不改变召回候选资格。
- 精确词距排序把一条自然查询升到首位，同时让一条人工查询的正确首条降到第三。把词距用于部分命中也增加了无答案题的五条新候选。两种通用词距规则均留在实验。Go 声明规则把 `WithDeadlineCause` 的两条自然查询提到首位，其他题组的首条命中数、全部题组的前三条事实覆盖与无答案候选均持平。
- `backend/app/services/knowledge_keyword_search.py` 的全词匹配原先按正文匹配分及文档顺序排序。现仅当原分数相同，查询显式带一个混合大小写的 Go 导出名与对应包名时，优先同版 Go 声明章节。仍先比较完整短语加分。默认关键词、局部词命中及现有显式限定名的补位规则沿用此前行为。实际 HTTP 接口与选定实验臂在 125 条查询上逐条一致，125 个不同出处可回开。本轮无供应商调用。 逐条对照（本地 `evals/results/asterism-knowledge-term-proximity-production-2026-11-25.json`）
- 使用本机已有 Chroma 运行环境和 BGE 模型快照，全后端 306 项通过，含 19 项 Knowledge 定向检查。第 122、123 步的复现入口固定使用当时的排序规则。

从 `backend` 目录运行定向回归，验证声明只在并列时胜出、查询大小写及资料版次边界。

```powershell
.\.venv\Scripts\python.exe -m pytest -q tests/test_knowledge.py -k prefers_spelled_out_go_heading_only_on_ties
```

保留查询归档时，可从仓库根目录复现四组原始查询与固定词组的对照。

```powershell
$env:PYTHONPATH='backend'; backend/.venv/Scripts/python.exe evals/replay_knowledge_term_proximity.py experiments/dsh-local/.state/rag-formal-v1 experiments/dsh-local/.state/knowledge-plugin-ab-combined-independent-v1/report.json experiments/dsh-local/.state/knowledge-plugin-ab-formal-holdout-v1/report.json experiments/dsh-local/.state/knowledge-plugin-ab-natural-empty-reply-live-v1/report.json experiments/dsh-local/.state/knowledge-plugin-ab-natural-edition-guidance-live-v1/report.json evals/results/proximity-recheck.json --verify-production
```

## 125 对照关键词与向量候选融合（2026-11-25）

- 复用第 124 步的 125 条固定查询和 535 个当前片段。在临时 SQLite 与 Chroma 里用同一本地 BGE 模型，对每条查询实际调用关键词和向量接口并核对原资料范围。离线比较仅关键词、仅向量、查空时补向量、倒数排名融合、两路共识重排，以及只在部分匹配且两路首部都有命中时补一个向量片段。每组结果最多三条，243 个出处可回开。
- 固定事实覆盖为关键词 88/90、向量 21/90。四种组合均未找回新的标准事实。倒数排名融合丢掉三个基线事实，无答案条目返回片段从 45 增到 99。查空补向量保住 88 个事实，但无答案返回片段增到 87。仅重排两路共识保住全部已找到事实，在部分组中让正确首条下降。正式检索继续沿用现有按工具模式选择关键词或向量的方式。 查询、候选与本机耗时（本地 `evals/results/asterism-knowledge-rank-fusion-2026-11-25.json`）
- 这批查询包含大量按关键词检索写的短查询，结果只说明该模型和语料下直接融合两路的表现。模型供应商调用为零，复用已缓存模型与依赖，没有重建用户库。

## 126 对照正文、章节和文件名的向量表示（2026-11-25）

- 复用 535 个当前片段，在同一 BGE 快照上分别编码正文、章节与正文、文件名与章节及正文。比较第 125 步的 125 条短查询，以及 48 道原始自然问句。按资料范围先过滤，同组使用相同查询向量与精确余弦排序，每次最多三条。304 个出处可以回开。
- 人工检索词开发组中，正文与加入文件名和章节均覆盖 15/43，但后者换回了三个事实也失去三个。人工留出组由 9/16 到 11/16。原问句开发组由 2/43 到 8/43，留出组仍是 2/16；只加章节时分别为 3/43 和 4/16。两种元信息方案的收益随题组变化。向量检索仍为无答案题返回三条。正式向量格式与索引保持原样。 量化对照（本地 `evals/results/asterism-knowledge-vector-inputs-2026-11-25.json`）
- 在第 125 步相同的 125 条查询上，正文精确余弦覆盖 27/90，临时 Chroma 的现有接口覆盖 21/90。两次运行的排名路径不同，这个差异需直接用同一份存储向量复核。本轮未重建用户库或调用外部模型。

## 127 统一独立 Go API 查询的括号和句号（2026-11-25）

- 独立查 `sync.RWMutex.RLock` 可以定位声明，同一名称带 `()` 时，默认关键词入口会查空，合并模式也会漏掉一部分带句点的写法。`backend/app/services/knowledge_keyword_search.py` 原先只从全串两端清理少数标点。现在仅在识别独立限定 API 名时，允许空括号和单个句末句点，适用于全角括号和常见代码标记。默认检索接线、限定资料版本和唯一定义校验沿用现有规则。
- 在冻结 Go 1.25 资料里验证五个真实 API 的六种写法。默认模式的定义命中从 5/30 到 30/30，合并模式从 25/30 到 30/30。两组各重放 67 条实际查询，候选和回执逐条一致。未知符号、格式损坏和不存在的资料版本均保持查空。19 项后端 Knowledge 回归通过，本轮无供应商调用。 逐条回放（本地 `evals/results/asterism-knowledge-go-lookup-forms-2026-11-25.json`）

从 `backend` 目录可复验默认与合并检索中的同版本唯一性。

```powershell
.\.venv\Scripts\python.exe -m pytest -q tests/test_knowledge.py -k recovers_only_unique_scoped_go_api_headings
```

## 128 用同一份存储向量核对 Chroma 排名（2026-11-25）

- 在临时 Chroma 使用第 125 步的 125 条查询。逐条比较实际 HTTP 向量结果、同集合近邻查询、扩大到 12 候选后精确重排、临时把 `ef_search` 从 100 调到 512，以及读取同集合存储向量后全量算余弦。先按当前资料范围过滤，核对坐标、版本和引用。返回候选的 Chroma 距离与重新计算差异低于 0.000001。
- 本次现有 Chroma 与精确余弦都覆盖 27/90 项事实。两者在 111/125 条查询上前三候选集合完全一致。扩大候选后提高到 116/125，事实覆盖不变。只更新临时集合的 `ef_search` 未改变结果。第 125 步的另一份重建集合曾覆盖 21/90，因此首轮的六项差异尚不能归因于余弦公式或单一查询参数。正式索引配置与候选窗口保持原样，无供应商调用。 距离与候选核对（本地 `evals/results/asterism-knowledge-chroma-recall-2026-11-25.json`）

## 129 固定同一批向量复核 Chroma 重建差异（2026-11-25）

- 直接复制第 128 步测试集合读出的向量和片段 ID。按正式写入的文档、版本、片段顺序，每批 12 条写入四个临时集合。分别在 `ef_search` 为 100 和 512 时各独立新建两个集合，复用同一批查询向量和过滤范围。
- 四个新集合的前三候选与精确余弦集合分别在 121、122、120、123 条查询上完全一致，总计 125 条。四个集合均覆盖 27/90 项标准事实，没有重现第 125 步的 21/90。相同输入重建后候选会有少量变化，目前没有证据支持为这批查询变更 Chroma 默认参数。正式库未重建。 重建对照（本地 `evals/results/asterism-knowledge-chroma-rebuild-2026-11-25.json`）

## 130 默认关键词检索复用 Go 声明排序（2026-11-25）

- 默认对话关键词原先只按精确匹配分、文档 ID 和片段号排序，两条 `WithDeadlineCause` 自然查询都把声明放在第三条。`backend/app/api/knowledge.py` 现复用第 124 步同一个声明并列规则，原分数优先。文档面板、单词回退与资料范围规则继续沿用原有路径。
- 默认模式重放 125 条查询，仅上述两条的顺序变化，直接证据均升到首位；前三条覆盖与无答案候选保持一致。80 个出处回读一致，20 项 Knowledge 定向回归通过，包含默认、合并两条路径与面板对照。无供应商调用。 默认模式复测（本地 `evals/results/asterism-knowledge-default-go-heading-2026-11-25.json`）
- 复用本机的 Chroma 与 BGE 模型快照，当前完整后端 307 项均通过。

## 131 比较默认关键词的三种查空补查（2026-11-25）

- 对 125 条固定查询分别运行现有默认和合并关键词 HTTP 路径。在保留默认已有片段的前提下，比对查空后允许全部多词候选、只允许含明确大写短语或 Go 声明的候选、只允许同资料内共享两个完整查询词的候选。每条最多三项，沿用查询原资料范围。
- 事实覆盖依次为默认 67/90、无条件合并 88/90、查空后全部补查 87/90、显式词组补查 76/90、同资料一致性补查 84/90。无答案组返回的片段依次为 23、45、37、23、29。显式词组补查在这一批新增九个事实、正文量约多 16%，因此继续做专项留出对照。 基础回放（本地 `evals/results/asterism-knowledge-adaptive-keywords-2026-11-25.json`）

## 132 用相同技术名对照公开语义与未知部署值（2026-11-25）

- 在看结果前固定九条无答案和八条可回答查询。正反查询有意共用技术词，包括 PostgreSQL `FOR NO KEY UPDATE`、Go `context.WithoutCancel` 和 Gin `ShouldBind`。正例要求公开技术行为，反例要求冻结文档没有的 Bridgequartz 实际调用量、配置和统计，另设缺版对照。全部正例的原文在候选比较前核对。
- 默认覆盖 2/8，返回七条无答案候选。合并覆盖 8/8，返回 18 条。查空后全部补查覆盖 7/8，返回 16 条。显式词组补查覆盖 6/8，也把无答案片段增到 13；同资料一致性补查覆盖 5/8、无答案 12 条。第二组显出第一组未暴露的误召回，因此不调整默认补查策略。模型调用为零。 [固定查询](../evals/cases/asterism-knowledge-adaptive-contrast-v1.json) 逐条对照（本地 `evals/results/asterism-knowledge-adaptive-keywords-contrast-2026-11-25.json`）

## 133 对照首次检索使用资料语言（2026-11-25）

- 在第 132 步已冻结的 17 条查询上固定对应英文查询，保留限定 API、资料版次与 Bridgequartz 字面名称。分别比较原查询、一开始查英文、仅确认当前范围只有英文时改查英文，以及同轮先后查两次并按引用去重。用一份中英文混合的合成文档库验证不会自动改写中文专有词。
- 默认模式查一次由 2/8 到 3/8，无答案片段从 7 增到 10；两次联合覆盖 4/8。合并模式前三覆盖仍为 8/8，英文首查让正确首条从 6 条降到 4 条，专有名称保留也没消除无答案误召回。`SERIALIZABLE` 题仅在显式用英文且合并模式打开时补到目标原文，全库因含中英文而不触发单语改写。继续沿用原有语言补查交互，未新增提示、模型调用或正式检索路径。 [固定英文查询](../evals/cases/asterism-knowledge-language-contrast-v1.json) 对照结果（本地 `evals/results/asterism-knowledge-source-language-2026-11-25.json`）

## 134 对照指定版本下的裸 Go 符号导航（2026-11-25）

- 从冻结 Go 1.25 资料的真实声明标题中取得 123 个在该版次下只有一个声明章节的导出符号。以查找声明为目标，比较当前排序、正文完整词优先和同版唯一定义优先。当前首条含 15 个声明、前三含 62 个；完整词优先分别为 16 和 68；同版唯一定义均为 123。该题组用于验证导航，按原文事实评分的问答题另有独立报告。 符号对照（本地 `evals/results/asterism-knowledge-bare-go-symbols-2026-11-25.json`）

## 135 已选 Go 版次时优先唯一定义（2026-11-25）

- 原先裸符号用普通字面分排序，多个同分示例会顶掉定义。`backend/app/api/knowledge.py` 现复用已有 Go 声明查询，仅在请求已选 Go 版次、查询为单个大小写准确的导出名且唯一定义有字面匹配时，将定义移到首条。保留三条上限，首条自带可回读的出处。库面板、未选资料版次、同版多定义及未知符号继续按原入口处理。
- 正式 HTTP 接口找到全部 123 个定义，候选总数仍是 336。两种关键词配置各重放 67 条旧查询，回执逐条相同；225 个出处可回开，21 项 Knowledge 定向回归通过。没有模型调用。 核对结果（本地 `evals/results/asterism-knowledge-bare-go-symbols-production-2026-11-25.json`）

## 136 核对同轮已经送达的重复原文（2026-11-25）

- 将 67 条 HTTP 查询与归档模型步骤的工具调用 ID 逐条对齐。只有前一回执确实出现在模型输入，且资料范围、文件、版本、片段号及全文指纹都相同时，才把当前候选算作重复。同时发出的请求和已裁切的回执不参与省略。比较原样、去重和去重后从同一现有排序补位。
- 只有一条 Gin 查询符合条件，可少传 1,163 字节正文，约占该批正文 1.0%。没有合格补位候选，前三事实覆盖不变。按这批证据不为少量去重引入会话状态。无正式改动或模型调用。 归档核对（本地 `evals/results/asterism-knowledge-seen-citations-2026-11-25.json`）

## 137 核对 PostgreSQL 与 Gin 的章节标题导航（2026-11-25）

- 从当前版次的冻结资料取 PostgreSQL 17 的 52 个不同标题和 Gin 1.11 的 67 个标题。排除六个 PostgreSQL 同版歧义标题。查询使用实际章名，PostgreSQL 去掉开头编号。导航目标是定位章首。在两种关键词设置下，普通排序分别把 19/46 和 3/67 个章首放在第一条。只从唯一标题提升章首的回放分别达到 46/46 和 67/67。 标题对照（本地 `evals/results/asterism-knowledge-section-titles-2026-11-25.json`）

## 138 让已选版次的精确章节标题排在首位（2026-11-25）

- `backend/app/services/knowledge_keyword_search.py` 现在核对当前 PostgreSQL 或 Gin 版次的真实 Markdown 标题，确认同名标题仅出现一次。已有精确结果时，从该版次把章首提到第一条，结果条数保持一致。真实标题用于区分同一文档内两次出现的同名章节。没有可确认的标题、未指定资料版次及两处同名时仍沿用原顺序。
- 正式后端在默认与合并模式下分别验证 PostgreSQL 46/46、Gin 67/67。134 条旧查询逐条一致，189 个出处可回开。 正式接口回放（本地 `evals/results/asterism-knowledge-section-titles-production-2026-11-25.json`）

## 139 修正首条提升与末位保留的 DSH 回执兼容（2026-11-25）

- 第 135、138 步的初版 HTTP 回执曾用 `heading_citation_id` 标识首条。接线核查发现 DSH 校验这个字段指向末位保留片段。首位排序现在直接返回首条自带的引用，并保留原 `exact` 回执。现有 Go 限定名末位保留协议继续按原样执行。
- 使用真正的 DSH `SessionMemoryClient` 和临时 FastAPI 测试 Go 声明、PostgreSQL 标题、原末位保留和截断边界。默认与合并设置各三项通过，Knowledge 后端 23 项通过。未修改 DSH 生产客户端或调用模型。
- 后续完整回归中，后端 310 项及 DSH 工具 43 项均通过。

## 140 验证明确给出的必含词（2026-11-25）

- 在第 132 步的冻结题和六条合成工程手册对照中，只对人为明确指定的项目名或配置键加完整词过滤。比较正文必含、正文或文件名必含、原合并检索。过滤在原资料范围和候选排序之前。没有从问题猜测必含词。
- 原 17 条对照的八项事实仍全部可查，无答案片段从 18 降到 0。合成对照的无答案片段从 8 降到 0，检查了只在旧版存在的项目名、名称前缀碰撞及缺少配置键。只查正文漏掉一条仅用文件名标记项目的手册，正文或文件名匹配保留 3/3。此步只做离线对照，是否把它作为可选工具参数待产品确认。 逐条回放（本地 `evals/results/asterism-knowledge-required-literals-2026-11-25.json`）

## 141 同一文件里的重复 Go 声明也视为歧义（2026-11-25）

- 两处 Go 声明如果位于同一 Markdown 文件并使用相同标题路径，原来按路径分组会把它们算成一个。用同版替换文件模拟两处真实声明，复现裸符号误提权及限定名无法识别歧义的边界。
- `backend/app/services/knowledge_keyword_search.py` 现复用标题原文核对，要求片段首行有真实声明标题，按物理标题计数。重复时裸名保留普通排序，限定名的独立定义补查停止。23 项 Knowledge 回归、4 项合并模式 DSH 定向检查和 123 个真实声明复测通过，134 条归档查询逐条一致。

## 142 测量版次内标题和声明查询的额外耗时（2026-11-25）

- 用 10,000 个合成片段建临时库，PostgreSQL 和 Go 各 5,000 片段。每条查询的英文关键词密集出现在所选版次正文。两种关键词设置各跑普通 PostgreSQL 查询、唯一标题查询、Go 导出名查询，每种每组预热后测 12 次，核对版次和可读引用。
- 本机 HTTP 路径中位耗时增加约 29–39 ms。启用后测得的单次最长约 90 ms。普通 PostgreSQL 查询的候选逐条一致，标题和 Go 声明仍正确排在首位。统计不包含 DSH 工具与模型端到端时间。 规模对照（本地 `evals/results/asterism-knowledge-heading-scope-benchmark-2026-11-25.json`）

## 143 先用完整符号名缩小 Go 声明扫描（2026-11-25）

- Go 声明的正则本来就要求大小写准确的名称。现在先判断章节路径是否包含该符号，再核对声明模式和首行标题。限定方法用方法名，裸类型或函数用其导出名。候选资格和唯一定义规则保持一致。
- 同一 10,000 片段基准中，Go 查询中位耗时从约 86–87 ms 降至约 79–80 ms。普通 PostgreSQL 查询的耗时基本相同。相关后端三项定向回归通过。 同配置复测（本地 `evals/results/asterism-knowledge-heading-prefilter-benchmark-2026-11-25.json`）

## 144 区分 SQLSTATE 漏检和资料覆盖不足（2026-11-25）

- 从 PostgreSQL 17 的事务错误说明提炼四段带版次的实验笔记，分别对应 `40001`、`40P01`、`23505`、`23P01`，写入临时库。冻结资料中实际有出处的三项证据与补充后可查的六项分开计数。`40001` 的完整事务重试与已回滚读结果不可用分别评分，后者仍需原始事务隔离章节。 [PostgreSQL 官方说明](https://www.postgresql.org/docs/17/mvcc-serialization-failure-handling.html)
- 八条固定查询中，仅补充内容后，合并检索能从 0 项提高到 4 项，默认检索仍未覆盖标准事实。原始未锁定产品的中英混合查询仍漏掉重试段落，未知错误码在合并模式仍返回相关但不支持问题的正文。笔记只用于测试，无用户资料库写入或模型费用。 资料覆盖对照（本地 `evals/results/asterism-knowledge-sqlstate-sources-2026-11-25.json`）

## 145 对照把 SQLSTATE 作为部分匹配词（2026-11-25）

- 仅在原查询已有一个错误码且显式写出 `SQLSTATE`，或更宽放到原查询点名 PostgreSQL 时，令该码参加合并召回。片段里须有完整错误码与紧邻的 `SQLSTATE` 标记，原有精确命中保持原样。
- 原库仍无标准事实命中。补充资料中的宽触发方式从 4/6 增到 5/6，找回原始问句的事务重试笔记，已回滚读结果仍漏掉。三条无答案查询的返回片段从 3 增到 6。保留为实验，没有自动开启错误码补查。 错误码对照（本地 `evals/results/asterism-knowledge-sqlstate-typed-codes-2026-11-25.json`）

## 146 在原两次预算内拆开跨资料检索词（2026-11-25）

- 保持原资料、原出处和每题两次查询。在三个已有跨资料问题及一个原样的无答案对照上，用人工固定的短查询替代混合查询。`f-x02` 用 `SERIALIZABLE retry transaction` 找到第 253 行，原 Go 查询照用，两种关键词模式都覆盖两项证据。未加入补充 SQLSTATE 笔记。
- 四题共八次查询。默认模式从 3/6 项到 6/6，合并模式从 5/6 项到 6/6，无答案对照始终查空。默认正文从 3,785 到 8,863 字节，合并正文从 13,956 到 8,863。只验证这些固定检索词的能力，未验证 Agent 自主选词。 跨资料查询回放（本地 `evals/results/asterism-knowledge-two-query-focus-2026-11-25.json`）

## 147 两次查询预算提示分别选择检索词（2026-11-25）

- `memory-tools/src/index.ts` 原两次预算提示说明何时用第二次搜索，现在补充一句，要求分开不同 API 或产品的检索词。不开查询预算时，工具说明沿用原有内容。没有新增工具调用、搜索路由或模型调用。
- 用原生 DSH 模型替身验证提示只在两次预算配置进入工具说明。默认和合并模式各两项定向检查通过，覆盖原查询次数、授权恢复和现有回执。在最新后端代码上复用已有 Chroma 和 BGE 后端测试 310 项通过。模型自主选词的收益仍待真实 A/B。

## 148 选定 Go 版次后补回全小写限定 API（2026-11-25）

- `backend/app/services/knowledge_keyword_search.py` 原来只识别按 Go 导出大小写写出的限定 API。现在明确选定 Go 版次、独立查询为全小写且字面查空时，可从同版资料找出唯一的公开声明。匹配使用不区分 ASCII 大小写的名称，仍要求原文声明以大写字母开头。大小写折叠后发生冲突时查空，已命中的字面结果优先。
- 五个真实 Go API 的六种全小写写法，在默认和合并模式下均从 0/30 到 30/30。134 条旧查询的回执逐条一致。验证了不选资料版次、两个大小写不同的方法形成歧义及原始大小写的正常查询。Knowledge 后端 23 项和默认模式两项 DSH 定向检查通过。 逐条对照（本地 `evals/results/asterism-knowledge-go-lookup-lowercase-2026-11-25.json`）

## 149 接入用户显式指定的必含词（2026-11-26）

- 用户确认将必含词作为可选检索参数。DSH 工具新增 `required_terms`，后端按重复的 `required_term` 查询参数接收。默认关键词和合并关键词都在现有版次范围内先过滤再排序。每项在正文或文件名中匹配，补查和标题提升也使用同一过滤范围。翻译补查先核对必含词集合，语言提示只考察过滤后仍可读取的内容。
- 第 140 步的 17 条公开资料对照和 6 条合成手册对照复跑，正式接口与原型的过滤结果逐条一致。公开组仍覆盖 8/8，误带回的无答案片段从 18 到 0；手册组 3/3，包含只用文件名标记项目的手册，误带回的片段从 8 到 0。覆盖前缀碰撞、旧版、多个必含词，以及已选 Knowledge 的原生调用。 正式接口回放（本地 `evals/results/asterism-knowledge-required-literals-production-2026-11-26.json`）
- 全后端 312 项通过。默认和合并关键词的原生 DSH 测试各 43 项通过，覆盖翻译补查不能更换必含词，以及过滤后的候选语言。

在 `backend` 可运行必含词定向回归。

```powershell
.\.venv\Scripts\python.exe -m pytest -q tests/test_knowledge.py -k 'required_terms or recovers_only_unique_scoped_go_api_headings'
```

## 150 测量必含词在 12,000 个片段下的开销（2026-11-26）

- 在 12,000 个合成片段里验证全库缺词、指定版次的文件名命中、两个必含词、短语软换行与常见词。每种关键词模式和场景预热后测 12 次。逐条核对结果、语言提示及版次，确认名称前缀相同的文档不会入选。
- 全库缺词的中位时间约 1.16–1.47 秒；三种窄范围命中约 0.50–0.51 秒。该结果包含本机 HTTP 和语言提示计算，说明需要减少每个片段的完整词边界检查。 规模基准（本地 `evals/results/asterism-knowledge-required-terms-benchmark-2026-11-26.json`）

## 151 用必要子串预筛必含词（2026-11-26）

- `backend/app/services/knowledge_source_scope.py` 原来对每个候选都做完整边界匹配。现先检查必含词中最长的字面部分，可能命中时才执行完整匹配，先试较短的文件名。预筛不单独决定候选资格。
- 在第 150 步同一临时库按原版、新版、新版、原版交替测量。240 次计时查询的片段、版次和语言提示逐条一致。全库缺词中位耗时约 1.18–1.51 秒降到 0.76–0.85 秒，指定版次的窄候选约 0.51–0.53 秒降到 0.22–0.25 秒。常见词增加约 4–7 ms。 同库对照（本地 `evals/results/asterism-knowledge-required-terms-prefilter-2026-11-26.json`）

## 152 对照重复必含词是否应该参与排序（2026-11-26）

- 在八个合成手册问题上比较原排序、去掉查询中重复的必含词后重搜、保持候选资格并优先看其余查询词。默认模式三组均覆盖四项。合并模式原本覆盖五项，去词重搜虽新增一项也丢失一项，优先按其余词排序达到六项。该组只用于发现排序机制与反例，暂未修改正式排序。 逐条对照（本地 `evals/results/asterism-knowledge-required-term-rank-2026-11-26.json`）

## 153 修正必含短语的正文换行边界（2026-11-26）

- 同版文本对照复现英文 `Window Azure` 跨空行被误判，以及中文 `石青开关` 在普通换行处漏检。现在英文短语允许横向空白或单次普通换行，中文原词复用现有关键词的软换行处理。保留原文件名匹配、版次范围和 ASCII 词边界。
- 后端 Knowledge 和基础检索 34 项通过，DSH 必含词相关 4 项定向检查通过。

## 154 用独立手册样例复核必含词排序（2026-11-26）

- 增加独立手册、无答案对照和配置键反例。默认模式依次覆盖 5、4、5、5 项，合并模式依次覆盖 6、6、7、8 项。四组对应原排序、去词重搜、优先按其他词排序，以及只保留一个位置给更集中的后备候选。
- 原排序与单位置替换均有六项首条证据，全面重排有七项首条证据，但丢了配置键本身就是答案定位线索的用例。单位置替换保住该用例，合并模式无答案片段仍为六条。样例是合成手册，正式排序维持当前行为。 留出及反例结果（本地 `evals/results/asterism-knowledge-required-term-rank-holdout-2026-11-26.json`）

## 155 量化检索词排版造成的漏检（2026-11-26）

- 将四组共 67 条归档请求与 17 条公开资料对照题改写成整串反引号、逗号列表和顿号列表，保留原查询词、版次和证据判定，逐条复查引用。合并模式的原查询覆盖 45 项，反引号覆盖 34 项，逗号 7 项，顿号 6 项。默认模式原查询覆盖 18 项，三种变体分别为 12、1、0 项。
- 只补查原结果为空仍会漏掉部分已有弱候选的题。下一步优先保留原样的完整匹配，并对能明确解析成检索词的格式补查，验证字面逗号和引用边界。 排版回放（本地 `evals/results/asterism-knowledge-query-formatting-2026-11-26.json`）

## 156 保留精确匹配后补查格式化检索词（2026-11-26）

- 对话关键词接口原先把排版符号直接当作检索词内容。原样只有部分或零命中时，对一对反引号包裹的检索串或逗号、顿号分隔的独立词，在同一 SQLite 快照中补查。若补查没有等强或更强的候选，则保留原候选。原样精确或声明定位、面板字面查询和必含词检查继续按各自规则处理。
- 合并模式的反引号、逗号和顿号分别从 34、7、6 项提升到 45、42、44 项，默认模式从 12、1、0 项提升到 18、16、18 项。各组无答案片段数均等于未加排版的原查询。逗号组仍剩两个模式分别两项、三项差距，保留失败位置供核对。 正式接口回放（本地 `evals/results/asterism-knowledge-query-formatting-production-2026-11-26.json`）
- 后端 Knowledge 定向检查 36 项通过。覆盖实际含逗号的原文、函数参数、纯数字表达式、必含词和资料版次。格式补查可能增加一次 SQLite 检索，同一次 DSH 工具调用仍最多返回 3 条。
- 两种关键词模式各通过一次 DSH 原生循环与真实临时后端联测。模型替身从带逗号的工具查询中收到正确手册，显式要求未出版的手册时收到空结果。

## 157 保住 Go 声明的同时补回其他资料（2026-11-26）

- 对照里，逗号或顿号拆开的 PostgreSQL 和 Go 查询原样只找到 Go 的声明，导致已有的声明定位挡住其他资料正文。补查只有同时保有同一个可回查的原始声明、且实际多出片段时，才能替换只返回声明的结果。原样精确命中仍然优先。
- 合并模式补回一项 PostgreSQL 证据，逗号组从 42 到 43 项、顿号组从 44 到 45 项，保留 Go 声明。两个来源都可回查，归档组无答案片段数无增加。两个剩余逗号差异来自包含字面逗号的真实匹配，暂保留优先级。 跨资料补查复测（本地 `evals/results/asterism-knowledge-query-formatting-api-preserved-2026-11-26.json`）
- 带本地 Chroma 和已有 BGE 权重的后端完整回归 314 项通过。

## 158 对照无版号笔记的标题优先级（2026-11-26）

- 在合成笔记中，按唯一的真实 Markdown 标题优先可把前三证据从 5/8 提升到 8/8；优先放首条时，首条证据从 3 到 5 项。53 条不指定版次的归档请求保持原顺序。相同标题重复出现在一份个人笔记和一份有版次资料里时不作优先处理。 合成笔记和归档查询结果（本地 `evals/results/asterism-knowledge-unversioned-headings-2026-11-26.json`）
- 独立组用两份仓库旧文档及一个三条正文都必需的反例。原排序保住 9/9，标题放首条或末条均降到 8/9。只利用空位稳住 9/9，合成组则没有受益。暂不提升无版号标题的正式权重。 仓库实文与反例（本地 `evals/results/asterism-knowledge-unversioned-headings-transfer-2026-11-26.json`）

## 159 对照自动严格匹配配置键（2026-11-26）

- 用八条合成手册和归档中的九条下划线键查询对比硬过滤、仅重排已返回片段，以及找不到整键时保留一个补查位置。硬过滤消除了一个新版只有键前缀的无答案命中，但同时丢了一项使用旧称的有效手册证据。
- 实际归档中的 PostgreSQL advisory lock 查询带有 `pg_advisory_unlock`，正确正文解释 session 与 transaction 两种锁的行为，未写出该函数全名。合并模式原查有 2/2，自动把函数当必含词降到零。仅重排在合成组把首条证据从五项提高到六项，归档组没有收益。保留用户显式指定必含词的行为。 完整对照（本地 `evals/results/asterism-knowledge-identifier-boundaries-2026-11-26.json`）

## 160 核对逐词及局部反引号（2026-11-26）

- 将 80 条至少两词的归档及公开资料查询改成首词、每词、末尾多词加反引号。合并模式相应为 39、6、37 项，未加排版的覆盖为 45 项。逐词加反引号使 71 条查询查空，从原查询推算可补回其中 38 项证据。
- 末尾多词加反引号反而为两轮 PostgreSQL 队列锁定和一轮 Go 取消说明新增了五项正确证据，因为原样词形走了另一条候选排序。先保留已有片段，只对原样空结果试着解开局部反引号。 局部反引号回放（本地 `evals/results/asterism-knowledge-embedded-code-formatting-2026-11-26.json`）

## 161 只对查空的局部反引号做补查（2026-11-26）

- 原查询出现分开的单反引号片段时，只在没有结果的情况下解包补查，沿用原版本和必含词。真实含反引号的正文、已有的弱结果和无法完整解析的双反引号保留。后端 Knowledge 定向回归 36 项通过。
- 合并模式的首词、逐词、末尾多词变体分别从 39、6、37 项提升到 42、44、47 项，末尾组保住了上一步的五项原样证据。默认模式三组均恢复到 18 项。默认末尾组同时多带回四条无答案片段，总数 15 到 19，其中额外返回的片段来自未加排版的同一查询。该结果衡量证据覆盖和候选噪声，未验证模型作答。 正式接口回放（本地 `evals/results/asterism-knowledge-embedded-code-formatting-production-2026-11-26.json`）

## 162 测量格式补查在 12,000 片段下的成本（2026-11-26）

- 同一个临时库交替开关格式补查。每种模式与场景各测十次，核对候选和版次。普通查询中位耗时基本持平，默认约 117–120 ms，合并约 148–150 ms。
- 逐词反引号的有效查询，默认从 108 ms 到 213 ms，合并从 249 ms 到 389 ms。合并模式限定版次和必含词的反引号查询从 165 ms 到 313 ms，带回正确手册片段。全库完全没有证据的变体也多做了一次查找，约 106→317 ms 和 234→386 ms。下一步测哪些输入可以省掉合并路径的多词评分。 计时结果（本地 `evals/results/asterism-knowledge-query-formatting-latency-2026-11-26.json`）

## 163 对照没有两个有效补查词时的查询路径（2026-11-26）

- 用同一 SQL 数据库比较正式路径与原型。原型仅在具备两个可用于部分匹配的词，或含有可定位的限定 API 名时进入合并路径。归档、格式变体及独立反例共 638 条，196 条直接改变原样查询路径。返回正文、排序、引用、版次与语言提示全部一致。
- 反例覆盖 Go 小写版次范围、带参数的声明、PostgreSQL 精确标题、数字、配置键及正常的部分匹配。该步只在评测里切换路径，下一步按相同响应核对性能。 路径等价回放（本地 `evals/results/asterism-knowledge-keyword-route-parity-2026-11-26.json`）

## 164 只为没有补查词的查询省掉合并 SQL（2026-11-26）

- 直接把只有一个有效词的查询也改走普通 SQL，逗号列表和整串反引号在同库对照里反而变慢。最终只让没有有效补查词、也没有限定 API 名的查询走普通查询。 扩大范围时的计时（本地 `evals/results/asterism-knowledge-keyword-route-latency-2026-11-26.json`）
- 12,000 片段下，逐词反引号中位时间约 387→246 ms，全库查空约 383→256 ms，版次和必含词一起限定约 308→222 ms，六种查询的响应逐条一致。普通、逗号列表、整串反引号的中位时间相差约 1 ms。后端 Knowledge 定向 36 项通过。 最终范围计时（本地 `evals/results/asterism-knowledge-keyword-route-zero-latency-2026-11-26.json`）
- 正式接口回放 638 条全部一致，其中 103 条改变原样查询路径。 接口复测（本地 `evals/results/asterism-knowledge-keyword-route-production-2026-11-26.json`）

## 165 超过关键词上限时给 Agent 可执行的重试提示（2026-11-26）

- 默认与合并查询共用词数校验。后端用固定原因区分词数错误，DSH 回执提醒保留准确的 API 或配置名并把查询缩至十二个不同词之内。插件只读取固定原因，响应正文继续丢弃。HTTP 422 和原来退还检索名额的行为沿用。
- 在 DSH 原生模型替身中发送留出题实际报错的长查询，确认结果含修复提示且无查询原文。替身下一步使用 `sync.RWMutex` 和第二次正常检索，同一轮内两次都得到了可回查证据。默认与合并模式各两项原生定向检查通过，包括未标明原因的并发退款。真实模型能否按提示自主缩短待后续真实问答验证。

## 166 识别翻译补查中的等价必含词（2026-11-26）

- SQLite 会把全角字母、ASCII 大小写和普通换行归一化，插件原先按字面字符串判断两次检索是否在同一约束下。原生回归复现了 `retry-scope` 改成全角大写时被拒绝。现在插件只在核对补查资格时归一化这些可确认等价的形式，向后端提交的值仍是调用参数。
- 不同配置名、不同版次或不同必含词集合继续按各自范围处理。同样是全角大写的不同键仍被拒绝。默认和合并关键词模式的完整 DSH 回归各 43 项通过。
- 后端完整回归 314 项通过，使用本机已有的 Chroma 和模型权重。

## 167 用中文个人笔记对照关键词与本地向量（2026-11-26）

- 冻结 24 份合成中文个人笔记、40 个片段、12 道有答案题和 8 道相似主题但无答案的题。每题固定原问句和短检索词两种输入，分开发组和留出组。使用正式查询接口、临时 SQLite 与真实本地 Chroma，核验 38 个不同引用。
- 原问句下，两种关键词都是 0/12，本地 BGE + Chroma 前三条找到 11/12，第一条找到 10/12。短检索词下，默认关键词 11/12，合并关键词与向量均为 12/12，合并关键词十二项全部排第一。
- 两种输入的向量查询都给八道无答案题返回了三个候选。仅在关键词查空后自动用向量，可找回原问句证据，也会带入全部无答案候选。40 片段的本机原问句中位时间约 10–11 ms 对 33 ms；这是检索对照，模型作答未参与。下一步先验证向量分数能否区分有证据和主题相关。 逐题结果（本地 `evals/results/asterism-knowledge-personal-notes-2026-11-26.json`）

## 168 验证本地向量分数能否拒绝中文无答案问题（2026-11-26）

- 对 40 条中文输入重算同一模型的精确相似度，前三条与实际 Chroma 顺序全部一致。只用开发组选定分数门槛、第一和第二名差值门槛及组合，再应用到留出组。
- 保留开发组证据的分数门槛在留出原问句维持 6/6，无答案片段数 12→7，但四道无答案题仍全有候选。差值门槛在留出组丢了两项正确证据，四道无答案题仍全有候选。能拒掉全部开发组无答案原问句的门槛只保住留出组 1/6。暂不启用自动向量兜底和全局分数门槛。 相似度与留出结果（本地 `evals/results/asterism-knowledge-personal-note-scores-2026-11-26.json`）

## 169 对照无额外模型的中文字符匹配和混排（2026-11-26）

- 用两字、三字片段和跨片段词频做离线字面排序，比较单独排序、重排向量结果、取两种前三候选交集和简单名次融合。原问句字面和向量前三都为 11/12，首条为 8/12 和 10/12。直接用字面重排向量降低了开发组首条覆盖。
- 取交集保住当前向量的 11 项证据，无答案片段从 24 条到 13 条，但八道无答案题仍都有候选。结果足以探索减小上下文，尚未证明可拒绝无答案。下一步检查真实长度的仓库 Markdown 与换说法的问题。 字符匹配对照（本地 `evals/results/asterism-knowledge-personal-note-surface-2026-11-26.json`）

## 170 用实际长度的仓库笔记复核中文字符混排（2026-11-26）

- 在五份仓库旧 Markdown 冻结八道有答案、四道无答案，各保留原问句和短关键词输入。向量在原问句找回 6/8，字符排序 5/8。交集无答案片段 12→4，且有一题归零，但证据降为 5/8。
- 短关键词下，字符排序 8/8，向量 4/8，简单融合保住 8/8，首条仍为 4/8。按词查与原问句的取舍明显，自动交集规则仍保留在评测。每份仓库文档的字节指纹和引用已核对。 迁移结果（本地 `evals/results/asterism-knowledge-repo-note-surface-transfer-2026-11-26.json`）

## 171 对照向量候选的文档和章节多样性（2026-11-26）

- 正式接口复测仓库笔记。短词下默认与合并关键词均为 8/8，向量为 4/8；原问句仍由向量保住 6/8。比较按文件限一条、按章节限一条、只在三条同章节时尝试让出末位，以及 MMR 重排。真实笔记中，章节限制没有作用，MMR 将原问句证据从 6/8 降到 4/8。 正式关键词与向量（本地 `evals/results/asterism-knowledge-repo-notes-keyword-vector-2026-11-26.json`） 第一轮候选对照（本地 `evals/results/asterism-knowledge-vector-diversity-2026-11-26.json`）
- 首轮合成样例未把三条事实确实分成三个原片段。第二轮正向样例共五项证据，原问句保住 5/5，强制按文档或章节限一条分别只保住 2/5、3/5。保守保留末位策略没有额外收益。两次真实笔记的向量证据计数相同，但部分前三引文在独立建库后变化，后续复核差异起点。 补齐同章节三片段后的对照（本地 `evals/results/asterism-knowledge-vector-diversity-r2-2026-11-26.json`）

## 172 固定已入库的向量复核 Chroma 排名（2026-11-26）

- 读取仓库笔记中实际存入 Chroma 的向量，以同一向量、查询和对象 ID 比对生产查询、扩大候选后重排、提高查询搜索深度、四次重建和精确余弦。24 条查询的前三 ID 及顺序全部一致。原问句与短词分别覆盖 6/8 和 4/8，候选规模或参数调整未补回证据。
- 本轮固定的是同一进程读取的持久向量，不能定位前一步不同进程完整重建时的引文差异。下步对比不同进程的向量指纹和排名。 同向量对照（本地 `evals/results/asterism-knowledge-repo-note-chroma-stability-2026-11-26.json`）

## 173 在独立进程复现本地 Chroma 候选漏失（2026-11-26）

- 三个独立进程使用同一份仓库资料、同一模型、同一分割和对象 ID。53 个原文向量与 24 个查询向量的字节指纹全部一致。其中一轮原集合仅找回 4/8 个原问句证据和 3/8 个短词证据，较弱候选与被漏掉项的最大余弦差约 0.070 和 0.060。
- 同一轮原集合扩大到十二条再排或提高搜索深度仍漏检；用该集合存储的同一组向量做四次重建均恢复为 6/8 和 4/8。另外两次原集合也为 6/8 和 4/8。现阶段已经排除语料、模型输入和向量本身差异，集合形成或查询时的具体机制待定。 复现进程（本地 `evals/results/asterism-knowledge-repo-note-chroma-process-1-2026-11-26.json`） 正向对照二（本地 `evals/results/asterism-knowledge-repo-note-chroma-process-2-2026-11-26.json`） 正向对照三（本地 `evals/results/asterism-knowledge-repo-note-chroma-process-3-2026-11-26.json`）

## 174 区分 Chroma 向量存在和可检索（2026-11-26）

- 当前实验使用 Chroma 1.5.9，四次建库有三次查找遗漏。发生遗漏的原集合能读取全量 53 个持久向量及正确距离，但请求全量近邻只能返回 50 或 52 个。指定只在缺失 ID 内搜索直接返回空，用目标自己的向量查询也不能把它排到第一。
- 重复查询、反转白名单顺序、去掉过滤条件的隔离诊断以及提高搜索深度都没有恢复缺失目标。说明该现象发生在近邻查询可见性层，结果差别超出近似排序同分。具体 Chroma 内部成因仍待定位，正式库未动。 全测试发现（本地 `evals/results/asterism-knowledge-repo-note-chroma-diagnostic-4-2026-11-26.json`） 不同缺失片段的对照（本地 `evals/results/asterism-knowledge-repo-note-chroma-diagnostic-2-2026-11-26.json`） 另一次复现（本地 `evals/results/asterism-knowledge-repo-note-chroma-diagnostic-3-2026-11-26.json`） 无漏失对照（本地 `evals/results/asterism-knowledge-repo-note-chroma-diagnostic-1-2026-11-26.json`）

## 175 在隔离库尝试按缺失 ID 重写同一向量（2026-11-26）

- 在同一原集合的全量探针中，三轮有两轮各发现一个还在存储、却未进入完整近邻集合的向量。按同一 ID 与原向量重写后，两轮都恢复 53/53 可查，无需删除重插。其余 24 条原查询本来已覆盖正确证据，重写前后均为 10 项、与精确顺序 24/24 一致。
- 本轮只确认两次定点恢复，未试到真实问题证据在重写后回升的样本，也未验证重启后仍可查。自动修复和正式数据改动均未实施。 恢复试验二（本地 `evals/results/asterism-knowledge-repo-note-chroma-repair-2-2026-11-26.json`） 恢复试验三（本地 `evals/results/asterism-knowledge-repo-note-chroma-repair-3-2026-11-26.json`）

## 176 测量小范围只读精确排序的开销（2026-11-26）

- 从 Chroma 只读取已授权 ID 对应的持久向量，内存中做余弦并使用固定 ID 处理同分。比较 53、128、256、512、1,024 个 512 维向量，每档两组各 24 次。每档同时放八个范围外的完美匹配，返回都保持白名单，精确组全部与参考值一致。
- 53 个候选的中位耗时为 Chroma 2.56 ms、精确 3.81 ms；128 个为 2.59 ms、6.62 ms；256 个为 2.76 ms、11.91 ms。1,024 个精确组已达 45.85 ms。推荐将正式候选限制在 128 以内，继续沿用 SQLite 白名单与 Chroma 向量持久化。生产排序位置待用户确认。 只读性能和隔离结果（本地 `evals/results/asterism-knowledge-chroma-exact-scope-benchmark-2026-11-26.json`）

## 177 单独核对无答案时的可引用记录（2026-11-26）

- 八道中文无答案题继续保留原评分。另在重新核对原文时预先标注五条明确说明未登记、示例未包含或仍待凭据的原文锚点，再逐条重开前三候选。其余三道题没有能确认该记录缺口的文字。
- 原问句下，向量给五题提供了五条可引用的缺口证据，另带回 19 条同主题或无法验证的候选。分数门槛丢掉一条缺口证据，字符交集保住五条但另外三道库未说明的题仍全有候选。短词下，两种关键词都找到 4/5 条缺口证据，总候选八条。该评分补充检索审计，未把无答案题重新计为有答案。 缺口原文回查（本地 `evals/results/asterism-knowledge-absence-evidence-2026-11-26.json`）

## 178 回归 125 条既有关键词请求（2026-11-26）

- 四组共 67 条实际归档请求和 58 条冻结固定词，对同一临时库运行两种正式关键词模式并回查出处。按轮合并后共 90 项预期证据，默认模式保住 67 项，合并模式保住 88 项。合并模式与前一归档版本相比无证据丢失。统计还包含首条命中、完整证据轮次、无答案候选、缺版和返回正文字节。 全量对照（本地 `evals/results/asterism-knowledge-current-keyword-full-2026-11-26.json`）
- 最新正式接口复验显式必含词，公开题保住 8 项、无答案片段 18→0，独立手册保住 3 项、无答案片段 8→0。后者仍覆盖只在文件名出现的项目名。 必含词正反例复验（本地 `evals/results/asterism-knowledge-required-literals-regression-2026-11-26.json`）

## 179 验证只读精确候选的真实接口和版次隔离（2026-11-26）

- 在真实本地 Chroma 和临时 SQLite 内模拟单个片段只可按 ID 读向量、不可做近邻查询的情况。测试替身将该范围交给精确排序，恢复原引用。旧修订和无 SQLite 对应项的两个向量即使和查询完全吻合也未参加排序。
- 分别查 PostgreSQL 16、17 和缺失的 18，版次正常隔离。精确排序返回 ID 后模拟并发替换，正式接口复核时丢弃刚刚过期的修订。隔离回放退出后恢复原方法，生产排序和正式库都未改动。 接口、旧修订和并发替换回放（本地 `evals/results/asterism-knowledge-chroma-exact-scope-api-2026-11-26.json`）

## 180 核对关闭重开能否恢复近邻可见性（2026-11-26）

- 用同一批 53 个向量独立建立四份临时库，各用三个固定探针检查全量候选。两个原集合分别漏一个 ID。正常关闭后由独立进程重开这两份集合，三种探针均恢复 53/53。四份库重开前后持久向量指纹逐份不变。
- 说明这两次漏失与当前进程中的查询态有关，不能据此保证所有 Chroma 故障都能靠重启恢复。过程未重写向量或改正式设置。 重开前后记录（本地 `evals/results/asterism-knowledge-chroma-reopen-2026-11-26.json`）

## 181 在真实漏检时复核小范围只读精确原型（2026-11-26）

- 共四次独立建库、每次 24 个实际笔记查询。第一轮再次出现真实近邻漏失，从已保存向量精确排名后，原问句 4/8→6/8、短词 3/8→4/8。后面三轮没有新增证据也没有丢失证据，精确结果始终为 6/8 和 4/8。
- 四轮总共十五条查询的候选引文有差别，所有返回引用重新查回原文，无答案候选条数不变。该原型仅在隔离接口回放中启用。 真实故障与对照（本地 `evals/results/asterism-knowledge-chroma-exact-scope-real-notes-2026-11-26.json`）

## 182 对照一次写后批内检查能否识别缺失 ID（2026-11-26）

- 八次建立 53 向量的临时库，四次在每次写入至多十二条后查整批，四次沿用原流程。批内探针与总库探针复核到了相同的缺失集合。启用探针的四次中，两次分别有三条和两条不可见，五条都在对应写入后首次检查时被发现。
- 检查本身没有改动或修复向量。四轮单次批内检查的中位耗时约 2.50–2.71 ms。样本只覆盖这批数据和进程时序，需要单独核对定点重试成功率。 批内和全库探针（本地 `evals/results/asterism-knowledge-chroma-batch-visibility-2026-11-26.json`）

## 183 验证只读原型兼容面板候选上限（2026-11-26）

- 同时验证普通面板接口最多八条、对话接口最多三条。面板在 53 片段的隔离库返回八条可回查来源。模拟 Chroma 读回缺少一个向量，该次检索明确返回 503；解除模拟后原候选恢复。正式接口仍沿用原路径。 面板和不完整读回（本地 `evals/results/asterism-knowledge-chroma-exact-panel-2026-11-26.json`）

## 184 验证写后发现漏失时重试一次（2026-11-26）

- 四次只检查、四次检查后可重写一次。只检查组有三次共漏三条。可重试组两次发现缺失，两个批次各两条；只重写对应 ID、保留原向量，两批次均完全恢复，四轮最终全量近邻可查。重试和复核分别约 26 ms 与 23 ms。
- 已证明该流程能恢复这两次新写入的缺失。现有库检查、失败后的持久待处理状态和大库覆盖没有接入。实验中 `get` 仍显示片段已入库，因此仅凭当前就绪计数不足以证明近邻可见。 写后定点重试（本地 `evals/results/asterism-knowledge-chroma-batch-retry-2026-11-26.json`）

## 185 补测 1,024 维下的精确排序开销（2026-11-26）

- 用合成的 1,024 维向量重跑同样的五档规模，每档二十四次。128 个片段的中位耗时约 2.75→11.06 ms，256 个约 3.05→22.03 ms，1,024 个精确组约 83.56 ms。精确候选与参考排序逐条一致，范围外完美匹配始终排除。实际 Knowledge 仍使用已有的 512 维本地模型，未引入新模型。 1,024 维规模对照（本地 `evals/results/asterism-knowledge-chroma-exact-1024-benchmark-2026-11-26.json`）

## 186 恢复中文全角逗号分隔的检索词列表（2026-11-26）

- 原先归一化会把无空格的全角逗号折成半角逗号，导致格式补查遗漏。现在仅在检索词列表解析时先保留其分隔语义，同样保留原样的精确证据、资料版次、必含词、函数参数和无空格半角逗号字面式。两种模式的新增反例均先复现失败。
- 80 条以全角逗号紧凑分隔的回放中，默认模式 0→18 项，合并模式 6→45 项。两组依次与空格分隔词组返回相同引文和顺序，已知无答案候选数也与未格式化输入一致。 修正前（本地 `evals/results/asterism-knowledge-fullwidth-list-2026-11-26.json`） 正式接口复验（本地 `evals/results/asterism-knowledge-fullwidth-list-production-2026-11-26.json`）

## 187 收尾核对正式关键词和 DSH 回归（2026-11-26）

- 后端完整回归 314 项通过，两个关键词模式的 DSH 原生回归各 43 项通过。使用真实临时 SQLite 和本机 Chroma，未启动外部模型。语法检查覆盖新增回放入口及改动的 TypeScript 和 Python。
- 125 条正式关键词回放复现默认 67/90、合并 88/90，已知证据覆盖未因全角逗号变化而下降。原有整串反引号、逗号加空格及顿号的候选对照均通过。 最后的关键词汇总（本地 `evals/results/asterism-knowledge-current-keyword-final-2026-11-26.json`） 原有排版回归（本地 `evals/results/asterism-knowledge-query-formatting-final-2026-11-26.json`）

## 188 补齐只读原型的正式接口端到端计时（2026-11-26）

- 两个独立的 53 片段仓库笔记库各执行 24 条查询，在同一查询上交替两种路径的运行顺序。两轮全链路原路径与精确原型的中位耗时分别为 30.84→33.26 ms、32.14→33.76 ms，包含本地模型、SQLite 复核和返回正文。
- 两轮常规近邻都已取得原问句 6/8 和短词 4/8，候选差异未影响证据数。故障轮的证据修复由第 181 步单独保留。正式向量排序仍等待方案确认。 端到端计时（本地 `evals/results/asterism-knowledge-chroma-exact-http-timed-2026-11-26.json`）

## 189 复核定点重试后的持久化（2026-11-26）

- 四份隔离库有一次触发实际定点重试，缺失的 ID 在约 23 ms 后恢复可查，另一个进程重开后仍可查。两份只检查、不重试的对照在原进程各缺一个 ID，重开后同样恢复。四份库重开前后的向量字节指纹逐一相同。
- 这证明一次真实定点重试在关停前后都有效，同时复现原集合重开也能恢复。样本不足以把重试当作所有当前和历史集合的普遍修复。 定点重试与独立进程复核（本地 `evals/results/asterism-knowledge-chroma-batch-retry-reopen-2026-11-26.json`）

### 待确认的向量处理

- 现有假设是 Chroma 能按 ID 返回已经存好的当前向量，近邻查询也能查到这些 ID。
- 真实证据在第 174 步和第 181 步。相同向量有时能按 ID 读回，但近邻查询缺片段，故障轮因此少了三项证据。
- 需要改变的是小范围内稳定取得候选，或在写入时更早发现不可查。两种方式都保留 SQLite 对当前片段的决定权。
- 只读精确方案在至多 128 个当前片段时从 Chroma 读取向量并精确排序，更大范围沿用现行近邻查询。写后检查方案在至多十二条的新批次上核对近邻可见性，发现缺失后只重写对应 ID 一次。
- 只读方案影响小范围向量排序，保留对话三条、面板八条和正文读取前的版次复核。写后方案影响导入后的索引流程，历史集合检查还需单独设计。待用户确认采用哪种方案，正式实现仍沿用 [决定 0018](decisions/0018-knowledge-chroma-index.md)。
## 变更文件

- 新增正式补答模块 `experiments/dsh-local/plugins/memory-tools/src/knowledge-finalization.mjs` 和 `knowledge-finalization-core.mjs`。修改同一插件的 `src/index.ts`、`test/tools.test.mjs` 及启动参数 `experiments/dsh-local/start-dsh.ps1`。使用说明见 `docs/Asterism_Knowledge文档库.md`。
- 修改 `experiments/dsh-local/evals/knowledge-final-reply-retry.mjs`、`knowledge-final-reply-retry.test.mjs` 和 `knowledge-plugin-ab.mjs`。真实试验使用独立 DSH Host 配置和公开资料或合成样例，结果入口见对应步骤。
- 新增离线评测 `evals/audit_knowledge_keyword_misses.py`。漏检、窗口、去重、整行与整句摘录的逐项结果位于 `evals/results/`，见第 86–91 步。所有摘录和窗口方案仅在评测环境执行。
- 第 93 步新增评测计划生成器 `evals/knowledge_sentence_excerpt_trial.py`、汇总评分 `evals/score_knowledge_sentence_excerpts.py` 及 `experiments/dsh-local/evals/knowledge-sentence-excerpts.mjs`，修改 `knowledge-plugin-ab.mjs` 与对应测试。独立实验开关只由评测入口启用，无数据库结构或正式插件配置改动。
- 第 94 步修改 `experiments/dsh-local/evals/knowledge-sentence-excerpts.mjs`、`knowledge-plugin-ab.mjs` 和测试，新增 `evals/audit_knowledge_sentence_excerpt_dedup.py` 及对应 JSON 审计。去重只接入隔离评测，数据库和正式插件配置无需变更。
- 第 95 步修改 `evals/knowledge_sentence_excerpt_trial.py`、`evals/score_knowledge_sentence_excerpts.py` 和 `experiments/dsh-local/evals/knowledge-plugin-ab.mjs`。留出模式保留原始检索批次和相同查询在不同版次的两次请求。更改限于隔离评测与结果记录。
- 第 96 步修改 `experiments/dsh-local/evals/knowledge-sentence-excerpts.mjs`、`knowledge-plugin-ab.mjs`、对应回归测试和 `evals/audit_knowledge_sentence_excerpt_dedup.py`，新增开发组、留出组覆盖审计结果。覆盖检查只在隔离评测启用，数据库和正式插件配置未改动。
- 第 97 步修改摘录评测模块、运行入口与回归测试，新增 `evals/audit_knowledge_sentence_excerpt_navigation.py` 和两份审计结果。过滤器只接入隔离评测。
- 第 98 步新增 `evals/audit_knowledge_initial_navigation.py` 和三种候选策略的 JSON 对照。沿用原纯导航判定与 Knowledge 查询接口，在评测进程内模拟候选扫描过滤。
- 第 99 步新增 `backend/app/services/knowledge_navigation.py`，将已验证的 Python 判定移入正式服务并接入 `backend/app/api/knowledge.py`、`backend/app/config.py`、`backend/tests/test_knowledge.py` 和 `experiments/dsh-local/start-dsh.ps1`。两项 Python 评测沿用同一判定，新增实际开关回放报告和使用说明。
- 第 100 步修改隔离 DSH 对照入口，新增 `evals/audit_knowledge_navigation_answers.py`、逐轮判读及量化报告。正式插件配置与后端代码保持原样。
- 第 101 步新增隔离提示模块 `experiments/dsh-local/evals/knowledge-empty-answer-cue.mjs`，修改隔离对照入口、其回归测试及原作答审计脚本，新增逐轮判读和量化报告。数据库、正式后端和插件配置无需变更。
- 第 102 步新增独立合成题组、逐轮判读和量化报告，扩展现有空结果评测入口、计划验证和审计脚本。生产路径保持原样。
- 第 103 步新增 `experiments/dsh-local/plugins/memory-tools/src/knowledge-empty-reply.mjs`，更新正式插件 `src/index.ts`、原生回归 `test/tools.test.mjs`、隔离评测 `evals/knowledge-empty-answer-cue.mjs`、启动脚本 `start-dsh.ps1` 和 Knowledge 文档库使用说明。
- 第 104 步更新 `experiments/dsh-local/evals/knowledge-plugin-ab.mjs`、`knowledge-empty-answer-cue.mjs`、`knowledge-plugin-ab.test.mjs`、`evals/audit_knowledge_navigation_answers.py` 和 Knowledge 文档库使用说明，新增盲判映射与量化结果。
- 第 105 步新增 `evals/cases/asterism-knowledge-empty-transfer-v1.json` 与对应的逐题判读、量化报告，更新 `knowledge-plugin-ab.mjs`、`knowledge-empty-answer-cue.mjs`、`knowledge-plugin-ab.test.mjs`、`evals/audit_knowledge_navigation_answers.py` 和 Knowledge 文档库使用说明。
- 第 106 步更新 `knowledge-plugin-ab.mjs`、`knowledge-empty-answer-cue.mjs` 和对应回归测试，新增自然检索评分脚本及逐题判读、量化报告，并同步 Knowledge 使用说明。
- 第 107 步更新正式插件 `experiments/dsh-local/plugins/memory-tools/src/index.ts`、原生回归 `test/tools.test.mjs` 和 Knowledge 版本使用说明。
- 第 108 步更新 `experiments/dsh-local/evals/knowledge-plugin-ab.mjs` 与 `evals/audit_knowledge_natural_empty_reply.py`，新增单题逐轮判读和量化报告。
- 第 109 步新增 `evals/audit_knowledge_single_term.py` 与候选上限离线对照报告。
- 第 110 步新增 `knowledge-single-term-evidence.mjs`、固定题组、独立评分器与逐题报告，更新既有 DSH A/B 入口及回归测试。
- 第 111 步新增单词回退标识符优先级脚本与离线报告，复用第 109 步的冻结查询装载。
- 第 112 步修改 `plugins/memory-tools/src/client.ts` 和 `src/index.ts`，更新 `test/tools.test.mjs` 及 Knowledge 回执说明。
- 第 113 步更新 `plugins/memory-tools/src/index.ts` 的查询字段说明、原生回归与 Knowledge 使用说明。
- 第 114 步修改 `backend/app/api/knowledge.py`、`backend/app/services/knowledge_keyword_search.py`、后端和 DSH 相关回归及 Knowledge 使用说明。
- 第 115 步更新 DSH 检索客户端、两阶段入口和原生联测。
- 第 116 步更新 DSH 语言探测请求条件并新增并发回归。
- 第 117 步新增隔离版本索引基准及计时报告。
- 第 118 步更新 `backend/app/api/knowledge.py`、关键词路由判断及后端回归。
- 第 119 步仅更新推进日志，生产 SQL 维持原样。
- 第 120 步更新 Go API 定位的规范化与后端回归。
- 第 121 步更新隔离基准入口，新增单词路由的复测报告。
- 第 122 步更新 `backend/app/services/knowledge_keyword_search.py`、`backend/tests/test_knowledge.py` 与知识库文档，新增 `evals/replay_knowledge_partial_match_precision.py` 和对应正式接口回放报告。
- 第 123 步新增 `evals/replay_knowledge_retry_lookup.py` 与跨语言错误码回放报告，更新推进日志。
- 第 124 步修改 `backend/app/services/knowledge_keyword_search.py`、`backend/tests/test_knowledge.py` 与知识库文档，新增通用词距对照脚本与正式接口回放报告。固定第 122、123 步评测入口的历史排序。
- 第 125 步新增 `evals/replay_knowledge_rank_fusion.py` 和双路候选回放报告，更新推进日志。
- 第 126 步新增 `evals/replay_knowledge_vector_inputs.py` 和向量输入对照报告，更新推进日志。
- 第 127 步修改限定 Go API 名识别、Knowledge 回归与知识库说明，新增 `evals/replay_knowledge_go_lookup_forms.py` 和对应结果。
- 第 128 步新增 `evals/audit_knowledge_chroma_recall.py` 与 Chroma 候选核对报告，更新推进日志。
- 第 129 步为同一评测增加临时重建对照，新增重建报告，更新推进日志。
- 第 130 步更新 `backend/app/api/knowledge.py`、`backend/app/services/knowledge_keyword_search.py`、Knowledge 回归与说明，并为词距评测增加默认模式复测。
- 第 131–132 步新增 `evals/replay_knowledge_adaptive_keywords.py`、固定对照题和两份回放报告，更新推进日志。
- 第 133 步新增 `evals/replay_knowledge_source_language.py`、英文对照查询和回放报告，更新推进日志。
- 第 134–135 步更新 `backend/app/api/knowledge.py`、`backend/app/services/knowledge_keyword_search.py`、Knowledge 定向测试及说明，新增 Go 导出名导航评测及正式接口回放。
- 第 136 步新增 `evals/replay_knowledge_seen_citations.py` 和实际已送达回执的去重对照，更新推进日志。
- 第 137–139 步更新 `backend/app/api/knowledge.py`、`backend/app/services/knowledge_keyword_search.py`、Knowledge 测试和说明，新增章节标题对照与正式接口回放，并在真实临时后端验证 DSH 回执兼容。
- 第 140 步新增 `evals/replay_knowledge_required_literals.py` 和必含词原型报告，更新推进日志。
- 第 141 步修正 Go 声明唯一性计数并补充同文件重复声明回归，复用现有回放入口。
- 第 142 步新增 `evals/benchmark_knowledge_heading_scope.py` 和版次内导航规模测试报告。
- 第 143 步调整 Go 标题筛选顺序并新增同规模复测报告。
- 第 144 步新增 `evals/replay_knowledge_sqlstate_sources.py`，以及区分资料覆盖和检索漏失的报告。
- 第 145 步复用同一入口对照类型明确的错误码，新增独立结果。
- 第 146–147 步新增 `evals/replay_knowledge_two_query_focus.py` 与跨资料回放报告，更新 DSH 工具说明、原生回归及知识库文档。
- 第 148 步更新限定 Go API 回退与相关说明，增加大小写歧义回归、真实 DSH 回执检查和全小写回放报告。
- 第 149 步更新 `backend/app/api/knowledge.py`、`backend/app/services/knowledge_source_scope.py` 与关键词检索服务，接通 DSH `src/client.ts`、`src/index.ts` 的参数，更新两层测试及知识库说明。扩展必含词回放入口并新增正式接口报告。
- 第 150 步新增 `evals/benchmark_knowledge_required_terms.py` 与原始规模基准。
- 第 151 步更新必含词过滤、基准入口和同库对照记录。
- 第 152 步新增排序假设回放 `evals/replay_knowledge_required_term_rank.py` 和结果。
- 第 153 步更新必含短语边界、复用软换行处理，并在已有两种模式用例中增加排版反例。
- 第 154 步扩展必含词排序回放并新增独立手册对照结果。
- 第 155 步新增 `evals/replay_knowledge_query_formatting.py` 和排版回放报告。
- 第 156 步更新两个关键词接口模块、后端和 DSH 回归及文档，并复跑正式接口。
- 第 157 步更新格式补查的声明保留条件、后端反例和跨资料复测结果。
- 第 158 步新增 `evals/replay_knowledge_unversioned_headings.py` 和两份标题对照报告。
- 第 159 步新增 `evals/replay_knowledge_identifier_boundaries.py` 和配置键回放报告。
- 第 160 步扩展排版回放及新增局部反引号结果。
- 第 161 步更新关键词查询解包、定向回归及文档，并复跑正式接口。
- 第 162 步新增 `evals/benchmark_knowledge_query_formatting.py` 和格式补查的规模计时结果。
- 第 163 步新增 `evals/replay_knowledge_keyword_route_parity.py` 与路径等价回放。
- 第 164 步更新合并关键词路径条件，扩展两个评测入口并新增同库计时。
- 第 165 步更新后端关键词校验、DSH 固定错误提示及真实临时后端联测。
- 第 166 步更新 DSH 翻译补查范围核对和原生回归。
- 第 167 步新增中文个人笔记题组、`evals/replay_knowledge_personal_notes.py` 和 Chroma 对照报告。
- 第 168 步新增 `evals/replay_knowledge_personal_note_scores.py` 和拒绝门槛回放。
- 第 169 步新增 `evals/replay_knowledge_personal_note_surface.py` 和中文字符匹配对照。
- 第 170 步扩展字符混排的资料加载，新增真实仓库笔记题组和逐题结果。
- 第 171 步复用资料加载，新增 `evals/replay_knowledge_vector_diversity.py`、正式关键词回放及两轮多样性结果。
- 第 172 步扩展已有 Chroma 对照、增加仓库笔记入口及同向量结果。
- 第 173 步为 Chroma 对照加向量指纹，并保存三个独立进程结果。
- 第 174 步增加全量、单一 ID、自查询和重复查询诊断，保存四轮结果。
- 第 175 步增加固定 ID 试验，保存三份隔离过程结果。
- 第 176 步新增 `evals/benchmark_knowledge_chroma_exact.py` 和精确排序规模基准。
- 第 177 步新增缺口原文锚点、`evals/audit_knowledge_absence_evidence.py` 及审计结果。
- 第 178 步新增 `evals/audit_knowledge_current_keyword.py` 和两份正式关键词回放。
- 第 179 步新增 `evals/replay_knowledge_chroma_exact_scope.py` 和带版次隔离的接口原型结果。
- 第 180 步新增 `evals/replay_knowledge_chroma_reopen.py` 和独立进程重开报告。
- 第 181 步扩展精确排序接口回放，新增四次真实笔记对照。
- 第 182 步新增 `evals/replay_knowledge_chroma_batch_visibility.py` 与写后探针对照。
- 第 183 步扩展精确排序原型以覆盖两种返回预算，新增面板和不完整读回报告。
- 第 184 步扩展批内探针对照并新增一次定点重写的过程记录。
- 第 185 步为规模基准增加 1,024 维实验和独立结果。
- 第 186 步更新关键词列表解析、后端测试、使用说明及全角逗号两份回放。
- 第 187 步新增最后的关键词和排版回放结果，并记录完整测试。
- 第 188 步为精确排序接口回放增加交替计时，保存两轮实际路径耗时。
- 第 189 步扩展批次试验以独立进程重开，并记录两种可选方案的影响。
