/**
 * 设置页用的本地 HTTP 接口（`/api/agentmemory-library/*`）。
 *
 * 为什么需要它：设置页的配置读写走 DSH 自己的 `configForms`（那份是宿主负责的，
 * 会写进 profile 补丁并支持 revision 冲突检测），但有两件事宿主不提供：
 *   1. **保存前试连**（WebDAV 地址/账号对不对，不该等到第一次写库才发现）；
 *   2. **看后端真实状态**（当前生效库根、镜像目录、上次同步时间、密码有没有存过）。
 * 另外旧配置 `~/.config/agentmemory-webdav.json` 的"一键导入"也挂在这里。
 *
 * 鉴权两道（照 dsh-bili-scroll 的实证写法）：
 * - `connection.requestRejection({headers})` —— DSH 自己的信任栅栏（认 cookie/token）；
 * - 本机同源 —— 栅栏拿不到时的兜底，也挡住浏览器里别的网页。
 */
import { accessSync, constants, existsSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { LibraryError } from './paths.mjs'
import {
  FIELD_LABELS,
  MODE_OBSIDIAN,
  mirrorIdentityOf,
  passwordBindingState,
  readLegacyFile,
  readConfig,
  inspectConfig,
  signatureOf,
} from './config.mjs'
import { environmentObsidianCredential } from './obsidian-config.mjs'
import { resolveBackendSelection } from './backend.mjs'
import { resolveObsidianForDsh } from './obsidian-credentials.mjs'
import { ObsidianBudget, ObsidianClient } from './obsidian-http.mjs'
import { WebDavClient } from './webdav.mjs'

const PREFIX = '/api/agentmemory-library'
const MAX_BODY_BYTES = 1_000_000
const CREDENTIAL_PATH = '/obsidian-credentials'
const MAX_CREDENTIAL_BODY_BYTES = 32 * 1024

const sendJson = (res, status, value) => {
  try {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    res.end(JSON.stringify(value))
  } catch {
    /* 连接已经断了 */
  }
}

/**
 * 读 JSON body。**不吞错误**：坏 JSON / 超限返回 `{ok:false}`，
 * 让调用方回 400 —— 否则 `/test` 会拿"空草稿"去测已保存的配置，报"测试通过"。
 */
const readBody = (req, limit = MAX_BODY_BYTES) =>
  new Promise((done) => {
    let data = ''
    let bytes = 0
    let settled = false
    const finish = (result) => {
      if (settled) return
      settled = true
      done(result)
    }
    req.on('data', (chunk) => {
      bytes += chunk.length
      if (bytes > limit) {
        finish({ ok: false, code: 'BODY_TOO_LARGE' })
        try {
          req.destroy()
        } catch {
          /* 忽略 */
        }
        return
      }
      data += chunk
    })
    req.on('end', () => {
      if (settled) return
      if (!data.trim()) return finish({ ok: true, value: {} })
      try {
        const value = JSON.parse(data)
        if (!value || typeof value !== 'object' || Array.isArray(value)) return finish({ ok: false, code: 'BAD_BODY' })
        finish({ ok: true, value })
      } catch {
        finish({ ok: false, code: 'BAD_BODY' })
      }
    })
    req.on('error', () => finish({ ok: false, code: 'BAD_BODY' }))
    req.on('aborted', () => finish({ ok: false, code: 'BAD_BODY' }))
  })

const sameOriginOk = (req, { strict = false } = {}) => {
  try {
    const host = String(req.headers.host || '')
    if (!host) return false
    if (!/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(host)) return false
    const pick = String(req.headers.origin || req.headers.referer || '')
    // 没有信任栅栏时（拿不到 connection）这一道就是唯一鉴权：
    // 必须带 Origin/Referer，否则本机任意进程伪造 Host 就能读。
    if (!pick) return !strict
    try {
      const url = new URL(pick)
      const originAuthority = String(url.host || '').toLowerCase()
      const hostAuthority = host.toLowerCase()
      if (originAuthority && originAuthority === hostAuthority) return true
      const defaultPort = url.protocol === 'https:' ? '443' : '80'
      return `${url.hostname}:${url.port || defaultPort}`.toLowerCase() === hostAuthority
    } catch {
      return false
    }
  } catch {
    return false
  }
}

/**
 * @param {object} deps
 * @param {import('@deepseek-ai/cordis').Context} deps.ctx
 * @param {() => object} deps.currentInspection 当前配置体检（readConfig + validate）
 * @param {object} deps.pool BackendPool
 * @param {(msg:string)=>void} [deps.logger]
 */
export function createApiHandler({ ctx, currentInspection, pool, logger, readLegacy = readLegacyFile, credentials, env = process.env }) {
  const log = (msg) => logger?.warn?.(msg)

  /** 信任栅栏：`{available, status}`；status undefined = 放行。 */
  const fenceStatus = (req, { redact = false } = {}) => {
    try {
      const connection = typeof ctx.get === 'function' ? ctx.get('connection') : undefined
      if (!connection || typeof connection.requestRejection !== 'function') return { available: false }
      const rejection = connection.requestRejection({ headers: req.headers })
      if (rejection === undefined || rejection === false) return { available: true }
      return { available: true, status: typeof rejection === 'number' ? rejection : 403 }
    } catch (error) {
      if (!redact) log(`信任栅栏调用出错，按不通过处理：${error?.message ?? error}`)
      return { available: true, status: 403 }
    }
  }

  const inspectDraft = (body) => {
    const live = currentInspection()
    const draftUrl = String(body.cloud?.url ?? live.cfg.cloud.url)
    const draftUser = String(body.cloud?.username ?? live.cfg.cloud.username)
    const suppliedPassword = typeof body.cloud?.password === 'string' ? body.cloud.password : ''
    // 密码只能复用给「同一个地址 + 同一个账号」，而且**只在这份密码本来就是按这个目标存的时候**。
    // 换了目标却沿用旧密码，等于拿别人的凭据去登录新服务端 —— 既可能失败，也可能登进别人的库。
    const liveBinding = passwordBindingState(live.cfg.cloud)
    // 用身份比较而不是字符串比较：`/dav` 与 `/dav/` 是同一个目标，不该逼用户重填密码。
    const sameTarget =
      mirrorIdentityOf({ url: draftUrl, username: draftUser }) ===
      mirrorIdentityOf({ url: live.cfg.cloud.url, username: live.cfg.cloud.username })
    const reusable = live.passwordSet && liveBinding !== 'stale' && sameTarget
    // 与 readConfig 同一套归一化：' cloud ' 与 ['cloud'] 都会变成 cloud，不能让守卫看未归一化的值。
    const mode = String(body.mode ?? live.cfg.mode ?? '').trim()
    const rebindRequired = mode === 'cloud' && live.passwordSet && !suppliedPassword && (!sameTarget || liveBinding === 'stale')
    if (rebindRequired) {
      return {
        ok: false,
        code: 'CLOUD_CREDENTIAL_REBIND_REQUIRED',
        errors: [
          {
            field: 'cloud.password',
            label: 'WebDAV 密码',
            code: 'REQUIRED',
            message:
              liveBinding === 'stale'
                ? '保存的密码属于之前的地址/账号，必须重新填写'
                : '地址或账号变了，必须重新填写密码（不会沿用上一个账号的凭据）',
          },
        ],
        warnings: [],
      }
    }
    const draft = {
      mode,
      root: body.root ?? live.cfg.legacyRoot,
      local: { root: body.local?.root ?? live.cfg.local.root },
      cloud: {
        url: body.cloud?.url ?? live.cfg.cloud.url,
        username: body.cloud?.username ?? live.cfg.cloud.username,
        password: suppliedPassword || (reusable ? live.cfg.cloud.password : ''),
        // 绑定随密码一起走：重填密码 ⇒ 绑定到新目标；复用 ⇒ 沿用原绑定。
        passwordFor: suppliedPassword ? { url: draftUrl, username: draftUser } : reusable ? live.cfg.cloud.passwordFor : null,
        cacheDir: body.cloud?.cacheDir ?? live.cfg.cloud.cacheDir,
        refreshTtlMs: body.cloud?.refreshTtlMs ?? live.cfg.cloud.refreshTtlMs,
        timeoutMs: body.cloud?.timeoutMs ?? live.cfg.cloud.timeoutMs,
        retries: body.cloud?.retries ?? live.cfg.cloud.retries,
        insecureTls: body.cloud?.insecureTls ?? live.cfg.cloud.insecureTls,
      },
      // Obsidian 只合并四个公开字段，永远不从草稿取凭据
      obsidian: {
        url: body.obsidian?.url ?? live.cfg.obsidian.url,
        folder: body.obsidian?.folder ?? live.cfg.obsidian.folder,
        timeoutMs: body.obsidian?.timeoutMs ?? live.cfg.obsidian.timeoutMs,
        access: body.obsidian?.access ?? live.cfg.obsidian.access,
      },
    }
    return inspectConfig(draft, { legacy: readLegacy(), hasStoredPassword: reusable, env })
  }

  const backendOf = async (effective) => {
    if (!credentials) return pool.get(effective, signatureOf(effective))
    const selection = await resolveBackendSelection(effective, { credentials, env })
    return pool.get(effective, selection.signature, selection)
  }

  const statusPayload = async ({ probe = false } = {}) => {
    const inspection = currentInspection()
    const configView = {
      mode: inspection.cfg.mode,
      local: {
        configured: inspection.cfg.local.root || inspection.cfg.legacyRoot || '',
        effectiveRoot: inspection.effective?.local.root ?? null,
        source: inspection.effective?.local.source ?? null,
      },
      cloud: {
        url: inspection.cfg.cloud.url,
        username: inspection.cfg.cloud.username,
        passwordSet: inspection.passwordSet,
        /** 保存的密码是否仍绑定在当前地址/账号上（stale = 必须重填）。 */
        passwordBinding: passwordBindingState(inspection.cfg.cloud),
        cacheDir: inspection.effective?.cloud.cacheDir ?? null,
        cacheDirSource: inspection.effective?.cloud.cacheDirSource ?? null,
        refreshTtlMs: inspection.cfg.cloud.refreshTtlMs,
        timeoutMs: inspection.cfg.cloud.timeoutMs,
        retries: inspection.cfg.cloud.retries,
        insecureTls: inspection.cfg.cloud.insecureTls,
      },
      // 只投影**通过校验的**值：环境里的 URL 可能带 userinfo/密码，校验不过时不能原样回给前端。
      obsidian: inspection.obsidianSettings.safe,
      obsidianEnvironment: inspection.obsidianSettings.environment,
      errors: inspection.errors,
      warnings: inspection.warnings,
      publish: { script: inspection.cfg.publish.script, timeoutMs: inspection.cfg.publish.timeoutMs },
    }
    if (!inspection.ok) {
      return { ok: false, code: 'CONFIG_INVALID', config: configView, errors: inspection.errors }
    }
    let status
    try {
      const backend = await backendOf(inspection.effective)
      status = await backend.status({ probe })
    } catch (error) {
      return {
        ok: false,
        code: error?.code ?? 'STATUS_FAILED',
        message: String(error?.message ?? error),
        config: configView,
        mode: inspection.cfg.mode,
      }
    }
    return { ok: true, mode: inspection.cfg.mode, config: configView, status }
  }

  const testDraft = async (body) => {
    const inspection = inspectDraft(body)
    if (!inspection.ok) {
      return { ok: false, code: inspection.code ?? 'CONFIG_INVALID', errors: inspection.errors, warnings: inspection.warnings }
    }
    const started = Date.now()
    if (inspection.cfg.mode === 'local') {
      const root = resolve(inspection.effective.local.root)
      if (!existsSync(root)) {
        return {
          ok: false,
          mode: 'local',
          code: 'LIBRARY_ROOT_MISSING',
          message: `目录不存在：${root}`,
          latencyMs: Date.now() - started,
        }
      }
      if (!statSync(root).isDirectory()) {
        return { ok: false, mode: 'local', code: 'NOT_A_DIRECTORY', message: `不是目录：${root}`, latencyMs: Date.now() - started }
      }
      let write = true
      try {
        accessSync(root, constants.W_OK)
      } catch {
        write = false
      }
      return { ok: true, mode: 'local', read: true, write, path: root, latencyMs: Date.now() - started }
    }
    if (inspection.cfg.mode === MODE_OBSIDIAN) {
      // 配置解析失败在这里就拒绝（0 出站）：草稿原点与当前凭据的绑定原点不一致时，
      // 草稿指向的服务必须收到 0 个请求（spec「草稿与已保存异原点」）。
      let resolved
      try {
        resolved = await resolveObsidianForDsh(inspection.effective.obsidian, credentials, env)
      } catch (error) {
        return {
          ok: false,
          mode: 'obsidian',
          code: error instanceof LibraryError ? error.code : 'OBSIDIAN_CONFIG_INVALID',
          message: String(error?.message ?? error),
          latencyMs: Date.now() - started,
        }
      }
      // 一次性 client：草稿绝不替换池中的生效配置，也绝不复用后端实例的认证结论
      const client = new ObsidianClient({
        origin: resolved.origin,
        folderSegments: resolved.folderSegments,
        token: resolved.token,
        tokenOrigin: resolved.tokenOrigin,
        timeoutMs: resolved.timeoutMs,
        allowHttp: resolved.allowHttp,
      })
      // 独立小预算：恰好覆盖 getStatus + listDir 各一次
      const budget = new ObsidianBudget({ timeoutMs: resolved.timeoutMs, maxRequests: 2, maxDirs: 1 })
      try {
        const info = await client.getStatus(budget)
        const versions = typeof info?.versions?.self === 'string' ? info.versions.self : null
        let folderCheck
        try {
          const entries = await client.listDir([], budget)
          const hasNote = entries.some((entry) => entry.kind === 'file' && entry.name.toLowerCase().endsWith('.md'))
          folderCheck = hasNote ? { status: 'ok' } : { status: 'empty' }
        } catch (error) {
          if (error instanceof LibraryError && error.code === 'OBSIDIAN_DIR_UNDETERMINED') {
            // 上游对「不存在」与「存在但没有已索引后代」都回 404，无法区分
            folderCheck = { status: 'undetermined', code: 'OBSIDIAN_DIR_UNDETERMINED' }
          } else {
            throw error
          }
        }
        // 绝不做写探针：write 恒为 null（实际写能力未验证，见 spec 写入三阶段）
        // read 只代表「读取链路可用」：目录 ok/empty 才算可读；undetermined 时显式给 null，
        // 让设置页能分别说「认证成功」和「目录未确认」，而不是含混地亮一个「读取 ✓」。
        const folderReadable = folderCheck.status === 'ok' || folderCheck.status === 'empty'
        return {
          ok: true,
          mode: 'obsidian',
          authenticated: true,
          read: folderReadable ? true : null,
          write: null,
          versions,
          folderCheck,
          latencyMs: Date.now() - started,
        }
      } catch (error) {
        return {
          ok: false,
          mode: 'obsidian',
          code: error instanceof LibraryError ? error.code : 'OBSIDIAN_NETWORK_ERROR',
          message: String(error?.message ?? error),
          latencyMs: Date.now() - started,
        }
      }
    }
    const client = new WebDavClient({
      url: inspection.effective.cloud.url,
      username: inspection.effective.cloud.username,
      password: inspection.effective.cloud.password,
      timeoutMs: inspection.effective.cloud.timeoutMs,
      retries: inspection.effective.cloud.retries,
      insecureTls: inspection.effective.cloud.insecureTls,
    })
    const result = await client.probe({ write: body.write === true })
    return { mode: 'cloud', ...result }
  }

  const route = async (req, res, url) => {
    const path = url.pathname.slice(PREFIX.length) || '/'
    const method = String(req.method ?? 'GET').toUpperCase()

    if (method === 'GET' && (path === '/' || path === '/status')) {
      const probe = url.searchParams.get('probe') === '1' || url.searchParams.get('probe') === 'true'
      return sendJson(res, 200, await statusPayload({ probe }))
    }

    if (method === 'POST' && path === '/validate-obsidian') {
      const body = await readBody(req)
      if (!body.ok) return sendJson(res, 400, { ok: false, code: body.code, message: '请求体不是合法 JSON' })
      if (!body.value || typeof body.value !== 'object') {
        return sendJson(res, 400, { ok: false, code: 'BAD_BODY', message: '请求体必须是 JSON 对象' })
      }
      // 只检查公开设置，不试连、不存储、不要求重新提交凭据。
      const submitted = body.value.obsidian
      if (submitted !== undefined && (submitted === null || typeof submitted !== 'object' || Array.isArray(submitted))) {
        return sendJson(res, 400, { ok: false, code: 'BAD_BODY', message: 'obsidian 必须是 JSON 对象' })
      }
      // 环境变量已经提供的字段不接受页面提交：客户端必须省略它们，
      // 否则一次过期草稿就能把环境值写进休眠页面配置（或反过来被环境值悄悄盖掉）。
      const environment = currentInspection().obsidianSettings.environment
      const rejected = Object.keys(environment).filter((field) => submitted && submitted[field] !== undefined)
      if (rejected.length > 0) {
        return sendJson(res, 400, {
          ok: false,
          code: 'OBSIDIAN_ENV_FIELD_SUBMITTED',
          errors: rejected.map((field) => ({
            field: `obsidian.${field}`,
            label: FIELD_LABELS[`obsidian.${field}`] ?? field,
            code: 'ENV_OVERRIDE',
            message: `该字段由环境变量 ${environment[field]} 提供，页面不能提交（请省略它）`,
          })),
        })
      }
      const { ok, errors } = inspectDraft({ mode: MODE_OBSIDIAN, obsidian: submitted })
      return sendJson(res, 200, { ok, errors })
    }

    if (method === 'POST' && path === '/test') {
      const body = await readBody(req)
      if (!body.ok) return sendJson(res, 400, { ok: false, code: body.code, message: '请求体不是合法 JSON' })
      try {
        return sendJson(res, 200, await testDraft(body.value))
      } catch (error) {
        return sendJson(res, 200, {
          ok: false,
          code: error?.code ?? 'TEST_FAILED',
          message: String(error?.message ?? error),
        })
      }
    }

    if (method === 'POST' && path === '/refresh') {
      const inspection = currentInspection()
      if (!inspection.ok) {
        return sendJson(res, 200, { ok: false, code: 'CONFIG_INVALID', errors: inspection.errors })
      }
      const body = await readBody(req)
      if (!body.ok) return sendJson(res, 400, { ok: false, code: body.code, message: '请求体不是合法 JSON' })
      if (inspection.cfg.mode === MODE_OBSIDIAN) {
        // Obsidian 模式没有镜像缓存，不执行任何 WebDAV 镜像刷新；probe=true 时
        // status 内部做一次只读探测（getStatus + 目录列举），probe=false 零出站。
        try {
          const backend = await backendOf(inspection.effective)
          return sendJson(res, 200, {
            ok: true,
            mode: 'obsidian',
            message: 'Obsidian 模式没有镜像缓存；读取直连服务端',
            status: await backend.status({ probe: body.value?.probe === true }),
          })
        } catch (error) {
          return sendJson(res, 200, {
            ok: false,
            mode: 'obsidian',
            code: error?.code ?? 'REFRESH_FAILED',
            message: String(error?.message ?? error),
          })
        }
      }
      const backend = await backendOf(inspection.effective)
      if (inspection.cfg.mode !== 'cloud') {
        return sendJson(res, 200, {
          ok: true,
          mode: 'local',
          message: '本地模式没有镜像；直接读的就是磁盘',
          status: await backend.status({ probe: body.value?.probe === true }),
        })
      }
      try {
        const result = await backend.refresh({ force: true })
        return sendJson(res, 200, {
          ok: result.ok !== false,
          mode: 'cloud',
          result,
          status: await backend.status({ probe: false }),
        })
      } catch (error) {
        return sendJson(res, 200, {
          ok: false,
          mode: 'cloud',
          code: error?.code ?? 'REFRESH_FAILED',
          message: String(error?.message ?? error),
        })
      }
    }

    if (method === 'GET' && path === '/legacy') {
      const legacy = readLegacy()
      if (!legacy) {
        return sendJson(res, 200, { ok: true, found: false, message: '没有找到 ~/.config/agentmemory-webdav.json' })
      }
      // 🔴 绝不回传密码：宿主已经把 role('secret') 字段脱敏成只写，
      //    这里再把历史明文吐回去等于绕开脱敏。只告诉"有没有"。
      return sendJson(res, 200, {
        ok: true,
        found: true,
        path: legacy.path,
        url: legacy.url,
        username: legacy.username,
        localRoot: legacy.localRoot,
        insecureTls: legacy.insecureTls,
        passwordSet: Boolean(legacy.password),
      })
    }

    return sendJson(res, 404, { ok: false, code: 'NOT_FOUND', message: `没有这个接口：${method} ${path}` })
  }

  const credentialSameOrigin = (req, mutate) => {
    try {
      const { host, origin, referer } = req.headers
      if (typeof host !== 'string' || !/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(host)) return false
      const expected = new URL(`${req.socket?.encrypted === true ? 'https' : 'http'}://${host}`)
      const header = mutate || origin !== undefined ? origin : referer
      if (typeof header !== 'string' || !header) return false
      if ((mutate || origin !== undefined) && !/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(header)) return false
      const caller = new URL(header)
      return !caller.username && !caller.password && caller.origin === expected.origin
    } catch {
      return false
    }
  }

  const credentialRoute = async (req, res, path) => {
    const reject = (status, code, message) => sendJson(res, status, { ok: false, code, message })
    const method = req.method ?? 'GET'
    const fence = fenceStatus(req, { redact: true })
    if (!fence.available || fence.status !== undefined || !credentialSameOrigin(req, method !== 'GET')) {
      return reject(403, 'FORBIDDEN', '凭据管理要求已验证的 DSH 本机同源请求')
    }
    const save = method === 'POST' && path === CREDENTIAL_PATH
    const clear = method === 'POST' && path === CREDENTIAL_PATH + '/clear'
    const view = method === 'GET' && path === CREDENTIAL_PATH
    if (!save && !clear && !view) return reject(405, 'METHOD_NOT_ALLOWED', '不支持该凭据操作')
    if (!credentials) return reject(503, 'OBSIDIAN_CREDENTIAL_STORE_UNAVAILABLE', '当前宿主未提供 Obsidian 设置页凭据服务')
    try {
      let environmentActive = true
      try { environmentActive = Boolean(environmentObsidianCredential(env)) } catch { /* 不完整或无效也不回退 */ }
      if (!view) {
        if (environmentActive) {
          return reject(409, 'OBSIDIAN_CREDENTIAL_ENV_OVERRIDE', '凭据由启动环境管理；请在启动环境中成对修改或移除')
        }
        const mime = req.headers['content-type']
        if (typeof mime !== 'string' || mime.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
          return reject(415, 'BAD_CONTENT_TYPE', '凭据操作只接受 application/json')
        }
        const body = await readBody(req, MAX_CREDENTIAL_BODY_BYTES)
        if (!body.ok) return reject(400, body.code, '凭据请求体不是有效的 JSON')
        if (clear) {
          if (body.value.confirm !== true || Object.keys(body.value).length !== 1) {
            return reject(400, 'CONFIRM_REQUIRED', '移除页面凭据必须明确确认')
          }
          await credentials.clear()
        } else {
          const { token, origin } = body.value
          if (Object.keys(body.value).length !== 2 || typeof token !== 'string' || typeof origin !== 'string') {
            return reject(400, 'OBSIDIAN_CREDENTIAL_INVALID', '请同时提供 API Key 和绑定原点')
          }
          await credentials.save({ token, origin })
        }
        pool?.resetObsidian?.()
      }
      const { source, environment, settings, origin, savedOrigin, writable } = await credentials.view()
      // 环境凭据生效（或不完整）时，Token 与它的绑定原点都只回「已配置」：
      // 绑定原点是凭据的一部分，不该跟着 Token 一起明文回到页面。
      const masked = environmentActive || environment !== 'absent'
      return sendJson(res, 200, {
        ok: true,
        source,
        environment,
        settings,
        origin: masked ? null : origin,
        savedOrigin: masked ? null : savedOrigin,
        writable: !environmentActive && writable,
      })
    } catch (error) {
      if (error?.code === 'OBSIDIAN_CREDENTIAL_INVALID') {
        return reject(400, 'OBSIDIAN_CREDENTIAL_INVALID', 'API Key 须为 1–4096 个不含空格的可见 ASCII 字符；绑定原点须为回环 REST 原点')
      }
      if (error?.code === 'OBSIDIAN_HTTP_FORBIDDEN') {
        return reject(400, 'OBSIDIAN_HTTP_FORBIDDEN', '默认只允许 HTTPS；HTTP 需要在启动环境显式开启')
      }
      return reject(503, 'OBSIDIAN_CREDENTIAL_STORE_UNAVAILABLE', '无法使用 DSH 凭据存储；请查看宿主配置，或使用启动环境变量')
    }
  }

  return {
    async handle(req, res) {
      let url
      try {
        url = new URL(req.url, 'http://127.0.0.1')
      } catch {
        return sendJson(res, 400, { ok: false, code: 'BAD_URL' })
      }
      if (url.pathname === PREFIX + CREDENTIAL_PATH || url.pathname === PREFIX + CREDENTIAL_PATH + '/clear') {
        return credentialRoute(req, res, url.pathname.slice(PREFIX.length))
      }
      const fence = fenceStatus(req)
      if (fence.status !== undefined) {
        try {
          res.statusCode = fence.status
          res.end()
        } catch {
          /* 忽略 */
        }
        return
      }
      if (!sameOriginOk(req, { strict: !fence.available })) {
        return sendJson(res, 403, { ok: false, code: 'FORBIDDEN', message: '只接受本机同源请求' })
      }
      if (!url.pathname.startsWith(PREFIX)) {
        return sendJson(res, 404, { ok: false, code: 'NOT_FOUND' })
      }
      try {
        await route(req, res, url)
      } catch (error) {
        log(`接口出错：${error?.message ?? error}`)
        sendJson(res, 500, {
          ok: false,
          code: error instanceof LibraryError ? error.code : 'INTERNAL_ERROR',
          message: String(error?.message ?? error),
        })
      }
    },
  }
}