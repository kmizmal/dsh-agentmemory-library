/**
 * Obsidian Local REST API 的受限直连客户端（零依赖，只用 node:http / node:https）。
 *
 * 与 lib/webdav.mjs 的范式同源，但出站安全约束更严（设计文档为权威）：
 * - 只连构造时归一化的字面回环原点；**每个请求发送前**把目标原点与构造原点、
 *   令牌绑定原点逐字比较，不等就在 socket 前拒绝（服务器必须收到 0 个请求）。
 * - 无代理、无重定向（3xx 一律 `OBSIDIAN_RESPONSE_INVALID`）、无 TLS 降级
 *   （`rejectUnauthorized` 恒为 true，TLS 失败后绝不改用 http 重试）。
 * - 请求固定 `Accept-Encoding: identity`；响应出现其他 `content-encoding`
 *   直接拒绝，不解压 —— 字节预算按线上字节计，不允许绕过。
 * - 响应流式计数，超过单响应上限立即 destroy（不依赖 Content-Length）。
 * - 令牌只进 Authorization 头，绝不进错误消息、错误对象或日志。
 * - 写路径（putNote）：只发条件 PUT；已发出的写一旦超时/断连/响应流中断，报
 *   「写结果未知」（OBSIDIAN_WRITE_OUTCOME_UNKNOWN）——本模块没有任何重试逻辑。
 */
import http from 'node:http'
import https from 'node:https'
import { LibraryError } from './paths.mjs'
import { TOKEN_ORIGIN_ENV, canonicalOriginOf, normalizeObsidianOrigin } from './obsidian-config.mjs'

const USER_AGENT = 'dsh-agentmemory-library obsidian'
const JSON_MIME = 'application/json'
/** note JSON 的请求 MIME（5.6.0：返回响应体内容版本 + stat + 实际 path）。 */
export const NOTE_MIME = 'application/vnd.olrapi.note+json'

/** 消息里的值预览：超长截断，缺失明示。 */
const previewHeader = (value) => {
  const text = String(value ?? '')
  return text.length > 60 ? `${text.slice(0, 60)}…` : text || '缺失'
}

/** 一次工具调用的网络预算默认值（设计目标，未实测）。 */
export const OBSIDIAN_LIMITS = Object.freeze({
  maxNotes: 640,
  maxDirs: 160,
  maxRequests: 850,
  maxConcurrency: 8,
  maxResponseBytes: 2 * 1024 * 1024,
  maxTotalBytes: 64 * 1024 * 1024,
})

/**
 * 一次工具调用的网络预算：请求数、累计响应字节、目录数、笔记数、并发与
 * **整体截止时间**（构造时刻 + timeoutMs，覆盖这次调用的所有网络操作）。
 * 计数全部真实累加；任一维度超限立即抛 `OBSIDIAN_BUDGET_EXCEEDED`（消息指明
 * 维度与上限），时限到点抛 `OBSIDIAN_TIMEOUT`。
 */
export class ObsidianBudget {
  constructor({
    timeoutMs = 20_000,
    maxNotes = OBSIDIAN_LIMITS.maxNotes,
    maxDirs = OBSIDIAN_LIMITS.maxDirs,
    maxRequests = OBSIDIAN_LIMITS.maxRequests,
    maxConcurrency = OBSIDIAN_LIMITS.maxConcurrency,
    maxResponseBytes = OBSIDIAN_LIMITS.maxResponseBytes,
    maxTotalBytes = OBSIDIAN_LIMITS.maxTotalBytes,
  } = {}) {
    this.timeoutMs = timeoutMs
    this.maxNotes = maxNotes
    this.maxDirs = maxDirs
    this.maxRequests = maxRequests
    this.maxConcurrency = maxConcurrency
    this.maxResponseBytes = maxResponseBytes
    this.maxTotalBytes = maxTotalBytes
    this.deadline = Date.now() + timeoutMs
    this.requests = 0
    this.bytes = 0
    this.notes = 0
    this.dirs = 0
    this.concurrency = 0
  }

  /** 剩余毫秒（到点后为 0）；各 charge 方法据此抛 OBSIDIAN_TIMEOUT。 */
  remainingMs() {
    return Math.max(0, this.deadline - Date.now())
  }

  #deadlineCheck() {
    if (this.remainingMs() <= 0) {
      throw new LibraryError(
        'OBSIDIAN_TIMEOUT',
        `Obsidian 整体截止时间已到（${this.timeoutMs}ms）：一次工具调用的整个网络操作共享这个时限；可在设置里调大 Obsidian 请求超时`,
      )
    }
  }

  #overLimit(dimension, limit) {
    return new LibraryError(
      'OBSIDIAN_BUDGET_EXCEEDED',
      `Obsidian 预算超限（${dimension}，上限 ${limit}）：中止剩余扫描；超限不算完整结果，不会返回部分成功`,
    )
  }

  chargeRequest() {
    this.#deadlineCheck()
    this.requests += 1
    if (this.requests > this.maxRequests) throw this.#overLimit('请求数', this.maxRequests)
  }

  chargeResponse(bytes) {
    this.#deadlineCheck()
    this.bytes += bytes
    if (this.bytes > this.maxTotalBytes) throw this.#overLimit('累计响应字节', this.maxTotalBytes)
  }

  chargeDir() {
    this.#deadlineCheck()
    this.dirs += 1
    if (this.dirs > this.maxDirs) throw this.#overLimit('目录数', this.maxDirs)
  }

  chargeNote() {
    this.#deadlineCheck()
    this.notes += 1
    if (this.notes > this.maxNotes) throw this.#overLimit('笔记数', this.maxNotes)
  }

  chargeConcurrency(n) {
    if (!Number.isInteger(n) || n < 1 || n > this.maxConcurrency) {
      throw new LibraryError(
        'OBSIDIAN_BUDGET_EXCEEDED',
        `Obsidian 并发预算超限（申请 ${n}，上限 ${this.maxConcurrency}）：一次调用内的并发必须受限`,
      )
    }
    this.concurrency = Math.max(this.concurrency, n)
  }
}

/** 网络层异常 → OBSIDIAN_* 契约错误（消息带修复提示；不回显响应体与请求头）。 */
export function normalizeObsidianError(error, ctx = {}) {
  if (error instanceof LibraryError) return error
  const code = String(error?.code ?? '')
  const where = `${ctx.method ?? 'REQUEST'} ${ctx.path ?? '/'}`
  const base = { status: ctx.status, method: ctx.method, path: ctx.path, cause: error }
  const make = (name, message) => Object.assign(new LibraryError(name, message), base)

  if (code === 'ETIMEDOUT' || code === 'ABORT_ERR' || /timeout/i.test(String(error?.message ?? ''))) {
    return make(
      'OBSIDIAN_TIMEOUT',
      `Obsidian 请求超时（${ctx.timeoutMs ?? '?'}ms）：${where}；检查服务是否响应，或在设置里调大 Obsidian 请求超时`,
    )
  }
  if (
    code.startsWith('ERR_TLS') ||
    code.startsWith('ERR_SSL') ||
    code.startsWith('CERT_') ||
    code === 'DEPTH_ZERO_SELF_SIGNED_CERT' ||
    code === 'SELF_SIGNED_CERT_IN_CHAIN' ||
    code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' ||
    code === 'EPROTO' ||
    /certificate|tls|ssl/i.test(String(error?.message ?? ''))
  ) {
    return make(
      'OBSIDIAN_TLS_ERROR',
      `Obsidian TLS/证书校验失败：${ctx.host ?? where}；为服务重新签发受信证书并配置 Node 信任链（本客户端不降级、不跳过校验）`,
    )
  }
  if (
    code === 'ENOTFOUND' ||
    code === 'EAI_AGAIN' ||
    code === 'ECONNREFUSED' ||
    code === 'EHOSTUNREACH' ||
    code === 'ENETUNREACH'
  ) {
    return make(
      'OBSIDIAN_UNREACHABLE',
      `Obsidian 服务连不上（${code}）：${ctx.host ?? where}；确认 Local REST API 插件已开启、端口正确且监听在回环地址`,
    )
  }
  if (code === 'ECONNRESET' || code === 'EPIPE') {
    return make(
      'OBSIDIAN_NETWORK_ERROR',
      `Obsidian 连接被重置（${code}）：${where}；服务或中间层断开了连接，检查插件日志后重试`,
    )
  }
  return make('OBSIDIAN_NETWORK_ERROR', `Obsidian 请求失败：${where}；检查服务状态与配置`)
}

/** 目录条目校验：合法直接子名（原始名与解码后都不含分隔符/点段/隐藏段/控制字符）。 */
const CONTROL_CHAR = /[\u0000-\u001f\u007f]/

const decodeFully = (value) => {
  let probe = value
  for (let depth = 0; depth < 16 && probe.includes('%'); depth += 1) {
    let decoded
    try {
      decoded = decodeURIComponent(probe)
    } catch {
      return null
    }
    if (decoded === probe) break
    probe = decoded
  }
  return probe
}

const isValidDirectChild = (name) => {
  if (typeof name !== 'string' || name === '') return false
  if (name === '.' || name === '..' || name.startsWith('.')) return false
  if (name.includes('/') || name.includes('\\')) return false
  if (CONTROL_CHAR.test(name)) return false
  const decoded = decodeFully(name)
  if (decoded === null) return false
  if (decoded === '' || decoded === '.' || decoded === '..' || decoded.startsWith('.')) return false
  if (decoded.includes('/') || decoded.includes('\\')) return false
  if (CONTROL_CHAR.test(decoded)) return false
  return true
}

/**
 * 受限 Obsidian REST 客户端。构造参数来自 `resolveObsidianConfig()` 的产物。
 * `agent` 可注入（测试用）；缺省自建私用直连 Agent，无代理。
 */
export class ObsidianClient {
  /**
   * @param {object} opts
   * @param {string} opts.origin          归一化的回环原点（normalizeObsidianOrigin 的返回）
   * @param {string[]} [opts.folderSegments] 配置的 vault 子目录（逐段）
   * @param {string} [opts.token]         Bearer 令牌（只进 Authorization 头）
   * @param {number} [opts.timeoutMs]     无预算时的单请求超时
   * @param {boolean} [opts.allowHttp]    明文回环 HTTP 开关（来自启动环境）
   * @param {object} [opts.agent]         注入的 http/https Agent
   * @param {string} [opts.tokenOrigin]   令牌绑定原点；缺省固定为 origin。
   *                                      每个请求发送前会与 origin 逐字比较，
   *                                      不等即在 socket 前拒绝（OBSIDIAN_ORIGIN_MISMATCH）。
   */
  constructor({ origin, folderSegments = [], token = '', timeoutMs = 20_000, allowHttp = false, agent = null, tokenOrigin = null } = {}) {
    this.origin = normalizeObsidianOrigin(origin, { allowHttp })
    this.tokenOrigin = tokenOrigin ? normalizeObsidianOrigin(tokenOrigin, { allowHttp }) : this.origin
    this.folderSegments = Array.isArray(folderSegments) ? [...folderSegments] : []
    this.token = typeof token === 'string' ? token : ''
    this.timeoutMs = timeoutMs
    this.allowHttp = allowHttp
    this.#customAgent = agent
  }

  #customAgent = null
  #agents = new Map()

  #agentFor(protocol) {
    if (this.#customAgent) return this.#customAgent
    if (!this.#agents.has(protocol)) {
      this.#agents.set(
        protocol,
        protocol === 'https:' ? new https.Agent({ keepAlive: false }) : new http.Agent({ keepAlive: false }),
      )
    }
    return this.#agents.get(protocol)
  }

  /** 输入路径段的轻校验（完整矩阵由 validateVaultRelative 在配置/后端层做）。 */
  #checkSegments(vaultSegments) {
    const bad =
      !Array.isArray(vaultSegments) ||
      vaultSegments.some((segment) => typeof segment !== 'string' || segment === '' || segment.includes('/') || segment.includes('\\'))
    if (bad) {
      throw new LibraryError(
        'OBSIDIAN_BAD_PATH',
        'vault 路径必须是逐段字符串数组（段内不含分隔符）；请先过 validateVaultRelative 校验',
      )
    }
    return [...vaultSegments]
  }

  #mapStatus(status, where, method = 'GET') {
    const make = (code, message) => Object.assign(new LibraryError(code, message), { status, method, path: where })
    if (status === 401) {
      return make('OBSIDIAN_AUTH_FAILED', `Obsidian 认证失败（401）：${where}；检查启动环境 AGENTMEMORY_OBSIDIAN_TOKEN 是否与插件一致`)
    }
    if (status === 403) {
      return make('OBSIDIAN_HTTP_FORBIDDEN', `Obsidian 拒绝访问（403）：${where}；令牌可能没有该操作的权限`)
    }
    if (status === 404) {
      return make('OBSIDIAN_NOT_FOUND', `Obsidian 路径不存在（404）：${where}；确认目标在配置的子目录内`)
    }
    if (status === 409) {
      return make('OBSIDIAN_CONFLICT', `Obsidian 冲突（409）：${where}`)
    }
    if (status === 412) {
      return make('OBSIDIAN_PRECONDITION_FAILED', `Obsidian 前置条件失败（412）：${where}；目标可能已被其他客户端改动，请重新读取再确认`)
    }
    if (status >= 500) {
      return make('OBSIDIAN_NETWORK_ERROR', `Obsidian 服务端错误（${status}）：${where}；查看插件日志`)
    }
    return make('OBSIDIAN_RESPONSE_INVALID', `Obsidian 返回了意外状态 ${status}：${where}`)
  }

  #requireJsonType(contentType, where) {
    const media = String(contentType ?? '').split(';')[0].trim().toLowerCase()
    if (media !== JSON_MIME) {
      throw new LibraryError(
        'OBSIDIAN_RESPONSE_INVALID',
        `响应 content-type 不是 ${JSON_MIME}（收到「${previewHeader(contentType)}」）：${where}`,
      )
    }
  }

  #parseJson(buffer, where) {
    try {
      return JSON.parse(buffer.toString('utf8'))
    } catch {
      throw new LibraryError('OBSIDIAN_RESPONSE_INVALID', `响应不是合法 JSON：${where}`)
    }
  }

  /**
   * 发一个请求（GET/PUT），返回 `{status, headers, body, bytes}`。
   * 发送前逐项检查：原点逐字绑定 → 令牌在位 → 预算 → beforeSend 写闸位。
   * `sentState`（写路径专用）：可变的 `{sent, write}` 标记对象；#once 在 socket
   * 连接建立时置 sent=true，之后的网络层失败据此改判为写结果未知。无自动重试。
   */
  async #request(vaultSegments, { headers = {}, body = null, budget = null, method = 'GET', beforeSend = null, trailingSlash = false, sentState = null } = {}) {
    // 1) 原点绑定：socket 前逐字核对（服务器必须收到 0 个请求）
    const pathPart =
      vaultSegments === null
        ? ''
        : `/vault/${[...this.folderSegments, ...vaultSegments].map((segment) => encodeURIComponent(segment)).join('/')}${trailingSlash ? '/' : ''}`
    const target = `${this.origin}${pathPart}`
    const targetUrl = new URL(target)
    if (canonicalOriginOf(targetUrl) !== this.origin || this.origin !== this.tokenOrigin) {
      throw new LibraryError(
        'OBSIDIAN_ORIGIN_MISMATCH',
        `请求原点与令牌绑定原点不一致，已在发送前拒绝（服务器收到 0 个请求）：配置 ${this.origin} vs 绑定 ${this.tokenOrigin}`,
      )
    }
    // 2) 令牌：无凭据不发请求
    if (this.token === '') {
      throw new LibraryError(
        'OBSIDIAN_TOKEN_MISSING',
        `缺少 AGENTMEMORY_OBSIDIAN_TOKEN：Obsidian 模式的令牌来自受信任的启动环境（与 ${TOKEN_ORIGIN_ENV} 成对），不进设置页`,
      )
    }
    // 3) 预算：整次调用的网络操作都受它约束
    if (budget) {
      budget.chargeRequest()
      if (budget.remainingMs() <= 0) {
        throw new LibraryError('OBSIDIAN_TIMEOUT', `Obsidian 整体截止时间已到：中止本次请求`)
      }
    }
    // 4) 写闸位（任务 3 使用）：beforeSend 抛错即中止，请求不出 socket
    if (beforeSend) beforeSend({ method, target })

    if (targetUrl.protocol === 'http:' && !this.allowHttp) {
      throw new LibraryError(
        'OBSIDIAN_HTTP_FORBIDDEN',
        '明文 HTTP 未被允许：默认只连 HTTPS 回环；确需明文回环请在启动环境设 AGENTMEMORY_OBSIDIAN_ALLOW_HTTP=1',
      )
    }

    const timeoutMs = budget ? Math.max(1, budget.remainingMs()) : this.timeoutMs
    const payload = body === null ? null : Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8')
    const requestHeaders = {
      'user-agent': USER_AGENT,
      accept: headers.accept ?? '*/*',
      authorization: `Bearer ${this.token}`,
      ...(payload ? { 'content-length': String(payload.byteLength) } : {}),
      ...headers,
      // 恒定 identity：不解压，响应字节按线上字节计，预算无法被压缩绕过
      'accept-encoding': 'identity',
    }
    return this.#once(targetUrl, method, requestHeaders, payload, timeoutMs, budget, sentState)
  }

  #once(url, method, headers, body, timeoutMs, budget, sentState = null) {
    return new Promise((resolve, reject) => {
      const transport = url.protocol === 'https:' ? https : http
      const requestOptions = { method, headers, agent: this.#agentFor(url.protocol) }
      if (url.protocol === 'https:') requestOptions.rejectUnauthorized = true // 恒定：绝不降级、绝不跳过校验

      let settled = false
      const fail = (error) => {
        if (settled) return
        settled = true
        // 写路径：请求已发出（socket 已连接、请求体即将/已经写出）之后的网络层失败
        // ——超时、连接重置、响应流中断——无法知道上游是否已应用写入，一律报
        // OBSIDIAN_WRITE_OUTCOME_UNKNOWN；绝不改判成普通错误，更不会自动重试。
        if (sentState?.write && sentState.sent) {
          const reason = error?.code ?? String(error?.message ?? error)
          reject(
            new LibraryError(
              'OBSIDIAN_WRITE_OUTCOME_UNKNOWN',
              `Obsidian 写请求已发出但结果未知（${method} ${url.pathname}，失败原因 ${reason}）：` +
                '不要盲目重发——先用只读核对目标是否存在与内容版本，再决定下一步',
            ),
          )
          req.destroy()
          return
        }
        reject(
          normalizeObsidianError(error, {
            method,
            path: url.pathname,
            host: url.host,
            timeoutMs,
          }),
        )
      }
      // 流式中止：先同步以契约错误 settle，再毁掉 socket —— destroy 本身可能晚于
      // 已排队的 'end'，先 settle 才能保证超限/拒绝不会被误当成成功响应。
      const abortWith = (error) => {
        if (settled) return
        settled = true
        reject(error)
        req.destroy()
      }

      let req
      try {
        req = transport.request(url, requestOptions, (res) => {
          // content-encoding：我们只接受 identity（发出去的就是 identity）
          const encoding = String(res.headers['content-encoding'] ?? 'identity').trim().toLowerCase()
          if (encoding !== '' && encoding !== 'identity') {
            abortWith(
              new LibraryError(
                'OBSIDIAN_RESPONSE_INVALID',
                `响应带了 content-encoding: ${encoding}；客户端固定 Accept-Encoding: identity 且不解压，拒绝该响应`,
              ),
            )
            return
          }
          const status = res.statusCode ?? 0
          if (status >= 300 && status < 400) {
            abortWith(
              new LibraryError(
                'OBSIDIAN_RESPONSE_INVALID',
                `Obsidian 返回 ${status} 重定向；本客户端不跟随任何重定向`,
              ),
            )
            return
          }
          const chunks = []
          let bytes = 0
          const perResponseCap = budget ? budget.maxResponseBytes : OBSIDIAN_LIMITS.maxResponseBytes
          res.on('data', (chunk) => {
            if (settled) return
            bytes += chunk.length
            if (bytes > perResponseCap) {
              abortWith(
                new LibraryError(
                  'OBSIDIAN_BUDGET_EXCEEDED',
                  `单响应超过 ${perResponseCap} 字节上限，已流式中止（不依赖 Content-Length）`,
                ),
              )
              return
            }
            if (budget) {
              try {
                budget.chargeResponse(chunk.length)
              } catch (error) {
                abortWith(error)
                return
              }
            }
            chunks.push(chunk)
          })
          res.on('end', () => {
            if (settled) return
            settled = true
            resolve({ status, headers: res.headers, body: Buffer.concat(chunks), bytes })
          })
          res.on('error', fail)
        })
      } catch (error) {
        fail(error)
        return
      }
      const timer = setTimeout(() => {
        req.destroy(
          new LibraryError(
            'OBSIDIAN_TIMEOUT',
            `Obsidian 请求超时（${timeoutMs}ms）：${method} ${url.pathname}；检查服务是否响应，或在设置里调大超时`,
          ),
        )
      }, timeoutMs)
      req.on('error', fail)
      req.on('close', () => clearTimeout(timer))
      // 写路径的「已发送」分界：socket 建立连接（或复用已连接 socket）后，请求体
      // 即将写出 —— 之后的网络层失败才算「结果未知」；连接/TLS 失败仍属发送前。
      if (sentState) {
        req.on('socket', (socket) => {
          const markSent = () => {
            sentState.sent = true
          }
          if (socket.writable && socket.readyState === 'open') {
            markSent()
            return
          }
          // https 在 secureConnect 后才认为发送开始（TLS 握手失败仍算发送前）
          socket.once(url.protocol === 'https:' ? 'secureConnect' : 'connect', markSent)
        })
      }
      if (body) req.write(body)
      req.end()
    })
  }

  /**
   * GET `/`：确认服务身份、认证与版本。200 且 content-type 为 JSON，
   * 且 `{status:'OK', authenticated:true, versions.self:<非空字符串>}` 缺一不可。
   */
  async getStatus(budget = null) {
    const res = await this.#request(null, { headers: { accept: JSON_MIME }, budget })
    const where = 'GET /'
    if (res.status !== 200) throw this.#mapStatus(res.status, where)
    this.#requireJsonType(res.headers['content-type'], where)
    const parsed = this.#parseJson(res.body, where)
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      parsed.status !== 'OK' ||
      parsed.authenticated !== true ||
      typeof parsed.versions?.self !== 'string' ||
      parsed.versions.self === ''
    ) {
      throw new LibraryError(
        'OBSIDIAN_RESPONSE_INVALID',
        `GET / 响应不是有效的 Obsidian 状态（需要 status=OK、authenticated=true、versions.self）：不确认服务身份与认证就不继续`,
      )
    }
    return parsed
  }

  /**
   * 列举目录：`vaultSegments` 相对配置 folder（`[]` = folder 本身）。
   * 返回 `[{name, kind:'dir'|'file'}]`（folder 相对名，目录名去掉尾斜杠）。
   * 404 → `OBSIDIAN_DIR_UNDETERMINED`：目录不存在与「存在但没有已索引后代」无法区分。
   */
  async listDir(vaultSegments, budget = null) {
    const segments = this.#checkSegments(vaultSegments)
    const full = [...this.folderSegments, ...segments]
    const where = `GET /vault/${full.join('/')}/`
    const res = await this.#request(segments, { headers: { accept: JSON_MIME }, budget, trailingSlash: true })
    if (res.status === 404) {
      throw new LibraryError(
        'OBSIDIAN_DIR_UNDETERMINED',
        `目录不存在或存在但没有已索引后代，无法区分（404）：${where}；不会回退到整库列举`,
      )
    }
    if (res.status !== 200) throw this.#mapStatus(res.status, where)
    this.#requireJsonType(res.headers['content-type'], where)
    const parsed = this.#parseJson(res.body, where)
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.files)) {
      throw new LibraryError(
        'OBSIDIAN_RESPONSE_INVALID',
        `目录列举响应不是 {files:[...]}：${where}；不把笔记或替代响应当目录`,
      )
    }
    const entries = []
    for (const raw of parsed.files) {
      if (typeof raw !== 'string') {
        throw new LibraryError('OBSIDIAN_RESPONSE_INVALID', `目录条目不是字符串：${where}；拒绝伪造条目`)
      }
      const isDir = raw.endsWith('/')
      const name = isDir ? raw.slice(0, -1) : raw
      if (!isValidDirectChild(name)) {
        throw new LibraryError(
          'OBSIDIAN_RESPONSE_INVALID',
          `目录条目「${previewHeader(raw)}」不是合法直接子名（含分隔符、点段、隐藏段或控制字符）：${where}；不跟随伪造条目`,
        )
      }
      entries.push({ name, kind: isDir ? 'dir' : 'file' })
    }
    return entries
  }

  /**
   * 读笔记（note JSON）。返回 `{path, content, stat:{mtime,size}, version}`，
   * `version` 是**响应体内容版本**（HTTP ETag 是 JSON 表示的版本，不可用作文件版本，
   * 取不到可信内容版本时为 null）。
   * 出现 `Content-Location`（文档目标回退）或实际 path 与请求不符 → `OBSIDIAN_TARGET_MISMATCH`，不返回正文。
   */
  async readNote(vaultSegments, budget = null) {
    const segments = this.#checkSegments(vaultSegments)
    const full = [...this.folderSegments, ...segments]
    const where = `GET /vault/${full.join('/')}`
    const res = await this.#request(segments, { headers: { accept: NOTE_MIME }, budget })
    if (res.status === 404) throw this.#mapStatus(404, where)
    if (res.status !== 200) throw this.#mapStatus(res.status, where)
    if (res.headers['content-location'] !== undefined) {
      throw new LibraryError(
        'OBSIDIAN_TARGET_MISMATCH',
        `上游把请求回退到了另一篇笔记（响应带 Content-Location）：${where}；即使 200 也拒绝，不返回别人的正文`,
      )
    }
    const media = String(res.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase()
    if (media !== NOTE_MIME) {
      throw new LibraryError(
        'OBSIDIAN_RESPONSE_INVALID',
        `笔记响应的 content-type 不是 ${NOTE_MIME}（收到「${previewHeader(res.headers['content-type'])}」）：${where}`,
      )
    }
    const parsed = this.#parseJson(res.body, where)
    if (!parsed || typeof parsed !== 'object' || typeof parsed.content !== 'string' || typeof parsed.path !== 'string') {
      throw new LibraryError('OBSIDIAN_RESPONSE_INVALID', `笔记响应缺字符串型 content/path 字段：${where}`)
    }
    if (!parsed.stat || typeof parsed.stat !== 'object' || !Number.isFinite(parsed.stat.mtime) || !Number.isFinite(parsed.stat.size)) {
      throw new LibraryError('OBSIDIAN_RESPONSE_INVALID', `笔记响应缺数值型 stat.mtime / stat.size：${where}`)
    }
    // 实际路径核验：body.path 逐段解码后必须与请求完全一致
    const upstreamSegments = []
    for (const part of parsed.path.split('/')) {
      let decoded
      try {
        decoded = decodeURIComponent(part)
      } catch {
        throw new LibraryError('OBSIDIAN_RESPONSE_INVALID', `笔记响应 path 含无法解码的段：${where}`)
      }
      upstreamSegments.push(decoded)
    }
    if (upstreamSegments.length !== full.length || upstreamSegments.some((segment, index) => segment !== full[index])) {
      throw new LibraryError(
        'OBSIDIAN_TARGET_MISMATCH',
        `笔记响应的实际 path 与请求不一致：${where}；拒绝张冠李戴的正文`,
      )
    }
    return {
      path: segments.join('/'),
      content: parsed.content,
      stat: { mtime: parsed.stat.mtime, size: parsed.stat.size },
      version: typeof parsed.version === 'string' && parsed.version !== '' ? parsed.version : null,
    }
  }

  /**
   * 条件写：`PUT /vault/<folder+vaultSegments 逐段编码>`，body 为 UTF-8 Buffer。
   *
   * 只接受恰好一个条件头，且都在客户端层校验、绝不透传调用方给的头：
   * - `ifNoneMatch: '*'`（创建）；其他值一律拒绝 —— 创建只发 If-None-Match: *。
   * - `ifMatch`：必须是**单个强 ETag**（`"<opaque>"`）；通配符、弱标签（W/）、
   *   标签列表与任意原始请求头一律 `OBSIDIAN_UPDATE_NOT_PERMITTED` —— 只接受由
   *   本后端签发的工具版本解包结果。两个条件头都给/都不给（无条件盲写）同样拒绝。
   * - `beforeSend` 在扣完预算、socket 发出前同步调用（#request 预留位），抛错即
   *   中止，0 出站。
   *
   * 已发出（socket 已连接、请求体已写出）之后的超时/断连/响应流中断 →
   * `OBSIDIAN_WRITE_OUTCOME_UNKNOWN`：结果未知，只读核对，绝不自动重试（本客户端
   * 无任何重试逻辑，写路径也不允许加）；发送前的连接/TLS 错误照常映射。
   *
   * 204 → `{status:204, version:<ETag 头原样>}`；412 → `OBSIDIAN_PRECONDITION_FAILED`
   * （调用方按语义映射 FILE_EXISTS）；401/403/404/409/5xx → 对应 OBSIDIAN_*。
   */
  async putNote(vaultSegments, content, { ifNoneMatch, ifMatch, budget = null, beforeSend = null } = {}) {
    const segments = this.#checkSegments(vaultSegments)
    if (typeof content !== 'string') {
      throw new LibraryError('BAD_CONTENT', 'content 必须是字符串')
    }
    const hasNoneMatch = ifNoneMatch !== undefined && ifNoneMatch !== null
    const hasMatch = ifMatch !== undefined && ifMatch !== null
    const refuse = (why) =>
      new LibraryError(
        'OBSIDIAN_UPDATE_NOT_PERMITTED',
        `条件写头不合法：${why}；本客户端只接受「创建 = if-none-match: *」或「更新 = 由本后端签发的工具版本解包得到的单个强 ETag」，` +
          '通配符、弱标签（W/）、标签列表与任意原始请求头一律拒绝',
      )
    if (hasNoneMatch && hasMatch) throw refuse('if-none-match 与 if-match 只能二选一')
    if (!hasNoneMatch && !hasMatch) throw refuse('缺少条件头（无条件的盲写一律拒绝）')
    let conditional
    if (hasNoneMatch) {
      if (ifNoneMatch !== '*') throw refuse(`创建条件只接受 if-none-match: *（收到 ${JSON.stringify(String(ifNoneMatch).slice(0, 60))}）`)
      conditional = { 'if-none-match': '*' }
    } else {
      if (typeof ifMatch !== 'string' || !/^"[^"\u0000-\u001f]{1,512}"$/.test(ifMatch)) {
        throw refuse(
          `if-match 必须是单个强 ETag（收到 ${JSON.stringify(typeof ifMatch === 'string' ? ifMatch.slice(0, 60) : typeof ifMatch)}）`,
        )
      }
      conditional = { 'if-match': ifMatch }
    }
    const sentState = { sent: false, write: true }
    const res = await this.#request(segments, {
      method: 'PUT',
      headers: { 'content-type': 'text/markdown; charset=utf-8', ...conditional },
      body: Buffer.from(content, 'utf8'),
      budget,
      beforeSend,
      sentState,
    })
    const where = `PUT /vault/${[...this.folderSegments, ...segments].map((segment) => encodeURIComponent(segment)).join('/')}`
    if (res.status === 204) {
      const etag = res.headers.etag
      return { status: 204, version: typeof etag === 'string' && etag !== '' ? etag : null }
    }
    throw this.#mapStatus(res.status, where, 'PUT')
  }
}
