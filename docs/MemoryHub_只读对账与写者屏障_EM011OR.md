# EM-011-O/R 只读对账、应用意图和写者屏障

验证日期 2026-11-09。

## What Changed

- **O** 读取指定项目、会话和操作的持久暂停与冻结依据，再用独立 JSONL 读句柄检查精确前缀和唯一操作 ID。命令只输出状态、标识、序号和指纹。
- **P** 增加不可覆盖的 `applying` 意图。绑定同一操作的持久暂停、冻结依据指纹和预期序号，记录预期原生载荷的 SHA-256。后端读取依据时重核正文的原指纹。事件删除后仍保留无正文意图。
- **Q** 根据批准的决定 0015，在本地固定版 DSH 上增加 `confirmSessionWriter()`。检查当前注册的 Agent 是否在有效维护阶段拥有当前 JSONL 提供方登记的同一个活跃写句柄。补丁可独立回滚到只装暂停层的状态。
- **R** 增加一次有界屏障核对。在同一维护窗口核对本地暂停、持久暂停、应用意图和确切写者，调用原生屏障，再用独立读句柄核对记录。所有结果均保留暂停。 [决定 0015](decisions/0015-local-session-writer-proof.md)

## Files Changed

新增 12 个仓库文件。

| File Path | Original Code | New Code | Reason |
| --- | --- | --- | --- |
| `evals/cases/operation-readback.md` | 无 | 合成验收预期 | 明确未观察、匹配、屏障失败及恢复边界 |
| `backend/tests/test_application_intents.py` | 无 | 4 项应用意图测试 | 验证资格、幂等、删除和重开 |
| `experiments/dsh-local/plugins/operation-readback/src/index.mjs` | 无 | 只读扫描和单次屏障核对 | 区分磁盘可见与屏障确认 |
| `experiments/dsh-local/plugins/operation-readback/test/readback.test.mjs` | 无 | 11 项只读边界测试 | 覆盖重复、错误范围、依据失效和日志变动 |
| `experiments/dsh-local/plugins/operation-readback/test/writer-boundary.test.mjs` | 无 | 关闭句柄前后的真实探针 | 证明仅用旧观测不能验证绑定 |
| `experiments/dsh-local/plugins/operation-readback/test/writer-proof.test.mjs` | 无 | 3 项真实原生写者测试 | 验证 Agent、会话和提供方身份 |
| `experiments/dsh-local/scripts/inspect-operation.mjs` | 无 | 只读操作对账命令 | 支持本地复查 |
| `experiments/dsh-local/scripts/patch-writer-proof.mjs` | 无 | 写者补丁命令 | 单独检查、应用或回滚 |
| `experiments/dsh-local/native-patches/writer-proof-v1.json` | 无 | 有版本和指纹的四份改动 | 让批准的补丁可重现 |
| `docs/MemoryHub_DSH写者证明提案_EM011Q.md` | 无 | 证据和接口方案 | 记录变更依据 |
| `docs/decisions/0015-local-session-writer-proof.md` | 无 | 批准记录 | 明确原生变更范围 |
| `docs/MemoryHub_只读对账与写者屏障_EM011OR.md` | 无 | 本实施记录 | 汇报阶段与限制 |

修改 17 个仓库文件，以及受控运行时的 4 个文件。删除 0 个文件。

| File Path | Original Code | New Code | Reason |
| --- | --- | --- | --- |
| `backend/app/models/context_operation.py` | 依据、引用与暂停模型 | 新增无正文应用意图 | 单独保留应用事实和来源删除审计 |
| `backend/app/models/__init__.py` | 注册原操作模型 | 注册意图表 | 复用启动建表 |
| `backend/app/repositories/context_operations.py` | 按项目查询操作与暂停 | 增加项目和操作限定的意图查询 | 隔离会话操作 |
| `backend/app/schemas/context_operations.py` | 依据与暂停契约 | 意图请求和响应契约 | 只接受固定指纹格式及序号 |
| `backend/app/services/context_operations.py` | 冻结依据、读取、登记暂停 | 首次意图登记、幂等重试与依据指纹复核 | 防止失效依据和覆盖 |
| `backend/app/api/context_operations.py` | 操作依据和门控路由 | 意图 GET/PUT 和无缓存证据响应 | 提供适配器接口 |
| `backend/tests/test_context_operations.py` | 模拟早期库时排除 J 和 M 表 | 排除应用意图表 | 保留早期迁移起点 |
| `backend/tests/test_session_request_pauses.py` | 模拟旧版时排除暂停表 | 同时排除后来新增的意图表 | 避免虚构旧表集合 |
| `experiments/dsh-local/plugins/history-preview/src/source.mjs` | 固定的归档读取大小 | 可指定单响应上限，要求 200 和无缓存 | 复用有界只读请求 |
| `experiments/dsh-local/plugins/history-preview/test/preview.test.mjs` | 真实原生和 SQLite 的预检与恢复夹具 | 加入 CLI、真实记录和屏障联测 | 验证可见记录和失败后的行为 |
| `experiments/dsh-local/native-patches/request-pause.mjs` | 单层补丁 | 识别写者层，独立切换和检查 | 保留暂停层兼容及安全回滚 |
| `experiments/dsh-local/spikes/request-pause-patch.test.mjs` | 6 项暂停补丁测试 | 增加写者层的顺序、未知源及部分应用检查 | 防止两层互相覆盖 |
| `README.md` | 进度到 N | 对账和屏障入口 | 同步当前交付 |
| `AGENTS.md` | 最新事实记录到 N | O/R 结果 | 记录实际范围 |
| `backend/README.md` | 无应用意图说明 | 新 API 和资格说明 | 支持复验与接线 |
| `docs/MemoryHub_工程记忆分阶段实施方案_v0.1.md` | 待完成只读对账 | 记录 O/R 和下一步 | 维持执行顺序 |
| `experiments/dsh-local/README.md` | 无 O/R 使用说明 | 只读 CLI 及补丁命令 | 支持使用和回滚 |
| `experiments/dsh-local/node_modules/@deepseek-ai/dsh-agent-loop/lib/index.js` | 工厂内部持有写句柄 | 将确切句柄和稳定提供方身份绑定到 Agent | 验证工厂归属和维护边界 |
| `experiments/dsh-local/node_modules/@deepseek-ai/dsh-session-persistence-jsonl/lib/index.js` | 写者跟踪仅内部使用 | 增加对相同活跃句柄及租约的检查 | 拒绝读句柄、正在关闭或已更换的写者 |
| `experiments/dsh-local/node_modules/@deepseek-ai/dsh-agent/lib/types/runtime-types.d.ts` | Agent 类型只有原生暂停接口 | 增加可选绑定检查声明 | 说明固定运行时的接入契约 |
| `experiments/dsh-local/node_modules/@deepseek-ai/dsh-agent-loop/lib/types/agent.d.ts` | driver 类型无写者接口 | 增加 `confirmSessionWriter` | 保持声明和实现一致 |

## Why

磁盘可见、当前有写者、屏障成功和 SQLite 最终确认是四个不同事实。测试中关闭写句柄后，`flush=true` 和磁盘观察仍可完全相同。分开核对使一次失败不会自动推断替换未发生，也不会把可见记录误当成确认完成。

预期载荷指纹覆盖实际原生记录的内容及替换范围。原生生成的 `time` 不参与预期指纹，`seq` 单独精确核对。读回时另输出整条可见记录的指纹。首轮原生联测发现 JSONL 编码会把省略的 `delegationDepth` 写为 `0`，因此只对该默认值作等价处理。首次写者验证也确认 Cordis 服务包装对象并非稳定身份，改用提供方公开的进程内 `identity`。

## How to Test

后端完整回归 **123 项通过**。DSH 完整回归 **367 项通过**，包括真实临时 SQLite、CLI、JSONL、写者换代、补丁回滚和屏障故障。使用合成队列及离线环境，零真实模型请求。

| 目录 | 命令 |
| --- | --- |
| `backend` | `.\.venv\Scripts\python.exe -m pytest -q` |
| `experiments/dsh-local` | `node scripts/patch-writer-proof.mjs --mode status` |
| `experiments/dsh-local` | `node --experimental-strip-types --test --test-concurrency=4 plugins/operation-readback/test/*.test.mjs plugins/startup-gate/test/*.test.mjs plugins/history-preview/test/*.test.mjs plugins/memory-tools/test/*.test.mjs plugins/turn-analysis/test/*.test.mjs plugins/turn-capture/test/*.test.mjs plugins/turn-probe/test/*.test.mjs plugins/service-bridge/test/*.test.mjs evals/*.test.mjs spikes/*.test.mjs` |

需要启用本机回环以运行真实临时服务。只读命令参数和补丁回滚步骤见本地 DSH 说明。 [启动与诊断](../experiments/dsh-local/README.md) · [验收预期](../evals/cases/operation-readback.md)

## Known Limitations

- 只读扫描限定当前 JSONL 版本、固定日志和响应大小，以及冻结前缀后的首条应用位置。未观察到记录不能证明没有应用。
- 应用意图保存调用者提供的预期指纹。实际执行仍需在写入前重跑预检并确认计划。
- 写者证明与一次屏障核对限同一进程和维护窗口。确认结果尚未写入 SQLite 的终态事务，仍需接入对账解除。真实替换未启用。

## Architecture Impact

应用意图沿用决定 0013 的同库方案。用户通过决定 0015 批准固定 DSH 的写者绑定检查，安装采用独立可回滚的第二层补丁。 [决定 0013](decisions/0013-uncertain-commit-gate-and-sqlite-evidence.md) · [决定 0015](decisions/0015-local-session-writer-proof.md)

## Suggested Next Smallest Step

将已确认的回读结果接入 SQLite 最终状态事务。先核对意图、依据资格和当前暂停归属，再登记可用于后续解除的确认结果。
