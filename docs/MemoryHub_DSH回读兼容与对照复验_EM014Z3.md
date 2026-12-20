# EM-014-Z3 DSH 回读兼容与对照复验

## What Changed

修复 EM-014-Z2 真实调用暴露的两种参数问题。传入轮次引用或记录偏移时，`memory_read` 自动选择原文读取，省略 `mode=source` 也能续读。传入 `query` 和完整轮次引用时，只在该轮定位可见原文。该轮没有字面命中时返回明确状态和从该轮起点浏览的参数。历史摘要的纯文本偏移仍按原语义处理。

### 真实复测

沿用同一合成任务及其指纹、相同验收驱动、`deepseek-flash` 高推理、原生压缩配置和每组 10 次模型请求上限。真实运行共发出 24 次模型请求，Token 含原生压缩请求及缓存读取。

| 方案 | 模型请求（其中压缩） | 搜索 / 回读 | 完成步数 | 总 Token |
| --- | ---: | ---: | ---: | ---: |
| 原生压缩 | 4（1） | 0 / 0 | 3 / 3 | 18,549 |
| 事件按需回查 | 10（3） | 1 / 13 | 1 / 3 | 50,871 |
| 按需回查 + 三条摘要 | 10（4） | 0 / 12 | 0 / 3 | 64,646 |

两组事件回查共 25 次，`invalid_arguments` 从前次的 7 次降到 0 次。纯按需组回答了第八步的两个历史值，第九步通过原文拿到 `RBG-417`，随后达到请求上限。摘要组在第八步反复翻页，也达到上限。原生组再次答对三个历史事实和版本边界，给出了满足约束的下一步计划。

两种事件组的首次正常请求为 10,013 和 10,745 字节，低于原生组的 15,596 字节。之后回查内容进入模型请求，两组触发了多次原生压缩。压缩后，一些请求中缺少原始当前任务字串，项目约束字串始终出现。字串检查用于核对原文保留，任务语义可能已出现在压缩改写中。 逐请求证据（本地 `evals/results/compaction-compare-read-fix-zh-v1.json`）

同一场景前后两次均由原生压缩完成任务，本次回读修复排除了原来可见的参数错误，依旧未达到任务完成和总用量门槛。建议以降低同会话长任务成本为目标时在此收尾。跨会话找回关键工程决策是另一个产品假设。

## Files Changed

| 文件 | 变更 |
| --- | --- |
| `experiments/dsh-local/plugins/memory-tools/src/client.ts` | 兼容实测中的两种参数形状，复用既有轮次元信息、原文位置和分页请求。 |
| `experiments/dsh-local/plugins/memory-tools/src/index.ts`、`README.md` | 更新工具参数语义和续读示例。 |
| `experiments/dsh-local/plugins/memory-tools/test/tools.test.mjs` | 复现两种调用，并覆盖无命中、不同轮次、跨项目及旧摘要偏移。 |
| 本文、分阶段方案和 `evals/results/compaction-compare-read-fix-zh-v1.json` | 保存固定条件、决策口径和复测结果。 |

## Why

原实验有七次工具调用因参数形状被拒绝。先排除这部分浪费，再判断事件回查和摘要注入能否降低完成同一长任务的总成本。

## How to Test

在 `experiments/dsh-local` 执行本机回归，本次 39 项通过。真实三组使用 EM-014-Z2 的原样合成任务、模型路由、压缩策略和每组十次请求上限。一个方案只有完成三步、答对三个历史事实与版本边界、保留项目约束，并比同轮的原生组用更少总 Token，才为继续把省 Token 作为项目主线提供本样例的正证据。摘要方案还需和按需回查组比较，观察总成本及完成情况。真实运行进程退出码 1 对应预设完成检查未通过，三组用量均完整记录。

```powershell
node --experimental-strip-types --test plugins/memory-tools/test/tools.test.mjs plugins/memory-tools/test/usage.test.mjs plugins/memory-tools/test/host-load.test.mjs evals/memory-recall.test.mjs
```

```powershell
node scripts/eval-memory-recall.mjs --compaction-compare --live --run-id compaction-read-fix-live-01
```

## Known Limitations

单一合成任务用于判断同会话压缩与回查的成本。三条摘要按样例预选，压缩门槛调到模型窗口的 0.5%。跨会话的长期事实可用性和返工量需要独立对照。查询与偏移仍对应两种操作，定位后通过 `data.next` 续读。

## Architecture Impact

None。此次复用后端已有原文定位与生命周期校验。

## Suggested Next Smallest Step

如果跨会话续做仍值得投入，先做一组全新会话接手旧工程任务的对照，以正确引用历史决定和少做重复排查作为验收条件。
