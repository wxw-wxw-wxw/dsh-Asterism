# EM-014-Z1 DSH 长轮次线索定位

## What Changed

用临时 FastAPI 和 SQLite 验证了两种漏在首屏外的线索。旧版 `memory_read(event_id, query)` 定位到轮次后从头读。改版在同一个轮次元信息请求里查找可见原文中的字面位置，从命中所在记录开始，最多保留线索前 120 个 Unicode 码点。返回 `source_start=clue_match`、实际读取位置和可继续使用的 `data.next`。原文没有相同字串时从轮次起点读，返回 `source_start=turn_start`。

| 线索位置 | 原版取得证据所需 `memory_read` 页数 | 改版页数 |
| --- | ---: | ---: |
| 10,200 字符的用户消息之后，后续工具结果中的错误码 | 7 | 1 |
| 同一消息的第 7,600 个码点后，前缀含中文和 emoji | 3 | 1 |

这两个数是工具页数。连续分页和已选轮次的普通读取仍从指定位置工作。读取结果携带的范围说明适用于游标之后，跳过的前文仍可用轮次引用回读。

## Files Changed

| 文件 | 变更与原因 |
| --- | --- |
| `backend/app/api/retrieval.py`、`backend/app/schemas/retrieval.py` | 轮次元信息可选接收 `q` 并返回位置；无 `q` 时沿用原响应字段。 |
| `backend/app/services/retrieval.py` | 复用原文列表的项目、事件、会话及范围条件，逐条查找可见正文，避免为定位另传多条原始记录。 |
| `experiments/dsh-local/plugins/memory-tools/src/client.ts` | 按返回的位置选择原文页，核对首段含字面线索，再复核事件状态。 |
| `experiments/dsh-local/plugins/memory-tools/src/index.ts`、`README.md` | 说明字面定位、从轮次起点读取和续读行为。 |
| `backend/tests/test_retrieval.py`、`experiments/dsh-local/plugins/memory-tools/test/tools.test.mjs` | 验证原有响应、长轮次首段、Unicode 偏移、续读、隐藏正文、项目范围和 Release 竞态。 |
| 本文、分阶段方案 | 记录基线和改版结果。 |

## Why

轮次命中只能说明该轮值得看。可见原文里的字面位置可以直接交付证据，节省把长铺垫逐页带进模型的成本。位置查找复用 SQLite 原文，保留角色、日志位置、分页上限以及状态复核。

## How to Test

在 `backend` 运行后端回归（77 项通过），在 `experiments/dsh-local` 运行 DSH 工具回归（38 项通过）。后者会启动临时本地服务并使用合成记录。

```powershell
.\.venv\Scripts\python.exe -m pytest -q tests/test_retrieval.py tests/test_turns.py tests/test_engineering.py
```

```powershell
node --experimental-strip-types --test plugins/memory-tools/test/tools.test.mjs plugins/memory-tools/test/usage.test.mjs plugins/memory-tools/test/host-load.test.mjs evals/memory-recall.test.mjs
```

## Known Limitations

原文定位使用区分大小写的同字串匹配。别名、大小写或 Unicode 归一化仍可命中轮次，字面位置缺失时需要顺序读取。匹配到多轮仍需选择轮次。超过单条后端原始记录响应上限的内容仍受现有读取限制。证据来自合成数据与离线回归，尚无本改版的真实模型用量或答复质量数据。

## Architecture Impact

None。沿用 SQLite、现有 FastAPI 路由和 DSH 工具，扩展既有只读响应。

## Suggested Next Smallest Step

用一个会实际触发 DSH 原生压缩的合成任务做三组对照。比较仅原生压缩、事件退出后按需回查、事件退出后主动带入最多三个相关摘要，记录历史事实正确率、项目约束保留、总 Token 和回查次数。
