# Obsidian 第三后端 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. 本项目按用户指定在当前会话中执行，不启动子代理。

**Goal:** DSH 与 stdio MCP 的七个 `library_*` 工具共用配置 vault 子目录的 `obsidian` 后端；先交付可验证的只读能力，创建和更新各自通过独立写门槛。

**Architecture:** 后端工厂分派 `ObsidianBackend`，REST 模块掌管出站安全和协议，后端掌管库范围、工具语义和写策略；两入口共享同一后端合约。设置 API / UI 只传公开配置。正式部署不因测试夹具通过而开放写入。

**Tech Stack:** Node ≥24 / ESM、`node:http` / `node:https`、`node:test`、现有 DSH 注册与设置、已有 stdio JSON-RPC；零新增运行时依赖。

**Spec:** [Obsidian 第三后端设计](../specs/2026-11-28-obsidian-backend-design.md)。设计已批准，本文待执行确认。

## Global Constraints

- `local` 仍为默认、`local` / `cloud` 行为不变；不迁移、不自动部署或切换 profile，不写现有实库笔记，不实施删除、移动、附件、整 vault 查询或镜像。
- 只连 `127.0.0.1` / `[::1]` 上配置的非根子目录；HTTPS 校验证书，HTTP 只在受信启动环境显式开启；无代理、重定向、回退整库或 TLS 降级。
- 默认 `read`，20 秒整调用、可配 1–60 秒；最多 640 篇、160 个目录、850 个请求、并发 8；单响应 2 MiB、总计 64 MiB，另保留 `maxReadBytes`。
- token+origin 成对来自启动环境，每次带认证请求检查精确原点。保留发请求前和发布时的权限区分；不把真实凭据交给代码、夹具、日志或可导出的状态。
- 共享／同步目录只读；创建限受信声明且实际独占的隔离部署；更新需要经验证的可信一次性确认。审批参数、内容版本和版本号自报都不是放行证据。
- 先记录测试红灯、再最小实现、再验证绿灯；按阶段审查 diff。启用任何非模拟的写能力必须先拿到相应实证，不为完成验收开启实库写入。

## Review Focus

1. **草稿与已保存异原点：** 独立本机伪服务收到零请求（任务 1、4）。
2. **切换配置时正在排队的写：** 旧实例作废，未发出的请求不得转发或发向旧目标（任务 3、4）。
3. **200 但路径不是实际请求目标：** 文档目标回退和错误 note `path` 均不返回正文（任务 1、2）。
4. **版本串错或更新确认重放：** 同内容的不同文件不可共用版本，普通工具参数不得使任何 PUT 发出（任务 3、6）。
5. **前若干结果够了但扫描并未完成：** `limit=1` 仍检出靠后的文档；预算不足不返回完整成功结果（任务 2）。

## 执行基线与文件布局

在动代码前建立隔离工作区，复制未跟踪的 spec / plan 而不移动原件；保留既有 `.codegraph` 条目。记录 Node、平台和工作区状态。Windows / Node `v26.12.1` 实测：`npm test` 115 通过、5 失败、18 跳过；失败在 `test/cloud.test.mjs:78`、`test/config.test.mjs:157,209`、`test/paths.test.mjs:79,88`，本次实现前已存在。结果涉及原有 POSIX 路径断言／夹具；不为通过新功能测试而改旧产品路径语义。`npm run check`、`npm run test:mcp` 各退出 0；原 stdio 冒烟的 `status` 回落到现有本地库，仅读取状态，后续改为显式使用临时根。18 个 UI 跳过与缺 `jsdom` 或 `test/vendor/react-runtime` 有关。宿主测试待核查 `DSH_HOST_MODULE_ROOT`（不使用脚本写死的 Linux 路径作为 Windows 证据）。

| 文件 | 职责 |
|---|---|
| `lib/obsidian-config.mjs` | 原点、相对路径、环境凭据配对及隔离作用域校验；远端路径不用本机 `path.sep`。 |
| `lib/obsidian-http.mjs` | 回环直连、响应大小与截止时间、REST 读/条件 PUT、错误净化。 |
| `lib/obsidian.mjs` | 统一 `ObsidianBackend`、枚举、查找、版本与写闸。 |
| `lib/search.mjs`, `lib/replace.mjs` | 抽取只依赖正文的搜索/读取规则；复用现有 `computeReplacement()`，不改变旧模式结果。 |
| `lib/config.mjs`, `lib/backend.mjs`, `lib/api.mjs`, `index.js`, `mcp/server.mjs`, `client.js` | 共享模式接线、异步 ready、版本失效、工具及设置。 |
| `test/fixtures/obsidian.mjs`, `test/obsidian-*.test.mjs`, `test/api.test.mjs`, `test/client*.test.mjs`, `scripts/test-{mcp,dsh-host}.mjs` | 可控协议服务、输入边界和双入口回归。 |
| `README.md`, `docs/MCP-COMPAT.md` | 环境配置、限制、过闸、验证和回退说明。 |

### 任务 1：只读传输与边界

**文件：** 新建 `lib/obsidian-config.mjs`、`lib/obsidian-http.mjs`、`test/fixtures/obsidian.mjs`、`test/obsidian-http.test.mjs`；修改 `lib/config.mjs` 和 `test/config.test.mjs`。

**接口：** `normalizeObsidianOrigin(value, {allowHttp}) -> string`；`validateVaultRelative(value, {allowEmpty=false, markdown=false}) -> string[]`；`resolveObsidianConfig(input, env) -> {origin, folder, timeoutMs, access, token, tokenOrigin, exclusiveWriteScope}`（仅后端使用，公开 cfg 只包含四个普通配置字段）；`ObsidianClient.getStatus(budget)`、`listDir(vaultSegments,budget)`、`readNote(vaultSegments,budget) -> {path, content, stat:{mtime,size}, version?}`；`ObsidianBudget` 覆盖一次工具调用的网络预算。

- [x] **红灯：** `rejectsUnboundOriginBeforeSocket` 断言请求计数为 0；`strictTlsNoDowngrade` 下未受信证书不请求 HTTP；`scopedResponseOnly` 拒绝文档目标／不符路径；`emptyAndMissingDirectory` 两个 404 均产生 `OBSIDIAN_DIR_UNDETERMINED`；`rejectsChunkedOversize` 不依赖 `Content-Length`；`modeConfigChangesSignature` 核对四个普通字段发生变更时签名变更。
- [x] 运行 `node --test test/obsidian-http.test.mjs test/config.test.mjs`，记录新断言红灯，与原有 2 个配置基线失败分开。
- [x] 实现配置和 GET：精确校验字面回环原点、单次分段编码；私用 Node Agent 直连，拒绝所有 3xx 和代理；请求 `Accept-Encoding: identity`，非 identity 响应拒绝，不允许绕过解压后字节预算。GET `/` 需验证已认证的 Obsidian 服务与 `versions.self`；目录 JSON 与笔记 MIME/真实路径须核验。所有网络错误用 `LibraryError` 安全映射。
- [x] 重跑红灯命令，新断言变绿；检查明文令牌未进快照、状态、签名输出、日志和报错。

### 任务 2：共享只读后端与搜索预算

**文件：** 新建 `lib/obsidian.mjs`、`test/obsidian-backend.test.mjs`；修改 `lib/backend.mjs`、`lib/search.mjs`。

**接口：** `ObsidianBackend` 实现既有 `describe/ensureReady/status/search/list/read/write/replace`；只读阶段写方法拒绝；`searchDocuments(documents, query, options)`、`formatReadDocument(doc,{lines,maxBytes})` 与前置验证沿用现有搜索/read shape，文档为 `{path,content,size,mtime}`。`describe()` 提供库内相对根和所需公开配置，无 secret。

- [x] **红灯：** `matchParity` 比较相同 fixture 在 local 与 Obsidian 的 AND（同一行）、tag、`titlesOnly`、摘要及总命中；`noteVersionNotRepresentationEtag` 检查工具版本由响应体内容版本签发；`respectsScopeAndExactMatch` 检查中文、空格、歧义且零兄弟目录访问；`searchAndRecent500` 用 500 篇、20 个目录、每篇约 8 KiB 记录耗时、请求和累计字节，`limit:1` 仍命中靠后文件；`budgetErrorNotPartial` 必须给 `OBSIDIAN_BUDGET_EXCEEDED` 而不是部分成功；无 probe 状态保持零出站。
- [x] 运行 `node --test test/obsidian-backend.test.mjs test/search.test.mjs` 确认新测试先失败。
- [x] 接入后端工厂，逐层核验直接子项，限制调用内并发和整调用预算；对 404 以外的读取错误不降级为文件名片段匹配。复用纯文本规则，最近项用数值 mtime 倒序和稳定路径序；回传仅库内相对路径。每实例生成随机版本签名密钥，经 `node:crypto` HMAC 绑定路径和上游内容版本，实例销毁即失效。
- [x] 重跑，确认旧搜索断言未降低、预算统计真实、`status({probe:true})` 仅 GET；只读阶段最小交付可单独验收。

### 任务 3：隔离创建与写闸

**文件：** 扩展任务 1/2 的三个 Obsidian 模块及 fixture；新建 `test/obsidian-write.test.mjs`；修改 `lib/backend.mjs` 的实例退役逻辑。

**接口：** `ObsidianClient.putNote(vaultSegments,content,{ifNoneMatch,ifMatch,budget,beforeSend})`；`ObsidianBackend.retire()`、`.write(rel,content,{mode,ifMatch,beforeSend})`、`.replace(rel,{oldString,newString,all,count,ifMatch,beforeSend})`；Obsidian 发出的写操作用共享 `beforeSend` 立即检查实例与当前签名。

- [x] **红灯：** `writesFailClosed` 断言 read/未知版本/无独占声明/声明指错目录均 0 PUT；`createIsConditionalAndSerial` 断言省略模式仅新模式按 create、同名并发仅一成功、父目录不自动创建、别名/索引生成物不发送 PUT；`retiredBackendCannotWrite` 在请求待发时换配置并断言 0 PUT；`unknownOutcomeIsNotRetried` 断言已发送请求超时只发一次；`untrustedUpdateIsRejected` 断言持有有效 `ifMatch` 或额外 `approved:true` 也不写。
- [x] 运行 `node --test test/obsidian-write.test.mjs` 记录红灯。
- [x] 实现隔离声明 `AGENTMEMORY_OBSIDIAN_EXCLUSIVE_WRITE_SCOPE`、版本白名单、从目标核验到 PUT 完成的串行队列；规范拼写、别名冲突和真实父目录检查先于提交。创建只发 `If-None-Match: *`；412 → `FILE_EXISTS`，发送后未知 → `OBSIDIAN_WRITE_OUTCOME_UNKNOWN`，无自动重试。PUT 白名单中的版本必须由任务 5 的隔离真实服务验证解锁；自动测试用注入的隔离证据，不能变成生产开关。
- [x] 复跑新测试与任务 1/2 测试；分别记录「协议逻辑已测」和「生产创建能力尚待隔离实证」。

### 任务 4：两个入口、设置和回归

**文件：** `index.js`（Config、currentInspection、注册与提示）、`mcp/server.mjs`（env、ready、schema、错误）、`lib/api.mjs`（status/test/refresh）、`client.js`（表单、状态卡）；扩展 `test/api.test.mjs`、`test/client-render.test.mjs`、`test/client.test.mjs`、`scripts/test-mcp.mjs`、`scripts/test-dsh-host.mjs`。

**接口：** 两入口继续暴露原七个名字；`ifMatch` 是可选字符串，Obsidian 修改路径按阶段要求。`/test`、`/status`、`/refresh` 使用相同公开字段 `obsidian.{url,folder,timeoutMs,access}` 和有效权限，Obsidian 不执行 WebDAV 写探针或镜像刷新。

- [ ] **红灯：** `obsidianDraftProbeNoWrite` 测同原点只读、草稿/已保存异原点服务接收 0 次；`obsidianStdioRoundTrip` 与 `obsidianHostRoundTrip` 测七工具、config 生效、异步就绪、读结果及版本、错误包装；`obsidianSettingsOnlyPublicFields` 检查表单/JSON 无令牌、独占声明或可伪造审批；`publishUnsupportedPreservesWrite` 检查 Obsidian `PUBLISH_OBSIDIAN_UNSUPPORTED` 与成功写结果同存，cloud 仍用原码；`modeChangeCancelsQueuedWrite` 检查设置切换时 fresh inspection 能拦住旧签名的请求。
- [x] 运行 `node --test test/api.test.mjs`、`npm run test:mcp` 和具备前置条件的 `npm run test:host`／UI 测试，记录本任务的红灯。stdio 测试启动子进程时显式构造临时根和测试环境，不继承真实 Obsidian/云端凭据。
- [x] 接入配置与工具，await 两入口的 `ensureReady()`，`library_status` 不经会自动探测的 ready 分支。DSH 发送写前在同一同步步骤 recheck fresh inspection 的签名并退役旧实例，API 草稿不替换池中生效配置。设置页只编辑四个字段，区分请求权限、有效权限和实际写能力未验证。
- [x] 重跑本任务和全仓测试；Windows 旧基线只可如实核对，不降低断言或隐去跳过；缺宿主模块/UI 前置依赖单列。

### 任务 5：文档与真实环境的只读／隔离验收

**文件：** `README.md`、`docs/MCP-COMPAT.md`；必要时补隔离验收脚本，不保存令牌，不自动触碰现有 vault。

- [x] 为原生和 stdio 编写占位符配置、TLS 修复、404 歧义、只读、隔离创建、审批不可用、写结果未知、回退示例；列出 500 篇预算和信任边界。
- [x] 运行 `npm test`、`npm run check`、`npm run test:mcp`、具备前置条件时运行 `npm run test:host`。记录运行环境、Windows 基线及新测试差异，单列未运行的验证。
- [ ] 只用已经受信配置对目标进行 GET 状态和子目录检查，确认 Node 客户端能认证和验证 TLS（或已有独立批准的回环 HTTP）。缺前置条件即说明，不从历史消息取令牌或自动改配置。
- [ ] 只有操作者提供独立测试 vault、独占条件及相应许可时，才在该库使用新建的测试笔记验证真实 5.6.0 的 `If-None-Match: *`、同名拒绝和原文保全。记录版本、条件与请求结果后才把它列入正式写白名单；无法做则创建保持关闭，报告缺失的证据。

### 任务 6：条件更新（非首发，按入口分开解锁）

**文件：** `lib/obsidian.mjs`、`lib/obsidian-http.mjs`、可信审批适配层和已通过验收的对应入口；扩展 `test/obsidian-write.test.mjs` 与入口测试。适配代码路径在确认真实宿主接口或可信客户端机制后补入计划，未确认不得猜测接口或实现一个布尔参数替代品。

**接口：** 后端只接收从可信入口得出的内部审批能力；`consumeApproval({operation,origin,folder,path,version,contentDigest})` 验证目标、有效期、一次性消费，返回不可由工具参数构造的授权结论。上游 `If-Match` 从已校验的工具版本解包得到，永远只发一个强标签。

- [x] 先给出对应入口的实际可信链、审阅人看到的目标与内容、绑定与消费位置的可复现证据；若没有，保持该入口拒绝更新并报告原因。这不阻止前两阶段的验收。
- [ ] **红灯：** `versionCannotCrossFileOrInstance`、`approvalCannotReplayOrChangeContent`、`staleVersionPreservesNote`、`appendAndReplaceNeverCreate`；断言跨文件/配置版本、过期或重放审批不发 PUT，412 保留原文，`all/count` 约束并且无自动重试。先跑 `node --test test/obsidian-write.test.mjs` 确认红灯，再接入最小路径。
- [ ] 通过模拟和对应真实可信链的测试后，仅对明确批准的隔离测试笔记验证更新；未验证的入口不显示更新为可用。复跑任务 5 全套验证。

阶段末自行审查该阶段 diff 和测试证据；如约定形成提交，先加载本机提交规则并按阶段提交，只包含本阶段文件，不暂存既有索引产物。

## 执行记录（2026-11-28）

按用户「尽可能使用 3 线程并行开发」的会话指示，以波次并行子代理执行（账户并发上限实测为 2，每波 ≤2 个并行子代理，第三条线由编排者直接执行），替代本文头注「不启动子代理」的旧约定。全部改动**未 git commit**（未收到提交指令）。

- **任务 1**：完成。`lib/obsidian-config.mjs` / `lib/obsidian-http.mjs` / `test/fixtures/obsidian.mjs`（含 openssl 自签测试证书）/ `test/obsidian-http.test.mjs`（21 测试）+ `lib/config.mjs` 接线；红灯→绿灯留痕。
- **搜索/读取规则抽取**：完成。`lib/search.mjs` 新增 `searchDocuments` / `formatReadDocument` / `pickDocumentPath` 纯函数，本地检索改生成器惰性流（内存同时只持一篇），奇偶校验 46 过。
- **设置页/夹具**：完成。`client.js` Obsidian 三态 UI（24 渲染测试绿）；`scripts/test-mcp.mjs` 封闭化（临时根 + 清洗 `AGENTMEMORY_*`）；宿主脚本缺前置如实退出 1。
- **任务 2**：完成。`lib/obsidian.mjs`（`ObsidianBackend`，工厂分派）+ 9 测试；500 篇实测 521 请求 / ≈4.2 MiB / 0.4–0.8s，均在预算内；`limit` 非扫描上限已验证。
- **任务 3**：完成。`putNote` 真身（成功 204+ETag；412→`FILE_EXISTS`；发送后未知→`OBSIDIAN_WRITE_OUTCOME_UNKNOWN`，零重试）、实例级串行队列、父目录逐级核验（不自动建目录）、大小写别名拒绝、`retire()` + 池级退役、版本白名单（生产恒空=创建关闭）。8 测试绿。
- **任务 4**：完成（除 `obsidianHostRoundTrip`）。两入口 `await ensureReady()`、`ifMatch` 参数、`lib/write-guard.mjs`（签名变化→退役+`OBSIDIAN_WRITE_CANCELLED`）、publish 按模式区分错误码、API 草稿异原点 0 出站；集成修复 obsidian 模式 `library_write` 省略 mode 按 create（还原旧写法测试精确变红复绿）。stdio 往返绿；**宿主往返未运行：缺 `DSH_HOST_MODULE_ROOT`**（脚本如实输出并退出 1）。
- **任务 5**：文档定稿（README / docs/MCP-COMPAT.md / docs/MCP-CONFIG.md；凭据扫描零命中）。`npm test` 198 测试 / 193 过 / 5 失败（全部为本文已记载的 Windows 既有 POSIX 路径断言基线，零新增）；`npm run check` ✓；`npm run test:mcp` ✓（只读 23 项断言，含 obsidian 两个子进程往返）。**真实环境只读探测与隔离创建实证未运行**：本会话启动环境无 `AGENTMEMORY_OBSIDIAN_TOKEN(_ORIGIN)`、127.0.0.1:27124 无服务监听；按约束不取历史令牌、不自动改配置。生产写白名单保持空（创建保持关闭，`OBSIDIAN_WRITE_NOT_VERIFIED`）。
- **任务 6**：未实现。无可信审批链证据，按本节要求保持两入口更新拒绝（`OBSIDIAN_UPDATE_NOT_PERMITTED`）并在此报告原因；前两阶段验收不受影响。
- **遗留**：`test/search.test.mjs` / `test/replace.test.mjs` / `test/paths.test.mjs` 三个旧测试的 `%TEMP%` 目录泄漏未修（本次已手工清零残留）；schemastery 侧 schema 形态需在有宿主的环境跑 `npm run test:host` 兜底验证。

## 复验记录（2026-11-30）

- 仓库历史已含前述实现（`master`/`origin/master` 复验起点 `c759750`）；本轮在独立工作树复验、补测试及修正协议，未启动子代理。
- 实际对照 5.6.0：`file.path` 是原文；响应体内容版本是裸 token，PUT 响应加引号；其固定依赖 `markdown-patch` 2.1.0 的 token 只有 24 位。读版本先核对正文后归一化；原始路径逐字比对，拒绝替代路径。若将来实现更新，必须单独解决上游短版本碰撞；仅叠加工具 HMAC 或可信审批都不能强化服务器端前置条件。
- 完善逐段校验（请求/配置/列举共用）、错误脱敏及状态身份/认证识别。补了宿主原生工具往返脚本；当前环境未设置 `DSH_HOST_MODULE_ROOT`，脚本在宿主入口检查退出 1，新增场景未执行。代码层回归：Windows Node 26.12.1 全套 202 项，197 过、同一批既有 5 项 POSIX 路径断言失败、0 跳过；`npm run check` / `npm run test:mcp` 通过（23 项 stdio 冒烟）。
- 当前 Obsidian MCP 状态为 `OK` / `authenticated:true`（插件 5.6.0 / Obsidian 1.15.1），证书报 `ca-used-as-leaf` 建议重发。这只验证现有 MCP 连接；Node 后端专用 token/原点未注入，真实 REST 只读探测未执行。未变更用户配置、未对真实 vault 发写请求，生产创建白名单仍为空，更新仍拒绝。
