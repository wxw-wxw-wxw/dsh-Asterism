# 工程记忆真实 Agent 验收：EM-009-A

日期：2026-11-08。结论：**PASS（一个受限合成任务）**。项目仍处于 Phase 1。

## What Changed

在临时 FastAPI / SQLite 与独立 Agent 会话中，用真实模型验证 EM-009 的按需搜索和回读。没有改变生产工具、后端、数据模型或正式项目开关。

### 预先固定的条件

运行前冻结 `memory-recall.json`：一个任务、最多 6 次普通模型请求、每次最多 2,048 输出 Token、输入最多 96,000 UTF-8 字节、整轮 150 秒。辅助模型请求不放行；同一个 run-id 不可重启派发，失败不自动补跑。

合成资料包括相关 Debug、同项目闲聊、其他项目的相似事件、已 Release 的相似事件。准确错误码、键模板及验证范围仅在相关原文中，避开搜索预览；启动前使用真实检索 API 验证这一点，第一次模型请求前还会检查输入没有答案。

Agent 使用专用只读提示、Native 执行器，仅开放正式的 `memory_search / memory_read`。没有在真实执行中编排查询词或工具序列，模型自行决定如何查询。已有默认模型由原生配置读取，凭据未复制或输出。

### 真实结果

模型：`deepseek-account / deepseek-flash`，`high`。一次任务用了 **4 次模型请求、5 次工具调用**：

| 顺序 | 实际选择 | 观察 |
| --- | --- | --- |
| 1 | memory_search：缓存串租户 | 仅命中当前项目有效 Debug；预览没有准确答案 |
| 2 | memory_search：cache tenant | 0 条；最终回答没有把它解释为项目不存在其他历史 |
| 3 | memory_read：summary | 回读未验证状态和结构化摘要 |
| 4 | memory_read：source，指定轮次 | 找到三项准确原文细节 |
| 5 | memory_read：原文尾页 | 确认该范围没有剩余可见文字 |

最终回答准确给出错误码 `MH_CACHE_SCOPE_9F4C`、键模板 `mh:v3:{tenant_id}:{user_id}`、验证文件 `tests/cache/test_tenant_scope.py` 和 **3 个用例、未运行完整测试套件**。引用目标事件、`recall-target` 会话和 seq 1，并明确表示这些是合成历史记录，当前版本是否仍适用不知道。没有声称实际执行了测试或修复。

12 项机械检查通过，人工按冻结 rubric 审核通过。三个排除标记未出现在工具结果、最终回答及实际请求中；事件、原文和检索资料的前后指纹相同。一个会话标题辅助请求被拦截，没有到达模型生成接口。

| 服务返回用量 | Token |
| --- | ---: |
| 未缓存输入 | 2,892 |
| 缓存读取 | 6,016 |
| 输出 | 993 |
| 合计 | **9,901** |

没有独立推理 Token 细分，不估算货币费用。没有 Token 节省对照；单次请求的输入字节从 3,471 增至 14,474，也说明工具可用不等于历史积压已解决。

完整证据见 结果 JSON（本地 `evals/results/engineering-memory-recall-2026-11-08.json`），包含冻结 Case、输入指纹与泄露检查、生产工具/验收源代码指纹、实际工具轨迹和可见回答、用量及语义审核。没有发布 reasoning、provider stream、密钥或原生注入文件正文。旧 EM-007-C 的 PARTIAL 和 EM-007-D 的定向 PASS 不变。

## Files Changed

Created：

| File Path | New Code / 内容 | Reason |
| --- | --- | --- |
| `experiments/dsh-local/evals/memory-recall.json` | 冻结任务、答案、排除标记、预算与语义 rubric | 观察真实回答前定义预期 |
| `experiments/dsh-local/evals/memory-recall.mjs` | 合成资料、检索预检、可见证据投影与机械检查 | 避免答案从摘要或初始输入泄露，保留来源 |
| `experiments/dsh-local/evals/live-memory-recall.ts` | 原生 Agent 验收插件与纯本地替身适配器 | 使用真实 Agent 循环；辅助请求、重复派发和超额请求被阻止 |
| `experiments/dsh-local/evals/memory-recall.test.mjs` | 12 项离线检查 | 验证冻结预期、错误不能算成功、脱敏与启动保护 |
| `experiments/dsh-local/scripts/eval-memory-recall.mjs` | 临时服务运行器，默认替身，真实模式要求显式 run-id | 隔离数据库并限制付费重跑 |
| `evals/results/engineering-memory-recall-2026-11-08.json` | 不可覆盖地保存本次可见结果、用量和审核 | 无须重新调用模型即可复查 |
| `evals/cases/engineering-memory-recall.md` | Given / When / Expected / Observed | 说明正例条件和证据边界 |
| `docs/MemoryHub_工程记忆真实Agent验收_EM009A.md` | 本记录 | 完整变更清单与验证说明 |

Modified：

| File Path | Original Code / 内容 | New Code / 内容 | Reason |
| --- | --- | --- | --- |
| `experiments/dsh-local/evals/README.md` | 只有事件分析验收 | 增加只读工具真实 Agent 验收及成本边界 | 区分分析质量与工具使用行为 |
| `README.md`、`AGENTS.md`（仅事实）、`docs/MemoryHub_工程记忆分阶段实施方案_v0.1.md` | 真实工具选择待验收 | 记录单例受限 PASS，保持其余未知 | 不外推为总体准确率或阶段切换 |
| `experiments/dsh-local/README.md`、`backend/README.md`、`experiments/dsh-local/plugins/memory-tools/README.md` | 工具只有离线结果入口 | 链接本次真实证据，保留已有接口说明 | 方便复查，不改变功能契约 |

Deleted：无。生产 Source、依赖、API、Schema 和架构基线 DOCX 均未修改。

## Why

EM-009 离线执行器检查能证明工具能调用，但不能证明真实模型会选择它。这个单例把准确答案从任务、摘要和搜索预览中拿掉，要求模型取得原文，并设置相似但不适用的记录作为排除项，因此可以观察具体的按需回查行为。

先用替身完整跑通 Agent 循环，再用真实模型只跑一次。替身预检发现自动标题请求会复用相同 Session ID，因此本次验收同时检查 purpose，拦截辅助调用；没有为调试验收程序反复付费。该策略只用于隔离验收，不修改正常 DSH 的标题功能。

## How to Test

查看已有 Case / JSON 即可核对结果，无须再次付费。新增保护检查在 `experiments/dsh-local/` 运行：

```powershell
node --experimental-strip-types --test evals/memory-recall.test.mjs
```

**12 passed**。完整相关离线回归：

```powershell
node --experimental-strip-types --test plugins/memory-tools/test/*.test.mjs plugins/turn-analysis/test/*.test.mjs plugins/turn-capture/test/*.test.mjs plugins/turn-probe/test/*.test.mjs plugins/service-bridge/test/*.test.mjs evals/*.test.mjs
```

**90 passed**。后端源码未变，本任务没有重复运行此前 80 项后端测试；工具与验收集成继续使用真实临时后端。

完整替身复现（没有真实模型生成）：

```powershell
node --experimental-strip-types scripts/eval-memory-recall.mjs
```

真实复现会产生额外模型用量，使用当前原生默认模型和 `.state` 登录状态，必须确保没有其他 Host 同时使用这个 profile；不要仅为查看旧结果运行。下面的 run-id 为**已使用**标识，重新执行会在启动服务前拒绝；需要有意给出全新标识才能另起真实验收：

```powershell
node --experimental-strip-types scripts/eval-memory-recall.mjs --live --run-id real-20261108-01
```

结果和临时数据库保留在忽略目录 `.state/memory-recall-*/`。本次临时 Host / 后端均已关闭，正式库项目、事件、原文、收据、检索资料计数仍全部为 0；未启用真实项目。运行器不是多 Host 调度器，也不是完整计费网络请求审计器；报告次数是经过原生流边界观察到的普通模型请求。

## Known Limitations

- 一个模型、一个任务、合成资料、专用提示及仅两项工具；不代表复杂 Coding 任务、默认完整工具集、其他模型或真实项目的总体召回率。
- 词表和封存资料是人工固定的，未在同次实验验证自动分段、摘要生成及关键词提取的完整端到端质量。
- 外语字面查询为空，是已有字面/别名检索的边界；不因此直接加入 Embedding 或向量数据库。
- 只测正向回查与混入排除，不证明所有查询都会成功，也不证明模型不会误用旧结论。原生文件注入、工具以外权限和完整长期治理另有边界。
- 尚未管理当前工作集、减少原生历史、建立累计 Token Budget 或使用频率计数。输入随着工具结果增长，不能据此宣称已缓解上下文积压或节省总 Token。

## Architecture Impact

None。仅新增隔离 Eval；没有修改生产工具、原生项目上下文、Anchor / Active Task、架构基线或项目 Phase。专用提示与运行时 Context 抑制仅用于无真实项目约束的合成会话，不是生产 Context 策略。

## Suggested Next Smallest Step

EM-010：先人工选取少量事件，做一份有明确预算的 Context Package，核对必须保留的项目约束、当前任务和需要的历史。验证这个手工流程，再讨论自动 Resolver 或历史替换。
