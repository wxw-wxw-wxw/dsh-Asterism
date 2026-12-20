# 增量轮次采集与正式事件协调

本插件将明确启用项目的完整轮次保存为**待整理原文**。默认仅采集，不调用模型；明确增加 `AnalyzeEvents` 后，才进行分析并写入正式 EngineeringEvent。每个会话独立维护状态，不改变有效模型上下文。

## 启用条件

1. 在 MemoryHub 后端创建项目，主目录与 DSH Session 的 `cwd` 精确匹配；默认不记录。
2. 用户明确开启该项目的 `capture_enabled`。
3. 加载插件时明确提供该项目 ID。默认启动脚本不加载采集插件，也不自动开启后端记录开关。

当前本地启动器仍以 `test-workspace` 为默认工作目录。可复制示例将项目 ID 换成实际 ID；再次使用 3080 前先停止已有实例：

```powershell
pwsh -NoProfile -File D:\computer\MemoryHub\experiments\dsh-local\start-dsh.ps1 -Probe -Bridge -CaptureProjectId 00000000-0000-0000-0000-000000000000
```

全零 ID 仅为占位符，不会创建项目。正确启用后等待 `[memoryhub-turn-capture]` 的 `state: ready`，再开始需要采集的对话。首次建立基线之前的历史不导入，跨越基线的半轮也不保存为完整轮次。

插件配置：`projectId` 必填；`backendUrl` 默认 `http://127.0.0.1:8000`，仅接受本地 HTTP origin；`stateDirectory` 默认本实验 `.state/capture/`；`intervalMs` 默认 2000，至少 100。当前每个插件实例绑定一个项目，每个项目暂存目录只允许一个进程拥有。

### 显式启用自动分析

在项目记录已经由用户开启、替换示例 ID 并停止旧实例之后，可使用：

```powershell
pwsh -NoProfile -File D:\computer\MemoryHub\experiments\dsh-local\start-dsh.ps1 -Probe -Bridge -CaptureProjectId 00000000-0000-0000-0000-000000000000 -AnalyzeEvents
```

这会在新轮次增加模型分析费用，预算沿用 [分析模块](../turn-analysis/README.md)。只给项目 ID 而不加该开关仍只暂存；字符串形式的分析开关会被拒绝。当前受管实例没有开启真实采集或分析。

关闭、闲置或卸载仅停止处理，当前事件保持进行中；话题切换或用户调用后端 `/streams/{session_id}/close` 才封存。再次启动同一会话会从 SQLite 获取当前事件继续。

## 实际流程

```text
读取项目开关与绑定目录
  → 建立首次来源基线
  → 原生 SessionQuery 回读完整轮次
  → 再核对项目状态
  → 写入独立副本、刷新文件、回读校验
  → 发布本会话处理位置
```

- 使用原生 `readSession()`，不调用已弃用的同步 Session 历史读取接口。`session/created` 与 `turn/end` 触发扫描，定时扫描用于重试。
- 只处理完整的 `turn/start` 到匹配 `turn/end`，多模型 Step 不会被当成多轮。取消或中断的原生结束原因照实保存，不代表任务成功。
- 保存范围是轮次内部的原始事件，包含消息、工具关系和原生注入；轮外设置记录不被收集。`role=user` 与 `source.kind=user` 不等价。
- 只读取精确匹配的项目目录；目录不存在、父目录、其他项目、子 Agent 辅助会话均不授予正文采集权限。Fork 的继承前缀不重复收集。
- 后端错误、来源不可读或副本冲突时不推进该轮位置；一个会话失败不阻止其他会话处理。诊断不输出消息、工具参数、工具结果或上游错误正文。
- 热来源与冷来源可能仅差 DSH 补出的 `delegationDepth: 0`；校验兼容该默认值，副本继续使用首次登记的来源头，保证重试内容稳定。其他字段差异仍拒绝。

## 暂存与恢复

```text
.state/capture/<项目 ID 的 SHA-256>/
  owner.lock
  state.json
  <会话 ID 的 SHA-256>/turn-<startSeq>-<endSeq>.json
```

路径不直接使用外部 ID。每个副本包含项目 ID、来源头、原生 turn / seq 边界、结束原因及完整 JSON 事件。`state.json` 仅包含绑定、项目状态修订和会话处理位置，不保存重复正文。

若副本已写好但位置提交失败，重试核对同一路径内容后继续，不产生第二份。重启后可从 DSH 的持久化日志回补**已登记会话**，不必把该会话重新加载到 UI；若原始日志缺失且轮次尚无副本，则不能凭空恢复。暂存副本不依赖原日志继续存在，但尚无独立管理界面。

项目关闭后不新增正文。恢复启用时重新建立基线，关闭期间的对话不追溯采集。本版保守地使用 Project 的 `updated_at` 检测是否经历授权变化：**修改项目名称也会导致未采集部分重新建立基线**。已确认的暂存副本不会因此删除；这是首版明确限制，不是完整授权世代机制。

正常卸载释放进程锁；进程崩溃后下次启动仅在原 PID 已不存在时回收锁。损坏的状态文件或仍存活的拥有者会阻止接管，不自动清空检查点。文件刷新与回读不代表已经验证断电、磁盘损坏或网络文件系统语义。

## 验证

在 `experiments/dsh-local/` 运行：

```powershell
node --experimental-strip-types --test plugins/turn-capture/test/*.test.mjs
```

测试不调用模型。覆盖并行会话、首次跳过、半轮、重复扫描、工具与注入来源、项目范围、关闭/恢复、服务中断、写副本后崩溃、来源冲突、真实 DSH 磁盘冷回补、Fork、插件卸载重载和实际 CLI 加载。

## 边界

待整理 JSON 是 Host 的采集恢复材料，正式事件仍存 SQLite。开启分析后先缓存成功结果，再原子提交；确认收据后清理暂存，写库失败重用缓存。删除标记只清理重复输入，不恢复事件。原文副本现在同时固化该轮会话模型选择，未知且未登记的旧会话不会被全量导入。后端项目校验不等于身份认证或完整 Agent Policy。

若分析失败、被取消或进程在模型调用期间退出，该轮暂停，不自动付费重试；同一会话后续轮次等待，其他会话继续。显式重试前先停止拥有者，然后替换项目/会话和 end seq：

```powershell
node --experimental-strip-types D:\computer\MemoryHub\experiments\dsh-local\plugins\turn-capture\scripts\retry-analysis.mjs --project-id 00000000-0000-0000-0000-000000000000 --session-id session-example --end-seq 42
```

脚本先查收据，已提交或已删除时只清理暂存；已有成功分析时保留它，重启直接重试写库；其余情况才清除该轮分析状态，保留原文并允许下次重新分析，可能增加一次费用。存活拥有者会阻止脚本执行。

用户在分析期间改元信息、封存、Release 或删除，旧建议会被拒绝并暂停。Host 离线时，正式删除后的未确认暂存需要等 Host 再次运行清理；不承诺跨系统即时删除所有副本。真实模型语义、搜索、管理 UI 与上下文替换仍未验收或实现。

历史采集记录见 [EM-006](../../../../docs/MemoryHub_工程记忆增量采集_EM006.md)，当前正式协调与完整文件清单见 [EM-007-B](../../../../docs/MemoryHub_工程记忆正式事件协调_EM007B.md)。

EM-011-H 新增 `memoryhub/turn-archived` 进程内通知：只在 accepted 写入或恢复收据确认并清理暂存后发出项目、会话和 endSeq；实际存在 sealed_event_id 才附带 sealedEventId。普通继续轮次不假称封存，deleted 不发此通知。可选[只读维护预检插件](../history-preview/README.md)消费它；本插件不会自动加载预检、执行历史替换或增加分析调用。响应丢失后读取 accepted 收据仍可发出封存标识，重复通知由消费者合并。
