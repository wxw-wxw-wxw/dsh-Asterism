# Asterism 评测

[返回首页](../README.md) · [题集](cases/) · [核心结果](results/)

## 保留的证据

| 需要回答的问题 | 评测条件和观察 | 查看结果 |
| --- | --- | --- |
| Agent 何时会主动回查？ | 两组均启用插件，16 个场景各跑一次。两版都在 8/8 必查题及时触发。改写说明后仍有新增误查，保留原版。 | [题目](cases/asterism-trigger-v1.json) · [逐题用量](results/asterism-trigger-v1-2026-12-16.json) · [判定与分析](../docs/Asterism_记忆回查触发对照_2026-12-16.md) |
| 一次读取多条原文是否减少往返？ | 5 道配对题，模型请求从 40 降至 28，总 Token 从 247,545 降至 136,548。 | [对照](results/asterism-event-recall-batch-holdout-comparison-2026-12-08.json) · [运行记录](results/asterism-event-recall-batch-holdout-live-2026-12-08.json) |
| 相似事件会挤掉正确证据吗？ | 在两个授权库各加入 12 条干扰，首次搜齐目标从 4/4 降至 2/4，补查后仍送达 9/9 个必要事实。 | [原题](results/asterism-event-recall-native-holdout-review-2026-12-09.json) · [加干扰](results/asterism-event-recall-native-pressure-review-2026-12-09.json) |
| 文档量变大后，先选文件再读片段是否有益？ | 1,000 份资料含 950 份短说明。原生 DSH 和两层检索各答对 11/12，共同完成的 11 题总 Token 减少 38.3%。指定事实送达少一条。 | [统计](results/asterism-knowledge-navigation-2026-12-14.json) · [人工判定](results/asterism-knowledge-navigation-2026-12-14-review.json) · [取舍](../docs/Asterism_V1_检索与展示复盘_2026-12-14.md) |

另保留两份测试直接依赖的固定输入：[文档规模排名](results/asterism-knowledge-document-scale-2026-12-13.json)和[四事件归档样本](results/engineering-four-events-2026-11-07.json)。这些题集用于定位工程问题，未按实际用户流量抽样。Token 包含缓存读取，不代表等比例的费用变化。

## 本地验证

先完成[依赖安装](../README.md#快速开始)。从仓库根目录运行以下离线检查，无需模型账号。

```powershell
.\backend\.venv\Scripts\python.exe -m pytest -o pythonpath=backend backend/tests/test_health.py backend/tests/test_retrieval.py evals/test_knowledge_document_scale.py -q
```

```powershell
New-Item -ItemType Directory -Force -Path experiments/dsh-local/.state | Out-Null
```

上一步为尚未启动过 DSH 的工作区准备临时目录。四事件回放在该目录写入测试数据。

```powershell
node --test experiments/dsh-local/plugins/desktop-library/test/launch.test.mjs experiments/dsh-local/plugins/service-bridge/test/bridge.test.mjs experiments/dsh-local/evals/four-events.test.mjs
```

## 结果收录规则

Git 仅跟踪[白名单](../.gitignore)列出的结果。探索性输出、临时回放和中间版本留在本地。旧文档中标为「本地」的路径仅帮助定位原实验，并非全新克隆后可以打开的文件。部分复算脚本还需要未分发的原始轨迹或本地模型。

新增核心结果前先核对实验条件、基线、评分和失败样例，移除凭据、真实对话、私人路径及原始模型思考内容，再按文件名加入白名单。
