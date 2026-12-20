# DSH 会话库归档入口

## What Changed

后端提供会话绑定归档入口。处理已分析的完整轮次时，服务通过持久会话绑定得到项目库或自建库，从绑定核对源会话 ID 和工作区。多库模式完成绑定后即允许按会话归档。原文、可检索词、事件状态和去重收据沿用原有事务，封存后可以用会话的记忆工具检索。单次搜索库只决定检索范围，归档去向由会话绑定和 Chat 意图决定。

## Files Changed

- `backend/app/{api,schemas}/libraries.py`：提供按会话读取状态、保存轮次、读取收据及封存的本地接口。
- `backend/app/services/{turns,engineering}.py`、`backend/app/repositories/engineering.py`：把绑定权限和已有归档范围检查加入原有事务，目录独立库复用事件原文和摘要结构。
- `backend/tests/test_session_library_bindings.py`：验证绑定后可直接归档、错误工作区拒绝、相同轮次重试、封存后检索以及临时搜索库隔离。

## Why

首先保证写入归属由后端决定。采集插件以后重试旧轮次时不需要根据当前目录、搜索范围或模型猜测写入哪个库。

## How to Test

```powershell
D:\computer\MemoryHub\backend\.venv\Scripts\python.exe -m pytest -q tests/test_session_library_bindings.py tests/test_turns.py
```

请在后端目录运行。测试使用临时 SQLite。绑定归档发现同一原生来源范围已在其他库留有归档收据（包括删除墓碑）时会拒绝重放。

## Known Limitations

DSH 自动采集和 Chat 意图已接入多库启动流程。自建库及无目录项目的封存暂不生成向量任务，封存内容可按字面检索。 [会话自动归档](MemoryHub_DSH会话自动归档.md) · [Chat 意图分流](MemoryHub_DSH_Chat意图分流.md)

## Architecture Impact

None。使用既有的事件与收据表。

## Suggested Next Smallest Step

按 [会话自动归档](MemoryHub_DSH会话自动归档.md) 验证插件采集和分析。
