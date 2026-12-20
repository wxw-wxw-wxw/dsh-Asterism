# DSH 多库时间线

以 `-SessionLibraries` 启动 DSH，点右下角「记忆库」。面板默认打开 Chat，下拉框可切换到项目库、自建库或 Me。事件时间线支持检索词、别名、日期、类型、状态、保留标记和分页。「刷新」可读取新归档。切换库会清空已打开的事件详情，并从该库的第一页读取。

「切换到三维图」展示当前库的当前页，保留相同的事件筛选和分页。拖动旋转、滚轮缩放，也可用按钮缩放和复位。用鼠标点选节点，或通过「选择节点」下拉框使用键盘。图上可打开同一事件详情，时间线详情可用「在三维图定位」反向选中节点。Me 可以切换到同样的图形视图，从图上定位个人记忆条目。

事件的中心距离参考最近一次成功的 Agent 摘要或原文读取，以及最近 30 个 UTC 日历日内发生读取的日期数。事件搜索命中和人工打开详情不计入活跃度。同一天翻阅多页只计一个活跃日。无记录的节点按事件日期或条目创建日期定位。保存保留标记后，节点会移到中心附近；取消后按既有活动记录重新定位。图中位置不会改变 Agent 的检索范围或排序。

Me 列表和三维图均可标记或取消保留。获授权的 `memory_me_search` 直接返回条目正文，插件在完成范围、授权与大小核对后尝试记录所返回的条目。SQLite 每条记忆每天保存一项最近读取时间，重复读取会更新当天时间。记录的是工具成功返回，是否进入模型请求与是否被采用需看请求审计。退出使用后仍可回顾历史活跃度和保留标记，删除条目时一并删除这两类数据。已有条目从无保留标记和无活动记录开始。

事件详情可查看封存摘要和分页原文，可编辑类型、标签、保留状态，也可退出使用、恢复使用或确认删除。退出使用的事件仍可在时间线回顾，Agent 的记忆工具会排除它。删除会清除 MemoryHub 保存的事件与原文副本，并留下原有的归档删除标记，防止扫描重新导入。DSH 原会话仍可查看。

多库浏览通过 DSH 已认证的界面访问。每次读取或修改都核对库 ID 和事件 ID。修改携带详情版本，过期的版本会提示重新读取。面板选中的库只用于人工查看和管理，Agent 继续按会话绑定、意图和单次选库获取搜索范围。

## Agent 的事件回查

多库启动时，项目库和自建库可以在 `memory_search` 的字面结果之外补入本地摘要向量候选。字面命中顺序和轮次引用保留，向量只补前三名的空位。纯编号、文件路径、事件内查询和精确筛选沿用字面检索。向量命中只提供事件标题、摘要预览和来源标记，具体事实可用 `memory_read` 回读原文。Chat 的回查沿用字面方式。

Chroma 按库和模型空间保存事件标题与封存摘要的向量。新封存事件登记索引任务，后台分批补录已有合格事件。查询只允许当前已授权库中的有效、已封存且索引就绪的事件。移库和删除复用持久清理队列，旧向量清理完成前已经退出检索。没有本地向量模型时继续使用字面检索。使用 `-EventVectorSearch:$false` 可做关闭对照，使用独立后端时通过 `MEMORYHUB_EVENT_VECTOR_SEARCH=1` 启用。

在 DSH 中依次发送一条工程任务、一条明确闲聊。等待归档完成后，分别在项目库和 Chat 查看事件及原文。标记保留后切库再返回，可以核对保存结果。退出使用后选择「已退出使用」，还可回读原文并恢复事件。验证删除可用合成事件，确认删除后应只影响所选事件。

Chrome 验收使用临时 SQLite 和离线模型，从普通 Enter 发送闲聊开始，验证 Chat 原文、项目摘要、切库、保留、退出使用、恢复及确认删除。删除后再次检查临时库，项目事件仍在。接口回归另外覆盖自建库的时间与关键词筛选、跨库详情和修改被拒绝，以及事件删除后的归档去重。

```powershell
.\experiments\dsh-local\start-dsh.ps1 -SessionLibraries
```

旧工程事件详情的完整审计和向量索引状态仍由显式配置的 `-TimelineProjectId` 提供。三维图单独请求汇总指标，按当前库与分页范围返回。会话库模式成功的 `memory_read` 通过其实际读到的会话、单次选库或闲聊路由记录，不写原文和提示词。没有新增外部调用。归错库的封存事件可在详情中更正。 [归档纠正](MemoryHub_DSH归档纠正.md)

| 修改范围 | 文件 |
| --- | --- |
| 多库管理接口与范围核对 | `backend/app/api/libraries.py`、`backend/app/services/engineering.py`、`backend/app/services/retrieval.py` |
| DSH 路由及界面 | `experiments/dsh-local/plugins/service-bridge/src/` 中的 `index.ts`、`timeline.ts`、`event-detail.ts`、`client.ts`、`event-detail-client.ts` |
| 三维绘制与 Me 联动 | `experiments/dsh-local/plugins/service-bridge/src/memory-graph-client.ts`、`me-client.ts`、`scripts/build-client.mjs` |
| 活动汇总与会话读取记录 | `backend/app/schemas/engineering.py`、`backend/app/schemas/retrieval.py`、`backend/app/api/engineering.py`、`backend/app/api/libraries.py`、`backend/app/api/event_usage.py`、`backend/app/api/me.py`、`backend/app/services/retrieval.py`、`experiments/dsh-local/plugins/memory-tools/src/client.ts`、`index.ts` |
| 回归验证 | `backend/tests/test_session_library_bindings.py`、`backend/tests/test_engineering_timeline.py`、`experiments/dsh-local/plugins/service-bridge/test/host-bridge.test.mjs`、`bridge.test.mjs` |
| 文档 | 本页与个人记忆库开发路线 |

Me 活跃度和保留使用 `backend/app/models/me.py`、`backend/app/models/__init__.py` 与 `backend/app/api/me.py` 持久化，`experiments/dsh-local/plugins/memory-tools/src/client.ts` 负责上报，`me-client.ts` 和 `memory-graph-client.ts` 共用图表。回归覆盖在 `backend/tests/test_me.py` 与 `experiments/dsh-local/plugins/memory-tools/test/tools.test.mjs`，另有 Chrome 合成验收。现有 SQLite 在插件启动时创建两张附属表。

三维图新增 `experiments/dsh-local/plugins/service-bridge/src/memory-graph-client.ts`。其余代码沿用已有文件，构建生成的 `lib/client.js` 与 Chrome 合成验收脚本、截图留在本地忽略目录。

沿用已有事件、SQLite 和 DSH 插件。无架构变更。
