# DSH Chat 意图真实模型验收

2026-11-13 通过 DSH 已配置的 `deepseek-account / deepseek-flash` 运行固定的 9 条中文样例。直接调用产品使用的分类函数，每条一次，3.5 秒超时。验收只发送合成用户文本和分类提示。Agent 正式回答和摘要归档由此前离线集成测试覆盖。本次未打开 MemoryHub 数据库。

| 检查项 | 结果 |
| --- | --- |
| 分类标签 | 8/9 与预设一致 |
| 明确闲聊 | 3/3 判为 `chat` |
| 明确工程或混合输入 | 5/5 判为 `project`，包括「今天好累」后要求改重试逻辑，以及「给 Chat 模块加一个导出功能」 |
| 缺少指代 | 「就按刚才的来」预期 `uncertain`，实际 `project` |
| 按标签推导的自动分流 | 9/9 与样例预期一致。唯一标签差异的两种结果都使用绑定库 |
| 额外模型延迟 | 655–1,339 毫秒，中位数 730 毫秒，均值 896 毫秒。计时含模型调用准备和流式响应，未计入本地读取和写入分类决定 |
| 额外 Token | 共 896，输入 878、输出 18，平均每条 99.6。每条 92–106，提供方报告缓存读取和写入均为 0 |

真实验收发现原分类函数调用了适配器上的方法名。在 DSH 服务上，该方法不存在，分类会沿用原会话的思考强度。现使用 DSH `prepareCall` 提供的模型元数据关闭这次分类调用的思考。本次真实调用确认主会话配置为 `high`，分类调用实际为 `off`。保留原样例预期，未为「就按刚才的来」改动提示或追加模型复跑。

固定样例适合检查这几个边界，真实用户准确率仍需更多输入才能评估。搜索权限和归档路由是从分类结果推导，手动选库及归档的端到端结果来自上一轮离线验收。原始观测含样例 ID、预期、实际标签、延迟及提供方计量。 原始观测（本地 `evals/results/session-library-intent-zh-v1.json`） · [固定样例](../evals/cases/session-library-intent-zh.json) · [离线集成验证](MemoryHub_DSH_Chat意图分流.md)

从仓库根目录执行下列命令可复验。更换 `--run-id` 会触发 9 次真实分类调用，已有 ID 会在调用前退出。

```powershell
node .\experiments\dsh-local\scripts\eval-chat-intent.mjs --run-id zh-v1-new
```

本步新增验收脚本 `experiments/dsh-local/scripts/eval-chat-intent.mjs`、验收插件 `experiments/dsh-local/evals/live-chat-intent.ts`、原始观测及本页。修改分类函数 `experiments/dsh-local/plugins/memory-tools/src/prompt-intent.ts`、对应的 `plugins/memory-tools/test/tools.test.mjs` 和实施说明。无架构变更。
