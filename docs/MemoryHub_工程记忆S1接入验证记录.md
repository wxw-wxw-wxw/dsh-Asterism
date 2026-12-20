# 工程记忆 S1 接入验证记录

日期：2026-11-06。项目正式阶段仍为 Phase 1。用户已授权常规实现继续推进，重要设计共同决定。

## What Changed

### EM-001：真实轮次

在原生接口确认全部会话空闲后，启用只读 Probe。以用户已配置的 `deepseek-account / deepseek-flash` 默认路由，在新建专用会话 `MemoryHub EM-001 验收` 中发送一次固定短回复请求，收到 `MEMORYHUB_PROBE_OK`。

Probe 恰好记录一次轮次：1 条人工输入、4 条原生注入、1 个模型步骤、1 条助手消息、0 次工具调用，结束原因 completed，来源 seq 5—19。未向既有用户对话发送测试内容，也未更改默认模型。

辅助脚本为 `experiments/dsh-local/scripts/verify-live-turn.mjs`。本地结果仅保存验收元信息，位于被忽略的 `.state/live-probe-check.json`。这个脚本是真实模型调用入口，不应反复运行来查看已有结果。

### EM-002：Client / Host / Backend

新增独立健康桥接插件。原生 Connection 的认证精确路由代理已有 FastAPI `/health`；Client 在原生 overlay 提供一个连接检查区域，复用宿主 React。构建与打包仅覆盖当前一个文件，没有新增依赖。

当前实际实例验证：DSH `127.0.0.1:3080` 与 FastAPI `127.0.0.1:8000` 均运行，认证代理返回 `connected: true`，未登录请求返回 401，启动图包含浏览器模块。

### EM-003：安全历史替换原语

五项虚构消息实验验证：先写独立副本并回读，再原子替换旧 surface；旧原文退出有效历史，项目规则和当前工作保留，原生日志和副本可回查。副本失败、工具不配对、当前轮次未结束和端点失效时不发生部分替换。

该逻辑未接入用户真实会话，不是自动 Context Resolver 或正式事件存储。

## Files Changed

本轮新增：

- `experiments/dsh-local/scripts/verify-live-turn.mjs`
- `experiments/dsh-local/plugins/service-bridge/package.json`
- `experiments/dsh-local/plugins/service-bridge/.gitignore`
- `experiments/dsh-local/plugins/service-bridge/bridge.patch.yml`
- `experiments/dsh-local/plugins/service-bridge/src/index.ts`
- `experiments/dsh-local/plugins/service-bridge/src/client.ts`
- `experiments/dsh-local/plugins/service-bridge/scripts/build-client.mjs`
- `experiments/dsh-local/plugins/service-bridge/test/bridge.test.mjs`
- `experiments/dsh-local/plugins/service-bridge/test/host-bridge.test.mjs`
- `experiments/dsh-local/plugins/service-bridge/README.md`
- `experiments/dsh-local/spikes/history-replacement.test.mjs`
- `experiments/dsh-local/spikes/README.md`
- `docs/decisions/0001-engineering-event-source-copy.md`
- `docs/MemoryHub_工程记忆最小数据模型_讨论稿.md`
- 本验证记录。

本轮修改：

- `experiments/dsh-local/start-dsh.ps1`
- `experiments/dsh-local/README.md`
- `experiments/dsh-local/plugins/turn-probe/README.md`
- `docs/MemoryHub_工程记忆设计总览_v0.1.md`
- `docs/MemoryHub_工程记忆分阶段实施方案_v0.1.md`

没有删除文件。`.venv`、安装依赖、后台 PID / 日志、实验副本和构建产物均为忽略的运行数据，不属于正式记忆库或可提交的凭据文件。后端 Source / API / schema 未修改；启动时按既有行为初始化本地数据库。

## Why

先验证可观察的轮次来源、原生 Client 与 Host 通信、安全替换与回查，再进入正式事件存储。避免仅生成摘要却保留全部原文，也避免把注入信息当作用户话题。

重要源文件修改：启动脚本原先只有 Port / Probe，现增加可选 Bridge，先构建 Client，再把第二个 overlay 交给原生启动器。默认不加载 Bridge；没有替换现有后端或修改全局运行配置。

## How to Test

在 `D:\computer\MemoryHub\experiments\dsh-local` 中：

```powershell
node plugins/service-bridge/scripts/build-client.mjs
```

```powershell
node --test plugins/turn-probe/test/turn-probe.test.mjs plugins/turn-probe/test/host-load.test.mjs plugins/service-bridge/test/bridge.test.mjs plugins/service-bridge/test/host-bridge.test.mjs spikes/history-replacement.test.mjs
```

本组包含 19 项：Probe 六项、Host 加载一项、Bridge 六项、Bridge Host 一项、替换实验五项。各组已分别通过；不使用模型。

在 `D:\computer\MemoryHub\backend` 中运行现有测试：

```powershell
.\.venv\Scripts\python.exe -m pytest -q
```

本次结果：7 passed。安装的是仓库已经声明的依赖，测试出现 Starlette / httpx 弃用提示，未在本任务中替换依赖。

真实模型验收只有上述专用一次请求，不包含在 19 项无模型推理请求的自动测试中。浏览器已有页面可刷新观察连接检查区域；视觉绘制和点击尚未自动验收。

## Known Limitations

尚无正式 Project / Event schema、自动事件归属、摘要生成、检索工具、生产级替换、压缩交错或崩溃恢复。原生 JSON 事件与测试副本不等于正式存储设计。实验中有效历史变短，不构成完整 Token 节省或 Context Drift 改善证据。

本地插件 overlay 使用本机绝对路径；TypeScript 采用 Node 类型擦除，未增加独立编译器、静态类型检查或通用发布流程。UI 工厂已验证可发布和物化，不能据此声称完整交互已测试。

## Architecture Impact

用户已确认原文独立副本，记录为决策 0001。其余变化为 S1 接入实验，没有改写 DOCX 基线、改变正式 Phase 或放宽长期记忆治理权限。

## Suggested Next Smallest Step

EM-004：共同确定事件独立模型与最小存储契约，再实施正式持久化。
