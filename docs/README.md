# Asterism 文档导航

[项目首页](../README.md) · [核心评测](../evals/README.md) · [V1 功能复盘](Asterism_V1_功能复盘_2026-12-16.md)

## 桌面端与 Web 端

| 场景 | Windows 桌面预览 | Web 多库模式 |
| --- | --- | --- |
| 宿主 | 官方桌面构建 0.3.0-rc.1 | npm 锁定 0.2.2-rc.1 |
| 工作区、归档、Chat 分流、事件查询 | 支持 | 支持 |
| Knowledge 面板 | 独立问答、查看引用、仅检索 | 仅检索 |
| 在普通会话中只允许查 Knowledge | 未开放 | 通过固定版本的工具范围补丁支持 |

- [桌面操作与启动排错](Asterism_DSH桌面端适配_2026-12-14.md) · [Web 启动与配置](../experiments/dsh-local/README.md)
- [个人画像与确认](Asterism_Me个人记忆.md) · [文档导入与检索](Asterism_Knowledge文档库.md)
- [Agent 何时查历史](Asterism_记忆回查触发设计与面试问答.md) · [两层检索实验](Asterism_V1_检索与展示复盘_2026-12-14.md)

## 从源码看一次回查

| 环节 | 入口 | 阅读重点 |
| --- | --- | --- |
| 启动 | [桌面入口](../experiments/dsh-local/plugins/desktop-library/index.mjs) · [托管后端](../experiments/dsh-local/plugins/service-bridge/src/managed-backend.ts) | 插件启动 Python 子进程，通过本地回环地址访问服务 |
| 归档 | [轮次采集](../experiments/dsh-local/plugins/turn-capture/) · [主题分析](../experiments/dsh-local/plugins/turn-analysis/) | 每个会话独立推进，事件封存与来源记录 |
| 调用 | [工具注册](../experiments/dsh-local/plugins/memory-tools/src/index.ts) · [范围检查](../experiments/dsh-local/plugins/memory-tools/src/client.ts) | 主模型选择工具，执行时复核当前授权范围 |
| 检索 | [事件候选](../backend/app/services/library_event_search.py) · [向量索引任务](../backend/app/services/vector_indexing_worker.py) | SQLite 字面检索和 Chroma 语义补位，异步维护索引 |
| 核验 | [事件 API](../backend/app/api/libraries.py) · [桌面文档问答](../experiments/dsh-local/plugins/service-bridge/src/knowledge-answer.ts) | 轮次定位与原文回读，文档片段和引用使用独立流程 |

## 可选的本地向量检索

先安装[基础依赖](../README.md#快速开始)，再在仓库根目录执行以下命令。

```powershell
.\backend\.venv\Scripts\python.exe -m pip install -r backend/requirements-vector.txt -r backend/requirements-embedding.txt
```

准备 FastEmbed 兼容的本地模型快照。插件不会从仓库获取权重。下面是[启动脚本](../experiments/dsh-local/scripts/local-vector-environment.ps1)识别的 BGE 示例。请把目录换成含模型及分词文件的实际快照路径，修订标识必须与快照一致。

```powershell
$env:MEMORYHUB_EMBEDDING_MODEL = 'BAAI/bge-small-zh-v1.5'
```

```powershell
$env:MEMORYHUB_EMBEDDING_REVISION = '46fbe35fd4374a00fee7de77dfddaeb6dd6a2c59'
```

```powershell
$env:MEMORYHUB_EMBEDDING_MODEL_DIR = 'D:\Models\bge-small-zh-v1.5'
```

三项需同时设置。在同一个 PowerShell 窗口启动插件。服务健康检查只确认 API 可访问，向量索引可能仍在构建。详见[后端说明](../backend/README.md)。

## 历史设计与实验

[设计决策](decisions/)记录历次取舍。[Phase 0](PHASE0.md)、[早期工作集实验](MemoryHub_S5_上下文工作集实施与验收.md)和 [V1 任务清单](Asterism_V1_补齐计划.md)保留开发背景。早期文档使用 MemoryHub 名称，历史退出和上下文替换不属于当前默认路径。历史报告中标为本地的实验输出不随代码分发。
