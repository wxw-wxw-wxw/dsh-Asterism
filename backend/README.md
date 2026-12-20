# Asterism Backend

Asterism Backend 提供 FastAPI、SQLite 记忆存储，以及工程事件与原文副本接口。

## Current Phase

**Phase 1 - Core System Implementation**

Task 002 已实现最小 Memory Core；EM-004 / EM-005 增加 Project、EngineeringEvent、EventRecord，与原有 MemoryItem 共用 SQLite，保留既有 Memory API。数据库默认保存在 `backend/memoryhub.db`，也可以通过 `MEMORYHUB_DATABASE_URL` 覆盖 SQLite URL。

## Requirements

- Python 3.10+

以下命令均在 `backend/` 目录中运行。

## Install

```powershell
python -m pip install -r requirements.txt
```

## Run

只使用 DSH 的现有事件时间线时，插件可以随 DSH 自动启动本地服务。独立 API 开发和外部服务模式用下方命令。 [DSH 一键启动](../docs/MemoryHub_DSH插件本地服务自动启动.md)

```powershell
python -m uvicorn app.main:app --host 127.0.0.1 --port 8000 --reload
```

服务启动后，可以访问 `http://127.0.0.1:8000/health`。预期响应：

```json
{
  "status": "ok"
}
```

### 可选 Chroma 向量索引

安装额外依赖后，可通过 `MEMORYHUB_CHROMA_PATH` 启用本地持久化 Chroma。相对路径以 `backend` 为基准。单个后端进程直接打开该目录。

```powershell
python -m pip install -r requirements-vector.txt
```

```powershell
$env:MEMORYHUB_CHROMA_PATH = '.chroma'; python -m uvicorn app.main:app --host 127.0.0.1 --port 8000
```

`GET /health/vector-index` 在库可用且配对成功时返回 `{"status":"ready"}`，默认返回 `{"status":"disabled"}`。索引连接失败、配对不匹配或旧库待确认时返回 `503`。配对问题可以从启动日志中的 `original_store_confirmation_required` 或 `store_mismatch` 判断，SQLite API 仍可使用。

如果同一个 SQLite 已通过 Knowledge 向量功能自动配对，请将 `MEMORYHUB_CHROMA_PATH` 指向这个原库，再启用工程事件向量。自动配对的默认目录在 SQLite 文件旁，名称为 `<数据库文件名>.chroma`。两个功能可以共用目录，各自使用隔离的 Chroma 集合。 [Knowledge 启用与清理](../docs/Asterism_Knowledge文档库.md#使用向量搜索)

首次启用时，没有已绑定模型的索引任务或待清理任务的 SQLite 数据库会自动配对。已有历史任务时，先停服务，确认 `MEMORYHUB_DATABASE_URL` 选择了原 SQLite 数据库且 `MEMORYHUB_CHROMA_PATH` 指向历史上实际写入的 Chroma 库，再在 `backend` 执行下面的命令并重启。配对随 Chroma 库保存，整体搬目录后可使用新路径。 [库配对与迁移实施记录](../docs/MemoryHub_向量库配对_EM014K.md)

```powershell
python -m app.confirm_vector_store --confirm-original
```

索引接受已计算的向量，并按项目与模型版本隔离。工程事件可通过内部索引执行器写入，DSH 语义检索留给后续接线。 [接入记录](../docs/MemoryHub_Chroma向量库接入_EM014C.md)

新封存的事件会在 SQLite 同一事务登记一条待建向量任务，任务中只保存标题和封存摘要的输入指纹。登记不依赖 Chroma 已启动，事件封存后仍可参加关键词查询。任务失败可内部记录阶段、原因码和时间。现有封存事件的补建属于后续步骤。 [任务登记实施记录](../docs/MemoryHub_封存向量任务登记_EM014D.md)

`GET /projects/{project_id}/events/{event_id}/vector-index` 返回最近登记的任务状态 `not_registered`、`pending`、`failed` 或 `ready`。失败时可返回 `failure_stage`，取值为生成向量、写入索引、核验索引对应的内部标识。该接口从 SQLite 读取，已删除或其他项目的事件返回 404。 [索引状态实施记录](../docs/MemoryHub_向量索引状态_EM014E.md)

后台执行器可通过内部服务按项目领取待建任务。首次领取在同一 SQLite 事务绑定模型标识和维度，并发放有到期时间的凭据。凭据过期后，同一模型可重新领取。已绑定任务的失败登记需要有效凭据。 [领取与模型绑定实施记录](../docs/MemoryHub_向量任务领取_EM014F.md)

### 可选本地 Embedding 执行器

```powershell
python -m pip install -r requirements-embedding.txt
```

内部调用方通过 `FastEmbedEncoder` 配置模型名称、修订号和本地快照目录，使用 `encoder.space` 领取同一模型的任务。`VectorJobEmbeddingExecutor(SessionLocal, encoder)` 在推理前后核对凭据、项目、模型和输入指纹，生成内存中的归一化向量。推理失败时记录固定原因码。 [实施与本地模型复验](../docs/MemoryHub_向量任务执行_EM014G.md)

同时配置 `MEMORYHUB_EMBEDDING_MODEL`、`MEMORYHUB_EMBEDDING_REVISION` 和 `MEMORYHUB_EMBEDDING_MODEL_DIR` 后，配对通过的服务会用指定本地快照处理待建任务。模型目录的相对路径以 `backend` 为基准。后台先查已有向量，缺少匹配记录时才推理，读回核验通过后确认就绪。未配置模型时任务保留在 SQLite。 [索引后台实施记录](../docs/MemoryHub_向量修复与检索边界_EM014O_R.md)

删除工程事件时，SQLite 同事务为该事件已绑定的各个模型空间登记精确清理任务。接口删除成功表示 SQLite 已提交。启用 Chroma 且配对验证通过后，服务在后台恢复待处理任务，并每轮结束后等待约 5 秒再检查。读回确认事件 ID 不存在后移除任务。故障时保留任务，下轮重试，其他项目仍可继续。 [自动清理实施记录](../docs/MemoryHub_向量清理调度_EM014L.md)

需要核对 SQLite 与 Chroma 时，先停服务并选中已配对的两个数据库，在 `backend` 执行以下命令。结果是 JSON，读取异常单独列在 `failures`。命令只报告差异和故障。 [双向对账实施记录](../docs/MemoryHub_向量双向对账_EM014M.md)

```powershell
python -m app.reconcile_vector_store
```

如需将本次确认的孤立向量登记到精确清理队列，在相同配置下显式加上 `--enqueue-orphans`。结果的 `orphan_cleanup` 字段列出入队、跳过和失败情况。服务下次启动并通过配对验证后处理队列。 [孤立向量入队实施记录](../docs/MemoryHub_孤立向量清理入队_EM014N.md)

```powershell
python -m app.reconcile_vector_store --enqueue-orphans
```

对账确认缺失或不匹配时，可以用 `--requeue-event EVENT_ID` 重排单个事件的受影响任务。已经失败且绑定模型的任务可以用 `--retry-failed-job JOB_ID` 显式重试。两者都沿用任务原来的模型和输入身份。自动对账每 24 小时运行，日程跨重启保留。读到故障、一个集合出现多处差异或整个集合缺失时，相关问题留待检查。 [修复与对账实施记录](../docs/MemoryHub_向量修复与检索边界_EM014O_R.md)

## Memory API

- `POST /memories`
- `GET /memories`
- `GET /memories/{id}`
- `PATCH /memories/{id}`
- `POST /memories/{id}/release`
- `POST /memories/{id}/reactivate`
- `DELETE /memories/{id}`

`GET /memories` 支持按 `type`、`status`、`scope_type` 和 `scope_id` 过滤。

## Engineering Event API

### 多库目录

本地服务启动时升级旧 SQLite，并初始化唯一的 Chat 库。已有工程项目沿用原 UUID，旧 `/projects` 入口继续提供绑定了目录的工程项目。新版库目录可查看 Chat、旧工程库和用户新建库。 [正式迁移与验收](../docs/MemoryHub_正式多库迁移与库目录.md)

| 方法 | 作用 |
| --- | --- |
| `GET /libraries` | 列出库，返回 ID、名称、类型、可空目录和采集状态。 |
| `GET /libraries/{library_id}` | 查看单个库。 |
| `POST /libraries` | 用 `{"name":"开发笔记","kind":"custom"}` 创建库。`kind` 可选 `project` 或 `custom`，默认 `custom`。新库初始无目录，采集关闭。 |

在 [交互式 API 文档](http://127.0.0.1:8000/docs) 中可以手工调用。另有默认关闭的 DSH 自动采集与分析协调，使用下方 Stream API；有效上下文注入尚未实现。

| 路径 | 方法与用途 |
| --- | --- |
| `/projects` | POST 创建项目；GET 列出项目 |
| `/projects/{project_id}` | GET 查看；PATCH 名称或记录开关 |
| `/projects/{project_id}/events` | POST 创建进行中事件；GET 列表 |
| `/projects/{project_id}/events/{event_id}` | GET 查看；PATCH 类型、标签、保留标记；DELETE 事件及本库副本 |
| `.../{event_id}/working-summary` | PUT 更新进行中临时摘要 |
| `.../{event_id}/records` | POST 追加原文副本；GET 分页回查 |
| `.../{event_id}/records/{record_id}` | GET 查看指定副本 |
| `.../{event_id}/seal` | POST 封存正式结构化摘要 |
| `.../{event_id}/release` | POST 保留历史，标为不再有效 |
| `.../{event_id}/reactivate` | POST 将 Released 事件恢复为有效 |

其中 `...` 代表 `/projects/{project_id}/events`。事件列表默认 `status=active`，可显式使用 `released` 或 `all`，并可按 `phase=open|sealed` 筛选。事件及来源列表支持 `limit=1..200`（默认 50）、`offset>=0`。事件按发生时间、来源按 Session ID 与 event seq 排序；本版未实现关键词或时间范围查询。

事件时间线使用 `GET /projects/{project_id}/timeline`，返回项目名、轻量事件行和 `next_offset`。`status` 默认为 `all`，也接受 `active`、`released`。`order` 接受 `newest`（默认）或 `oldest`。按最早来源发生时间排列，尚无来源时使用创建时间。分页默认 20 条，时间相同时使用事件 ID 保持稳定顺序。响应只包含事件元信息。

事件的 PATCH、`POST .../release`、`POST .../reactivate` 和 DELETE 可选用 `expected_updated_at` 查询参数提交详情返回的版本。服务在写入事务内校验，版本已变化时返回 409。DSH 事件详情发起这些操作时始终提交版本。删除成功返回空的 204 响应。

`GET /projects/{project_id}/events/{event_id}/usage` 返回该事件的分类计数、进入请求计数和最近 20 条记录。受信任的本地适配器通过 `POST /projects/{project_id}/event-usage` 提交最多 32 条无正文观察。项目和事件归属按库内资料核对，重复身份只计一次。Release 保留使用历史，Delete 同事务清理事件的使用记录。 [EM-013 实施记录](../docs/MemoryHub_工程记忆使用审计_EM013.md)

时间线可选 `q` 和 `channel=all|keywords|aliases|text`。文本包含事件标题、摘要及已建立索引的可见归档文本。关键词与别名来自已归档轮次。时间边界接受带时区的 `from_time`（含）和 `until_time`（不含），以事件发生区间重叠为准。检索与日期可以组合，筛选结果仍按时间分页。

管理界面可通过 `GET /projects/{project_id}/events/{event_id}/source-page` 分页查看独立档案中的可见文本。首请求可省略 `record_offset` 和 `text_offset`，后续原样使用返回的 `next`。一页最多扫描 12 条原始记录，并返回最多 6,000 个 Unicode 码点。空页仍可能有 `next`。每条结果附会话 ID、日志位置和来源时间。Released 事件可供用户回顾，跨项目或已删除事件返回 404。

### 最小手工流程

1. `POST /projects`，提交以下内容，将路径替换成确实存在的项目绝对目录。绑定会规范化路径并拒绝重复目录，默认不开启记录。

```json
{"name":"测试项目","root_path":"D:/computer/MemoryHub/experiments/dsh-local/test-workspace"}
```

2. 保存返回的项目 ID。明确启用：`PATCH /projects/{project_id}`，提交 `{"capture_enabled":true}`。也可以在创建项目时显式指定该开关；服务不会自动启用任何项目。
3. `POST /projects/{project_id}/events`，提交 `{"title":"排查构建失败","event_type":"debug"}`，保存事件 ID。
4. `POST .../{event_id}/records`，使用与项目目录一致的来源头写入测试事件。生产接入应传原始 DSH 事件及原始来源头，不应按此示例伪造来源。

```json
{
  "source_header": {
    "id": "session-manual-fixture",
    "cwd": "D:/computer/MemoryHub/experiments/dsh-local/test-workspace",
    "version": 1
  },
  "events": [{
    "type": "user/message",
    "seq": 0,
    "time": 1793923200000,
    "data": {"id":"message-fixture","role":"user","content":"排查构建失败"}
  }]
}
```

5. 可选：`PUT .../{event_id}/working-summary`，提交 `{"text":"已复现错误，仍在排查"}`。只有有效且未封存事件可以更新临时摘要。
6. `POST .../{event_id}/seal`，提交正式摘要与预期原始记录条数：

```json
{
  "expected_record_count": 1,
  "summary": {
    "goal": "排查构建失败",
    "facts": [],
    "decisions": [],
    "suggestions": [],
    "hypotheses": [],
    "outcome": "incomplete",
    "outcome_detail": "尚未定位原因",
    "next_steps": ["复现并核对构建配置"]
  }
}
```

7. 封存后 GET 事件及来源仍可回查。尝试通过 PATCH 改 `summary` 应返回 422；用不同摘要再次封存、追加新来源应返回 409。同摘要同数量的封存重试成功，封存时间不变。
8. 可用 PATCH 调整 `event_type`、`tags`、`retained`，例如 `{"tags":["构建"],"retained":true}`。Release 后默认列表不显示，`status=all` 仍可看见；Reactivate 恢复。DELETE 会删除该事件及其本库副本。

### 确定性边界

- 原文按“项目 + DSH Session ID + event seq”去重。完全相同的内容重试返回已有记录；来源换内容或换事件归属拒绝，整个批次回滚。
- 正式摘要只封存一次，来源没有编辑和重新分配接口。封存清空临时摘要。`sealed` 与 `completed` 不等价，结果也可为 `incomplete` 或 `unverified`。
- 原文保存独立 JSON 副本，不依赖 DSH 原会话继续存在。MemoryHub 删除不自动删除 DSH 文件，反向也不连带删除本库副本。
- 记录关闭后停止新增来源，已保存的历史仍可回查和管理；精确重复的上传可返回已有收据。
- 事件或来源带错项目 ID 返回 404。来源目录必须与绑定目录一致，但这些校验不是身份认证；服务当前依赖受信任的本地调用方。
- 元信息变更不会刷新历史发生时间。`retained` 不自动成为 Anchor。`source_header.version` 是 DSH 格式版本，不能证明结论适用于当前代码版本。

更多契约与验证见 [EM-004 / EM-005 实施记录](../docs/MemoryHub_工程记忆存储实现_EM004_EM005.md)。

## Event Stream API

前缀 `/projects/{project_id}/streams/{session_id}`：

| 方法与后缀 | 用途 |
| --- | --- |
| GET 空后缀 | 查看 `current_event` 与 `last_end_seq`；初次返回空状态 |
| GET `/turns/{end_seq}` | 查看 `accepted / deleted` 收据，缺失为 404 |
| POST `/turns` | 一次事务保存完整轮次、更新/切换事件与收据 |
| POST `/close` | 用户手动封存当前事件，使用已保存临时摘要 |

自动提交体由 Host 生成，包括原始来源头、完整轮次、分析建议，以及项目修订、上一轮位置、当前事件 ID 和修改时间。接口拒绝半轮、多轮、范围不符或过期状态，失败整批回滚。精确重试返回已有收据；删除来源重放返回 410。原有 `/memories` 与 `/events` API 保持兼容。

手动结束时，先 GET 当前流，再向 `/close` 提交 `{"expected_current_event_id":"从 current_event.id 获取"}`。该入口不接受摘要正文、不调用模型，记录关闭时也可执行。停聊、卸载或重启不调用它。Release / 手动封存会脱离当前流，Reactivate 不自动重新绑定；Delete 清除正文并保留无正文去重标记。Host 离线时其待确认副本需在下次运行后清理。

说明与 59 项后端测试结果见 [EM-007-B](../docs/MemoryHub_工程记忆正式事件协调_EM007B.md)。

## Test

在 `backend/` 目录执行：

```powershell
python -m pytest
```

## Current Limitations

当前已实现通用 Memory 状态转换、工程事件生命周期、可选的正式归档协调和项目内基础检索；尚未实现：

- Anchor / Active Task 专属治理、完整长期写入确认流程
- 完整真实模型分类/摘要及检索词质量验收（已有单样例 PARTIAL 和两处定向 PASS）、向量检索
- Context Resolver、Token Budget 或 Policy Engine
- Browser Extension、Authentication 或通用跨 Agent 接入

DSH 的 [采集与分析协调](../experiments/dsh-local/plugins/turn-capture/README.md) 须明确选择项目并启用分析；本机当前没有替用户开启真实项目。上下文尚未替换，不能由存储完成宣称 Token 已减少。

## Project Search API（EM-008）

新接受的完整轮次保存关键词和检索别名，搜索按事件汇总。接口前缀 `/projects/{project_id}`：

| 方法与后缀 | 用途 |
| --- | --- |
| GET `/search` | 项目内关键词/别名/文本查询，必填 `q` |
| GET `/search/reranked` | 可选的项目内混合召回与百炼重排，接受 `q` 和 `limit`（最多 3） |
| GET `/events/{event_id}/turns/{session_id}/{end_seq}` | 查看命中轮次的词表、来源范围与时间 |
| PUT 上述入口 + `/terms` | 替换关键词与别名，不修改摘要和原文 |
| GET 上述入口 + `/records` | 分页读取该轮原文，limit 默认 50、最多 200 |

查询参数：`channel=all|keywords|aliases|text`，`status=active|released|all`，`phase=sealed|open|all`，可选 `event_type`、带时区的 `after / before`，以及 `limit`（默认 5、最多 20）和 `offset`。默认只查 active + sealed；回顾进行中事件需显式 `phase=all`。时间筛选使用来源轮次区间重叠。

字面查询传 `event_id` 时，只返回该事件的实际轮次命中。重排入口需要已配置的本地向量模型、Chroma、百炼凭据和经校准的分数门槛。 [EM-014-V 配置与校准](../docs/MemoryHub_百炼重排与事件内回查_EM014V.md)

例如 `/projects/{project_id}/search?q=表头&channel=aliases&phase=all`。每个事件最多展示 3 个命中轮次，并保留命中总轮数。事件级标题/摘要匹配不伪造轮次定位；实际命中词表或原文的轮次附 `metadata_path / records_path`。`version_validity=unchecked` 提醒核对当前工程适用性。

PUT 词表提交 `{"keywords":["parseCSV"],"aliases":["表头不匹配"]}`；整体替换，两组各最多 12 项，每词最多 96 字符，省略的组视为空。该操作不改变历史发生时间或封存摘要。Delete 同时清除检索资料，Release 默认不返回但可显式审计。

默认查询使用 Unicode 规范化后的字面子串和已保存别名。旧版本已接受的轮次和人工事件不自动回填，新接受的旧格式缓存可用空词表及可见文本搜索。DSH 提供可选只读记忆工具，供 Agent 按需查询和回读。

完整行为、文件清单、80 项后端及 62 项 DSH 相关离线检查见 [EM-008 实施记录](../docs/MemoryHub_工程记忆基础检索_EM008.md)。

## 操作依据存储（EM-011-J）

新增 `context_operations / operation_event_refs / operation_parent_refs`，与工程事件共用 SQLite。保存经过档案对照的完整规划输入、不可变指纹和依赖；阶段固定 `evidence_only`，不是已通过预检或已准备执行。不会进入 Memory CRUD 或 Search。

接口前缀 `/projects/{project_id}/operations`：

| 方法与后缀 | 用途 |
| --- | --- |
| POST 空后缀 | 保存 `operation_id / candidate_event_id / planning_input / parent_operation_ids` |
| GET 空后缀 | 无正文审计列表，limit 默认 50、最多 200，支持 offset |
| GET `/{operation_id}` | 无正文审计详情 |
| GET `/{operation_id}/evidence` | 资格复核后的冻结正文，标记 `evidence_only=true / executable=false` |

`planning_input` 使用当前原生快照、观察、完整项目/流/事件/原文/接受收据、触发、人工必要项和预算。上限为 1 MiB、4096 条日志、64 个事件或收据、16 个父操作，只支持无继承前缀的完整日志。已知的无正文种子记录和能逐字对照独立档案的 inbox 副本可纳入规划。生产模式只接受同会话、已提交且通过复核的检查点。旧模式的同项目父操作仅作为存储依赖。

来源依赖由服务端实际归档记录反推，原始 JSON 与当前 API 资料精确对照，不用规范化后的摘要代替原件。新保存要求项目记录开启、来源有效、候选已封存；同 ID 同输入幂等，改写返回 409。指纹是 `python-json-v1` 的 SHA-256，不是 DSH 的 JS 输入指纹或签名。

工程事件 Delete 在原有事务内先清空直接及传递依赖的操作正文，再删除事件资料；保留 ID、时间、指纹、清理原因等无正文审计。已清除正文读取/重建返回 410，不能通过重试恢复。Release 保留正文，但当前读取/新依赖被阻止（409）；Reactivate 后可重新读取。不影响无关操作。清理失败时整个删除回滚。

新增表沿用现有启动 `create_all`，不改旧表字段。本任务未初始化正式数据库；新表会在下次正常服务启动时创建。没有新增依赖或身份认证，没有自动把 H 的预览写入本接口，也没有执行阶段转换、请求门控或真实替换。逻辑正文清理不等于 SQLite 物理页/WAL、备份或 DSH 原始日志擦除。

最终后端 **110 项**、DSH 相关 **304 项**通过，含真实临时 API / 原生 Agent 输入往返和非候选来源删除。详见 [EM-011-J 记录](../docs/MemoryHub_操作依据存储与删除联动_EM011J.md)及最终证据 r2（本地 `evals/results/operation-evidence-store-2026-11-08-r2/preview.md`）。

## 持久会话暂停（EM-011-M）

SQLite 的 `session_request_pauses` 为每个 `(project_id, session_id)` 保存一条未解决操作的暂停记录。记录只包含项目、会话、操作标识、固定原因码 `replacement_unresolved` 和创建时间。服务端从已保存的操作推导会话。

| 方法与路径 | 行为 |
| --- | --- |
| `PUT /projects/{project_id}/operations/{operation_id}/request-pause` | 在可能发生原生修改前保存暂停义务，无需请求正文。同一操作重试返回原记录，同会话其他操作返回 409 |
| `GET /projects/{project_id}/operations/request-gate?session_id=...` | 按原样匹配项目和会话，返回 `{project_id, session_id, pause}`。查询成功且没有记录时 `pause` 为 `null` |

创建要求项目记录开启且操作的全部来源有效。已经登记的暂停在 Release、Delete 或关闭记录后继续可查。Delete 仍清除操作的直接和传递依赖正文。两个成功响应都设置 `Cache-Control: no-store`。项目不存在返回 404，数据库错误返回失败。后续 DSH 适配器必须校验返回范围，不能把读取失败当成没有暂停。

新表由现有启动 `create_all` 创建。操作依据的阶段仍为 `evidence_only`，暂停记录表示待处理义务，操作终态独立保存。DSH 可在启动时接管暂停。 [持久会话暂停](../docs/MemoryHub_持久会话暂停_EM011M.md) · [DSH 启动门控](../docs/MemoryHub_DSH启动门控_EM011N.md)

## 应用意图（EM-011-P）

`GET /projects/{project_id}/operations/{operation_id}/application-intent` 读取已有操作的意图或返回 `null`。同路径 `PUT` 接收 `evidence_sha256`、`expected_seq`、`expected_payload_sha256` 与固定的 `payload_hash_format: "dsh-event-payload-v1"`。

首次保存要求操作拥有该会话的暂停，项目记录开启，依据和来源仍有效，且序号是冻结日志后的第一条。相同请求可重试，修改意图返回 409。`applying` 表示已登记应用意图。事件 Delete 继续清除正文，保留无正文意图与暂停。详见[对账与屏障](../docs/MemoryHub_只读对账与写者屏障_EM011OR.md)。

## 操作终态和恢复

前缀 `/projects/{project_id}/operations/{operation_id}` 下，`GET /resolution` 返回 `committed`、`aborted` 回执或 `null`。`PUT /commit` 核对操作归属、意图、序号、负载指纹与现有档案，在同一事务记录回执并解除该操作的 SQLite 暂停。`PUT /abort` 仅接受原发适配器确认未调用 append，或 SQLite 确认没有应用意图。`POST /recovery-attempt` 为未解决操作保留一次重启恢复机会。

终态和恢复表无正文，Delete 仍清除原冻结依据及其传递依赖。生产规划只接纳同会话、来源合格、与已提交回执及冻结日志精确匹配的检查点。新增表由正常服务启动初始化。这些端点属于受信任的本地 DSH 适配器，模型查询工具不调用。 [S5 实施与验收](../docs/MemoryHub_S5_上下文工作集实施与验收.md)

## DSH 只读 Adapter（EM-009）

后端 API 不变。可选 [memory-tools 插件](../experiments/dsh-local/plugins/memory-tools/README.md) 通过 GET 调用这些接口及已有事件/原文接口；用 `-MemoryProjectId` 显式绑定项目，独立于自动记录开关。模型只能查询当前绑定项目的 active + sealed 事件并按需分段回读，单次模型可见 JSON 最多 16 KiB。

本步没有增加身份认证或完整 Token Budget，也不会撤回已发送给模型的工具结果。实现阶段通过 80 项后端、78 项 DSH 相关离线检查，见 [EM-009 实施记录](../docs/MemoryHub_工程记忆只读工具_EM009.md)。后续 [EM-009-A](../docs/MemoryHub_工程记忆真实Agent验收_EM009A.md) 有一个受限真实 Agent 回查任务 PASS，相关离线回归共 90 项；该任务没有修改后端源码或正式数据库，也不代表总体召回率。
