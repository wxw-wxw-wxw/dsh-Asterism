# EM-011-I：真实替换提交与恢复协议

日期：2026-11-08。Phase 1 不变。

## What Changed

完成[协议 v0.1](MemoryHub_真实替换提交与恢复协议_v0.1.md)，规定先保存规划依据与应用意图、门控并最终复核、单次原生应用、真实屏障及独立回读、最后记录完成。结果不确定先对账，不重复替换或盲目回滚。

用户确认[决定 0013](decisions/0013-uncertain-commit-gate-and-sqlite-evidence.md)的两个方向：暂停后续模型请求直到对账确认；正式操作依据使用现有 SQLite 的独立模型，事件 Delete 同事务清除全部相关派生正文，仅留无正文审计。

协议列出 PREPARED / APPLYING / COMMITTED / ABORTED / IN_DOUBT 语义和恢复判定表，区分操作历史事实、来源资格和会话门控。具体字段、表、API、迁移、门控与执行代码均未实施。

新增三个真实原生存储探针，支持协议中的屏障前提：逐项结果（本地 `evals/results/commit-persistence-boundaries-2026-11-08/preview.md`）、观察和指纹（本地 `evals/results/commit-persistence-boundaries-2026-11-08/evidence.json`）。

## Files Changed

Created：

| File Path | Original Code | New Code / 内容 | Reason |
| --- | --- | --- | --- |
| `docs/decisions/0013-uncertain-commit-gate-and-sqlite-evidence.md` | 无 | 用户确认的两项治理方向 | 记录真实范围，不扩写为执行器已批准/实现 |
| `docs/MemoryHub_真实替换提交与恢复协议_v0.1.md` | 无 | 提交顺序、状态/对账、删除引用链及未来验收 | 形成具体可审查协议 |
| `evals/cases/commit-persistence-boundaries.md` | 无 | 首次运行前固定 P1—P3 Expected | 独立记录原生预期 |
| `experiments/dsh-local/spikes/commit-persistence-boundaries.test.mjs` | 无 | 真实 JSONL、写者/读者/屏障探针 | 不依赖假设中的落盘保证 |
| `evals/results/commit-persistence-boundaries-2026-11-08/evidence.json` | 无 | 三项观察、实现和原生指纹 | 保存版本化证据 |
| `evals/results/commit-persistence-boundaries-2026-11-08/preview.md` | 无 | 人类可读观察 | 便于审查 |
| `docs/MemoryHub_提交与恢复协议_EM011I.md` | 无 | 本记录 | 汇报本步范围 |

Modified：

| File Path | Original Code / 内容 | New Code / 内容 | Reason |
| --- | --- | --- | --- |
| `README.md` | 最新为 H | 增加 I 协议、结果与未实现能力 | 同步当前事实 |
| `AGENTS.md` | 无 I 事实记录 | 仅追加用户决定、协议和测试范围 | 明确后续任务约束 |
| `docs/MemoryHub_工程记忆分阶段实施方案_v0.1.md` | 下一步设计协议 | I 完成设计，下一步为独立依据/删除联动 | 不越过门控直接执行 |
| `experiments/dsh-local/README.md` | 无 I 入口 | 增加协议和探针命令 | 支持复查 |
| `experiments/dsh-local/spikes/README.md` | 无新落盘观察 | 增加 P1—P3 事实与验证限制 | 不夸大崩溃恢复 |
| `experiments/dsh-local/evals/README.md` | 最新为 H | 增加前提证据说明 | 区分原生事实与未来协议验收 |
| `docs/MemoryHub_只读维护触发_EM011H.md` | 下一步讨论协议 | 仅追加带日期的 I 后续记录 | 保留 H 原始版本与结果 |

Deleted：无。未修改现有生产源码、后端、Schema、依赖、预检算法、DSH 发布包、默认启动脚本、DOCX 基线或旧证据工件。

## Why

原生 append 和持久化屏障不是同一件事，SQLite 与 DSH 也没有跨服务事务。H 的只读预检通过不能证明真实替换已安全。先把意图、实际记录、耐久确认和故障隔离分开，避免故障后直接重复应用或继续发送未确认的上下文。

完整冻结依据会包含多个事件和先前操作；仅按候选事件 ID 删除会留下其他派生正文，因此同库设计必须保存真实直接和传递引用。这个问题影响后续模型设计，本步没有提前建表。

## How to Test

在 `D:\computer\MemoryHub\experiments\dsh-local`：

```powershell
node --test spikes/commit-persistence-boundaries.test.mjs spikes/maintenance-boundaries.test.mjs spikes/history-exit-boundaries.test.mjs spikes/history-replacement.test.mjs
```

**28 passed / 0 failed**：3 项新落盘观察 + 25 项既有原生边界。

| 新探针 | 结果 |
| --- | --- |
| P1 JSONL 已加载，但会话无写者 | flush=true，stat 仍无该会话；布尔值不足 |
| P2 正确写者、成功屏障、独立 read | 精确记录一致，同一操作一条，旧原文保留，回放继续替换；第二 write 句柄拒绝 |
| P3 实际写者外另一个 flush 监听器失败 | 上层拒绝而记录可见；移除故障并仅重试屏障/读取，同一记录仍只有一条 |

初版合成 assistant 记录遗漏 step/start/end，被真实存储格式校验拒绝；修正构造为完整原生步骤后通过，未放宽存储或改写 Expected。

测试只写新 `.state/commit-persistence-*/` 的合成 JSONL 和观察；没有模型、正式 MemoryHub 数据库或真实用户会话。没有模拟进程被杀/断电，也未验证操作表事务、故障门控或协议中的未来验收列表。

现有生产源码未变，未重复此前 300 项全套或 80 项后端测试；不相加宣称已运行 303 项新全套。

## Known Limitations

- 仅用户两项治理方向已明确确认；具体数据模型、接口、执行和门控仍须逐项实现验证。
- 无法只靠 flush=true 证明写者绑定；公开 Agent API 没有直接暴露所有者写句柄，正式适配仍需受支持的绑定证明。
- 独立读取的可见记录不单独证明耐久性；正常 close 可能刷新存储，不能当成崩溃恢复证据。
- 没有生产操作表、Delete 联动、请求门控、提交或恢复器；history-preview 保持 executable=false。
- Delete 的原生 DSH 日志、备份/导出及物理页擦除不由同库事务自动解决；完整依赖清理可能使后续历史核对链无法继续，需另行处理干净基线。
- 无新增模型请求、正式库写入、召回或节省结论，既有真实模型 PARTIAL 不变。

## Architecture Impact

用户确认的故障暂停及同库独立操作存储方向记录为决定 0013。正式存储继续 SQLite；本步没有迁移、实现新长期状态权限或修改 DOCX 基线，Phase 1 保持不变。

## Suggested Next Smallest Step

只实现独立操作依据存储及事件 Delete 的关联正文清理，不接真实替换。

## 后续记录（2026-11-08，EM-011-J）

[J](MemoryHub_操作依据存储与删除联动_EM011J.md)已实现同库独立依据表、来源/父操作引用，以及 Delete 同事务直接/传递正文清理。仅 `evidence_only`，没有 PREPARED 等执行状态或门控/执行器；I 原始结果及当时未实现的记录保持原样。最终后端 110 项、DSH 完整相关 304 项通过，正式库未写，无模型请求。详见最终证据 r2（本地 `evals/results/operation-evidence-store-2026-11-08-r2/preview.md`）。
