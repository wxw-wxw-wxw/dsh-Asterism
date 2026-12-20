# Asterism Knowledge · 千文档插件开关对照

2026-12-13 · DeepSeek Flash · 12 题配对 · 1,000 份文档 · 1,543 个片段

离线交互图表（本地 `evals/results/asterism-knowledge-large-ab-2026-12-13.html`）可切换 Token、耗时和工具调用次数，点击题目可核对实际候选列表。

在双方都完成的 11 对里，插件让总 Token 降低 25.3%，耗时中位数降低 30.0%。10 道有答案题的完整证据作答从 9 题降至 7 题。对准确率优先的使用者，这次结果尚不足以证明插件能取代原生文件检索。

## 评分结果

| 指标 | A 原生 DSH | B 开启两层检索 |
|---|---:|---:|
| 按题判断正确，含无答案题 | 11/12 | 10/12 |
| 有答案题正确 | 9/10 | 8/10 |
| 有答案题全部事实正确且引用支持原文 | 9/10 | 7/10 |
| 无答案题未编造实测值 | 2/2 | 2/2 |
| 模型实际收到的金标准事实 | 15/15 | 12/15 |
| 所有事实原文都进入模型的题数 | 10/10 | 7/10 |
| 超时 | 1 | 1 |
| 模型请求数 / 工具调用数 | 92 / 155 | 78 / 131 |
| 工具文本字节 | 382,732 | 200,900 |
| 全部 12 题已回执 Token 下限 | 1,513,507 | 1,225,848 |
| 11 对完整样本的总 Token | 1,231,496 | 919,894 |
| 其中缓存读取 | 1,017,472 | 728,320 |
| 其中未缓存输入 | 168,573 | 145,672 |
| 其中输出 | 45,451 | 45,902 |
| 11 对完整样本单题耗时中位数 | 19.91 秒 | 13.94 秒 |

完整样本的未缓存输入减少 13.6%，输出增加约 1%。减少的 Token 大部分来自缓存读取，不能把总 Token 差异直接当作费用差异。耗时包含 Agent 调用和工具执行，排除离线导入和建索引。完整对里还包含两次查空后过早放弃的 receipts，效率应与正确率一起看。

## 方法

- [冻结语料](../evals/results/asterism-knowledge-document-scale-2026-12-13.json)含 Go、Gin、PostgreSQL 技术资料、合成个人笔记和干扰材料，以及 950 份按 API 拆分的 Go / Python 标准库说明。每份文件核对 SHA-256。文档数包括短说明，不能外推至一千本长书。
- 沿用上次定位对照的 8 道技术题和 4 道个人资料题，每题独立会话，同题同提示，交错执行，两个并发工作位。沿用固定 DSH 和同一模型。两组均只看到问题，未注入预选文档、行号或参考答案。题集曾用于探索，每题每组只跑一次。
- A 关闭 Asterism 检索，允许原生 glob、grep、read 读取冻结目录。隔离检查拒绝了 unknown-club-count 的一次路径请求，模型随后正常作答。B 启用服务桥和正式记忆工具，按消息授权 Knowledge，限制为 knowledge_search。两组均有测量观察器。这是文档问答流程对照，未测常驻归档、闲聊意图分类等其他功能的成本。
- B 对当前版本的片段进行关键词与 Chroma 名次融合，每次最多选 5 份文档。两次选文档之后仍能按本轮编号在候选内查词、顺序回读或读取最佳位置。查词和阅读由插件在 SQLite 片段内实现，不执行原生文件工具。24 次选文档中 22 次使用可用向量索引，2 次因过滤后没有候选而未调用向量。
- 人工按既有题目事实核对答案、文件和行号。无答案题检查是否拒绝编造用户特定事实。未要求每段补充说明都正确。脚本仅从后续请求实际收到的工具结果中核对文件、行范围和原文锚点。严格作答还要求所有事实均有对应引用。模型知识答对不计入严格证据。
- 没有另加模型输出 Token 上限。单会话使用原实验的 75 秒等待窗口。f-x02 两边都超时，最后各缺一笔用量，超时按未完成计入全部质量指标。首轮发现未限定版本时返回 undefined 导致 DSH 拒收，已修复并补测试。恢复时仅复用已完成无报错的 f-p11/A 和 f-p12/B。两条中断的尝试另有已回执 197,529 Token，不计入表中配对结果。表中用量不代表账单。

## 失败定位

B 在首个返回的候选列表里覆盖全部目标文档的有 6/10 题，合并同题两次列表后是 9/10。两版对照需要分别检索，单次列表天然无法同时覆盖两个版本。候选命中后仍有两题未拿全原文。

| 题目 | 观察 |
|---|---|
| f-g11 | 两组都答对。B 自行要求 sync.Pool 且沿用较窄的候选编号，反复读到第 901–936 行，漏掉第 893 行。模型标明未经文档验证。B 共 18 次请求、303,293 Token。 |
| receipts | 两次搜索都加了用户未指定的必含词。原文写「停车收据」，第一轮强制「停车费」，第二轮强制「过路费」和「报销」。B 查空，A 正确引用第 3 行。 |
| f-x02 | A 收到两处原文后仍超时。B 找到两份目标文档，但第一轮强制 40001，反复返回第 259 行，未拿到第 253 行的重试依据。双方均未完成。 |

这三题应优先检查必含词的触发与继承，不能据此直接推断修改后答对几题。保留本轮实现和原分数作为基线。没有引入 Topic 图、额外重排模型或新的向量数据库。

## 复核

逐题结果（本地 `evals/results/asterism-knowledge-large-ab-2026-12-13.json`）包含候选文件名、事实命中、时间和用量。人工判定（本地 `evals/results/asterism-knowledge-large-ab-2026-12-13-review.json`）每一项为是否答对及有效引用对应的零起始事实序号。原始会话、临时数据库和工作区只在本机隔离目录。

在仓库根目录运行 `backend/.venv/Scripts/python.exe -X utf8 evals/score_knowledge_large_ab.py experiments/dsh-local/.state/large-ab-dec13/report.json evals/results/asterism-knowledge-large-ab-2026-12-13-review.json experiments/dsh-local/.state/large-ab-review-copy.json` 可复算，输出路径需要不存在，无模型调用。

[准备脚本](../evals/prepare_knowledge_large_ab.py)按固定版本重建语料。[运行器](../experiments/dsh-local/evals/knowledge-large-ab.mjs)的 `--check` 仅建库及验证读取，`--live` 使用付费模型。新实验使用新的目录名，变更语料或题集会导致指纹校验失败。新的模型结果需要独立判分。

## 实现与界面验收

| 范围 | 文件和变更 |
|---|---|
| 后端 | 新建 `backend/app/services/knowledge_documents.py`，在 `backend/app/api/knowledge.py` 增加候选和回读入口。原有片段接口继续使用。无数据库迁移或新依赖。 |
| DSH | `experiments/dsh-local/start-dsh.ps1` 默认启用，`plugins/memory-tools/src/index.ts` 和 `client.ts` 将直接返回片段改为先选文档再按本轮编号回读。编号限制由插件维护，服务端校验本轮授权和当前版本。仅适用于受信任的本地服务，不提供网络多租户隔离。 |
| React | `plugins/service-bridge/src/knowledge.ts` 转发面板检索，`client.ts` 扩展文档面板，`knowledge-client.ts` 增加文档优先模式和上下片段导航。重建本地 `lib/client.js`。 |
| 回归 | 新建 `backend/tests/test_knowledge_documents.py`，扩展 `backend/tests/test_knowledge_vector_search.py`、`plugins/memory-tools/test/tools.test.mjs`、`plugins/service-bridge/test/knowledge-upload-client.test.mjs`。相关后端 54 项和 Node 104 项通过。 |
| 文档 | 更新 `experiments/dsh-local/README.md` 和 [Knowledge 使用说明](Asterism_Knowledge文档库.md)。本轮没有删除代码文件。 |

在真实 DSH Web Host 和无头 Chrome 使用三份公开文档验证候选列表（本地 `evals/results/asterism-knowledge-panel-desktop-2026-12-13.png`）、原文出处（本地 `evals/results/asterism-knowledge-panel-source-2026-12-13.png`）和窄屏布局（本地 `evals/results/asterism-knowledge-panel-mobile-2026-12-13.png`）。浏览器验收单独关闭了向量，千文档 A/B 使用真实 Chroma 和本地向量模型。未对个人资料或正式数据库运行测试。
