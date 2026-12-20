# Asterism · DSH 本地运行环境

本目录提供 Asterism 的 DSH 启动器和插件。个人记忆库支持项目绑定、按库搜索、Chat 意图分流、自动归档和事件管理。已有数据库和配置沿用 `memoryhub` 标识。 [启动多库模式](../../docs/MemoryHub_DSH多库时间线.md)

Windows 桌面预览可双击仓库根目录的 [Asterism.cmd](../../Asterism.cmd)，进入主界面后点「编辑」旁的「Asterism」，默认显示星系总览和 Chat 时间线。在右上角可收起星图，或点「示例星图」体验 24 个演示节点。桌面版支持工作区绑定、新轮次自动归档、Chat 分流和 Agent 事件回查。意图判断和归档摘要使用当前会话模型，可能产生费用。桌面版与 Web 版共用记忆数据，请先退出另一端。准备指定版本、查看实测截图和功能差异见 [桌面端适配说明](../../docs/Asterism_DSH桌面端适配_2026-12-14.md)。下文的启动参数适用于 Web 版。

## 版本与安装

- DSH：`@deepseek-ai/dsh@0.2.2-rc.1`。
- Node.js 要求：`>=24.9.0`；本次使用 `24.19.0`。
- 本次安装使用 npm `11.17.0`。
- `package.json` 固定 DSH 版本，`package-lock.json` 固定本次解析的依赖树。
- `allowScripts` 仅列出本次已检查的五项依赖安装脚本及其确切版本，包含 Windows 终端所需的预构建组件安装步骤。

首次拉取本目录或需要恢复依赖时，在本目录运行：

```powershell
npm ci --cache .npm-cache --no-audit --no-fund
```

不需要全局安装 DSH，也不需要在这一步构建 DSH 源码。

`start-dsh.ps1 -SessionLibraries` 在启动前校验并安装 Knowledge 工具范围补丁。它只用于此目录的固定版 DSH。直接运行多库模式的测试或验收脚本前，在本目录运行 `node scripts/patch-knowledge-tool-scope.mjs --mode apply`。停止宿主后可用同一脚本的 `--mode revert` 恢复原始文件。

多库模式下，绑定项目库或自建库即开始自动归档，并对符合条件的新消息进行 Chat 意图判断。`-ArchiveSessionLibraries` 和 `-ChatIntent` 已移除；旧启动命令应去掉这两个参数。首次绑定从新轮次开始采集，历史仍在 DSH 原会话中。意图判断和归档分析均使用会话当前模型。

`-SessionLibraries` 也默认开启 Knowledge 向量查询、单次消息两次检索额度和两次关键词检索均为空时的作答提示。需要做对照时，可以分别传 `-KnowledgeVectorSearch:$false`、`-KnowledgeSearchBudget:$false` 或 `-KnowledgeEmptyReplyCue:$false`。关闭检索额度会一并关闭依赖它的空结果提示。向量需本地模型和索引可用，关键词查询可独立使用。 [Knowledge 使用说明](../../docs/Asterism_Knowledge文档库.md)

多库模式下，Knowledge 普通提问默认先选文档再核对原文。两次额度只计算选文档，候选内可继续定位、查词和阅读。传 `-KnowledgeDocumentSearch:$false` 可独立回到原来的片段检索。禁用检索额度也会关闭文档优先模式。显式目录编号回查仍使用独立工具。

多库模式也为项目库和自建库默认开启本地摘要向量补查。使用 `-EventVectorSearch:$false` 可以单独关闭。Knowledge 片段和事件摘要可共用本地模型，索引按资料范围隔离。

## 启动与停止

在任意 PowerShell 目录运行：

```powershell
pwsh -NoProfile -File D:\computer\MemoryHub\experiments\dsh-local\start-dsh.ps1
```

脚本默认使用端口 `3080`，只监听 `127.0.0.1`。在终端中手动启动时，保持终端运行，按 `Ctrl+C` 停止。

启动日志中的 `dsh web:` 行会给出本次带登录参数的地址。首次访问请使用该完整地址；直接访问不带登录信息的根地址可能返回 `401`，这不是启动失败。不要把登录参数或 API Key 写进版本控制。

端口冲突时，可在同一脚本后指定另一个端口：

```powershell
pwsh -NoProfile -File D:\computer\MemoryHub\experiments\dsh-local\start-dsh.ps1 -Port 3081
```

本次由 Codex 启动的服务使用 `3080`；再次启动同端口实例前应先停止原实例。

## 运行数据与测试目录

| 路径 | 用途 |
| --- | --- |
| `.state/` | 本实验的 DSH_HOME：配置、凭据、会话和存储 |
| `.state/agents/` | 本实验的 DSH_AGENTS_HOME：共享 Agent 配置目录 |
| `test-workspace/` | 首次对话验证用的工作目录 |
| `node_modules/` | 已安装的 DSH 与依赖 |
| `.npm-cache/` | 本目录安装使用的 npm 缓存 |

上述目录均被本目录的 `.gitignore` 排除。启动脚本只为当前进程覆盖 `DSH_HOME` 和 `DSH_AGENTS_HOME`，退出时恢复调用进程的原值，不修改系统环境变量。

这些路径用于分开运行数据，不提供操作系统级访问隔离；DSH 仍以当前用户权限运行。

## 首次连接模型与对话验证

1. 使用启动日志中的登录地址进入 DSH。
2. 在 **Settings → Models** 配置你准备使用的模型服务。DeepSeek 官方 API 可填写其 API Key；其他服务按官方模型配置指南填写提供商或兼容接口。密钥在 DSH 界面中填写，不贴入仓库文档。
3. 在 **Choose workspace** 中添加并选择 `D:\computer\MemoryHub\experiments\dsh-local\test-workspace`。新界面需要先选择工作目录才能开始会话。
4. 新建会话并选择已经配置的模型，发送：`请只回复 DSH_READY，不调用工具、不修改文件。`
5. 收到正常回复后，才算完成基本模型连通验证。此步骤会实际调用所选模型。

## 本次验证记录

日期：2026-11-06。

| 检查 | 结果 |
| --- | --- |
| 安装固定版本，命令行报告版本 | PASS：`0.2.2-rc.1` |
| Web 服务启动 | PASS：`127.0.0.1:3080` |
| 无登录信息访问根地址 | PASS：返回 `401` |
| 使用启动登录地址访问首页 | PASS：返回 `200`，得到 HTML |
| Client 模块启动脚本及主前端脚本 | PASS：均返回 `200`；资源地址按 HTML 实体解码后检查 |
| Windows 原生组件 | PASS：koffi 加载成功，PTY 执行固定 `echo DSH_NATIVE_OK` 得到预期结果 |
| 运行数据忽略规则 | PASS：本地凭据与 node_modules 被 Git 忽略 |
| 浏览器实际交互与页面渲染 | 未验收：本次浏览器自动检查工具未能启动，HTTP 检查不替代交互验收 |
| 模型连接与真实轮次 | PASS：使用用户现有默认模型完成一次固定短回复，Probe 恰好记录一次整轮结束 |
| 真实模型工具执行 | 未验收：真实验收要求不调用工具；多步和工具配对由固定事件测试覆盖 |
| 只读轮次 Probe | 后续 EM-001 已通过六项轮次测试和一项实际 CLI 加载测试，见下方入口 |
| 工程记忆事件采集与归档 | 默认关闭；EM-007-C 四事件核心约束通过，字段口径差异，整体 PARTIAL |
| DSH Host → FastAPI 健康检查 | PASS：当前受管实例已连接，未登录访问仍返回 401 |
| 浏览器模块发布 | PASS：原生启动图、工厂资源与导出物化通过；实际按钮交互尚未视觉验收 |
| 历史替换前置实验 | PASS：五项虚构消息测试；未修改用户真实历史 |

S1 有一次专用真实模型短回复验收；EM-007-C 新增五次真实辅助分析，仅处理合成样例，未启用真实项目。检索与长任务工作集策略尚未实现。

## EM-001：只读轮次 Probe

完整说明、文件清单和验收边界见 [轮次 Probe](plugins/turn-probe/README.md)。

启动脚本新增可选参数 `-Probe`，用于加载本地 TypeScript 插件；默认不加载。需要启用时，先停止原有实例，再运行：

```powershell
pwsh -NoProfile -File D:\computer\MemoryHub\experiments\dsh-local\start-dsh.ps1 -Probe
```

本实验只在指定测试工作目录观察完整轮次，输出不含正文的诊断；不保存长期记忆，不改写模型输入。当前受管的 3080 实例已启用 Probe 和下面的 Bridge；启用前已确认所有会话没有运行、排队或待确认操作，原有模型配置继续保留。

## EM-002：本地服务连接检查

前台复现启动方式（先停止旧实例）：

```powershell
pwsh -NoProfile -File D:\computer\MemoryHub\experiments\dsh-local\start-dsh.ps1 -Probe -Bridge
```

`-Bridge` 会先构建一个使用宿主共享 React 的单文件 Client 模块，再加载 Host overlay。右下角的星形按钮显示连接状态，通过原生认证通道调用 Host，再由 Host 访问现有 FastAPI `/health`。本机后端使用 `127.0.0.1:8000`，详见 [Bridge 说明](plugins/service-bridge/README.md)。

本次后台受管进程与日志位于 `.state/web.pid`、`.state/backend.pid`、`.state/web.stdout.log` 和对应 stderr 文件；不要把它们提交到 Git。前台脚本不自动转成后台管理模式。

## EM-003：安全历史替换前置实验

虚构消息实验及复现命令见 [历史替换实验](spikes/README.md)。实验同时验证本地原文副本与 DSH 原始日志仍可读，项目规则和当前未完成工作仍留在有效历史中；没有启用用户真实会话的自动替换。

## EM-006：增量轮次暂存

新增可选 `-CaptureProjectId`，需明确项目 ID，并由用户在后端开启该项目记录。默认不加载；当前受管实例仍只运行 Probe / Bridge，没有开启真实项目采集。

每个 DSH 会话独立维护处理位置，副本保存在 `.state/capture/`；首次跳过旧历史，失败不推进，已登记会话可从原生磁盘日志回补。尚不创建正式事件、调用分析模型或替换上下文。启用方法、就绪状态与限制见 [采集插件说明](plugins/turn-capture/README.md)，新增 16 项测试与全部 35 项接入回归结果见 [实施记录](../../docs/MemoryHub_工程记忆增量采集_EM006.md)。

## EM-007-A：单轮分析契约

已实现独立分析辅助函数，复用该会话的模型选择，并用 13 项模型流替身测试验证输入预算、三类动作和失败拒绝。它没有自动插件入口，不会因启动 DSH 自动调用模型；正式事件协调器与真实语义验收尚未完成。见 [分析说明](plugins/turn-analysis/README.md) 和 [实施记录](../../docs/MemoryHub_工程记忆单轮分析_EM007A.md)。

## EM-007-B：正式事件协调

后续 EM-007-B 已接入可选正式协调：增加 `-AnalyzeEvents` 才会分析与写入，项目记录也必须显式启用。关闭或重启不封存，切换话题或手动结束才封存。成功分析缓存、原子写入、收据、删除防重放及清理已用模型替身验证；DSH 相关 57 项测试通过。此前 3080 的配置只有 Probe / Bridge；本轮仅使用临时 Host，结束后关闭。

使用方式见 [采集与分析说明](plugins/turn-capture/README.md)，实现与文件清单见 [EM-007-B](../../docs/MemoryHub_工程记忆正式事件协调_EM007B.md)。

## EM-008 / EM-009：基础查询与只读工具

后端已支持按完成轮次保存关键词/别名，项目内查询按事件汇总；新词生成质量尚未真实验收。可选 `-MemoryProjectId` 将现有 API 接为 `memory_search / memory_read`，固定项目及 active + sealed 范围，按需分段返回摘要与可见原文。

该开关不启用 Capture / Analyze，不要求记录开关打开；当前未替用户启用真实项目。只读工具不会移除旧历史、自动选择全部摘要或建立完整 Token Budget。实现阶段通过后端 80 项、DSH 相关 78 项离线检查。

后续 [EM-009-A](../../docs/MemoryHub_工程记忆真实Agent验收_EM009A.md) 已完成一个受限真实 Agent 回查任务，结果 PASS；4 次请求共 9,901 Token，未混入三个排除标记。新增 12 项保护检查、相关离线回归共 90 项通过。默认项目配置不变，不外推为总体召回率或上下文管理已经完成。

启用、分页与调试见 [memory-tools](plugins/memory-tools/README.md)，完整文件清单见 [EM-009](../../docs/MemoryHub_工程记忆只读工具_EM009.md)。历史章节中的受管实例状态是当时记录，不表示服务现在仍运行。

## EM-010-A：手工 Context Package 预览

先用 `evals/manual-package.json` 明确必要信息、事件选择/排除及估算预算，再生成可审查工件。仅处理归档合成快照，不联网、不启动 DSH、不写正式记忆，也不自动选择或派发。

```powershell
node scripts/preview-context-package.mjs
```

输出目录含 `preview.md / review.json`，超限或范围错误会阻止提供 context_text，必要项完整保留。15 项新增检查、105 项相关离线回归通过；样例完整提案估算 390 Token，估算上限 1,800。该估算不代表服务端实际用量或完整 Token Budget。见实际预览（本地 `evals/results/manual-context-package-2026-11-08/preview.md`）与[实现说明](../../docs/MemoryHub_手工上下文预览_EM010A.md)。

后续 [EM-010-B](../../docs/MemoryHub_人工记忆包Agent验收_EM010B.md) 已将同一人工计划严格重绑到临时来源，做真实 Agent 验收：核心行为及 18 项机械检查通过，附加来源尾页说明有位置/轮次混淆，整体 PARTIAL。包转换后估算 411 Token，整轮实际合计 8,843 Token；包的精确独立占用未知，不比较节省率。该任务新增 18 项检查、相关离线回归共 123 项通过。原预览与旧真实证据未改，正式项目仍未启用。

用户随后选择先澄清读取边界。[EM-010-C](../../docs/MemoryHub_原文读取边界澄清_EM010C.md) 已明确 memory_read 的读取范围、游标结束状态、空页原因和记录位置单位，新增 4 项回归，相关离线检查共 127 项通过。不追加真实模型调用，旧 B 结果保留 PARTIAL；新字段与旧 next 参数兼容，尚未实现历史替换。

## EM-011-A：自动退出契约与原生边界

用户确认每次新事件封存归档成功后，在会话真正空闲时自动检查旧历史，同时保留当前进行中事件、必要信息和最近一个封存事件。当前只形成[设计契约](../../docs/MemoryHub_历史退出安全契约_EM011A.md)与[决定 0008](../../docs/decisions/0008-automatic-history-exit-and-recent-event.md)，尚未加载生产退出逻辑。

```powershell
node --test spikes/history-exit-boundaries.test.mjs spikes/history-replacement.test.mjs
```

10 项通过（新增 5 项），仅虚构会话、无模型调用：后续系统节点可被原生 replace 遮蔽，替换必须按有效列表顺序，回放不是撤销，flush 未参与或失败不能宣称已落盘/自动回滚。详见 [spikes](spikes/README.md)。下一步为候选预检，未写正式库，未验证完整自动退出质量或节省量。

## EM-011-B：退出候选预检

根据原始日志/有效列表、正式收据/来源快照、显式必要项及封存触发信息，给出一个连续候选或明确阻止原因。当前是纯只读快照判断，没有自动监听器、真实维护锁或替换执行。

```powershell
node scripts/preview-history-exit.mjs
```

生成两份合成预览：干净区间 candidate_preview，夹有 runtime-context 的旧对话 blocked。结果仍固定 executable=false；可直接查看归档预览（本地 `evals/results/history-exit-preflight-2026-11-08/clean.md`）与阻止样例（本地 `evals/results/history-exit-preflight-2026-11-08/native-context.md`）。

```powershell
node --test evals/history-exit.test.mjs
```

34 项通过，包括真实临时 FastAPI/SQLite 分页来源核对；含旧历史原语的完整相关离线回归共 171 项通过。没有模型费用或正式库写入；该版未开放分段，后续新模式见 EM-011-C，原记录见 [EM-011-B](../../docs/MemoryHub_历史退出候选预检_EM011B.md)。

## EM-011-C：原生注入保留与分段

用户选择保留全部原生注入。实验输入显式选择 preserve_injections 后，仅在同一最早旧事件内划分普通对话片段；原生节点原文和相对顺序保留，一次最多一个安全候选，不拆开跨注入的工具关系。旧 whole_event 默认行为不变。

```powershell
node scripts/preview-history-exit-segments.mjs
```

只生成保留快照的候选（本地 `evals/results/history-exit-segments-2026-11-08/preserved-snapshot.md`）和工具边界阻止反例（本地 `evals/results/history-exit-segments-2026-11-08/cross-tool-pair.md`），不执行真实替换。

```powershell
node --test evals/history-exit-segments.test.mjs evals/history-exit.test.mjs
```

55 项通过，完整相关离线回归共 192 项通过。临时 API 验证新旧模式，脱离宿主的合成回放副本验证保留内容/顺序；没有真实模型或正式库写入。现有检查点仍会阻止下一次预检，尚未实现持续自动退出。见 [EM-011-C](../../docs/MemoryHub_原生上下文保留分段_EM011C.md)及[决定 0009](../../docs/decisions/0009-preserve-injections-and-segment-conversations.md)。

## EM-011-D：检查点来源核对

实验输入单独提供操作收据，预检从检查点之前的日志重算候选，核对正文/范围/归属和指纹；规划资料不变时可以继续预检下一片段。自称 MemoryHub、旧 spike 或原生压缩不自动通过。

```powershell
node scripts/preview-history-checkpoints.mjs
```

生成继续下一片段（本地 `evals/results/history-checkpoints-2026-11-08/next-fragment.md`）、无新候选（本地 `evals/results/history-checkpoints-2026-11-08/finished-originals.md`）和正文改动拒绝（本地 `evals/results/history-checkpoints-2026-11-08/tampered-checkpoint.md`）三份纯合成预览。只有脱离宿主的虚构副本应用检查点，原夹具和真实会话不变。

```powershell
node --test evals/history-checkpoints.test.mjs evals/history-exit-segments.test.mjs evals/history-exit.test.mjs
```

82 项通过，完整相关回归 219 项通过。当前收据不是身份认证或落盘证明，最多 16 份，规划资料变化时保守停止；没有真实执行、自动触发或恢复。见 [EM-011-D](../../docs/MemoryHub_自有检查点核对_EM011D.md)，无模型费用或正式库写入。

## EM-011-E：原规划与当前状态分离

显式提供独立 planningBases 时，用原资料重算历史检查点，再按当前事件/来源/必要项等条件预检。分类元信息变化按决定 0010 允许；Release/Delete、来源或摘要变化等仍停止，历史通过不代表当前可继续。

```powershell
node scripts/preview-history-checkpoint-bases.mjs
```

生成新轮次继续（本地 `evals/results/history-checkpoint-bases-2026-11-08/new-round.md`）、历史通过但当前停止（本地 `evals/results/history-checkpoint-bases-2026-11-08/released-event.md`）和依据缺失（本地 `evals/results/history-checkpoint-bases-2026-11-08/missing-basis.md`）三份合成预览，不读真实 profile、不执行真实替换。

```powershell
node --test evals/history-checkpoint-bases.test.mjs evals/history-checkpoints.test.mjs evals/history-exit-segments.test.mjs evals/history-exit.test.mjs
```

预检组 104 项、完整相关回归 241 项通过，含真实临时 API 的新轮次及元信息编辑。最多 16 项独立依据、每项 1 MiB，缺失不回退；不是生产托管、身份或落盘证明。见 [EM-011-E](../../docs/MemoryHub_跨轮次检查点复核_EM011E.md)，无模型费用或正式库写入。

## EM-011-F：已覆盖旧事件之间推进

按[决定 0011](../../docs/decisions/0011-advance-only-after-verified-conversation-exit.md)，最早旧事件全部普通原文均有已核对检查点覆盖后，才检查下一个旧事件。有短残留、必要信息、预算或工具边界阻止时停止，不跳过；每次仍只一个片段。注入、指令、检查点和保留窗口不变。

```powershell
node scripts/preview-history-event-progression.mjs
```

生成下一事件（本地 `evals/results/history-event-progression-2026-11-08/next-event.md`）、当前快照旧事件全部覆盖（本地 `evals/results/history-event-progression-2026-11-08/all-covered.md`）和短残留停止（本地 `evals/results/history-event-progression-2026-11-08/short-residual.md`）三份合成预览，新目录拒绝覆盖，不读真实 profile 或写正式库。

```powershell
node --test evals/history-event-progression.test.mjs evals/history-checkpoint-bases.test.mjs evals/history-checkpoints.test.mjs evals/history-exit-segments.test.mjs evals/history-exit.test.mjs
```

预检共 122 项、完整相关回归 259 项通过；新增 17 项合成检查与 1 项真实临时 API 跨事件检查点链验证。见[实施记录](../../docs/MemoryHub_旧事件推进_EM011F.md)。旧证据保留原版本；仍无真实监听、维护互斥、执行或恢复，没有新增模型请求。

## EM-011-G：原生空闲维护边界

固定版本原生 Agent 的 runMaintenance 同步取得维护阶段，新唤醒输入先排队；公开状态仍 idle。whenIdle 等待维护及释放后的活动，但不预留阶段，也不证明任务成功。turn/end 时 driver 仍可能 running。

```powershell
node --test spikes/maintenance-boundaries.test.mjs spikes/history-exit-boundaries.test.mjs spikes/history-replacement.test.mjs
```

新增 14 项原生观察和 1 项 CLI 保护，合计 25 项通过；本次未重复此前 259 项完整回归。只用真实原生服务和内存合成会话，pre-step 拒绝所有轮次，模型入口计数为零；没有加载真实 profile、后端或生产采集插件。

```powershell
node scripts/probe-maintenance-boundaries.mjs
```

生成逐项观察（本地 `evals/results/maintenance-boundaries-2026-11-08/preview.md`）及轨迹/指纹（本地 `evals/results/maintenance-boundaries-2026-11-08/evidence.json`），旧目录拒绝覆盖。直接 Session 写入可绕过维护阶段，取消需回调配合，旧已注销对象不能作为存活证明；这些限制见[实施记录](../../docs/MemoryHub_空闲维护边界验证_EM011G.md)。尚无生产维护锁接线、监听器或执行器。

## EM-011-H：封存后只读预检

可选 history-preview 接收正式封存标识，在原生维护窗口内读取人工必要项/预算和最新来源，调用既有预检；不修改历史，不调用模型，默认启动器不加载。人工清单按用户确认的[决定 0012](../../docs/decisions/0012-explicit-session-plan-for-readonly-maintenance.md)提供，失效即停止。

```powershell
node --experimental-strip-types --test plugins/history-preview/test/*.test.mjs plugins/turn-capture/test/*.test.mjs
```

51 项通过，完整相关离线回归 300 项通过。包括真实临时 API 与 Agent、只读 Host 加载、手动封存发现、读取中删除/Release/清单或日志变化、卸载取消及通知恢复。查看[配置与 patch](plugins/history-preview/README.md)、合成预览（本地 `evals/results/history-preview-trigger-2026-11-08/preview.md`）和[实施记录](../../docs/MemoryHub_只读维护触发_EM011H.md)。未启用真实项目；持久依据、审计和恢复、真实替换仍未实现。

## EM-011-I：提交/恢复协议与落盘前提

用户确认不确定提交时暂停后续模型请求，并将正式操作依据托管在原 SQLite、Delete 时清理派生正文。具体协议见[设计](../../docs/MemoryHub_真实替换提交与恢复协议_v0.1.md)和[任务记录](../../docs/MemoryHub_提交与恢复协议_EM011I.md)；本步未新增操作表、故障门控或执行器。

```powershell
node --test spikes/commit-persistence-boundaries.test.mjs spikes/maintenance-boundaries.test.mjs spikes/history-exit-boundaries.test.mjs spikes/history-replacement.test.mjs
```

28 项通过，含 3 项新真实 JSONL 观察：有监听器但无写者时 flush 仍可 true；正确屏障与独立读取确认实际记录；聚合 flush 失败后可能已有记录，只重试屏障而不重复 append。使用全新合成目录、不加载模型或正式库，不模拟断电/崩溃。查看结果（本地 `evals/results/commit-persistence-boundaries-2026-11-08/preview.md`）。本次未重复此前 300 项全套回归，H 保持只读。

## EM-011-J：独立操作依据与 Delete 联动

后端新增同库独立依据 API，阶段仅 `evidence_only`；DSH 生产插件不变，H 仍只读。新增一项原生维护输入往返测试：在真实临时 API 保存收集结果，删除一个非候选来源事件，确认依据正文清空、候选仍在、原生会话不变。

最终后端 110 项、完整相关 DSH 回归 304 项通过，无模型请求或正式库写入。已覆盖传递依赖、同事务回滚、Release 区别和不可恢复重试；没有自动保存、执行器或故障门控。查看[实施记录](../../docs/MemoryHub_操作依据存储与删除联动_EM011J.md)和最终证据 r2（本地 `evals/results/operation-evidence-store-2026-11-08-r2/preview.md`）。

## EM-011-K/L 原生请求暂停

受控本地运行时采用固定版本 `0.2.2-rc.1`。可选补丁按决定 0014 在原生队列取出前暂停，最后一个凭据释放后恢复队列。安装或回滚前先关闭使用这份运行时的 DSH 进程，随后在 `experiments/dsh-local` 执行对应命令。

| 用途 | 命令 |
| --- | --- |
| 核对状态 | `node scripts/patch-request-pause.mjs --mode status` |
| 应用补丁 | `node scripts/patch-request-pause.mjs --mode apply` |
| 定向验证 | `node --test spikes/request-pause.test.mjs spikes/request-pause-patch.test.mjs` |
| 恢复原始文件 | `node scripts/patch-request-pause.mjs --mode revert` |

工具检查版本及三份目标文件的 SHA-256。未知文件或版本会中止操作。精确匹配的混合状态可以重新应用或回滚。重新安装依赖后用状态命令核对。定向测试在原版运行时时只运行六项补丁工具检查，原生补丁用例会明确跳过。详见[实施记录与测试边界](../../docs/MemoryHub_DSH原生请求暂停_EM011KL.md)。

## EM-011-N 启动时接管暂停

使用 `-StartupGateProjectId` 显式启用。先启动本地 MemoryHub 服务并确认项目根目录已绑定到本启动器使用的 `test-workspace`。启动器会检查已安装的原生暂停补丁。缺少门控服务或项目绑定不匹配时，受保护的 Host 无法启动 AgentLoop。

在 `experiments/dsh-local` 下运行这一行并输入该项目 ID。

```powershell
.\start-dsh.ps1 -StartupGateProjectId (Read-Host 'Project ID bound to test-workspace')
```

DSH 打开或恢复匹配的根会话时，先查 SQLite。暂停记录存在时保留原生队列。查询失败时先修复本地服务或项目绑定，再重开会话。门控仅在这个启动方式中启用，已接管的暂停需要后续对账流程解除。 [实施与复验](../../docs/MemoryHub_DSH启动门控_EM011N.md)

## EM-011-O/R 对账与写者屏障

在 `experiments/dsh-local` 下运行下面的命令，输入已经登记暂停的项目、会话、操作和原生 JSONL 目录。默认压缩为 `zstd`。对无压缩日志追加 `--compression none`。

```powershell
node scripts/inspect-operation.mjs --project-id (Read-Host 'Project ID') --session-id (Read-Host 'Session ID') --operation-id (Read-Host 'Operation ID') --storage-root (Read-Host 'Absolute JSONL root')
```

写者补丁是暂停补丁上的第二层。切换前关闭使用这份运行时的 DSH 进程。若要同时回滚两层，先回滚写者层。

| 用途 | 命令 |
| --- | --- |
| 核对写者层 | `node scripts/patch-writer-proof.mjs --mode status` |
| 应用写者层 | `node scripts/patch-writer-proof.mjs --mode apply` |
| 回滚到仅有暂停层 | `node scripts/patch-writer-proof.mjs --mode revert` |

CLI 只读，不运行屏障。内部屏障核对仅供后续提交接线。 [验证和适用范围](../../docs/MemoryHub_只读对账与写者屏障_EM011OR.md)

## 官方参考

真实四事件验收入口、六项离线保护测试和消耗说明见 [Eval 说明](evals/README.md)，本次结果见 [EM-007-C](../../docs/MemoryHub_工程记忆真实模型验收_EM007C.md)。当前正式项目未启用；本次隔离进程均已关闭，不据此宣称 3080 正在运行。

- [安装与运行](https://github.com/deepseek-ai/deepseek-harness/blob/fcc0ad462172522aaf5c93a7b2e01f6b9f0b0159/README.md#run)
- [Web UI 与工作目录](https://github.com/deepseek-ai/deepseek-harness/blob/fcc0ad462172522aaf5c93a7b2e01f6b9f0b0159/docs/user/guide/index.md)
- [模型配置](https://github.com/deepseek-ai/deepseek-harness/blob/fcc0ad462172522aaf5c93a7b2e01f6b9f0b0159/docs/user/guide/providers.md)
