# EM-014-E 工程事件向量索引状态

## What Changed

DSH 事件详情显示「待建向量索引」「向量索引构建失败」「暂无向量索引任务」或「向量索引任务已完成」。失败记录中的生成、写入或核验阶段显示为用户可读的标签。可点击「刷新索引状态」获取最新记录。

状态读取按项目和事件定位，在同一条 SQLite 查询中核对事件存在并选取最近登记的任务。任务完成状态描述该条任务的记录。DSH 原生登录保护桥接，只向界面返回任务状态和可展示的失败阶段。

## Files Changed

| 文件 | 原有行为 → 本次变化 |
| --- | --- |
| `backend/app/{api,repositories,schemas,services}/engineering.py` | 任务可在内部登记和记录失败 → 增加按事件读取的项目范围内状态。 |
| `experiments/dsh-local/plugins/service-bridge/src/{event-detail,event-detail-client,index}.ts` | DSH 详情读取事件、原文和使用记录 → 独立加载索引状态，支持刷新。 |
| `backend/tests/test_event_vector_jobs.py`、`experiments/dsh-local/plugins/service-bridge/test/{bridge,host-bridge}.test.mjs` | 验证最新登记选择、项目范围、删除后读取、字段过滤和原生登录。 |
| `backend/README.md`、DSH 桥接 README、分阶段方案和本文 | 补充使用入口、实施状态和复验方法。 |

## Why

详情、封存回执和冻结归档复用原有事件格式。独立的状态接口可以避免改变它们的契约。状态读取出错时，摘要和原文可以继续回看。选择以任务登记时间为准，旧任务后续记录失败时不会盖过较新的任务状态。

## How to Test

在 `backend` 运行向量任务检查。

```powershell
python -m pytest -q tests/test_event_vector_jobs.py
```

在 `experiments/dsh-local` 构建并运行桥接检查。

```powershell
node plugins/service-bridge/scripts/build-client.mjs
```

```powershell
node --test --test-concurrency=1 plugins/service-bridge/test/*.test.mjs
```

启动绑定测试项目的 DSH，分别打开新封存和进行中事件。新封存事件应显示待建，尚无任务的事件应显示暂无任务。将测试任务记为失败后，刷新状态应看到失败阶段。

后端 **154 项通过**，默认环境跳过依赖 Chroma 的一组测试。DSH 桥接 **18 项通过**。用真实 DSH 和临时 SQLite 在浏览器验证了暂无任务、待建、刷新后显示写入失败，以及封存摘要继续可读。页面只展示失败阶段，临时任务的内部原因码未出现在详情中。

## Known Limitations

详情展示最近登记的任务状态。有效模型选择、向量实时可检索性和后台任务执行在后续步骤处理。刷新是只读操作，内部原因码继续保存在 SQLite 任务表。

## Architecture Impact

None。复用现有 SQLite 任务表和 DSH 登录保护。

## Suggested Next Smallest Step

为待建任务接入后台领取和 Embedding 模型绑定。
