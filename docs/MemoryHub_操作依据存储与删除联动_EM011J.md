# EM-011-J：操作依据存储与删除联动

日期：2026-11-08。Phase 1 不变。

## What Changed

按用户已确认的[决定 0013](decisions/0013-uncertain-commit-gate-and-sqlite-evidence.md)，在现有 SQLite 新增独立操作依据、事件引用和父操作引用三张表。保存不可覆盖的完整规划输入、来源关系和 SHA-256；操作阶段固定 `evidence_only`，保存成功不等于候选已批准、PREPARED 或允许替换。

工程事件 Delete 先清空所有直接及传递依赖的操作正文，再删除事件，使用原有同一事务；出错整体回滚。操作 ID、指纹、时间及清理原因等无正文审计继续保留。Release 保留正文，但限制当前回读和新依赖；Reactivate 后可回读。Delete 后同 ID 重试不能恢复正文。

新增项目内保存、审计列表/详情和资格复核后的正文读取接口。依赖由服务端实际 EventRecord 反推，不只相信调用者列出的事件。完整原文、header 和档案响应按原始 JSON 对照；首版保守拒绝未知未归档节点和既有 replacement。没有修改 H 生产插件或执行原生替换。

最终验证：**后端 110 passed / 0 failed；DSH 相关 304 passed / 0 failed**。其中本步新增 30 项后端检查和 1 项真实临时 API / 原生维护输入集成。使用合成资料，零模型请求，未写正式库。见最终证据 r2（本地 `evals/results/operation-evidence-store-2026-11-08-r2/preview.md`）及指纹/无正文数据库观察（本地 `evals/results/operation-evidence-store-2026-11-08-r2/evidence.json`）。

## Files Changed

Created（12）：

| File Path | Original Code | New Code / 内容 | Reason |
| --- | --- | --- | --- |
| `backend/app/models/context_operation.py` | 无 | 操作依据、项目内事件引用和父操作引用；仅 evidence_only | 与 MemoryItem 隔离，保留可删除正文及无正文审计 |
| `backend/app/schemas/context_operations.py` | 无 | 有界完整规划输入及无正文响应契约 | 拒绝忽略字段、未知正文和非严格序号；保留未经规范化的原 JSON |
| `backend/app/repositories/context_operations.py` | 无 | 项目隔离查询、递归祖先/后代及正文清理 | 在事件外键级联前找齐传递依赖，参加调用者事务 |
| `backend/app/services/context_operations.py` | 无 | 来源核对、冻结/幂等、父项资格及正文读取 | 不允许自由正文逃避引用或已清除依据复活 |
| `backend/app/api/context_operations.py` | 无 | 项目内 POST 和三个 GET 入口 | 暴露可审计存储，不提供覆盖或执行阶段接口 |
| `backend/tests/test_context_operations.py` | 无 | 30 项存储、隔离、生命周期、迁移兼容及回滚检查 | 验证重要状态变化与删除完整性 |
| `evals/cases/operation-evidence-store.md` | 无 | 实现/首次运行前固定的 Expected | 保留预期，不根据结果反向改写 |
| `evals/results/operation-evidence-store-2026-11-08/evidence.json` | 无 | 初版 109 / 304 结果和对应指纹 | 保存修正前通过范围 |
| `evals/results/operation-evidence-store-2026-11-08/preview.md` | 无 | 初版可读结果 | 区分历史证据与最终版本 |
| `evals/results/operation-evidence-store-2026-11-08-r2/evidence.json` | 无 | 最终 110 / 304、代码指纹及临时 SQLite 无正文观察 | 绑定严格原始 JSON 修正后的实现 |
| `evals/results/operation-evidence-store-2026-11-08-r2/preview.md` | 无 | 最终可读结果 | 便于复核 |
| `docs/MemoryHub_操作依据存储与删除联动_EM011J.md` | 无 | 本记录 | 说明范围、验证与边界 |

Modified（11）：

| File Path | Original Code / 内容 | New Code / 内容 | Reason |
| --- | --- | --- | --- |
| `backend/app/models/__init__.py` | 只注册既有模型 | 注册三张操作表 | 沿用启动 create_all，不新增迁移设施 |
| `backend/app/repositories/engineering.py` | delete_event 直接删除事件 | 先 purge_for_event，再原有 session.delete | 与现有事件/原文/检索删除同事务清理派生正文 |
| `backend/app/main.py` | 既有路由 | 注册 operations 路由 | 开放独立依据 API |
| `experiments/dsh-local/plugins/history-preview/test/preview.test.mjs` | 只读维护与候选检查 | 增加一项临时 API 保存/删除往返 | 证明真实原生输入兼容，不改生产预览行为 |
| `backend/README.md` | 无操作依据说明 | API、输入限制、删除语义及初始化说明 | 让调用者区分存储与执行资格 |
| `README.md` | 最新为 I | 增加 J 事实及测试范围 | 同步当前状态 |
| `AGENTS.md` | 无 J 事实记录 | 仅追加 J 实施范围 | 保持规则与 Phase 不变 |
| `docs/MemoryHub_工程记忆分阶段实施方案_v0.1.md` | 下一步为依据存储 | 记录 J 与一个下一步 | 不越过故障门控直接执行 |
| `experiments/dsh-local/README.md` | 最新为 I | J 入口与边界 | 支持复查 |
| `experiments/dsh-local/evals/README.md` | 无 J 证据说明 | 结果、版本与原始 JSON 回归说明 | 不覆盖旧指纹或扩大结论 |
| `docs/MemoryHub_提交与恢复协议_EM011I.md` | 当时未实施依据表 | 仅追加带日期的 J 后续记录 | 保留 I 原始结果 |

Deleted：无。没有新增依赖；未修改生产 DSH 插件、默认启动脚本、DSH 发布包、DOCX 基线或旧工件。正式数据库未初始化或升级。

## Why

完整规划输入会复制多个事件的摘要和原文。仅清理候选事件自身，或只相信客户端声明的来源，会在其他操作中留下已 Delete 的正文。由真实归档记录建立直接引用，再通过父操作关系找到传递依赖，才能与工程事件删除一起原子清理。

这里复用现有 SQLite、事务及 API 资料，不引入新存储或执行编排。证据存储与未来执行状态分开，避免把“保存成功”误当成实时状态、预算和原生安全检查已经通过。

### 存储与 API 的具体约束

- 前缀 `/projects/{project_id}/operations`。POST 保存 `operation_id / candidate_event_id / planning_input / parent_operation_ids`；GET 列表、`/{operation_id}` 返回无正文审计，`/{operation_id}/evidence` 读取正文。
- 输入最多 1 MiB、4096 条连续日志、64 个事件/接受收据、16 个不同父操作；不支持继承前缀。必须提供完整已归档轮次和当前 API 响应副本；未归档节点只允许严格空白的 `session/end-seed`。
- 新保存要求项目记录开启；所有来源有效，候选为本会话已封存有效事件。父操作同项目且仍可用，可显式跨会话引用，含义仅为存储依赖。现有历史读取不依赖记录开关。
- 同 ID 同输入重试返回原审计；不同输入返回 409。指纹使用 `python-json-v1`，不是 JS 输入指纹、身份签名或实时证明。当前日期/元信息变化时，新保存必须提供最新资料，旧冻结原件不被改写。
- 已清除正文读取或同 ID 重建返回 410；Release 来源回读/新依赖返回 409；跨项目查询返回 404。不提供 PATCH、执行阶段转换或正文更新。
- 正文回读与 Delete 通过既有事务机制保持数据库内一致；不能撤回已经交付给调用者的 HTTP 正文，也不宣称网络交付与并发删除原子。

## How to Test

在 `D:\computer\MemoryHub\backend`：

```powershell
.\.venv\Scripts\python.exe -m pytest -q
```

最终 **110 passed**。新增 30 项覆盖：完整输入往返、不可覆盖与重试、遗漏/篡改档案、严格字段/大小边界、项目隔离、三层跨会话依赖、非候选来源 Delete、无关操作保留、事务中途故障回滚、Release/Reactivate、Delete 后不复活、旧表初始化兼容及重开。

在 `D:\computer\MemoryHub\experiments\dsh-local`：

```powershell
node --experimental-strip-types --test plugins/history-preview/test/*.test.mjs plugins/memory-tools/test/*.test.mjs plugins/turn-analysis/test/*.test.mjs plugins/turn-capture/test/*.test.mjs plugins/turn-probe/test/*.test.mjs plugins/service-bridge/test/*.test.mjs evals/*.test.mjs spikes/*.test.mjs
```

最终 **304 passed**。新增集成收集真实原生维护输入，对全新临时 FastAPI / SQLite 显式保存，再 Delete 非候选来源事件，确认操作正文为 NULL、审计仍在、候选仍在、原生会话观察不变。该测试不是生产 H 自动保存接线。

初版后端 109 项和相关 304 项已通过。复核时新增“摘要末尾空白差异”回归，实际观察 expected 409 / actual 201：Pydantic 对摘要做了规范化。修正为对照未经规范化的原始 JSON 后，回归及上述两套完整检查重新通过；Expected 未改，初版证据原样保留，r2 记录最终指纹。旧 H 工件绑定旧测试文件版本，不覆盖或宣称其测试指纹仍匹配。

最终 r2 无正文 SQLite 观察来自已完成的临时原生集成，不是人工构造结论；“原生会话未变”由该通过测试的前后断言支持。后端仍有一个既有 Starlette/httpx 弃用提示，本步没有改依赖。

## Known Limitations

- 固定 `evidence_only`；未实现 PREPARED/APPLYING/COMMITTED、H 自动保存、模型请求门控、真实替换、持久写者绑定或崩溃恢复。现有预览继续 `executable=false / live_state_checked=false`。
- 完整已归档、尚未替换的会话才可保存。未知未归档控制记录、手工原文而没有接受轮次收据的来源、既有 replacement/checkpoint 均保守拒绝；尚无正式托管原生检查点链。
- 这里只核对可存储资料和来源，不在后端重新折叠 DSH surface、选择候选、计算预算，或证明任务相关性、版本适用性及实时状态。多个 evidence_only 记录不是多个待执行操作。
- 清理保证适用于工程事件 API/Repository 的删除流程；外部直接 SQL 绕过不受支持，没有新增数据库触发器或身份认证。
- 逻辑正文置 NULL 不等于物理页/WAL、备份、导出或原生 DSH 日志安全擦除。已送出上下文的内容不能撤回。
- 三张新表沿用启动 create_all；本任务只在隔离临时库验证，不启动或升级正式库。正式库会在下次正常服务启动时创建新表，旧表字段不变。
- 零模型请求、未启用正式项目；既有真实模型 PARTIAL 和定向 PASS 不变，没有新的召回率、漂移改善或 Token 节省结论。

## Architecture Impact

落实用户已批准的决定 0013，继续使用现有 FastAPI + SQLite，新增独立依据模型而不改变 MemoryItem、Anchor、Active Task 或 Scope 语义。没有新增架构决策、DOCX 基线改写或 Phase Transition。

## Suggested Next Smallest Step

只验证并实现最小会话故障门控：暂停后续模型请求，同时不丢失或重复消费已排队的用户输入；不接真实替换。后续独立任务再实施，本步到此停止。
