# Asterism Knowledge 技术文档检索对照

2026-12-13。建议保持默认检索，保留两条独立实验路径。最值得继续验证的是按版本定位 SQL 语法。新版在两组固定查询上都找齐了 6 个目标事实，只替换每组中的 1 个第三名片段。还没有用新版生成真实答案。

## 真实回答

两轮都在固定版 DSH 中运行 DeepSeek Flash，用 11 份冻结公开文档、535 个片段、独立临时库和相同的本地向量索引。两臂都使用 Knowledge。A 用现有默认检索，B 每次只改变一条规则。交替执行顺序，模型独立写查询，未提供参考检索词。每题沿用两次搜索、每次最多三个片段。没有新增模型请求数或输出 Token 限制。404 和 422 按原规则退回搜索机会。没有和原生文件工具重新比一次。

| 指标 | 多词 A | 多词 B | 语法 A | 语法 B 只填空位 |
|---|---:|---:|---:|---:|
| 有答案题的核心结论正确 | 7/8 | 8/8 | 5/5 | 5/5 |
| 无资料时正确说明缺口 | 2/2 | 2/2 | 1/1 | 1/1 |
| 送达且有严格引文的事实 | 9/13 | 11/13 | 5/6 | 4/6 |
| 有答案题证据齐全 | 5/8 | 6/8 | 4/5 | 3/5 |
| 核心正确且严格通过，含无答案 | 7/10 | 8/10 | 5/6 | 4/6 |
| 成功后端搜索 | 19 | 19 | 12 | 11 |
| 模型请求 | 30 | 29 | 17 | 16 |
| 总 Token，含缓存读 | 354,037 | 350,078 | 198,039 | 190,069 |
| 未缓存输入加输出 | 82,805 | 105,726 | 72,343 | 73,333 |
| 单题耗时中位数 | 15.22 秒 | 15.92 秒 | 8.88 秒 | 10.99 秒 |

合计 32 个完成回答、92 次模型请求、1,092,223 个总 Token。第一轮 B 总量下降约 1.1%，未缓存输入加输出增加约 27.7%。第二轮分别下降约 4.0% 和增加约 1.4%。缓存、思考和生成长度均有波动，无法由此推断稳定费用变化。

核心结论人工核对，允许明确区分模型知识。严格证据要求文件、行号、原文锚点符合冻结答案，已交给模型，正文中出现完整片段 ID 且能回读。未审核所有附加推断。第一轮 B 的序列题核心正确，但把下一号写成一定为 N+1，资料不足以支持这项额外保证。两组出站 HTTP 题都引用了覆盖整个请求生命周期的原文，未命中明确说取消的指定段。第二轮 B 的行锁题正确说明了同一锁定子句内二选一，检索到了锁定说明，缺少指定的语法总览。未事后放宽评分。

## 在相同检索词下复核

先用每臂实际策略复现该臂成功派发的关键词搜索，再换策略。两轮分别核对了 37 和 23 次返回，文件、起止行、顺序全部相同。一次向量搜索和未到达后端的调用不计入关键词回放。锁定了模型后续检索词，无法推断它看到不同片段之后是否仍会追问、引用或答对。

| 固定查询来源 | 默认命中事实 | 实验命中事实 | 找齐证据的题 | 正文原始字节 |
|---|---:|---:|---:|---:|
| 多词 A | 9/13 | 10/13 | 5/8 → 5/8 | 23,436 → 29,175 |
| 多词 B | 11/13 | 11/13 | 6/8 → 6/8 | 24,690 → 27,911 |
| 语法 A | 5/6 | 填空 6/6，预留 6/6 | 4/5 → 5/5 | 15,194 → 预留 18,067 |
| 语法 B | 3/6 | 填空 4/6，预留 6/6 | 2/5 → 3/5 → 5/5 | 16,726 → 预留 18,886 |

1. 多词实验只在常规关键词、稀有单词和定义定位都落空后，按用户点名的产品预过滤，复用现有多词排序。部署实值、必含词、没有产品线索等场景不启用。B 只实际补了两次，一次重复已有序列证据，一次返回了无新增事实的行锁段。真实净增的一道严格通过题来自模型换了查询词后，原来的单词检索找到了 Go 证据。当前不值得默认付出这部分开销。空结果变为非空还可能阻止原有向量回退。
2. SQL 实验只接受已选定的 PostgreSQL 文档版本和明确语法意图。检查当前版本 Markdown 中唯一匹配的 Synopsis 或语法标题，以及代码围栏开头的命令。允许可选 WITH 前缀，不依赖文件名。语法段能帮助判断某子句缺席，不代表查询中的子句确实存在。语法跨块、非标准标题、没有版次的资料均可能漏掉。
3. 真实 B 只验证了 `fill`。它检查首词，不处理必含词，只填空位。仅 OFFSET 题新增了语法段，A 自行补查也找到了。PG16 的 MERGE 查询已有三条描述段。锁定题的 SELECT 在检索词末尾，模型还指定了 NOWAIT 和 SKIP LOCKED 为必含词。两者都漏掉了语法段。
4. 新版 `reserve` 仍保留前两名，允许替换第三名，首尾命令联合检查唯一性，先要求候选满足全部必含词、版本与现行文档条件。SQL B 固定词仅预留第三位时 5/6，同时处理末尾命令和必含词后 6/6。替换掉的普通片段仍可能含有评分未覆盖的细节。线上未开启。

原始库清理后，复现曾因同分按随机文档 ID 排序而出现差异。回放先恢复真实引用 ID，再从这两次隔离 Chroma 快照只读核对各文档片段数，仅用唯一数量补齐未被引用的 ID。SQL 组有两份 35 块的 Go 文件不能区分，所有请求都限定 PostgreSQL，因此未参与排序。此处没有更改生产同分排序。

### 同分顺序敏感性

另做四轮离线检查。按冻结清单顺序，把五份 PostgreSQL 17 文档的真实 ID 循环移位一至四格，固定所有文字、版次、调用和评分。每轮分别重放 A、B 的真实检索词。23 次查询中，四轮依次有 2、1、1、1 次的文件或行号顺序与原始 ID 下不同。三个策略的目标事实数均未随 ID 变化。预留方案在四轮的 A、B 均为 6/6。只覆盖这五份文件的循环排列，不保证其他语料或其他同分情况稳定。

## 历史回放

| 组别 | 查询组合数 | 默认事实 | 产品限定多词 | 独立 SQL 预留 |
|---|---:|---:|---:|---:|
| 跨来源诊断 | 8 | 12/18 | 14/18 | 12/18 |
| 上次整体技术组 | 24 | 20/27 | 23/27 | 22/27 |
| 历史重复问法 | 84 | 74/112 | 79/112 | 83/112 |
| 早期开发组 | 48 | 30/54 | 37/54 | 30/54 |
| 私有实值等对照 | 17 | 5/8 | 7/8 | 5/8 |
| 新增语法定向探针 | 7 | 0/4 | 3/4 | 4/4 |

跨历史真实记录按题号和整组调用参数去重。同一题的不同问法重复计入，使用上次整体技术组的统一文档排序与已有等价证据。SQL 在前五组的提升集中于同一道 PG16/17 比较题。最后一组手工固定版本和查询，包含四个语法定位目标与三个反例。真实语法题组使用原比较题、四个定位问题和一个缺版问题，补测问句显式指明文档版本。各组都属于开发诊断，不能解释为独立留出准确率。

整体技术组中，直接将长查询缩到首个共同术语只有 19/27，丢失两个旧事实。只在空结果时缩短仍为 20/27。无限定地做多词补查会在前五组无答案查询上多返回 21 个片段。限定产品后没有净增无答案片段，早期开发组正文仍增加约 57%。限制为两段会失去诊断组 NOWAIT 的两个事实。以上理由支持暂不修改默认检索。

## 代码和复核

- [关键词服务](../backend/app/services/knowledge_keyword_search.py) 在原有 SQLite 排序前加入实验产品范围，另增加唯一语法标题定位。[搜索路由](../backend/app/api/knowledge.py) 沿用同一授权快照，原来直接返回的结果可显式请求补充。无新表、模型或依赖。
- [选取条件](../experiments/dsh-local/plugins/memory-tools/src/knowledge-coverage.ts) 从问题和查询中提取实验条件。[插件](../experiments/dsh-local/plugins/memory-tools/src/index.ts) 和 [客户端](../experiments/dsh-local/plugins/memory-tools/src/client.ts) 在原关键词接口上按配置传递条件并验证最后一条引用。内部选项 `knowledgeTechnicalCoverage` 和 `knowledgePostgresSyntax` 都默认关闭。模型工具参数不变。
- [真实对照运行器](../experiments/dsh-local/evals/knowledge-plugin-ab.mjs) 新增多词和 SQL 填空两种独立模式，校验语料和题集。新增[语法题](../evals/cases/asterism-knowledge-syntax-probes-v1.json)、[交叉回放](../evals/replay_knowledge_literal_focus.py) 和[评分核对](../evals/test_knowledge_literal_focus.py)。
- [后端测试](../backend/tests/test_knowledge_coverage.py)、[策略测试](../experiments/dsh-local/plugins/memory-tools/test/knowledge-coverage.test.mjs) 和[原生工具测试](../experiments/dsh-local/plugins/memory-tools/test/tools.test.mjs) 覆盖版本、权限、重复标题、替换、必含词、输出容量与真实 DSH 工具送达。针对性后端 51 项、Node 74 项、评分相关 8 项均通过。Starlette 仍提示 httpx 测试客户端弃用。
- 多词真实评分（本地 `evals/results/asterism-knowledge-technical-coverage-live-2026-12-13.json`）、语法真实评分（本地 `evals/results/asterism-knowledge-postgres-syntax-live-2026-12-13.json`）、逐次回放（本地 `evals/results/asterism-knowledge-literal-focus-2026-12-13.json`）。原始对话、测试索引和冻结语料仅存本机。没有写正式知识库。

仓库根目录运行 `backend/.venv/Scripts/python.exe -m unittest discover -s evals -p test_knowledge_literal_focus.py`，校验结果汇总、查询与引用。缺少本机原始记录时会跳过重评分。Node 测试运行 `node --test experiments/dsh-local/plugins/memory-tools/test/knowledge-coverage.test.mjs experiments/dsh-local/plugins/memory-tools/test/tools.test.mjs experiments/dsh-local/evals/knowledge-plugin-ab.test.mjs experiments/dsh-local/evals/knowledge-source-gap.test.mjs`。后端测试运行 `backend/.venv/Scripts/python.exe -m pytest backend/tests/test_knowledge.py backend/tests/test_knowledge_coverage.py backend/tests/test_knowledge_retrieval_baseline.py backend/tests/test_knowledge_vector_search.py -q`，向量测试需要已安装 Chroma 的环境。

保留本机快照时可用 `backend/.venv/Scripts/python.exe -X utf8 evals/replay_knowledge_literal_focus.py experiments/dsh-local/.state/technical-query-recheck.json --transfer --crossover experiments/dsh-local/.state/knowledge-plugin-ab-technical-coverage-dec13/report.json --syntax-crossover experiments/dsh-local/.state/knowledge-plugin-ab-postgres-syntax-dec13/report.json` 离线再现。输出文件必须不存在。只做关键词回放，不调用外部模型。

下一步只建议对新版语法预留做一轮未参与调试的独立命令对照，核对完整回答和被替换片段中的信息损失。
