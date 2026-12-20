# 工程记忆基础检索：EM-008

日期：2026-11-07。范围：轮次检索资料、项目内查询和原文定位。Phase 1 不变。

## What Changed

按用户确认的 [决策 0007](decisions/0007-turn-level-retrieval-terms.md)，每个新接受的完整轮次保存关键词、检索别名、可见文本和来源范围；查询按事件汇总。

保存流程：原来的辅助分析在同一次请求中生成 `retrieval.keywords / aliases` → 缓存成功结果 → 在同一 SQLite 事务写入事件、原文、收据与检索资料。任何一步失败整体回滚。已经成功接受的轮次重试不会覆盖用户随后调整的词表。

查询行为：

- 默认只查当前项目内 active + sealed 事件；`phase=all` 可审计进行中的事件，`status=all` 可审计 Release 历史。
- 支持关键词、别名、标题/摘要/可见文本，以及类型和带时区时间范围筛选；时间条件使用轮次来源的发生区间重叠，不使用资料修改时间。
- 原文检索投影排除原生上下文注入、reasoning、provider stream，仅包含人工消息、助手可见文本、工具调用名称/参数及可见结果。独立原始副本仍保持完整。
- 命中事件标题/摘要时，只报告事件级原因；不推断具体哪轮提供了该事实。命中词表/原文时，附上轮次及原文入口。
- 默认最多 5 个事件，可调至 20；每个事件最多展示 3 个命中轮次，附总命中轮次数。摘要最多 600 字符加省略号，原文预览最多 240 字符加省略号。
- 返回 `version_validity: unchecked`。DSH 来源格式版本不能证明工程结论适用于当前代码；查询结果仍需核对原文与当前工程。
- 用户可单独替换轮次的关键词/别名；正式摘要和原文不改动。Delete 级联删除检索资料，保留的去重收据不存词和正文；Release 保留全部资料，默认不被召回。

首版将字符串作 Unicode NFKC + casefold 规范化后进行字面子串匹配，支持中文和大小写/全半角。别名辅助同义表达，不是任意语义理解或拼写纠错。`%`、`_` 和 SQL 形状的输入均视为普通文字。

排序为可解释规则：关键词精确/子串 60/40，别名精确/子串 50/30，标题 20，摘要 15，可见原文 10；事件取最大分，再按事件发生时间倒序及 ID 排序。分数不是可信度、概率或模型准确率。频率、保留标记和资料编辑时间不增加工程检索排名。

## Files Changed

Created：

| File Path | New Code / 内容 | Reason |
| --- | --- | --- |
| `backend/app/models/turn_search.py` | `TurnSearch` 独立表，关联项目/事件及收据，级联删除 | 词和正文不能留在删除后仍保留的收据上 |
| `backend/app/schemas/retrieval.py` | 检索词、过滤条件和有界结果契约 | 明确输入限制、命中层级及来源入口 |
| `backend/app/services/retrieval.py` | 可见文本投影、项目内规则查询、词表管理、原文定位 | 使用现有 SQLite，避免新依赖和不透明排名 |
| `backend/app/api/retrieval.py` | 项目检索、轮次资料及原文路由 | 提供可手工核查的接口，暂不加入 Agent 工具 |
| `backend/tests/test_retrieval.py` | 21 项回归（含参数化情况） | 验证范围、生命周期、兼容性和证据定位 |
| `docs/decisions/0007-turn-level-retrieval-terms.md` | 用户选择与实现约束 | 保留决策依据 |
| `docs/MemoryHub_工程记忆基础检索_EM008.md` | 本说明 | 记录范围、验证与限制 |

Modified：

| File Path | Original Code / 内容 | New Code / 内容 | Reason |
| --- | --- | --- | --- |
| `backend/app/models/__init__.py` | 注册现有模型 | 注册 TurnSearch | 启动时创建新增表 |
| `backend/app/schemas/turns.py` | 五字段分析结果 | 增加可选 retrieval | 接受新输出，也接受旧成功缓存 |
| `backend/app/services/turns.py` | 事务保存事件、原文与收据 | 同事务保存检索资料；缺少新字段时沿用旧哈希 | 不产生半完成索引，不破坏旧请求重试 |
| `backend/app/main.py` | 现有三组 API | 注册检索路由 | 提供新接口 |
| `experiments/dsh-local/plugins/turn-analysis/src/index.ts` | 单轮分类与摘要 | 同次请求生成本轮检索词，验证可选字段 | 不额外调用模型，不混入之前轮次的词 |
| `experiments/dsh-local/plugins/turn-analysis/test/analysis.test.mjs` | 13 项契约检查 | 增加词表输出、非法形状和旧输出兼容检查 | 验证新旧分析契约 |
| `experiments/dsh-local/plugins/turn-capture/test/processor.test.mjs` | 写入故障后复用摘要缓存 | 同时验证词表缓存、恢复与查询定位 | 保证新字段完整通过协调链路 |
| `experiments/dsh-local/plugins/turn-analysis/README.md` | 原分析契约 | 补充检索词与当前测试范围 | 避免把离线检查误称为模型质量验收 |
| `backend/README.md` | 事件/流接口说明 | 新增查询参数和回查说明 | 方便手工验证 |
| `README.md`、`AGENTS.md`（仅进度事实） | 查询尚未实现 | 同步 EM-008 实际能力和限制 | 不改变仓库原则 |
| `docs/MemoryHub_工程记忆分阶段实施方案_v0.1.md` | EM-008 待实施 | 标注已实现，EM-009 仍待做 | 不把服务 API 等同 Agent 可用工具 |
| `docs/MemoryHub_工程记忆设计总览_v0.1.md` | 关键词粒度未细化 | 明确每完成轮次保存、按事件汇总 | 对齐用户选择 |

Deleted：无。没有新增依赖，没有改写旧模型验收证据或封存摘要。

## Why

事件是主要回顾单位，轮次是准确定位证据的最小已知边界。因此把检索资料放在轮次上、把结果汇总到事件，能同时保留可读的结果和可追溯的细节。可修改的检索元信息也不需要引入摘要修订系统。

当前项目规模用范围筛选后的 Python 规则扫描即可验证需求；没有性能证据要求 FTS、分词服务或向量基础设施。代价是查询开销随候选轮次数增长，后续有真实性能证据再优化。

## How to Test

在 `D:\computer\MemoryHub\backend` 运行（不调用模型）：

```powershell
.\.venv\Scripts\python.exe -m pytest -q
```

**80 passed**。包含项目隔离、事件/会话归属、中文/别名/错误码、字面通配符、按事件汇总、摘要命中不伪造来源、时间及类型筛选、Release 排除、词表修改后重试、旧请求哈希、事务回滚、删除清理与防重放、文件数据库重开、结果长度与分页，以及旧式临时摘要兼容。仍有既存 Starlette/httpx 弃用提示。

在 `D:\computer\MemoryHub\experiments\dsh-local` 运行（全部离线，模型为测试替身）：

```powershell
node --experimental-strip-types --test plugins/turn-analysis/test/*.test.mjs plugins/turn-capture/test/*.test.mjs plugins/turn-probe/test/*.test.mjs plugins/service-bridge/test/*.test.mjs evals/four-events.test.mjs
```

**62 passed**，包括 15 项分析契约和 8 项验收工具检查。缓存恢复用真实临时 FastAPI + SQLite 验证新词可查询，模型调用次数仍为一次替身调用。未新增付费模型分析。

本机运行核对：修改前已备份至忽略目录 `.state/backups/before-em008-20261107T142816198319Z.sqlite3`。后端已在 `http://127.0.0.1:8000` 启动，health 为 ok，OpenAPI 包含搜索与词表路由，可通过 [接口文档](http://127.0.0.1:8000/docs) 查看。新表自动创建、外键检查通过；正式库 projects / events / records / receipts / search 均为 0，没有放入测试事件或替用户开启项目。DSH Web 本次没有启动。

手工验证：

1. 在后端 `/docs` 先列出项目和事件。只有本版本新接受的完整轮次才有检索资料；人工事件不会凭空生成轮次边界。
2. GET `/projects/{project_id}/search?q=表头&channel=aliases`。进行中的事件需显式增加 `phase=all`。返回空 `events` 表示没有命中，不补编答案。
3. 查看 `matched_fields`、命中词、轮次范围和来源发生时间。沿 `metadata_path` 查看词表，沿 `records_path` 读取该轮原始 JSON（默认 50 条、最多 200 条，支持 offset）。
4. 对轮次入口的 `/terms` 执行 PUT，例如 `{"keywords":["parseCSV"],"aliases":["表头不匹配"]}`。两组词表整体替换，省略的组视为空；数组最多各 12 项、词最多 96 字符，去重后保留首个展示形式。
5. 再查旧词/新词，检查摘要与原文没有变化。Release 后默认查询应消失、`status=all` 仍能回顾；Delete 后词表和原文都应消失，旧轮次重放返回 410。

## Known Limitations

- 尚无 DSH Agent 的 `memory_search / memory_read` 工具、自动检索/注入、上下文替换、Token 节省证据、管理页或三维图。搜索和阅读也不计为 Agent 实际采用次数。
- 这次没有真实模型验收新词生成质量。旧 EM-007-C 的 PARTIAL、EM-007-D 的两例定向 PASS 保持原范围，不外推到新输出或总体召回质量。
- 检索词复用同次分析会增加输出内容，共享既有 2,048 Token 输出预算；不是零额外 Token。输出截断仍按既有规则暂停，不把残缺结果当成功。
- 旧版本已接受的轮次、人工事件没有自动回填检索资料，不能保证通过新入口搜全旧库；已有原文接口继续可用。新接受的旧缓存会保存空词表和可见文本，不额外付费补词。
- 无跨项目关联、向量/Embedding、编辑距离、自动代码失效检测、替代关系推导。别名只在已经保存时有用；摘要和别名均可能有模型错误，原文与当前代码才是核对依据。
- 范围过滤不等于身份认证；服务面向可信 localhost 调用方。筛选 active 也不代表内容在当前代码版本有效。
- 时间筛选要求轮次来源区间重叠；事件标题/摘要是事件整体资料，只能返回事件级命中，不能据此确定某个细节恰好发生于筛选区间。
- 结果条数与字符上限是检索 API 的边界，不是完整模型 Token Budget。原文详情是分页原始记录，尚无 Agent 输出字节预算。
- 本次只提供服务 API，不替用户启用任何真实项目的自动记录或分析。

## Architecture Impact

None（架构基线与核心 Invariant 不变）。数据层在现有 SQLite 中增加可删除的轮次检索资料表，分析输出增加向后兼容的可选字段；具体决定已获用户确认并记录于决策 0007。Phase 1、只读封存、Scope Isolation、长期状态控制与 Release / Delete 语义保持。

## Suggested Next Smallest Step

EM-009：将现有项目内查询和指定片段读取封装成 DSH 的只读记忆工具，固定项目绑定、限制输出，并验证 Agent 缺少依据时能查询后回读原文。暂不同时替换有效历史。
