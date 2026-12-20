# DSH 会话项目库绑定

## 2026-12-15 工作区默认库更新

DSH 可能复用空白会话，也可能创建一个新的 `session-<uuid>`。插件同时识别这种原生 ID 和旧的 UUID，保留原样，避免两者误认成同一会话。浏览器不能指定工作目录。新绑定用 Host 会话头中的实际目录，按 SQLite 已有的工作区唯一路径匹配。工作区名称只用于首次建库时显示。移除工作区不会删除原库。目录重命名或移动后，新的实际路径会按新工作区处理。

桌面端可明确指定当前会话的其他兼容库或独立库。改绑时核对当前绑定，冲突或已有归档流则停止，防止旧页面覆盖绑定或让已归档会话跨库。单次搜索许可仍独立，桌面端不提供 Agent 工具。Web 多库版由现有采集器处理新对话，不补录过去轮次。

### 本次文件变更

| 文件 | 变更原因 |
| --- | --- |
| `backend/app/schemas/libraries.py`、`backend/app/services/engineering.py` | 在原有显式建库和选库之外增加按工作区自动绑定，手动改绑时检查旧库 ID。 |
| `backend/app/api/{libraries,knowledge,me}.py`、`backend/app/models/{engineering,me}.py` | 会话标识支持原生前缀，库和请求仍用 UUID。更新文本长度声明，已有 SQLite 数据无需搬迁。 |
| `experiments/dsh-local/plugins/prompt-library-id.mjs`、`service-bridge/src/{index,session-libraries,me}.ts` | 从 Host 监听会话创建，按原生会话头解析目录和工作区名称，保留桌面端授权边界。下文插件路径以同一 plugins 目录为基准。 |
| `service-bridge/src/workspace-binding-client.ts`（新增）、`service-bridge/src/{client,session-library-client}.ts`、`service-bridge/scripts/build-client.mjs` | 显示绑定、切换当前桌面会话的库，Web 启动器默认选择工作区库，刷新时重新读库列表。 |
| `memory-tools/src/client.ts`、`turn-capture/src/session-capture.ts` | Web 侧按完整会话 ID 回查和采集，保留首次绑定期间的首轮起点。 |
| `backend/tests/test_session_library_bindings.py`、`desktop-library/test/desktop-library.test.mjs`、`service-bridge/test/managed-backend.test.mjs`、`memory-tools/test/tools.test.mjs`、`turn-capture/test/capture.test.mjs` | 覆盖并发首次建库、跨目录隔离、原生 ID、手动改绑、权限和首轮时序。 |
| 本文、`docs/Asterism_DSH桌面端适配_2026-12-14.md`、`experiments/dsh-local/README.md` | 更新两个入口的用法与限制。 |

没有删除源码。构建会更新两个插件的 `lib/client.js`。未修改 DSH 官方安装文件，未新增依赖或数据表。

## What Changed

启用 `-SessionLibraries` 后，Web 版 DSH 的原生新会话会按工作区目录建立或复用默认项目库。「新建记忆会话」也默认复用工作区库，允许另选独立库或已有库。通过该入口创建时，SQLite 确认绑定后才打开该会话。输入区上方会显示项目库名称。重新打开时从持久绑定恢复。

新库和绑定在同一个 SQLite 事务内写入。同一会话使用相同选择重试会返回已有绑定，冲突选择会得到 409。Host 使用 DSH 的实时或已落盘会话头确认工作目录，浏览器只提交库选择。浏览器入口使用 DSH 已登录的 owner 路由。

## Files Changed

| 范围 | 修改和原因 |
| --- | --- |
| `backend/app/models/{engineering,__init__}.py` | 新增会话、库 ID 和工作区的持久绑定表。 |
| `backend/app/{schemas,api}/libraries.py`、`backend/app/main.py` | 新增绑定读取、提交及校验接口。 |
| `backend/app/{repositories,services}/engineering.py` | 复用现有事务，在并发和重试中保持一个会话只有一个绑定。 |
| `experiments/dsh-local/plugins/service-bridge/src/{index,session-libraries}.ts` | 通过已认证 Host 代理读取库目录，并从原生会话取得工作目录。 |
| `experiments/dsh-local/plugins/service-bridge/src/{client,session-library-client}.ts`、`package.json`、`scripts/build-client.mjs` | 加入 React 选库入口和输入区绑定标签，调用 DSH 的创建与打开会话能力。 |
| `experiments/dsh-local/start-dsh.ps1` | 增加 `-SessionLibraries`，单独启用时由 DSH 自动启动本地服务。 |
| `backend/tests/test_session_library_bindings.py`、`experiments/dsh-local/plugins/service-bridge/test/{host-bridge,managed-backend}.test.mjs` | 验证绑定事务、旧 UI 入口、真实 Host 及重启恢复。 |
| 本文及开发路线 | 记录用法、验收与后续边界。 |

## Why

先建立可见且可恢复的会话绑定。后续单次 Query 的搜索范围、归档目标和意图判断可以使用这份绑定作为明确的默认值。

## How to Test

在已安装仓库依赖的 Windows 环境启动 DSH：

```powershell
pwsh -NoProfile -File D:\computer\MemoryHub\experiments\dsh-local\start-dsh.ps1 -Port 3081 -SessionLibraries
```

在同一工作区通过原生入口和「新建记忆会话」分别创建会话。默认库应相同。再选「新建独立库」并填写名称，确认新会话显示独立库名。

隔离验收通过：Host 桥接 21 项；真实 Chrome 创建新库、第二个会话复用同一库及刷新恢复；真实 Host 重启后读取同一临时 SQLite 的两个原绑定。

## Known Limitations

- 普通会话的自动绑定异步进行。启动时不扫描旧会话建库。打开旧会话时，确认会话和目录有效且尚未绑定后，补建或复用工作区默认库。已有手动绑定保持不变。桌面版手动改绑及功能边界见[桌面端说明](Asterism_DSH桌面端适配_2026-12-14.md)。
- DSH 创建空白会话后，若绑定请求失败，面板保留本次会话 ID 供重试。关闭面板可留下一个普通空白会话。
- 按绑定库搜索与回读已在后续任务接入，见 [会话库搜索](MemoryHub_DSH会话库搜索与回读.md)。单次 Query 的范围覆盖与归档仍待接入。

## Architecture Impact

使用现有 SQLite 增加一张关联表，利用 DSH 原生会话和 React 扩展点交付用户入口。

## Suggested Next Smallest Step

把绑定作为 Agent 记忆工具的会话默认范围，先验证已有工程库的搜索与凭 ID 回读，再加入单次 Query 覆盖。
