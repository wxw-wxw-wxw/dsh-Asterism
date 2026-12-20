# Asterism

**给 DeepSeek Harness 用的跨会话记忆库与文档问答插件。**

「继续上次的迁移」究竟该从哪一批开始？Asterism 把项目讨论归档成事件，让 Agent 在动手前找到当时确认的批次号、回读原话，再对照当前代码。你可以限定本次搜索的库，也可以查看、纠正或删除归档。

[快速开始](#快速开始) · [桌面操作](docs/Asterism_DSH桌面端适配_2026-12-14.md) · [架构与源码](docs/README.md) · [评测与限制](evals/README.md)

![Asterism 星系总览与右侧事件时间线，使用演示数据](docs/assets/asterism-2026-12-15/overview.png)

**演示视频**　[星系漫游](docs/assets/asterism-2026-12-14/asterism-orbits.mp4) · [进入记忆库](docs/assets/asterism-2026-12-14/library-planet.mp4) · [导入文档](docs/assets/asterism-2026-12-15/knowledge-import.mp4)

## 可以做什么

| 场景 | 操作 |
| --- | --- |
| 换了会话，想接着上次的任务做 | 绑定同一项目库。Agent 可用 `memory_search` 定位已封存事件，用 `memory_read` 回读具体轮次。 |
| 一次调试被误分成闲聊 | 从 Chat 时间线核对原文，把事件迁入目标库。也可以手动封存、重试失败归档或补录旧会话。 |
| 只想查某份资料 | 双击 Knowledge，导入 Markdown、TXT 或 PDF。可直接检索，也可在桌面问答中连续追问，点引用核对原文。 |
| 管理长期信息 | 在 Me 确认个人画像。通过星图和时间线浏览事件，选择保留、退出使用或删除。星图活跃度不决定工程检索排名。 |

## 快速开始

以下命令在**仓库根目录**的 PowerShell 中逐条执行。已验证环境为 Windows x64、Python 3.13、Node.js 24.19 和 npm 11。Node.js 至少需要 24.9。

### 1. 安装本地依赖

```powershell
python -m venv backend/.venv
```

```powershell
.\backend\.venv\Scripts\python.exe -m pip install -r backend/requirements.txt
```

```powershell
npm --prefix experiments/dsh-local ci --no-audit --no-fund
```

以上为基础依赖。首次体验可先用关键词检索。向量检索还需要 FastEmbed、Chroma 和本地 BGE 模型，见[向量配置](docs/README.md#可选的本地向量检索)。

### 2. 选择一个入口

**Web 版**适合从源码试用，需要 PowerShell 7。项目锁定 DSH `0.2.2-rc.1`，多库脚本在本地安装对应版本的工具范围补丁。

```powershell
pwsh -NoProfile -File .\experiments\dsh-local\start-dsh.ps1 -SessionLibraries
```

打开终端中 `dsh web:` 后的完整地址，按 DSH 提示登录。该地址含临时登录参数，请勿分享。按 Ctrl+C 停止。详见 [Web 运行与补丁说明](experiments/dsh-local/README.md)。

**Windows 桌面版**支持独立的 Knowledge 问答面板。需另备官方 Harness `0.3.0-rc.1` 的完整安装目录。将示例路径换成本机实际路径，启动器会校验程序和资源包指纹，其他构建可能无法使用。

```powershell
powershell.exe -NoProfile -File .\experiments\dsh-local\start-desktop.ps1 -Executable "D:\Apps\DeepSeek Harness\DeepSeek Harness.exe"
```

若已按[桌面目录约定](docs/Asterism_DSH桌面端适配_2026-12-14.md#运行目录和复现)准备好官方程序，直接双击 [Asterism.cmd](Asterism.cmd)。客户端、账号、数据库和模型文件不随仓库分发。

### 3. 确认连接

插件自动启动本地 FastAPI 服务，无需另开后端。桌面端点击右下角星星查看连接状态，再从顶栏进入 **Asterism → 示例星图**。服务超时或已退出时，可点「重试连接」。切换 Web 和桌面端前请完全退出另一端，包括托盘进程，两者默认共享本地数据。

## 一次查询如何找到原文

```mermaid
flowchart LR
  A[DSH 会话] --> B[按话题归档]
  B --> C[(SQLite 事件与原文)]
  C --> D[异步向量任务]
  D --> E[(Chroma 派生索引)]
  F[Agent 按需回查] --> G[校验本轮可访问的库]
  G --> H[关键词与摘要向量检索]
  C --> H
  E --> H
  H --> I[按事件与轮次回读原文]
  I --> J[核对当前代码并作答]
```

- **工程记忆**保留 DSH 原生上下文压缩。程序限制访问范围，主模型决定何时回查。字面命中优先，摘要向量只补充候选，历史记录不能单独证明代码现状。
- **文档问答**先选文档，再定位片段。关键词与可用的向量结果按排名融合。桌面问答面板和 Web Agent 的工具流程有差异，详见[版本边界](docs/README.md#桌面端与-web-端)。
- **本地存储**以 SQLite 为准。事件与索引任务一起登记，后台完成向量化。向量不可用时仍可使用字面检索。

## 评测结果

| 实验 | 观察 | 局限 |
| --- | --- | --- |
| 1,000 份资料，原生 DSH 与两层检索 | 两组均答对 11/12。共同完整作答的 11 题总 Token 从 1,231,496 降至 760,173，减少 **38.3%** | 指定事实送达从 15/15 降到 14/15。测的是 Web 工具链。 |
| 5 个事件回查任务，单条与批量回读 | 模型请求从 40 次降到 28 次，总 Token 减少 **44.84%** | 两组均有 1 题只答对一部分。 |
| 16 个场景、32 次真实 Agent 任务 | 两版均在 8 道必查题及时触发。上文已有答案时，重复查库从 5/6 降到 3/6 | 实验版新增一道误查，保留原版。 |

以上为不同固定题集，Token 包含缓存读取，降幅不能相加或直接折算成账单。查看[评测方法和逐题证据](evals/README.md)。

## 数据与隐私

归档和索引默认保存在本机。意图判断、摘要生成和问答会把相应消息或证据发送给配置的模型服务，可能产生费用。扫描 PDF 中无法提取文字的页面可能以图片形式发送给 DeepSeek。请先确认资料允许外发。

Asterism 保存独立原文副本。删除 DSH 会话不会自动删除对应归档。退出使用会保留事件，删除事件才会移除该库中的正文。请勿上传本地配置、会话目录、数据库或带登录参数的日志。

## 开发入口

[插件与客户端](experiments/dsh-local/plugins/) · [Python 后端](backend/README.md) · [运行测试](evals/README.md) · [设计文档索引](docs/README.md)

本项目为独立插件。代码、配置和早期实验中保留了旧名称 MemoryHub。
