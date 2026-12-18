# dsh-agentmemory-library

把 **AgentMemory 资料库**（跨会话工作记忆归档）的读写注册成 DSH 原生工具。
装上之后，任何会话都能直接调 `library_search` / `library_read` / `library_write` 等工具，
不必再让模型记得去 `bash` 里跑 `search.mjs`。

**0.3.0 起支持双模式**（`local` / `cloud`）；当前版本新增第三种模式 **`obsidian`（实验性，默认只读）**：

| 模式 | 真源 | 读 | 写 | 适用 |
| --- | --- | --- | --- | --- |
| `local`（默认） | 本机目录 | 直接读磁盘 | 直接落盘（原子写） | 库就在这台机器上（现状） |
| `cloud` | WebDAV | 读**本地镜像缓存**（按 TTL 与服务端对账） | 先 `PUT` 到 WebDAV，成功后再更新镜像 | 库在 NAS / Nextcloud / 自建 WebDAV 上 |
| `obsidian`（实验性） | Obsidian Local REST API（本机回环） | 每次调用直连 REST，逐层列举 + 逐篇读取 | 分阶段过闸：共享库只读；独占隔离目录可创建（需实证解锁）；更新未开放 | 库就是本机 Obsidian vault 的一个非根子目录 |

模式切换只改一个配置项（`mode`），下一次工具调用立刻换后端，**不需要重启**。

## 为什么是插件

日常检索、列表、读取、写入和替换由 DSH 原生工具或下文的 MCP 入口执行，共用 `lib/` 的后端实现，不需要安装或启动旧脚本。云端写入由后端提交到 WebDAV；检索使用本地镜像，离线返回的 `stale: true` 不能证明服务端没有匹配。

[AgentMemory skill](skills/agentmemory-library/SKILL.md) 记录何时查证、何时归档，以及如何区分写入成功和索引维护。skill 自带的脚本只作[本地兼容回退和维护](skills/agentmemory-library/references/local-maintenance.md)，不再独立传输 WebDAV。可选的本地 `library_publish` 仍会调用所配置的维护脚本；它不是写库或检索新内容的前置条件。

## 给 DSH 之外的客户端：MCP 兼容层

同一个插件的读写逻辑还能以 **MCP** 的方式对外提供（`mcp/server.mjs`，stdio、零依赖）。
**它只服务非 DSH 的 MCP 客户端** —— Claude Code / Codex / Cursor / n8n / 独立脚本。
在 DSH 内部请直接用原生 `library_*` 工具，**不要**把这一层注册成 DSH 的 mcp-client：
那只会多出七个前缀重复的工具和一份多余的后端缓存。

- 业务逻辑**完全复用** `lib/`，两条接入面的语义、路径校验、错误码一致；
- 客户端侧工具名就是原名（`library_search` 等），前缀由客户端按 server 名自己加；
- 配置走环境变量（`AGENTMEMORY_*`），与插件配置一一对应。

**配置指引**：[docs/MCP-CONFIG.md](docs/MCP-CONFIG.md) —— 环境变量全表、Claude Code / Codex /
Cursor / Cline / n8n / 自写脚本六种接法、密码不落盘的三种做法、排错表。

实现说明与实测记录：[docs/MCP-COMPAT.md](docs/MCP-COMPAT.md)；自测：`node scripts/test-mcp.mjs [--write]`。

## 安装

已安装 DSH CLI 时，直接用 GitHub 链接安装，不用克隆仓库、构建或打包。在 Bash 或 PowerShell 中执行：

```sh
dsh plugin --profile web add "https://github.com/kmizmal/dsh-agentmemory-library#master"
```

`web` 是示例 profile，可换成你要安装的 CLI profile。这个链接跟随 GitHub 的 `master` 分支，
锁文件会记录本次安装解析到的提交，不会在每次启动时自动更新。

如果该 profile 的宿主已在运行，安装后重启它；否则直接启动即可。本包声明 `engines.dsh: ^0.3.0-rc.3`，在 DSH 0.3.0-rc.3 上验证；0.3.0 起工具执行器是根注册表（`@deepseek-ai/dsh-tool-registry-native`），已按新 API 适配。开发与本地打包验证见[测试](#测试)。

## 设置页

**需要重启宿主**：`client.js` 是这次新增的浏览器半端，DSH 在启动时装配客户端模块表，
运行中的进程不会自己发现新 bundle（服务端 `index.js` 同理）。重启后进入
**设置 → 资料库**（左侧导航里的一项，`settings.section` 槽）。

> 服务端行为（工具、后端切换）在 `apply()` 重新执行后生效；客户端页要等重启。

页面结构：

```
资料库 · 存储模式
[ 本地模式 ] [ 云端模式（WebDAV） ]        ← 模式切换
┌────────────────────────────────────┐
│ 库根目录（绝对路径） *              │    ← 本地模式只显示这一项
│ /data/notes/AgentMemory             │
└────────────────────────────────────┘
┌────────────────────────────────────┐
│ WebDAV 地址 *                       │    ← 云端模式显示 url/账号/密码
│ 账号 *                              │
│ 密码 / 应用密码 *                   │
│ ▸ 高级（镜像目录 / 刷新间隔 / 超时 / 重试 / TLS）
└────────────────────────────────────┘
[保存设置] [撤销改动] [测试连接] □同时测试写入 [立即刷新镜像]
```

**改动了才会亮**：

- 页面打开（或撤销后台账干净）时，「保存设置」是**禁用**的；任何一个控件（模式、输入框、
  数字框、密码框、TLS 复选框）与初始值不同，按钮立即变可点，并在按钮上方出现
  「有 N 项未保存的改动 —— 点「保存设置」让它生效」。
- 保存成功：提示消失、按钮回到禁用，**当前值成为新的初始值基线**。
- 保存失败/校验失败：草稿与提示都保留，按钮仍可点。
- 把改动改回初始值：按钮自动禁用、提示消失；「撤销改动」一键回到基线。
- 注意：TLS 复选框与安全模式选择都算改动；「同时测试写入」只是测试参数，不进配置、不算改动。

交互要点：

- **条件字段**：选「本地模式」只出现库根目录；选「云端模式」只出现 WebDAV 三项（+ 高级项）。
  另一组的已填值不会丢，切回去还在。
- **必填校验**：本地模式要求库根目录绝对路径；云端模式要求地址（`http(s)://`）、账号、密码。
  密码已保存过时可以留空（占位符会写「已保存（留空表示不修改）」）。
  错误显示在对应输入框下方；宿主侧还会再校验一次（权威判定）。
- **保存提示**：成功 → 绿色 toast「已保存，后端已切换到「…」模式」；失败 → 红色 toast 说明
  是宿主拒绝（revision 冲突）还是网络异常。没有改动时提示「没有改动，未写入配置」。
- **测试连接**：**保存前**就能试。云端会真的发一次 `PROPFIND`，可选再 `PUT`+`DELETE`
  一个探针文件验证写权限；返回延迟、错误码（`CLOUD_AUTH_FAILED` / `CLOUD_UNREACHABLE` / …）。
- **一键导入**：从 `~/.config/agentmemory-webdav.json` 读旧配置（url / 账号 / 密码 / localRoot）。
- **状态卡**：当前生效库根或镜像目录、文件数、上次同步时间、密码是否已保存、最近的同步错误。

密码是 `role('secret')` 字段，**设置页永远读不到明文**（DSH 的远程读会脱敏），
"是否已保存"由 `/api/agentmemory-library/status` 回答。

## 配置项（`Config`）

两组字段**互斥**：`mode` 决定哪一组生效，另一组原样保留但不参与任何行为。

### 通用

| 键 | 类型 | 默认 | 必填 | 说明 |
| --- | --- | --- | --- | --- |
| `mode` | `local` \| `cloud` \| `obsidian` | `local` | 是 | 存储模式 |
| `root` | string | `''` | 否 | **兼容字段**，等价于 `local.root`（`local.root` 优先）。旧配置不用改 |
| `publishScript` | string | 包内 Node 入口 | 否 | 默认运行包内 `skills/agentmemory-library/scripts/publish.mjs`，只维护当前本地库。可显式指定受信的 JS 或兼容 .sh 脚本。 |
| `defaultLimit` | number | `10` | 否 | 检索/列表默认条数 |
| `maxReadBytes` | number | `524288` | 否 | 整篇读回的字节上限 |
| `publishTimeoutMs` | number | `120000` | 否 | publish 超时 |
| `guidance` | boolean | `true` | 否 | 是否注入 system prompt 用法段 |

### 本地模式（`mode=local`）

| 键 | 类型 | 默认 | 必填 | 说明 |
| --- | --- | --- | --- | --- |
| `local.root` | string | `''` | 否（但填了就必须是绝对路径） | 库根目录。留空时按 `AGENTMEMORY_ROOT` → 旧配置 `localRoot` → 内置默认路径解析，保持旧行为 |

### 云端模式（`mode=cloud`）

| 键 | 类型 | 默认 | 必填 | 说明 |
| --- | --- | --- | --- | --- |
| `cloud.url` | string | `''` | **是** | WebDAV 根地址，指到**库目录**（不是服务器根），建议以 `/` 结尾。**不能**把账号密码写在 URL 里（`user:pass@` 会被拒） |
| `cloud.username` | string | `''` | **是** | WebDAV 账号 |
| `cloud.password` | string（secret） | `''` | **是** | 密码 / 应用专用密码。只写不回显 |
| `cloud.cacheDir` | string | `''` | 否 | 本地镜像目录（绝对路径）。留空 = `~/.cache/dsh-agentmemory-library/<URL sha1 前 12 位>` |
| `cloud.refreshTtlMs` | number | `60000` | 否 | 镜像刷新间隔（0 = 每次工具调用都对账，范围 0–3600000） |
| `cloud.timeoutMs` | number | `20000` | 否 | 单次 WebDAV 请求超时（1000–600000） |
| `cloud.retries` | number | `2` | 否 | 网络类失败/5xx 的重试次数（0–5） |
| `cloud.insecureTls` | boolean | `false` | 否 | 跳过 TLS 证书校验（自签名/内网服务器才开） |

直接改 profile 配置也可以（示例）：

```yaml
- id: agentmemory-library
  name: dsh-agentmemory-library
  config:
    mode: cloud
    cloud:
      url: https://dav.example.com/dav/AgentMemory/
      username: alice
      password: '******'
      cacheDir: /home/alice/.cache/agentmemory-mirror
      refreshTtlMs: 60000
```

### 云端服务端要求

| 服务端 | 要点 |
| --- | --- |
| copyparty | 客户端只发 `PROPFIND Depth: 1`；copyparty 默认对 `Depth: infinity` 回 403 `propfind-finite-depth`，因此**不需要**为它开 `dav-inf`。写入要给卷 **`d`（delete）** 权限：给 `rwd` 时客户端带 `X-OC-Mtime` 头可同名覆盖，只给 `rw` 时覆盖写会被另存成 `xxx-时间戳.md`，插件回读对不上会报 `CLOUD_WRITE_NOT_APPLIED`；也可以直接用卷标志 `daw`。经 Cloudflare 时开 `no-html`（CF 会在响应尾注入脚本，破坏 PROPFIND 的长度/内容）并配 `rproxy:1` + `xff-hdr` |
| Nextcloud / ownCloud | 地址形如 `https://host/remote.php/dav/files/<用户>/<目录>/`；建议用「应用专用密码」而不是登录密码 |
| nginx-dav / Apache mod_dav | 需要放开 `PROPFIND / GET / PUT / MKCOL / DELETE`；`client_max_body_size` 要大于最大单篇文档 |

自签名证书（内网 NAS）打开高级里的「跳过 TLS 校验」；正式证书不要开。

## Obsidian 模式（实验性）

在 `local` / `cloud` 之外，`mode=obsidian` 让两个入口（DSH 原生工具与 stdio MCP）直连本机
**Obsidian Local REST API**（按上游 5.6.0 源码对接，coddingtonbear/obsidian-local-rest-api），把 vault 里一个
**已存在的非根子目录**当作资料库。工具收发的仍是库内相对路径；检索/列表/读取复用与本地模式
同一套纯函数语义（多词 AND、tag、`titlesOnly`、摘要、打分），两边结果不漂移。

它**不迁移数据**：vault 里的笔记就是真源，没有镜像缓存；`local` 仍是默认，
`local` / `cloud` 的行为与文档完全不变。

### 安全边界（读这段再配置）

- **只连字面回环**：`obsidian.url` 只接受 `https://127.0.0.1:<port>` 或 `https://[::1]:<port>`
  （是 REST 原点，不是 Obsidian 的 `obsidian://` 协议，也不是 `/mcp/`）。拒绝 userinfo、
  路径、query、fragment 与一切重定向；出站直连，不走代理。
- **HTTPS 严格校验**：证书不受信时请修复证书并把 CA 装进 Node 信任链，**不要**关闭校验、
  也不会自动降级 HTTP。明文 HTTP 仅在受信任的启动环境显式设置
  `AGENTMEMORY_OBSIDIAN_ALLOW_HTTP=1` 时被接受（且仍限回环）。
- **令牌与绑定原点必须成对**：Bearer 令牌（API Key，不带 `Bearer` 前缀）与绑定原点是一个
  不可拆分的组合。DSH 原生工具支持两种来源：启动环境
  `AGENTMEMORY_OBSIDIAN_TOKEN` + `AGENTMEMORY_OBSIDIAN_TOKEN_ORIGIN`，或在 DSH 设置页的
  「Obsidian Local REST API 凭据」区保存。**启动环境优先**：环境里只要成对提供了值，就完全
  使用环境凭据，页面凭据不参与；环境组合不完整/不合法/原点不匹配时直接报错，绝不回退到
  页面凭据，也绝不把一种来源的 Key 与另一种来源的原点拼在一起。stdio MCP 没有 DSH 凭据
  存储，只支持环境变量。
- **页面凭据不进普通配置**：设置页保存的 Key 写入 DSH 宿主凭据存储（独立记录），不进
  profile、`configForms`、状态摘要、日志或错误消息；接口只回来源、绑定原点与可写性等元数据，
  从不回显 Key。记录遵循宿主凭据存储的作用域：同一宿主存储可能被本插件的多个配置共用，
  不承诺按 profile 隔离或加密。轮换必须重新提交完整「Key + 绑定原点」；移除是显式确认的
  独立操作，只删除页面凭据，不改环境变量、不动任何笔记。
- **每次请求前核对绑定**：每次带认证的请求（含草稿试连/状态/工具调用）发送前都把规范化
  原点与凭据绑定原点**精确比较**，不同即拒发。改 URL 不会重新绑定旧 Key；换服务 = 同时
  更新环境凭据（重启）或重新保存页面凭据。
- **设置页试连只读、同原点**：obsidian 草稿的「测试连接」只做只读探测（getStatus + 列举配置
  目录，恰好 2 个 GET），`write` 恒为 `null`，绝无写探针；草稿原点与启动环境令牌绑定原点
  不一致时，草稿指向的服务**收到 0 个请求**，返回 `OBSIDIAN_ORIGIN_MISMATCH`。「立即刷新」
  对 obsidian 模式没有镜像操作，直接回当前状态。
- **路径逐段校验**：绝对路径、盘符、反斜杠、`..`、隐藏段、Windows 保留名、尾点尾空格，
  以及可解码为分隔符/点段的百分号转义（含双重编码）一律拒绝；中文与空格是合法段内容，
  以原始名称逐段编码一次构造 URL。递归只消费合法直接子项，不跟随响应里的 URL，
  不发全 vault 搜索再过滤。

### 能力与预算

| 工具 | obsidian 模式行为 |
| --- | --- |
| `library_search` / `library_list` | 从配置子目录遍历并按需读 Markdown，语义与本地一致。`limit` 只限制返回条数，**不是**扫描上限；最近修改按 note JSON 的 `stat.mtime` 排序（同时间按库内路径稳定排序） |
| `library_read` | 精确路径优先；精确 404 落**库内**片段匹配，歧义给出库内相对路径候选（`AMBIGUOUS_PATH`）；逃逸路径（如 `../x`）不当路径错误处理，片段匹配不中按 `FILE_NOT_FOUND` 返回。保留行号、frontmatter、`lines` 与 `maxReadBytes`。返回的 `version` 是本后端签发的**不透明工具版本**（HMAC 绑定库内路径 + note JSON 内容版本；HTTP `ETag` 标识整个 JSON 表示，不可用作文件更新版本） |
| `library_write` / `library_replace` | 默认拒绝（见下「写入三阶段门槛」）。参数面已带可选 `ifMatch`（更新闸未开放，传了也不解锁）；`library_write` 省略 `mode` 按 `create` 处理（本地/云端缺省仍为 `overwrite`） |
| `library_publish` | 返回 `PUBLISH_OBSIDIAN_UNSUPPORTED`（索引/备份属于 vault 主机本地流程） |
| `library_status` | 无 `probe` 恒零出站；`probe:true` 恰好 2 个只读 GET（getStatus + 列举配置目录），结果带 `versions` 与 `folderCheck`（`ok` / `undetermined` / `empty`），探测失败折叠进 `probe:{ok:false,code,message}` 返回不抛错；**不做写探针**（`write` 恒为 `null`） |

每次工具调用的预算：最多 640 篇 Markdown、160 个目录、850 个请求、并发 8；单个 JSON 响应
2 MiB、整次累计 64 MiB（均按解压后字节计）；正文另受 `maxReadBytes`。达到上限或时限即取消
剩余扫描并明确报 `OBSIDIAN_BUDGET_EXCEEDED` —— **不返回伪完整结果**。500 篇实测（21 个目录
+ 500 篇）：521 个请求、累计约 4.2 MiB、单次调用 0.4–0.8 秒，均在 850 请求 / 64 MiB 预算内。

已知的上游歧义：目录**不存在**或**存在但没有已索引后代**，5.6.0 都返回 404 —— 工具报
「目录未找到或为空／未被索引，无法区分」（`OBSIDIAN_DIR_UNDETERMINED`），不回退整库。
初次部署可在已确认的目录里手动放一篇 Markdown。

### 写入三阶段门槛（当前默认只读）

上游 5.6.0 的路径锁只覆盖插件 API 自己的写入；编辑器、同步插件、其他程序改磁盘都在锁外。
`If-None-Match: *` / `If-Match` **不能**为共享目录提供防覆盖保证 —— 写入按阶段开放：
**本版本未对真实 Obsidian 服务做过创建实证**，版本白名单为空，生产环境创建保持关闭
（`OBSIDIAN_WRITE_NOT_VERIFIED`）；协议逻辑按 5.6.0 源码实现并经内存夹具测试，实际写能力
仍待隔离真实服务的实证解锁。

| 阶段 | 前提 | 行为 |
| --- | --- | --- |
| 1. 共享/同步库只读（**当前默认**） | 无 | 拒绝一切写工具与写请求（`OBSIDIAN_WRITE_FORBIDDEN`），零写请求出站 |
| 2. 隔离目录创建 | 操作者在受信启动环境用 `AGENTMEMORY_OBSIDIAN_EXCLUSIVE_WRITE_SCOPE`（JSON `{"origin":…,"folder":…}`）声明独占写前提（编辑器/同步/其他插件/磁盘直改都不碰该目录；每目录一个写入进程）；**且**目标上游版本已在隔离真实服务上通过条件写实证（版本白名单，当前为空 = 未解锁） | `library_write` 省略 `mode` 按 `create`：`PUT` + `If-None-Match: *`；父目录逐级列举核验存在（不自动建目录，404 歧义 → `OBSIDIAN_DIR_UNDETERMINED`）；大小写别名 → `OBSIDIAN_CONFLICT`、索引生成物 → `INDEX_FILE_WRITE_REFUSED`；412 → `FILE_EXISTS`；已发送但结果不明 → `OBSIDIAN_WRITE_OUTCOME_UNKNOWN`，绝不重试。创建成功 = `204` + `ETag`（新内容版本；**非 204 的 2xx 一律按协议不符拒绝**，fail-closed），返回 HMAC 绑定「路径 + 上游内容版本」的工具 `version` |
| 3. 条件更新（**本版本未开放**） | 可信人机确认通道：把同意绑定到原点、库子目录、规范笔记路径、读取版本与拟提交内容摘要，有效期、一次性消费 | 普通参数里的 `approved:true`、仅设 `access=update`、仅持有版本都**不是**授权；本版本更新一律 `OBSIDIAN_UPDATE_NOT_PERMITTED` |

写路径的实际闸门顺序（任一闸拒绝即 **0 出站**，`lib/obsidian.mjs` 的 `write()`）：

> 退役/配置变化（入口、队列、发送前三处复查 → `OBSIDIAN_WRITE_CANCELLED`）→ 内容校验（`BAD_CONTENT`）
> → 索引生成物拒绝（`INDEX_FILE_WRITE_REFUSED`）→ 路径校验（`OBSIDIAN_BAD_PATH`）→ access
> （read → `OBSIDIAN_WRITE_FORBIDDEN`）→ 独占声明（缺 → `OBSIDIAN_SCOPE_NOT_DECLARED`；不符 →
> `OBSIDIAN_SCOPE_MISMATCH`）→ mode（缺省按 create；overwrite/append → `OBSIDIAN_UPDATE_NOT_PERMITTED`；
> 非法值 → `BAD_MODE`）→ create 携带 ifMatch → `OBSIDIAN_UPDATE_NOT_PERMITTED` → 上游版本白名单
> （getStatus 取 `versions.self`，不在白名单 → `OBSIDIAN_WRITE_NOT_VERIFIED`；生产白名单恒空）→
> 逐级列举核验父目录（不自动建目录；404 歧义 → `OBSIDIAN_DIR_UNDETERMINED`；大小写别名 →
> `OBSIDIAN_CONFLICT`）→ `PUT` + `If-None-Match: *`（412 → `FILE_EXISTS`；已发送后超时/断连 →
> `OBSIDIAN_WRITE_OUTCOME_UNKNOWN`，绝不重试）。

配置里的 `obsidian.access` 只是**请求权限上限**，不代表实际写能力；状态与设置页会如实体示
「实际写能力未验证」。写入排队期间配置变化时旧实例作废、未发出的写请求直接取消
（`OBSIDIAN_WRITE_CANCELLED`），绝不发向旧目标。

### 配置

设置页 / profile 的**普通设置**只有四个公开字段（凭据是独立的第五个区域，见下）：

| 键 | 类型 | 默认 | 必填 | 说明 |
| --- | --- | --- | --- | --- |
| `obsidian.url` | string | `''` | **是** | REST 原点，字面回环 `https://127.0.0.1:<port>` / `https://[::1]:<port>` |
| `obsidian.folder` | string | `''` | **是** | vault 内非根子目录（如 `AgentMemory`），逐段校验 |
| `obsidian.timeoutMs` | number | `20000` | 否 | 一次工具调用的整个网络操作时限（1000–60000 毫秒） |
| `obsidian.access` | `read` \| `create` \| `update` | `read` | 否 | 请求权限上限（≠ 实际写能力） |

DSH 原生工具的凭据有两种等价方式（stdio MCP 只支持环境变量）：

1. **设置页**：在「Obsidian Local REST API 凭据」区填入 API Key 与绑定原点后保存；轮换与
   移除都在同一区完成。
2. **启动环境**：成对设置 `AGENTMEMORY_OBSIDIAN_TOKEN` + `AGENTMEMORY_OBSIDIAN_TOKEN_ORIGIN`
   （示例见下）。环境凭据优先；只要环境里提供了任何一半，就不会回退到页面凭据。

**设置页与启动环境的取值关系（逐字段）**：四个 Obsidian 字段各自独立判断——`AGENTMEMORY_OBSIDIAN_URL` /
`_FOLDER` / `_TIMEOUT_MS` / `_ACCESS` 只要在启动环境里**已设置且非空**，该字段就以环境变量为准：

- 输入框显示**生效值**并标注「来自环境变量（变量名），只读」；保存与试连请求都**省略**这个字段，
  不会用页面里的旧值（或空值、脱敏占位符）覆盖环境值。宿主侧同样拒绝页面提交这些字段
  （`POST /validate-obsidian` 返回 `OBSIDIAN_ENV_FIELD_SUBMITTED`），所以过期草稿也写不进去。
- 生效值只在**通过同一套校验**后才回显：URL 回显归一化后的原点（丢掉 userinfo、尾斜杠、默认端口写法），
  校验不过的环境值一律回显空串——环境里的 URL 可能带密码，绝不连同密码回给设置页。
- 环境变量未设置或为空时，该字段沿用页面已保存的值，页面照常可编辑。
- 必填校验按**生效值**判断：环境变量已提供 URL 时，页面不再要求重复填写；环境变量为空且页面也没有值时，
  仍然提示必填。前后端用同一套规则（保存前宿主会再校验一次），所以某必填字段由环境变量提供时，
  即使它不在提交数据里也能保存成功。
- 环境变量本身不合规（例如超时填了 `abc`、目录带 `..`）时**不会**退回页面值，而是直接报错——
  避免"页面看起来保存的是 A、实际跑的是环境里的 B"。
- 页面自己的超时必须是**整数**（1000–60000）；旧的非整数（如 `1000.5`）不会被悄悄取整成合法值，
  而是要求改成合法整数后才写入。
- 前端与宿主用同一套地址规则（端口可省、允许单个尾斜杠、明文 HTTP 由 `AGENTMEMORY_OBSIDIAN_ALLOW_HTTP` 决定），
  所以宿主接受的写法不会被前端拦下；环境字段只读，前端不做本地校验。
- 宿主状态（`/status`）还没取到时，Obsidian 模式**不提交**保存/试连：此时不知道哪些字段由环境变量提供，
  提交会把被覆盖的字段写进休眠页面配置。
- 凭据：两项环境变量**都**提供且有效时，凭据区只显示「已配置 · 来自环境变量（只读）」，不返回明文、
  不提供 Key 输入与保存/轮换/移除按钮，页面凭据写入一律被拒绝（`OBSIDIAN_CREDENTIAL_ENV_OVERRIDE`）；
  只提供其中一项时提示成对补齐，同样不回退到页面凭据。环境凭据生效或不完整时，**绑定原点也不回明文**
  （Token 与它的绑定原点都只回「已配置」）。

独占声明仍只走启动环境（两个入口一致；stdio 示例）：

```bash
export AGENTMEMORY_MODE=obsidian
export AGENTMEMORY_OBSIDIAN_URL='https://127.0.0.1:27124'
export AGENTMEMORY_OBSIDIAN_FOLDER='AgentMemory'
export AGENTMEMORY_OBSIDIAN_ACCESS=read                     # 默认
export AGENTMEMORY_OBSIDIAN_TOKEN='<你的令牌>'               # 与下一项必须成对
export AGENTMEMORY_OBSIDIAN_TOKEN_ORIGIN='https://127.0.0.1:27124'  # 与 URL 归一化后逐字相等
# 可选：
export AGENTMEMORY_OBSIDIAN_TIMEOUT_MS=20000                # 1000–60000
export AGENTMEMORY_OBSIDIAN_ALLOW_HTTP=1                    # 仅受信环境：接受明文回环 HTTP
# 仅阶段 2：独占写声明（JSON；origin 归一化后须与 URL 相等，folder 须等于或位于配置子目录之下）
export AGENTMEMORY_OBSIDIAN_EXCLUSIVE_WRITE_SCOPE='{"origin":"https://127.0.0.1:27124","folder":"AgentMemory/隔离目录"}'
```

profile 示例（**令牌不进 profile**）：

```yaml
- id: agentmemory-library
  config:
    mode: obsidian
    obsidian:
      url: https://127.0.0.1:27124
      folder: AgentMemory
      timeoutMs: 20000
      access: read
```

### 错误码

| code | 触发 | 处理方向 |
| --- | --- | --- |
| `OBSIDIAN_CONFIG_INVALID` | URL/folder/超时/access 不合法 | 修配置；错误里指明字段 |
| `OBSIDIAN_TOKEN_MISSING` | 两种来源都没有凭据；或启动环境只提供了 Key/绑定原点的一半 | 在设置页保存完整组合，或在受信环境成对补齐后重启 |
| `OBSIDIAN_ORIGIN_MISMATCH` | 凭据绑定原点与配置原点不一致 | 让页面保存的原点与 `obsidian.url` 一致，或更新环境绑定后重启 |
| `OBSIDIAN_CREDENTIAL_INVALID` | 页面保存的凭据格式不合法（空白字符、非回环原点等） | 重新保存完整 Key 与回环绑定原点 |
| `OBSIDIAN_CREDENTIAL_STORE_UNAVAILABLE` | DSH 凭据存储不可用或不可写 | 使用启动环境变量方式 |
| `OBSIDIAN_CREDENTIAL_ENV_OVERRIDE` | 凭据由启动环境提供时，页面仍尝试保存/移除凭据 | 在启动环境里成对修改或移除环境变量后重启；页面凭据此时不生效 |
| `OBSIDIAN_ENV_FIELD_SUBMITTED` | 保存前校验的请求体里带了由环境变量提供的字段（地址/目录/超时/权限） | 客户端应省略这些字段；由环境变量提供的字段只读，宿主按环境取值 |
| `OBSIDIAN_HTTP_FORBIDDEN` | 明文 HTTP 未显式开启 | 用 HTTPS；确需回环 HTTP 才设 `ALLOW_HTTP=1` |
| `OBSIDIAN_TLS_ERROR` | 证书校验失败 | 修复证书 / 配置 Node 信任链；不关闭校验 |
| `OBSIDIAN_UNREACHABLE` / `OBSIDIAN_TIMEOUT` / `OBSIDIAN_NETWORK_ERROR` | 连不上 / 超时限 / 其他网络错误 | 确认 Obsidian 与插件在跑、端口、时限设置 |
| `OBSIDIAN_AUTH_FAILED` | 401 | 令牌不对或没配 |
| `OBSIDIAN_NOT_FOUND` | 笔记不存在 | 用 `library_list` / `library_search` 定位 |
| `OBSIDIAN_DIR_UNDETERMINED` | 目录不存在或存在但没有已索引后代（上游 404 歧义，无法区分） | 在目录里手动放一篇 Markdown 后重试 |
| `OBSIDIAN_TARGET_MISMATCH` | 文档目标回退（Content-Location）/ 响应实际路径与请求不符 | 用精确路径重试 |
| `OBSIDIAN_RESPONSE_INVALID` | 协议不符（重定向、非 identity 压缩、伪造目录条目、坏 JSON、MIME 不符、写响应非 204 的 2xx） | 检查是否有代理/反代在中间 |
| `OBSIDIAN_BUDGET_EXCEEDED` | 超出调用内预算 | 缩小范围（指定 dir）或分批 |
| `OBSIDIAN_BAD_PATH` | 路径段校验失败（`library_list` 的逃逸路径在此拒绝；`library_read` 的逃逸经片段匹配按 `FILE_NOT_FOUND` 返回） | 用库内相对路径；不带 `\`、`..`、百分号编码 |
| `OBSIDIAN_WRITE_FORBIDDEN` | 共享库只读阶段拒绝写 | 换 `local`/`cloud` 写，或按门槛 2 准备隔离目录 |
| `OBSIDIAN_SCOPE_NOT_DECLARED` / `OBSIDIAN_SCOPE_MISMATCH` | 无独占写声明 / 声明与目标不符 | 检查 `AGENTMEMORY_OBSIDIAN_EXCLUSIVE_WRITE_SCOPE` |
| `OBSIDIAN_WRITE_NOT_VERIFIED` | 上游版本未过隔离实证（生产默认状态） | 等待实证解锁，不绕过 |
| `OBSIDIAN_UPDATE_NOT_PERMITTED` | 更新未开放（本版本） | 更新能力待可信审批通道验证 |
| `OBSIDIAN_WRITE_CANCELLED` | 写排队期间配置变化 | 重新 `library_status` 确认后再试 |
| `OBSIDIAN_WRITE_OUTCOME_UNKNOWN` | 请求已发送但结果不明 | 只读核对；不要盲目重发 |
| `OBSIDIAN_CONFLICT`（409）/ `OBSIDIAN_PRECONDITION_FAILED`（412）/ `FILE_EXISTS` | 上游冲突 / 条件不满足 | 创建时 412 = 同名已存在；更新需重读 |
| `FILE_NOT_FOUND` / `AMBIGUOUS_PATH` / `FILE_TOO_LARGE` / `BAD_LINES` | 读取面既有语义 | 与本地模式一致 |
| `PUBLISH_OBSIDIAN_UNSUPPORTED` | obsidian 模式不支持本地 publish | 在 vault 主机用本地流程 |
| `PUBLISH_BASH_UNAVAILABLE` | Windows 自定义 `.sh` 发布脚本找不到 Git Bash 或 WSL 的 bash | 安装 Git for Windows 或启用 WSL；脚本未运行 |

## 七个工具

| 工具 | 参数 | 行为 |
| --- | --- | --- |
| `library_search` | `query`（必填）、`tag?`、`titlesOnly?`、`limit?` | 全文检索，多词 AND（按行匹配）；返回 `{ok,total,hits[]}`。云端模式读镜像，连不上时带 `stale:true + warning` |
| `library_list` | `dir?`、`limit?` | 有 `dir` 列该目录；不传 `dir` 按 mtime 列全库最近改动 |
| `library_read` | `path`（必填）、`lines?` | frontmatter 解析结果 + 带行号正文；`lines` 形如 `"40-90"` / `"120"` |
| `library_write` | `path`、`content`（必填）、`mode?`、`ifMatch?`、`publish?` | `overwrite`（默认）/ `create` / `append`；本地=原子写，云端=先 PUT 再更新镜像；内容相同则 `changed:false`。obsidian 模式缺省 `mode` 按 `create`（写按阶段过闸） |
| `library_replace` | `path`、`oldString`、`newString`、`all?`、`count?`、`ifMatch?`、`publish?` | **精准替换**：只改一处；默认要求唯一命中，多处报 `AMBIGUOUS_MATCH` 并列行号；`all:true` 全替换。obsidian 模式一律 `OBSIDIAN_UPDATE_NOT_PERMITTED` |
| `library_publish` | `check?`、`noVerify?` | 默认用 Node 运行内置维护脚本，返回真实 `exitCode` 与输出尾部（**仅本地模式**；云端返回 `PUBLISH_CLOUD_UNSUPPORTED`） |
| `library_status` | `probe?` | 当前走哪条后端、生效库根/镜像目录、文件数、上次同步、密码是否已存；`probe:true` 会真的连一次服务端（云端 PROPFIND；obsidian 只读探测，恰好 2 个 GET），`probe:false` 恒零出站 |

所有失败都以 `{ok:false, code, message}` 的结构化结果返回，**从不抛给宿主**——
模型能看到原因，一个坏调用不会打断一回合。

### frontmatter 格式校验

对 `主题/`、`经验库/`、`时间线/`、`项目/`、`人设/`（含子目录）中的笔记，写入前使用同一检查器：

- 新建/整篇覆盖必须从头开始有完整的 `---` 头部，包含唯一的顶层键，并具备有效的日历 `date`（`YYYY-MM-DD`）、非空 `summary`（字符串）和至少一个非空字符串的 `tags` 序列。未知键原样保留；旧 `description` 继续按 `summary` 显示兼容。
- 解析采用明确的 YAML 子集（标量、引号、块标量、行内/块序列），不伪装完整 YAML。重复键、未闭合头部、非法冒号、引号转义错误、嵌套/流程映射、超限等会被拒绝，而不是猜测。
- 追加/替换：原头部已坏且本次未改动任何头部字节时，可以只改正文，并返回 `formatWarnings`；若改动了头部则最终头部必须合规，原本合规的头部不能被移除。
- 违反时返回 `INVALID_FRONTMATTER`，只带安全的 `issues:[{code,field,line}]`（行号从 1 起，不返回正文）。本地文件、WebDAV PUT 与镜像均不发生变化。
- 上述受管目录中的历史坏笔记仍可读取；`library_search` 命中、`library_list` 条目、`library_read` 的 `frontmatter`（以及内置 `_index.json` 条目）携带同样的安全 `issues`，正文行号不变，读取不会回写或修复文件。其他路径保持旧的读取契约；32 KiB 元数据前缀被截断时只标 `metadataPartial`/`partial`，不会把截断误报成语法错误。

失败示例（省略正文）：

```yaml
---
summary: 缺日期和标签
---
```
→ `{ code: "INVALID_FRONTMATTER", issues: [{ code: "MISSING_DATE", field: "date", line: 1 }, { code: "MISSING_TAGS", field: "tags", line: 1 }] }`

```yaml
---
summary: 说明: 未加引号的冒号会被拒绝
tags: [示例]
date: 2026-02-29
---
```
→ 非法冒号与不存在的日历日期（`COLON_IN_SCALAR` / `INVALID_DATE`）会被指到对应行；改写为 `summary: "含冒号: 的摘要"`、`date: 2026-02-28` 即可。

## 模式切换逻辑

```
tool call
  └─ 读配置（volatile 持有器 → 解包；设置页的 describe() 再盖一层）
     └─ validateConfig(只看当前 mode 那一组)
        ├─ mode=local → LocalBackend：root = local.root │ root(旧) │ AGENTMEMORY_ROOT │ 旧配置 localRoot │ 默认
        ├─ mode=cloud → CloudBackend：url/username/password（不从旧配置继承）
        │     ├─ 读：ensureFresh()（TTL 内不联网）→ 从镜像 search/list/read
        │     └─ 写：写前补水 → PUT 远端 → 回读校验 → 写镜像 → 更新清单
        └─ mode=obsidian → ObsidianBackend：url/folder/timeout/access + 凭据（环境优先，否则 DSH 凭据存储；成对）
              ├─ 读：逐层列举 + 逐篇读取（调用内预算）→ 与本地同一套纯函数检索/格式化
              └─ 写：默认拒绝（三阶段门槛；排队期间配置变化即取消）
```

- **写前补水**：`exists` 以**远端**为准。远端有、镜像没有的文件（别的客户端刚建 / 上次下载失败），
  写之前先 `GET` 补下来再算 `append`/`create`/`replace` —— 否则会拿空串当原文把远端整份覆盖掉
  （数据丢失级缺陷，`test/cloud.test.mjs` 里有两条回归用例）。
- 后端实例按「生效配置的签名」缓存：模式、库根、URL、账号、密码、镜像目录、超时任一变化，
  下一次调用就换新实例 —— 所以设置页保存后立刻生效，没有"改完要重启"。
- 云端镜像的清单在 `<cacheDir>/.dsh-mirror.json`（记录每个文件的 etag/size/时间），
  用于判断"哪些文件真的变了"。删掉它 = 下次全量重新下载。
- 远端删掉的文件，镜像同步时也会删；**但远端突然返回 0 个文件时不删**（防 URL 填错清空缓存），
  只报 `MIRROR_REMOTE_EMPTY` 告警。

## 异常处理（云端模式）

| code | 触发 | 行为 / 建议 |
| --- | --- | --- |
| `CONFIG_INVALID` | 必填项缺失/格式错 | 工具返回 `details[]`（字段级）；设置页把错误显示在输入框下 |
| `CLOUD_AUTH_FAILED` | 401 | 不重试；提示检查账号/密码/应用专用密码。**不降级读镜像**（凭据失效时镜像内容不一定属于当前账号） |
| `CLOUD_FORBIDDEN` | 403 | 账号没有该目录权限；同样**不降级** |
| `CLOUD_NOT_FOUND` | 404 | URL 没指到库目录 |
| `CLOUD_UNREACHABLE` | ECONNREFUSED / ENETUNREACH | 检查地址、端口、服务是否在跑 |
| `CLOUD_CONNECTION_RESET` | ECONNRESET / EPIPE | 链路被重置（网关/反代常见）；与超时同属"网络类"，可降级读镜像 |
| `CLOUD_DNS_FAILED` | ENOTFOUND / EAI_AGAIN | 检查域名拼写与 DNS |
| `CLOUD_TIMEOUT` | 请求超过 `timeoutMs` | 不无限等；可调大超时 |
| `CLOUD_TLS_ERROR` | 证书校验失败 | 自签名证书才打开 `insecureTls` |
| `CLOUD_SERVER_ERROR` / `CLOUD_RATE_LIMITED` | 5xx / 429 | 按 `retries` 指数退避重试；仍失败则报错 |
| `CLOUD_LIBRARY_TOO_LARGE` | 远端文件数 > 20000 | 拒绝整库镜像（防止把巨型 DAV 拖垮） |
| `CLOUD_WRITE_CONFLICT` | 条件写被回 412，或写前 GET 发现远端正文已与基线不同 | 别人先改了同一个文件：远端与镜像都保持原样，先 `library_read` 拿到新版本再决定（**不要盲目重试**） |
| `CLOUD_WRITE_NO_VERSION` | 覆盖已存在文件但服务端不给**强** ETag（含弱 ETag） | 没有"我基于哪个版本改"的前提，拒绝覆盖；换支持强 ETag 的服务端，或先换文件名新建 |
| `CLOUD_LIST_INCOMPLETE` | PROPFIND 返回了非 2xx 的条目 / 缺 `<multistatus>` 根 | 远端枚举不完整，本轮**不同步也不删除**；读接口降级为上次镜像并标 `stale` |
| `MIRROR_MANIFEST_CORRUPT` | 清单文件坏了但目录非空 | 无法证明这目录归我们管，拒绝接管（不覆盖、不清洗）；移走目录或换成空目录 |
| `MIRROR_IDENTITY_UNKNOWN` | 清单是 0.3.0 之前的旧格式（无 `identity`）且目录非空 | 同上：不猜归属，换空目录重新同步 |
| `CLOUD_CREDENTIAL_REBIND_REQUIRED` | 保存的密码属于另一个地址/账号 | 重新填一次密码；不会把旧密码用于新目标 |
| `PASSWORD_BINDING_UNKNOWN`（`STALE_BINDING`） | 密码没有记录所属目标（旧配置）/ 记录的目标与当前不一致 | 设置页重填一次密码，或在配置里补 `"passwordFor": {"url": "...", "username": "..."}`；MCP 环境变量配置会自动绑定，无需处理 |
| `MIRROR_IDENTITY_MISMATCH` | 镜像清单的 `identity` 与当前 URL+账号不符 | 该目录是另一个账号/另一个库的缓存，分毫不动；换一个空目录或清空后重新同步 |
| `MIRROR_UNOWNED` | 显式 `cacheDir` 非空但没有清单 | 无法证明这目录归我们管，拒绝接管（不下载也不删除）；换空目录即可 |
| `CLOUD_WRITE_NOT_APPLIED` | PUT 成功但回读内容不一致 | 服务端把覆盖写另存成了新文件名（某些服务端缺删除权限时会这样，见下「云端服务端要求」）；镜像不会被改，先 `library_read` 确认再决定是否重试（**不要盲目重试 append**） |
| `CLOUD_WRITE_UNVERIFIED` | PUT 成功但回读失败 | 按已写入处理，结果带 `warning`（PUT 已 2xx，报失败会诱发重复 append） |
| `CLOUD_WRITE_NORMALIZED` | 回读只差换行/BOM | 按成功处理（服务端做了归一化），`verified:false` |
| `CLOUD_LIBRARY_TOO_DEEP` | 目录超过 12 层 | 拒绝用残缺清单覆盖镜像（否则深层文件会被当"远端已删"） |
| `MIRROR_MASS_DELETE_GUARD` | 远端文件数骤降到 <20% | 不删本地镜像，只告警（防 URL 指错） |

**读的降级（仅网络类失败）**：远端超时/拒连/连接重置，镜像里已有内容、**且该身份尚未出现过认证失败、且已完成过首次成功同步** → 照常返回，带 `stale:true` 与 `warning`
（"这是上次同步的副本，最后同步时间 …"），并在 5–60 秒退避窗口内不重复撞超时。
**镜像为空 + 连不上 → 直接报错**，绝不返回空结果（空结果会被误读成"库里没有"）。

**写的失败**：先 PUT 后落盘，PUT 失败时镜像**保持原样**，不会出现"本地改了、远端没有"。

## 安全边界：写入只落在库根（或镜像根）内

`lib/paths.mjs` 逐条拒绝，两种模式共用：

| 输入 | code |
| --- | --- |
| 空串 / 纯空白 | `EMPTY_PATH` |
| 绝对路径（`/etc/passwd`） | `ABSOLUTE_PATH_NOT_ALLOWED` |
| 含 NUL 字节 | `NUL_BYTE` |
| `..` 逃逸（`../evil.md`、`主题/../../x`） | `PATH_ESCAPES_LIBRARY` |
| 字符串前缀相同但不在根内 | `PATH_ESCAPES_LIBRARY` |
| 目标是符号链接（`lstat` 判定） | `SYMLINK_WRITE_REFUSED` |
| 最近已存在祖先的 `realpath` 在根外 | `PATH_ESCAPES_LIBRARY` |
| `_index.json` / `_索引.md`（索引生成物） | `INDEX_FILE_WRITE_REFUSED` |
| 读/列举时目标是符号链接 | `SYMLINK_READ_REFUSED` |
| 读/列举时 `realpath` 落在库根外 | `PATH_ESCAPES_LIBRARY` |
| PROPFIND 清单不完整（片段/属性全失败/类型未知） | `CLOUD_LIST_INCOMPLETE` |
| 镜像清单损坏、身份不符或无主 | `MIRROR_MANIFEST_CORRUPT` / `MIRROR_IDENTITY_MISMATCH` / `MIRROR_IDENTITY_UNKNOWN` / `MIRROR_UNOWNED` |
| 现有文件不是 UTF-8（append/replace 会改写坏） | `FILE_NOT_UTF8` |
| 受管目录笔记头部不合规，或最终文本会破坏头部 | `INVALID_FRONTMATTER`（带安全的 `issues`，见上文格式校验） |
| 密码没有绑定信息（旧配置） | `PASSWORD_BINDING_UNKNOWN` |
| 密码绑定与当前地址/账号不一致 | `STALE_BINDING` |
| 地址里有连续斜杠（目标歧义） | `AMBIGUOUS_PATH` |

**只读侧同样校验**：`library_read` / `library_search` / `library_list` 对命中路径做 `lstat` +
`realpath` 检查 —— 库里的符号链接不会被跟随（否则一个 `ln -s /etc` 就能把库外文件读出来），
目录软链成环也不会让遍历挂死。检索结果里的 `path` 一律是 **POSIX 分隔符**（`主题/note.md`），
与 WebDAV 的 rel 一致，不再随操作系统变化。

云端模式的写入目标先过同一套校验（相对镜像根），再拼 WebDAV 相对路径 ——
路径不可能逃出 `cloud.url` 指的那个目录。写入本地走**同目录临时文件 + rename**（原子）。

HTTP 接口（`/api/agentmemory-library/*`）有两道闸：DSH 的信任栅栏
（`connection.requestRejection`）+ 本机同源检查。

## 写库与 `publish` 的关系

**写库不需要 publish。** 查询当前笔记，不依赖生成的索引；受预算限制时结果会标记 `partial: true` 并给出提示。

默认 `library_publish` 用 Node 在**当前本地库**重建 `_索引.md`、`_index.json`。`check:true` 只读检查最近改动，`noVerify:true` 保留兼容参数。内置维护不上传、不探活服务、不检查备份；显式自定义脚本按脚本自己的约定工作。旧的 .sh 脚本需要 Bash：Windows 上优先用 Git for Windows 的 bash（参数按数组原样传入，不拼 shell 命令），没有时退到 `wsl.exe -e bash`；两者都找不到返回 `PUBLISH_BASH_UNAVAILABLE`，不运行脚本。PATH 上的 `WindowsApps\bash.exe` 是 WSL 启动别名，会重新展开参数，不会被当作 bash 使用。

写/替换可显式传 `publish:true`。请分别看写操作的 `ok` 和嵌套的 `publish.ok`：如果笔记已写，索引失败只需重试维护，不要重复写入。云端/Obsidian 不支持本地发布。

例如返回 `{ ok: true, changed: true, publish: { ok: false, code: "PUBLISH_TIMEOUT" } }` 表示**笔记已经写入，只是维护脚本失败**：先用 `library_read` 核对已写内容，再单独重试 `library_publish`；不要重放 `append` 或再次覆盖。反之，若写操作本身失败（`ok:false` 且带 `INVALID_FRONTMATTER` 等），则尚未写入，不需要维护重试。

## 为什么要 `library_replace`

`library_write` 只能整份覆盖。库里已有 20 万字节级的 `经验库/Linux 与 DSH 环境踩坑.md`，
整份重写既贵（模型要重吐全文）又危险（抄漏一段就丢数据）。2026-11-06 就因为改它被迫走
`bash + python + 提权`，而写库本该不申请提权。

`library_replace` 的语义刻意收窄到**字面量、唯一命中**：

| 情况 | 行为 |
| --- | --- |
| 命中恰好 1 处 | 替换，回报行号与改动前后字节数 |
| 命中多处 | `AMBIGUOUS_MATCH`，列出命中行号，**不动文件** |
| 一处都没命中 | `STRING_NOT_FOUND`，提示逐字符核对（空白/缩进/全角标点） |
| `oldString` 为空 | `BAD_OLD_STRING` |
| `oldString === newString` | `NOOP_REPLACE` |
| `all:true` | 替换全部命中 |
| `count:N` 与实际不符 | `MATCH_COUNT_MISMATCH` |

不做正则、不做模糊匹配——「以为在改 A 实际改了 B」是这类工具最贵的失败模式。
云端模式共用同一个纯函数 `computeReplacement()`，语义完全一致。

## 与脚本的已知差异（有意为之）

1. **行内 tags 会被拆开**。`scripts/search.mjs` 与 `sync.mjs` 把 `tags: [a, b, c]`
   整串当成**一个** tag，于是 `--tag` 对库里行内写法的文件全都无效。插件按逗号拆开。
   `_index.json` 里的 tags 仍由 `sync.mjs` 生成，所以那边保持旧行为。
2. **不做 `process.exit`**。脚本用退出码 0/1/2 表达「有结果 / 无结果 / 用法错」；
   插件返回 `ok:true, total:0` 或 `{ok:false, code}`。

## 验收记录

G1–G11 的逐项验收（命令、退出码、每个缺口对应哪些用例、哪些**未验证**）见
[`docs/repair-acceptance-2026-12-03.md`](docs/repair-acceptance-2026-12-03.md)。该文件不构成上线授权，
其中「未验证项」一章不得被省略或改写成通过。

## 行为变更（安全修复）

这一版修掉 11 个数据安全/一致性问题，其中若干条**会改变可观察行为**，升级前先看这张表：

| 编号 | 问题 | 现在怎么做 | 升级要注意 |
| --- | --- | --- | --- |
| G1 | 镜像清理按"磁盘上有什么"决定删什么，会删掉用户/别的工具放进镜像的文件 | 只删「上轮清单 ∩ 本机镜像」里登记过的文件；本轮任一文件失败或枚举不完整（部分 207）就整轮不删 | 手工放进镜像的文件不再被清掉 |
| G2 | 镜像按 URL 命名、401/403 仍降级读缓存 → 换账号会读到别人的缓存 | 默认目录按「URL+账号」哈希；清单记 `identity`；身份不符/无主目录拒绝接管；认证失败直接报错且**锁存**（后续网络错误也不退回旧镜像，直到该身份成功复验） | 默认镜像目录会换名，**首次升级重新下载一份**（旧目录保留不动） |
| G3 | 写入不带版本前提，两个客户端后写覆盖先写 | 覆盖带 `If-Match`（ETag 来自**同一次 GET** 的正文）、创建带 `If-None-Match: *`；写前 GET 发现正文已变 → `CLOUD_WRITE_CONFLICT` 且不发 PUT；无强 ETag 不给覆盖；PUT 不自动重试 | 服务端需支持条件请求（copyparty/Nextcloud 支持）；不支持且已存在文件时会报 `CLOUD_WRITE_NO_VERSION` |
| G4 | 检索/读取跟随符号链接，可读到库外文件 | 遍历跳过链接项；**显式路径**拒绝末端链接、也拒绝任何解析到库根之外的祖先链接；库根本身可以是链接；环不挂死 | 显式读写「指向库内的链接」不再被跟随；遍历本来就不进链接 |
| G5 | 只比 URL 就复用密码，改账号会把旧密码发出去 | 保存时：目标（地址+账号）变了又没有新密码，就在表单里拦下并清掉旧 `password`；配置层：密码必须带 `passwordFor`，缺失（旧配置）→ `PASSWORD_BINDING_UNKNOWN`，不一致 → `STALE_BINDING`；运行时再用 `CLOUD_CREDENTIAL_REBIND_REQUIRED` 兜底；MCP 环境变量三件套来自同一次启动快照，自动绑定 | **升级后第一次要重填一次密码**（或补 `passwordFor`）；换账号/换地址本来就要重填 |
| G6 | 无 ETag 时按"字节数不同"判断变化，同长改动读不到 | 无 ETag 一律重下正文；`status` 里给 `freshness` 统计 | 无 ETag 的服务端流量会略增 |
| G7 | CRLF 文档的 frontmatter 解析失败，摘要/标签丢失 | 解析前统一转 LF | 无 |
| G8 | `titlesOnly` 的计数与 `matches` 取自全文 | 只统计 frontmatter 范围 | 计数会变小，与 `titlesOnly` 语义一致 |
| G9 | MCP 的环境配置被归一化两次，`AGENTMEMORY_PUBLISH_SCRIPT` 被默认值顶掉 | 适配器移到 `lib/mcp-config.mjs`，只归一化一次 | 自定义发布脚本路径现在真的生效 |
| G10 | Obsidian 目录 404 时页面显示「读取 ✓」 | 分开报「服务认证 ✓」与「目录可读 / 未确认」 | 结论更保守，不再把"认证过了"当成"目录能读" |
| G11 | 原子写用临时文件替换，丢了原文件权限位 | 已有文件：复制原 `mode` 到临时文件再 rename；新文件：沿用 `writeFileSync` 的 umask 默认权限 | 你手动 `chmod` 过（如 `0640`/`0600`）的文件，之后经工具改写仍保持该权限 |

`library_status` 的云端段新增 `identity` / `ownership` / `freshness`，`cacheDirSource` 的默认值文案
由「按 URL 哈希」改为「按身份哈希」。

## 测试

开发环境使用 Node 24+。只有测试依赖 React、React DOM 和 jsdom，运行插件不需要它们。

```bash
npm ci --ignore-scripts --legacy-peer-deps  # 安装锁定的开发依赖
npm test                                 # 源码测试；不是发布验收
npm run check                            # 包含 MCP、维护脚本和嵌套测试的语法/清单检查
npm run test:package                     # npm pack 后离线装入临时目录，验证两种真实包入口
npm run test:acceptance                  # 普通合成回归、严格 React/JSDOM、真实包双入口
npm run test:release                     # 完整开发套件 + 严格渲染、真实包双入口
```

包门禁运行 **3 个 MCP 协议版本 × 7 个工具**；另以真实 Cordis、ToolRuntime、native tool registry（`@deepseek-ai/dsh-tool-registry-native`）及 Schemastery 加载插件，校验七个原生 schema、调用全部七工具并卸载，验证独立 publish 与 write+publish 都作用于临时库。不会打开桌面、读取真实 profile 或安装正式插件，不能把它视为完整桌面 GUI 测试。Windows 自动查找 DSH NEXT 安装资源；其它安装方式通过 `DSH_TEST_ASAR` 指向应用的 app.asar 或 `DSH_HOST_MODULE_ROOT` 指向含宿主依赖的 node_modules。未提供可用宿主依赖的包门禁会失败。严格门禁只认可明确列名的不适用平台用例；缺渲染依赖或未分类的跳过均会失败。

需要验证全套 Cordis/原生工具注册表的开发者可另跑 `npm run test:host`，需提供含 dsh-app-boot、Cordis、`@deepseek-ai/dsh-tool-registry-native` 的完整发行依赖。`npm run test:mcp` 为原有含回环 Obsidian 夹具的扩展协议测试；`node scripts/test-mcp.mjs --smoke` 单独运行三代协议的普通本地往返。

## 回滚

```bash
dsh plugin --profile web remove dsh-agentmemory-library
# 重启宿主
```

资料库、WebDAV 服务、cron、`search.mjs` / `publish.sh` 全程不被改动，回滚后一切照旧。
云端模式只在 `<cacheDir>` 下留一份镜像和 `.dsh-mirror.json`，删掉即可。

## 设计约束（写代码前踩过的）

- **必须全局注册**：模型工具列表用 `scope: agent`（Agent 对象，不是 scope key）组装，
  agent 作用域注册永远到不了模型。要按会话裁剪只能用 `ctx.tools.guard()` 或
  per-session prompt section。
- **`apply()` 里绝不 throw**：抛出去会被 loader 报 "did not activate"，桌面端升级成
  拒绝启动 + profile 恢复流程。注册失败只 `logger.error`。
- **每个可编辑字段都要 `.volatile()`**：设置页只投影 volatile 字段；volatile 的代价是
  `apply()` 收到的是 `{get()}` 持有器，读之前必须 `unwrap()`（`lib/config.mjs`）。
- **别把解析后的 config 再喂回 schema**：`ctx.plugin(mod, mod.Config(raw))` 会抛
  `ValidationError: $.mode expected "local" | "cloud" but got {}`（持有器被当原始值）。
- **`tools.register()` 必填 `output: { schema, render }`**。
- **兼容性只看 `engines.dsh`**：manifest 有它时 peerDependencies 全部忽略。
- **不经 `ctx.fs` 写**：那条路带会话的文件沙箱策略，而资料库通常落在沙箱外的目录（
  例如挂载进来的笔记库），沙箱里的会话根本写不进去。
- **client bundle 不是 ESM**：`client.js` 用 `window.__ModuleLoader__.load({id,factory})`
  自注册，`id` 必须等于包名；`package.json` 要有 `dsh.client` 与 `./client` 导出。

## 许可

GPL-3.0-or-later，全文见 [LICENSE](LICENSE)。

Copyright (C) 2026 kmizmal
