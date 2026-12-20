# EM-014-B 向量存储对照

## What Changed

用同一批 512 维合成向量比较 SQLite BLOB、从 SQLite 加载到内存的精确排序、Chroma 本地持久化 HNSW。MemoryHub 正式库当前保存工程事件和字面检索资料。该实验使用独立的测试目录。

| 总向量数 | 当前项目有效且封存 | SQLite 每次读取 p50 / p95 | SQLite 内存热查询 p50 / p95 | Chroma p50 / p95 | SQLite / Chroma 磁盘 |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 1,000 | 600 | 13.5 / 21.1 ms | 0.08 / 0.12 ms | 6.9 / 13.8 ms | 4.2 / 6.9 MB |
| 10,000 | 6,000 | 123.2 / 216.7 ms | 0.97 / 1.79 ms | 38.0 / 73.8 ms | 41.6 / 29.9 MB |
| 30,000 | 18,000 | 328.3 / 398.9 ms | 2.94 / 5.30 ms | 149.3 / 206.4 ms | 124.9 / 81.4 MB |

每档四次预热、32 次单条查询，返回前十。SQLite 每次从库按范围取 BLOB，再用 NumPy 做精确排序。Chroma 1.5.9 使用余弦 HNSW、`ef_search=100` 和三项元数据过滤。磁盘统计为测试文件当时的大小，包含各自的元数据和索引。SQLite 使用默认 4 KiB 页。结论与表结构、向量长度和 Chroma 索引配置有关。耗时排除 Embedding 计算、界面和 HTTP。

SQLite 内存结果来自重新打开数据库后的单项目快照。三档快照加载分别花了约 9、93、348 ms，向量矩阵约占 1.2、12.3、36.9 MB 内存。查询计时从快照建好后开始，正式接入仍需设计更新失效和返回前的状态核对。

两个库的过滤结果无越界。Chroma 与精确前十在本组查询中完全重合。测试只改变 SQLite 的状态时，Chroma 仍能召回旧的有效记录。更新 Chroma 的元数据后记录退出查询。SQLite 删除事件会级联删除向量，Chroma 副本需要单独删除。新进程重开两个库后，删除仍然生效，剩余向量可查。

### 合成文本召回

FastEmbed 0.9.1 在本机运行 `BAAI/bge-small-zh-v1.5`。8 条合成事件中，3 条未预存的中文转述有 **1/3 排首位、2/3 进入前三**。两条无目标查询的纯向量排序仍返回候选，需在后续评估能返回空结果的规则。模型缓存实测约 95.2 MB。首次下载及加载约 22.8 秒，模型就绪后生成 8 条事件和 5 条查询向量耗时约 0.17 秒。远程对照因测试环境缺少 `SILICONFLOW_API_KEY` 未执行，没有远程召回数据。

## Files Changed

- `evals/compare_vector_storage.py` 新增存储、查询、过滤、删除和重开实验。
- `evals/compare_embeddings.py` 新增固定合成文本上的本地模型与可选远程对照。
- 本文记录复验步骤和实测结果。

## Why

SQLite 可以直接存向量。把事件状态与向量放在同一数据库，读取时可以联表过滤，删除可以使用外键级联，更新与失效可围绕同一份事实处理。 [SQLite 外键文档](https://sqlite.org/foreignkeys.html)

Chroma 提供近似近邻索引、相似度查询和元数据过滤，适合候选范围大、扫描成本高的场景。`PersistentClient` 可嵌入本地应用，持久化目录内有 Chroma 的 SQLite 数据和向量索引。MemoryHub 采用它时，项目事件仍由现有 SQLite 管理，额外索引需要同步和重建。 [Chroma 持久化结构](https://cookbook.chromadb.dev/core/storage-layout/) · [Chroma HNSW 设置](https://docs.trychroma.com/docs/collections/configure)

## How to Test

从仓库根目录创建独立环境，并安装本次实验版本。

```powershell
.\backend\.venv\Scripts\python.exe -m venv .\experiments\dsh-local\.state\em014-b\venv
```

```powershell
.\experiments\dsh-local\.state\em014-b\venv\Scripts\python.exe -m pip install fastembed==0.9.1 chromadb==1.5.9 numpy==2.5.4
```

每次对比使用一个新目录，避免上次索引影响数据。

```powershell
.\experiments\dsh-local\.state\em014-b\venv\Scripts\python.exe evals/compare_vector_storage.py .\experiments\dsh-local\.state\em014-b\storage-new
```

```powershell
.\experiments\dsh-local\.state\em014-b\venv\Scripts\python.exe evals/compare_vector_storage.py .\experiments\dsh-local\.state\em014-b\storage-new --verify
```

本地文本召回复验如下。添加 `--remote` 后，程序仅在设置了 `SILICONFLOW_API_KEY` 时向硅基流动发送脚本内固定的合成文本。

```powershell
.\experiments\dsh-local\.state\em014-b\venv\Scripts\python.exe evals/compare_embeddings.py .\experiments\dsh-local\.state\em014-b\model-cache
```

## Known Limitations

存储测试使用合成簇向量、单进程顺序查询和同一台 Windows 机器。本次规模和精确重合率不能外推到大规模、多并发或真实工程语料。Chroma 使用单集合和项目过滤，按项目分集合时耗时可能不同。Chroma 数字未计入应用从 SQLite 核对事件资格的额外时间，SQLite 热缓存数字未计入状态改变后的失效或重建成本。

## Architecture Impact

None。新增依赖仅安装在实验环境。正式运行仍使用现有 SQLite。

## Suggested Next Smallest Step

用上述结果选择首版向量存储，再验证一条真实工程事件从封存到 Release 和 Delete 的完整路径。
