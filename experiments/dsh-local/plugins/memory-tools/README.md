# EM-009：DSH 只读工程记忆工具

为当前绑定项目提供 `memory_search` 和 `memory_read`。默认不加载，不开启采集、不调用辅助模型、不修改 MemoryHub 长期状态；正常 Agent 工具调用仍会由 DSH 记录到会话中。

## 启用

1. 启动 MemoryHub 后端，在 `http://127.0.0.1:8000/docs` 建立或选择项目，取得其 UUID 和绑定目录。
2. 停止需要替换的 DSH 实例，将命令中的项目 UUID 替换成实际值，再启动：

```powershell
pwsh -NoProfile -File D:\computer\MemoryHub\experiments\dsh-local\start-dsh.ps1 -MemoryProjectId '替换为项目UUID'
```

3. 在 DSH 选择该项目绑定的根目录，并在这个目录创建/恢复会话。原始会话目录必须与项目绑定目录相同；当前工作目录可在其子目录，移出项目后工具不可用。

`-MemoryProjectId` 与 `-CaptureProjectId / -AnalyzeEvents` 独立。只读历史不要求 `capture_enabled=true`；自动采集、分析仍需另外显式启用。没有记录的项目不会因加载工具而凭空获得记忆。一个插件实例绑定一个项目；不提供模型可改的 project_id、URL、状态或跨项目参数。停用时重启且省略该参数。

增加 `-UsageAudit` 可为绑定项目保存无正文使用记录。搜索命中和实际回读在工具返回时记录，DSH 在后续模型请求成功结束后标记已进入请求。历史检查点仅记录事件引用，同一检查点重复随历史发送只计一次。 [EM-013 实施记录](../../../../docs/MemoryHub_工程记忆使用审计_EM013.md)

## 查询与回读

模型调用示例（这是工具 JSON 参数，不是终端命令）：

```json
{"query":"缓存串租户","channel":"aliases","event_type":"debug","limit":3}
```

搜索支持 `query`、`channel=all|keywords|aliases|text`、`event_type`、带时区的 `after / before`、`limit`（1–3，默认 3）和 `offset`。固定查 active + sealed，沿用 EM-008 的字面/别名规则。结果包括事件摘要预览、命中原因、最多两个命中轮次和来源发生时间；`data.next_offset` 用于下一页。

已知事件 ID 时，附 `event_id` 和短关键词即可定位该事件的匹配轮次。用 `-RerankedSearch` 启动并配置后端后，Agent 可显式使用 `{"query":"用自然语言描述历史问题","mode":"reranked","limit":3}`。这种模式将查询和候选摘要发送给百炼，结果为空或不可用时可尝试字面检索。 [EM-014-V 配置与校准](../../../../docs/MemoryHub_百炼重排与事件内回查_EM014V.md)

工具说明引导 Agent 对项目级自然语言问题先做一次重排。取得候选后，可以用 `memory_read` 的事件 ID 和一个具体词定位轮次并读取原文，已有轮次引用时直接使用引用。采用前核对查询中的条件或动作，证据冲突时排除该候选。

用实际 event_id 回读结构化摘要：

```json
{"event_id":"从查询结果获取","mode":"summary"}
```

返回 `data.format=summary_json`、`data.text` 和 `data.next`。摘要保留 facts / decisions / suggestions / hypotheses 等字段；有续页时完整拼接各页 text 才是完整 JSON，不把片段误认成完整摘要。

按具体轮次读可见原文：

```json
{"event_id":"从查询结果获取","mode":"source","session_id":"从命中轮次获取","end_seq":6}
```

如果只命中事件标题/摘要，没有轮次引用，可省略 session_id / end_seq，按事件浏览来源。二者提供时必须成对，原文范围严格限制在该轮；不提供时按本库事件来源的“会话 ID、seq”顺序浏览，不能解释成跨会话的全局时间排序。

已知事件和文件名、错误码等线索时，直接把 `event_id` 与 `query` 交给 `memory_read`。例如 `{"event_id":"从查询结果获取","query":"manifest.json"}`。唯一命中且该轮可见原文包含同样的字串时，首段从首次出现位置附近开始，`source_start=clue_match`。仅靠词表别名或大小写、Unicode 归一化匹配时，若原文没有同样的字串，则从轮次开头读取，`source_start=turn_start`。续读直接使用 `data.next`。多轮命中返回 `ambiguous` 和最多三个可直接传给 `memory_read` 的 `matches[].request`。没有匹配返回 `empty` 与 `reason_code=no_matching_turn`。线索查询在本地事件范围内执行。

Asterism 的会话绑定模式默认合并同一事件的原文回读。可合并时，`data.format=visible_sources`，`data.records` 一次返回最多 3 条完整的可见记录。每条都携带独立的 `session_id`、`event_seq`、角色和时间。字面线索没命中时，可在同一授权事件内回读原文，并用 `clue_matched=false` 标明。批量响应沿用 `data.next` 续读，读取过程中会复核事件状态与会话绑定。

指定单轮、摘要、长记录续读和显式项目绑定模式仍按单条或片段分页。原文投影带有可获得的工具调用 ID/失败标记，并排除 reasoning、provider stream、原生上下文注入和附件正文。完整独立原文副本保留在后端。

`data.next` 是可直接传给下一次 memory_read 的完整参数。`record_offset` 是当前读取范围内的来源列表索引，`event_seq / end_seq` 是所属 DSH 会话原始日志的记录位置，均不表示第几轮对话。`text_offset` 按 Unicode code point 计数，不要自行按 UTF-16 字符长度计算。

成对的 `session_id` / `end_seq` 或 `record_offset` 会自动选择原文读取，续读时可以省略 `mode=source`。已知轮次时，也可一起传入 `query` 来定位该轮可见原文的字面命中。该轮没有字面命中时会返回 `no_matching_source_in_turn`，`data.request` 可用于从该轮起点浏览。带 `query` 定位时省略分页偏移；续读时直接使用 `data.next`。

EM-010-C 为成功读取和空页添加明确的范围/结束说明：

| 字段 | 含义 |
| --- | --- |
| `data.read_scope.kind` | `event_summary`：摘要；`turn_source`：指定单轮原文；`event_source`：事件来源列表 |
| `data.read_scope.start_seq / end_seq` | 仅单轮来源携带，明确该轮在原会话中的记录区间，并提醒其他轮次不属于本范围 |
| `data.at_end_of_range` | 与 `next=null` 一致，只说明当前游标没有该范围内的续页；不证明前面的页都读过，不表示任务完成 |
| `data.reason_code` | 空页为 `no_visible_text_in_scan_page` 时还有续页；`end_of_requested_scope` 时到达本范围末尾 |
| `data.last_record_scanned` | 空页最后扫描到的记录位置、会话 ID 和事件类型；当前调用未扫描到记录时为 null；不含正文 |
| `data.position_note / boundary_note` | 说明位置单位和结束标志的适用边界 |

`status=empty` 仍可能只是本次最多 8 条扫描记录没有可见文字，必须检查 next。读完一个指定轮次不能据此说“事件没有其他轮次”；读完摘要也不能说“原文已读完”。`last_record_scanned.event_kind=turn/end` 表示读到轮次结束控制记录，不是另一轮对话，也不是一个可见文本片段。`truncated` 沿用原有文字截页语义，是否还要继续读取应检查 next。

## 边界与调试

- 单次模型可见 JSON 最多 16 KiB；文字每页最多 3,000 个 Unicode code point，必要时进一步缩小。搜索超限时减少整条候选，并给出实际续页位置。这是工具输出限制，不是整个模型的 Token Budget。
- 后端单次响应最多 1 MiB。读取原始记录超限返回 `response_too_large`，不偷偷截掉 JSON；可通过后端人工原文接口审计。
- 可用性检查最多等待 2 秒，单次工具读取网络流程最多 5 秒；取消与插件卸载会终止所属请求，不自动重试。
- `scope_denied`：核对原始会话根目录、当前工作目录和项目绑定。子 Agent 当前不开放这两个工具。
- `not_active`：事件尚未封存或已 Release；`not_found`：事件/来源不存在、已删除或不属于当前项目。
- `state_changed`：读取期间事件元信息发生变化，舍弃本次已取回的数据。读取中发现 Release / Delete 也不返回正文。
- `unavailable`：后端离线、超时、重定向、响应格式不符等；不回传上游错误正文，不伪造空命中。
- `invalid_arguments`：参数、ID、范围或游标无效；未知参数也拒绝。`empty` 则表示查询未命中或没有可见文字。
- 旧已接受轮次与人工事件未自动索引，空查询结果不能证明项目没有历史。拿到已知事件 ID 后仍可回读有效封存事件。

返回内容携带历史证据提示及 `version_validity=unchecked`，需要核对原文角色、时间和当前代码。工具说明不会让历史内容自动成为系统指令或已确认事实。

目前仅约束这两个工具的范围；本地后端仍没有身份认证，不能替代其他工具/进程的权限隔离。已发送到模型的工具结果不会因后续 Release / Delete 自动撤回，尚未实现工作集清理、累计读取预算或采用计数。

## 测试

在 `experiments/dsh-local` 运行：

```powershell
node --experimental-strip-types --test plugins/memory-tools/test/*.test.mjs
```

20 项离线检查，使用真实临时 FastAPI + SQLite、原生注册器和 NativeToolExecutor，并验证发布包 Host 加载。其中 EM-010-C 新增 4 项读取范围回归，原文/摘要分页仍满足 16 KiB 输出上限。没有使用真实模型，不能证明模型一定会主动搜索或正确采用历史。初版文件清单见 [EM-009 实施记录](../../../../docs/MemoryHub_工程记忆只读工具_EM009.md)，本次契约说明见 [EM-010-C](../../../../docs/MemoryHub_原文读取边界澄清_EM010C.md)。

后续 [EM-009-A](../../../../docs/MemoryHub_工程记忆真实Agent验收_EM009A.md) 用一个真实模型任务验证了自主选择搜索、原文回读及历史限定，单例 PASS。该实验另有 12 项保护检查，未改变这里的工具实现或默认开关；完整生产任务的质量和总体召回率仍未验收。

[EM-010-B](../../../../docs/MemoryHub_人工记忆包Agent验收_EM010B.md) 的人工包采用核心通过、整体 PARTIAL，暴露了来源尾页的位置/轮次解释问题。用户选择先澄清边界后，EM-010-C 才修改上述工具说明和返回字段；未重跑真实模型，旧证据及其源码指纹保持不变，不把新契约当作已通过真实语义复验。
