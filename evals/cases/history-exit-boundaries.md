# EM-011-A：历史退出原生边界探针

日期：2026-11-08。以下 Expected 在运行新探针前固定。

本组仅回答固定 DSH `0.2.2-rc.1` 的原生行为，不是 MemoryHub 自动退出功能或安全策略的验收。不操作真实会话，不调用模型，不连接正式 SQLite。

| ID | 条件 | Expected |
| --- | --- | --- |
| N1 | 首个系统节点之后，旧消息区间内部还有一条 system/message，直接调用原生 replace 并引用全部被覆盖节点 | 原生允许覆盖后续系统节点，仅保留首个系统节点；因此 MemoryHub 必须自行阻止必要指令被覆盖 |
| N2 | 先替换 E1，再将已生成检查点与较旧日志序号的 E2 消息一起替换 | 范围按当前 surface 顺序解析，可出现 startSeq 大于 endSeq；遗漏被覆盖节点的 sourceEventSeqs 时原子拒绝 |
| N3 | 读取含替换的完整日志，并用 Session.create 回放为脱离宿主的会话 | 回放仍保留检查点、近期工作和系统头，旧原文仍在原始日志，但不会因回放自动回到有效上下文；不代表已做磁盘崩溃恢复 |
| N4 | 仅加载会话与只读查询服务，没有持久化监听器 | sessions.flush 返回 false；不能把未抛异常视作已落盘 |
| N5 | 原生 replace 已成功，再由持久化监听器拒绝 flush | flush 抛错，已提交的内存日志/上下文替换仍存在；不能假称自动回滚或无条件重试 |

运行：在 `experiments/dsh-local` 执行 `node --test spikes/history-exit-boundaries.test.mjs`。结果记录在 EM-011-A 设计记录，不回改 Expected。
