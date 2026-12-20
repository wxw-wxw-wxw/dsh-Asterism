# Asterism V1 · DSH 交接任务书

2026-12-15 · 对应[补齐计划](Asterism_V1_补齐计划.md)的 L1 数据部分和 G2 绘制部分。下文的接口和组件参数是本轮建议约定，尚未实现。每次只领取一项。开始时先核对工作区，已有相同实现就先对照验收清单报告差异。

## 可直接发给 DSH

### 第一条，先发 A

> 请在 D:\computer\MemoryHub 阅读 AGENTS.md 和 docs/Asterism_V1_DSH交接.md，只做任务 A。先读相关源码并说明计划，再实现只读库概览接口和隔离测试。只改 A 列出的文件，不访问真实用户数据，不改绑定和归档逻辑。完成后按文末格式返回实际改动、测试结果和一个示例响应，停下交接。

### 第二条，验收 A 后另开会话发 B

> 请在 D:\computer\MemoryHub 阅读 AGENTS.md 和 docs/Asterism_V1_DSH交接.md，只做任务 B。先读相关源码并说明计划，再用合成节点实现星图命中高亮、镜头定位、选中节点的关系线和测试。保留原有交互，只改 B 列出的文件，不接真实数据，不改主面板。完成后按文末格式返回结果、接入示例和未测项，停下交接。

## 分工与交接规则

- A 与 B 无依赖。A 只统计已存事实，B 只消费传入的节点与关系，均可离线验证。Codex 负责面板接线、全库数据读取、Knowledge 模型与工具权限、归档恢复、改名、删除和历史补录。
- 每个文件同时只有一个修改者。A 交回后由 Codex 接管库路由，B 交回后再接入主面板。后续若要回改，先确认当前归属。不要还原、清理、格式化或提交他人的改动。共享工作区可能有未跟踪文件，回传清单要包含新增文件。
- 测试只用合成样例、测试夹具和临时 SQLite。不要打开正式数据库、DSH 会话日志、密钥或本机索引，不向外部服务发送资料，不调用付费模型或重启用户桌面端。
- 遇到需要改表、增加依赖、扩大权限、改 DSH 原生代码或调整接口含义时，列明现有假设、证据、变更原因、建议和影响，交回评审。其他可独立验证的部分继续完成。

## 任务 A · 只读库概览与关联会话

**交付物**为一个供人查看的管理接口和隔离测试。预计 1 个工作日。界面接入与任何写操作由 Codex 负责。

### 修改范围

| 路径 | 允许的变动 |
| --- | --- |
| `backend/app/api/libraries.py` | 在 `router` 的时间线附近新增 GET 和必要的导入，保持 `bindings_router` 及已有权限判断不变 |
| `backend/app/services/library_overview.py` | 新增只读聚合与关联会话分页 |
| `backend/app/schemas/library_overview.py` | 新增返回结构 |
| `backend/tests/test_library_overview.py` | 新增接口与统计口径测试 |

只读参考 [工程模型](../backend/app/models/engineering.py)、[轮次收据](../backend/app/models/event_stream.py)、[现有库服务](../backend/app/services/engineering.py)、[测试夹具](../backend/tests/conftest.py)和[绑定测试](../backend/tests/test_session_library_bindings.py)。

### 建议接口

`GET /libraries/{library_id}/overview?limit=20&offset=0`。沿用管理路由 UUID、`service.library(str(library_id))`、`PageLimit`、`PageOffset` 和 `Cache-Control: no-store`。仅适用 project、custom、chat 事件库。不存在的 UUID 返回 404，无效参数返回 422。空库返回 200 与零值。Me 和 Knowledge 不套用事件统计。

以下是合成示例。请求 `limit=2&offset=0`，三条关联会话只返回前两条。

```json
{
  "library_id": "11111111-1111-4111-8111-111111111111",
  "event_count": 3,
  "open_count": 1,
  "sealed_count": 2,
  "released_count": 1,
  "turn_count": 4,
  "record_count": 12,
  "estimated_content_bytes": 4096,
  "session_count": 3,
  "sessions": [
    {"session_id": "00000000-0000-4000-8000-000000000001", "bound": true, "has_records": true},
    {"session_id": "00000000-0000-4000-8000-000000000002", "bound": true, "has_records": false}
  ],
  "next_offset": 2
}
```

### 统计口径与验收

- [ ] **A1 库隔离**。按目标库 ID 分别聚合事件、收据和原文。使用两个同名库和一个 Chat 库对照。避免把一对多表直接联接造成重复计数。只返回例示字段，响应中不得包含标题、正文、路径、模型信息或其他库的会话。
- [ ] **A2 数量**。`EngineeringEvent` 的 open + sealed 等于事件总数。released 与阶段交叠，不重复相加。按本库 `TurnReceipt.status == "accepted"` 统计有效轮次，排除 deleted。按本库 `EventRecord` 实际记录数统计原文，多条工具记录仍可能只属于一轮。验证空库、多记录、Release 和删除后的结果。
- [ ] **A3 会话**。合并本库 `SessionLibraryBinding.library_id` 对应的 session_id 与本库 `EventRecord.dsh_session_id`，按原始 ID 去重。保留只有绑定、只有原文以及两者都有的情况。单次选库不能算绑定。不得自行消除 ID 前缀。按 session_id 升序，仅会话列表分页，所有总量不随页码变化，末页或越界页 next_offset 为 null。
- [ ] **A4 占用**。用 SQLite 的 `length(CAST(字段 AS BLOB))` 汇总事件 summary、working_summary 与记录 raw_event、source_header，空值算零。用中文和空值验证按存储字节统计，避免把正文载入应用层。界面将标作“估算内容大小”，不包含索引、Chroma、数据库页和可回收空间。
- [ ] **A5 回归**。验证重复 GET 不产生绑定、事件、使用记录或写入。验证 limit 为 0、超过 200 及负 offset。完成后提供一次合成结果和对照计数。

从仓库根目录执行，第一份测试文件由 A 新增。

```powershell
Set-Location D:\computer\MemoryHub\backend; .\.venv\Scripts\python.exe -m pytest tests/test_library_overview.py tests/test_session_library_bindings.py -q
```

## 任务 B · 库内星图高亮、镜头与关系线

**交付物**为兼容现有调用的绘制组件、合成样例和回归测试。预计 1～2 个工作日。Codex 负责读取全库、计算命中集合、提供关系来源、切库状态和时间线联动。

### 修改范围

只修改 [memory-graph-client.ts](../experiments/dsh-local/plugins/service-bridge/src/memory-graph-client.ts) 与 [memory-graph-client.test.mjs](../experiments/dsh-local/plugins/service-bridge/test/memory-graph-client.test.mjs)。阅读同目录现有组件及测试装载方式。保留 Canvas、React 和原有构建方式。不要修改主面板 client.ts、星系总览、stellar-scene.ts、Me、Knowledge、后端或打包脚本。

### 建议输入与示例

在现有 `MemoryGraph` 的参数类型中增加以下可选字段。缺省时保留原行为，沿用 nodes、focus、onFocus、onOpen、paused 和保留标记回调。

```ts
type GraphExtras = {
  scope?: 'page' | 'library'
  highlightIds?: readonly string[]
  focusRequest?: { id: string; nonce: number }
  edges?: readonly { from: string; to: string; label: string }[]
}
```

合成 21 个节点，模拟时间线每页 20 条，搜索命中第一页和第二页。下面的输入用于测试与交回说明，不要把示例数据写入正式库。

```ts
const nodes: GraphNode[] = Array.from({ length: 21 }, (_, i) => ({
  id: 'e' + (i + 1), title: '复习记录 ' + (i + 1), type: 'work',
  date: '2026-12-01T12:00:00Z', retained: i === 0, released: false
}))
const extras: GraphExtras = {
  scope: 'library', highlightIds: ['e2', 'e21'],
  focusRequest: { id: 'e21', nonce: 1 },
  edges: [{ from: 'e2', to: 'e21', label: '共同标签 · MVCC' }]
}
```

由调用者把 focus 设为 e21。期望看到 21 个节点，e1 仍靠近中心，e2 和 e21 均高亮，镜头定位 e21，关系线能说明来源。标签仅用于示例，组件不从正文、标题、相邻时间或节点距离推断关系。

### 验收

- [ ] **B1 兼容与高亮**。未传新参数时现有分页、示例、Me 和事件图照常工作。只有 scope 为 library 且已提供全库数据才显示全库口径，包括计数、选择列表和概览文字。命中、选中、悬停、保留和已退出样式可区分。清空搜索后恢复，不能修改节点顺序、活跃度或保留状态。
- [ ] **B2 定位**。复用 graphDirection、graphRadius、graphProjection 与现有相机。只在收到新的定位请求时移动镜头，节点进入可见区域且能点击。相同编号重绘不反复抢镜头，新 nonce 可再次定位同一节点。目标不存在时不跳向其他节点。后来的请求、拖动、滚轮和复位能中断上一次移动。暂停或减少动态效果时直接定位，不自动恢复动画。
- [ ] **B3 连线**。保留原有中心辐射线。另绘选中节点与同一输入集合内邻居的关系线，仅展示传入的直接关系。跳过缺失端点、自环、重复和反向重复。能在选中详情读到关系说明，按普通文本显示。删除节点、清空选择或传入新库后不留旧线，连线不遮挡点击。
- [ ] **B4 回归**。用 0、1、21、200、1,000 个节点验证。测试保留优先、连续定位、无命中、节点移除、旧请求失效和同名不同 ID。检查 744×520 与 344×280 下标签避让、拖动、缩放、复位、暂停及打开详情。能运行隔离预览时提供两种尺寸截图和实测数据，只有纯函数测试时注明视觉与性能待联调，不能报通过。

独立测试从仓库根目录运行。

```powershell
node --test experiments/dsh-local/plugins/service-bridge/test/memory-graph-client.test.mjs
```

下列命令会重写 Web 和桌面的生成文件。在独立副本执行，若共用工作区则由 Codex 在合并时统一执行。不要手改生成文件。

```powershell
node experiments/dsh-local/plugins/service-bridge/scripts/build-client.mjs
node experiments/dsh-local/plugins/service-bridge/scripts/build-client.mjs --desktop
```

## 交回与接手

2026-12-15 交接前基线为现有会话绑定测试 14 项通过，星图测试 10 项通过。新增功能需单独给出测试结果。每完成一个小项，报告已通过的验收项占比，未测项单列。无需在共享计划中勾选，统一由接手方核验后更新。

| DSH 回传项 | 需要提供的内容 |
| --- | --- |
| 任务与结果 | A 或 B，逐项列出通过、失败、未测，说明可复现步骤 |
| 文件与理由 | 新增、修改、删除的相对路径，原行为、现行为及原因 |
| 接入样例 | A 提供脱敏合成请求与实际响应，B 提供组件调用与定位示例，注明与约定的差异 |
| 测试证据 | 工作目录、单行命令、通过和失败数量、警告、截图或待验的视觉项 |
| 遗留问题 | 当前限制、架构影响、需要产品决定的事项，以及一个最小下一步 |

Codex 接手 A 时复查跨库隔离、分页总数、无正文泄漏和写入副作用，再接库详情。接手 B 时复查缺省兼容、跨页定位、切库与缩小窗口，再联调全库数据。两个任务均需通过桌面路径验证后才能勾选相应的 L1 或 G2。

## 2026-12-16 · 回收验收记录

**A 通过接口验收，交回 Codex 接线。** 在 backend 运行上述两个测试文件，新增概览 6 项和已有绑定 14 项全部通过。核对同名库、Chat、单次选库、绑定但无记录、原文来源、去重分页、中文存储字节、删除收据及重复读取。接口保持只读，按库 ID 分别聚合。存储字段为内容字节估算。L1 仍需管理页面和改名验收。

**B 部分通过，退回 B2、B4。** 当前星图套件 23 项通过。用现有测试的 graphNodes、graphNow 在独立 Chromium Canvas 绘制 744×520、344×280 两种尺寸，每种分别用 0、1、21、200、1,000 个节点。21 节点时 e21 高亮、关系线、点击定位通过。当前主面板仍传递分页数据，G1、G2 全库联动和真实桌面性能待验。以下两处补测失败，尚未改动 DSH 交付的星图实现。

1. **移动途中删除目标**。调用 graphFocusUpdate 对 e21 发起 nonce=1 定位，100 ms 后传入空节点列表，分别保持相同请求和清空请求。两次都保留指向 e21 的 move。新请求判断的提前返回绕过了目标有效性检查。预期在当前角度停止，后续重绘不恢复旧动画，新请求仍能定位。
2. **密集节点错选**。在 344×280 用 graphNodes(1000)、graphHome 的缩放和 graphFocusAngles 定位保留节点 e1。将 paintMemoryGraph 返回的完整 dots 和 e1 的原始投影中心传给 graphPickDot，实测返回 e963。原用例只传了单个点。补测两种尺寸、命中圈重叠、标签点击和完全重合时的选择规则。校验原始中心点击能选中 e1，并保留对普通邻近点的可选性。

**可直接交回 DSH 的修订指令**

> 请只处理 docs/Asterism_V1_DSH交接.md 末尾验收记录中的两个星图问题。先把两个失败场景补成回归测试，确认能复现，再在任务 B 原范围内修复。保留无关动画、标签和点击行为。回传修复前后结果，暂不接全库数据或改主面板。
