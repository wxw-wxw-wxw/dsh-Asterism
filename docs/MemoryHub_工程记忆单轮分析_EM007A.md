# 单轮分析契约与辅助调用：EM-007-A

日期：2026-11-06。范围：EM-007 的独立分析函数与契约验证，正式事件协调器尚未完成。

## What Changed

按用户确认复用 DSH 当前会话模型的决定，实现单轮分析输入、结构化输出校验、原生模型选择回放与有预算的辅助调用。返回 `start / continue / switch` 建议，不自动保存或封存事件。

## Files Changed

Created：

- `experiments/dsh-local/plugins/turn-analysis/src/index.ts`：输入投影、原生模型选择、校验与辅助调用。
- `experiments/dsh-local/plugins/turn-analysis/test/analysis.test.mjs`：13 项契约与失败保护测试。
- `experiments/dsh-local/plugins/turn-analysis/package.json`：包标识，无新增依赖。
- `experiments/dsh-local/plugins/turn-analysis/README.md`：接口、预算及未完成边界。
- `docs/decisions/0004-reuse-session-model-for-analysis.md`：模型复用与额外成本的已确认决定。
- `docs/MemoryHub_工程记忆单轮分析_EM007A.md`：本记录。
- `evals/cases/engineering-four-events.md`：预先定义的真实模型验收预期，状态 NOT RUN。

Modified（仅事实与链接同步）：`README.md`、`AGENTS.md`、`experiments/dsh-local/README.md`、`docs/MemoryHub_工程记忆分阶段实施方案_v0.1.md`。从“全部分析待实现”补充为“有独立辅助函数与契约测试，自动事件形成仍未完成”，避免把局部实现当作完整功能。

Deleted：无。未修改后端、事件 Schema、采集源码或既有 API，未新增依赖。

## Why

先将模型输出约束为可拒绝、可调试的分析建议，再接事件状态变化。错误输出不应导致改写已封存摘要、扩大项目范围或重复付费请求。

模型选择复用 DSH 原生折叠，避免把适配器默认推理档位误当用户选择。输入仅发送临时摘要与新增可见证据，避免每轮重复发送完整历史和原生上下文文件。

## How to Test

在 `experiments/dsh-local/` 运行：

```powershell
node --experimental-strip-types --test plugins/turn-analysis/test/*.test.mjs
```

结果 **13 passed**，全部使用模型流替身。覆盖范围错配、输入超限、输出 Schema、三类动作、继续时元信息固定、无效 JSON、原生模型选择、截断/错误/取消/工具调用等结束原因、缺少结束、结束后数据、流式大小限制与预取消。

原生模型选择和 BlockAssembler 实际执行，模型 API 与真实语义准确率没有验收；没有发生付费模型调用。四事件的 Expected 已保存，但 Case 保持 NOT RUN。

## Known Limitations

- 未加载为自动插件，尚未串接待整理轮次和 SQLite，不会自动形成、更新或封存工程事件。
- 只保证结构和流程规则，不能证明摘要事实、用户决定归属或话题判断正确；尚无逐条 claim 的证据绑定。
- 输入预算按字节，输出 cap 按 Token；不是完整 Resolver Budget。超长目前失败，不自动拆分、压缩或查询工具细节。
- 模型输出无自动修复重试；成功分析的持久缓存尚未实现，协调器必须在正式接入前补齐，不能让轮询反复付费。
- 当前调用者需提供可信的会话模型快照；采集副本尚未持久携带模型选择，不应依赖已删除的 DSH 来源来补出路由。
- 最后一个话题的停聊/关闭行为尚需用户共同决定。不能将进程关闭或空闲自动当作任务完成。

## Architecture Impact

按 [决策 0004](decisions/0004-reuse-session-model-for-analysis.md) 使用现有 DSH 模型服务，没有新增 SDK、凭据存储或模型供应商。正式存储、长期写入治理、Context Resolver 与 Phase 均未改变。本函数只返回建议，不拥有长期状态修改权限。

## Suggested Next Smallest Step

确定最后一个话题的封存规则，再实现最小正式协调器：先固化来源和模型选择、缓存成功分析，再以可重试方式更新/封存事件，并处理消费确认与删除边界。
