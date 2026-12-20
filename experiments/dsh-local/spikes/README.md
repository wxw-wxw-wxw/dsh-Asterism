# EM-003：历史替换前置实验

本实验仅使用虚构对话、真实 DSH SessionStore 与原生精确查询服务，不操作用户真实会话、不调用模型，也不实现自动 Context Resolver。

在 `D:\computer\MemoryHub\experiments\dsh-local` 中运行：

```powershell
node --test spikes/history-replacement.test.mjs
```

五项测试通过：

1. 原文副本写入并 fsync、回读核对之后，用原生 surface replacement 将旧轮次消息替换为固定测试摘要；项目规则和当前未结束工作仍在输入中，原始日志与独立副本均能查回旧正文及工具结果。
2. 副本写入失败时，日志序列和有效输入保持不变。
3. 工具调用与结果不配对时，在写副本和替换之前拒绝。
4. 当前未结束轮次不参与该实验的归档。
5. 原生替换遇到已不在有效历史中的旧端点时，拒绝且不追加半次变更。

精确查询使用已有 `dsh-session-query-sqlite`，设置 `openAt: never`，不打开全文索引。实验 JSON 副本保存在已忽略的 `.state/history-spike-*`，只含虚构内容。这些文件不是正式存储架构，也不是用户记忆。

实验使用 DSH 正常结束的轮次作为候选；这不等于要求工程任务成功之后才能形成事件。真实产品中的 debug1 即使只进行到 70%，仍可因话题切换封存。

已证明的是原生替换与回查原语可用，以及测试中的先保存、后替换顺序。尚未验证自动事件形成、完整 Mandatory Context 识别、原生压缩交错、进程崩溃恢复或长任务质量。有效历史变短也不证明整体计费 Token 变少。

原生替换负责日志和 surface 一致性；MemoryHub 仍须负责范围选择、工具关系、保存确认、必要约束及失败回退。当前受管 DSH 没有加载本实验的替换逻辑。

## EM-011-A：退出契约的原生边界探针

新增 `history-exit-boundaries.test.mjs`，Expected 首次运行前固定在[案例](../../../evals/cases/history-exit-boundaries.md)。使用同一固定发布包，仅创建虚构会话和内存查询，不调用模型、不连接正式工程库。

```powershell
node --test spikes/history-exit-boundaries.test.mjs spikes/history-replacement.test.mjs
```

10 项通过，新增 5 项确认：

1. 原生 replace 可以遮蔽后续系统节点；保护必要指令需要额外治理检查。
2. 再次替换时端点 seq 可以数值逆序，必须按当前 surface 位置选区；所有被覆盖节点都要引用。
3. 完整日志回放继续应用替换，不会自动恢复旧有效原文；旧原文仍在原日志。
4. 没有持久化监听器时 flush=false，未抛异常不证明落盘。
5. 替换后 flush 抛错不会自动回滚内存 surface，不能直接重试或报告原样。

这些结果验证原生事实，不证明生产门控、候选算法、原生压缩交错或磁盘崩溃恢复已经完成。用户已确认自动触发及保留窗口，完整说明见 [EM-011-A](../../../docs/MemoryHub_历史退出安全契约_EM011A.md)；旧 EM-003 的虚构单轮 helper 不直接复用为生产退出实现。

## EM-011-I：提交协议的落盘观察

`commit-persistence-boundaries.test.mjs` 使用真实 SessionStore / JSONL 后端和新 `.state/commit-persistence-*/` 合成目录；首次运行前固定的 Expected 见[案例](../../../evals/cases/commit-persistence-boundaries.md)。

```powershell
node --test spikes/commit-persistence-boundaries.test.mjs spikes/maintenance-boundaries.test.mjs spikes/history-exit-boundaries.test.mjs spikes/history-replacement.test.mjs
```

新增 P1—P3 及旧原生边界共 28 项通过。flush=true 只说明有监听器参与，不能证明该 Session 有写者；读取可见不等于耐久性；flush 报错也不能据此重复替换。成功屏障和独立读取核对同一记录后才可确认。结果和指纹见证据（本地 `evals/results/commit-persistence-boundaries-2026-11-08/evidence.json`）及预览（本地 `evals/results/commit-persistence-boundaries-2026-11-08/preview.md`）。

本次没有模型、正式工程库写入或进程崩溃/断电测试；正常 close 可以刷新日志，不以关闭后的读取证明崩溃恢复。提交协议和用户两项选择见[设计](../../../docs/MemoryHub_真实替换提交与恢复协议_v0.1.md)，未实现正式操作存储、门控或执行。
