# Asterism · Windows 桌面预览

2026-12-14，Phase 1。使用 [DeepSeek Harness 官方桌面端](https://github.com/deepseek-ai/deepseek-harness/blob/master/apps/desktop/README.md) 0.3.0-rc.1 的插件入口加载现有 React 管理面板，保留 Web 版 0.2.2-rc.1。未更改官方程序、数据库结构或架构基线。

## 怎么打开

1. 先退出 Web 版和其他 Harness 实例。桌面端关闭窗口后可能仍在托盘运行，请从托盘退出后再切换。两端默认共用 Asterism 的 SQLite 和本地 Chroma 目录，避免两个服务同时操作索引。
2. 在资源管理器双击仓库根目录的 [Asterism.cmd](../Asterism.cmd)。启动器会构建桌面面板，DSH 插件负责启动现有 Python 后端。首次使用按官方客户端提示进入主界面。桌面端的账号、偏好和会话与 Web 版分开。
3. 点左上角「编辑」右侧的星系标志 Asterism。从「浏览记忆库」切换 Chat、项目、自建库或 Me。双击左侧 Knowledge 星系打开文档检索。全屏或 Web 模式下，入口在右下方星形按钮上方。
4. 桌面版支持按单条消息选事件库。如需要求 Agent 只使用 Knowledge 文档，请完全退出桌面端再运行 `pwsh -NoProfile -File D:\computer\MemoryHub\experiments\dsh-local\start-dsh.ps1 -SessionLibraries`。

## 工作区与项目库

误分到 Chat 的事件可在事件详情点「移动到其他库」或「封存并移动」，选择项目库或自建库后确认。会话绑定和自动分类规则不变。详见[归档纠正与原文回查](MemoryHub_DSH归档纠正.md)。

2026-12-15 起，DSH 在工作区首次创建普通会话时，Asterism 按实际目录查找默认项目库，找不到就用工作区标题建库。同目录后续会话复用这个库。已有项目库沿用原名。目录不同的同名工作区分别建库。移除工作区不会删除库，重新添加同一路径仍会找到原库。

桌面端点击会话标题下方左上角的小星系图标，可为当前会话新建独立库、选择兼容的已有库，或恢复工作区默认库。打开面板时会重新检查绑定状态。选中当前库会显示「当前已绑定」，选择其他库后才能确认。改绑不搬迁过去的事件，也不改变其他会话。首次打开未绑定的普通旧会话时，插件按目录补上绑定，保留已选库，不导入历史对话。DSH 有时会复用当前空白会话，此时会保留已有选择。子会话不自动建库。

本地服务暂时不可用时，会话入口会自动重试。若仍无法连接，可根据输入框上方的具体提示处理后点「重试」。目录已失效时，先恢复原目录或在 DSH 中重新选择有效工作区。插件不会根据相同目录名猜测新的归属。

首次项目归档后，该会话的项目库绑定锁定。需要切换时请新建会话，在首次发送前选好库。星图中可以看到刚创建的空库。要验证复用，可在同一工作区新建两次会话，并在 Asterism 的库列表中查看项目库数量。

### 库详情与重命名

从托盘退出并重新启动 Asterism。在星系总览的右侧时间线，选择一个记忆库，点下拉框旁的「库详情」。点「返回时间线」回到原来的筛选结果。在库内三维图中可以先点飞船返回总览。

- **库统计**覆盖当前库的所有事件，包含已退出使用的事件。进行中和已封存按阶段统计，已退出使用可与两者重叠。已归档轮次按有效收据计算，一个轮次通常包含多条原文记录。
- **内容估算**统计 SQLite 保存的工作摘要、封存摘要、原始事件和来源头的字节数。不计索引、数据库文件开销或 DSH 日志。将鼠标悬停在说明文字上可以查看字节数。
- **关联会话**每页 10 条。当前绑定说明该会话现在绑定到这个库。历史来源说明这个库有它的原文，当前没有绑定，例如由项目会话归入 Chat 的闲聊。能核实本机来源时可点「打开」。会话标题取自已加载的 DSH 标题信息，取不到时显示会话 ID。其他配置下的会话也可能显示为本机不可用。
- **重命名**仅用于项目库和自建库，Chat 保留系统名称。先核对名称下方的类型和 ID 前八位，再点「重命名」和「保存」。可以取消。改名不会改动工作区目录、默认库、事件、原文、会话绑定或索引。若旧名称与数据库不符，界面会提示冲突并重新读取，用户核对后可以再次编辑。

#### L1 实现与验证

库名原来只能在创建时设置。新增 `PATCH /libraries/{library_id}`，在 SQLite 写事务内检查原名称，再更新显示名。采集器使用项目的 `updated_at` 检查录制配置，改名保留该字段，避免正在分析的轮次因版本变化被拒绝。统计继续使用 DSH A 交付的只读接口，管理面板只接收计数和会话元信息。无数据库结构变更或新增依赖。

下表插件路径相对 `experiments/dsh-local/plugins/`。

| 文件 | 改动 |
| --- | --- |
| `backend/app/schemas/libraries.py`、`backend/app/services/engineering.py`、`backend/app/api/libraries.py` | 增加改名参数、并发校验与接口，按 ID 隔离同名库。 |
| `service-bridge/src/index.ts`、`service-bridge/src/session-libraries.ts` | 接入统计、原生会话可用性和改名，筛除正文及工作区路径。 |
| `service-bridge/src/client.ts`、新增 `service-bridge/src/library-overview-client.ts` | 右侧面板显示库详情、会话分页和改名表单。 |
| `service-bridge/src/workspace-binding-client.ts`、`service-bridge/src/prompt-send-client.ts`、`service-bridge/src/session-library-client.ts` | 修改名称后按库 ID 刷新桌面和 Web 已打开的选库控件。 |
| `service-bridge/scripts/build-client.mjs`、`service-bridge/lib/client.js`、`desktop-library/lib/client.js` | 构建两端的管理面板。 |
| 新增 `backend/tests/test_library_rename.py`、`service-bridge/test/library-overview.test.mjs`，修改 `turn-capture/test/processor.test.mjs` | 覆盖同名、旧名称冲突、重开 SQLite、工作区复用、只读统计、原文不变和分析期间改名。 |

在隔离的官方桌面宿主和临时 SQLite 中使用模拟模型，验证了 Chat 的历史来源、项目的当前绑定、重命名取消与保存、返回时间线查看原事件及打开关联会话。模拟另一页面抢先改名后，旧提交被阻止，详情和选库菜单同步显示最新名称。测试没有更改正式库。

本轮 204 项自动化测试通过，包括后端 52 项、采集与分析 52 项、桌面与服务桥接 100 项。

### 删除记忆库和补录历史会话

完全退出托盘中的 DSH，重新启动 Asterism。进入星系总览 → 右侧时间线 → 选择记忆库 → 库详情。下列两个入口仅在桌面端提供。

**补录历史会话**

1. 先选择要写入的项目库、自建库或 Chat，再点「补录历史会话」。从本机列表选择一个会话，核对工作区和会话 ID。补录可以跨项目，请留意目标库的访问范围。
2. 点「预览补录」。查看可写、已归档、已删除、冲突、待处理、排除和缺少模型或超限等计数。未结束轮次、继承的父会话前缀、无用户输入和受保护的 Me、Knowledge 轮次不补录。工作区目录不可用或来源无法核实时不能写入。预览不调用模型。
3. 点「确认补录」才会将每轮的分析材料交给原会话记录的模型，可能产生费用。预览只估算材料字节数和本次逻辑调用次数，具体账单取决于模型、输出及计价方式。长工具结果或过长文本可缩减分析副本，保留完整原文。每个完整轮次成为一个独立、已封存事件，保留原始发生时间并写入检索信息。后续新消息继续按现有绑定和意图归档。
4. 可点「本轮后停止」。遇到故障或窗口关闭，请重新预览，已提交的轮次不重复写。模型已处理但尚未写入时，重试可能再次计费。已删除的来源只保留用于防止重复写入的位置记录。

**删除记忆库**

1. 限项目库和自建库。点「删除记忆库」查看影响，核对库名、ID、事件和原文数量。进行中、已封存以及已退出使用的事件都在删除范围内。仅希望暂时不检索时，可对单个事件执行「退出使用」。
2. 仍有会话绑定时必须手动选一个兼容库，所有这些会话之后的项目归档都交给它。没有兼容库时，可先在尚未归档的新会话选库菜单创建独立库。正在归档、等待重试、无法核实原生会话进度或存在历史维护审计依赖时，先处理阻塞，不能强制删除。
3. 输入完整库名，点「确认永久删除」。取消不会改动库。旧事件不迁移，其他库内的事件和原生 DSH 会话保留。SQLite 事务完成后原库退出检索，Chroma 精确清理在后台执行，孤儿扫描继续兜底。若删除了工作区默认库，该工作区今后新建普通会话时仍按目录规则建库。

测试建议使用临时库。先预览、取消，再确认删除。重新打开原会话，检查选库菜单和下一轮归档去向。请勿使用需要保留的库测试永久删除。

### 临时查其他库和 Me 权限

- **只查一次其他库**。先在 DSH 输入框写普通文本，再点击小星系图标 → 选择本次搜索库 → 选 Chat、项目库或自建库 → 按所选库发送。只限定该消息的记忆检索，不改变会话绑定、原生历史或 DSH 自带工具。直接回车仍用普通发送。已锁定的会话也可以单次选库。
- **查个人记忆**。在小星系菜单中点击「允许本会话查询 Me」。默认关闭，可随时撤销。已返回的内容仍保留在 DSH 历史中。单次指定其他库时不能同时查询 Me。
- **提出个人记忆建议**。普通发送「记忆建议：我喜欢简短回答」。Agent 可以提交待确认建议。进入 Asterism → Me 审阅后决定是否保存，也可打开来源会话。同一 SQLite 中来自另一个 DSH 配置的会话可能无法在当前客户端打开。

### 选库改动和验证记录

| 文件（插件路径相对 `experiments/dsh-local/plugins/`） | 修改原因和效果 |
| --- | --- |
| `backend/app/api/libraries.py`、`backend/tests/test_session_library_bindings.py` | 新增只读绑定选项查询，按现有写入规则检查项目归档锁和目录，测试跨目录过滤和归档前后状态。 |
| `service-bridge/src/workspace-binding-client.ts`、`service-bridge/src/client.ts` | 将输入框上方的旧控件移到会话左上角。通过宿主浮层避开输入区变换，增加保存中、成功、冲突和锁定反馈。 |
| `service-bridge/src/session-libraries.ts`、`service-bridge/src/index.ts`、`service-bridge/test/workspace-binding.test.mjs` | 提供脱敏选项、Me 授权和单次事件库授权。拒绝桌面 Knowledge 单次授权并测试边界。 |
| `service-bridge/src/session-library-client.ts`、新增 `service-bridge/src/prompt-send-client.ts`、`service-bridge/scripts/build-client.mjs` | 两端复用已有单次发送逻辑，桌面端只展示事件库。 |
| `service-bridge/src/me-client.ts`、`desktop-library/index.mjs`、`desktop-library/test/desktop-library.test.mjs`、`memory-tools/src/index.ts` | 桌面端开放来源跳转、授权查询和待审建议，沿用执行时权限检查。 |

在官方桌面 Host 的隔离配置中，用临时 SQLite、模拟模型和浏览器渲染的桌面界面验证了新建独立库、恢复默认库、首轮后图标定位、锁定提示和单次查询 Chat。该轮工具结果属于 Chat，项目归档仍属于原库。另测 Me 未授权、授权后可读、撤销后拒绝、建议待审及从另一会话返回来源。没有写入用户的正式库或调用付费模型。

## 桌面会话归档与回查

2026-12-15 起，普通会话完成绑定后，新收到的完整用户轮次按会话独立归档。首次启用跳过已有历史。回答前用当前会话模型判断普通消息的意图，闲聊允许额外查询 Chat，并归档到 Chat。意图不明确时沿用当前项目库。回答结束后用该轮模型生成事件摘要、关键词和别名。通常每轮增加一次意图判断和一次摘要请求，按当前服务的计费规则消耗额度。

### 手动封存事件

从托盘完全退出桌面端，再用 Asterism 启动。普通对话写入后，可通过两个入口主动结束事件。

1. 在会话标题下方打开小星系图标，查看「会话归档」。最近写入时间和日志位置来自该会话的归档收据。核对库名和事件标题，例如闲聊可能位于 Chat。点击「封存事件」再点「确认封存」。
2. 或进入 Asterism，在时间线中打开进行中的事件，点击「封存事件」并确认。点击「取消」不会写入。

「本轮已写入」表示本次对话已经保存，同一事件仍可继续积累轮次。封存时直接使用已有工作摘要，不调用模型。封存摘要只读，下一轮会新建事件，即使话题相同。Agent 可在允许的库中立即使用关键词检索。向量索引另行显示待建、完成、失败或暂无任务。Chat 当前没有事件向量索引。

如果同一会话仍在回答、分析或等待重试，请先完成该轮处理。若打开确认框后事件已有新内容，请重新核对。来源会话无法验证、当前桌面配置没有对应的采集器、或事件已脱离会话时无法手动封存。已移动到未绑定库的记录不会通过会话菜单暴露，需到目标库查看。

#### 实现和验证

原有归档规划根据下一轮意图决定目标库。新增的进度查询根据已写入的收据定位最近事件，避免遗漏 Chat。原封存接口按事件 ID 校验，桌面额外提交更新时间，服务端在写事务中复核。同一事件新增轮次也会使旧确认失效。

| 文件 | 改动 |
| --- | --- |
| `backend/app/schemas/turns.py`、`backend/app/services/turns.py`、`backend/app/api/libraries.py` | 增加只读进度和封存版本校验，复用 SQLite 收据、工作摘要和索引任务。旧客户端仍可按原接口提交。 |
| `plugins/turn-capture/src/session-capture.ts` | 在原采集器检查会话来源、未完成轮次与暂存，提交期间仅暂停该会话的采集扫描。 |
| `plugins/desktop-library/index.mjs`、`plugins/desktop-library/archive-control.mjs` | 增加桌面管理入口，核对库、会话和事件，隐藏原文与工作摘要。 |
| `plugins/service-bridge/src/event-detail-client.ts`、`plugins/service-bridge/src/workspace-binding-client.ts` | 两个入口共用确认组件。重建 `plugins/desktop-library/lib/client.js` 和 `plugins/service-bridge/lib/client.js`，仅桌面启用。 |
| `backend/tests/test_archive_progress.py`、`plugins/turn-capture/test/processor.test.mjs` | 验证 Chat 切换项目、跨库隔离、重复提交、旧版本、未结束轮次、关键词检索、向量任务和下轮新建。 |

表内 `plugins/` 路径相对 `experiments/dsh-local/`。在官方桌面宿主的临时配置、临时 SQLite 和模拟模型上，用无界面浏览器验证了在会话菜单取消后重新确认封存 Chat 事件，接着在同一会话发送工程问题，从项目时间线封存新事件并看到正式摘要。未使用正式会话或付费 API。

### 归档失败怎么办

2026-12-16 起，打开普通会话，点击标题下方左上角的星系图标，在「会话归档」查看受阻轮次、日志位置和后面等待的轮数。打开菜单时每两秒更新一次。日志位置是 DSH 的事件序号。显示「本轮已写入」时，事件仍可能进行中。重启后会重读待处理记录，已完成的历史以时间线为准。

| 当前情况 | 可用操作与影响 |
| --- | --- |
| 模型失败、返回格式无效、上次分析中断或原事件变化 | 点「重新分析」，核对费用提示后点「确认重试」。先核对收据和最新状态，必要时调用该轮记录的模型。恢复后按顺序处理等待轮次，可能有后续正常的摘要费用。 |
| 输入过长 | 超过 48,000 字节时自动优先省略分析副本中的大段工具输出或参数，保留调用标识和失败状态。仍超限时可选「精简并重试」。确认后只截短分析副本里的长消息，保留首尾并标出省略位置。摘要可能漏掉中段细节，事件原文保留完整。若仍超限则暂停，等待人工核对。 |
| 写入失败或回包丢失 | 自动核对收据，也可点「立即核对」。有收据时清理暂存，已删除的轮次不会恢复。没有收据时复用缓存的分析结果补写。 |
| 收据归属冲突、暂存损坏、缺少记录的模型或服务拒绝数据 | 查看提示并核对来源库、绑定及原始记录。保留桌面配置目录下的 `asterism-capture`，其中可能含对话原文。不要通过删除暂存跳过失败轮次。 |

### 重试实现与验证

以下路径相对 `experiments/dsh-local/plugins/`。新增 `turn-capture/src/recovery.ts` 管理进程内的单次重试许可。原先只能停机处理的失败标记，现在由 `turn-capture/src/processor.ts` 和 `turn-capture/src/session-capture.ts` 通过原有采集器串行处理。失败类别随暂存保存，许可不会跨重启生效。`turn-analysis/src/index.ts` 增加用户确认后的精简逻辑。未改变数据库结构、意图识别与 DSH 原生程序。

`desktop-library/index.mjs` 注册新增的 `desktop-library/archive-control.mjs`。状态和重试请求均先复核原生会话和当前绑定，重试接口只接受一次性标识。`service-bridge/src/workspace-binding-client.ts` 在选库面板展示状态与操作。重新生成了 `desktop-library/lib/client.js` 和 `service-bridge/lib/client.js`，交互入口仅在桌面启用。

在仓库根目录运行专项测试，每条命令单独执行。

`node --test experiments/dsh-local/plugins/turn-analysis/test/analysis.test.mjs experiments/dsh-local/plugins/turn-capture/test/processor.test.mjs experiments/dsh-local/plugins/desktop-library/test/archive-control.test.mjs`

测试使用临时 SQLite 和模拟模型。第一轮失败、第二轮等待，重启采集器后旧许可失效，并发重试只有一次被接受。模型处理的轮次依次为 1、1、2，两个已接受收据都指向同一事件。另测会话隔离、丢失回包、删除后重试、跨库收据冲突及精简后从数据库回读全文。隔离桌面宿主中验证了真实状态读取，界面超限、取消、确认及写入完成使用模拟响应。未调用付费模型，也未处理用户实际积压的记录。

### 事件回查

时间线可查看进行中事件。话题切换或手动结束后，Agent 可用 `memory_search` 搜索有效的封存事件，再用 `memory_read` 回读原始对话。桌面 Host 0.3 的工具注册不执行 Web 版的激活回调，插件改在 `agent/pre-step` 判断意图，并在实际读写时核对会话、目录和库。

隔离验收使用官方 0.3.0-rc.1 Host、临时数据库和模拟模型，先切换独立库，再依次发送项目、闲聊、项目三轮。确认第一轮和第二轮分别在独立库和 Chat 封存，第三轮在独立库进行中，搜索与回读得到第一轮原文。追加第四轮闲聊后，同一搜索词能同时查到独立库与 Chat 的封存记录。四轮均归档，回查工具的连续步骤没有重复触发分类。此测试验证路由和存取，不评估线上模型的判断准确率。

### 本次修改清单

以下源码路径相对 `experiments/dsh-local/`。没有新增依赖、删除源码或修改数据库结构。

| 文件 | 变化与原因 |
| --- | --- |
| `plugins/desktop-library/index.mjs`、`plugins/service-bridge/src/index.ts` | 从纯管理改为复用本地归档和事件工具，保留单次授权路由限制。 |
| `plugins/memory-tools/src/index.ts` | 增加桌面回答前分类和两项只读事件工具，适配不同的工具注册接口。 |
| `plugins/service-bridge/src/session-libraries.ts`、`plugins/turn-capture/src/session-capture.ts` | 绑定成功通知携带库 ID，切库后更新采集目标，分开保留各库处理位置。 |
| `plugins/turn-analysis/src/index.ts` | 桌面长轮次分析先精简工具内容，减少大段输出阻塞归档的情况。 |
| `plugins/service-bridge/src/client.ts`、`plugins/service-bridge/src/workspace-binding-client.ts`、`start-desktop.ps1` | 移除旧的纯管理提示，说明首次项目归档后的改绑限制。 |
| `plugins/desktop-library/test/desktop-library.test.mjs`、`plugins/turn-capture/test/capture.test.mjs`、`plugins/turn-analysis/test/analysis.test.mjs` | 新增桌面分类、切库和大工具输出回归。 |
| `README.md`、本文 | 更新启动、费用和功能边界。 |

## 星系总览与单库视图

点击 DSH 侧栏的「新会话」、工作区内的会话或工作区新建会话按钮，会收起 Asterism 并回到 DSH。即使点的是当前会话也会返回。收起整个管理页会结束本页临时检索记录。

点「Asterism」后，管理页铺满 DSH 顶栏下方、侧栏右侧的区域。多库模式默认左侧显示星系总览，右侧显示 Chat 时间线。点击中心黑洞查看 Me，点击外围星系或使用右侧下拉框切换 Chat、项目库或自建库。总览只读取库目录，装饰粒子不代表记录数量。宽屏每页最多显示六个外围库，小窗口每页四个。切换管理视图不会改变对话选库或扩大搜索范围。

![星系总览与 Chat 时间线，隔离测试中的示例数据](assets/asterism-2026-12-15/overview.png)

点右上角「收起星图」让时间线占满主区域，「展开星图」可恢复双栏。时间线标题右侧有刷新和筛选按钮，收起星图会保留当前库和筛选条件。总览和库内图共用分栏比例，右栏宽度为主区域的 38%，限制在 364–520 像素。主区域宽度不超过 770 像素时改为上图下表。两侧共用同一张星空背景。关闭管理页后再打开，恢复默认总览。

双击星系或用键盘聚焦后按 Enter，从选中位置播放约 0.92 秒的跃迁。事件库与 Me 进入当前页的三维图，点左侧星图右上角的飞船「星系总览」跃迁返回。单击 Knowledge 不会改变右侧内容，双击进入独立的整页检索，点「文档管理」左侧的飞船返回之前的库。开启系统的减少动态效果时跳过跃迁。

总览黑洞代表 Me。单库星图中心是一颗小行星，云带缓慢自转，粒子绕行时会被球体遮挡。它只提供活跃度距离的参照，不会增加记录。点击「暂停动画」可静止画面选点和缩放。关闭星图或切换到后台会停止绘制。

![库内行星和演示节点](assets/asterism-2026-12-15/atlas.png)

[查看飞船返航动画](assets/asterism-2026-12-15/return.mp4)

## Knowledge 文档问答与检索

2026-12-16 起，桌面版双击 Knowledge 默认进入「文档问答」。输入问题，按回车或点箭头提交。正常一轮有两次 DSH 默认模型调用，可能产生费用。第一次生成检索词，插件在当前资料范围内按关键词和可用的本地向量排序，再读取候选文档中最多三个推荐片段。第二次根据问题和片段回答。只有问题、最近至多三轮的问题与检索词、范围信息和选出的证据会进入问答流程。模型没有普通会话、文件、终端、网页或其他库的工具权限。无需先创建 DSH 会话。

点击回答中的编号或文件名可打开所引用修订的原文。没有足够依据时，模型补充单独标记为“未经当前文档验证”。每次追问都重新检索。对版本敏感时建议在「版本」明确指定产品和版本，尤其是“上一版”这类相对说法。「停止生成」保留输入并忽略迟到的结果，已发送的请求仍可能计费。「清空问答」清除面板中的对话和筛选，切库、关闭或成功变更文档也会清除对话。

点击「仅检索」可直接查原文，不调用问答模型。默认双层检索先列候选，再由用户打开推荐片段。上方的「文档管理」「按引用打开」「＋ 导入文档」可查看和维护文档、定位出处、导入文件。再点同一按钮返回。问答和检索结果分别保存在当前页面。

需要直接查片段时，已知函数名或配置键可选「关键词」，只记得大意可选「向量」。后者需要索引可用。两者互斥，切换时会重查最近一次提交的问题。再点一次选中的按钮可恢复双层检索，并保留已提交的版本条件。「清除搜索」会重置检索方式和版本条件。「版本」能与三种方式配合使用，产品和版本要同时填写，例如 `postgresql` 和 `17`。都留空即可取消限制。

点击「＋ 导入文档」，原有输入区旋转收拢，黑洞中央显示文件选择和导入控件。可同时拖入或选择多份 PDF、UTF-8 TXT 或 Markdown 文件，每份最大 16 MiB。点击文件可逐份核对版本，点「导入」才会依次提交。失败后只保留未成功的文件。替换已存文档限一份。PDF 中无法提取文字的页面会以图片发送给 DeepSeek。点击「收起导入」或按 Esc 可在提交前取消，保留原搜索草稿。系统开启减少动态效果时跳过过渡。

[预览导入与收起动画](assets/asterism-2026-12-15/knowledge-import.mp4)

![Knowledge 文档导入](assets/asterism-2026-12-15/knowledge-import.png)

![在临时笔记中检索并查看出处](assets/asterism-2026-12-14/knowledge-results.png)

背景星光、吸积盘和星系绘制见 `plugins/service-bridge/src/stellar-scene.ts`。星系缓慢移动，各自的旋臂、粒子和黑洞的吸积盘按不同速度流动。使用 Canvas 做视觉近似，不用于物理模拟。单库图的相机、缩放与选点在 `src/memory-graph-client.ts` 中维护。没有引入跨库正文聚合或新增持久化数据。

## 体验示例星图

打开 Asterism 后在顶部工具栏点「示例星图」。可以拖动旋转、滚轮缩放、选择节点和标记保留。24 条示例只存在于前端，退出示例后重置，不写入真实记忆库，也不会被搜索工具召回。**返回真实记忆库后的管理操作会保存。**

星点与行星之间的线表示到中心的距离。保留的节点带金色环，优先靠近中心。背景彗星约每 15 至 20 秒出现一次，系统启用减少动态效果时隐藏。

星星平时位于右下角，打开管理页后移至右上角。点亮表示最近一次健康检查成功。点星星可查看状态和检查时间。受管服务启动最多等待 60 秒。如果启动失败、超时或进程已退出，点「重试连接」会等旧进程关闭后再启动服务。已有服务运行时只检查连接。页面可见时每 30 秒复查，启动中会更快复查。

下图与[动画预览](assets/asterism-2026-12-14/asterism-orbits.mp4)展示旧版窗口中的星图动效，来自连接官方桌面 Host 的隔离渲染测试，项目库和自建库名称为演示数据。

![示例星图](assets/asterism-2026-12-14/galaxy-events.png)

以下是第一版面板，保留作对照。

![Me 面板与保留标记](assets/asterism-2026-12-14/desktop-library.png)

## 功能边界

| 功能 | 桌面预览 | 原 Web 多库版 |
| --- | --- | --- |
| 事件时间线、原文、三维图、保留标记 | 支持 | 支持 |
| Me 管理、Knowledge 文档管理 | 支持 | 支持 |
| 从 Me 跳转来源会话 | 支持 | 支持 |
| 新会话按工作区建库和绑定 | 支持 | 多库模式支持 |
| Chat 分流、自动归档、Agent 事件回查 | 支持 | 支持 |
| 按所选事件库发送、Agent 查询 Me、个人记忆建议 | 支持 | 支持 |
| 独立 Knowledge 面板问答 | 支持 | 仅检索 |
| 普通会话单次限定 Knowledge 文档工具 | 未接入 | 支持 |

官方桌面 Host 会校验插件版本。旧版 Web 插件依赖本地补丁提供的 `setStepToolPolicy`，在本次桌面版本中未找到这个接口。直接开放 Knowledge 可能导致选择文档后仍能使用文件、终端等工具。桌面插件保留管理面板内的文档查询，暂不开放 Knowledge 单次授权。

## 运行目录和复现

下列路径以 `experiments/dsh-local/` 为基准。需 Windows x64、系统自带的 Windows PowerShell 5.1、Node 24.9+ 和当前仓库的 Node、Python 依赖，见 [运行说明](../experiments/dsh-local/README.md)。桌面快捷方式不依赖单独安装的 PowerShell 7。首次启动可能要等十几秒。

- 本机已将 [官方 Windows x64 下载包](https://www.deepseek.com/zh/download/) 解压到 `.state/desktop-check/official/`，保留完整运行目录约 1.10 GiB。此目录不随源码分发。安装包签名验证通过，SHA-256 为 `E0E8F12F07121EA5205A31AE396BB527F26D1F6792480DCDACA32029B766FF14`。官方下载内容以后可能变化。
- 另一台机器可使用同一构建的完整官方安装目录，例如 `powershell.exe -NoProfile -File .\experiments\dsh-local\start-desktop.ps1 -Executable "D:\Apps\DeepSeek Harness\DeepSeek Harness.exe"`。启动器核对 EXE 和 resources/app.asar 的指纹。版本更新后若不匹配，会在修改配置前停止。
- 桌面专用配置为 `.state/asterism-desktop/profiles/desktop/cordis.patch.yml`，浏览器数据在 `.state/asterism-desktop/browser-data/`。首次创建插件条目，以后只校验。官方客户端会重新序列化 YAML 并添加设置。条目重复、禁用、缺失或路径改变时保留原文件，检查路径后再重试。不要删除账号或配置目录。
- 在仓库根目录运行 `.\Asterism.cmd -PrepareOnly` 可以检查构建与配置但不打开窗口。首次检查会初始化专用配置。快捷方式使用正常窗口显示，以便启动失败时查看错误提示。

## 变更和验证

- 新增根目录 `Asterism.cmd`、`start-desktop.ps1`、`plugins/desktop-library/` 下的 `package.json`、`index.mjs`、`profile.mjs`、`.gitignore` 和 `test/desktop-library.test.mjs`。独立声明桌面版本，构建文件不进仓库。
- 将 `start-dsh.ps1` 原有的本地模型与依赖路径查找移到 `scripts/local-vector-environment.ps1`，两个启动入口复用缓存。
- `plugins/service-bridge/scripts/build-client.mjs` 新增桌面构建目标。原 Web 构建保留会话入口。其 `src/index.ts`、`src/client.ts` 和 `src/me-client.ts` 在桌面模式下排除会话路由、发送组件和来源跳转。
- 更新本地运行 README，新增本说明和 `docs/assets/asterism-2026-12-14/desktop-library.png`。未删除源码。
- 在仓库根目录运行 `node --test experiments/dsh-local/plugins/desktop-library/test/desktop-library.test.mjs`，3 项通过。原 Web 服务桥 33 项回归通过。
- 隔离启动官方桌面 Host 后，无凭据访问被拒绝，授权后健康、库列表、时间线、Me、Knowledge 返回成功，会话路由未注册。浏览器连接这一 Host 验证库切换、三维图与标记保留，未发现页面脚本异常。单独启动 Host 时有遥测配置警告，没有阻断管理功能。
- 本机实际启动官方 Windows 窗口并确认桥接插件加载，启动脚本结束后客户端仍运行。客户端改写配置后再次预检通过且配置指纹不变。原生窗口检查时已最小化，未在该窗口内完成账号和交互验收。隔离测试中相邻编号的节点靠得较近，布局优化另行处理。

以上为早期管理版的验收记录。2026-12-15 在官方桌面 Host 的隔离配置中验证了原生工作区会话、库名显示、新建独立库和星图目录。旧版纯 UUID 和 DSH 原生 `session-<uuid>` 分开保存。SQLite 既有文本列可以保存完整标识，无需重建数据库。

## 更新检查时弹出 EPIPE

旧启动器让桌面进程继承终端输出。输出管道关闭后，更新器调用 `console.info` 仍会写入该管道。在官方程序的 Node 模式下，主动关闭读取端后延迟写入可以复现 `EPIPE`。

`start-desktop.ps1` 通过 `plugins/desktop-library/launch.mjs` 独立启动客户端，标准输入、输出和错误均指向空设备。客户端的控制台日志不显示或另存，避免在文件中留下本地访问凭据。重复启动时，若新进程在 3.5 秒内正常退出，启动器会核对同一配置下是否有响应中的窗口。窗口存在只说明桌面端在运行，后端状态仍以星星的连接检查为准。更新插件后，请从托盘完全退出再启动。

在仓库根目录运行 `node --test experiments/dsh-local/plugins/desktop-library/test/*.test.mjs`。新增的 `test/launch.test.mjs` 验证启动器及其管道关闭后仍能写日志，以及提前退出能上报错误。本机用官方程序的 Node 模式运行这两项测试，与原有三项共 5 项通过。此测试未触发在线更新。
