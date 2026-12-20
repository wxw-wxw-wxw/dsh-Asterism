# EM-014-V 百炼重排与事件内回查

## What Changed

`GET /projects/{project_id}/search/reranked` 使用现有 FastEmbed 快照生成查询向量。先合并项目内字面检索和 Chroma 候选，最多将 8 条有效封存事件的标题及各 1,200 字符以内的摘要和查询发给百炼 `qwen3-rerank`。达到已配置门槛的结果最多返回 3 条，也可返回空。结果返回前重新核对事件生命周期和内容。向量候选额外复查就绪状态与输入指纹。 [百炼文本排序接口](https://help.aliyun.com/zh/model-studio/text-rerank-api)

字面 `/search` 增加可选 `event_id`。在该模式只匹配指定事件的逐轮关键词、别名及可见文本，返回真实的 `session_id` 和 `end_seq`。DSH 可用这些字段继续调用 `memory_read` 的 `source` 模式。项目范围、有效状态和回读预算沿用现有规则。

DSH `memory_search` 默认执行字面检索。使用 `-RerankedSearch` 后，Agent 可显式调用 `mode="reranked"`，该模式仅用于项目范围内的查询和结果数量设置。云端故障返回 `unavailable`，Agent 可以再发起字面查询。指定 `event_id` 的轮次检索始终走本地字面入口。

## Files Changed

| 文件 | 变更 |
| --- | --- |
| `backend/app/schemas/retrieval.py`、`backend/app/services/retrieval.py` | 项目字面查询增加单事件轮次限定，新增重排响应字段。 |
| `backend/app/services/vector_embedding.py`、`backend/app/services/vector_indexing_worker.py`、`backend/app/main.py` | 同一个已配置的 FastEmbed 实例用于索引和查询，模型加载完成后提供给检索入口。 |
| `backend/app/services/dashscope_rerank.py`、`backend/app/services/reranked_retrieval.py`、`backend/app/api/retrieval.py` | 新增百炼 HTTP 适配、候选合并、分数校验与过滤和本地 API。 |
| `backend/.gitignore`、本机 `backend/.env.rerank` | 本机凭据文件和 Git 排除规则。 |
| `experiments/dsh-local/start-dsh.ps1`、`plugins/memory-tools/src/client.ts`、`plugins/memory-tools/src/index.ts` | 增加显式启用、独立云端模式和事件内回查参数。 |
| `backend/tests/test_reranked_retrieval.py`、`backend/tests/test_vector_embedding.py`、`plugins/memory-tools/test/tools.test.mjs` | 验证精确轮次、范围、阈值、本地查询向量、故障及查询期间状态变化。 |
| `evals/calibrate_dashscope_rerank.py`、本文、分阶段方案 | 提供固定合成数据校准及接入说明。 |
| `backend/README.md`、`plugins/memory-tools/README.md` | 说明 API 和 DSH 工具的使用入口。 |

## Why

已建事件向量可以复用。重排评估只改变候选的评分和放行，逐轮定位继续使用现有原文索引。百炼分数主要表示同一次请求里的相对相关性。跨查询的放行门槛需要拿固定候选规模和任务样例验证。配置暂不提供默认分数。

## How to Test

在百炼控制台取得当前工作空间的 DashScope HTTP Base URL，把 `DASHSCOPE_API_KEY` 和 `DASHSCOPE_HTTP_BASE_URL` 填入本机 `backend/.env.rerank`。Base URL 形如 `https://<WorkspaceId>.cn-beijing.maas.aliyuncs.com/api/v1`。进程环境中已设置的同名变量优先。 [Base URL 总览](https://help.aliyun.com/zh/model-studio/base-url)

从仓库根目录运行下面的校准命令。它只发送预先固定的 28 条合成查询及其合成候选，复用已归档的混合顺序。校准组定门槛，留出组记录正确命中和无目标误报。报告用新文件保存。

```powershell
& 'backend/.venv/Scripts/python.exe' evals/calibrate_dashscope_rerank.py --output evals/results/dashscope-rerank-zh-v1.json
```

用验收通过的数值设置 `MEMORYHUB_RERANK_MIN_SCORE`，范围为 `(0, 1]`。启动已有 Chroma 和 FastEmbed 配置的后端，使用与建索引时相同的模型快照，再用下列方式启动 DSH。

```powershell
pwsh -NoProfile -File D:/computer/MemoryHub/experiments/dsh-local/start-dsh.ps1 -MemoryProjectId (Read-Host 'MemoryHub 项目 ID') -RerankedSearch
```

Agent 先用 `memory_search` 的 `mode="reranked"` 找事件。查细节时以返回的事件 ID 和关键词调用字面 `memory_search`，再用命中的会话和日志位置调用 `memory_read`。

## 百炼实测

北京共享地址返回 HTTP 200，`qwen3-rerank` 对连通性样例的两条摘要均返回分数，正确候选排第一。随后完成全部 28 条固定合成查询，云端阶段 p50 为 3.40 秒，p95 为 3.67 秒。未过滤时，原混合候选和百炼重排都在 8/8 条留出正例中找对首位。 逐条结果（本地 `evals/results/dashscope-rerank-zh-v1.json`）

| 门槛 | 校准组正例命中 / 无目标误报 | 留出组正例命中 / 无目标误报 |
| --- | --- | --- |
| `0.7436605137718452`，校准组零误报 | 4/6、0/6 | 5/8、0/8 |
| `0.581`，试用 | 6/6、1/6 | 7/8、0/8 |

`0.581` 是看完严格门槛结果后，对「校准组允许一条无目标查询返回候选」做的补充分析。留出组结果用于描述这批数据。需要另一批样例验证这个门槛能否复现。该值适用于显式启用的按需查找试用。

## Known Limitations

后端完整回归 252 项、DSH 记忆工具回归 23 项通过。真实百炼实测使用固定合成数据。现有单事件查轮次采用字面文本和别名。重排模式最多返回一页，按需调用。历史内容的当前版本适用性由 Agent 结合当前代码确认。

## Architecture Impact

沿用现有 FastAPI、SQLite、Chroma、模型空间和历史回读。新增显式启用的百炼查询依赖。启用后该模式将查询与候选标题、摘要发给百炼。持久化表结构和现有向量格式保持兼容。

## Suggested Next Smallest Step

在另一个合成项目中用试用门槛跑一次 DSH 原文回查，观察自动采用、漏报和完整工具调用耗时。
