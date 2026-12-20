# EM-001：DSH 只读轮次 Probe

日期：2026-11-06。目标运行时：DSH `0.2.2-rc.1`，Node.js `>=24.9.0`。

## 本次完成的范围

验证本地 Host 插件能够加载、卸载，并读取一个已结束的 DSH 轮次及其消息来源。它是接入实验，不是工程记忆存储或完整 Adapter。

Probe 不连接 MemoryHub 后端，不生成摘要、不写入长期 Memory、不修改 Anchor / Active Task，也不向模型注入内容。没有新增 npm 依赖。后续真实验收已在确认会话空闲后重启启用 Probe，原有模型配置继续保留；后端健康连接由独立 Bridge 实现。

## 文件与重要修改

| File Path（相对本目录） | Original Code | New Code | Reason |
| --- | --- | --- | --- |
| `src/index.ts` | 不存在 | TypeScript 只读轮次观察器 | 验证真实日志边界、来源与项目过滤 |
| `probe.patch.yml` | 不存在 | 绝对模块路径与显式工作目录的 overlay | 按 DSH 官方方式加载本地插件 |
| `package.json` | 不存在 | 本地 ESM 模块声明与运行时范围 | 让 Node 直接加载实验中的 TypeScript，不安装额外构建工具 |
| `test/turn-probe.test.mjs` | 不存在 | 使用真实 Cordis / SessionStore 的六项测试 | 检查完整轮次、来源、隔离和卸载语义 |
| `test/host-load.test.mjs` | 不存在 | 发布版 DSH CLI 的独立启动测试 | 证明实际宿主能通过 overlay 加载插件 |
| `../../start-dsh.ps1` | 仅 `Port` 参数、固定的原生启动参数 | 增加可选 `-Probe`，通过参数数组传入 overlay | 提供明确的实验启用入口；无该参数时仍按原生方式启动 |
| `../../README.md` | 只有原生部署说明 | 增加本实验入口和验证状态 | 区分原生运行、只读 Probe 和未实现的事件归档 |

## 工作方式

1. `inject = ['sessions']` 等待原生 Session 服务。
2. 只接收 `session.header.cwd` 与明确配置工作目录一致的 Session；使用实际路径核对，不按路径前缀把父目录、子目录或其他项目混进来。
3. 监听提交后的 `session/event`；从 `turn/start` 收集本轮原始事件，直到匹配的 `turn/end`。
4. 输出一条不含正文的诊断，包含 Session ID、轮次、开始/结束 seq、结束原因、步骤数、人工输入/注入消息数以及工具调用/结果数。
5. 同步发布 `memoryhub-probe/turn-read` 通知，其 `events` 包含原始事件，包括消息 ID、内容及工具配对信息，供测试或后续明确接入的消费者读取。本实验没有保存这些正文的消费者。
6. 本轮结束后清理缓冲；Session 离开或插件卸载时清理剩余缓冲，监听由 Cordis 随插件释放。

一次模型步骤的 `step/end` 不触发整轮读取。取消、失败、受阻等结束原因保持原样，不把“轮次结束”解释为“任务完成”。

加载时已经开始的轮次会跳过其不完整尾部，从下一轮开始观察；本次不补读历史，也不使用已经弃用的同步 Session 历史读取接口。

## 手动启用

先停止原先占用该端口的实例，再运行：

```powershell
pwsh -NoProfile -File D:\computer\MemoryHub\experiments\dsh-local\start-dsh.ps1 -Probe
```

此命令继续使用现有 `.state` 内的 Web 配置，额外加载本次 overlay。默认观察范围是：

```text
D:\computer\MemoryHub\experiments\dsh-local\test-workspace
```

启动终端应出现 `[memoryhub-turn-probe] loaded`。在 DSH 选择上述工作目录，发送一条简单消息；整轮结束后，终端应出现一条 `[memoryhub-turn-probe] turn-read` 诊断。首次应先使用简单回复测试；真实模型对话会产生所选模型的调用费用。

不带 `-Probe` 再启动时不会加载本插件。已经运行的实例不会因为修改脚本就自动切换；当前受管实例已经明确启用 Probe。

## 自动验证

在 `D:\computer\MemoryHub\experiments\dsh-local` 中运行：

```powershell
node --test plugins/turn-probe/test/turn-probe.test.mjs plugins/turn-probe/test/host-load.test.mjs
```

本次结果：七项通过，无模型请求。

| 场景 | 结果与证据边界 |
| --- | --- |
| 一轮两步与工具执行 | PASS：只在整轮结束读取一次，保留原始消息 ID、正文与工具调用对应关系 |
| 人工输入与注入信息 | PASS：相同 user 角色仍可按 source 区分；日志不包含测试正文 |
| 其他项目 | PASS：包含工作目录父目录在内的其他 Session 不被读取 |
| 用户取消 | PASS：记录 aborted，不误记为成功 |
| 卸载与重载 | PASS：真实 Cordis Fiber 释放后停止接收，重载无重复通知 |
| 半途加载及多 Session 交错 | PASS：跳过缺失开头的片段，独立保留各 Session 来源范围 |
| 实际 CLI 加载 | PASS：发布版 DSH 通过绝对 TypeScript 路径加载成功，Web 进入就绪状态 |

前六个测试直接使用真实 Cordis 与 SessionStore，人工构造合法事件，不调用 Agent 模型；不能把它们称为真实模型任务验收。最后一个测试使用独立随机 `DSH_HOME`、独立 Agent 目录和操作系统分配端口，启动后清理自己创建的宿主进程。CLI 测试验证加载；卸载监听语义由 Cordis 生命周期测试验证。

CLI 测试产生的配置保存在已忽略的 `.state/host-probe-*` 中；不会复用用户 Web 配置或输出测试宿主的登录参数。

## 本次发现与限制

- DSH 的一次轮次可以包含多次模型步骤、工具执行、额外注入，甚至多条排队或 steering 的人工输入。它不保证严格等于一条用户消息；后续事件归属判断不能仅凭角色是 user 就把所有内容当作新的用户话题。
- `session/event` 表示日志在运行时已经提交，不等于磁盘持久化已经完成。未来事件归档与旧原文移出之前仍须确认保存成功，必要时等待原生 flush；本实验不触发外移。
- 只读取启用之后完整观察到的轮次；不补齐历史、不做断点恢复或长期维护。
- 本实验在进行中的单轮内持有原始事件引用，没有生产级资源上限或大输出压力验收。正式采集实现时再定义这些边界。
- 项目范围来自原生 Session 创建时的 cwd；尚无 MemoryHub Project 注册、手动跨项目关联或完整 Scope 治理。
- overlay 当前按本机 `D:/computer/MemoryHub` 写绝对路径。移动仓库后需调整这两个路径。
- 直接使用 Node 的 TypeScript 类型擦除运行；没有新增编译器或完成独立静态类型检查。发布插件所需的构建和打包另行处理。
- 真实短回复验收已通过：专用会话收到指定回复，记录 1 条人工输入、4 条原生注入、1 个模型步骤和 1 次整轮结束。没有调用工具；真实多工具长任务仍待后续验收。

## 真实轮次验收

辅助脚本为 `../../scripts/verify-live-turn.mjs`，读取本次受管实例的 `.state/web.stdout.log` 进行原生登录，在独立新会话中只提交一次固定提示。它会使用当前配置的真实模型，不应为查看结果而反复运行。

本次测试会话名为 `MemoryHub EM-001 验收`。只含验收元数据的结果保存在已忽略的 `.state/live-probe-check.json`，原始对话仍由 DSH 保留。脚本不更改用户现有对话或默认模型。

## 架构影响

None。Probe 是临时只读接入验证，不改变正式 Architecture Baseline、项目 Phase 或长期记忆治理权限。健康通信已由独立 Bridge 验证；正式事件归档与生产级上下文替换仍属后续任务。

## 官方依据

- [第一个插件](https://github.com/deepseek-ai/deepseek-harness/blob/fcc0ad462172522aaf5c93a7b2e01f6b9f0b0159/docs/user/develop/basic/index.md)：apply、inject、绝对模块路径 overlay 和资源释放。
- [Session 事件](https://github.com/deepseek-ai/deepseek-harness/blob/fcc0ad462172522aaf5c93a7b2e01f6b9f0b0159/packages/core/session/src/types.ts)：turn/start、step/end、turn/end、消息来源和工具配对。
- [Agent API](https://github.com/deepseek-ai/deepseek-harness/blob/fcc0ad462172522aaf5c93a7b2e01f6b9f0b0159/packages/core/agent/README.md)：多步执行、注入和观察语义。
