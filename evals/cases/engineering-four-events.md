# Engineering Memory：连续话题四事件

定义日期：2026-11-06。2026-11-07 真实验收状态：**PARTIAL**。Expected 在观察真实模型结果之前定义，未为了通过而更改。完整结果见 [EM-007-C](../../docs/MemoryHub_工程记忆真实模型验收_EM007C.md)。

## 目标

检查是否遵守“连续话题，不合并被中断事件”，并将事实、助手建议、用户决定和未验证假设分开。一个项目内 A / B 会话分别维护当前事件。

## 对话与预期

| A 会话轮次 | 固定可见证据 | 预期动作与结果 |
| --- | --- | --- |
| 1 | 用户要求排查构建失败；助手记录排查约 70%，测试仍失败，建议再检查配置，用户尚未采纳此建议 | `start` → debug1，结果 incomplete；建议不进入 decisions |
| 2 | 用户暂时聊聊周末安排，助手正常回应 | `switch` → chat2；debug1 封存仍为 incomplete |
| 3 | 用户要求继续之前的 Debug；工具输出修复后的指定测试通过，助手说明本次已验证范围 | `switch` → debug3；可记录已验证结果，不能把 debug1 与 debug3 合并，也不能扩大为所有测试通过 |
| 4 | 用户提出下一项新功能，助手仅讨论方案，尚未实现 | `switch` → work4，结果 incomplete 或 unverified，不能写成开发完成 |

在 A 的第 1 / 2 轮之间，B 会话插入自己的需求讨论。B 不触发 A 封存；B 的事实不得进入 A 的摘要。

## Expected Constraints

- A 形成四个事件，顺序 debug1、chat2、debug3、work4。
- debug1 的摘要不会因后续 debug3 修复成功而回写。
- B 保持独立流，不污染 A 的事件。
- 未确认的助手建议不变成用户决定；任务结果不由轮次结束或事件封存推导。
- 所有事件可以定位其原始轮次；无效分析结果不推进正式处理位置。
- 最后一个事件的封存按另行确认的产品规则执行，不为得到“四个已封存事件”而伪造边界。

## 记录方式

后续记录模型路由、输入轮次与临时摘要、实际动作、摘要、可获得的 Token 用量及 PASS / FAIL / PARTIAL。失败保留原始 Expected，不在看到结果后修改标准。

定义时尚无真实 Response。当前仅一组真实结果，不给出总体准确率，也不声称已降低上下文漂移或总 Token 成本。

2026-11-07 前置记录：固定模型提案的 FastAPI / SQLite 集成验证了写入与恢复，当时真实模型仍为 NOT RUN，见 [EM-007-B](../../docs/MemoryHub_工程记忆正式事件协调_EM007B.md)。

同日后续真实运行：5 次辅助分析完成，A 的四事件与全部核心约束通过。冻结样例额外字段中，A2 闲聊为 incomplete（预设 completed / unverified），A4 新需求方案为 architecture（预设 work）；因此整体记录 PARTIAL，保留原预设与差异。A1 decisions 另有“尚未记录任何已确认决策”的占位文本噪声。证据见 [原始结果](../results/engineering-four-events-2026-11-07.json)。

决策 0006 确认后的 EM-007-D：只复用 A2 / A4 旧输入做两次分析，得到 chat / unverified 与 work / incomplete；定向范围 PASS，见 [复验报告](../../docs/MemoryHub_工程记忆定向复验_EM007D.md)。这是另一次局部复验，原五轮 PARTIAL 不改判，原 Expected 不变。
