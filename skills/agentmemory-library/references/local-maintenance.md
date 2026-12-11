# 本地脚本维护

以下入口都相对本 skill 的目录，不是系统全局命令。只在确认目标是有访问权限的本地库后运行；插件可用时，日常检索和写库仍用 `library_*`。此处的脚本不替代云或 Obsidian 后端权限。

## 选择库根

- 首选用环境变量 `AGENTMEMORY_ROOT` 指定**已存在的绝对路径**。
- 或用 `AGENTMEMORY_CONFIG` 指向 JSON，所需字段只有 `localRoot`；旧文件可继续显式传入，不需要填远端信息。也可在 `~/.config/agentmemory-local.json` 放只含 `localRoot` 的配置。Windows 下库根和显式配置路径都要有盘符，拒绝根相对路径和 UNC。
- DSH/MCP 自行解析当前配置，独立脚本不继承其工具状态；首次使用先用 `library_status` 核对目标，再显式指向同一个本地库，不要把云镜像当写入目标。

## 检索与索引

```text
node scripts/search.mjs 掉盘 NVMe
node scripts/search.mjs --list 经验库
node scripts/search.mjs --recent
node scripts/search.mjs --show "条目标题" --lines 20-40
node scripts/sync.mjs --index
node scripts/publish.mjs --check
```

`search.mjs` 直接查当前本地文件；刷新索引不是检索到新文件的前置条件。`sync.mjs --index` 只重建 `_索引.md` 和 `_index.json`。`publish.mjs` 默认也是刷新本地索引，`--check` 只读、不重建，`--verify` 重建后回读核对，`--no-verify` 保留为兼容选项；`bash scripts/publish.sh` 是兼容入口。没有隐式上传、服务探活或备份任务。插件和 MCP 默认运行包内的同一个 Node 入口，显式传入当前 local 库。若手动配置其他受信脚本，行为以该脚本为准。

独立 WebDAV 传输已退役：无参数 `sync.mjs`、旧下载/清理选项及 `upload.mjs` 的传输模式会以非零退出，不执行网络请求或删除。需要云端读写时使用插件当前配置的云后端；不要复活备份脚本里的旧传输逻辑。旧状态文件的保留/清理不由这些入口负责。

## 定时归档与回填

先用 `AGENTMEMORY_MEMSEARCH_CONFIG` 指定项目清单（默认 `~/.config/agentmemory-memsearch.json`）。例如：

```json
{
  "host": "desktop",
  "projects": [{"path": "C:/work/project", "label": "project"}]
}
```

`host` 可选，用于将不同主机的产物隔开；`label` 在同一归档命名空间内应唯一。没有内置项目清单；定时归档须设置清单，手工单项目可用 `--only <绝对路径>`。迁移时保留原有 `host` 和 `label`，才能沿用原归档目录。输出在 `memsearch归档/[host/]<项目>/<日期>.md`；生成物不手改，需要人工结论时另建主题/经验条目。

```text
node scripts/archive-memsearch.mjs --list
node scripts/archive-memsearch.mjs --check
node scripts/archive-memsearch.mjs --only C:/work/project
```

`--list` / `--check` 均不写；真正归档会保留原会话锚点，把摘要占位符与真实摘要分开输出。发布索引可独立执行。Windows 的 `scripts/archive-memsearch-local.cmd`、Linux 的 `scripts/cron-upload.sh` 保留原入口名，均不带参数，只做本地归档和索引，不做独立同步，也不调用摘要模型。归档失败仍会尝试更新已有索引，但不会把整次任务报成成功。可用 `AGENTMEMORY_NODE` 显式指定 Node；日志在 Windows 的 `%USERPROFILE%/.local/state/agentmemory-library/archive.log`，Linux 的 `${XDG_STATE_HOME:-$HOME/.local/state}/agentmemory-library/upload.log`。既有计划任务需要能解析本地库根；旧 WebDAV 配置不会被自动选中。如需迁移，先核对实际目标，不要为试运行触发真库的任务。此处不会安装、改期或执行系统级备份。

回填缺失摘要是另一个任务：`backfill-memsearch-summaries.py` 不加参数或加 `--dry-run` 均为只读预览。只有显式 `--apply` 才能读取对应会话内容并交给当前配置的摘要命令，可能出网或计费；仅在用户要求、会话数据可交给该路由且源日记停止写入时运行，先用 `--limit` 限定条数。执行时必须通过 `--sessions-root` 或 `AGENTMEMORY_SESSIONS_ROOT` 指定可信会话根，只回填根下 session ID 与 `session.vN.jsonl.zstd` 路径相符的锚点。解压命令由 `AGENTMEMORY_ZSTD` 或 PATH 指定。检测到源文件变更会保留并跳过；这不是对外部并发写入的原子保证。不知道生效路由时不要猜、不改路由或试探调用。回填修改的是 memsearch 日记；要让修复后的摘要入库，之后再归档一次。
