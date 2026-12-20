# EM-002：本地服务健康桥接

目标：验证 DSH Client → 原生 Connection → Host → FastAPI 的最小链路。只有健康检查，不读写 Memory 或事件。没有新增 npm 或后端依赖。

## 使用

先按后端说明启动现有 FastAPI；本机受管后端已运行于 `127.0.0.1:8000`。

在停止原有同端口 DSH 后，可前台复现：

```powershell
pwsh -NoProfile -File D:\computer\MemoryHub\experiments\dsh-local\start-dsh.ps1 -Probe -Bridge
```

刷新已登录的 DSH 后，Client 模块会向原生 `shell.overlay` 添加一个连接检查区域。点击“检查连接”，应得到“本地服务已连接”；后端未运行时显示未连接。当前受管 3080 实例已启用两个插件。

## 文件与重要修改

本目录新增：`package.json`、`.gitignore`、`bridge.patch.yml`、`src/index.ts`、`src/client.ts`、`scripts/build-client.mjs`、`test/bridge.test.mjs`、`test/host-bridge.test.mjs`、本说明。

重要既有修改：

| File Path | Original Code | New Code | Reason |
| --- | --- | --- | --- |
| `../../start-dsh.ps1` | Port / Probe 参数，直接启动 Host | 新增可选 Bridge 参数，构建 Client 工厂并追加 overlay | 提供原生 Client 与 Host 的共同加载入口 |

## 边界与实现

- Host 只注册固定 `GET /api/memoryhub/health`，由 DSH 原生 Connection 保留登录和 Host/Origin 检查。
- Host 再向明确配置的本机 HTTP origin 请求 `/health`；两秒超时，不接受任意路径、凭据或远程地址。
- Client 通过同源 DSH 接口请求，不直接访问 FastAPI，也不持有模型凭据。
- Client 声明原生 Web manifest，使用宿主共享 React 和 additive `shell.overlay`，不替换现有主面板。
- 构建脚本擦除浏览器 TypeScript 文件的类型，并将其组合到同一个 DSH `__ModuleLoader__.load` 工厂。`lib/` 为忽略的生成物，当前构建不包含独立静态类型检查。
- 卸载时，路由与界面贡献由 Cordis 清理，进行中的 Client 检查会取消。

## 验证

在 `D:\computer\MemoryHub\experiments\dsh-local` 中依次运行；每条命令为单行：

```powershell
node plugins/service-bridge/scripts/build-client.mjs
```

```powershell
node --test plugins/service-bridge/test/bridge.test.mjs plugins/service-bridge/test/host-bridge.test.mjs
```

七项自动测试通过。六项覆盖健康响应、错误内容、上游故障、超时、本机配置范围和卸载；一项使用真实 DSH 宿主，验证未登录 401、登录后健康代理成功，以及启动图中的懒加载工厂可以获取和物化。

实际受管实例也已验证连接现有 FastAPI 返回 `connected: true`，未登录仍为 401。浏览器真实绘制和点击尚未自动验收；HTTP 和工厂验证不能代替视觉交互检查。本次没有为 UI 验证额外调用模型。

Architecture Impact：仅接入实验，不改变正式基线、Phase 或长期写入权限。

## 工程事件时间线（EM-012-A）

为一个已登记的项目启动 DSH 时间线。只启用时间线时，插件会使用 `backend/.venv` 启动本地 FastAPI，直接读取现有 SQLite。默认读取 `backend/memoryhub.db`，也接受 `MEMORYHUB_DATABASE_URL`。 [一键启动说明](../../../../docs/MemoryHub_DSH插件本地服务自动启动.md)

```powershell
pwsh -NoProfile -File D:\computer\MemoryHub\experiments\dsh-local\start-dsh.ps1 -Port 3081 -TimelineProjectId (Read-Host 'MemoryHub 项目 ID')
```

登录这个实例后，点右下角「工程记忆」。默认按最近发生排序，显示该项目全部状态的事件。可切换有效或已退出使用、改变排序和翻页。时间采用浏览器时区，尚无来源的事件标出使用创建时间。打开面板时才取事件页，服务还在启动时显示状态并自动重查。

已有手动启动的服务时，可加 `-ExternalBackend` 连接原端点。与旧采集、Agent 记忆工具或恢复门控一起启动时，沿用外部服务模式。

Host 通过 DSH 原生登录和信任检查保护固定接口。绑定的项目 ID 来自启动配置，列表请求可指定状态、排序和偏移量。单页最多 20 条，返回项目名称、事件标题和列表元信息。 [EM-012-A 实施记录](../../../../docs/MemoryHub_工程事件时间线_EM012A.md)

点击事件标题进入详情，返回时保留列表的筛选、排序和页码。已封存事件可查看分组摘要，进行中事件会提示暂无正式摘要。点击「展开归档原文」才读取本库副本。查看时可以翻页，长文本会提示下一页继续。已退出使用的事件仍可在此回顾。 [EM-012-B 实施记录](../../../../docs/MemoryHub_工程事件详情_EM012B.md)

展开「搜索和日期筛选」，输入检索词并选择关键词、别名或文本范围，也可以只选择日期。结束日期包含当天，日期按浏览器时区转换。应用后从第一页显示，仍按原有排序和状态筛选。「清除搜索和日期」会保留排序与状态。 [EM-012-C 实施记录](../../../../docs/MemoryHub_工程事件时间线筛选_EM012C.md)

在事件详情点击「编辑事件信息」，可填写事件类型、添加或移除标签、切换保留标记。点击「保存更改」后，详情和时间线会显示保存结果。如果事件在编辑期间发生变化，可以放弃草稿并重新读取详情。 [EM-012-D 实施记录](../../../../docs/MemoryHub_工程事件元信息编辑_EM012D.md)

在事件详情点击「退出使用」，可将事件移出后续默认的有效记忆查询。切换时间线到「已退出使用」，仍可查看摘要和归档原文，也可从详情恢复。进行中的事件退出前会提示它将解除当前会话的归档关联，恢复使用只恢复有效状态。 [EM-012-E 实施记录](../../../../docs/MemoryHub_工程事件退出与恢复_EM012E.md)

在详情点击「删除事件」可查看清理范围。点击「确认删除事件」后，MemoryHub 删除本库事件、摘要、归档副本、检索资料及依赖该事件的操作正文，并保留 DSH 原始会话和无正文审计。删除成功后返回时间线，保留原筛选、排序和页码。如果事件已经被更新，需要查看最新详情并重新确认。 [EM-012-F 实施记录](../../../../docs/MemoryHub_工程事件删除_EM012F.md)

在详情点击「展开使用记录」查看计数和最近 20 条记录。启动 DSH 时增加 `-UsageAudit`，才记录新打开的事件详情。按页浏览原文或刷新同一次详情不重复增加用户查看次数。 [EM-013 实施记录](../../../../docs/MemoryHub_工程记忆使用审计_EM013.md)

事件详情显示最近登记的向量索引任务状态。失败时会显示失败阶段。「刷新索引状态」会重新读取状态。 [EM-014-E 实施记录](../../../../docs/MemoryHub_向量索引状态_EM014E.md)
