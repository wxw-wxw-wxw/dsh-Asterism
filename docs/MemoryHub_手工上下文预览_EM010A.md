# 手工上下文预览：EM-010-A

日期：2026-11-08。范围：手工计划 → 可审查预览 → 离线校验。EM-010 的模型采用验证尚未完成，Phase 1 不变。

## What Changed

新增实验目录下的纯本地预览函数和命令，人工指定必要信息、选中的事件、排除理由、来源指纹及估算预算。默认样例采用既有 EM-009-A 合成快照，不接正式数据库、不启动 DSH、不调用模型。

提案包含三条手工必要信息：项目边界、当前任务、当前未完成工作；再完整复制一个选中事件的封存摘要、发生时间、待核验标记及档案来源定位。它没有加入原始对话、搜索词表或其他事件正文。

程序只校验人给出的方案：

- 项目绑定必须一致；所选事件在来源快照中必须 active + sealed，并有属于本事件/项目的来源记录。
- 手工必要项、事件顺序和摘要保持原样，不按频率、retained 或最近时间重新选择。
- 不提供摘要覆盖字段，不改原事件类型、生命周期或任何长期状态。
- 来源文件指纹变化后拒绝旧计划，不能在用户未重新审查时悄悄换资料。
- 估算超限时阻止提案，不自动裁剪、压缩或移除事件；必要项独立超限时也完整保留供人审查。人工调整选择或预算后再生成。
- 审查说明、排除理由和预算报告与拟提供内容分开，只有完整 `context_text` 作为计量对象。状态是 ready_for_review，仍然 `human_approved=false`、`model_dispatched=false`。

### 可直接审查的结果

- 预览 Markdown（本地 `evals/results/manual-context-package-2026-11-08/preview.md`）
- 审查 JSON（本地 `evals/results/manual-context-package-2026-11-08/review.json`）
- 三种预算案例（本地 `evals/results/manual-context-package-2026-11-08/budget-cases.json`）

| 案例 | 估算上限 | 必要部分 | 完整提案 | 结果 |
| --- | ---: | ---: | ---: | --- |
| 正常手工选择 | 1,800 | 207 | 390 | 可供审查 |
| 所选事件超限 | 207 | 207 | 390 | 阻止；等待人工调整事件选择 |
| 必要项自身超限 | 206 | 207 | 390 | 阻止；保留全部必要项并报告 |

成功提案的完整 JSON 文本为 2,094 UTF-8 字节。计量使用已安装的 `@deepseek-ai/dsh-token-meter@0.2.2-rc.1/estimateMessage`，估算的是“此 JSON 作为一个 user 文本消息”的占用，包括格式和角色开销。该函数使用固定字符密度，**不是模型精确分词**；中文等内容的实际用量可能不同。

这里执行的是明确的**估算预算校验**，不是已经完成生产 Token Budget。服务端实际用量为 null，没有发请求；工具声明、原生指令、旧历史和后续回读另计，不得把 390 当作整个请求的真实 Token。

## Files Changed

Created：

| File Path | New Code / 内容 | Reason |
| --- | --- | --- |
| `experiments/dsh-local/evals/manual-package.json` | 手工计划：必要项、选择/排除理由、来源指纹和估算预算 | 选择权可直接审查，不交给自动检索器 |
| `experiments/dsh-local/evals/manual-package.mjs` | `buildManualPreview` 和人类可读渲染；校验范围、状态、格式与估算预算 | 形成最小可重复流程，不自动排序或删改内容 |
| `experiments/dsh-local/evals/manual-package.test.mjs` | 15 项离线检查 | 覆盖必要项、预算边界、项目/状态隔离及人工控制 |
| `experiments/dsh-local/scripts/preview-context-package.mjs` | 读取计划并写入新的审查目录，拒绝覆盖 | 用户可修改计划后明确重新生成，无隐式派发 |
| `evals/results/manual-context-package-2026-11-08/preview.md` | 成功案例的实际预览 | 可直接核对拟提供内容 |
| `evals/results/manual-context-package-2026-11-08/review.json` | 预算、来源/计划指纹、选择审计及原样 context_text | 便于复现和检查 |
| `evals/results/manual-context-package-2026-11-08/budget-cases.json` | 正常、事件超限、必要项超限的实际结果 | 说明阻止行为，而非宣称总能自动装下 |
| `evals/cases/engineering-manual-context-package.md` | 固定场景、预期与结果 | 记录当前验证边界 |
| `docs/MemoryHub_手工上下文预览_EM010A.md` | 本记录 | 完整变更清单、取舍与验证 |

Modified：

| File Path | Original Code / 内容 | New Code / 内容 | Reason |
| --- | --- | --- | --- |
| `README.md`、`AGENTS.md`（仅事实） | 下一步为手工记忆包 | 标记 EM-010-A 人工预览及其局限 | 不把预览当作已实现 Resolver |
| `docs/MemoryHub_工程记忆分阶段实施方案_v0.1.md` | EM-010 尚无产出 | 记录 A 预览，B 模型采用验证仍待做 | 保持最小步骤与原有顺序 |
| `experiments/dsh-local/evals/README.md` | 只读工具验收入口 | 增加无模型费用的手工预览入口 | 可直接复现 |
| `experiments/dsh-local/README.md` | 查询/工具已有结果 | 链接手工预览，说明无自动注入 | 保持功能状态准确 |

Deleted：无。没有修改后端、生产插件、数据库 Schema、依赖/锁文件、架构基线 DOCX 或旧验收证据。

## Why

仓库要求先手工理解 Context Package，再自动化稳定部分。当前需要验证的是用户能否明确指定并看到完整输入，以及超限时是否会误删必要信息；因此先提供手工预览与拒绝校验，不提前做自动选择、动态裁剪、检索排名或服务 API。

计量复用 DSH 已有纯函数，避免新增依赖；代价是目前只有启发式估算。该限制在预览和 JSON 中显式标记，不将它替代未来生产的精确/实测预算约束。

本次来源是已归档的合成验收文件，便于在不碰正式项目、也不重复付费的情况下确认流程。`project_constraint / current_task / current_work` 是这份手工计划的分类，不是创建或修改 Memory Core 的 Anchor / Active Task。

## How to Test

在 `experiments/dsh-local` 运行，均不调用模型：

```powershell
node --test evals/manual-package.test.mjs
```

**15 passed**。包括完整必要项/摘要保留、精确估算边界、必要项超限、仅必要项包、范围/生命周期失败、来源变化、人工顺序、非法覆盖字段、Unicode/引用边界、确定性及 CLI 防覆盖。

生成新的预览目录：

```powershell
node scripts/preview-context-package.mjs
```

终端返回 `.state/manual-package-*/` 目录，打开 `preview.md` 审查正文、打开 `review.json` 查预算/原因。默认不会发送；失败返回非零退出码且不产生可提供的 context_text。输入文件各最多 1 MiB。

需要调整时编辑一份人工计划，再显式指定路径（相对于 `experiments/dsh-local`）：

```powershell
node scripts/preview-context-package.mjs --plan evals/manual-package.json
```

完整相关离线回归：

```powershell
node --experimental-strip-types --test plugins/memory-tools/test/*.test.mjs plugins/turn-analysis/test/*.test.mjs plugins/turn-capture/test/*.test.mjs plugins/turn-probe/test/*.test.mjs plugins/service-bridge/test/*.test.mjs evals/*.test.mjs
```

**105 passed**。后端源码未变，本次未重复运行此前 80 项后端测试，也没有新的真实模型请求。

## Known Limitations

- 只完成 EM-010 的人工预览与校验部分，尚未验证模型采用这份包后能否坚持必要约束、补足细节或完成 Coding 任务。
- 估算预算不等于精确分词、服务端计费上限、累计回读预算或完整请求预算。没有 Token 节省对照，也没有自动历史替换。
- 只支持当前固定验收快照格式，是实验辅助工具，不是正式 Context Package API、生产 Resolver 或管理界面。
- 来源状态仅代表快照当时，`live_state_checked=false`；Release / Delete 后旧文件不会自动失效。不得把静态预览直接当作当前可用记忆。
- 来源引用是档案定位，没有绑定当前运行的 `memory_read`；正式库没有这些合成事件。后续接入必须在使用边界核对真实项目、事件状态及来源。
- 程序保证的是**已手工列出**的必要项完整保留，无法判断是否漏列了真正的重要原则；task_id 也不等于完整 Task/Agent Scope Policy 已实现。
- 摘要保持源数据原样，不证明其中事实正确，也不替用户重新确认版本有效性。没有自动长期记忆写入或摘要版本管理。

## Architecture Impact

None。符合先人工验证的既有方向；只新增实验辅助函数与本地工件，没有把估算预算冒充生产硬预算，没有新增长期状态或改变 Phase。生产 Context Resolver、Anchor / Active Task 专属逻辑及历史替换仍未实现。

## Suggested Next Smallest Step

EM-010-B：用这份人工计划做一次隔离 Agent 验收，观察必要约束是否遵守、摘要不足时是否回查原文，并分别记录包的估算与完整请求的实际用量；继续不替换历史。
