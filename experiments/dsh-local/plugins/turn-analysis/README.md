# EM-007-A：单轮分析契约

本模块提供辅助函数与测试，没有独立 `apply`，默认不产生模型调用。当前由采集插件在显式开启分析时调用，正式消费、封存与恢复见 [EM-007-B](../../../../docs/MemoryHub_工程记忆正式事件协调_EM007B.md)。

## 输入与输出

输入：项目 ID、DSH Session ID、当前事件草稿（可为空）、新增完整轮次。草稿包含标题、类型和与后端一致的结构化临时摘要。

输出只有三种动作：

- `start`：没有当前事件，创建第一个事件的建议。
- `continue`：延续当前话题，更新整个临时摘要；保持当前标题、类型，不覆盖用户元信息。
- `switch`：新话题的标题、类型和摘要建议；旧摘要保持不变，后续协调器使用此前临时摘要封存旧事件。

动作还带简短理由。正式摘要使用现有字段：`goal`、`facts`、`decisions`、`suggestions`、`hypotheses`、`outcome`、`outcome_detail`、`next_steps`。结果为 `completed / incomplete / unverified`，不从 DSH `turn/end` 自动推导任务完成。

按用户确认的 [决策 0006](../../../../docs/decisions/0006-event-classification-and-chat-outcome.md)，类型看主要目标：新功能的讨论和方案也属于 work，架构原则/模块边界等属于 architecture。无明确可验证完成目标的闲聊为 unverified；没有已确认决策时返回空数组，不填占位句。[EM-007-D](../../../../docs/MemoryHub_工程记忆定向复验_EM007D.md) 仅对两处修正完成真实定向复验；历史响应和封存摘要不回写。

EM-008 在同一次分析中要求 `retrieval: {keywords: string[], aliases: string[]}`，仅描述新增轮次，不汇总此前事件的词。优先保留函数名、路径、错误码等具体标识，不编造事实。每组最多 12 项、每词最多 96 字符；旧输出未带 retrieval 时仍按原形接受，以兼容已经成功的缓存。后端按轮保存与去重，查询按事件汇总，见 [决策 0007](../../../../docs/decisions/0007-turn-level-retrieval-terms.md)。这是当前 Prompt 的新输出，关键词质量尚未真实模型验收；没有增加单独的补词调用。

跨项目或跨会话草稿被拒绝。输出严格检查字段、类型、动作和当前状态；已封存事件不作为可更新草稿传入。当前函数校验结构，不能证明事实、引用或话题判断正确。

## 原生模型调用

`resolveSessionModel(snapshot, endSeq)` 复用 DSH 原生模型选择折叠，读取截至该轮结束的选择，因此可以找到轮次外继承的模型路由，正确处理适配器默认推理档位。没有可重放选择时失败，不偷偷改用全局模型。

`analyzeTurn(ctx, input, route)` 使用 `ctx.llm.prepareCall()` 与绑定的 stream，辅助 purpose 为 `memoryhub-event-analysis`。调用者须先完成项目授权与来源校验，函数本身不是项目权限服务。

首版默认预算：输入 JSON **48,000 UTF-8 字节**，输出 **2,048 Token**，调用超时 **30 秒**；流式文本与推理合计另设 64,000 字节保护。这些不是全系统 Token Budget，也不等于模型实际计费量。

输入只取人工用户文本、助手可见文本、工具调用与结果，并保留角色、seq、调用 ID、工具失败标记。排除 reasoning、provider stream、工具定义和原生上下文文件注入；附件用明确的遗漏标记表示。超长直接保留待处理并失败，不静默截断后宣称摘要完整。

不传工具，不经 Agent 投递，不向 Session 追加分析消息。非正常结束、Token 截断、缺少结束标记、结束后还有数据、错误 JSON 或越界输出均不产生可用摘要；无自动修复重试。正式协调器还需保存成功分析结果，避免同一来源因重启再次付费。

## 验证

在 `experiments/dsh-local/` 运行：

```powershell
node --experimental-strip-types --test plugins/turn-analysis/test/*.test.mjs
```

结果：15 项契约测试通过，使用原生模型选择折叠与 BlockAssembler，模型 stream 为测试替身，不产生付费请求；包括新词表输出、旧输出兼容及无效词表拒绝。没有把它们算作真实模型分段准确率验收。待观察的固定预期见 [四事件 Case](../../../../evals/cases/engineering-four-events.md)。

协调器已接入成功结果缓存、正式写入和手动封存，采集副本同时固化会话模型选择。停聊或退出保持进行中，话题切换或用户手动结束才封存。[EM-007-C](../../../../docs/MemoryHub_工程记忆真实模型验收_EM007C.md) 已完成五次真实分析，核心约束通过、额外字段口径不一致，整体 PARTIAL；不能据此宣称总体准确率。
