# DSH 归档纠正

## 2026-12-16 · 手动纠正 Chat 误归档

1. 在 Asterism 选择 Chat，点时间线中的事件标题。已封存事件点「移动到其他库」，进行中的事件点「封存并移动」。
2. 在「目标记忆库」选择项目库或自建库。可用时默认选中来源会话绑定的库，同名库显示类型和 ID 前八位。Me 与 Knowledge 使用不同的数据结构，不在候选中。
3. 核对目标后点「确认移动」或「确认封存并移动」。预览和取消不会写入。进行中的 Chat 事件将使用当前工作摘要封存，封存与迁移在同一事务完成。失败时两项一起撤销。操作成功后直接打开目标库中的同一事件。
4. 若选错目标，在目标库的事件详情点「更正归档库」移回 Chat，再重新选择。事件类型仍按原记录保留，需要改为开发或调试类时使用「编辑事件信息」。操作以完整事件为单位，不拆分其中的轮次。

## 数据与权限

移动整个事件时，事件 ID、时间、封存摘要、原文、检索词、标签及保留状态一起转移。SQLite 在一次事务内更新事件、原文、检索、使用记录和归档收据。原会话、历史意图标签和会话绑定照原记录保存，下一轮仍按当时的选择和分类决定归档。已退出使用的事件移动后仍保持退出状态。历史工具结果可能已经进入 DSH 对话，审计时仍可回看当时的会话。

事件须能追溯到一个已绑定的来源会话。无法确认原文归属、当前事件变化、工作摘要无效、历史操作引用或目标库记录冲突均会阻止移动。旧的工程向量任务会停止并交给现有清理队列，移入支持索引的工程库时登记新索引任务。若目标库仍有本事件上一次移动留下的向量清理任务，等清理完成后再移回，其他可用库不受影响。关键词查询随 SQLite 事务更新。

移到会话未绑定的库时，原会话不会获得该库的读取权限。要在原会话检索这条事件，需要单次选择目标库。原会话游标保持不变，旧轮次不能作为新内容重复提交。若已有同一轮未确认的本地重试，可能收到跨库冲突，需要核对目标库，不能强制重放。

## 验证记录

本轮新增 `backend/tests/test_chat_event_moves.py` 和 `experiments/dsh-local/plugins/service-bridge/test/archive-correction.test.mjs`。后端在原有归档纠正文件及 `backend/app/services/turns.py` 中复用手动封存与迁移事务。管理端新增 `GET /libraries/{library_id}/events/{event_id}/archive-destinations`，仅返回可选库的 ID、名称、类型、首选标记。保留原单目标接口。桌面和 Web 面板均使用新列表，确认时再次校验事件修订与目标资格。未更改意图识别、原生 DSH 和数据库结构。

使用官方桌面宿主、无界面 Chromium、临时 SQLite 和合成 Chat 会话，验证了取消、选择未绑定的 Notes 自建库、封存并移动、展开原文及移回 Chat。自动化测试还覆盖同名库、目标库权限、陈旧操作、精确清理阻塞和写入后强制失败回滚。

从仓库根目录运行专项回归。

```powershell
Set-Location D:\computer\MemoryHub\backend; .\.venv\Scripts\python.exe -m pytest tests/test_chat_event_moves.py tests/test_session_library_bindings.py -q
```

```powershell
node experiments/dsh-local/plugins/service-bridge/test/archive-correction.test.mjs
```

## 早期版本记录

从仓库根目录启动后，创建绑定测试项目库的会话，先发工程消息，再发明确闲聊，让工程事件封存。在工程库打开该事件，预览并确认移到 Chat。核对目标库仍能展开原文、源库时间线已移除该事件，再用同一操作移回。首版只支持移动整个已封存事件，单轮拆分与更正历史列表留待后续。

```powershell
.\experiments\dsh-local\start-dsh.ps1 -SessionLibraries
```

| 变更 | 文件 |
| --- | --- |
| 服务端校验、移动事务及旧索引清理 | `backend/app/{api,schemas}/libraries.py`、`backend/app/{services,repositories}/engineering.py` |
| DSH 预览、确认和定位到目标库 | `experiments/dsh-local/plugins/service-bridge/src/{index,event-detail,event-detail-client,client}.ts` |
| 临时 SQLite 回归 | `backend/tests/test_session_library_bindings.py` |
| 文档 | 本页、多库时间线及开发路线 |

沿用现有 SQLite 数据表和索引工作流程。无架构变更。

Chrome 使用离线模型和临时 SQLite 验证双向移动，移前预览没有改变归属，移动后从同一事件 ID 回读原文。后端完整回归 228 项通过、31 项跳过。DSH 界面桥接和记忆工具回归 52 项通过。索引保护通过临时 SQLite 的任务状态验证。
