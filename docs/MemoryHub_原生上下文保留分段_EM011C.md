# EM-011-C：原生上下文保留与对话分段预检

日期：2026-11-08。Phase 1 保持不变。

## What Changed

用户选择“保留全部原生注入，分段退出普通对话”，记录为[决定 0009](decisions/0009-preserve-injections-and-segment-conversations.md)。本任务扩展实验级只读预检，仍不连接真实会话、自动监听器或生产执行器。

### 1. DSH 的原生注入是什么

核对本机固定 DSH 0.2.2-rc.1 发布包后确认：

- 系统指令由 system/message 承载；runtime-context 是另一类 user-role 动态上下文快照，不能将二者混为一类聊天。
- 原生组装器可将当前工作目录及其他插件贡献拼为快照。格式为 snapshot 时，source.sections 保存 name/text，正文由公开 joinContextSections 生成。
- 新正文声明取代较早的运行时快照，循环仍以 append 记录变化后的快照；没有变化时不重复追加，变空时可以追加清除说明。不能把“声明已取代”解释成旧日志或旧有效消息已经删除。
- 注册时的 required 标志用于原生可选运行上下文关闭后的运营资料保留，不在输出分节中持久化，也不是 MemoryHub Anchor 类型或删除授权。仅凭来源名称/快照格式，无法完整判断必要信息或时效性。

源码依据：安装包 dsh-agent-loop 的 RuntimeContextProjection、消息准入追加路径，dsh-system-prompt 的 refreshContext / renderContextSections / joinContextSections，以及 dsh-working-directory 的 required 注册。公开组装/刷新接口另有无模型测试；不是对第三方隐藏 Native Memory 的读取或控制。

### 2. 已实现的保留与分段规则

输入可显式指定 selection_mode=preserve_injections；省略时仍使用 whole_event，保持 B 的旧阻止行为。模式进入输入指纹，不能让同一输入标识悄悄换一套宽松规则。

所有 B 前置检查继续执行。只在最早一个可处理的旧封存事件内，用原生/未知 user-role 注入节点作为保留边界划分普通对话片段：

1. 全部注入原文保持不变，不能只留最新、合并、压缩或用清除说明删除旧快照。未知来源和未声明格式也原样保留。
2. 审计仅记录来源 kind、原始位置、分节名称、结构一致性和完整记录指纹，不复制注入正文。元信息与正文不一致时标记 mismatch，但不据此允许删除。
3. 显式必要信息、system / developer 指令、混合或未归档来源仍是旧事件的硬性阻止条件，不借分段绕过。
4. 对每个连续普通对话片段，核对两端在完整模型消息顺序上均无未闭合工具关系。工具调用与结果被注入隔开的两侧不能单独移出。
5. 按顺序选择同一事件内第一个符合预算且可减小估算占用的片段，每次最多一个；其他片段说明保留原因，不跳到其他旧事件。
6. 候选和回查路标明确标为 conversation_fragment，并列出本事件剩余有效节点，不表示整个事件退出或工程任务成功。

“原位保留”指不改写/搬移注入节点，保留节点的相对顺序不变；前方消息减少可能改变数组索引，不承诺固定索引值。

### 3. 实际预览

- 保留快照的候选（本地 `evals/results/history-exit-segments-2026-11-08/preserved-snapshot.md`）：seq=4 原生快照保留；前段普通问题太短，不能减少估算占用；后段 seq 5 / 7 / 10 含完整助手调用、工具结果和结论，形成一个候选。
- 跨工具关系反例（本地 `evals/results/history-exit-segments-2026-11-08/cross-tool-pair.md`）：快照隔开调用和结果，两侧片段均因工具边界不完整保留，整体 blocked。
- 完整证据（本地 `evals/results/history-exit-segments-2026-11-08/evidence.json`）：两份纯合成输入/报告、实现指纹和上游版本指纹，零真实模型调用。旧 B 的合成阻止证据及指纹未覆盖，仍对应当时版本。

正例的必要项加路标估算为 181，上限 1,800。假设执行候选，消息表层固定密度估算为 1,371 → 259；只是一份假设预览，不含工具定义/缓存和提供方计价，也没有真实用户会话发生替换。

## Files Changed

Created：

| File Path | Original Code | New Code / 内容 | Reason |
| --- | --- | --- | --- |
| `docs/decisions/0009-preserve-injections-and-segment-conversations.md` | 无 | 用户确认及最小实现边界 | 明确是保留注入，不是授权原生快照清理 |
| `evals/cases/runtime-context-segmentation.md` | 无 | 首次运行前固定 Expected | 预期不随结果反改 |
| `experiments/dsh-local/evals/history-exit-segments-fixture.mjs` | 无 | 公开原生格式化函数生成的合成快照和工具交错样例 | 覆盖真实消息格式 |
| `experiments/dsh-local/evals/history-exit-segments.test.mjs` | 无 | 20 项检查，含组装、保留指纹、工具边界和虚构脱离会话回放验证 | 验证分段不会丢失或搬移保留资料 |
| `experiments/dsh-local/scripts/preview-history-exit-segments.mjs` | 无 | 两份合成预览，输出目录拒绝覆盖 | 用户可审查候选与反例 |
| `evals/results/history-exit-segments-2026-11-08/evidence.json` | 无 | 合成输入、结果与版本指纹 | 留存可复查证据 |
| `evals/results/history-exit-segments-2026-11-08/preserved-snapshot.md` | 无 | 保留注入的片段候选预览 | 展示收益条件与剩余信息 |
| `evals/results/history-exit-segments-2026-11-08/cross-tool-pair.md` | 无 | 工具跨边界的阻止预览 | 保留失败边界 |
| `docs/MemoryHub_原生上下文保留分段_EM011C.md` | 无 | 本记录 | 实现、取舍与限制 |

Modified：

| File Path | Original Code / 内容 | New Code / 内容 | Reason |
| --- | --- | --- | --- |
| `experiments/dsh-local/evals/history-exit.mjs` | 旧事件单区间，遇注入即整段阻止 | 显式分段模式、注入审计、模型可见工具边界、单片选择与覆盖标记；默认兼容旧模式 | 在保留原生节点的情况下预检普通片段 |
| `experiments/dsh-local/evals/history-exit-fixture.mjs` | 单个无分节注入夹具 | 可提供原生格式快照及工具间插入，旧参数保持兼容 | 构造真实结构与反例 |
| `experiments/dsh-local/evals/history-exit.test.mjs` | 34 项 B 检查，临时 API 只测旧模式 | 扩展原 API 测试为新旧两种模式，共 35 项 | 新快照也要经过实际分页原文保存/回读 |
| `README.md` | B 阶段状态 | C 的规则、证据与限制入口 | 同步当前能力 |
| `AGENTS.md` | 无 C 事实记录 | 仅增加已确认规则、检查结果和未实现边界 | 不扩大治理权限 |
| `docs/MemoryHub_工程记忆分阶段实施方案_v0.1.md` | 原生注入规则待解决 | C 分段预检已实现，重复预检/执行待实现 | 区分首个片段与持续整理 |
| `experiments/dsh-local/README.md` | 仅 B 入口 | 分段模式的无模型预览/测试命令 | 可复查新行为 |
| `experiments/dsh-local/evals/README.md` | 原模式拒绝交错注入 | 新模式及旧证据版本边界 | 不误改旧实验结论 |
| `docs/MemoryHub_历史退出候选预检_EM011B.md` | 下一步确定分段规则 | 仅追加带日期的 C 后续记录 | 原记录及其范围保留 |

Deleted：无。生产插件、Python 后端、Schema、依赖清单、默认启动配置和 DOCX 基线未改；没有启用真实项目或修改长期 Memory 生命周期。

## Why

动态上下文可能含仍适用的项目信息，当前缺少可靠的按字段失效治理。保留节点并从安全边界分段，可以处理实际观察到的阻止问题，不需要猜测某份快照“已经没用”。

代价是旧快照仍可能积压，普通短片段也可能因无收益而保留。没有为提高退出数量去自动清理原生资料，也没有把一次分段扩展成多区间事务或自动相关性选择。

## How to Test

在 `D:\computer\MemoryHub\experiments\dsh-local`：

```powershell
node --test evals/history-exit-segments.test.mjs evals/history-exit.test.mjs
```

结果：**55 passed**，即原 34 项 + 本次 20 项新检查 + 1 项新模式真实临时 API 检查。覆盖：

- 快照与未知注入全部保留、正文不进审计、模式进入指纹、旧模式仍阻止。
- 旧/新/清除/未声明/元信息不一致快照的保留。
- 两端工具关系、必要项与系统指令、来源缺页、忙/过期、预算和无收益条件。
- 一次一个片段、只选本次最早旧事件。
- 原生公开组装/刷新输出的分节结构，以及注册 required 不在分节持久化的事实。
- 在脱离宿主的纯合成 Session 回放副本上应用候选，保留节点相对顺序和快照消息完全不变；原夹具会话不变。此处仅用于原语验证，不是生产执行器。
- 真实临时 FastAPI / SQLite 以新旧两种模式提交/分页回读来源，预检前后后端档案和原会话日志不变。

生成两份合成预览：

```powershell
node scripts/preview-history-exit-segments.mjs
```

只写入 `.state/history-exit-segments-随机标识/` 的新目录，不读取真实 profile、不调用模型、不写正式库。一个候选和一个工具边界反例符合固定 Expected 时返回 0；旧 run-id 拒绝覆盖。

完整相关离线回归：

```powershell
node --experimental-strip-types --test plugins/memory-tools/test/*.test.mjs plugins/turn-analysis/test/*.test.mjs plugins/turn-capture/test/*.test.mjs plugins/turn-probe/test/*.test.mjs plugins/service-bridge/test/*.test.mjs evals/*.test.mjs spikes/*.test.mjs
```

结果：**192 passed**（171 + 21）。后端生产源码未变，不重复此前 80 项后端测试；正式工程库各表仍为 0，隔离后端子进程已退出。

## Known Limitations

- 仍然只读快照；没有自动监听器、实时维护锁/状态复核、真实提交、故障门控或持久化恢复。所有预览固定不可执行。
- 当前仍拒绝任何已有 surface replacement，包括未来 MemoryHub 自有检查点。因此本次只放行首次候选，不代表已支持执行后持续分段或循环退出。
- 最早事件残余片段若过短、受保护或跨工具边界，可能保留并阻止向后推进；尚无跨事件跳过或“该事件整理完成”的状态协议。
- 全部原生注入仍在有效上下文中，不负责旧快照清理；分节名称和一致性不证明当前适用性、来源真实性或删除权限。
- 显式必要信息仍需用户正确提供，不能自动识别所有隐含约束。原文/目录核对只针对所提供快照，不是身份认证或实时竞态消除。
- 原始记录保留不等于 Release / Delete 后已经清理当前工作集；既有真实模型结果、包括 EM-010-B 的 PARTIAL 均未改判。
- 本组无真实模型语义/长任务质量或 Token 节省验收，固定密度估算不等于实际计费。

## Architecture Impact

用户确认的保留/分段方向按 Architecture Change Protocol 记录为决定 0009。仅扩展实验预检；技术栈、长期状态权限、Mandatory/Scope Invariant、DOCX 基线和 Phase 均不变。

## Suggested Next Smallest Step

先实现 MemoryHub 自有检查点的识别与来源核对，让首次替换后的快照可以继续做后续片段预检；仍不接真实自动执行或故障恢复。

后续记录（2026-11-08）：[EM-011-D](MemoryHub_自有检查点核对_EM011D.md) 已增加实验收据与替换前缀重算核对，规划资料不变时可在首次检查点后继续预检，同一旧事件无普通原文残余时不重复提出候选。新增 27 项、预检共 82 项、相关离线回归 219 项通过。收据不构成身份/落盘证明，资料变化/跨新轮次和真实执行仍待处理。C 原始工件及其实现指纹保留，当前源码已进入后续版本。
