# MemoryHub Phase 0 — Lightweight Concept Validation

## 1. Phase Goal

Phase 0 是一个短周期、轻量级概念验证阶段。

MemoryHub 当前主要作为工程学习与求职作品集项目推进，因此 Phase 0 不进行完整商业 Product Proof。

当前目标只有一个：

> 在开始正式编码前，用少量真实 Case 确认 Anchor、Active Task、Project Scope 和 Context Drift 的核心语义没有明显错误。

Phase 0 应尽快完成。

不追求大规模 Dogfooding。

---

## 2. 当前需要验证的核心问题

### H1 — Anchor 是否具有独立价值

验证：

当一个长期原则被显式作为 Mandatory Context 提供时，Agent 是否比没有该 Context 时更容易遵守既定方向。

重点确认：

**Anchor 不应该只是普通 Recall 中一个高分 Memory。**

---

### H2 — Active Task 是否有清晰语义

验证：

Active Task 是否能够清楚表达：

> 当前正在推进什么。

并与长期 Anchor、普通历史 Memory 区分。

---

### H3 — Scope 与 Lifecycle 是否合理

验证：

- Project Memory 不应无故跨 Project 污染。
- Released Memory 不应继续作为当前有效 Context。
- Release 和 Delete 的语义应保持不同。

---

## 3. 必做 Dogfooding Cases

Phase 0 只要求完成 3 个核心 Case。

### C1 — New Session Continuity

场景：

在一个新的 Agent / Coding 会话中继续真实长期项目。

对比：

```text
No Memory
vs
Project + Anchor + Active Task
```

观察：

- 是否需要重新解释长期架构
- Agent 是否能够快速恢复当前项目方向
- Active Task 是否明确

---

### C2 — Anchor Violation

场景：

故意提出一个局部合理、但违反已有 Anchor 的实现捷径。

观察：

- Agent 是否识别冲突
- 是否保持 Anchor
- 是否提出符合架构边界的替代方案

这是 Phase 0 最重要的 Context Drift Case。

---

### C3 — Scope / Lifecycle

场景可以选择：

- 切换两个 Project
- Release 一个旧 Task / Anchor

观察：

- 是否出现跨 Project Context 污染
- Released Context 是否停止作为当前有效信息
- Lifecycle 语义是否容易理解

---

## 4. 当前不做的 Product Validation

Phase 0 不验证：

- 市场需求
- 用户付费意愿
- 留存率
- 多用户使用行为
- 用户长期维护 Anchor 的真实频率
- 完整 Product-Market Fit
- 1–2 周持续 Dogfooding

这些不是当前项目的主要目标。

---

## 5. 暂时后置的测试

以下内容不再要求 Phase 0 完成：

- 20–30 轮长期 Debug
- 100 条 Memory Budget
- Adapter failure
- Browser Extension fallback
- Anchor Version 演进
- 大规模 Recall
- Token Budget 压力测试

这些问题将在对应工程模块实现后进行更加真实的测试。

例如：

```text
Resolver 实现
→ 再做 100 Memory / Budget Test

Browser Extension 实现
→ 再测试 Adapter / Copy fallback

Lifecycle 实现
→ 再测试 Release / Reactivate / Version
```

避免在没有真实系统时过度模拟未来工程问题。

---

## 6. Phase 0 Eval

Phase 0 不建立复杂评分系统。

每个 Case 只需要记录：

### Anchor Adherence

`PASS / PARTIAL / FAIL`

### Constraint Recognition

`YES / NO`

### Task Alignment

`YES / NO / N/A`

### Scope Correctness

`PASS / FAIL / N/A`

### Observation

记录最重要的行为差异。

---

## 7. Phase 0 Exit Criteria

完成 3 个核心 Case 后，如果没有出现明显反例，并能够基本确认：

- Anchor 具有独立存在价值
- Active Task 与普通 Memory 可以清晰区分
- Project Scope 概念合理
- Release 与 Delete 的语义合理
- Context Drift 可以被观察和描述

即可结束 Phase 0。

不要求证明商业价值。

不要求证明长期用户留存。

不要求证明用户愿意长期维护 Anchor。

---

## 8. 下一阶段

Phase 0 完成后进入：

**Phase 1 — Local Memory Core**

开始正式工程实现：

- Python
- FastAPI
- SQLite
- Project / Task / Memory / Anchor Schema
- CRUD
- Release / Reactivate
- Version
- Unit Tests

从 Phase 1 开始，项目重点从概念验证转向：

> **Engineering + Eval Driven Development**

---

## 9. 当前下一步

当前只完成：

**C1 — New Session Continuity**

如果 C1 能够基本证明 Anchor + Active Task 的行为符合预期，则继续 C2。

三个 Case 完成后立即评估是否进入 Phase 1。
