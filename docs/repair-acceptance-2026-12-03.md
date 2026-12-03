# G1–G11 修复验收记录（2026-12-03）

本文件对应 `2026-12-03-agentmemory-repair.md` 的 T7。**它不构成上线授权**：计划里的 T8（受控发布与观察）与签署流程均未执行。

## 一、环境与命令

| 项 | 值 |
|---|---|
| 基线 SHA | `cfcef9243279e5e42ac2b8c85784964397159b11`（`kmizmal/dsh-agentmemory-library` master） |
| 候选 SHA | `9ae21ad`（分支 `repair/agentmemory-safety`，隔离 worktree） |
| 平台 | Windows 11 / Node `v26.12.1` |
| 服务端 | 仓库内假 WebDAV（`test/helpers/fake-dav.mjs`）与假 Obsidian（`test/fixtures/obsidian.mjs`），**未连真实库** |
| 数据 | 全部合成标记与临时目录；未读写真实资料库 |

| 命令 | 退出码 | 结果 |
|---|---|---|
| `npm run check` | 0 | `Syntax checked 43 source/test files; DSH manifest present.` |
| `npm test` | 0 | tests 263 / pass 236 / fail 0 / skipped 27 |
| `node scripts/test-mcp.mjs --write` | 0 | 写→读→删往返通过，末行「全部通过」 |
| `npm run test:host` | **未运行** | 缺 `DSH_HOST_MODULE_ROOT`；本机 DSH 在 `app.asar` 内，取不到 `host-test.mjs` |

基线（上一轮审查记录，非本次执行）：215 项 / 184 pass / 5 fail / 26 skip。候选：263 项 / 236 pass / **0 fail** / 27 skip。

## 二、逐项验收

| 目标 | 计划要求的验证 | 实际执行 | 结论 |
|---|---|---|---|
| G1 镜像归属 | 非空目录首次指定、同步后另放文件、正常受管删除、不完整枚举 | `test/mirror-identity.test.mjs`：`清单记录身份；陌生文件永不被镜像清理删除`、`远端删除：只删自己清单里记录过、且本次枚举完整的文件`、`部分失败的 207（有条目非 2xx）→ 整轮同步失败，本地镜像一个都不删`、`非空且无清单的显式缓存目录：拒绝接管，不下载也不删除` | **通过（夹具）** |
| G2 缓存隔离 | 同 URL 换账号、显式目录换库、TTL 内外、401/403 后、断网、重启 | 同上文件：`身份派生…换账号换目录`、`身份不匹配：拒绝接管其它账号的镜像目录，原目录分毫不动`、`401/403：不再降级读缓存`、`认证失败锁存：之后即使网络抖动…`、`probe 收到 207 但库根条目是 403 → 不解锁`、`空远端不解锁` | **通过（夹具）**；「重启进程再测」由构造新 `CloudBackend` 实例覆盖，未另起进程 |
| G3 并发提交 | 两写者同基线、并发创建、服务忽略条件 | `test/write-conditional.test.mjs`：`创建：必须发 If-None-Match:*…412 按冲突处理`、`覆盖：本地正文已过期 → 在发出 PUT 之前就拒绝`、`覆盖：正文一致时带 If-Match，且版本号来自同一次 GET`、`服务端不提供 ETag：拒绝覆盖写`；`test/write-version.test.mjs` 两例覆盖「PUT 不回 ETag 时现查」 | **通过（夹具）** |
| G4 读边界 | 文件链接、目录链接、循环、直接与模糊定位 | `test/read-boundary.test.mjs`：`符号链接到库外：检索不收录、读取被拒、列表跳过`、`scoped list：目录符号链接指向库外 → 拒绝，连文件名都不给`、`目录符号链接成环：遍历不会挂死` | **通过（夹具，Windows）**；未测 Windows junction/挂载点形态，未测 macOS |
| G5 凭据换源 | 只改 URL、只改账号、改目标并给新密码、同身份不改密码 | `test/settings-credential.test.mjs`：`换了账号但没填新密码 → 拒绝试连，且零出站`、`同账号同地址不填密码 → 仍然复用`、`密码绑定过期 → STALE_BINDING`、`后端也拒绝把旧密码用于新目标`、`旧配置里的密码没有绑定信息 → 配置层直接拒绝`、`地址里的连续斜杠直接拒绝` | **夹具通过**；真实宿主表单未跑，**按计划不签宿主验收** |
| G6 无 ETag | 等长修改、非空变空、无可靠时间戳 | `test/write-conditional.test.mjs`：`G6：无 ETag 时字节数相同但内容变了 → 强制刷新能拿到新正文`、`G6：远端文件变成空文件时镜像也要跟着变空` | **通过（夹具）**；「无可靠时间戳」与字节数变化叠加的用例未单独覆盖 |
| G7 行尾 | LF/CRLF 读、列、标签检索，行号一致 | `test/search-crlf.test.mjs`：`CRLF 文档的 frontmatter 与 LF 等价`、`CRLF 文档在检索结果里带摘要与标签` | **通过（夹具）** |
| G8 标题限定 | 仅 H1 / 仅正文 / 两处都有 | `test/search-crlf.test.mjs`：`titlesOnly 的 matchCount / matches 只来自 frontmatter 范围` | **通过（夹具）**；未单独断言「正文命中不误计」的三组对照矩阵 |
| G9 脚本选择 | 显式指定只跑它、显式缺失报错且默认未执行、未指定走默认 | `test/mcp-config.test.mjs` 四例 + `scripts/test-mcp.mjs --write` 端到端 | **通过（夹具 + 真实 MCP 子进程）**；真实 DSH 宿主未跑 |
| G10 目录状态 | 「已认证但目录 404」「可列」「认证失败」三态 | `test/settings-credential.test.mjs`：`目录 404 → 认证成功与目录可读分开报，不再显示「读取 ✓」`；`client.js` 三态渲染未做 UI 截图断言 | **部分通过**：接口语义已锁，UI 文案靠代码审查 |
| G11 文件权限 | POSIX `0600` 笔记 + 宽松 umask 跑覆盖/追加/替换 | `test/read-boundary.test.mjs`：`G11：原子写保留原文件权限（POSIX）` —— 本机 **skip（win32）** | **未验证**：需 Linux CI；不得勾选通过 |

## 三、基线 5 个失败项的裁定

| 失败 | 裁定 |
|---|---|
| `cloud.test.mjs` 期望 `主题/copyparty.md`，实得 `主题\copyparty.md` | 测试平台假设；实现已统一 POSIX 分隔符，断言改为字面量 |
| `config.test.mjs` 期望 `/from/local`、`/var/cache/x` | 测试平台假设；实现走 `resolve()`，断言改 `resolve(...)` |
| `paths.test.mjs` 期望 `/tmp/from-arg` | 同上 |
| `paths.test.mjs` 期望 `INDEX_FILE_WRITE_REFUSED`，实得 `undefined` | **真实实现 bug**：`assertWritableTarget` 用 `lastIndexOf(sep)` 取 basename，在 `C:/x/_index.json` 返回 -1，闸门整体失效；已改 `basename(abs)` |
| 26 项 skipped | 前端渲染测试，缺依赖；未放宽、未删除 |

## 四、未验证项（不得记为通过）

1. `npm run test:host`：缺宿主模块根，未执行。
2. G11 权限位：Windows 上 skip，需 POSIX 复验。
3. T8 受控发布与观察：本仓无发布通道，未执行；不扩量、不试点。
4. 服务端**既无 `resourcetype` 又无 href 尾斜杠**的退化响应：会被判成文件，未加启发式（会把「文件改名」误判成目录）。见 README 已知限制。
5. 目录「代际」无原子事务：重读清单只把窗口收窄到「最后一次 PROPFIND → 删除」之间。
6. G5/G10 的宿主侧（真实表单、真实渲染）只做了接口与纯函数层验证。

## 五、签核（留空）

| 角色 | 姓名 | 日期 | 证据编号 |
|---|---|---|---|
| 执行人 | | | 本文件 + 上述测试 |
| QA（G1–G11 逐项） | | | |
| 数据与安全审核 | | | |
| 发布负责人 | | | |
