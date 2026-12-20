# 工程记忆只读工具：EM-009

日期：2026-11-07。范围：将已有检索和原文接口接成可选 DSH 工具。Phase 1 不变。

## What Changed

新增默认关闭的 TypeScript 插件，提供 `memory_search`、`memory_read`。仅使用现有 FastAPI GET 接口，不新增数据库表、写接口、模型分析请求或后台维护。

- 项目绑定由用户通过 `-MemoryProjectId` 指定，模型不能传入其他 project_id、任意 URL 或 Release / open 范围参数。
- 使用原生工具 `when` 条件：只有原始会话根目录等于项目根目录、当前目录仍处于该项目内时才参与本步工具声明和派发。工具执行时及返回前再次检查；子 Agent 当前不开放。
- 只查 active + sealed，关闭记录不影响只读历史。Release / 未封存事件拒绝读取，Delete 后为不存在；来源读取前后核对事件状态与修订，变化时不返回已获取的正文。
- 搜索默认至多三个事件，返回有界摘要预览、命中原因及轮次来源引用；保留下一页位置。
- 回读默认提供结构化摘要的 JSON 文本分页；也可逐段读取事件可见原文。有命中轮次时可精确限定该轮，只有标题/摘要命中时可按事件浏览，不需要模型猜测会话引用。
- 来源保留可见文字、角色、时间、seq、工具配对标识与失败信息；不返回 reasoning、provider stream、原生上下文注入或非文字附件正文。
- 单次模型可见 JSON 上限 16 KiB、文字上限 3,000 Unicode code point；有剩余内容就返回可直接续读的参数。超长搜索减少整条结果，保证续页位置不跳过候选。
- 返回历史证据提示及 `version_validity=unchecked`，不把检索结果升级成已确认技术结论。
- 超时、取消、卸载、错误响应、重定向与过大响应都有明确边界，无自动重试或额外付费分析。

普通 Agent 工具调用仍会由 DSH 按原生流程追加工具调用/结果；本插件不调用 deferContext，不修改或替换已有历史，不访问第三方隐藏记忆。

## Files Changed

Created：

| File Path | New Code / 内容 | Reason |
| --- | --- | --- |
| `experiments/dsh-local/plugins/memory-tools/package.json` | 私有 ESM 插件声明 | 对齐已有本地插件加载方式，不增加依赖 |
| `experiments/dsh-local/plugins/memory-tools/src/index.ts` | 两个原生只读工具及条件注册 | 通过 DSH 正式工具接口开放能力 |
| `experiments/dsh-local/plugins/memory-tools/src/client.ts` | 固定范围 HTTP 读取、状态复核、可见原文投影与有界分页 | 重用现有 API，控制返回量和跨项目风险 |
| `experiments/dsh-local/plugins/memory-tools/test/tools.test.mjs` | 15 项原生执行/HTTP/边界检查 | 覆盖真实后端及故障路径，避免付费测试 |
| `experiments/dsh-local/plugins/memory-tools/test/host-load.test.mjs` | 发布包 Host 加载检查 | 验证实际插件能加载，且不隐式开启记录 |
| `experiments/dsh-local/plugins/memory-tools/README.md` | 启用、参数、分页和排查说明 | 明确读与写、工具与完整工作集的区别 |
| `docs/MemoryHub_工程记忆只读工具_EM009.md` | 本记录 | 提供可复核结果与完整变更清单 |

Modified：

| File Path | Original Code / 内容 | New Code / 内容 | Reason |
| --- | --- | --- | --- |
| `experiments/dsh-local/start-dsh.ps1` | Probe / Bridge / Capture / Analyze 选项 | 增加独立 MemoryProjectId 和本地 overlay | 用户显式选择只读项目，不隐式启用采集 |
| `experiments/dsh-local/README.md` | 无记忆工具入口 | 增加 EM-008 / EM-009 当前能力与使用入口 | 保留历史验证记录，同时补充当前状态 |
| `backend/README.md` | 有服务检索，无 Agent 工具入口 | 链接可选 DSH 只读工具，说明 API 未变 | 避免把新接入误认为后端架构变化 |
| `README.md`、`AGENTS.md`（仅进度事实） | Agent 查询工具尚未实现 | 同步可选工具与实际验收边界 | 不修改项目核心规则或 Phase |
| `docs/MemoryHub_工程记忆分阶段实施方案_v0.1.md` | EM-009 待实施 | 标记工具实现，真实模型工具选择仍待验收 | 不将脚本化执行等同模型自主行为验证 |

Deleted：无。没有新增依赖、后端源代码修改或持久化 Schema 变化，没有重写旧真实模型验收证据。

## Why

EM-008 已能保存和查询，但 Agent 尚不能在任务中调用它。使用 DSH 原生工具注册和执行器，能够先验证“按需搜索、逐段回读”的最小路径；不需要同时引入自动 Resolver、向量检索或历史替换。

范围同时参考原始项目身份和当前目录：仅依据当前 cd 可能让其他项目会话获得访问；仅看原始目录又可能在已经离开项目时返回旧项目资料。执行前后重查用于阻止已观察到的目录变化；固定项目参数不交给模型选择。

事件摘要可能概括了多个轮次，所以没有具体轮次命中时只提供事件级引用，再按事件读取原文。有轮次定位时缩小读取范围。摘要与原文均不可被本工具改写，分页因此有稳定来源；中途元信息变化会让读取返回状态变化。

## How to Test

新增检查：在 `D:\computer\MemoryHub\experiments\dsh-local` 运行：

```powershell
node --experimental-strip-types --test plugins/memory-tools/test/*.test.mjs
```

**16 passed**。其中原生注册器 + NativeToolExecutor + 临时 FastAPI 的固定流程为：

1. 按“缓存串租户”别名搜索，定位缓存 Debug 事件。
2. 回读摘要，核对 facts / suggestions / hypotheses 等字段保持。
3. 摘要没有包含完整错误信息；按来源续读得到 `CACHE_TENANT_MISSING: key lacks tenant_id`。
4. 原生上下文、reasoning、provider stream 和附件内容没有返回；工具未生成额外 context 消息。
5. 其他项目会话不获得工具声明/派发资格，插件卸载撤销注册。

其余检查覆盖当前目录移出、执行中切换目录、跨项目事件/来源、只读与记录开关独立、Release / open / Delete 排除、搜索/读取中 Release、控制字符与中文/emoji 分页完整性、搜索字节预算及续页、摘要命中无轮次时的原文回查、错误/超大响应、重定向、取消和卸载。

完整 DSH 相关回归：

```powershell
node --experimental-strip-types --test plugins/memory-tools/test/*.test.mjs plugins/turn-analysis/test/*.test.mjs plugins/turn-capture/test/*.test.mjs plugins/turn-probe/test/*.test.mjs plugins/service-bridge/test/*.test.mjs evals/four-events.test.mjs
```

**78 passed**，包含原有 62 项和新增 16 项。原生 Host、临时数据库和可见数据均隔离，结束后关闭。未产生真实模型调用。

在 `D:\computer\MemoryHub\backend` 运行：

```powershell
.\.venv\Scripts\python.exe -m pytest -q
```

**80 passed**，仍有既存 Starlette/httpx 弃用提示。启动脚本的 PowerShell 语法解析通过。

人工启用步骤见 [插件说明](../experiments/dsh-local/plugins/memory-tools/README.md)。先取得已存在项目的 UUID 并显式传入；DSH 会话选择该项目根目录。当前没有替用户启用任何真实项目或重启用户 DSH 会话。

## Known Limitations

- 验证的是工具实现和脚本化调用链路，尚未验证真实模型能否在缺少依据时主动查询、合理选择查询词和正确采用结果；不据此宣称总体召回率或 Agent 能力改善。
- 没有自动注入全部事件、上下文充分性检查模型、历史替换、工作集清理、累计读取预算或三维活跃度计数。本步不会让旧原文自动退出上下文，也没有 Token 节省证据。
- 单次 16 KiB 只是工具输出字节上限，不等于总 Context Package 或服务端 Token Budget；多次回读仍会积累工具结果。历史提示也不保证模型完全不会误用旧结论。
- 每个插件实例只绑定一个项目，子 Agent、跨项目关联、Release 历史审计和 open 事件不通过这两个工具开放；受信任用户仍可使用后端管理接口。
- 项目校验只约束这两个工具；后端依赖可信 localhost，没有身份认证，不能替代其他工具和进程的权限隔离。
- 读取响应中的单条原始记录可能因附带流数据过大而超过 1 MiB，届时明确失败；尚未给后端新增可见文本专用分段接口。
- 旧数据不自动建立检索资料；空结果不能证明没有历史。特殊手工会话标识可按事件浏览，不保证通过限定原生会话标识形式的单轮入口读取。
- 状态复核只能阻止返回前已观察到的变化；已发送给模型的工具结果无法撤回，之后的 Release / Delete 不会自动清除原生历史中的旧工具结果。
- 沿用 `version_validity=unchecked`，仍需核对当前代码与结论适用性。没有增加身份认证、代码失效检测或模型推断的长期确认权限。

## Architecture Impact

None。沿用 TypeScript DSH Adapter、FastAPI、SQLite 和已有 Scope / Lifecycle 边界；不改变架构基线、Anchor / Active Task、长期状态控制或 Phase。工具调用的读权限由显式启动配置给出，不因为自动采集开关而推断写权限。

## Suggested Next Smallest Step

用一个预先写好预期的隔离任务做真实 Agent 工具验收：所需错误码仅存在于已封存事件的原文，观察模型是否搜索、回读并据此回答，同时核对无关项目和闲聊没有被带入。先验证这个行为，再讨论工作集与历史替换。
