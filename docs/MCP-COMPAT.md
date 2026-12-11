# MCP 兼容层（`mcp/server.mjs`）

> 把 AgentMemory 资料库的七个 `library_*` 工具以 MCP 方式暴露给 **DSH 之外**的客户端。
> **DSH 内部不要接这一层** —— 原生 `library_*` 工具就是正主，接进来只会多七个前缀重复的工具
> 与一份多余的后端缓存。本层的唯一用途是别的工具要读写这个库。
> 面向使用者/配置者的引导见 [MCP 配置](MCP-CONFIG.md)。
> 本文是**实现说明**，讲取舍与验证方法。

---

## 协议与结果约定

客户端先发 initialize，按返回版本协商，再发 notifications/initialized。三种版本均返回文本 JSON；2025-06-18 的成功工具结果另含 structuredContent。工具参数按 tools/list 的 inputSchema 校验，含布尔、字符串、枚举以及整数范围（limit 1–200；count 为正安全整数）；不转换字符串或未声明字段。参数不符/未知工具是 JSON-RPC -32602，业务失败为正常工具结果 isError=true。search/list 的 partial 与 warning 不可当作完整库的否定结论。

内置维护的两个脚本入口（DSH 和 MCP）都显式传当前本地库，不使用进程工作目录推断。只刷新本地索引；不探活远程服务、不检查备份、不出站。常规真实包入口测试见 README 的测试一节。

## 1. 它是什么

```
                    ┌─────────────────────────────────────────┐
  MCP client ──────▶│ mcp/server.mjs（stdio，一行一条 JSON-RPC）│
  (Claude Code,     │  initialize / tools/list / tools/call    │
   Codex, 另一个     └───────────────┬─────────────────────────┘
   DSH profile…)                     │ 复用，不复制
                                     ▼
                     lib/config.mjs  →  inspectConfig → effective
                     lib/backend.mjs →  BackendPool → LocalBackend / CloudBackend / ObsidianBackend
                     lib/publish.mjs →  runPublish
```

**不重写任何业务逻辑**：检索、路径校验、原子写、精准替换、云端镜像全部沿用插件内已有的 `lib/`。MCP 层只负责协议封包。所以「DSH 原生工具」与「MCP 工具」在语义上必须一致 —— 这是本层的验收标准，不是设计目标。

## 2. 为什么手写传输（而不是用 MCP SDK 的 server 包）

DSH 的 `node_modules/@modelcontextprotocol` 下只有 `core` 与 `client`（v2.2.0），**没有 `server` 包**：

```bash
node --input-type=module -e "import('@modelcontextprotocol/server')"
# → ERR_MODULE_NOT_FOUND
```

而 stdio 传输的协议本身极简：**一行一条 JSON-RPC 2.0 消息**。用 `node:readline` 切帧 + `JSON.stringify` 输出即可，代价是 30 行，收益是：

- 零新增依赖（插件 `docs/DUAL-MODE.md` 的硬约束第 4 条）；
- 不用为了一个桥去动 profile 的依赖树；
- 协议行为可完全审计（读得完的 200 行 vs SDK 的几万行）。

代价：`initialize` 的能力协商只实现到最小集（`tools`），不支持 `resources/subscribe`、`tasks`、sampling、elicitation。需要这些就换官方 SDK，届时只替换 `handle()` 与分帧层，`TOOLS` 数组可原样保留。

## 3. 协议面

| 方法 | 行为 |
|---|---|
| `initialize` | 回声客户端请求的协议版本（支持 `2025-06-18` / `2025-03-26` / `2024-11-05`）；`capabilities: { tools: { listChanged: false } }` |
| `notifications/initialized` | 握手后标记客户端已就绪，不回复 |
| `ping` | `{}` |
| `tools/list` | 七个工具；按返回的 inputSchema 严格校验入参 |
| `tools/call` | 走 `TOOLS[].run()` |
| `resources/list`、`prompts/list` | 返回空数组（不声明能力，但客户端偶尔会问） |
| 未知方法 | `-32601` |

### 结果封装规则

```mermaid
flowchart TD
  A[tools/call] --> B{run 抛错?}
  B -->|是| C["result.content=[text: {ok:false,code,message}]<br/>isError:true"]
  B -->|否| D{value.ok === false?}
  D -->|是| E["content + isError:true<br/>（无 structuredContent）"]
  D -->|否| F["content + isError:false（2025-06-18 另含 structuredContent）"]
```

三条要点：

1. **业务失败不升级成协议错误**。`PATH_ESCAPES_LIBRARY` 这类应当让模型看见并自行纠正，所以留在 `result` 里，只置 `isError:true`。
2. **`isError:true` 时不带 `structuredContent`** —— 遵守「声明了 `outputSchema` 就必须给 `structuredContent`」的对偶：本层没声明 `outputSchema`，出错时就别给结构化内容，避免客户端按 schema 校验失败。
3. 写与索引是两个结果。写入成功后若收尾失败，只重试维护；内置发布不检查服务或备份。

## 4. 实测记录（2026-11-15；obsidian 子进程往返为后续批次补充）

| 验证 | 命令 | 结果 |
|---|---|---|
| 纯管道喂三行 | `printf … \| node mcp/server.mjs` | 三行回包，`tools/list` 七项，`library_status` 返回 `mode=local` |
| 真实 MCP 客户端 SDK | `@modelcontextprotocol/client` + `client/stdio` 子路径 | `tools/call` 读文件成功（`totalLines:55`） |
| 通用客户端 spawn | `StdioClientTransport`（子路径 `@modelcontextprotocol/client/stdio`） | 七个工具正常列出、`library_status` 报出库根 |
| 路径逃逸 | `../../etc/passwd` / `/etc/passwd` / `..` | 分别 `PATH_ESCAPES_LIBRARY` / `ABSOLUTE_PATH_NOT_ALLOWED` / `PATH_ESCAPES_LIBRARY` |
| 写 + 替换 + 再读 | `library_write` → `library_replace` → `library_list` | `changed:true`；写后已清理冒烟文件 |
| 参数对齐 | 与 `index.js` 的 `register()` 参数表逐项比对 | 七组全部一致（含必填标记与新增 `ifMatch`） |
| obsidian 子进程往返 | `node scripts/test-mcp.mjs`（阶段二/三：进程内伪 Obsidian 服务，显式成对测试令牌，0 真实凭据） | 已验证：obsidian 会话七工具握手；probe:false 零出站；probe:true 只读 2 GET（0 PUT）；检索/列表/读取回读（读取带工具 `version`）；路径逃逸按结构化契约码包装（list → `OBSIDIAN_BAD_PATH`，read → `FILE_NOT_FOUND`）；写请求被拒（`OBSIDIAN_WRITE_FORBIDDEN` 且 0 PUT）；`library_publish` 回 `PUBLISH_OBSIDIAN_UNSUPPORTED`；缺省 `mode` 走 create 语义、闸序正确（版本未实证 → `OBSIDIAN_WRITE_NOT_VERIFIED`，`overwrite` 在 mode 闸即拦、0 新增请求） |

### 一个容易误判的细节

`@modelcontextprotocol/client` 的 **stdio 传输在子路径**，不在包根：

```js
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'   // ← 子路径，别从包根 import
```

包根导出的只有 `StreamableHTTPClientTransport` / `SSEClientTransport` / `InMemoryTransport`。写成 `import { StdioClientTransport } from '@modelcontextprotocol/client'` 会得到 `SyntaxError: does not provide an export named`。

## 5. 与 DSH 原生工具的关系

| | DSH 原生（`index.js`） | 本桥（`mcp/server.mjs`） |
|---|---|---|
| 给谁用 | DSH 会话 | **非 DSH** 的 MCP 客户端 |
| 工具名 | `library_search` | `library_search`（客户端按 server 名自己加前缀） |
| 配置来源 | profile config + 设置页（volatile 持有器） | 环境变量 |
| 后端实例 | DSH 进程内 `BackendPool` | 桥子进程内 `BackendPool` |
| 是否跑 DSH | 是 | **否**，只依赖仓库里的 `lib/` |

**不要**在 DSH 的 `cordis.patch.yml` 里加 `mcp-agentmemory-library` 条目。做了会得到：两套同名工具（原生 `library_search` 与 `mcp__agentmemory-library__library_search`）、一个常驻子进程、两份互不可见的后端缓存。DSH 里原生工具一直在，没有"缺一个 MCP 面"的问题。

两边同时读写同一个库是可以的（本地模式各自原子写，不会互相覆盖出半截文件），但**云端模式**下两个进程的镜像与 `.dsh-mirror.json` 是两份，TTL 内可能读到对方还没同步的旧快照 —— 调小 `AGENTMEMORY_CLOUD_REFRESH_TTL_MS`，或只让一边写。

## 6. 已知限制

1. 只实现 `tools` 能力；`resources` / `prompts` / `tasks` / sampling / elicitation 均未实现。
2. `library_publish` 仅本地模式（云端返回 `PUBLISH_CLOUD_UNSUPPORTED`；obsidian 返回 `PUBLISH_OBSIDIAN_UNSUPPORTED`）。
3. `command: node` 依赖 PATH；MCP 客户端会用裁剪环境启动子进程，**生产配置请写绝对路径**。
4. stdout 是协议信道，任何 `console.log` 都会破坏流。
5. 无状态：不保存会话级游标，每次 `library_list` / `library_search` 都重新扫库（与原生实现一致）。

## 7. 改这个文件时别破坏什么

- `apply()` 式的"永不 throw"在这里体现为 `handle()` 的 try/catch —— 每个 `tools/call` 都必须有回包。
- `TOOLS[].inputSchema` 与 `index.js` 的参数表是**同一份契约的两个副本**；改了插件参数，两边都要改，并用上文「参数对齐」的方法复验。
- 名字保持七个原样（不加前缀）：前缀由**客户端**按 server 名加，服务端自己再加一层就成了 `mcp__x__library_y` 之类的怪名。

## 8. Obsidian 模式（实验性）

stdio 与 DSH 原生工具共用同一 `ObsidianBackend`（`lib/obsidian-config.mjs` / `lib/obsidian-http.mjs` /
`lib/obsidian.mjs`）：直连本机 **Obsidian Local REST API**（按上游 5.6.0 源码对接）配置的 vault 非根子目录。
首个交付阶段为**只读**；创建按「独占写声明 + 上游版本实证」过闸，更新未开放 —— 门槛细节见
README「写入三阶段门槛」。**本版本未对真实 Obsidian 服务做过创建实证**：版本白名单为空，
生产创建保持关闭（`OBSIDIAN_WRITE_NOT_VERIFIED`），协议逻辑经内存夹具测试，实际写能力待
隔离真实服务的实证解锁。

环境变量（与插件配置一一对应，不进任何输出）。**本节针对 stdio MCP**：独立子进程没有 DSH
凭据存储，令牌只能来自启动环境。DSH 原生工具同时支持在设置页「Obsidian Local REST API
凭据」区保存凭据（写入宿主凭据存储，不回显）；环境凭据优先，二者不会跨来源混用：

| 变量 | 说明 |
|---|---|
| `AGENTMEMORY_MODE=obsidian` | 选 obsidian 后端 |
| `AGENTMEMORY_OBSIDIAN_URL` | REST 原点，字面回环 `https://127.0.0.1:<port>` / `https://[::1]:<port>`（不是 `/mcp/`） |
| `AGENTMEMORY_OBSIDIAN_FOLDER` | vault 内非根子目录，如 `AgentMemory`（逐段校验） |
| `AGENTMEMORY_OBSIDIAN_TIMEOUT_MS` | 1000–60000，默认 20000；约束**一次工具调用的整个网络操作** |
| `AGENTMEMORY_OBSIDIAN_ACCESS` | `read`（默认）/ `create` / `update`；请求权限上限 ≠ 实际写能力 |
| `AGENTMEMORY_OBSIDIAN_TOKEN` + `AGENTMEMORY_OBSIDIAN_TOKEN_ORIGIN` | stdio **成对必填**（DSH 原生可用设置页凭据替代，环境优先）；绑定原点与 URL 归一化后逐字相等，每次认证请求发送前精确核对 |
| `AGENTMEMORY_OBSIDIAN_ALLOW_HTTP` | `=1` 才接受明文回环 HTTP（仅受信启动环境显式开启；HTTPS 严格校验、绝不降级） |
| `AGENTMEMORY_OBSIDIAN_EXCLUSIVE_WRITE_SCOPE` | 阶段 2 的独占写声明，JSON `{"origin":…,"folder":…}`（origin 与 URL 相等、folder 等于或位于配置子目录之下） |

行为要点（与原生同一契约）：无代理、拒绝重定向、`Accept-Encoding: identity`（非 identity
响应拒绝）、流式字节预算（单响应 2 MiB / 整次 64 MiB）、调用内请求/目录/篇数上限（850/160/640、
并发 8）；`library_status` 无 probe 恒零出站，`probe:true` 恰好 **2 个只读 GET**（getStatus +
列举配置目录），结果带 `versions` 与 `folderCheck`（`ok` / `undetermined` / `empty`），探测失败
折叠进 `probe:{ok:false,code,message}` 返回不抛错，**绝无写探针**（`write` 恒为 null）；上游
目录 404 的"不存在 vs 空/未索引"歧义报 `OBSIDIAN_DIR_UNDETERMINED`；`library_publish` 返回
`PUBLISH_OBSIDIAN_UNSUPPORTED`；默认拒绝一切写（`OBSIDIAN_WRITE_FORBIDDEN`），写排队期间配置
变化即取消（`OBSIDIAN_WRITE_CANCELLED`）。读取面：`library_read` 的逃逸路径（`../x`）经片段
匹配最终 `FILE_NOT_FOUND`，`library_list` 的逃逸才报 `OBSIDIAN_BAD_PATH`（别写反）；精确 404
落**库内**片段匹配，`AMBIGUOUS_PATH` 候选为库内相对路径。5.6.0 的笔记 JSON 返回原始
`path`，不对它再次 URL 解码。内容 `version` 是 SHA-256 的前 6 个十六进制字符，和响应
JSON 表示的 HTTP `ETag` 不同；AgentMemory 核对它是否匹配正文，再将其转换为统一的内部
版本。**上游只有 24 位内容标识，可能碰撞**。工具的 HMAC 仅绑定目标和上游版本，不会增强
这个标识对不同正文的区分能力；它既不表示用户同意，也不是启用更新的充分条件。

写路径闸门（顺序即错误码序列，任一闸拒绝即 **0 出站**）：退役/配置变化（`OBSIDIAN_WRITE_CANCELLED`）
→ 内容校验（`BAD_CONTENT`）→ 索引生成物拒绝（`INDEX_FILE_WRITE_REFUSED`）→ 路径校验
（`OBSIDIAN_BAD_PATH`）→ access（read → `OBSIDIAN_WRITE_FORBIDDEN`）→ 独占声明（缺 →
`OBSIDIAN_SCOPE_NOT_DECLARED`；不符 → `OBSIDIAN_SCOPE_MISMATCH`）→ mode（缺省按 `create`；
overwrite/append → `OBSIDIAN_UPDATE_NOT_PERMITTED`；MCP 非法枚举在分派前已被拒绝）→ create 携带
ifMatch → `OBSIDIAN_UPDATE_NOT_PERMITTED` → 上游版本白名单（getStatus 取 `versions.self`，
不在白名单 → `OBSIDIAN_WRITE_NOT_VERIFIED`；生产白名单恒空）→ 逐级列举核验父目录（不自动
建目录，404 → `OBSIDIAN_DIR_UNDETERMINED`；大小写别名 → `OBSIDIAN_CONFLICT`）→ `PUT` +
`If-None-Match: *`（412 → `FILE_EXISTS`；已发送后超时/断连 → `OBSIDIAN_WRITE_OUTCOME_UNKNOWN`，
绝不重试）。按 5.6.0 源码：创建成功 = **204 + ETag**（新内容版本），**非 204 的 2xx 一律按
协议不符拒绝**（fail-closed）；工具 `ifMatch` 只接受单个强 ETag（由本后端签发），创建成功
返回 HMAC 绑定「路径 + 上游内容版本」的工具 `version`。`library_write` / `library_replace`
已新增可选 `ifMatch` 参数（更新闸未开放，传了也不解锁）；obsidian 模式 `library_write` 省略
`mode` 按 `create` 处理（本地/云端缺省仍为 `overwrite`，非法枚举在 MCP 参数检查时报 -32602）。

自测：`node scripts/test-mcp.mjs` —— stdio 冒烟已改为**显式临时根 + 清洗 `AGENTMEMORY_*` 环境**，
不继承真实 Obsidian/云端凭据；只读 23 项断言（`--write` 时 26 项），其中 obsidian 部分是两个
**子进程往返**（阶段二 probe/读写/拒写/publish，阶段三缺省 `mode=create` 闸序）；obsidian 模式
的协议细节另由 `test/obsidian-http.test.mjs` / `test/obsidian-backend.test.mjs` /
`test/obsidian-write.test.mjs` 用内存夹具覆盖。
