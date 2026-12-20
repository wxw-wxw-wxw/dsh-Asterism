# EM-014-A 工程记忆字面检索基线

## What Changed

固定十条合成查询及预期目标。通过现有 FastAPI 检索入口、SQLite 和真实轮次索引路径测量基线。全部查询限定当前项目、有效状态和已封存，最多返回三条。

| 查询 | 找到目标或正确返回空 |
| --- | --- |
| 关键词 | 3/3 |
| 已保存别名 | 2/2 |
| 未预存的中文转述 | 0/3 |
| 无有效目标 | 2/2 |

三条转述分别描述缓存穿透、CSV 导出串租户和 Webhook 重复投递。测试同时放入其他项目和已退出事件的同名关键词，验证结果未混入这些事件。

## Files Changed

新增 `backend/tests/test_retrieval_baseline.py` 和本文，更新 `AGENTS.md` 和分阶段方案。用例预期写在 `CASES`，包括语义目标及当前字面检索预期。

## Why

现有别名能覆盖预先整理过的说法。固定不共享字面词的查询可以验证新增语义通道是否确实补上漏查。无目标、跨项目和已退出事件作为后续对照约束。

## How to Test

在 `backend` 运行下列命令，查看 `EM-014-A` 各组命中结果。

```powershell
.\.venv\Scripts\python.exe -m pytest -q -s tests/test_retrieval_baseline.py
```

## Known Limitations

这十条是为了区分现有通道能力而选的合成样例。结果仅代表这组固定样例，正式工程语料的中文召回率和向量通道效果需要后续测量。

## Architecture Impact

None

## Suggested Next Smallest Step

确定向量模型的本地运行与远程对照边界，再用同一组查询验证召回改善和范围约束。
