/** Public metadata only. Never pass note text through this projection. */
import { isAbsolute } from 'node:path'
import { MODES, passwordBindingState, isHttpUrl } from './config.mjs'

const failureCodes = new Set(`
ABSOLUTE_PATH_NOT_ALLOWED AMBIGUOUS_MATCH AMBIGUOUS_PATH BAD_CONTENT BAD_LINES BAD_MODE BAD_NEW_STRING BAD_OLD_STRING BAD_PATH CONFIG_INVALID
CLOUD_AUTH_FAILED CLOUD_CONFLICT CLOUD_CONNECTION_RESET CLOUD_CREDENTIAL_REBIND_REQUIRED CLOUD_DNS_FAILED CLOUD_FILE_MISSING CLOUD_FORBIDDEN CLOUD_HTTP_ERROR CLOUD_LIBRARY_TOO_DEEP CLOUD_LIBRARY_TOO_LARGE CLOUD_LIST_INCOMPLETE CLOUD_LOCKED CLOUD_NETWORK_ERROR CLOUD_NOT_FOUND CLOUD_NO_SPACE CLOUD_RATE_LIMITED CLOUD_RESPONSE_TOO_LARGE CLOUD_SERVER_ERROR CLOUD_TIMEOUT CLOUD_TLS_ERROR CLOUD_UNREACHABLE CLOUD_UNSUPPORTED CLOUD_WRITE_CANCELLED CLOUD_WRITE_CONFLICT CLOUD_WRITE_NORMALIZED CLOUD_WRITE_NOT_APPLIED CLOUD_WRITE_NO_VERSION CLOUD_WRITE_UNVERIFIED
DIR_NOT_FOUND EMPTY_PATH EMPTY_QUERY FILE_EXISTS FILE_NOT_FOUND FILE_TOO_LARGE INDEX_FILE_WRITE_REFUSED INTERNAL_ERROR INVALID_FRONTMATTER INVALID_PATH INVALID_PUBLISH_ROOT LIBRARY_ERROR LIBRARY_ROOT_MISSING LOCAL_READ_FAILED MATCH_COUNT_MISMATCH MIRROR_IDENTITY_MISMATCH MIRROR_IDENTITY_UNKNOWN MIRROR_MANIFEST_CORRUPT MIRROR_MASS_DELETE_GUARD MIRROR_REMOTE_EMPTY MIRROR_UNOWNED NOOP_REPLACE FILE_NOT_UTF8 CLOUD_WRITE_CACHE_NOT_UPDATED MIRROR_LOCK_UNAVAILABLE MIRROR_COMMIT_INCOMPLETE MIRROR_COMMIT_FAILED MIRROR_STAGE_FAILED MIRROR_GENERATION_CHANGED MIRROR_PATH_COLLISION MIRROR_PATH_UNSUPPORTED MIRROR_TARGET_INVALID MIRROR_UNTRACKED_FILE MIRROR_SNAPSHOT_INCOMPLETE NOT_A_DIRECTORY NUL_BYTE SCAN_LIMIT SCAN_INCOMPLETE NOT_REGULAR_FILE READ_CHANGED
OBSIDIAN_AUTH_FAILED OBSIDIAN_BAD_PATH OBSIDIAN_BUDGET_EXCEEDED OBSIDIAN_CONFIG_INVALID OBSIDIAN_CONFLICT OBSIDIAN_CREDENTIAL_INVALID OBSIDIAN_CREDENTIAL_STORE_UNAVAILABLE OBSIDIAN_DIR_UNDETERMINED OBSIDIAN_HTTP_FORBIDDEN OBSIDIAN_NETWORK_ERROR OBSIDIAN_NOT_FOUND OBSIDIAN_ORIGIN_MISMATCH OBSIDIAN_PRECONDITION_FAILED OBSIDIAN_RESPONSE_INVALID OBSIDIAN_SCOPE_MISMATCH OBSIDIAN_SCOPE_NOT_DECLARED OBSIDIAN_TARGET_MISMATCH OBSIDIAN_TIMEOUT OBSIDIAN_TLS_ERROR OBSIDIAN_TOKEN_MISSING OBSIDIAN_UNREACHABLE OBSIDIAN_UPDATE_NOT_PERMITTED OBSIDIAN_WRITE_CANCELLED OBSIDIAN_WRITE_FORBIDDEN OBSIDIAN_WRITE_NOT_VERIFIED OBSIDIAN_WRITE_OUTCOME_UNKNOWN
PATH_ESCAPES_LIBRARY PUBLISH_BASH_UNAVAILABLE PUBLISH_NODE_UNAVAILABLE PUBLISH_FAILED PUBLISH_IN_PROGRESS PUBLISH_SCRIPT_MISSING PUBLISH_SPAWN_FAILED PUBLISH_TIMEOUT READ_FAILED REFRESH_FAILED REPLACE_FAILED RESERVED_PATH SEARCH_FAILED LIST_FAILED STATUS_FAILED STRING_NOT_FOUND SYMLINK_READ_REFUSED SYMLINK_WRITE_REFUSED TARGET_IS_DIR TEST_FAILED WRITE_FAILED WRITE_BUSY WRITE_CONFLICT
`.trim().split(/\s+/))
const messages = {
  INTERNAL_ERROR: '操作失败；未公开内部错误详情',
  CONFIG_INVALID: '配置无效，请检查设置页的字段提示',
  CLOUD_AUTH_FAILED: 'WebDAV 认证失败，请检查账号和凭据绑定',
  CLOUD_FORBIDDEN: 'WebDAV 拒绝此操作，请核对账号权限',
  CLOUD_NOT_FOUND: 'WebDAV 未找到请求的目录或文件',
  OBSIDIAN_ORIGIN_MISMATCH: 'Obsidian 凭据的绑定原点与当前地址不一致',
  AMBIGUOUS_PATH: '有多个匹配文件，请改用完整的库内相对路径',
  OBSIDIAN_WRITE_OUTCOME_UNKNOWN: '写入结果不明，请先核对远端内容，不要直接重试',
  CLOUD_WRITE_UNVERIFIED: '未能确认写入结果，请先核对远端内容',
  FILE_NOT_UTF8: '文件不是有效 UTF-8；没有修改，请先备份并确认编码',
  INVALID_FRONTMATTER: 'frontmatter 不符合格式要求，未写入；请按字段修复后再试',
  PUBLISH_BASH_UNAVAILABLE: 'Windows 自定义 .sh 发布脚本需要 Git Bash 或 WSL 的 bash；找不到可用的解释器，未运行脚本',
  WRITE_CONFLICT: '文件已变更，请重读后再决定是否写入',
  WRITE_BUSY: '目录有写入任务，请稍后再试；异常退出时先确认无任务再清理锁',
  FILE_EXISTS: '同名文件已存在，没有覆盖',
  FILE_NOT_FOUND: '没有找到匹配文件',
  FILE_TOO_LARGE: '文件超出读取上限，请使用专门的分段读取工具',
  READ_CHANGED: '读取期间文件发生变化，本次结果不可用',
  SCAN_LIMIT: '扫描达到预算上限，无法保证结果完整',
  SCAN_INCOMPLETE: '扫描未完成，无法确认唯一候选，请使用完整相对路径',
  OBSIDIAN_WRITE_CANCELLED: '配置或凭据已变化，本次写入已取消，请先确认目标',
  CLOUD_WRITE_CANCELLED: 'WebDAV 目标或凭据已变化，未发送排队的请求，请先确认目标',
  CLOUD_WRITE_CACHE_NOT_UPDATED: '远端写入已完成，本地镜像未确认更新；请先刷新核对，不要重复写入',
  MIRROR_COMMIT_INCOMPLETE: '镜像提交未完成；暂不提供读取，请先核对镜像状态',
  LOCAL_READ_FAILED: '无法读取所选目录，请核对路径和读取权限',
}
const safeCode = (code, fallback) => failureCodes.has(code) ? code : failureCodes.has(fallback) ? fallback : 'INTERNAL_ERROR'
export function publicError(error, fallbackCode = 'INTERNAL_ERROR') {
  const code = safeCode(error?.code, fallbackCode)
  const result = { code, message: messages[code] ?? `操作未完成（${code}）` }
  if (code === 'AMBIGUOUS_PATH' && Array.isArray(error?.details?.candidates)) {
    result.details = { candidates: error.details.candidates.filter(p => typeof p === 'string' && !isAbsolute(p) && !p.includes('://') && !/[\x00-\x1f]/.test(p)).slice(0,20) }
  }
  if (code === 'INVALID_FRONTMATTER' && Array.isArray(error?.issues)) {
    const issues = error.issues
      .filter(i => i && typeof i === 'object' && typeof i.code === 'string' && /^[A-Z][A-Z0-9_]{0,39}$/.test(i.code))
      .map(i => ({
        code: i.code,
        field: typeof i.field === 'string' && /^[A-Za-z_][\w-]{0,31}$/.test(i.field) ? i.field : (i.field === '' ? '' : 'frontmatter'),
        line: Number.isInteger(i.line) && i.line > 0 ? i.line : 1,
      }))
      .slice(0, 12)
    if (issues.length) result.issues = issues
  }
  return result
}

/** Malformed URLs cannot be reconstructed safely. Do not repair or reflect them. */
export function publicWebDavUrl(value) {
  if (!isHttpUrl(value) || /^https?:\/\/[^/]*@/i.test(value)) return ''
  try {
    const u = new URL(value)
    return u.hostname && !u.username && !u.password && !/\/{2,}/.test(u.pathname) ? value : ''
  } catch { return '' }
}
export const publicLocalPath = value => typeof value === 'string' && isAbsolute(value) && !value.includes('\0') ? value : ''
export function publicSettings(inspection) {
  const { cfg, effective, passwordSet, obsidianSettings, errors, warnings } = inspection
  return {
    mode: MODES.includes(cfg.mode) ? cfg.mode : null,
    local: { configured: publicLocalPath(cfg.local.root || cfg.legacyRoot), effectiveRoot: effective?.local.root ?? null, source: effective?.local.source ?? null },
    cloud: {
      url: publicWebDavUrl(cfg.cloud.url), username: cfg.cloud.username, passwordSet: Boolean(passwordSet),
      passwordBinding: passwordBindingState(cfg.cloud), cacheDir: effective?.cloud.cacheDir ?? null,
      cacheDirSource: effective?.cloud.cacheDirSource ?? null, refreshTtlMs: cfg.cloud.refreshTtlMs,
      timeoutMs: cfg.cloud.timeoutMs, retries: cfg.cloud.retries, insecureTls: cfg.cloud.insecureTls,
    },
    obsidian: obsidianSettings.safe, obsidianEnvironment: obsidianSettings.environment,
    // These are created by validateConfig's static diagnostics, not raw platform/transport errors.
    errors, warnings, publish: { script: publicLocalPath(cfg.publish.script), timeoutMs: cfg.publish.timeoutMs },
  }
}
function select(obj, fields) {
  return Object.fromEntries(fields.filter(key => obj[key] !== undefined).map(key => [key, obj[key]]))
}
export function publicProbe(input) {
  const result = select(input, ['ok','read','readScope','write','writeTested','writeAccessHint','partial','status','latencyMs','entries','authenticated','folderCheck'])
  if (input.versions !== undefined) result.versions = typeof input.versions === 'string' && /^\d{1,5}(?:\.\d{1,5}){1,3}$/.test(input.versions) ? input.versions : null
  if (input.url !== undefined) result.url = publicWebDavUrl(input.url)
  if (input.ok === false) {
    if (input.partial && !input.code) result.message = '目录未能完整枚举，无法确认读取状态'
    else Object.assign(result, publicError(input, 'TEST_FAILED'))
  }
  if (input.writeCode) {
    const { code, message } = publicError({ code: input.writeCode }, 'WRITE_FAILED')
    Object.assign(result, { writeCode: code, writeMessage: message })
  }
  return result
}
function diagnostic(error) {
  if (!error) return null
  return { ...publicError(error), ...(Number.isFinite(error.at) ? { at: error.at } : {}), ...(error.stale === true ? { stale: true } : {}) }
}
const queryWarnings = new Set(['目录未能完整枚举，统计仅包含已确认的条目。','扫描已达预算，结果不完整', '部分条目不可读，结果不完整', '部分笔记的元数据仅检查了文件开头，未确认全部字段'])
// Keep success results (including note bodies) unchanged except the transport diagnostic fields.
const cleanWarning = warning => typeof warning !== 'string' ? diagnostic(warning) :
  warning.split('；').every(item => queryWarnings.has(item)) ? warning : '查询结果可能不完整'
export function publicResultMetadata(result) {
  const out = { ...result }
  if (out.warning) out.warning = cleanWarning(out.warning)
  if (Array.isArray(out.warnings)) out.warnings = out.warnings.map(cleanWarning)
  if (out.verificationWarning) out.verificationWarning = diagnostic(out.verificationWarning)
  return out
}
export function publicSyncResult(result) {
  const view = select(result, ['ok','stale','partial','skipped','downloaded','deleted','checked'])
  if (result.error) view.error = diagnostic(result.error)
  if (Array.isArray(result.failed)) view.failed = result.failed.map(diagnostic)
  return view
}
export function publicBackendStatus(status) {
  const out = select(status, ['mode','root','rootSource','exists','files','markdownFiles','writable','host','username',
    'passwordSet','mirror','identity','ownership','cacheDirSource','refreshTtlMs','timeoutMs','retries','insecureTls',
    'lastSyncAt','folder','access','partial'])
  if (status.url !== undefined) out.url = publicWebDavUrl(status.url)
  if (status.reason !== undefined) out.reason = ['missing','not-a-directory'].includes(status.reason) ? status.reason : '检查失败'
  if (status.publish) out.publish = select(status.publish, ['supported', 'script'])
  if (status.writeCapability) out.writeCapability = select(status.writeCapability, ['requested','scopeDeclared','verified','create','update','reason'])
  if (status.freshness) out.freshness = select(status.freshness, ['total','withEtag','etagAvailable'])
  if (status.stats) out.stats = publicSyncResult(status.stats)
  if ('lastError' in status) out.lastError = diagnostic(status.lastError)
  if ('warning' in status) out.warning = cleanWarning(status.warning)
  if (status.probe) out.probe = publicProbe(status.probe)
  return out
}
