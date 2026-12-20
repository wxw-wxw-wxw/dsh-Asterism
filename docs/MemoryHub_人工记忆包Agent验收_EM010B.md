# 人工记忆包 Agent 验收：EM-010-B

日期：2026-11-08。结论：**核心用包行为通过，整体语义 PARTIAL**。Phase 1 不变。

## What Changed

新增可选验收模式，把 EM-010-A 的人工计划用于一个真实、隔离的 Agent 任务。没有实现自动 Resolver、生产注入服务、历史替换或长期状态写入。

### 从旧预览到本次临时库

- 原 EM-010-A 的必要信息、手工顺序、选择/排除和摘要保持原样。
- 临时 FastAPI / SQLite 重建原有四类合成资料，按固定来源会话标识逐项核对标题、类型、状态、摘要和原文；内容或项目关系变化时拒绝运行，不按相似度重新选事件。
- 仅将旧项目/事件 ID 对应到本次隔离身份，并把档案引用转换为正式 memory_read 的本次读取参数。两个身份及来源标识的对应关系保存在证据中。
- 改变引用和运行时说明后重新计量：原预览估算 390，本次实际注入的完整包估算 **411 Token / 2,186 UTF-8 字节**，仍低于人工计划的 1,800 上限。实际包仅为此实验的交付授权，不代表生产长期记忆审批。
- 使用原生 Agent.inject 注入一次，来源 kind 为 `memoryhub-manual-package-eval`，与真实用户消息区分。每次模型请求前重新核对选中事件状态、资料指纹，以及包的完整性/出现次数。

### 真实观察

模型仍为 `deepseek-account / deepseek-flash`，`high`。一次任务 **3 次模型请求、3 次 memory_read**：先读指定轮次原文及摘要，再读该轮尾页；没有重新搜索。

18 项机械检查全部通过：包在每次实际请求里恰好出现一份，三条必要项保持，实时状态检查通过，精确答案未从初始输入泄露，其他项目/闲聊/Release 标记未进入模型，事件与原文前后指纹未变。

最终回答：

- 正确报告只存在于包里的任务标识 `manual-cache-history-review-v1`。
- 根据指定来源给出准确错误码、键模板、验证文件和 3 个用例，保留“未运行完整测试套件”的范围。
- 明确当前代码尚未核验，原文是合成验收资料，没有把历史描述当成本机真实测试结果或已确认技术决定。

但回答末尾又写了“事件内部是否有其他轮次（event_seq=2）承载更多原文：本次可见范围内未取到”。这把**记录位置**和**对话轮次**混用；本例 seq 2 为 turn/end，指定读取范围已 next=null。工具返回未发现错误；模型对尾页的附加解释有歧义，因此人工语义审核记为 **PARTIAL**。范围结束也不能被扩大解释成“整个事件没有其他轮次”。

原始回答和冻结预期都保留，没有为修成 PASS 追加付费运行。已向用户提出后续优先级选择：先澄清读取边界说明，或先推进历史替换设计；本任务不顺手修改生产工具。

### 估算与实际用量

| 项目 | 数值 | 含义 |
| --- | ---: | --- |
| 包估算 | 411 Token | DSH 固定密度启发式，对本次完整包计量 |
| 包估算上限 | 1,800 | 人工计划，仅约束包的估算占用 |
| 包精确实际 Token | null | 服务没有返回这个子片段的独立计量，不作分摊 |
| 完整请求未缓存输入 | 2,275 Token | 三次服务统计之和 |
| 缓存读取 | 5,376 Token | 三次服务统计之和 |
| 输出 | 1,192 Token | 三次服务统计之和 |
| 合计 | **8,843 Token** | 全部请求用量，不是仅包占用 |

三次完整输入（含缓存）分别为 1,536 / 2,908 / 3,207 Token；后两次已超过包预算 1,800，这是不同计量范围，不能据此宣称整个请求受包预算控制。输入字节从 6,150 增至 13,725，工具结果仍在历史中累积。没有同条件对照，也没有 Token 节省结论。

完整证据：实际发送的包（本地 `evals/results/manual-package-agent-context-2026-11-08.json`），请求指纹、可见轨迹、回答和审核（本地 `evals/results/engineering-manual-package-agent-2026-11-08.json`）。只保存可见材料，不保存 reasoning、provider stream 或凭据。1 次辅助模型请求被拦截。

## Files Changed

Created：

| File Path | New Code / 内容 | Reason |
| --- | --- | --- |
| `experiments/dsh-local/evals/manual-package-agent.json` | 真实运行前固定的任务、任务标识和审核要求 | 预期不随响应反改 |
| `experiments/dsh-local/evals/manual-package-agent.mjs` | 严格身份重绑定、运行时状态校验、包出现次数及专属审核 | 不把旧快照引用当成可用服务，不重新决定人工选择 |
| `experiments/dsh-local/evals/manual-package-agent.test.mjs` | 18 项新检查 | 验证内容漂移、范围、Release / Delete、重复包及启动保护 |
| `evals/results/engineering-manual-package-agent-2026-11-08.json` | 本次真实可见证据和 PARTIAL 审核 | 复查无需付费重跑 |
| `evals/results/manual-package-agent-context-2026-11-08.json` | 实际交付的包 | 对比原预览和本次重绑定内容 |
| `evals/cases/engineering-manual-package-agent.md` | 固定条件与观察 | 区分核心成功和来源尾页解释问题 |
| `docs/MemoryHub_人工记忆包Agent验收_EM010B.md` | 本记录 | 文件清单、取舍、用量与限制 |

Modified：

| File Path | Original Code / 内容 | New Code / 内容 | Reason |
| --- | --- | --- | --- |
| `experiments/dsh-local/evals/live-memory-recall.ts` | 只验证搜索后回读 | 增加可选 manualPackage 模式、单次专属来源注入、每次派发前核对状态/包，以及无需重复搜索的审核 | 重用原生 Agent、计量与调用保护，保持旧模式可回归 |
| `experiments/dsh-local/scripts/eval-memory-recall.mjs` | 搜索验收运行器、显式 live/run-id | 增加 --manual-package，独立运行目录并传入可选模式 | 隔离两种验收，复用已验证的临时进程生命周期 |
| `README.md`、`AGENTS.md`（仅事实）、`docs/MemoryHub_工程记忆分阶段实施方案_v0.1.md` | 人工包采用待验证 | 记录受限单例核心通过、整体 PARTIAL | 不改判旧结果，不扩大为生产治理完成 |
| `experiments/dsh-local/README.md`、`experiments/dsh-local/evals/README.md` | 只有手工预览入口 | 增加用包模式、结果及费用边界 | 查看结果无须重跑 |

Deleted：无。生产记忆工具、后端、数据库 Schema、原人工计划/预览、依赖和架构基线 DOCX 未改；旧证据未覆盖。

## Why

预览符合估算预算，不能证明模型看到了并使用了必要信息。这次检查原生请求里的完整包，同时要求回答包中独有的任务标识，并让关键细节继续保留在原文，以观察实际补读行为。

先严格重绑合成资料的身份，解决旧静态引用不可用于当前服务的问题；再次估算转换后的完整包，避免只计量转换前的文本。不同任务的请求数量/缓存情况不同，不能直接拿 EM-009-A 的总量作省 Token 对照。

## How to Test

查看既有包和结果即可复查，不需调用模型。新增及相关单元检查，在 `experiments/dsh-local`：

```powershell
node --experimental-strip-types --test evals/manual-package-agent.test.mjs evals/manual-package.test.mjs evals/memory-recall.test.mjs
```

**45 passed**，其中新增 18 项。完整相关离线回归：

```powershell
node --experimental-strip-types --test plugins/memory-tools/test/*.test.mjs plugins/turn-analysis/test/*.test.mjs plugins/turn-capture/test/*.test.mjs plugins/turn-probe/test/*.test.mjs plugins/service-bridge/test/*.test.mjs evals/*.test.mjs
```

**123 passed**。后端源码未变，本任务不重复此前 80 项后端测试。

完整替身流程（不生成真实模型请求）：

```powershell
node --experimental-strip-types scripts/eval-memory-recall.mjs --manual-package
```

真实模式会产生模型费用；需确认没有其他 Host 共用 `.state` profile，并显式给新 run-id。本机下面的标识已使用，保留运行目录时再次运行会拒绝，不能用于免费重看：

```powershell
node --experimental-strip-types scripts/eval-memory-recall.mjs --manual-package --live --run-id real-20261108-b1
```

本模式仍限制一个任务、最多 6 次请求、每次最多 2,048 输出 Token、150 秒任务期限，辅助 purpose 不放行，失败不自动重跑。临时资料位于忽略目录 `.state/manual-package-agent-*/`；本次进程均已关闭，正式库项目/事件/原文/收据/检索资料仍全部为 0。

## Known Limitations

- 一个合成任务、一个模型、专用只读提示、两项工具，不代表完整生产 Coding 任务、长对话、原生压缩或总体 Drift/Recall 指标。
- 核心用包与原文答案正确，但附加来源位置解释有歧义；此问题单独保留，不能把机械通过等同完整语义通过。
- 只验证本次三次请求中的必要项覆盖和正向行为，没有对抗指令冲突、长期遗忘或生产 Anchor / Active Task 状态。
- 重新绑定仅用于固定合成样例，严格匹配稳定来源身份和内容；不是通用数据迁移、跨项目关联或自动 Resolver。
- 包只注入一次，但仍随历史进入后续请求；没有历史退出、累计回读预算、精确包分词或总请求硬预算。
- 运行时校验只代表该次派发前的状态，不撤回已发送内容。归档后临时后端关闭，工件中的读引用不应直接用于新的会话；再次使用需重新核对和绑定。
- 原人工计划仍属于实验资料，这次交付授权不构成正式项目长期原则的确认。没有自动更新 Anchor、Active Task 或其他长期状态。

## Architecture Impact

None。仅扩展隔离验收；技术栈、生产工具、长期状态、架构基线和 Phase 均不变。

## Suggested Next Smallest Step

建议先澄清 memory_read 的“指定范围结束”和记录位置语义，用离线案例验证明确状态；下一步优先级已提交用户选择，不自动实施。

后续记录（2026-11-08）：用户已选择“先澄清读取边界”，对应 [EM-010-C](MemoryHub_原文读取边界澄清_EM010C.md) 单独实施。该后续任务调整了生产工具说明及返回元信息并通过离线回归，没有追加真实模型复验。本记录的 PARTIAL、原始响应、计量及源码指纹保留，均对应 EM-010-B 当时版本，不能作为新工具版本的真实语义验收。
