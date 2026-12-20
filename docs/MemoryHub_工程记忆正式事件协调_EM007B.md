# 正式事件协调器：EM-007-B

日期：2026-11-07。项目仍处于 Phase 1。范围：串接已采集轮次、单轮分析与正式 SQLite 事件写入；真实模型语义验收尚未完成。

## What Changed

实现显式启用的自动事件写入链路：采集完整轮次并固化会话模型选择 → 单轮分析 → 缓存成功结果 → 原子写入事件与来源 → 查收据、清理暂存。

每个项目/会话在 SQLite 保存当前事件与最后已接受轮次位置。关闭 DSH 不封存；恢复时可延续。切换话题封存旧摘要，再创建新事件。手动结束使用已有临时摘要，不再调用模型。

新增接口前缀为 `/projects/{project_id}/streams/{session_id}`：

| 方法与后缀 | 用途 |
| --- | --- |
| GET 空后缀 | 当前事件、最后已接受 end seq；未登记返回空状态，不创建记录 |
| GET `/turns/{end_seq}` | 获取接受或删除收据；不存在为 404 |
| POST `/turns` | 原子应用一轮来源和分析建议；精确重试返回原收据，删除重放返回 410 |
| POST `/close` | 用户明确手动结束当前事件，摘要取自已保存临时结果 |

## Files Changed

### Created

| 文件 | 用途 |
| --- | --- |
| `backend/app/models/event_stream.py` | EventStream 与不保存正文的 TurnReceipt |
| `backend/app/schemas/turns.py` | 完整单轮、分析动作、状态版本、收据和手动关闭契约 |
| `backend/app/services/turns.py` | 原子写入、状态冲突、连续/切换、收据与手动封存 |
| `backend/app/api/turns.py` | 项目/会话范围路由 |
| `backend/tests/test_turns.py` | 19 项原子性、生命周期、去重、隔离和磁盘重开测试 |
| `experiments/dsh-local/plugins/turn-capture/src/processor.ts` | 分析前状态、成功缓存、写入重试、确认与清理 |
| `experiments/dsh-local/plugins/turn-capture/scripts/retry-analysis.mjs` | 停止拥有者后显式允许单轮重试 |
| `experiments/dsh-local/plugins/turn-capture/test/processor.test.mjs` | 9 项真实 FastAPI/SQLite 与模型替身集成测试 |
| `docs/decisions/0005-event-sealing-and-authorized-archival.md` | 用户封存规则与项目授权范围 |
| `docs/MemoryHub_工程记忆正式事件协调_EM007B.md` | 本记录 |

### Modified：重要代码的前后与理由

| File Path | Original Code | New Code | Reason |
| --- | --- | --- | --- |
| `backend/app/models/__init__.py` | 注册原四个模型 | 增加流与收据模型 | 同一 SQLite 增量建表 |
| `backend/app/repositories/engineering.py` | 每次调用独立提交 | 同一命令内复用外层事务、内层仅 flush；失败污染整个命令；增加流/收据读写 | 复用现有事件规则且避免半次提交 |
| `backend/app/services/engineering.py` | 生命周期只改变事件本体 | 封存/Release 脱离当前流；Delete 同事务清除引用并留下无正文标记 | 尊重用户操作，阻止自动延续或重放复活 |
| `backend/app/main.py` | 旧 Memory 与 Engineering 路由 | 注册独立流路由 | 保留旧 API |
| `experiments/dsh-local/plugins/turn-capture/src/journal.ts` | 仅原文写入与捕获位置 | 可枚举已确认位置的待处理原文，按会话隔离损坏，复用原子 JSON 写入 | 消费不能提前删除捕获恢复材料 |
| `experiments/dsh-local/plugins/turn-capture/src/collector.ts` | 保存轮次范围 | 同时固化原生会话模型选择 | 原会话删除后不依赖它补出分析路由 |
| `experiments/dsh-local/plugins/turn-capture/src/index.ts` | 仅采集 | 显式 analyze 布尔开关、原生 llm 注入、分析协调和卸载中止 | 默认不产生额外模型调用 |
| `experiments/dsh-local/plugins/turn-capture/test/host-load.test.mjs` | 验证采集插件加载 | 同时验证原生分析注入，以及项目关闭时不采集 | 覆盖真实 CLI 装配 |
| `experiments/dsh-local/plugins/turn-capture/test/capture.test.mjs` | 既有配置检查 | 拒绝字符串形式的分析开关 | 避免把字符串 false 当真值产生费用 |
| `experiments/dsh-local/start-dsh.ps1` | 仅选择采集项目 | 增加 `AnalyzeEvents`，要求项目 ID 并传布尔值 | 自动分析须显式启用 |

### Modified：文档

- `README.md`
- `AGENTS.md`（仅实现事实）
- `backend/README.md`
- `experiments/dsh-local/README.md`
- `experiments/dsh-local/plugins/turn-capture/README.md`
- `experiments/dsh-local/plugins/turn-analysis/README.md`
- `docs/MemoryHub_工程记忆设计总览_v0.1.md`
- `docs/MemoryHub_工程记忆分阶段实施方案_v0.1.md`
- `docs/MemoryHub_工程记忆最小数据模型_讨论稿.md`
- `evals/cases/engineering-four-events.md`

Deleted：无。没有新增依赖、修改既有 Memory API 或自动开启真实项目。数据库快照、运行库及测试材料在已忽略的运行目录中。

## Why

多次独立请求不能保证“封存旧事件后一定创建新事件”，也不能可靠处理响应丢失。现在一次事务完成整个轮次；原文归属、摘要、流位置与收据一起提交或一起回滚。

调用方提交分析时携带项目修订、上一轮位置、当前事件 ID 与修改时间。用户在分析期间修改元信息、Release、封存或删除，旧建议会被拒绝，不自动覆盖；拒绝后缓存只留暂停标记，不保留失效的派生摘要正文。精确重试先检查收据，不因后来状态变化重复写入。

成功分析先写本地缓存，再请求正式提交。后端临时不可用仅重试相同结果；分析失败或进程在模型调用期间退出则暂停，避免轮询反复产生费用。明确重试才允许重新调用。

## How to Test

后端目录：

```powershell
.\.venv\Scripts\python.exe -m pytest -q
```

结果：**59 passed**（原 40 项 + 新 19 项），另有 1 条既有 Starlette / httpx 弃用提示。

DSH 实验目录：

```powershell
node --experimental-strip-types --test plugins/turn-capture/test/*.test.mjs plugins/turn-analysis/test/*.test.mjs plugins/turn-probe/test/*.test.mjs plugins/service-bridge/test/*.test.mjs spikes/history-replacement.test.mjs
```

结果：**57 passed**，其中新增正式协调测试 9 项；最终开关校验补充后另回归采集相关 25 项，通过。失效提案清理补充后回归协调测试 9 项，通过。启动脚本语法检查通过。本轮没有真实或付费模型请求。

正式协调集成使用独立临时 FastAPI 和磁盘 SQLite，模型输出为替身。覆盖四事件及另一并行会话、最后一个事件保持 open、协调器重启继续、成功分析写入重试、提交后丢响应、用户删除后清理、防重复费用、元信息冲突、损坏来源隔离和显式重试。

后端还验证事务回滚、跨项目拒绝、手动封存不需要开启采集、删除标记不保留正文，以及 SQLite 文件重新打开后仍有当前事件和收据。真实模型 Case 仍为 NOT RUN，不能把上述测试算作分段准确率。

本地更新前已创建 SQLite 快照；更新后实际 HTTP 健康为 ok，旧 Memory 接口正常，OpenAPI 包含流/手动关闭路由，六张表与外键已生效。项目、流与收据数量均为 0，没有自动创建真实项目或开启采集。DSH 原受管实例未重启。

## Known Limitations

- 自动链路默认关闭；当前受管 DSH 仍只有 Probe / Bridge，没有替用户开启真实项目或分析。后端接口已部署不代表真实模型流程已验收。
- 本轮不修改有效模型历史，不能宣称已节省 Token 或解决上下文漂移。没有查询工具、管理页、三维图或 Resolver。
- 项目开关与范围检查不等于身份认证；仍依赖受信任本地调用方。项目更新时的保守重新建基线限制仍存在。
- 模型字节/Token/超时预算沿用 EM-007-A；超长或失败暂停，不自动拆分或修复。真实模型质量与实际费用待观察。
- 项目或用户状态变化后，缓存建议可能被标为 blocked；需明确重试，不擅自重新分析并付费。
- 已提交但 Host 尚未确认的原文与分析缓存，会在 Host 下次运行时根据收据清理。Host 离线时无法保证即时清除该运行目录中的暂存副本；SQLite 正文已删除且收据只留来源标识/摘要哈希，不会重放恢复。DSH 原始日志仍不由本库删除。
- 去重标记保留项目/会话、来源范围、时间与不可逆请求哈希，不是完整数据导出/彻底销毁流程。
- 首版手动重试需停止拥有者，使用脚本，再重新启动；没有用户界面。旧暂存若没有固化模型选择则不会静默使用全局模型。
- 不承诺断电或磁盘损坏下的完整恢复，也未实现后台自动修复。多进程按已有 SQLite 和拥有者规则拒绝冲突。

## Architecture Impact

按 [决策 0005](decisions/0005-event-sealing-and-authorized-archival.md) 实现已确认的封存语义与项目授权归档。新增两张协调表，共用既有 SQLite，不改已有表、不增加依赖。原有 Memory API、Anchor、Active Task 与 Mandatory Context 规则继续有效；不改写 DOCX 架构基线，不切换 Phase。

## Suggested Next Smallest Step

按已定义四事件 Case 做一次真实模型语义验收，分别核对话题判断、建议/决定归属与未完成状态；通过后再推进最小关键词查询。

用户已要求本步完成后停止。本步收尾后不继续执行上述下一步，也不新增付费模型请求。
