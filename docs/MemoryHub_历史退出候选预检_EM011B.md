# EM-011-B：历史退出候选预检

日期：2026-11-08。Phase 1 保持不变。

## What Changed

按用户已确认的[决定 0008](decisions/0008-automatic-history-exit-and-recent-event.md)，实现退出规则的**只读快照预检函数、实验 CLI 和检查报告**。不注册自动监听器，不执行原生 replace，不接管真实会话。

输入由当前会话原始日志、有效消息列表的观察水位、项目/事件/收据/独立原文快照、封存触发信息、显式必要项和估算预算组成。没有新增后端 API 或正式模型。

预检流程：

1. 用 DSH 原生 foldSurface / Session.create 重建并核对消息顺序、内容 generation 和观察水位；忙、开放轮次、继承来源、既有替换/压缩均不能放行。
2. 核对项目/会话/目录、收据身份及完整轮次、事件有效性和独立记录。逐条比较 source_header 与 raw_event；缺页、同数量但内容不同、删除收据均阻止。
3. 核对助手消息里的工具调用和原始 call/result：身份、名称/参数、轮次、step 和先后关系必须对应。不能只比较 ID 集合。
4. 按接受来源顺序保留本会话当前进行中事件、最近一个封存事件和显式必要节点。普通 archived 通知、过期封存通知不能充当本次触发。
5. 只考虑最早一个更旧封存事件的连续原文区间。区间包含必要信息、后续指令、原生/未知注入或不属于本事件的来源时阻止，不偷偷改选其他事件。
6. 生成历史回查路标和估算，超限或不能减小输入则不产生候选。成功仍固定 preview_only=true、executable=false、live_state_checked=false。

这一步没有自动选择事件摘要。原有必要信息继续原样保留；旧原文将来退出时可凭 event_id 用现有 memory_read 查询摘要/细节，不把全部历史摘要永久累加。

### 可审查的产出

- 干净区间预览（本地 `evals/results/history-exit-preflight-2026-11-08/clean.md`）：candidate_preview，E1 的四个可见会话节点成为候选，E2 / E3 和必要信息保留。
- 原生注入交错预览（本地 `evals/results/history-exit-preflight-2026-11-08/native-context.md`）：blocked，seq=4 的 runtime-context 位于候选中；完整有效历史保留，报告不复制注入正文。
- 完整证据（本地 `evals/results/history-exit-preflight-2026-11-08/evidence.json`）：两份纯合成输入、报告和实现指纹，零模型调用。字段保留真实 DSH 事件格式；归档快照为合成 API 形状，不冒充来自真实用户项目。

第二项是**预期阻止行为**，同时是后续真实集成的限制证据，不能把测试通过解释为所有普通 DSH 对话都可自动退出。

干净样例的必要项估算 54、必要项加路标估算 160，上限 1,800。模型可见消息的固定密度估算由 1,315 到 171；后者假设候选被替换，只是预览计算，实际没有发生替换。工具定义、提供方计价和缓存成本不在这组数内，不据此宣称 Token 节省。

### 常见阻止原因

| 原因码 | 用户应理解的含义 |
| --- | --- |
| unknown_injection_inside_candidate | 旧对话中夹着尚未核清含义的上下文注入，不能一起移出 |
| required_inside_candidate / instruction_inside_candidate | 会影响明确需要保留的信息或指令 |
| source_record_missing / source_content_mismatch | 独立副本不完整，或与 DSH 来源内容不一致 |
| record_scope_header_or_receipt | 来源的项目、会话、记录位置、header 或收据归属不符 |
| tool_relationship_invalid | 工具调用和结果的身份、顺序或 step 不完整 |
| stale_surface_observation | 输入观察与重新派生的有效历史不一致 |
| existing_surface_replacement_unsupported | 已发生替换/压缩，当前版本不反推来源或合并检查点 |
| trigger_not_latest_sealing | 不是本会话最新封存事件的触发，可能只是普通轮次归档或旧通知 |
| required_over_budget / proposed_over_budget / no_estimated_reduction | 必要项/提案估算超限，或路标不能减小消息占用 |

## Files Changed

Created：

| File Path | Original Code | New Code / 内容 | Reason |
| --- | --- | --- | --- |
| `experiments/dsh-local/evals/history-exit.mjs` | 无 | 稳定 JSON 比对、源记录/工具/范围/必要项核对、单区间预检、估算、报告渲染 | 将退出规则变成可重复的只读判断，不混入执行器 |
| `experiments/dsh-local/evals/history-exit-fixture.mjs` | 无 | 用真实 DSH SessionStore / 查询服务生成纯合成消息，再组装 API 形状的档案 | 避免只用理想化的聊天字符串验证 |
| `experiments/dsh-local/evals/history-exit.test.mjs` | 无 | 34 项检查，包括临时 FastAPI + SQLite 的分页来源核对 | 验证关键拒绝条件、真实接口兼容及无变更 |
| `experiments/dsh-local/scripts/preview-history-exit.mjs` | 无 | 一次生成干净/原生注入两个只读预览及合成输入，拒绝覆盖旧目录 | 用户能直接审查差异，不靠测试绿灯推断产品行为 |
| `evals/cases/history-exit-preflight.md` | 无 | 实现/首次运行前固定 Expected | 不根据观察结果反改预期 |
| `evals/results/history-exit-preflight-2026-11-08/evidence.json` | 无 | 输入、报告、实现指纹及计量边界 | 可检查当时版本，不需真实模型复测 |
| `evals/results/history-exit-preflight-2026-11-08/clean.md` | 无 | 干净区间预览 | 展示保留/候选/预算 |
| `evals/results/history-exit-preflight-2026-11-08/native-context.md` | 无 | 原生注入交错的阻止预览 | 保留负面集成证据 |
| `docs/MemoryHub_历史退出候选预检_EM011B.md` | 无 | 本记录 | 说明取舍、测试和边界 |

Modified：

| File Path | Original Code / 内容 | New Code / 内容 | Reason |
| --- | --- | --- | --- |
| `README.md` | 最新为 EM-011-A 契约 | 增加 B 的只读预检与负面证据 | 区分预检和生产执行 |
| `AGENTS.md` | 无 B 事实记录 | 仅追加当前能力、测试和限制 | 后续按实际范围继续 |
| `docs/MemoryHub_工程记忆分阶段实施方案_v0.1.md` | 建议实现候选预检 | B 已实现快照预检，原生注入分类待解决 | 同步进度，不改阶段 |
| `experiments/dsh-local/README.md` | 只有 A 的入口 | 添加预览/检查命令和当前状态 | 可本地复查 |
| `experiments/dsh-local/evals/README.md` | 无退出预检入口 | 说明输入来源、预览与判断范围 | 不把实验 CLI 当成真实工作集治理 |
| `docs/MemoryHub_历史退出安全契约_EM011A.md` | 下一步为 B | 仅追加带日期的 B 后续结果 | 保留 A 原始结论及其范围 |

Deleted：无。生产插件、后端、Schema、依赖、默认启动配置、决定 0008、旧真实验收结果和 DOCX 基线均未改。

## Why

只有归档收据，并不能证明副本完整、范围正确或候选中不含关键指令。把预检做成独立纯函数，可以用相同输入重复检查，且不会因为判断错误先损坏真实会话。

当前只处理一个连续原始区间，不对原生压缩摘要做语义拆解，不按“相关性”猜哪些注入可删。DSH 原生投影负责判断消息结构和有效顺序；本函数负责 MemoryHub 的显式来源与保留规则，二者各自检查实际能证明的部分。

## How to Test

在 `D:\computer\MemoryHub\experiments\dsh-local`：

```powershell
node --test evals/history-exit.test.mjs
```

结果：**34 passed**。临时后端用独立 SQLite 和随机端口，按真实接口提交三个会话轮次，每页 2 条回读原文，并比较预检前后的完整档案；DSH 日志序号不变，预检本身不产生任何 HTTP 请求。

生成可阅读的合成预览：

```powershell
node scripts/preview-history-exit.mjs
```

输出 `.state/history-exit-随机标识/`，包含 clean / native-context 的 input.json、报告 JSON 和 Markdown。CLI 自带的两份合成资料是唯一输入，不读取用户 DSH profile 或正式数据库。两个固定场景符合 Expected 时返回 0，其中 native-context 的 blocked 是正确结果。指定过的 run-id 不能覆盖旧目录。

完整相关离线回归（这次包括 spikes）：

```powershell
node --experimental-strip-types --test plugins/memory-tools/test/*.test.mjs plugins/turn-analysis/test/*.test.mjs plugins/turn-capture/test/*.test.mjs plugins/turn-probe/test/*.test.mjs plugins/service-bridge/test/*.test.mjs evals/*.test.mjs spikes/*.test.mjs
```

结果：**171 passed**，构成为此前相关 127 项 + EM-003 / EM-011-A 原语 10 项 + 本任务新增 34 项。生产后端源码未变，不重复此前 80 项后端测试。

正式 SQLite 的 projects / engineering_events / event_records / event_streams / turn_receipts / turn_search 仍为 0；临时子进程已退出，未启用正式项目或产生真实模型费用。

## Known Limitations

- 当前是快照预检，不是已接入自动封存监听器、原生维护窗口或真实执行器。activity=idle 只是输入观察，不是持有维护锁的证明；所有结果均不可直接执行。
- 目录判断基于所提供的绝对路径；没有实时 realpath/symlink 解析或身份认证。来源与状态只能证明这份快照内部一致，不能证明服务当前仍然有效。
- 必要信息依赖显式文本/节点标注，不能自动识别遗漏的长期原则。只处理有完整接受收据的本会话事件，输入最多 1 MiB；不支持跨会话混合、继承或已有替换/检查点的自动合并。
- 存在交错原生注入时保守阻止。还未确定哪些 runtime-context 内容可移出、哪些需继续保留；不能宣称普通真实项目已可用。
- 没有执行、持久化故障后的请求门控、恢复对账或 Release / Delete 后的当前工作集刷新。原始数据保留与已发送上下文清理是不同问题。
- 两份提交预览的 archive 部分为合成 API 形状；真实临时 API 兼容性由单独集成测试验证。没有真实模型语义复验，EM-010-B 仍为 PARTIAL。
- 固定密度估算不是精确分词、提供方计费或整个请求预算；不代表节省、完整 Drift 改善或召回率。

## Architecture Impact

None。实现决定 0008 下的实验级只读规则，不改变长期 Memory 生命周期或 Mandatory / Scope Invariant。没有新依赖、新服务、自动 Resolver 或 Phase 变更。

## Suggested Next Smallest Step

先明确 DSH 原生 runtime-context 的保留与分段规则，并用本次阻止样例验证。解决这一已观察到的候选阻塞后，再讨论提交执行器；不在本任务中静默放宽保护或接管真实会话。

后续记录（2026-11-08）：用户选择保留全部原生注入，[决定 0009](decisions/0009-preserve-injections-and-segment-conversations.md) 与 [EM-011-C](MemoryHub_原生上下文保留分段_EM011C.md) 已新增显式分段预检。新模式保留注入节点并可选一个安全普通片段，工具跨边界时阻止；旧 whole_event 行为和本记录的原始证据不变。新旧预检共 55 项、相关离线检查 192 项通过，没有真实替换或模型调用；当前源码与 B 归档指纹不同，不能把新版本当作 B 当时已验证的实现。持续分段仍需自有检查点识别等后续工作。
