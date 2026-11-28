/**
 * Obsidian 后端的纯配置层：原点归一化、vault 相对路径校验、启动环境凭据配对。
 *
 * 零网络、零 fs：这里只做判定，发请求是 lib/obsidian-http.mjs 的事。
 * 安全约束的权威来源是 docs/superpowers/specs/2026-11-28-obsidian-backend-design.md：
 * 1. 只连字面回环 `127.0.0.1` / `[::1]` 上配置的**非根子目录**；
 * 2. `AGENTMEMORY_OBSIDIAN_TOKEN` 与 `AGENTMEMORY_OBSIDIAN_TOKEN_ORIGIN` 必须成对
 *    来自受信任的启动环境，绑定原点与配置原点**逐字相等**才算绑定；
 * 3. 违规一律用 `LibraryError` 抛稳定错误码，消息带修复提示；令牌绝不进任何消息。
 */
import { GENERATED_FILES, LibraryError } from './paths.mjs'

export const ALLOW_HTTP_ENV = 'AGENTMEMORY_OBSIDIAN_ALLOW_HTTP'
export const EXCLUSIVE_SCOPE_ENV = 'AGENTMEMORY_OBSIDIAN_EXCLUSIVE_WRITE_SCOPE'
export const TOKEN_ENV = 'AGENTMEMORY_OBSIDIAN_TOKEN'
export const TOKEN_ORIGIN_ENV = 'AGENTMEMORY_OBSIDIAN_TOKEN_ORIGIN'

/** Windows 保留设备名（大小写不限；段级精确匹配）。 */
const RESERVED_NAMES = new Set([
  'CON', 'PRN', 'AUX', 'NUL',
  'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9',
  'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9',
])

const CONTROL_CHAR = /[\u0000-\u001f\u007f]/
const DRIVE_LETTER = /^[a-zA-Z]:/

const fail = (code, message) => {
  throw new LibraryError(code, message)
}

/** 消息里的路径预览：超长截断，不换行。 */
const preview = (value) => {
  const text = String(value)
  return text.length > 60 ? `${text.slice(0, 60)}…` : text
}

/**
 * URL 实例 → 规范原点串：默认端口补全成显式端口，使「绑定原点」可以用
 * **精确字符串比较**（`https://127.0.0.1` 与 `https://127.0.0.1:443` 是同一原点）。
 * 注意 `URL.origin` 会丢掉默认端口，不能直接用。
 */
export function canonicalOriginOf(parsedUrl) {
  const defaultPort = parsedUrl.protocol === 'https:' ? 443 : 80
  const port = parsedUrl.port === '' ? defaultPort : Number(parsedUrl.port)
  return `${parsedUrl.protocol}//${parsedUrl.hostname}:${port}`
}

/**
 * 归一化 Obsidian REST 原点。只接受字面回环 `127.0.0.1` / `[::1]`（`::1` 必须带
 * 方括号），拒绝 localhost、其他 IP、主机名、userinfo、任何 path/query/fragment。
 * scheme 仅 `https:`；`http:` 仅在 `allowHttp === true` 时接受（否则
 * `OBSIDIAN_HTTP_FORBIDDEN`）。返回形如 `https://127.0.0.1:27124`。
 *
 * 主机校验用**原始字符串**的正则，不走 `new URL()`：WHATWG 解析器会把
 * `127.1`、`0x7f.1` 之类 IPv4 速记静默归一化成 127.0.0.1，而这里只认字面形式。
 */
export function normalizeObsidianOrigin(value, { allowHttp = false } = {}) {
  if (typeof value !== 'string' || value.trim() === '') {
    fail('OBSIDIAN_CONFIG_INVALID', 'Obsidian REST 地址必须是字符串（例如 https://127.0.0.1:27124）')
  }
  const trimmed = value.trim()
  if (/^http:\/\//i.test(trimmed) && !allowHttp) {
    fail(
      'OBSIDIAN_HTTP_FORBIDDEN',
      'Obsidian REST 默认只接受 HTTPS 回环；确需明文 HTTP 时，用启动环境 AGENTMEMORY_OBSIDIAN_ALLOW_HTTP=1 显式开启（仅限受信部署）',
    )
  }
  const match = /^(https?):\/\/(127\.0\.0\.1|\[::1\])(?::(\d{1,5}))?(\/)?$/i.exec(trimmed)
  if (!match) {
    fail(
      'OBSIDIAN_CONFIG_INVALID',
      `Obsidian REST 地址必须是回环原点 https://127.0.0.1:<端口> 或 https://[::1]:<端口>（收到「${preview(value)}」）；localhost、主机名、其他 IP、userinfo、路径/query/fragment 一律拒绝`,
    )
  }
  const scheme = match[1].toLowerCase()
  const port = match[3] === undefined ? (scheme === 'https' ? 443 : 80) : Number(match[3])
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    fail('OBSIDIAN_CONFIG_INVALID', `Obsidian REST 端口不合法：${match[3]}`)
  }
  return `${scheme}://${match[2]}:${port}`
}

/**
 * 检查一个段里的百分号转义：**任意层解码**（含 %252F 这类重复编码）后得到
 * 分隔符、`.` / `..`、隐藏段、控制字符或 Windows 保留名都拒绝；无法解码的
 * 转义同样拒绝（客户端按原始名逐段单次编码，段里的转义只能制造歧义）。
 */
const checkEscapes = (segment) => {
  if (!segment.includes('%')) return
  let probe = segment
  for (let depth = 0; depth < 16 && probe.includes('%'); depth += 1) {
    let decoded
    try {
      decoded = decodeURIComponent(probe)
    } catch {
      fail(
        'OBSIDIAN_BAD_PATH',
        `路径段「${preview(segment)}」含无法解码的百分号转义；请用原始文件名，不要手工编码（中文和空格可以直接用）`,
      )
    }
    if (decoded.includes('/') || decoded.includes('\\')) {
      fail('OBSIDIAN_BAD_PATH', `路径段「${preview(segment)}」解码后得到路径分隔符（穿越企图），拒绝`)
    }
    if (decoded === '' || decoded === '.' || decoded === '..') {
      fail('OBSIDIAN_BAD_PATH', `路径段「${preview(segment)}」解码后得到${decoded === '' ? '空段' : `「${decoded}」`}，拒绝`)
    }
    if (decoded.startsWith('.')) {
      fail('OBSIDIAN_BAD_PATH', `路径段「${preview(segment)}」解码后得到隐藏段「${preview(decoded)}」，拒绝`)
    }
    if (CONTROL_CHAR.test(decoded)) {
      fail('OBSIDIAN_BAD_PATH', `路径段「${preview(segment)}」解码后含控制字符，拒绝`)
    }
    if (RESERVED_NAMES.has(decoded.toUpperCase())) {
      fail('OBSIDIAN_BAD_PATH', `路径段「${preview(segment)}」解码后是 Windows 保留名「${decoded}」，拒绝`)
    }
    if (decoded === probe) break
    probe = decoded
  }
}

/**
 * 校验 vault 相对路径，返回**逐段数组**（段内容保持原样，支持中文与空格）。
 *
 * 拒绝：非字符串/空（除非 allowEmpty）、绝对路径、盘符、反斜杠、NUL、空段、
 * `.` / `..`、隐藏段（首字符 `.`）、控制字符、Windows 保留名（大小写不限）、
 * 段尾点或尾空格、以及任意层解码后得到分隔符/点段/禁用名的百分号转义。
 * `markdown=true` 时最后一段必须以 `.md` 结尾（大小写不限），且不是索引生成物。
 */
export function validateVaultRelative(value, { allowEmpty = false, markdown = false } = {}) {
  if (typeof value !== 'string') {
    fail('OBSIDIAN_BAD_PATH', '库内路径必须是字符串；请用 / 分隔的 vault 相对路径（例如 AgentMemory/主题/笔记.md）')
  }
  if (value === '') {
    if (allowEmpty) return []
    fail('OBSIDIAN_BAD_PATH', '库内路径不能为空；Obsidian 模式只连非根子目录（例如 AgentMemory）')
  }
  if (value.startsWith('/') || value.startsWith('\\')) {
    fail('OBSIDIAN_BAD_PATH', `库内路径必须是 vault 相对路径，不能以 / 或 \\ 开头（收到「${preview(value)}」）`)
  }
  if (value.includes('\\')) {
    fail('OBSIDIAN_BAD_PATH', '库内路径用 / 分隔；反斜杠是 Windows 分隔符，一律拒绝')
  }
  if (value.includes('\0')) {
    fail('OBSIDIAN_BAD_PATH', '库内路径不能包含 NUL 字符')
  }
  if (DRIVE_LETTER.test(value)) {
    fail('OBSIDIAN_BAD_PATH', '库内路径不能是盘符路径（如 C:\\）；只接受 vault 相对路径')
  }
  const segments = value.split('/')
  for (const segment of segments) {
    if (segment === '') {
      fail('OBSIDIAN_BAD_PATH', '库内路径有空段（连续 / 或首尾 /）；请写规范路径如 AgentMemory/主题/笔记.md')
    }
    if (segment === '.' || segment === '..') {
      fail('OBSIDIAN_BAD_PATH', `路径段「${segment}」不允许；点段与上级目录遍历一律拒绝`)
    }
    if (segment.startsWith('.')) {
      fail('OBSIDIAN_BAD_PATH', `路径段「${preview(segment)}」以点开头（隐藏段），一律拒绝`)
    }
    if (CONTROL_CHAR.test(segment)) {
      fail('OBSIDIAN_BAD_PATH', `路径段「${preview(segment)}」含控制字符，拒绝`)
    }
    if (segment.endsWith('.') || segment.endsWith(' ')) {
      fail('OBSIDIAN_BAD_PATH', `路径段「${preview(segment)}」以点或空格结尾；Windows 会静默丢弃它们，请去掉`)
    }
    if (RESERVED_NAMES.has(segment.toUpperCase())) {
      fail('OBSIDIAN_BAD_PATH', `路径段「${segment}」是 Windows 保留设备名（CON/PRN/AUX/NUL/COM1-9/LPT1-9），拒绝`)
    }
    checkEscapes(segment)
  }
  if (markdown) {
    const last = segments[segments.length - 1]
    if (!last.toLowerCase().endsWith('.md')) {
      fail('OBSIDIAN_BAD_PATH', `笔记路径必须以 .md 结尾（大小写不限），收到「${preview(last)}」`)
    }
    if (GENERATED_FILES.has(last)) {
      fail('OBSIDIAN_BAD_PATH', `「${last}」是索引生成物（_index.json / _索引.md），一律不读不写`)
    }
  }
  return segments
}

/** 解析独占写声明（仅启动环境提供；解析失败/目标不符 → OBSIDIAN_SCOPE_MISMATCH）。 */
const parseExclusiveScope = (raw, { origin, folderSegments, allowHttp }) => {
  const failScope = (reason) =>
    fail(
      'OBSIDIAN_SCOPE_MISMATCH',
      `AGENTMEMORY_OBSIDIAN_EXCLUSIVE_WRITE_SCOPE 与当前目标不符：${reason}；它必须是 {"origin":<与配置一致的原点>,"folder":<等于或位于配置子目录之下>} 的 JSON`,
    )
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    failScope('不是合法 JSON')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    failScope('必须是 JSON 对象')
  }
  let scopeSegments
  try {
    if (typeof parsed.origin !== 'string' || normalizeObsidianOrigin(parsed.origin, { allowHttp }) !== origin) {
      failScope('origin 与配置原点不一致')
    }
    if (typeof parsed.folder !== 'string') {
      failScope('folder 缺失')
    }
    scopeSegments = validateVaultRelative(parsed.folder)
  } catch (error) {
    if (error instanceof LibraryError && error.code === 'OBSIDIAN_SCOPE_MISMATCH') throw error
    failScope('origin/folder 校验未通过')
  }
  const covered = folderSegments.every((segment, index) => scopeSegments[index] === segment)
  if (!covered) {
    failScope('folder 既不等于配置子目录，也不位于其之下')
  }
  return { origin, folderSegments: scopeSegments }
}

/**
 * 把已归一化的四个普通字段 `{url, folder, timeoutMs, access}` 与启动环境合成为
 * 完整的 Obsidian 连接配置。仅后端使用；公开配置只包含四个普通字段。
 *
 * @param {object} input `{url, folder, timeoutMs, access}`（readConfig 归一化后的普通值）
 * @param {object} [env] 启动环境（默认 process.env）
 * @returns {{origin, folder, folderSegments, timeoutMs, access, token, tokenOrigin, allowHttp, exclusiveWriteScope}}
 */
export function resolveObsidianConfig(input, env = process.env) {
  const source = input && typeof input === 'object' ? input : {}
  const allowHttp = env?.[ALLOW_HTTP_ENV] === '1'
  const origin = normalizeObsidianOrigin(source.url, { allowHttp })
  const folderSegments = validateVaultRelative(typeof source.folder === 'string' ? source.folder : '')

  const token = env?.[TOKEN_ENV]
  const tokenOriginEnv = env?.[TOKEN_ORIGIN_ENV]
  const hasToken = typeof token === 'string' && token !== ''
  const hasTokenOrigin = typeof tokenOriginEnv === 'string' && tokenOriginEnv !== ''
  if (!hasToken || !hasTokenOrigin) {
    fail(
      'OBSIDIAN_TOKEN_MISSING',
      `Obsidian 模式必须同时设置 ${TOKEN_ENV} 与 ${TOKEN_ORIGIN_ENV}（成对提供，缺一不可）；它们来自受信任的启动环境，不进设置页`,
    )
  }
  const tokenOrigin = normalizeObsidianOrigin(tokenOriginEnv, { allowHttp })
  if (tokenOrigin !== origin) {
    fail(
      'OBSIDIAN_ORIGIN_MISMATCH',
      `令牌绑定原点（${tokenOriginEnv}）与配置原点（${origin}）不一致；更换服务请在启动环境里同时更新令牌与绑定原点并重启`,
    )
  }

  const scopeRaw = env?.[EXCLUSIVE_SCOPE_ENV]
  const exclusiveWriteScope =
    scopeRaw === undefined || scopeRaw === ''
      ? null
      : parseExclusiveScope(scopeRaw, { origin, folderSegments, allowHttp })

  return {
    origin,
    folder: folderSegments.join('/'),
    folderSegments,
    timeoutMs: source.timeoutMs,
    access: source.access,
    token,
    tokenOrigin,
    allowHttp,
    exclusiveWriteScope,
  }
}
