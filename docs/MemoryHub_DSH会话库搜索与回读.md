# DSH 会话库搜索与回读

## What Changed

`-SessionLibraries` 同时启用会话绑定界面和 Agent 的 `memory_search` / `memory_read`。工具从 DSH 的实际会话取得会话 ID，从 SQLite 绑定得出唯一搜索库。工作区相同的两个会话也可以搜索不同的库；原始会话 ID 和事件 ID 都不能扩大该范围。无绑定、子 Agent、当前目录脱离绑定工作区时，工具不提供记忆内容。

复用字面、关键词、已保存别名检索，以及从事件到摘要、轮次及原文的回读。只读取有效且已封存的事件。返回前再核对事件状态及会话绑定。继续使用原来的分页、字节上限及内容过滤。

## Files Changed

- `backend/app/api/libraries.py`：从会话绑定派生库 ID，提供只读搜索与回读。返回的轮次链接仍受该会话绑定约束。
- `backend/app/services/{engineering,retrieval}.py`：在旧工程接口之外，显式允许按库身份复用事件、轮次和检索。
- `experiments/dsh-local/plugins/memory-tools/src/{index,client}.ts`：在注册工具和每次执行时使用原生会话身份，保留旧的固定项目模式。
- `experiments/dsh-local/plugins/service-bridge/src/index.ts`、`experiments/dsh-local/start-dsh.ps1`：记忆工具共享同一插件管理的本地服务。
- `backend/tests/test_session_library_bindings.py`、`experiments/dsh-local/plugins/memory-tools/test/tools.test.mjs`：测试同一工作区的库隔离、原文定位及原生工具调用。

## Why

先让库选择实际影响 Agent 的工具。选库记录保存在 SQLite，工具参数没有可指定库的字段，后端在事件查询之前再次以会话绑定划定范围。

## How to Test

```powershell
pwsh -NoProfile -File D:\computer\MemoryHub\experiments\dsh-local\start-dsh.ps1 -Port 3081 -SessionLibraries
```

从「新建记忆会话」选择已有工程库，然后让 Agent 使用记忆工具回查已封存的事件。用不同库创建第二个会话，旧库专有的事件应不出现在搜索中，即使给出已知事件 ID 也无法回读。

临时 SQLite 验收：后端定向 63 项、DSH 工具 28 项通过，含原生工具执行和真实 HTTP。Chrome 新建/复用/刷新及 Host 持久恢复见 [会话绑定验收](MemoryHub_DSH会话项目库绑定.md)。未调用外部模型或写正式库。

## Known Limitations

会话库首版只启用字面检索及回读。百炼重排、向量搜索和已有使用审计仍由旧的显式固定项目模式提供。新建项目库暂时是空库，自动归档尚未接入。手动的单次 Query 覆盖见 [单次选库](MemoryHub_DSH单次选库发送.md)，沿用 DSH 原生压缩。

## Architecture Impact

None。复用已确认的多库结构和工具接口，无新依赖或额外数据库改动。

## Suggested Next Smallest Step

在 DSH 发送入口核对如何把用户选库与这一条消息一起固定下来。重点验证排队、取消、连续发送及同一会话的多窗口行为。
