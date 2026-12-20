# 工程记忆模型验收

固定样例 `four-events.json` 在真实响应出现前定义，输入为**合成对话及合成工具结果**。模型分析与后端写入是真实执行，但不会运行样例所述的构建测试，也不读取用户真实对话。

最新结果见 [EM-007-C](../../../docs/MemoryHub_工程记忆真实模型验收_EM007C.md)，原始可见响应与输入见 [结果 JSON](../../../evals/results/engineering-four-events-2026-11-07.json)。整体为 PARTIAL，预期没有为了通过而修改。

分类规则确认后的 [EM-007-D 定向复验](../../../docs/MemoryHub_工程记忆定向复验_EM007D.md) 已完成，仅 A2 / A4 两例为 PASS；定向结果 JSON（本地 `evals/results/engineering-two-corrections-2026-11-07.json`） 单独保存，原五轮 PARTIAL 不变。

## 不调用模型的检查

在 `experiments/dsh-local/` 运行：

```powershell
node --experimental-strip-types --test evals/four-events.test.mjs
```

八项检查覆盖样例、工具配对、输入投影、未完成运行不能算通过、字段差异、重复派发保护，以及定向模式的两次上限和失败即停。

## 会产生额外模型消耗的运行

```powershell
node --experimental-strip-types scripts/eval-four-events.mjs
```

每次手动执行都会新建隔离运行，最多五次逻辑分析，使用 DSH 已有默认模型和原生登录状态。只查看结果请打开现有 JSON，不要重新执行。运行前应确保没有其他 Host 正在使用本实验的 `.state` profile；脚本不是多 Host 调度器。

仅复验已确认的两处口径时使用下列命令，最多新增两次分析，读取旧输入，不重跑前置轮次或启动后端：

```powershell
node --experimental-strip-types scripts/eval-four-events.mjs --targeted
```

两例预期在 `two-corrections.json` 中另行冻结，原 `four-events.json` 不修改。该模式结果不等于新 Prompt 的全五轮重跑。

运行器启动临时 FastAPI / SQLite 与临时 DSH Host，使用本次独有的 overlay，不改项目记录开关。Host 报告启动 URL 后，运行器才创建显式执行标记。插件先写不可覆盖的 started 标记；同一运行目录已开始过就不能重新派发。任一步分析失败后停止，不自动补跑余下样例，也不自动重试付费请求。DSH 自身的网络中间件策略不等于 MemoryHub 的逻辑调用次数。

每个临时进程正常退出时关闭，证据保留在 `.state/live-four-events-*/`；正式数据库不接收这些样例。源凭据不复制、不写入结果，也不输出到终端。结果只保存模型可见输出、摘要、输入、Token 用量及机械检查，不保存模型 reasoning 文本。

`mechanical-pass` 仅表示事件数量、流隔离、封存状态等机械条件通过。语义审核和冻结字段预期单独记录，不能由该标记宣称模型全部正确。

## EM-009-A：真实 Agent 按需回查

这项与事件分析验收分开：只验证真实 Agent 能否自己选择搜索和原文回读。预期先冻结在 `memory-recall.json`，当前已完成一次受限合成任务：**PASS**，4 次普通模型请求、5 次工具调用，共 9,901 Token。模型保留了原文中的有限验证范围，未把历史资料当成当前代码事实；三个排除标记没有进入实际请求。见 [完整说明](../../../docs/MemoryHub_工程记忆真实Agent验收_EM009A.md) 与 结果 JSON（本地 `evals/results/engineering-memory-recall-2026-11-08.json`）。

新增离线保护检查：

```powershell
node --experimental-strip-types --test evals/memory-recall.test.mjs
```

12 项通过。完整相关离线回归共 90 项通过，未再次调用模型。

完整 Agent 循环的替身预检（使用本地适配器，不访问真实模型生成）：

```powershell
node --experimental-strip-types scripts/eval-memory-recall.mjs
```

真实模式必须额外加 `--live --run-id 全新标识`，会有模型用量。每个运行目录只派发一次，最多 6 次请求，辅助标题等 purpose 被拦截，失败不补跑；不要仅为查看已有结果再执行。Live 使用现有 `.state` 模型配置，运行前须确认没有其他 Host 同用该 profile；替身模式使用独立空 profile。临时数据库与正式库分离，结束后关闭进程。该验收仅开放两个记忆工具和专用只读提示，不能外推到完整生产任务或宣称节省 Token。

## EM-010-A：人工记忆包流程

人工计划在 `manual-package.json`，程序只验证所选项和估算预算，不自动搜索、排序或裁剪。来源固定为已归档 EM-009-A 合成快照，不读取当前服务、不调用模型。

```powershell
node --test evals/manual-package.test.mjs
```

15 项通过，完整相关离线回归共 105 项通过。手工复现：

```powershell
node scripts/preview-context-package.mjs
```

可直接看预览（本地 `evals/results/manual-context-package-2026-11-08/preview.md`）和预算案例（本地 `evals/results/manual-context-package-2026-11-08/budget-cases.json`）。成功只表示 ready_for_review，未确认、未发送；估算 390 不是真实计费用量。模型采用这份包后的行为与生产预算仍待后续验证，见 [EM-010-A](../../../docs/MemoryHub_手工上下文预览_EM010A.md)。

## EM-010-B：人工包的真实采用

复用运行器，增加显式 `--manual-package`。来源先与原归档严格对照并重绑到临时后端，保留原必要项/摘要，重新计量引用转换后的包；只注入一次，每次模型请求前核对完整性与来源状态。

```powershell
node --experimental-strip-types --test evals/manual-package-agent.test.mjs
```

新增 18 项检查通过，完整相关离线回归共 123 项通过。完整替身预检：

```powershell
node --experimental-strip-types scripts/eval-memory-recall.mjs --manual-package
```

真实结果为**核心用包行为通过、整体语义 PARTIAL**：模型在三次请求中使用原文、正确报告任务标识和历史限制，但附加回答把记录 seq 与轮次混用。包估算 411 Token，整轮服务返回 8,843 Token，二者不是同一计量范围。见[记录](../../../docs/MemoryHub_人工记忆包Agent验收_EM010B.md)、实际包（本地 `evals/results/manual-package-agent-context-2026-11-08.json`）及可见证据（本地 `evals/results/engineering-manual-package-agent-2026-11-08.json`）。

Live 同样要求 `--live --run-id 全新标识` 并产生费用，保留本地目录时同一标识拒绝重跑；不要仅为看结果执行。该模式仍不启用正式项目、不替换历史、不提供总请求硬预算或长期状态写入。

用户选择先澄清读取边界后，[EM-010-C](../../../docs/MemoryHub_原文读取边界澄清_EM010C.md) 为生产 memory_read 添加显式范围/结束状态及日志位置说明。4 项新增边界用例、20 项工具检查和 127 项相关离线检查通过，未追加真实模型调用。B 的真实结果与其源码指纹仍对应旧工具版本，保持 PARTIAL；离线返回契约通过不能代替新的真实语义结论。

## EM-011-B：历史退出候选预检

`history-exit.mjs` 是纯快照判断，输入包含 DSH 原始日志/有效列表观察、API 形状的项目/事件/收据/独立记录、封存触发、显式必要项和估算预算。固定 preview_only=true / executable=false，不产生 HTTP、模型调用或真实会话变更。它没有自动选择摘要或接入运行中的封存监听器。

```powershell
node --test evals/history-exit.test.mjs
```

34 项通过，含真实临时后端的分页来源核对与预检前后不变检查。完整相关回归加入 spikes 后共 171 项通过。

```powershell
node scripts/preview-history-exit.mjs
```

只用虚构资料生成 `.state/history-exit-*/` 的两个样例；不读用户 profile 或正式库。干净区间形成候选，原生 runtime-context 交错区间阻止；两者符合事先固定的 Expected 才返回 0。旧输出目录拒绝覆盖。已提交的证据（本地 `evals/results/history-exit-preflight-2026-11-08/evidence.json`）包括输入、结果和实现指纹；[实施记录](../../../docs/MemoryHub_历史退出候选预检_EM011B.md)说明估算及实时状态限制。这是 B 的原模式范围，后续显式分段模式见 C，不把本组通过扩展成生产自动退出可用。

## EM-011-C：保留注入的片段预检

用户已确认 preserve_injections 方向，见[决定 0009](../../../docs/decisions/0009-preserve-injections-and-segment-conversations.md)。新模式仍复用 B 的来源/状态等前置检查，不改变 whole_event 的默认阻止行为。原生或未知注入全部保留，元信息仅用于审计；在同一最早旧事件内选择首个有收益、预算合格且两端工具平衡的普通对话片段。

```powershell
node scripts/preview-history-exit-segments.mjs
```

生成 `.state/history-exit-segments-*/` 的纯合成输入/报告/Markdown，不读用户 profile 或正式库；旧目录拒绝覆盖。候选标明 conversation_fragment，剩余节点继续保留，成功仍为 executable=false。

```powershell
node --test evals/history-exit-segments.test.mjs evals/history-exit.test.mjs
```

55 项通过，完整相关回归 192 项通过；新增量为 20 项分段检查和 1 项真实临时 API 模式检查。公开原生组装器验证分节格式，虚构脱离会话副本验证候选替换不改变保留消息及相对顺序；不是生产执行器或模型语义验收。

查看新证据（本地 `evals/results/history-exit-segments-2026-11-08/evidence.json`）及[实施记录](../../../docs/MemoryHub_原生上下文保留分段_EM011C.md)。旧 B 工件和其实现指纹保留，C 修改后的源码不再与旧版本指纹相同；这是版本边界，不回写旧证据。自有检查点识别及后续重复预检尚未实现。

## EM-011-D：实验检查点核对与重复预检

preserve_injections 模式可接受单独提供的 checkpoint_receipts：从实际替换之前的前缀重算当时合格候选，再核对记录/正文/范围/归属及指纹。不仅凭 source.kind、正文或自报哈希判断所有权；收据仍只是实验输入，不是签名、权限或落盘证明。

```powershell
node scripts/preview-history-checkpoints.mjs
```

只用脱离宿主的虚构 Session 副本，生成 `.state/history-checkpoints-*/` 三份预览：第一次检查点后可继续、第二次后无新候选、正文改动拒绝。原夹具/真实会话不变，固定 executable=false。目录拒绝覆盖，不读真实 profile、不调用模型。

```powershell
node --test evals/history-checkpoints.test.mjs evals/history-exit-segments.test.mjs evals/history-exit.test.mjs
```

82 项通过，本次新增 27 项，完整相关回归 219 项通过。最多 16 份实验收据，资料变化导致原计划不匹配时停止；尚不支持跨新轮次资料变化、生产收据托管、真实自动执行或恢复。查看证据（本地 `evals/results/history-checkpoints-2026-11-08/evidence.json`）与[实施记录](../../../docs/MemoryHub_自有检查点核对_EM011D.md)。旧工件及其源码指纹对应旧版本，保持不变。

## EM-011-E：跨轮次规划依据

实验 API 的可选第二参数 planningBases 独立保存原规划输入；同一原输入指纹不随外部索引增长改变，另用 planning_bases_sha256 记录本次依据集合。明确选择该模式后，依据缺失/不符不回退。历史核对、当前快照检查与最终候选分别判断，始终不授权真实执行。

```powershell
node scripts/preview-history-checkpoint-bases.mjs
```

只生成 `.state/history-checkpoint-bases-*/` 三份纯合成预览：新轮次与元信息编辑可继续；旧事件 Release 时历史可核对、当前停止；依据缺失阻止。输出含 input 与独立规划索引，不读用户 profile，不连接正式库，不调用模型，目录拒绝覆盖。

```powershell
node --test evals/history-checkpoint-bases.test.mjs evals/history-checkpoints.test.mjs evals/history-exit-segments.test.mjs evals/history-exit.test.mjs
```

104 项通过；新增 21 项依据/当前状态检查和 1 项真实临时 API 新轮次/元信息编辑核对，完整相关回归 241 项通过。查看证据（本地 `evals/results/history-checkpoint-bases-2026-11-08/evidence.json`）、[决定 0010](../../../docs/decisions/0010-frozen-planning-bases-and-current-metadata.md)及[实施记录](../../../docs/MemoryHub_跨轮次检查点复核_EM011E.md)。索引不是可信托管或签名，尚无生产删除副本治理、自动执行或恢复；旧证据/源码指纹保持原版本。

## EM-011-F：按已核对覆盖推进旧事件

最早旧事件全部普通原文退出且逐条有已核对操作覆盖后，才按实际来源顺序检查下一旧事件。还有无法继续处理的普通原文残余时停止，不跳过；仍每次最多一个片段，保留全部注入、指令、检查点、必要项、当前和最近封存事件。no_candidates 仅表示本快照没有新候选，不证明任务完成或事件删除。

```powershell
node --test evals/history-event-progression.test.mjs evals/history-checkpoint-bases.test.mjs evals/history-checkpoints.test.mjs evals/history-exit-segments.test.mjs evals/history-exit.test.mjs
```

预检共 122 项，完整相关回归 259 项通过。新增 17 项合成检查和 1 项真实临时 FastAPI / SQLite 的跨事件检查点链、分页原文回读及预检前后不变验证。

```powershell
node scripts/preview-history-event-progression.mjs
```

三份预览写入新建 `.state/history-event-progression-*/`，不读真实 profile，不调用模型。查看证据（本地 `evals/results/history-event-progression-2026-11-08/evidence.json`）、[决定 0011](../../../docs/decisions/0011-advance-only-after-verified-conversation-exit.md)和[实施记录](../../../docs/MemoryHub_旧事件推进_EM011F.md)。E 的跨轮次双检查点样例现在会检查下一短事件并停止，旧 no_candidates 证据及其实现指纹保持原版本；这是有意的推进行为变化。仍无真实执行或生产依据托管。

## EM-011-G：原生维护边界观察

本组为 `spikes/maintenance-boundaries.test.mjs`，不改变快照预检算法。真实 Agent loop 在 pre-step 被显式拒绝，LLM 服务只安装强制拒绝计数入口，不注册供应商。共 14 项原生观察与 1 项 CLI 保护，连同既有原生替换探针共 25 项通过；未重复此前 259 项完整回归。

```powershell
node scripts/probe-maintenance-boundaries.mjs
```

在新 `.state/maintenance-boundaries-*/` 目录保存结果、事件类型/位置轨迹和原生版本指纹，不记录消息正文或读取 profile。查看逐项结果（本地 `evals/results/maintenance-boundaries-2026-11-08/preview.md`）、完整证据（本地 `evals/results/maintenance-boundaries-2026-11-08/evidence.json`）及[实施记录](../../../docs/MemoryHub_空闲维护边界验证_EM011G.md)。原生维护不等于全局写锁、存活证明或跨服务事务；取消需配合，whenIdle 不转报维护任务错误。没有生产调度、真实替换或模型采用结论。

## EM-011-H：只读维护触发接线

`plugins/history-preview` 将真实封存标识、原生维护与已有预检接起来；所需约束/任务和预算来自显式人工会话文件。不会让模型自动识别必要项，缺失或失效则停止。

```powershell
node --experimental-strip-types --test plugins/history-preview/test/*.test.mjs plugins/turn-capture/test/*.test.mjs
```

新增 25 项新插件检查和 1 项收据恢复检查，采集/预检组共 51 项，完整相关回归 300 项通过。真实临时库设置阶段写入合成资料；预检请求仅 GET，原生观察和档案前后不变。真实 Host 只验证可选加载及记录关闭时不读历史；正常候选通过真实 Agent / 临时 API 组合验证。

合成预览（本地 `evals/results/history-preview-trigger-2026-11-08/preview.md`）及证据（本地 `evals/results/history-preview-trigger-2026-11-08/evidence.json`）包含当前输入、报告、GET 方法列表、前后原生观察和版本指纹，均非真实用户资料。运行测试会在新 `.state/history-preview-test-*/` 下产生对应材料。默认不启用真实项目，不执行替换，没有新的模型采用、召回率或节省结论。详见[实施记录](../../../docs/MemoryHub_只读维护触发_EM011H.md)。

## EM-011-I：提交协议的前提证据

[提交/恢复设计](../../../docs/MemoryHub_真实替换提交与恢复协议_v0.1.md)区分操作确认、存储可见和耐久性。用户确认故障暂停及同库依据/Delete 清理方向，具体模型与门控尚未实现。

新增测试位于 spikes，P1—P3 真实 JSONL 观察和旧原生检查共 28 项通过；[Expected](../../../evals/cases/commit-persistence-boundaries.md)在首次运行前固定，结果（本地 `evals/results/commit-persistence-boundaries-2026-11-08/preview.md`）与指纹（本地 `evals/results/commit-persistence-boundaries-2026-11-08/evidence.json`）独立归档。没有运行真实崩溃/断电或操作表事务验证，不重复此前 300 项全套，不将数量相加宣称新全套已通过。H 的预检仍只读，旧真实模型 PARTIAL 保留。

## EM-011-J：依据存储与删除联动

[Expected](../../../evals/cases/operation-evidence-store.md)在实现/首次运行前固定。后端最终 110 项通过（新增 30 项），DSH 全部相关检查重新运行 304 项通过；新增一项测试位于 `plugins/history-preview/test/preview.test.mjs`。该测试收集真实原生维护输入后，显式对临时 API 保存/删除，确认非候选来源 Delete 清空依据且不改变原生会话；不是 H 生产自动写入能力。模型入口零调用。

初版 109 项证据（本地 `evals/results/operation-evidence-store-2026-11-08/preview.md`）保持原指纹。随后复现并修复摘要首尾空白被规范化而漏检的问题，增加回归，按未经规范化的原始 JSON 对照；最终 r2（本地 `evals/results/operation-evidence-store-2026-11-08-r2/preview.md`）记录 110 / 304 及最终指纹。旧 H 工件对应旧测试版本，不覆盖或声称其测试指纹仍匹配。无生产替换、门控、崩溃恢复或新增模型质量结论。
