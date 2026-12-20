# DSH 插件本地服务自动启动

## What Changed

时间线插件由 DSH Host 启动本地 FastAPI，并用独立的回环端口连接。后端完成 SQLite 初始化和端口监听后，才向 Host 报告就绪。已有数据使用原 SQLite 路径，事件列表和详情继续通过 DSH 已登录的接口访问。

面板可在服务尚未就绪时打开，显示启动状态并自动重查。启动失败、超时、运行环境缺失和已退出分别有状态。卸载插件时关闭进程的输入管道，后端随之关闭。同一管道也能在 Host 被终止时通知后端退出。

## Files Changed

| 文件 | 原有行为 → 本次修改 | 原因 |
| --- | --- | --- |
| `backend/app/managed_server.py` | 新增由管道控制生命周期的 Uvicorn 入口，使用现有 FastAPI 应用。 | 绑定动态端口并向 Host 报告真实就绪状态。 |
| `experiments/dsh-local/plugins/service-bridge/src/managed-backend.ts` | 新增本地进程管理和就绪状态。 | 启动、故障和清理由插件负责。 |
| `experiments/dsh-local/plugins/service-bridge/src/index.ts`、`bridge.patch.yml` | 固定外部端点 → 支持托管和外部两种连接方式。 | 复用同一套认证和时间线代理。 |
| `experiments/dsh-local/plugins/service-bridge/src/client.ts` | 统一读取失败提示 → 展示托管服务状态并在启动中重查。 | 用户可直接在 DSH 里判断加载进度。 |
| `experiments/dsh-local/start-dsh.ps1` | 时间线接既有端点 → 单独启用时间线时使用托管模式，支持 `-ExternalBackend`。 | 只启动一次 DSH，同时兼容旧的启动组合。 |
| `experiments/dsh-local/plugins/service-bridge/test/managed-backend.test.mjs` | 新增真实 Host 和 SQLite 集成回归。 | 验证已有事件、重启、故障和父进程退出。 |
| 本文、开发路线、桥接说明及后端 README | 补充使用入口与范围。 | 方便复测和后续开发。 |

## Why

先用现有时间线把单入口启动跑通。继续复用 Python、SQLite 和已经认证的 DSH Host 代理，可以把进程生命周期和多库数据迁移分开验收。

## How to Test

在已经安装 DSH 依赖、`backend/.venv` 和 Python 依赖的仓库里运行下面的命令。输入当前 SQLite 里已登记的项目 ID，然后打开终端显示的 DSH 地址，点「工程记忆」。可以关闭并重开 DSH，验证同一项目的事件仍可读取。

```powershell
pwsh -NoProfile -File D:\computer\MemoryHub\experiments\dsh-local\start-dsh.ps1 -Port 3081 -TimelineProjectId (Read-Host 'MemoryHub 项目 ID')
```

自动回归使用隔离 SQLite 和真实 DSH Host。在 `experiments/dsh-local` 依次运行：

```powershell
node plugins/service-bridge/scripts/build-client.mjs
```

```powershell
node --experimental-strip-types --test plugins/service-bridge/test/*.test.mjs
```

本次构建和 PowerShell 语法检查通过，桥接回归共 21 项通过。真实 Host 在两次独立启动后读取到同一个既有事件，数据库启动失败时登录与时间线入口仍可访问。另验证了父进程被终止后其后端端口关闭。用临时 Chrome 配置登录隔离的 DSH Host，实际点击「工程记忆」并在时间线上看到预存的 SQLite 事件。

## Known Limitations

- 当前是仓库内插件入口，使用已安装的 `backend/.venv`。发布包随插件分发运行环境的方案属于后续部署工作。
- 托管模式目前覆盖现有 SQLite 时间线。Chroma 后台索引和旧采集、记忆工具、历史恢复组合使用外部服务模式。
- 现有时间线仍通过项目 ID 绑定。库列表和会话内选库属于后续里程碑。

## Architecture Impact

实现已确认的插件启动体验。FastAPI 作为 DSH 插件拥有的本地子进程运行，沿用现有 API、数据模型和权限边界。当前 Phase 不变。

## Suggested Next Smallest Step

在独立的旧 SQLite 副本上梳理项目 ID、事件和原文引用，确定引入独立库身份的最小迁移。
