# EM-011-G：DSH 原生空闲维护边界

日期：2026-11-08。以下 Expected 在实现和首次运行前固定。仅使用固定发布包的真实 Agent 调度器、内存会话和合成输入；所有轮次在 pre-step 被拒绝，模型入口另设强制拒绝计数。

| ID | 条件 | Expected |
| --- | --- | --- |
| M1 | 真空闲时调用 runMaintenance，任务等待显式闸门 | 回调同步开始，对外仍 idle；第二个维护同步拒绝，whenIdle 等待任务，维护本身不打开 turn |
| M2 | 维护期间提交 followup | 输入留在 inbox，未打开 turn；维护完成后唤醒，whenIdle 继续等待后续活动，不丢失输入 |
| M3 | 维护期间提交 steer | 不在维护中打开 turn；完成后进入轮次 |
| M4 | 维护期间仅 inject | 不唤醒；维护后继续待处理，后续显式唤醒才被消费 |
| M5 | Agent 已在 pre-step 等待 | status=running；runMaintenance 同步拒绝，回调不执行 |
| M6 | 维护抛错且后有唤醒输入 | 调用方收到原错误；释放阶段并允许排队工作，whenIdle 只保证静止、不转报任务错误 |
| M7 | cancel 默认策略，任务暂不配合退出 | signal 被取消，待处理输入清除，但维护仍占用，whenIdle 不提前完成；任务结束后新维护可运行 |
| M8 | cancel keepInbox=true | 保留排队工作，任务结束后允许其运行；取消不是硬终止 JavaScript 回调 |
| M9 | Agent dispose 期间维护尚未结束 | signal=disposed；disposer 等待维护结束，之后注销 Agent，不启动排队轮次 |
| M10 | await whenIdle 后另一调用方先唤醒 | whenIdle 不预留空闲阶段；runMaintenance 仍需原子取得阶段，失败应延后处理 |
| M11 | 维护期间同进程其他代码直接 append Session | 原生允许，日志/有效历史可变化；维护只互斥 Agent driver，不能视为全局写锁或跨服务事务 |
| M12 | 观察 turn/end 通知 | 此时 driver 仍可能 running，不能直接作为维护许可；真正取得维护阶段后才能工作 |
| M13 | 一个 Agent 维护，另一 Agent 收到输入 | 后者正常驱动，不是整个项目或进程的全局锁 |
| M14 | dispose 后仍持有旧 Agent 对象 | runMaintenance 的阶段检查本身不验证注册身份；成功取得阶段不能作为 Agent 仍存活的证明，调用方须核对当前注册对象 |

所有探针：模型入口计数=0，无 request/header 或 assistant/message，不读真实 profile、不访问正式 SQLite、不执行历史替换。失败保留真实结果，不根据观察改写 Expected。未验证真实 Host/UI、网络来源并发、崩溃恢复或生产监听器。
