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

// Windows 设备名有扩展名时也保留，COM/LPT 的上标 ¹²³ 同样算数字。
const RESERVED_NAME = /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:COM|LPT)[1-9¹²³])$/i
const FORBIDDEN_CHARS = /[<>:"\/\\|?*\u0000-\u001f\u007f]/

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
      'Obsidian REST 地址必须是回环原点 https://127.0.0.1:<端口> 或 https://[::1]:<端口>；localhost、主机名、其他 IP、userinfo、路径/query/fragment 一律拒绝',
    )
  }
  const scheme = match[1].toLowerCase()
  const port = match[3] === undefined ? (scheme === 'https' ? 443 : 80) : Number(match[3])
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    fail('OBSIDIAN_CONFIG_INVALID', `Obsidian REST 端口不合法：${match[3]}`)
  }
  return `${scheme}://${match[2]}:${port}`
}

/** 请求与目录条目共用；用解码检查歧义，但不改变原始文件名。 */
export function isValidVaultSegment(segment) {
  if (typeof segment !== 'string' || !segment.isWellFormed()) return false
  let probe = segment
  for (let depth = 0; depth < 16; depth += 1) {
    if (
      !probe || probe.startsWith('.') || FORBIDDEN_CHARS.test(probe) ||
      probe.endsWith('.') || probe.endsWith(' ') ||
      RESERVED_NAME.test(probe.split('.', 1)[0].trimEnd())
    ) return false
    if (!probe.includes('%')) return true
    try {
      probe = decodeURIComponent(probe)
    } catch {
      return false
    }
  }
  // 超过验证上限不猜测剩余转义的语义。
  return false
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
  const segments = value.split('/')
  if (!segments.every(isValidVaultSegment)) {
    fail('OBSIDIAN_BAD_PATH', '库内路径必须是 / 分隔的 vault 相对路径；拒绝空段、隐藏段、Windows 禁用名、无效 Unicode 或不安全的百分号转义')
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

export function validateObsidianCredentialPair({ token, origin } = {}, { allowHttp = false } = {}) {
  if (typeof token !== 'string' || token.length < 1 || token.length > 4096 || /[^\x21-\x7e]/.test(token)) {
    fail('OBSIDIAN_CREDENTIAL_INVALID', 'Obsidian API Key 必须是 1–4096 个不含空格的可见 ASCII 字符；不要添加 Bearer 前缀')
  }
  try {
    return { token, origin: normalizeObsidianOrigin(origin, { allowHttp }) }
  } catch (error) {
    if (error.code === 'OBSIDIAN_HTTP_FORBIDDEN') throw error
    fail('OBSIDIAN_CREDENTIAL_INVALID', 'Obsidian 凭据必须绑定合法的 REST 回环原点（协议、IP 和端口，不含路径或凭据）')
  }
}

/** 两个值都未提供才返回 null；不允许用页面值补全错误的启动环境。 */
export function environmentObsidianCredential(env = process.env) {
  const token = env?.[TOKEN_ENV]
  const origin = env?.[TOKEN_ORIGIN_ENV]
  const provided = (value) => value !== undefined && value !== ''
  if (!provided(token) && !provided(origin)) return null
  if (!provided(token) || !provided(origin)) {
    fail('OBSIDIAN_TOKEN_MISSING', `启动环境必须成对提供 ${TOKEN_ENV} 与 ${TOKEN_ORIGIN_ENV}；只提供一个时不会回退到配置页`)
  }
  return validateObsidianCredentialPair({ token, origin }, { allowHttp: env?.[ALLOW_HTTP_ENV] === '1' })
}

/** 合成仅供后端使用的连接配置；stdio 不传入设置页凭据。 */
export function resolveObsidianConfig(input, env = process.env, settingsPair = null) {
  const source = input && typeof input === 'object' ? input : {}
  const allowHttp = env?.[ALLOW_HTTP_ENV] === '1'
  const origin = normalizeObsidianOrigin(source.url, { allowHttp })
  const folderSegments = validateVaultRelative(typeof source.folder === 'string' ? source.folder : '')
  const envPair = environmentObsidianCredential(env)
  const pair = envPair ?? (settingsPair ? validateObsidianCredentialPair(settingsPair, { allowHttp }) : null)
  if (!pair) {
    fail('OBSIDIAN_TOKEN_MISSING', `没有 Obsidian 凭据：在 DSH 设置页配置，或成对设置 ${TOKEN_ENV} 与 ${TOKEN_ORIGIN_ENV}；独立 MCP 只支持环境变量`)
  }
  const credentialSource = envPair ? 'environment' : 'settings'
  const { token, origin: tokenOrigin } = pair
  if (tokenOrigin !== origin) {
    fail('OBSIDIAN_ORIGIN_MISMATCH', `当前 Obsidian REST 原点与${envPair ? '环境变量' : '配置页'}凭据的绑定原点不一致；请求未发送，请核对地址和完整凭据组合`)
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
    credentialSource,
    allowHttp,
    exclusiveWriteScope,
  }
}
