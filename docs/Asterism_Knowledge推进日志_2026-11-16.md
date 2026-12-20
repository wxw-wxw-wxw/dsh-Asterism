# Asterism Knowledge 推进日志

从 2026-11-16 起记录每一步的改动、验证和待确认事项。起点是普通 Knowledge 搜索的编号续查提示。 [前序验收](Asterism_Knowledge文档库.md#普通搜索的编号续查提示)

## 01 核对实际模型请求的工具列表

- 读取四个已有浏览器合成会话的 DSH `request/header`，只提取工具名称。普通搜索与两阶段回查的首个请求都是 33 个工具。其中一个是匹配当前模式的 Knowledge 工具，另外 32 个包括 `read`、`glob`、`grep`、`edit`、`write`、`pwsh`、`working_directory`、`web_search`、`web_fetch` 和 `subagent`。两种入口的 Knowledge 工具收起后，其余 32 个仍出现。仅 Knowledge 诊断轮的工具数从 1 变为 0。
- 因此界面的选库收据约束了 MemoryHub 自己的检索工具。DSH 的工作区工具仍独立进入模型请求。先前普通入口的 `working_directory` 和 `glob` 都在实际定义列表中。 首轮及诊断的模型行为（本地 `evals/results/asterism-knowledge-ordinary-identifier-hint-2026-11-15.json`）
- DSH `0.2.2-rc.1` 的 `agent/inbox/claimed` 在工具解析前发出，`agent/pre-step` 在工具解析和系统提示组装后运行。按轮限制工具的可行切入点是认领消息时。下一步用本地替身验证恢复、混合消息和会话级工具。
- 本步只读取合成运行记录和本地原生代码。新增外部模型请求为 0。
- 归档每次请求头变化对应的工具清单。归档只含合成运行标签、位置和工具名。 请求头清单（本地 `evals/results/asterism-knowledge-tool-inventory-2026-11-16.json`）

## 02 验证 DSH 原生工具限制的时机和寿命

- 在真实 DSH Agent Loop 中用模型流替身模拟普通选库、两阶段回查、同一轮混入普通消息、并发会话以及下一条普通消息。认领时装入会话级 `tools.restrict`，轮末移除。选库隐藏继承的工作区工具，并发会话与下一轮普通消息仍能看到自己的工作区工具。演练对混合消息收起所有继承工具。
- 会话本地注册的工具仍进入请求。就算 `allow: []`，这些工具也不受继承工具限制。原生执行守卫可以挡住实际执行，但仍会发送工具定义，且原生流程可能先进入已有审批逻辑。测试确认守卫也会收到模型尝试调用的已隐藏继承工具。
- 原生边界定向测试 2 项通过。测试中的选库 ID 是合成标识。真实接入需要独立核验 `session_id` 与 `request_id` 的选库收据，并明确混合消息、会话本地工具和审批的处理规则。 [可复现测试](../experiments/dsh-local/plugins/memory-tools/test/prompt-routing-boundary.test.mjs)

## 03 形成候选范围决策

- 现有假设 → 「按所选库发送」约束记忆召回，DSH 自带工具独立可用。
- 真实证据 → 两种 Knowledge 入口的实际请求都带 32 个其他工具。原生限制可收起继承工具，会话本地工具仍然显示。
- 变更原因 → 文档问答可以减少无关工具选择，用户也需要能够清楚看到本轮的实际工具范围。
- 候选设计 → 如果用户选择仅文档问答，为单轮定义可见工具与执行工具的同一边界。输入混合、授权失败和轮末恢复要各有明确行为。现有 DSH 公开限制可作为继承工具的实现，完整边界需另验证。
- 影响范围 → DSH 单轮工具列表、混合消息、会话本地注册与现有审批。正式行为待评审。后续优先推进无需改变 DSH 能力边界的 Knowledge 检索正确性工作。

## 04 记录完整工具列表并复现误续查

- 浏览器验收器现在保存每次实际模型请求的全部工具名称，保留原有 Knowledge 工具子集字段。旧运行的工具列表已从 DSH 请求头复核，无需再次发模型请求。 [验收器](../experiments/dsh-local/evals/knowledge-reference-product.mjs)
- 真实 DSH Agent Loop、临时 Knowledge HTTP 服务和模型替身重现错误。用户填写 `Beacon zeppelin`，第一次检索只靠 `beacon` 返回了 `Beacon bay`，旧代码仍执行第二次查询 `BX-71R2`。另写了只从文件名命中目录关键词的用例。

## 05 要求目录片段正文包含关键词

- 两阶段工具只从正文包含用户目录关键词的候选片段提取编号。误命中时返回 `reference_not_found`，附 `directory_keyword_not_in_passage` 原因，并停在第一次检索。大小写、全角拉丁字母和多余空格仍可规范化匹配。普通搜索继续沿用现有检索规则。 [回查实现](../experiments/dsh-local/plugins/memory-tools/src/knowledge-reference.mjs)
- 相关离线回归 63 项通过。覆盖关键词退化、仅文件名命中、合法唯一编号、多个候选编号和全角关键词。修复只处理首次目录证据，不据此确认编号与段落中每个事实的关系。新增外部模型请求为 0。

## 06 保留中文目录断行与段落边界

- 新用例发现正文确认会拒绝跨单行换行的中文名称。现在正文匹配允许段落内的连写汉字跨单行换行，但关键词不会跨空行拼接。`旋翼设备` 能从断行目录续查 `CA-44Q`，分属两段的 `Horizon` 和 `carrier` 不会触发续查。
- 默认关键词路径完整回归 63 项通过。启用合并关键词查询后，包含四种负例和正常续查的生产入口集成测试也通过。新增外部模型请求为 0。 [集成测试](../experiments/dsh-local/plugins/memory-tools/test/tools.test.mjs)

## 07 要求正文表述保留出处的数值边界

- 普通搜索与两阶段回查的模型上下文都加入同一条说明，要求保留引文已写明的适用范围、单位和统计周期，缺失的条件明确标为原文未说明。该说明在最后一次检索后仍需出现在模型请求中。普通未选库消息测试验证了提示不会串轮。 [插件实现](../experiments/dsh-local/plugins/memory-tools/src/index.ts)
- 两项本地定向测试已通过。真实诊断计划沿用前序相同的 Beacon 合成题和仅 Knowledge 工具配置。预先规定答案需给出 240 条并能回读详情，且正文不得声称是每次、每批或每周期；可以说明这些口径未给出。

## 08 真实诊断复测保留负面结果

- 已确认数值边界说明出现在两次实际模型请求中，包括没有剩余工具的回答请求。模型在首步并行查询 `Beacon bay 传输上限` 和 `Beacon bay`，两次都只查到目录，放弃了编号续查。答案把未检索到详情写成文档没有数字。由于详情未进入模型，本次证据不足以判断数值边界说明是否改善了带数字的答案。
- 两次模型请求共 4,775 Token，临时 SQLite 与工作目录已清理。检索和答案均判为 FAIL，旧版机械字段保留在原始运行记录中。 真实诊断记录（本地 `evals/results/asterism-knowledge-evidence-scope-2026-11-16.json`）

## 09 修正验收报告的通过条件

- 验收器分别报告执行是否正常结束和证据链是否完整。顶层通过需要成功执行，并取回且回读目录与详情引用，答案含预期数值。正文有无添加统计口径仍人工核查。使用新规则重判第 08 步，执行通过，证据链和总体判定失败。
- 18 项评测与边界测试通过。包含正常结束但只有目录的反例、完整两阶段证据的正例和请求绑定变动的反例。 [评测回归](../experiments/dsh-local/evals/knowledge-budget-live.test.mjs)

## 10 发布两阶段证据前复核版本

- 真实 DSH 加临时 SQLite 的新用例复现竞争。首次目录把 `Saffron ledger` 指向 `VF-31G`，第二次查询前正式替换为 `NM-42K`，旧工具仍返回 `ok` 和旧映射。
- 两次查询后，工具通过现有出处接口重新打开将返回的目录、详情，检查出处身份、正文和当前版本。出现替换或删除时返回 `reference_source_changed`。复核服务失败返回 `reference_source_check_failed`。两者均不交付旧证据，已执行的两次查询计入额度。复核沿用当前会话和消息授权，属于额外出处读取。它不能把多次请求变成同一时点的原子快照。 [客户端复核](../experiments/dsh-local/plugins/memory-tools/src/client.ts)
- 修复后 DSH 相关回归 86 项、后端 Knowledge 相关 9 项通过。合并关键词模式下的生产入口集成测试也通过。新增外部模型请求为 0。

## 11 重放旧题并收紧证据不足的表述

- 将已验收的 Seaglass 与 Linden 合成文档接入正式两阶段工具的离线回归。目录过滤和版本复核加入后，仍能经 `MX-73V8K` 查回 240 条，并经 `sweep.6q31` 查回 `amber-staging`，引用命中原来指定的详情文件。
- 证据范围提示新增区分「取回的片段不足以确定答案」和「文档库不存在答案」。产品入口模型替身确认最后一步收到该提示。现有两个定向集成测试和 18 项评测与边界测试通过，真实模型是否会采用这句表述仍待独立验证。

## 12 核对复核期间的授权变化

- 回查进行了两次检索，并开始复核出处后，测试端让该消息的选库收据失效。工具仅返回 `scope_denied`，没有交付已取回的目录或详情。合并关键词模式生产入口定向测试通过。
- 完整套件首轮出现夹具复用失败。另一条测试已经导入相同的归档文档，服务按原样重传返回 HTTP 200。修正测试夹具，允许已知归档文档的幂等导入，以便在定向和完整运行中复用同一组文件。
- 修正后完整 DSH 相关回归 86 项通过。

## 13 演练隐藏会话本地工具的公开接口

- 在离线根会话上通过公开 `setExecutor` 安装实验包装器。它在模型工具描述组装时过滤本地工具，执行继续走原生执行器。对照确认两阶段请求仅带 Knowledge 工具，下一轮普通消息恢复原有工具。
- 模型替身仍可提交一个未暴露的工具名。执行守卫挡住了真实调用，但测试监听到这次调用先进入 `tools/pre-execute`，所以仅过滤工具描述和增加执行守卫还不能保证不会触发现有审批流程。正式方案仍需确定是否改变当前 DSH 工具权限及阻断时机。两项本地边界测试通过。 [模型入口与执行边界测试](../experiments/dsh-local/plugins/memory-tools/test/prompt-routing-boundary.test.mjs)

## 14 核对早期拒绝与后注册监听器的顺序

- 在同一个离线实验中前置 `tools/pre-execute` 拒绝分支，阻止了后续监听器看到伪造的本地工具调用。另一个稍后注册且同样前置的监听器仍可先看到该调用。公开监听器能在已知装载顺序下提前拒绝，装载顺序本身是一个产品约束。两项原生边界测试通过。
- 工具范围的正式决策仍待评审。下一项独立验证改走正式两阶段入口，确认有完整引文时，原文未说明的统计周期是否仍被填入答案。实验只开放 Knowledge 工具，预期最多两次模型请求。

## 15 两阶段入口真实复验通过

- 正式浏览器入口用 Beacon 合成题，在仅开放 Knowledge 的诊断会话按 `Beacon bay` → `BX-71R2` 完成两次检索。答复给出 240 条记录，将数值限定到 `BX-71R2`，明确原文未说明统计周期。两处引用经回读吻合，浏览器打开了直接写出 240 的详情第 1 行。 真实复验记录（本地 `evals/results/asterism-knowledge-reference-evidence-scope-2026-11-16.json`）
- 执行、证据链和人工答案判定均通过。两次模型请求共 4,054 Token，两个请求均实际包含证据范围提示。结论限于这次两阶段诊断。临时 SQLite 与工作目录已清理。

## 16 核对删除后的出处处理

- 在两次搜索之间从临时库删除另一个合成目录。详情查询仍可找到旧编号的原文，目录复核得到 404。工具返回 `reference_source_changed`，没有交付旧目录或详情。生产入口定向测试通过。

## 17 限制同一片段内的编号关联

- `Granite pump` 的段落没有编号。同一片段的另一段写了其他设备的 `GS-20H`。修复前仍错误触发第二次搜索。现在只从关键词所在段提取编号。Markdown 的独立标题可以关联紧随其后的第一段，以支持常见的标题和正文分行格式。
- 生产入口和原型定向测试 2 项通过，合并关键词模式同一生产测试通过。包括拒绝无关段落、保留 Markdown `Silver dock` 标题下的有效编号，以及此前的真实验收样例离线重放。文本关联仍是局部证据，答案需要直接支持所问事实。

## 18 验证被取消的选库轮释放工具范围

- 离线原生会话在两阶段模式下进入模型流后被取消，随后排队的普通消息恢复了会话本地工具与工作区工具。DSH 的结束原因字段为 `aborted`。定向边界测试 2 项通过，完整相关 DSH 回归 86 项通过。

## 19 验证详情被替换也会丢弃证据

- 暂存第二次检索已返回的旧详情响应，在交给工具之前把详情从 64 条替换为 72 条。最终出处复核发现旧版本失效，返回 `reference_source_changed`。生产入口定向测试通过。没有将监听器实验接入正式工具权限。

## 20 修复英文目录词的前缀误匹配

- 旧规则把输入 `Elm deck` 当作 `Elm deckyard` 的目录证据，错误续查 `SQ-70P`。现在核对拉丁字母和数字的词边界。该规则允许中文直接邻接英文名称，`项目Oak relay使用配置 OC-67D` 仍能回查详情。
- 默认查询下生产与原型定向回归 2 项通过，合并关键词模式下生产定向测试通过。

## 21 量出工具定义的可核对大小

- 同一批合成运行的首个 DSH 请求头，普通搜索工具定义 JSON 为 32,603 字节，两阶段回查为 31,692 字节。Knowledge 工具收起后，两者剩余的 32 个工具是 31,144 字节。仅 Knowledge 诊断轮的两个头为 1,687 字节和空数组的 2 字节。
- 数据由请求头中的工具数组序列化得到。这里只记录 UTF-8 字节，无法由此直接得出供应商输入 Token 或费用。 归档清单（本地 `evals/results/asterism-knowledge-tool-inventory-2026-11-16.json`）

## 22 把当前正式工具范围写进离线回归

- 用正式 MemoryHub 插件、真实 DSH 循环、真实临时选库收据和本地模型替身，注册一个代表工作区能力的探针。普通搜索、两阶段、缺少授权和后续普通消息均保留该工具的独立可见性。生产入口集成测试通过。
- 原生范围实验另确认，隐藏当前工具定义后，之前对话里已经存在的工具结果仍随会话历史进入请求。若需要仅以当前文档证据作答，历史内容将是单独的产品范围。

## 23 演练在审批链之前拒绝未选工具

- 原生工具管线公开了 `ToolExecutionSource.get` 和 `reject`。用会话级实验执行器结合两者，拒绝三个由模型替身伪造的调用，分别对应会话本地工具、被隐藏的继承工具和未知工具名。
- 三个拒绝保留原生 `tool/result` 和审计结果。`tools/pre-execute` 的已有监听器和后来前置的监听器都没有收到这些调用。下一条普通消息恢复原有模型工具定义。当前实验只覆盖固定版本的原生执行器，程序化工具调用执行器需独立验证。 [离线实验](../experiments/dsh-local/plugins/memory-tools/test/prompt-routing-boundary.test.mjs)
- 正式开关方案仍待用户选择。实验型执行器与会话内已注册的另一执行器不能叠加，实施前需要定义已有执行器的处理方式，也需要核验真实选库收据、预算耗尽、混合和取消后的行为。

## 24 核对程序化工具模式的兼容范围

- 固定版本 DSH 的程序化工具执行器把 `run_code` 作为唯一直接调用的工具。继承工具的允许或拒绝名单不能直接命名该保留入口。原生边界实验核对了这一拒绝及会话重复注册执行器的拒绝。已有浏览器 Knowledge 合成运行使用原生工具调用路径。
- 若采用「仅查文档」，先定义支持的原生会话范围，以及程序化工具或自定义执行器会话上的可用性反馈。验收需要保证真实选择收据绑定本轮、耗尽后无可调用工具、其他会话和下一轮普通消息恢复，以及拒绝继续保留审计结果。会话历史可见性单独说明。

## 25 重放普通词检索的基线

- 在临时 SQLite 重新运行关键词覆盖和 WAL 两次检索规划。扩展集两种关键词策略都完整覆盖 9 / 20 道可答题。10 道无答案题中，两种都给 4 道返回候选。三条冲突改写样例中，多词覆盖取齐 3 / 3，单词退化路径取齐 0 / 3。
- 固定的两次检索规划重放了两道 WAL 样例。英文并发与检查点问题的最佳规划覆盖 3 项。另一题的 S3 保留天数不在合成资料中，重放未命中该事实。两种脚本均未发外部模型请求。

## 26 确认程序化执行器的空能力行为

- 直接用已安装执行器和本地运行时替身组装空工具列表。仍返回 `run_code` 作为直接工具。测试没有运行任何程序。原生范围和程序化描述定向测试共 3 项通过。

## 27 补上回查失败后的恢复提示

- 无目录正文命中时，工具提示填写文档原文的条目名。版本变更和出处复核失败时，提示重新发起查询。恢复提示随工具结果保留，供搜索额度耗尽后的回答使用。
- 生产和原型定向回归 2 项通过。整批 DSH 相关回归 87 项通过，完整后端回归 243 项通过、31 项跳过。后端保留已有 Starlette TestClient 弃用提醒。

## 28 用真实选库收据复验单轮实验

- 临时 Knowledge 后端开出真实的会话与请求收据。离线实验只对该精确 ID 应用一个继承工具限制。两阶段工具在首次请求可见，额度耗尽后的回答请求无工具，下一条普通消息恢复工作区探针。生产程序集成测试通过。
- 原生管线演练把一个授权 Knowledge 调用与三个伪造调用放在同一批。合法工具仍通过标准原生执行与审批前置逻辑，三个拒绝保留审计结果且没有进入审批前置监听器。3 项边界测试通过。这一步没有接入正式行为。

## 29 运行完整 DSH 离线回归

- 运行 `evals`、`plugins` 与 `spikes` 下的 38 个测试文件，439 项通过，无跳过和失败。范围包含历史替换及审批原语、会话绑定、管理面板、检索、版本复核和审计。需要变更原生文件的测试使用自己的临时副本。
- 两次真实诊断合计发起 4 次模型请求。其余验证使用代码阅读、已归档结果、临时 SQLite 或本地模型替身。

## 30 验证用户重新发送后的恢复

- 在同一会话中用新请求重复提交 `Saffron ledger`，查到新编号 `NM-42K` 并引用 84 条的当前详情。`Juniper depot` 在出处服务恢复后能重新取证。将 `Elm deck` 改成原文 `Elm deckyard` 后能查到对应的 19 条。
- 三个恢复场景与原有负例通过同一项真实 DSH 加临时 Knowledge 后端的集成回归。每个新请求各用自己的检索额度，模型是本机替身。
- 默认和合并关键词查询两种配置均通过。

## 31 用公开提示组装接口区分两种执行呈现

- 空能力下直接调用公开的 `SystemPrompt.assemble()`。程序化执行器仍呈现 `run_code`，换回原生执行器后才呈现空工具列表。两项都没有准备或发送模型请求，也没有运行程序。该观察可用于后续验证支持范围，但还需检查正式宿主中的现有自定义执行器。
- 原生边界定向测试 3 项通过。

## 32 核对本轮可交接证据

- 复核日志编号、相对链接和三个 JSON 归档。用当前验收规则重新判定本轮两份真实模型报告，普通搜索诊断执行成功但证据不完整，两阶段诊断执行成功且证据完整。
- 已交付的改动在 Knowledge 查询结果校验、回答提示和评测工具中。原生工具范围只做了离线实验。正式工具行为待用户选择，当前没有触发阶段切换。

## 33 核对正式选库的接入顺序

- 浏览器先申请收据，核对会话、请求与所选库，再用同一请求 ID 排队发送。DSH 认领消息后才组装模型请求。正式工具范围应在宿主认领时绑定已经确认的选择；浏览器侧核对本身不能证明工具范围已生效。
- 首个正式集成验收应故意交换两个已选请求的收据，确认两轮都不会继承对方的工具范围，并在正常重试时恢复原请求的行为。此项记录测试要求，正式模式仍待用户选择。

## 34 确认本轮只查文档

用户确认「显式选中 Knowledge 就只查文档」。旧方案仅约束 Asterism 的记忆检索。真实请求和原生演练发现 DSH 仍开放工作区工具，会话本地注册绕过原生名单，程序化执行器也会发布 `run_code`。因此在固定版 DSH 增加按步骤绑定的工具选择、执行和适配器投影。普通发送仍采用会话既有的执行器和工具配置。行为范围如下。

| 场景 | 预期 |
| --- | --- |
| 明确选库并通过会话与请求的收据核对 | 当前轮只发布所选 Knowledge 查询模式所需的工具。工作区、网页和子 Agent 调用在进入审批链前被拒绝，并留下结果记录。 |
| 额度耗尽，或选库输入混合、收据失效 | 当前轮的工具范围不扩大。可用工具为零时，依据现有来源回答，或说明缺少证据。 |
| 用户取消、下一轮普通发送、并发其他会话 | 每个会话和轮次使用自己的范围，按原生顺序处理。 |
| 程序化工具或已有自定义执行器 | Knowledge 步骤临时使用原生的直接工具管线。普通步骤沿用会话配置。 |
| 会话中已有的工具结果和对话 | 选项文案说明约束的是当前轮执行工具。若要同时隔离旧上下文，需要用户另选会话或设计独立模式。 |

## 35 接通 DSH 的单轮工具范围

- Asterism 在 DSH 解析工具前检查已认领的 Knowledge 请求。普通搜索和两阶段回查各走现有条件与收据核验。混合本轮消息或授权失效时，能力列表为空。选库标记只决定范围，后端的会话和请求收据决定文档访问。
- 范围随原生步骤绑定，禁止的工具无法进入审批或执行。在程序化会话中，当轮使用直接调用管线，退出 Knowledge 后恢复原执行器。固定运行时通过指纹校验安装补丁，回滚恢复原始文件。

## 36 核对模型适配层与浏览器回执

- DSH 的 `in-history` 适配模式能从历史请求恢复已移除的工具定义。Knowledge 步骤向适配器交付当前已许可工具，也移除该调用的历史工具注册数据。旧对话和工具结果仍随会话进入请求。
- 浏览器提示说明本轮只查文档且仍可见旧消息。验收模拟两个请求互换选库回执，两次均在进队列前拦截。返回各自正确的回执后，可用原 ID 重试。

## 37 完成离线回归与交接

- 完整 DSH 离线回归 440 项通过，0 失败、0 跳过。真实 DSH 对话循环、模型适配层替身和临时 SQLite 覆盖了搜索和两阶段回查、跨会话回执、混合输入、额度耗尽、取消后恢复、历史工具声明以及程序化会话。越界调用保留原生错误结果，未进入审批前置回调。
- 对隔离副本验证补丁重复安装、字节级回滚和拒绝未知文件。启动器的 PowerShell 语法和本地固定运行时的两处补丁指纹均已核对。没有发起外部模型请求或写入正式数据库。
- 实施适用于通过 Asterism 启动器加载的固定版 DSH。运行中的旧宿主需重启加载补丁。宿主热卸载期间的已排队 Knowledge 请求未纳入验证，使用停止后重启的加载方式。

| 改动处 | 原行为与本次修改 |
| --- | --- |
| [轮次识别](../experiments/dsh-local/plugins/memory-tools/src/prompt-scope.ts)、[文档范围策略](../experiments/dsh-local/plugins/memory-tools/src/knowledge-tool-scope.ts)、[工具入口](../experiments/dsh-local/plugins/memory-tools/src/index.ts) | 以前在工具层校验检索授权。现在按已认领轮次为原生步骤选择工具，仍以原收据允许文档访问。 |
| [固定版本补丁](../experiments/dsh-local/native-patches/knowledge-tool-scope-v1.json)、[安装器](../experiments/dsh-local/native-patches/request-pause.mjs)、[命令](../experiments/dsh-local/scripts/patch-knowledge-tool-scope.mjs)、[启动器](../experiments/dsh-local/start-dsh.ps1) | 以前工具注册、程序化传输和历史声明相互独立。现在统一约束模型实际看到和能够调用的工具。 |
| [浏览器入口](../experiments/dsh-local/plugins/service-bridge/src/session-library-client.ts)、[Host 验收](../experiments/dsh-local/plugins/service-bridge/test/host-bridge.test.mjs) | 选择和重试沿用原收据，界面新增当前轮范围提示，测试加入回执交叉。 |
| [原生工具集成](../experiments/dsh-local/plugins/memory-tools/test/tools.test.mjs)、[补丁回归](../experiments/dsh-local/spikes/request-pause-patch.test.mjs)、[真实模型验收脚本](../experiments/dsh-local/evals/knowledge-reference-product.mjs) | 集成验收直接检查生产策略和审批边界。真实模型验收脚本移除实验性的工具屏蔽，后续直接观察生产范围。 |
| [启动说明](../experiments/dsh-local/README.md)、[Knowledge 使用说明](Asterism_Knowledge文档库.md) | 补齐安装、回滚和当前轮范围说明。 |

## 38 通过正式 Host 路由做真实模型验收

- 使用临时 SQLite、两份合成 TXT 和 DeepSeek Flash。测试从与浏览器共用的认证 Host 路由上传资料、创建会话、绑定库、申请选库收据并发送。两次选库请求的工具分别是 `knowledge_follow_reference` 和空列表，后端实际查询为 `Beacon bay` → `BX-71R2`。
- 首轮答对 240 条并引用两个文件与行号，缺少用于界面直达的 `citation_id`。下一条普通消息恢复了 34 项会话工具，DeepSeek 返回 400，原因是整批工具声明都被标记为延迟加载。两次 Knowledge 请求记有 5,319 Token，报错请求未返回用量。

## 39 修复普通发送并复验

- 固定版 DSH 的适配器在 `addition-only` 模式可能从首轮有限的工具基线推导出整批延迟声明。补丁新增兼容分支，当投影结果全为延迟声明时，按当前工具列表直接声明。使用离线 LLM 适配器复现该规则，并验证普通工具实际可执行。
- 复验沿用相同文档与问题，附加明确保留 `citation_id` 的要求。两次 Knowledge 请求仍只呈现 `knowledge_follow_reference` 和空列表。答案答对 240 条，没有补充文档未给出的统计周期。两个编号均由 Host 的出处路由回读到 v1 第 1 行。普通消息恢复 34 项工具，模型回复「验收完成」。复验三次模型请求，共 18,127 Token，其中普通发送 12,965 Token。
- 两次运行都使用隔离工作区和临时 SQLite。验收通过浏览器所用的正式 Host 路由驱动，本轮未另做浏览器界面操作。此前离线浏览器回执验收结果保留。 两次真实验收记录（本地 `evals/results/asterism-knowledge-scoped-host-smoke-2026-11-16.json`）
- 上下文可视化管理器已由用户移出路线。正式验收结束后先共同确定 RAG 评测和优化方案，最后处理展示。 [剩余实施顺序](MemoryHub_DSH个人记忆库开发路线_v0.1.md#6-剩余实施顺序)

## 40 复跑完整离线回归

- 固定运行时兼容修复后，440 项 DSH 测试全部通过。新增场景覆盖先选 Knowledge 再普通发送，以及 `addition-only` 模型收到的真实声明字段。补丁仍通过重复安装、精确回滚和未知指纹拒绝测试。 [原生适配器回归](../experiments/dsh-local/plugins/memory-tools/test/tools.test.mjs) · [验收脚本](../experiments/dsh-local/evals/knowledge-reference-product.mjs)

## 41 冻结 PostgreSQL、Go 和 Gin 的校准语料

- 下载 8 份官方文档，核对每条标准证据所在的原文行。固化相同字节供两组使用，归档文档来源与指纹。题目覆盖中文场景、API、版本对照、跨文档与无答案。

## 42 运行 8 道配对题

- 初次脚本记录可选字段失败，保留错误与已报告用量。修复快照写入，使用同一语料完成 16 个真实对话。原生 DSH 与 Knowledge 各有 3 / 8 道有据通过，但通过题目不同。 [校准报告](Asterism_RAG配对校准_2026-11-16.md)

## 43 将漏召回、超预算与答错分开计分

- 固定查询取回 9 / 9 项标准证据。Knowledge 自主查询送入 6 / 9 项。事务隔离与 `MERGE` 两题能查到足够证据却未及时回答，部分索引题实际只收到同一长行后半段。原生 Go 题引用正确但正文自相矛盾。计分按返回正文和人工答复核对完成。 逐题记录（本地 `evals/results/asterism-rag-calibration-ab-2026-11-16.json`）

## 44 修正校准路径保护并交接

- 原生跨文档题因路径保护中止。脚本现允许工作区内相对路径，并按普通工具拒绝越界请求，原运行继续保留。计分与路径定向测试各一项通过。正式 48 题尚待冻结，当前生产检索配置沿用原值。

## 45 冻结 48 道正式评测题

- 11 份 PostgreSQL、Go、Gin 官方资料，535 个入库片段。核对 48 题证据位置与字节指纹，分 36 道开发题和 12 道留出题。留出题只做证据入库检查。 [正式题集](../evals/cases/asterism-rag-formal-v1.json)

## 46 实测两次检索额度

- 四题、八个真实 DSH 会话。两次额度使正常作答从 1 / 4 提升到 4 / 4，有据通过从 1 / 4 到 2 / 4，标准或等价证据从 5 / 5 降到 3 / 5。默认模式已拿到全部证据的两道多证据题未作答，限额模式各缺一项证据。 逐题结果（本地 `evals/results/asterism-rag-budget-pilot-2026-11-16.json`）

## 47 运行 36 道开发题的固定词检索基线

- 默认关键词覆盖 40 / 43 项，29 / 32 道可答题找齐。已有合并关键词开关覆盖 42 / 43 项，31 / 32 道找齐，同时让返回候选的无答案题从 2 / 4 增至 4 / 4。两组均使用相同 42 条固定查询，未调用模型。 [固定词基线与预算复现](Asterism_RAG正式题集与预算对照_2026-11-16.md)

## 48 回放第三次定向查词

- 按原排名和内容指纹恢复四题的两次检索结果。允许模型声明缺口后补查一次，正常结束从 3 / 4 到 4 / 4，有据通过从 2 / 4 到 3 / 4。三次补查中一次补齐缺口、一次重复已有证据、一次查空。11 次真实模型请求，总计 19,528 个已报告 Token。 [准备、回放与评分](Asterism_RAG正式题集与预算对照_2026-11-16.md#四题的第三次定向检索回放)

## 49 接通 Knowledge 向量查询

- 复用已有 FastEmbed 和本地 BGE 权重，在 SQLite 维护当前片段向量。面板提供模式切换，`knowledge_search` 增加可选向量模式，仍受单次选库与已启用额度约束。 [启动与查询方式](Asterism_Knowledge文档库.md#使用向量搜索)

## 50 用正式开发题对照生产向量接口

- 固定词中，默认关键词和向量分别恢复 40 / 43 与 15 / 43 项。中文原问句中，两路分别恢复 2 / 43 项、命中集合不重叠。向量对 4 / 4 道无答案题产生候选。12 道留出题只验证证据入库。 [开发集逐题记录](Asterism_RAG正式题集与预算对照_2026-11-16.md#正式-knowledge-向量接口对照)

## 51 修正 Windows 本地模型冷启动并复验

- 托管联测最初收到 503。定向诊断显示，在进程监听 Host 管道时，FastEmbed 的 NumPy 原生模块加载仍卡住。将模型依赖加载移到管道监听和 HTTP 请求之前。文档向量在后台建立，Knowledge 推理使用一个 CPU 线程。真实缓存回归约 5 秒完成，最终线程配置复测两组向量证据统计一致。 [托管冷启动回归](../experiments/dsh-local/plugins/service-bridge/test/managed-backend.test.mjs)

### 本轮文件记录

- 后端新增 `backend/app/services/knowledge_vector_search.py`、`backend/tests/test_knowledge_vector_search.py`。修改 `backend/app/api/knowledge.py`、`backend/app/config.py`、`backend/app/main.py`、`backend/app/managed_server.py`、`backend/app/models/__init__.py`、`backend/app/models/knowledge.py`、`backend/app/services/vector_embedding.py`。
- DSH 修改 `experiments/dsh-local/start-dsh.ps1`、`plugins/memory-tools/src/client.ts`、`plugins/memory-tools/src/index.ts`、`plugins/memory-tools/test/tools.test.mjs`、`plugins/service-bridge/src/knowledge.ts`、`plugins/service-bridge/src/knowledge-client.ts`、`plugins/service-bridge/test/managed-backend.test.mjs`。插件路径均相对于 `experiments/dsh-local`。
- 评测修改 `evals/compare_knowledge_retrieval.py`、`evals/eval_asterism_rag_fixed.py`。新增 `experiments/dsh-local/evals/knowledge-gap-replay.mjs`、`experiments/dsh-local/evals/knowledge-gap-replay.test.mjs`。`evals/results` 新增三份 `asterism-rag-gap-replay*` 报告、`asterism-rag-formal-fixed-vector-2026-11-16.json`、`asterism-rag-formal-natural-keyword-2026-11-16.json`、`asterism-rag-formal-natural-vector-2026-11-16.json`。
- 文档修改 `docs/Asterism_Knowledge文档库.md`、`docs/Asterism_RAG正式题集与预算对照_2026-11-16.md` 及本日志。

## 52 将 Knowledge 片段向量迁到本地 Chroma

- 按库和模型隔离集合，复用 SQLite 与 Chroma 配对。SQLite 保存原文与引用，在 Chroma 排名之前提供当前版本片段 ID，返回正文前再次核验版本。旧 SQLite 派生向量在启动迁移时清除，后台从片段重建。 [架构决定](decisions/0018-knowledge-chroma-index.md)

## 53 接入精确清理和每日对账

- 替换和删除与清理任务同事务提交，旧片段立即退出查询。后台按版本精确删除、核对结果并重试失败。每日扫描仅归集本库的确认孤儿到同一队列。故障注入、两个存储重开与跨库隔离回归通过。效果符合预期，延后删除期间也维持当前版本隔离。 [清理回归](../backend/tests/test_knowledge_vector_search.py)

## 54 复验托管后端和正式开发题

- Windows 托管后端能连接真实 Chroma、查询并回开引用，使用缓存模型约 10 秒完成联测。功能回归覆盖查询模式、单次授权和预算共享。 [托管回归](../experiments/dsh-local/plugins/service-bridge/test/managed-backend.test.mjs)
- 固定词在两次 Chroma 重建中命中 14 / 43 和 15 / 43，原问句命中 2 / 43，四道无答案题都返回候选。Gin 单题提高搜索深度后结果一致，保留现有参数。整体召回接近 SQLite 向量基线，直接按中文原问句仍较弱。 [对照和评价](Asterism_RAG正式题集与预算对照_2026-11-16.md#chroma-迁移复测)

### Chroma 迁移文件记录

- 新增 `backend/app/repositories/knowledge_vector_index.py`、`backend/app/services/knowledge_vector_cleanup.py` 和 `docs/decisions/0018-knowledge-chroma-index.md`。
- 修改 `backend/.gitignore`、`backend/README.md`、`backend/app/api/knowledge.py`、`backend/app/database.py`、`backend/app/main.py`、`backend/app/models/__init__.py`、`backend/app/models/knowledge.py`、`backend/app/repositories/vector_index.py`、`backend/app/services/knowledge_vector_search.py` 和 `backend/tests/test_knowledge_vector_search.py`。
- 修改 `experiments/dsh-local/start-dsh.ps1`、`experiments/dsh-local/plugins/service-bridge/src/managed-backend.ts`、`evals/compare_knowledge_retrieval.py`、`evals/eval_asterism_rag_fixed.py` 和 Knowledge 文档与评测说明。新增 固定词结果（本地 `evals/results/asterism-rag-formal-fixed-chroma-2026-11-16.json`）、原问句结果（本地 `evals/results/asterism-rag-formal-natural-chroma-2026-11-16.json`）、固定词复测（本地 `evals/results/asterism-rag-formal-fixed-chroma-recheck-2026-11-16.json`） 和 专项搜索深度对照（本地 `evals/results/asterism-knowledge-chroma-asciijson-2026-11-16.json`）。

## 55 验证英文资料选词提示

- 提前选定八道开发题，用正式 DSH 循环和 DeepSeek Flash 做 16 条配对会话。两组每题都实际查询两次，每次最多三个片段。实验组只替换工具选词提示。DSH 评测检查 18 项通过，评分检查 2 项通过。
- 有据通过由 5 / 8 降至 4 / 8，证据覆盖由 8 / 9 降至 5 / 9。英文首查两组均为 4 / 8，多证据题找齐均为 2 / 3。两组各有两道最终仅输出工具标记。实验组的报告 Token 总量下降约 7%，每道有据通过题上升约 16%。本轮效果偏负，实验规则只在评测环境启用。 [完整评测](Asterism_RAG正式题集与预算对照_2026-11-16.md#资料语言与准确术语-ab)
- 本步修改评测脚本 `experiments/dsh-local/evals/knowledge-plugin-ab.mjs`、对应测试、正式题集说明和本日志。新增配对评分与人工判读 JSON 文件。产品架构无变更。

## 56 回放查空后的短查询

- 用真实 A/B 的 32 条查询离线回放，在三个独立导入的库中复核 13 条查空。去除混入的汉字把标准证据从 13 / 18 提升至 15–16 / 18，找齐证据的可答轮次从 8 / 12 到 9–10 / 12。四词方案多命中一次重复证据，整轮覆盖持平。`MERGE WHEN` 在重导入时交替返回 16 或 17 版，暴露了显式版本过滤的缺口。本轮零外部模型调用，四项评测回归通过。评测规则保持在离线脚本。 [报告](Asterism_RAG正式题集与预算对照_2026-11-16.md#查空后的短查询离线回放)
- 新增 `evals/replay_knowledge_short_queries.py`、`evals/test_replay_knowledge_short_queries.py` 和两份短查询结果 JSON。修改正式评测说明和本日志。

## 57 验证显式资料版本过滤

- 两种受控的同分顺序、七条查询对照均完成。先过滤再检索找回 6 / 6 项标准证据，完整库前三条及事后过滤均为 5 / 6。两个缺失版本的探针都返回空候选，错版候选为零。该机制在已知版本范围的测试中有效。外部模型请求为零，六项评测回归通过。 [评测与复现](Asterism_RAG正式题集与预算对照_2026-11-16.md#显式资料版本过滤离线对照)
- 新增 `evals/replay_knowledge_version_scope.py`、`evals/test_replay_knowledge_version_scope.py` 和逐条评测 JSON。修改正式评测说明和本日志。预过滤仅由评测临时语料模拟。

## 58 接通 Knowledge 资料版本过滤

- 文档修订增加可选的产品和资料版本标签。SQLite 原位从版本 1 升级到 2。旧文档及原有引用保留。新标签可通过文档导入或替换填写。DSH 根据本轮问题的明确版本限定关键词候选，在排名、单词补查和语言提示之前应用范围。对比版本时每次工具查询选择其中一个版本。缺版、范围内无候选和不兼容的向量调用有明确状态。
- 正式查询接口用冻结语料在两种同分顺序下都找齐 6 / 6 项证据，错版候选为零，两个缺版探针都正确退出。原生 DSH 模型替身联测覆盖同一版本换语言、指定范围内查两版、尝试跳出范围和缺版。评估为正向。 [使用方式](Asterism_Knowledge文档库.md#按资料版本检索) · [正式接口复测](Asterism_RAG正式题集与预算对照_2026-11-16.md#正式版本范围接口复测)
- 后端回归 286 项通过、3 项跳过。DSH 记忆工具与桥接回归 59 项通过、1 项跳过。评测工具回归 6 项通过，浏览器端代码构建成功。全程使用隔离库和离线模型替身。
- 新增 `backend/app/services/knowledge_source_scope.py`、`experiments/dsh-local/plugins/memory-tools/src/knowledge-source-scope.ts` 和正式接口评测 JSON。修改后端 Knowledge 模型、迁移、接口、关键词查询及相关测试，DSH 记忆工具、版本标签上传桥接、出处展示及原生工具测试，以及既有评测脚本与说明。SQLite 增加两个可空字段，服务拓扑和 Chroma 向量接口沿用现有设计。
