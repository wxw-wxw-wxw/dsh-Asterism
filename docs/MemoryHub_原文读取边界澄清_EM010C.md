# EM-010-C：原文读取边界澄清

日期：2026-11-08。Phase 1 保持不变。

## What Changed

用户在 EM-010-B 后选择“先澄清读取边界”。本任务只调整可选 DSH `memory_read` 的说明和返回元信息，不实施历史替换。

EM-010-B 中模型已正确采用人工包、补读历史并给出关键答案，但附加答复把原始日志位置 `event_seq=2` 描述成可能的“其他轮次”。该次读取的 `next=null` 只说明指定单轮范围在当前游标结束；不能据此推断其他轮次的存在或不存在。

本次增加三个方面的明确说明：

1. **读取范围**：`read_scope.kind` 区分摘要 `event_summary`、指定轮次原文 `turn_source`、事件来源列表 `event_source`。指定轮次携带 session_id / start_seq / end_seq，提示其他轮次位于范围外。
2. **结束与空页**：`at_end_of_range` 与 `next=null` 一致，表示本范围在当前游标没有续页。空页的 `reason_code` 区分 `no_visible_text_in_scan_page`（仍须继续）与 `end_of_requested_scope`（本范围末尾）。不证明前面所有页都已读过，也不表示任务已完成。
3. **记录位置**：`event_seq / end_seq` 为来源会话日志的记录位置，`record_offset` 为当前来源列表索引，均非对话轮次号。空页的 `last_record_scanned` 仅返回最后实际扫描记录的索引、会话、seq 和类型；没有扫描到记录则为 null。扫描到 `turn/end` 时可以明确辨认结束控制记录，不暴露其正文。

原有参数、status、next 续读参数、来源过滤和只读行为保持兼容。新增字段在完整 JSON 输出计量前加入，单次输出仍受 16 KiB 上限约束；没有改动后端、Schema、模型调用或依赖。

## Files Changed

Created：

| File Path | New Code / 内容 | Reason |
| --- | --- | --- |
| `docs/MemoryHub_原文读取边界澄清_EM010C.md` | 本次契约、文件清单和离线证据 | 区分契约修正与真实语义复验 |

Modified：

| File Path | Original Code / 内容 | New Code / 内容 | Reason |
| --- | --- | --- | --- |
| `experiments/dsh-local/plugins/memory-tools/src/client.ts` | `chunk` 只返回 next；空页统一 `No visible text in this page` | 返回 read_scope / at_end_of_range / boundary_note，原文增加 position_note，空页区分 reason_code 并附 last_record_scanned；完整元信息参与原有字节预算 | 明确本页无文字与指定范围结束的区别，防止把日志位置解释成轮次 |
| `experiments/dsh-local/plugins/memory-tools/src/index.ts` | 提醒 Follow data.next，end_seq 为匹配轮次字段，record_offset 泛称来源偏移 | 工具及参数说明明确空页续读、范围边界和日志位置单位 | 模型选择和调用工具前即可看到语义 |
| `experiments/dsh-local/plugins/memory-tools/test/tools.test.mjs` | 单轮封存夹具和 15 项工具行为测试 | 夹具可暂不封存/插入隐藏记录；增加 4 项边界回归 | 验证真实临时后端中的多轮、空页和索引差异 |
| `experiments/dsh-local/plugins/memory-tools/README.md` | 通过 next 说明续读，16 项工具/Host 检查 | 字段表、单位/结束解释、20 项检查及真实证据版本说明 | 便于调用方与用户调试 |
| `README.md` | 最新进展为 B 的整体 PARTIAL | 增加 C 的契约与离线结果 | 不把旧 PARTIAL 改成 PASS |
| `AGENTS.md` | B 后优先级待选择 | 仅事实同步：用户选择及 C 的实现和限制 | 后续工作按真实边界继续 |
| `docs/MemoryHub_工程记忆分阶段实施方案_v0.1.md` | 读取边界说明待处理 | C 已离线验证，最新相关检查 127 项；历史替换仍待独立任务 | 同步进度，不改变阶段或架构 |
| `experiments/dsh-local/README.md` | 等待用户选择 | 链接 C，说明本次未复验真实模型 | 避免重复提问或错误重跑 |
| `experiments/dsh-local/evals/README.md` | 仅记录 B 真实验收 | 补充 C 的离线契约验证与证据版本边界 | 旧源码指纹对应旧版本 |
| `docs/MemoryHub_人工记忆包Agent验收_EM010B.md` | 下一步优先级已提交选择 | 仅追加带日期的后续记录和 C 链接 | 保留原始结论、响应和用量 |

Deleted：无。既有真实结果 JSON、人工包/预览、源码指纹和原始响应未修改。C 调整后的工具与 B 归档源码指纹不同，这是后续修改，不重写历史证据。

## Why

仅靠自然语言“本页没有文字”不够：原生注入和控制记录本来就不返回可见正文，最多扫描 8 条后仍可能有下一页。另一个歧义是轮次、原始记录和列表索引使用不同的单位；第二轮的列表索引 1 可以对应会话日志 seq 8。

增加显式范围和结束状态，让调用方直接检查明确字段；保留原始 next，避免另造游标协议。只附来源元信息，继续排除 reasoning、原生注入正文和附件内容。没有用额外模型来解释读取结果，也没有新增后台维护组件。

## How to Test

在 `D:\computer\MemoryHub\experiments\dsh-local` 运行以下单行命令，不调用真实模型：

```powershell
node --experimental-strip-types --test plugins/memory-tools/test/*.test.mjs
```

结果：**20 passed**，包含真实临时 FastAPI + SQLite、原生执行器与发布包 Host 加载。新增用例：

| 用例 | 预期及观察 |
| --- | --- |
| 同事件的两个轮次 | 第一轮 seq 0–6 的末尾为空、next=null、范围为 turn_source，最后扫描类型 turn/end；第二轮 seq 7–9 的正文仍可独立读取，列表索引 1 对应 seq 8 |
| 连续隐藏记录造成的中间空页 | 首次扫描 8 条返回 empty，但 at_end_of_range=false、next.record_offset=8；继续后取得可见正文，隐藏正文未泄露 |
| 摘要末尾 | at_end_of_range=true 仅适用于 event_summary；原文仍可另行读取 |
| 事件来源列表末尾 | event_source 范围结束；当前调用未取得记录时 last_record_scanned=null，不伪造此前已读记录 |

原有 Unicode/控制字符原文和长摘要测试继续验证完整重建及 16 KiB 输出约束；项目隔离、Release / Delete、读取期间变更、取消和卸载回归继续通过。

完整相关离线回归：

```powershell
node --experimental-strip-types --test plugins/memory-tools/test/*.test.mjs plugins/turn-analysis/test/*.test.mjs plugins/turn-capture/test/*.test.mjs plugins/turn-probe/test/*.test.mjs plugins/service-bridge/test/*.test.mjs evals/*.test.mjs
```

结果：**127 passed**，其中本任务新增 4 项。后端源码未变，不重复此前 80 项后端测试。

另执行一次完整人工包替身流程：

```powershell
node --experimental-strip-types scripts/eval-memory-recall.mjs --manual-package --run-id offline-boundary-20261108-c1
```

结果：`offline-fixture`、complete、2 次替身请求、18 项检查均为 true。报告位于本机忽略目录 `.state/manual-package-agent-offline-boundary-20261108-c1/report.json`；不产生真实模型费用，不构成语义复验。该固定标识已使用，复验应换新标识。

本次临时进程均已退出；以只读方式核对正式 SQLite，projects / engineering_events / event_records / event_streams / turn_receipts / turn_search 均为 0，未启用正式项目。

## Known Limitations

- EM-010-B 的真实模型整体结果仍为 **PARTIAL**。新契约提供了明确提示，离线通过不能证明真实模型一定不会再误读；本次未追加付费复验。
- at_end_of_range 是当前请求范围的游标状态，没有追踪调用方是否从第一页开始，也不提供“已读完整事件”或任务完成证明。
- 返回字段增加少量输出体积，已计入单次 16 KiB 约束；没有测量独立 Token 用量或节省量。
- 已发送给模型的历史不会因这次修改自动替换或撤回；尚无累计读取预算、生产 Context Resolver 或旧历史退出实现。

## Architecture Impact

None。仅兼容扩展只读工具的结果说明；架构基线、技术栈、后端 Schema、长期状态权限及 Phase 均不变。

## Suggested Next Smallest Step

讨论 EM-011-A 的受控历史退出契约：哪些已可靠归档的片段可以退出有效历史，哪些必要指令/当前工作必须保留，以及失败时如何恢复。只建议这一最小后续任务，不自动实施历史替换。
