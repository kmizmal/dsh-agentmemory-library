/**
 * 双模式配置：**本地目录** 与 **WebDAV 云端**。
 *
 * 为什么要有这一层：插件原来只有一个 `root`（本机目录）。加了云端模式之后，
 * 配置里同时存在两组字段，而「哪一组生效」只由 `mode` 决定 —— 如果不把
 * 归一化 / 校验 / 生效值解析收在一个纯函数模块里，`index.js`、HTTP 路由、
 * 设置页三处迟早会各写一套判定，然后互相打架。
 *
 * 三条约定（改动时别破坏）：
 * 1. **互斥**：`mode=local` 时只看 `local.root`；`mode=cloud` 时只看 `cloud.*`。
 *    另一组字段原样保留但不参与任何行为，切回去时值还在。
 * 2. **兼容**：旧的顶层 `root` 仍然有效，等价于 `local.root`（`local.root` 优先）。
 *    旧的 `~/.config/agentmemory-webdav.json` 里的 `localRoot` 继续作为本地库根的
 *    兜底来源；它不再被云端模式隐式继承（云端一律以显式配置为准，避免"以为连的是 A 站"）。
 * 3. **纯函数**：这里不读 DSH 宿主、不发网络请求、不写文件；只有 `readLegacyFile()`
 *    会读一次那个历史配置文件（读不到返回 null，不抛）。
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { DEFAULT_ROOT, LibraryError } from './paths.mjs'
import { ALLOW_HTTP_ENV, normalizeObsidianOrigin, validateVaultRelative } from './obsidian-config.mjs'

export const MODE_LOCAL = 'local'
export const MODE_CLOUD = 'cloud'
export const MODE_OBSIDIAN = 'obsidian'
export const MODES = [MODE_LOCAL, MODE_CLOUD, MODE_OBSIDIAN]

/** 历史配置文件：cron / rclone / 旧版 skill 一直在用，保留为本地库根的兜底与"一键导入"来源。 */
export const LEGACY_CONFIG_PATH = join(homedir(), '.config', 'agentmemory-webdav.json')
/** 云端模式的默认镜像根；按「URL+账号」身份哈希分子目录，多个库/多个账号互不覆盖。 */
export const DEFAULT_CACHE_ROOT = join(homedir(), '.cache', 'dsh-agentmemory-library')

/**
 * 规范化 DAV 目标：scheme/host 小写、去掉结尾斜杠。
 * 只差一个尾斜杠的同一个库不该被当成两个镜像。
 */
function canonicalTarget(url) {
  const raw = String(url ?? '').trim()
  if (!raw) return ''
  try {
    const parsed = new URL(raw)
    const path = parsed.pathname.replace(/\/+$/, '')
    return `${parsed.protocol}//${parsed.host.toLowerCase()}${path}${parsed.search}`
  } catch {
    return raw.replace(/\/+$/, '')
  }
}

/**
 * 镜像身份：同一「库地址 + 账号」= 同一份镜像。
 *
 * 密码**不**参与（轮换密码不该换目录）；账号**必须**参与 —— 以前默认目录只按 URL
 * 哈希，换个账号登录就会直接读到上一个人的缓存。返回值是短哈希，避免把用户名
 * 写进目录名/清单。
 */
export function mirrorIdentityOf(cloud = {}) {
  const key = `${canonicalTarget(cloud?.url)}\n${String(cloud?.username ?? '').trim()}`
  return createHash('sha1').update(key).digest('hex').slice(0, 12)
}

/**
 * 密码与目标的绑定状态。
 *
 * 保存密码时把「当时连的是哪个地址 + 哪个账号」一起记下来（`cloud.passwordFor`）。
 * 之后地址/账号变了而密码没重填 ⇒ `stale`：这份密码属于**另一个目标**，拿来连新的
 * 服务端要么被拒（还算好），要么连上了别人的库（把记忆写在别人账下）。
 *
 * - `bound`   有密码也有绑定，且与当前目标一致
 * - `stale`   有密码也有绑定，但目标已变（必须重填或清除）
 * - `legacy`  有密码但没绑定（旧配置）：无法判断，运行时放行但状态里标出来
 * - `none`    没密码
 */
export function passwordBindingState(cloud = {}) {
  if (!cloud?.password) return 'none'
  const binding = cloud.passwordFor
  // 没记地址（老配置，或设置层把可选对象材化成 {}）＝ 没有可用绑定，按 legacy 处理。
  if (!binding || typeof binding !== 'object' || !String(binding.url ?? '').trim()) return 'legacy'
  const sameUrl = canonicalTarget(binding.url) === canonicalTarget(cloud.url)
  const sameUser = String(binding.username ?? '').trim() === String(cloud.username ?? '').trim()
  return sameUrl && sameUser ? 'bound' : 'stale'
}

/**
 * publish 脚本的默认位置。
 *
 * 不再写死绝对路径：skill 可能装在 `$DSH_HOME/skills`、`~/.agents/skills`、
 * 项目内 `.agents/skills`，或者根本不是 skill 目录。按顺序找第一个存在的；
 * 都不存在才回落到 `~/.agents/skills/...`（让报错信息里是一个可读的路径）。
 */
const PUBLISH_RELATIVE = 'agentmemory-library/scripts/publish.sh'

export function defaultPublishScript(env = process.env) {
  // 注意：`homedir()` 读的是真实 HOME，不认传进来的 env.HOME —— 测试里要造"别处"的
  // 场景只能靠 DSH_HOME / DSH_AGENTS_HOME 两个变量。
  const home = env.DSH_HOME || join(homedir(), '.dsh')
  const agentsHome = env.DSH_AGENTS_HOME || join(homedir(), '.agents')
  const candidates = [
    join(home, 'skills', PUBLISH_RELATIVE),
    join(agentsHome, 'skills', PUBLISH_RELATIVE),
  ]
  for (const candidate of candidates) {
    try {
      if (existsSync(candidate)) return candidate
    } catch {
      /* 权限之类的问题：继续找下一个 */
    }
  }
  return candidates[1]
}

export const DEFAULT_CLOUD = Object.freeze({
  refreshTtlMs: 60_000,
  timeoutMs: 20_000,
  retries: 2,
  insecureTls: false,
})

/** Obsidian 模式的默认超时（一次工具调用的整个网络操作）。 */
const DEFAULT_OBSIDIAN_TIMEOUT_MS = 20_000
/** Obsidian 请求权限枚举：配置是上限，不是实际写能力。 */
const OBSIDIAN_ACCESS_LEVELS = ['read', 'create', 'update']
const OBSIDIAN_ENV_FIELDS = {
  url: 'AGENTMEMORY_OBSIDIAN_URL',
  folder: 'AGENTMEMORY_OBSIDIAN_FOLDER',
  timeoutMs: 'AGENTMEMORY_OBSIDIAN_TIMEOUT_MS',
  access: 'AGENTMEMORY_OBSIDIAN_ACCESS',
}

// Keep overrides separate from the saved config; expose names, never the environment itself.
function obsidianSettingsOf(configured, env) {
  const values = { ...configured }
  const environment = {}
  for (const [field, name] of Object.entries(OBSIDIAN_ENV_FIELDS)) {
    const value = env?.[name]?.trim()
    if (!value) continue
    environment[field] = name
    values[field] = field === 'timeoutMs' ? obsidianTimeout(value) : value
  }
  return { values, environment }
}

function obsidianTimeout(value) {
  const raw = unwrap(value)
  if (raw === undefined || raw === null || String(raw).trim() === '') return DEFAULT_OBSIDIAN_TIMEOUT_MS
  const number = Number(raw)
  return Number.isFinite(number) ? number : String(raw)
}

/**
 * 投影给前端的 Obsidian 字段。环境变量提供的值**只有通过同一套校验才回显**：
 * URL 回显归一化后的原点（丢掉 userinfo、尾斜杠、默认端口写法），其余字段原样；
 * 校验不过的环境值一律回显空串 —— 环境里的 URL 可能带凭据，绝不能连同密码回给前端，
 * 原因由 `errors` 说明。
 */
function obsidianSafeValues(values, environment, env) {
  const safe = { ...values }
  if (environment.url) {
    try {
      safe.url = normalizeObsidianOrigin(values.url, { allowHttp: env?.[ALLOW_HTTP_ENV] === '1' })
    } catch {
      safe.url = ''
    }
  }
  if (environment.folder) {
    try {
      validateVaultRelative(values.folder)
    } catch {
      safe.folder = ''
    }
  }
  if (environment.timeoutMs) {
    const timeout = values.timeoutMs
    safe.timeoutMs = Number.isInteger(timeout) && timeout >= 1_000 && timeout <= 60_000 ? timeout : ''
  }
  if (environment.access) {
    safe.access = OBSIDIAN_ACCESS_LEVELS.includes(values.access) ? values.access : ''
  }
  return safe
}

/** 设置页 / 错误消息里用的字段中文名。字段路径 → 标签。 */
export const FIELD_LABELS = Object.freeze({
  mode: '存储模式',
  'local.root': '本地库根目录',
  root: '本地库根目录（兼容字段 root）',
  'cloud.url': 'WebDAV 地址',
  'cloud.username': 'WebDAV 账号',
  'cloud.password': 'WebDAV 密码',
  'cloud.cacheDir': '本地镜像目录',
  'cloud.refreshTtlMs': '镜像刷新间隔',
  'cloud.timeoutMs': '请求超时',
  'cloud.retries': '失败重试次数',
  'cloud.insecureTls': '跳过 TLS 校验',
  'obsidian.url': 'Obsidian REST 地址',
  'obsidian.folder': 'Obsidian 库子目录',
  'obsidian.timeoutMs': 'Obsidian 请求超时',
  'obsidian.access': 'Obsidian 请求权限',
})

/**
 * 解包 schemastery 的 volatile 字段。
 *
 * DSH 的设置页把**每个 volatile 字段**换成了 `{ get() }` 持有器（`apply(ctx, config)`
 * 收到的就是这种形态，见 dsh-settings 的 `volatileForm`）。想拿到真正的值必须
 * `.get()`；忘了解包的症状是"配置明明填了却报没填"。
 * 非 volatile（或老宿主）就是普通值，原样返回。
 */
export function unwrap(value, fallback = undefined) {
  if (value && typeof value === 'object' && typeof value.get === 'function') {
    try {
      const got = value.get()
      return got === undefined ? fallback : got
    } catch {
      return fallback
    }
  }
  return value === undefined ? fallback : value
}

const text = (value, fallback = '') => {
  const raw = unwrap(value, fallback)
  return raw === undefined || raw === null ? fallback : String(raw)
}

const num = (value, fallback) => {
  const raw = unwrap(value, fallback)
  if (raw === undefined || raw === null || raw === '') return fallback
  const parsed = Number(raw)
  return Number.isFinite(parsed) ? parsed : fallback
}

const bool = (value, fallback = false) => {
  const raw = unwrap(value, fallback)
  if (typeof raw === 'string') return !['', '0', 'false', 'no', 'off'].includes(raw.trim().toLowerCase())
  return Boolean(raw)
}

/**
 * 把 `apply()` 收到的 config（可能是持有器形态）读成普通对象。
 * 结构 = 插件 Schema 的结构，额外保留旧字段 `root`。
 */
export function readConfig(raw = {}) {
  const source = raw && typeof raw === 'object' ? raw : {}
  // 防御：若哪天宿主把整组 `local`/`cloud`/`obsidian` 变成节点级持有器，先解包再取字段。
  const localRaw = unwrap(source.local, {})
  const cloudRaw = unwrap(source.cloud, {})
  const obsidianRaw = unwrap(source.obsidian, {})
  const local = localRaw && typeof localRaw === 'object' ? localRaw : {}
  const cloud = cloudRaw && typeof cloudRaw === 'object' ? cloudRaw : {}
  const obsidian = obsidianRaw && typeof obsidianRaw === 'object' ? obsidianRaw : {}
  return {
    mode: text(source.mode, MODE_LOCAL).trim() || MODE_LOCAL,
    /** 旧字段：等价 local.root，local.root 优先。 */
    legacyRoot: text(source.root, '').trim(),
    local: { root: text(local.root, '').trim() },
    cloud: {
      url: text(cloud.url, '').trim(),
      username: text(cloud.username, '').trim(),
      password: text(cloud.password, ''),
      /**
       * 密码绑定的目标（保存密码时写入）。没有它就无法证明「这份密码属于当前地址」，
       * 见 passwordBindingState()。旧配置没有这个字段 ⇒ legacy。
       */
      passwordFor: (() => {
        const raw = unwrap(cloud.passwordFor, null)
        if (!raw || typeof raw !== 'object') return null
        const url = text(raw.url, '').trim()
        const username = text(raw.username, '').trim()
        // 设置层的可选对象缺省时是 {}；没有 url 就等于没有绑定，别让它变成"stale"。
        return url ? { url, username } : null
      })(),
      cacheDir: text(cloud.cacheDir, '').trim(),
      refreshTtlMs: num(cloud.refreshTtlMs, DEFAULT_CLOUD.refreshTtlMs),
      timeoutMs: num(cloud.timeoutMs, DEFAULT_CLOUD.timeoutMs),
      retries: num(cloud.retries, DEFAULT_CLOUD.retries),
      insecureTls: bool(cloud.insecureTls, DEFAULT_CLOUD.insecureTls),
    },
    // 四个普通字段是公开配置；令牌与绑定原点走独立凭据来源。
    obsidian: {
      url: text(obsidian.url, '').trim(),
      folder: text(obsidian.folder, '').trim(),
      timeoutMs: obsidianTimeout(obsidian.timeoutMs),
      access: text(obsidian.access, 'read').trim() || 'read',
    },
    publish: {
      script: text(source.publishScript, defaultPublishScript()),
      timeoutMs: num(source.publishTimeoutMs, 120_000),
    },
    defaultLimit: num(source.defaultLimit, 10),
    maxReadBytes: num(source.maxReadBytes, 524_288),
    guidance: bool(source.guidance, true),
  }
}

/** 读历史 WebDAV 配置（`~/.config/agentmemory-webdav.json`）。读不到/坏了都返回 null。 */
export function readLegacyFile(file = LEGACY_CONFIG_PATH) {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    if (!parsed || typeof parsed !== 'object') return null
    return {
      path: file,
      url: typeof parsed.baseUrl === 'string' ? parsed.baseUrl : '',
      username: typeof parsed.username === 'string' ? parsed.username : '',
      password: typeof parsed.password === 'string' ? parsed.password : '',
      localRoot: typeof parsed.localRoot === 'string' ? parsed.localRoot : '',
      insecureTls: parsed.insecureTls === true,
      rcloneRemote: typeof parsed.rcloneRemote === 'string' ? parsed.rcloneRemote : '',
    }
  } catch {
    return null
  }
}

const fieldError = (field, code, message) => ({
  field,
  label: FIELD_LABELS[field] ?? field,
  code,
  message,
})

const isHttpUrl = (value) => {
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:'
  } catch {
    return false
  }
}

/**
 * 校验配置，只校验**当前模式**那一组字段。
 *
 * @param {object} cfg `readConfig()` 的结果
 * @param {{legacy?: object|null, hasStoredPassword?: boolean, env?: object}} [opts]
 *   历史配置（本地库根兜底、密码是否已有）；env 用于 obsidian 的
 *   ALLOW_HTTP 开关判定（缺省 process.env）。
 * @returns {{ok:boolean, errors:Array, warnings:Array}}
 */
export function validateConfig(cfg, { legacy = null, hasStoredPassword = false, env = process.env } = {}) {
  const errors = []
  const warnings = []

  if (!MODES.includes(cfg.mode)) {
    errors.push(
      fieldError('mode', 'BAD_ENUM', `存储模式只能是 ${MODES.join(' / ')}，收到「${cfg.mode}」`),
    )
  }

  if (cfg.mode === MODE_OBSIDIAN) {
    const { values: obsidian } = obsidianSettingsOf(cfg.obsidian, env)
    const allowHttp = env?.[ALLOW_HTTP_ENV] === '1'
    if (!obsidian.url) {
      errors.push(fieldError('obsidian.url', 'REQUIRED', 'Obsidian 模式必须填写 REST 地址（例如 https://127.0.0.1:27124）'))
    } else {
      try {
        normalizeObsidianOrigin(obsidian.url, { allowHttp })
      } catch (error) {
        const code = error instanceof LibraryError && error.code === 'OBSIDIAN_HTTP_FORBIDDEN' ? 'OBSIDIAN_HTTP_FORBIDDEN' : 'BAD_URL'
        errors.push(fieldError('obsidian.url', code, error.message))
      }
    }
    if (!obsidian.folder) {
      errors.push(fieldError('obsidian.folder', 'REQUIRED', 'Obsidian 模式必须填写库内子目录（只连非根子目录，例如 AgentMemory）'))
    } else {
      try {
        validateVaultRelative(obsidian.folder)
      } catch (error) {
        errors.push(fieldError('obsidian.folder', 'BAD_PATH', error.message))
      }
    }
    if (!Number.isInteger(obsidian.timeoutMs) || obsidian.timeoutMs < 1_000 || obsidian.timeoutMs > 60_000) {
      errors.push(fieldError('obsidian.timeoutMs', 'BAD_NUMBER', 'Obsidian 请求超时需在 1000–60000 毫秒之间，且为整数'))
    }
    if (!OBSIDIAN_ACCESS_LEVELS.includes(obsidian.access)) {
      errors.push(fieldError('obsidian.access', 'BAD_ENUM', `Obsidian 请求权限只能是 ${OBSIDIAN_ACCESS_LEVELS.join(' / ')}`))
    }
  } else if (cfg.mode === MODE_CLOUD) {
    if (!cfg.cloud.url) {
      errors.push(fieldError('cloud.url', 'REQUIRED', '云端模式必须填写 WebDAV 地址'))
    } else if (!isHttpUrl(cfg.cloud.url)) {
      errors.push(
        fieldError('cloud.url', 'BAD_URL', `WebDAV 地址必须以 http:// 或 https:// 开头：${cfg.cloud.url}`),
      )
    } else {
      try {
        const parsed = new URL(cfg.cloud.url)
        // `…/dav/` 与 `…/dav//` 在身份归一化后是同一个目标，但请求时会原样带上两个斜杠 ——
        // 若服务端把两者当不同目录，密码绑定/镜像归属就会指向错的那一个。宁可拒绝歧义。
        if (/\/{2,}/.test(parsed.pathname)) {
          errors.push(
            fieldError(
              'cloud.url',
              'AMBIGUOUS_PATH',
              `WebDAV 地址里有连续斜杠（${parsed.pathname}），不同服务端会把它当不同目录；请改成单斜杠`,
            ),
          )
        }
        if (parsed.username || parsed.password) {
          errors.push(
            fieldError(
              'cloud.url',
              'BAD_URL',
              '不要把账号密码写进 URL（https://user:pass@…）；请分别填到「账号」「密码」两项',
            ),
          )
        }
      } catch {
        /* isHttpUrl 已经挡过 */
      }
    }
    if (!cfg.cloud.username) {
      errors.push(fieldError('cloud.username', 'REQUIRED', '云端模式必须填写 WebDAV 账号'))
    }
    if (!cfg.cloud.password && !hasStoredPassword) {
      errors.push(fieldError('cloud.password', 'REQUIRED', '云端模式必须填写 WebDAV 密码（已保存过可留空）'))
    }
    // 绑定过期：密码是按另一个地址/账号保存的。放行等于把凭据发到别的服务端（或别人的库）。
    if (passwordBindingState(cfg.cloud) === 'stale') {
      errors.push(
        fieldError(
          'cloud.password',
          'STALE_BINDING',
          `保存的密码属于「${cfg.cloud.passwordFor?.url || '其它地址'}」（账号 ${cfg.cloud.passwordFor?.username || '未记'}），` +
            '与当前地址/账号不一致；请重新填写密码后再保存',
        ),
      )
    }
    // 旧配置（0.3.0 之前、或手写）里的密码没有记录它属于哪个地址/账号。
    // 这种情况不能默认「它属于当前目标」：把 URL 改到别人的服务器就会把密码送过去。
    // 要求显式补一次绑定（UI 里重填密码，或手写 passwordFor），fail closed。
    if (passwordBindingState(cfg.cloud) === 'legacy') {
      errors.push(
        fieldError(
          'cloud.password',
          'PASSWORD_BINDING_UNKNOWN',
          '这份密码没有记录所属的地址/账号（旧版本或手写的配置）。为防它被发给别的服务器，' +
            '请重新填写一次密码（设置页保存即可），或在配置里补 "passwordFor": {"url": "...", "username": "..."}',
        ),
      )
    }
    if (cfg.cloud.cacheDir && !isAbsolute(cfg.cloud.cacheDir)) {
      errors.push(
        fieldError('cloud.cacheDir', 'RELATIVE_PATH', '镜像目录必须是绝对路径（例如 /root/.cache/agentmemory）'),
      )
    }
    if (!Number.isFinite(cfg.cloud.refreshTtlMs) || cfg.cloud.refreshTtlMs < 0 || cfg.cloud.refreshTtlMs > 3_600_000) {
      errors.push(fieldError('cloud.refreshTtlMs', 'BAD_NUMBER', '镜像刷新间隔需在 0–3600000 毫秒之间'))
    }
    if (!Number.isFinite(cfg.cloud.timeoutMs) || cfg.cloud.timeoutMs < 1_000 || cfg.cloud.timeoutMs > 600_000) {
      errors.push(fieldError('cloud.timeoutMs', 'BAD_NUMBER', '请求超时需在 1000–600000 毫秒之间'))
    }
    if (!Number.isFinite(cfg.cloud.retries) || cfg.cloud.retries < 0 || cfg.cloud.retries > 5) {
      errors.push(fieldError('cloud.retries', 'BAD_NUMBER', '失败重试次数需在 0–5 之间'))
    }
  } else {
    const configured = cfg.local.root || cfg.legacyRoot
    if (configured && !isAbsolute(configured)) {
      errors.push(
        fieldError(
          cfg.local.root ? 'local.root' : 'root',
          'RELATIVE_PATH',
          '本地库根目录必须是绝对路径（例如 /root/copyparty/library/Obsidian/AgentMemory）',
        ),
      )
    }
    if (!configured) {
      const fallback = legacy?.localRoot || ''
      warnings.push({
        field: 'local.root',
        code: 'LOCAL_ROOT_DEFAULTED',
        message: fallback
          ? `未填写本地库根，将沿用旧配置里的 localRoot：${fallback}`
          : '未填写本地库根，将按 AGENTMEMORY_ROOT → 默认路径解析',
      })
    }
  }

  return { ok: errors.length === 0, errors, warnings }
}

/**
 * 解析**生效值**（真正拿去开后端的那份）。优先级写在这里，别处不许再写一套。
 *
 * 本地库根：`local.root` → 旧字段 `root` → `AGENTMEMORY_ROOT` →
 *          `~/.config/agentmemory-webdav.json` 的 `localRoot` → `DEFAULT_ROOT`。
 * 云端：一律用 `cloud.*`，不从历史配置继承（避免"以为连的是 A 站"）。
 */
export function resolveEffective(cfg, { env = process.env, legacy = null } = {}) {
  let root = cfg.local.root
  let rootSource = 'local.root'
  if (!root && cfg.legacyRoot) {
    root = cfg.legacyRoot
    rootSource = 'root（兼容字段）'
  }
  if (!root) {
    const fromEnv = typeof env.AGENTMEMORY_ROOT === 'string' ? env.AGENTMEMORY_ROOT.trim() : ''
    if (fromEnv) {
      root = fromEnv
      rootSource = 'AGENTMEMORY_ROOT'
    } else if (legacy?.localRoot) {
      root = legacy.localRoot
      rootSource = '~/.config/agentmemory-webdav.json:localRoot'
    } else {
      rootSource = '默认路径'
    }
  }
  root = resolve(root || DEFAULT_ROOT)

  const identity = mirrorIdentityOf(cfg.cloud)
  const mirrorDir = cfg.cloud.cacheDir
    ? resolve(cfg.cloud.cacheDir)
    : join(DEFAULT_CACHE_ROOT, identity)

  // Obsidian 生效值：origin/folderSegments 只在对应校验成功时给（失败留给 validateConfig 报错）。
  const { values: obsidian } = obsidianSettingsOf(cfg.obsidian, env)
  const obsidianAllowHttp = env?.[ALLOW_HTTP_ENV] === '1'
  let obsidianOrigin = ''
  try {
    obsidianOrigin = normalizeObsidianOrigin(obsidian.url, { allowHttp: obsidianAllowHttp })
  } catch {
    obsidianOrigin = ''
  }
  let obsidianFolderSegments = null
  try {
    obsidianFolderSegments = validateVaultRelative(obsidian.folder)
  } catch {
    obsidianFolderSegments = null
  }

  return {
    mode: cfg.mode,
    local: {
      root,
      source: rootSource,
      exists: existsSync(root),
    },
    cloud: {
      url: cfg.cloud.url,
      username: cfg.cloud.username,
      password: cfg.cloud.password,
      passwordSet: Boolean(cfg.cloud.password),
      /** 密码绑定的目标与结论：stale 时后端会拒绝使用这份密码。 */
      passwordFor: cfg.cloud.passwordFor,
      passwordBinding: passwordBindingState(cfg.cloud),
      passwordStale: passwordBindingState(cfg.cloud) === 'stale',
      cacheDir: mirrorDir,
      /** 镜像身份（短哈希）：清单、状态、日志都用它区分「这是哪个库的缓存」。 */
      identity,
      cacheDirSource: cfg.cloud.cacheDir ? '配置' : '默认（按身份哈希）',
      host: (() => {
        try {
          return new URL(cfg.cloud.url).host
        } catch {
          return ''
        }
      })(),
      refreshTtlMs: cfg.cloud.refreshTtlMs,
      timeoutMs: cfg.cloud.timeoutMs,
      retries: cfg.cloud.retries,
      insecureTls: cfg.cloud.insecureTls,
    },
    // 只有四个普通字段；令牌/绑定原点/独占声明由 obsidian-config.mjs 从启动环境解析。
    obsidian: {
      ...obsidian,
      origin: obsidianOrigin,
      folderSegments: obsidianFolderSegments,
    },
    publish: cfg.publish,
    defaultLimit: cfg.defaultLimit,
    maxReadBytes: cfg.maxReadBytes,
    guidance: cfg.guidance,
  }
}

/** 配置体检：读 → 校验 → 生效值。`ok:false` 时不抛，交给调用方决定怎么报。 */
export function inspectConfig(raw, { env = process.env, legacy = readLegacyFile(), hasStoredPassword } = {}) {
  const cfg = readConfig(raw)
  const passwordSet = Boolean(cfg.cloud.password) || Boolean(hasStoredPassword)
  const validation = validateConfig(cfg, { legacy, hasStoredPassword: passwordSet, env })
  const obsidianSettings = obsidianSettingsOf(cfg.obsidian, env)
  return {
    cfg,
    passwordSet,
    obsidianSettings: { ...obsidianSettings, safe: obsidianSafeValues(obsidianSettings.values, obsidianSettings.environment, env) },
    ...validation,
    effective: validation.ok ? resolveEffective(cfg, { env, legacy }) : null,
  }
}

/** 校验失败时抛结构化错误（工具里由 toFailure 折成 ok:false）。 */
export function assertConfig(inspection) {
  if (inspection.ok) return inspection.effective
  const detail = inspection.errors.map((e) => `${e.label}：${e.message}`).join('；')
  const error = new LibraryError('CONFIG_INVALID', `配置不完整或不合法 —— ${detail}`)
  error.details = inspection.errors
  throw error
}

/** 后端缓存键：模式或任一连接参数变了就重建后端（密码/令牌只进哈希，不落日志）。 */
export function signatureOf(effective) {
  const payload = JSON.stringify({
    mode: effective.mode,
    root: effective.local.root,
    url: effective.cloud.url,
    username: effective.cloud.username,
    password: effective.cloud.password,
    passwordBinding: effective.cloud.passwordBinding ?? '',
    cacheDir: effective.cloud.cacheDir,
    ttl: effective.cloud.refreshTtlMs,
    timeout: effective.cloud.timeoutMs,
    retries: effective.cloud.retries,
    insecureTls: effective.cloud.insecureTls,
    obsidianUrl: effective.obsidian?.url ?? '',
    obsidianFolder: effective.obsidian?.folder ?? '',
    obsidianTimeout: effective.obsidian?.timeoutMs ?? 0,
    obsidianAccess: effective.obsidian?.access ?? '',
  })
  return createHash('sha256').update(payload).digest('hex').slice(0, 16)
}