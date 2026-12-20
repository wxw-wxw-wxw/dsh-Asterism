# 手工 Context Package 预览

日期：2026-11-08。范围：EM-010-A，仅人工选择与离线校验，不调用模型。

输入来自既有 EM-009-A 合成资料快照，原文、摘要和旧验收结果保持不变。人工计划在 `experiments/dsh-local/evals/manual-package.json`，校验规则在本次执行前由 `manual-package.test.mjs` 固定。

## Given / When

用户手工声明项目约束、当前任务、当前未完成工作，明确选择一个相关 Debug 摘要，排除闲聊、已 Release 事件和其他项目的相似记录。提供显式估算预算与固定来源指纹，再生成预览。

## Expected / Observed

| 情况 | 预期 | 实际 |
| --- | --- | --- |
| 估算预算 1,800 | 必要项和选中摘要完整进入提案，无原文和排除项正文 | ready_for_review；必要项估算 207、完整提案 390 |
| 估算预算 207 | 必要项能放下，但所选事件超限；阻止而不改写选择 | blocked：selected_events_over_budget；context_text=null |
| 估算预算 206 | 必要项已超限，保留原文并报告，不能静默删必要项 | blocked：mandatory_over_budget；context_text=null |
| 选择其他项目、Release、open 或已不存在事件 | 明确拒绝，不能悄悄换事件 | 检查通过 |
| 来源快照变化、摘要覆盖字段、重复/冲突选择 | 明确拒绝 | 检查通过 |
| 人工顺序与 retained / 最近时间冲突 | 保持人工顺序 | 检查通过 |

15 项离线检查通过。成功提案为 2,094 UTF-8 字节，390 只是 DSH 固定密度估算，不是精确分词或计费用量。必要项、摘要、时效性提示和档案来源引用均保留；精确错误码等仍留在原文，说明摘要提案没有偷偷加载所有细节。

结论：**人工预览与校验范围 PASS**。尚未验证模型采用行为、当前正式库状态、精确 Token 预算或历史替换。没有创建 Anchor / Active Task，没有写正式记忆，没有发送任何包。

[直接查看预览](../results/manual-context-package-2026-11-08/preview.md)，[机器可读审查结果](../results/manual-context-package-2026-11-08/review.json)，[预算失败案例](../results/manual-context-package-2026-11-08/budget-cases.json)，[实现说明](../../docs/MemoryHub_手工上下文预览_EM010A.md)。
