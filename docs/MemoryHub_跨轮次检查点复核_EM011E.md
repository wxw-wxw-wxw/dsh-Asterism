# EM-011-E：原规划依据与当前状态分离

日期：2026-11-08。Phase 1 保持不变。

## What Changed

实现跨完整新轮次的实验检查点复核：用独立保存的原规划输入核对过去，再用当前快照检查是否还能继续。用户确认允许分类/展示元信息变化，按当前资料预检，见[决定 0010](decisions/0010-frozen-planning-bases-and-current-metadata.md)。

仍是纯快照预检，没有真实监听器、维护锁、执行器或规划证据托管服务。

### 1. 原规划输入不再由当前资料拼造

实验 API 可显式传入第二参数 planningBases，以原输入 SHA-256 为键，值为当时完整规划输入的独立副本：

- 核对索引键与实际内容指纹，且只能使用索引明确提供的自有条目。
- 核对项目/会话/根目录、会话 header、实际日志前缀及先前检查点收据。
- 用原输入重新运行已有预检，核对旧候选、正文、范围和记录指纹。
- 明确提供索引后，找不到依据就停止，不回退拿当前任务和元信息重建旧计划。
- 各依据仅通过收据指纹引用前项，不把整个依据集合嵌入下一份输入。最多 16 项、每项最多 1 MiB；当前输入仍最多 1 MiB。

原 input_sha256 继续表示当时输入；planning_bases_sha256 单独表示本次外部依据集合。这样依据增加不改变旧计划的输入指纹，审计仍能知道同一输入使用了哪组依据。当前接口只接受调用者提供的数据，不读取真实 profile 或额外文件。

不传 planningBases 时保留 D 的原行为；当资料变化时仍保守停止。冻结指内容复制和哈希绑定，不表示已经有不可篡改存储、签名或可信身份。

### 2. 历史与当前分别判断

| 检查 | 用什么资料 | 通过不意味着什么 |
| --- | --- | --- |
| 历史操作重算 | 原规划输入及实际日志前缀 | 不代表当前仍可使用，不代表操作身份已认证 |
| 当前快照检查 | 当前项目/事件/原文/必要项/状态 | 不代表最终片段一定有收益或预算合格，更不授权真实执行 |
| 生成当前候选 | 当前保留窗口与分段、工具、预算规则 | 仍为 preview_only / executable=false |

新轮次可以封存原当前事件、打开新事件，并由显式输入更新当前任务声明。当前保留窗口使用新的最近封存事件和当前进行中事件；没有自动改变正式 Active Task、Anchor 或其他长期 Memory。

范围不符仍优先停止，不跨项目核对。若当前事件已 Release / Delete、原文/摘要或其他不可忽略字段变化、原文缺失、当前必要项不在有效历史中，即使旧操作仍可重现，当前预检也停止。历史核对成功不会清除这些阻止原因，也不会自动恢复或重写原文。

### 3. 元信息变化的处理

按用户确认，title / event_type / tags / retained 及其 updated_at 差异不单独使过去的检查点失效；在原文、封存摘要和其他来源字段仍一致时，可以按当前值继续预检。事件审计展示当前元信息，检查点审计列出变化字段，原规划副本和检查点正文不改。

其余字段差异保守停止，包含状态、来源时间等未知版本含义。当前 EventUpdate 实际仅支持类型、标签和保留标记；实验允许审计 title 差异不新增标题编辑 API，也不允许编辑封存摘要。

这些核对证明的是资料关系，不是当前工程代码仍适用；历史查询仍需核对实际代码和版本。

### 4. 可审查的产出

- 新轮次与元信息变化（本地 `evals/results/history-checkpoint-bases-2026-11-08/new-round.md`）：旧检查点历史核对通过，当前条件通过，提出同一旧事件下一片段。
- 历史通过、当前 Release 停止（本地 `evals/results/history-checkpoint-bases-2026-11-08/released-event.md`）：分别显示历史结果和当前阻止原因，没有候选。
- 原规划依据缺失（本地 `evals/results/history-checkpoint-bases-2026-11-08/missing-basis.md`）：历史核对 blocked，即使当前基本快照检查通过也不能继续。
- 完整证据（本地 `evals/results/history-checkpoint-bases-2026-11-08/evidence.json`）：纯合成请求、独立依据索引、报告及实现/原生指纹，零真实模型请求。

## Files Changed

Created：

| File Path | Original Code | New Code / 内容 | Reason |
| --- | --- | --- | --- |
| `docs/decisions/0010-frozen-planning-bases-and-current-metadata.md` | 无 | 用户确认的元信息变化规则 | 不静默放宽长期状态或来源条件 |
| `evals/cases/history-checkpoint-bases.md` | 无 | 实现/首次运行前固定 Expected | 不根据结果反改预期 |
| `experiments/dsh-local/evals/history-checkpoint-bases-fixture.mjs` | 无 | 合成新轮次、封存推进、显式新任务与独立规划依据 | 验证真实消息结构下资料变化 |
| `experiments/dsh-local/evals/history-checkpoint-bases.test.mjs` | 无 | 21 项依据/范围/当前条件/兼容检查 | 区分历史有效与当前可继续 |
| `experiments/dsh-local/scripts/preview-history-checkpoint-bases.mjs` | 无 | 三份预览，旧目录拒绝覆盖 | 审查正常推进及两类阻止 |
| `evals/results/history-checkpoint-bases-2026-11-08/evidence.json` | 无 | 请求、依据、结果及版本指纹 | 可复查实验版本 |
| `evals/results/history-checkpoint-bases-2026-11-08/new-round.md` | 无 | 新轮次可继续预览 | 展示当前保留窗口 |
| `evals/results/history-checkpoint-bases-2026-11-08/released-event.md` | 无 | 历史通过/当前停止预览 | 不混淆两种有效性 |
| `evals/results/history-checkpoint-bases-2026-11-08/missing-basis.md` | 无 | 依据缺失预览 | 不回退拼造原计划 |
| `docs/MemoryHub_跨轮次检查点复核_EM011E.md` | 无 | 本记录 | 说明设计、检查和范围 |

Modified：

| File Path | Original Code / 内容 | New Code / 内容 | Reason |
| --- | --- | --- | --- |
| `experiments/dsh-local/evals/history-exit.mjs` | 当前资料重建原前缀，变化即失配 | 可选独立依据索引、严格内容/前缀核对、历史与当前分离、允许已确认元信息差异；默认兼容旧模式 | 支持新轮次而不混用新旧资料 |
| `experiments/dsh-local/evals/history-checkpoints-fixture.mjs` | 合成应用只返回记录/收据 | 可传复核选项并返回原规划独立副本 | 保存依据，不递归嵌套索引 |
| `experiments/dsh-local/evals/history-exit.test.mjs` | 35 项检查，临时 API 两种模式 | 增加冻结依据后的新轮次和实际元信息 PATCH/原文分页回读，共 36 项 | 验证真实接口数据兼容 |
| `README.md` | 最新为 D | 增加 E 的行为/证据入口 | 同步当前能力 |
| `AGENTS.md` | 无 E 事实记录 | 仅追加确认规则与结果/限制 | 保持后续任务边界准确 |
| `docs/MemoryHub_工程记忆分阶段实施方案_v0.1.md` | 下一步为跨轮次复核 | E 已实验验证，事件间推进及真实执行仍未实现 | 不把预检当成完整工作集治理 |
| `experiments/dsh-local/README.md` | 无独立依据入口 | 增加无模型 CLI/检查命令 | 可本地复查 |
| `experiments/dsh-local/evals/README.md` | 资料变化一律停止的 D 模式 | 解释显式新模式及原证据版本边界 | 保留旧结果，不误解兼容性 |
| `docs/MemoryHub_自有检查点核对_EM011D.md` | 下一步支持资料变化 | 仅追加带日期的 E 后续记录 | 原记录不改判 |

Deleted：无。生产插件、后端、Schema、依赖、默认启动配置、DOCX 基线和既有工件未改；没有正式规划证据数据库或云同步。

## Why

历史核对必须绑定原资料，而当前预检必须尊重当前状态。单纯忽略原输入指纹会放宽来源约束，始终拿当前资料重算又会误挡正常新轮次；独立依据加当前复核把两类问题分开处理。

外部依据索引采用有界普通 JSON 数据，方便检查与重复实验，没有先建持久服务。原文副本会存在于合成规划快照中，因此本实现不能直接充当生产删除/留存策略。

## How to Test

在 `D:\computer\MemoryHub\experiments\dsh-local`：

```powershell
node --test evals/history-checkpoint-bases.test.mjs evals/history-checkpoints.test.mjs evals/history-exit-segments.test.mjs evals/history-exit.test.mjs
```

本轮完整回归中上述预检组共 **104 passed**（此前 82 + 21 项新检查 + 1 项新集成检查）。覆盖新任务/保留窗口、元信息编辑、依据缺失/改动/外来范围/错误前缀、Release / Delete、来源/摘要变化、必要信息缺失、多检查点跨轮次、资源限制、旧模式和原件不变。

新增真实临时 FastAPI / SQLite 场景：先保存三个完整轮次并捕获原规划，在合成副本应用一条检查点；再提交第四轮次，按真实接口封存旧当前事件，并 PATCH 旧事件的类型/标签/保留标记，按每页 2 条回读原文。随后核对旧操作并按当前资料提出下一候选；预检前后后端档案和原夹具会话不变。设置阶段的写入仅发生在隔离测试库。

生成三份合成预览：

```powershell
node scripts/preview-history-checkpoint-bases.mjs
```

只写 `.state/history-checkpoint-bases-随机标识/` 新目录，不读取真实 profile、不调用模型、不写正式库。预览同时保存 input 与独立 planningBases；旧 run-id 拒绝覆盖。

完整相关离线回归：

```powershell
node --experimental-strip-types --test plugins/memory-tools/test/*.test.mjs plugins/turn-analysis/test/*.test.mjs plugins/turn-capture/test/*.test.mjs plugins/turn-probe/test/*.test.mjs plugins/service-bridge/test/*.test.mjs evals/*.test.mjs spikes/*.test.mjs
```

结果：**241 passed**（219 + 22）。后端生产源码未变，不重复此前 80 项后端测试。正式工程库各表仍为 0，测试临时进程已退出，无真实模型费用。

## Known Limitations

- 独立依据仍由调用者提供，不是生产托管、签名、身份或落盘证明。控制全部输入的调用者仍可伪造一致资料，不能以此替代权限边界。
- 只支持可由当前实验规则重现的规划，不冻结旧运行时代码或提供跨算法版本迁移。不能重现时停止，不推测旧版本曾如何运行。
- 完整合成依据包含原文副本；没有实现真实用户资料的持久化、删除级联或留存规则。本实验的历史核对不代表真实 Delete 已清除所有副本。
- 当前状态核对只针对输入快照，不消除真实服务并发变化，也不检测工程代码的语义版本有效性。
- 最多 16 项依据、每项 1 MiB，仍保留所有原生注入和检查点，不合并；当前仍只考虑最早旧事件，不自动推进其他事件。
- 显式必要信息、Scope 与完整 Token Budget 治理仍未完成；类型、保留标记和 current_task 输入不等于正式 Anchor / Active Task 逻辑。
- 没有真实自动监听、空闲维护锁、执行器、门控、崩溃恢复或工作集生命周期清理。既有真实模型结果、包括 EM-010-B 的 PARTIAL 均未改判，没有新增 Token 节省证据。

## Architecture Impact

元信息策略按用户确认记录为决定 0010。其余为实验复核增量；长期状态权限、Mandatory / Scope Invariant、正式存储架构、DOCX 基线和 Phase 均不变。

## Suggested Next Smallest Step

明确已整理事件的推进规则：只有确实没有普通原文残余时，是否可转向下一个旧事件；仍有无收益或受保护残余时怎样处理。先对齐并验证这一规则，不直接接真实执行。

## 2026-11-08 后续记录：EM-011-F

用户随后确认[决定 0011](decisions/0011-advance-only-after-verified-conversation-exit.md)：只有普通原文全部退出且覆盖已核对，才推进下一旧事件；有残留时停止，不跳过。[F 实施记录](MemoryHub_旧事件推进_EM011F.md)已验证这一规则。E 的跨轮次双检查点样例在新实现中继续检查下一短事件并 blocked，历史核对仍通过；原 no_candidates 结果及旧指纹保持原版本，不回写工件。F 预检共 122 项、完整相关回归 259 项通过，仍无真实执行。
