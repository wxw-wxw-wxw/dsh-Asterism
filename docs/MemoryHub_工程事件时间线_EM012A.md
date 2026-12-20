# EM-012-A 工程事件时间线

## What Changed

在显式绑定项目的 DSH 中可打开只读工程事件时间线。默认按最近发生排序，可正倒序浏览、按有效或已退出使用筛选、翻页。每行展示标题、发生时间、类型、封存和保留状态。没有来源的事件展示其创建时间。

## Files Changed

| 文件 | 原有行为 → 新行为 |
| --- | --- |
| `backend/app/api/engineering.py`、`backend/app/schemas/engineering.py`、`backend/app/services/engineering.py`、`backend/app/repositories/engineering.py` | 现有完整事件列表 → 另提供固定项目的轻量时间线接口，复用项目范围和发生时间排序。 |
| `experiments/dsh-local/plugins/service-bridge/src/index.ts`、新增 `src/timeline.ts` | 只有健康桥接 → 显式配置时注册受 DSH 登录保护的只读时间线路由，并校验上游范围和单页大小。 |
| `experiments/dsh-local/plugins/service-bridge/src/client.ts`、`experiments/dsh-local/start-dsh.ps1` | 连接检查面板 → 可选加载工程记忆入口，继续使用宿主 React 和桥接。 |
| 新增 `backend/tests/test_engineering_timeline.py`，更新 `experiments/dsh-local/plugins/service-bridge/test/{bridge,host-bridge}.test.mjs` | 新增时间排序、范围、分页、投影和真实 DSH 登录检查。 |
| `backend/README.md`、`experiments/dsh-local/plugins/service-bridge/README.md`、`docs/MemoryHub_工程记忆分阶段实施方案_v0.1.md`、本文 | 记录实施、启动方式和后续切片。 |

## Why

先验证从 DSH 界面到项目事件库的最短只读流程。列表请求只传元信息，避免把摘要和原文整页加载到浏览器。项目范围在 Host 配置固定，浏览器参数只能改变显示顺序、状态和页码。

## How to Test

在 `backend` 目录运行后端回归。

```powershell
.\.venv\Scripts\python.exe -m pytest -q
```

在 `experiments/dsh-local` 目录构建 Client，再运行桥接检查。

```powershell
node plugins/service-bridge/scripts/build-client.mjs
```

```powershell
node --test --test-concurrency=1 plugins/service-bridge/test/*.test.mjs
```

手动验证方式见 [DSH 桥接说明](../experiments/dsh-local/plugins/service-bridge/README.md)。打开时间线后，可切换正倒序、有效或已退出使用，并用 20 条以上的事件验证下一页。

后端全量 **134 项通过**，桥接 **11 项通过**。真实 DSH Host 验证了未登录拒绝、已登录读取和越项目参数拒绝。浏览器用 23 条合成事件验证了最近优先、第二页、最早优先和退出状态筛选。

## Known Limitations

当前一个 DSH 实例由启动配置绑定一个项目。并发归档或删除可能使偏移分页的页边界移动，重新打开面板可重新读取。关键词、时间范围、详情、管理和使用审计仍在后续切片。

## Architecture Impact

None

复用宿主 React、认证桥接和现有数据库，无新增依赖或数据表。界面只读，无需启用自动归档或上下文退出。

## Suggested Next Smallest Step

在时间线增加只读事件详情，查看封存摘要和独立原文副本。
