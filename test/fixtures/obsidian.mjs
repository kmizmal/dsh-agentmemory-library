/**
 * 测试用的最小 obsidian-local-rest-api 5.6.0 仿真服务（内存版，零依赖）。
 *
 * 目的与 test/helpers/fake-dav.mjs 相同：把**上游协议边界**钉死给客户端测试用，
 * 不是实现一个完整的服务端。行为依据 5.6.0 源码（计划任务 0 已核实）：
 * - GET `/` → 状态 JSON（status/authenticated/versions.self）。
 * - GET `/vault/<path>/`（尾斜杠）→ `{files:[...]}`，仅直接子项，子目录名带尾斜杠、
 *   已排序；目录不存在**或**没有已索引后代 → 一律 404（上游无法区分）。
 * - GET `/vault/<path>`（无尾斜杠）→ Accept 为 `application/vnd.olrapi.note+json`
 *   时返回 note JSON（content/path/stat/version），version 是**响应体内容版本**
 *   （SHA-256 前六位的裸十六进制 token）；否则返回原始文本。
 * - **文档目标回退**：请求路径不存在且某祖先存在为笔记 → 默认开启
 *   （`state.fallbackEnabled`），设 `Content-Location` 并返回祖先的 note JSON。
 * - PUT `/vault/<path>` → 成功 204 + `ETag`（新内容版本）；`If-None-Match: *` 且
 *   已存在 → 412；`If-Match` 不匹配 → 412；父目录自动创建（模拟上游）。
 * - 401 = Bearer 不符 / `failAuth`；403 = `forbiddenMode`。
 *
 * files 的键一律是 **vault 相对**路径（如 `AgentMemory/主题/a.md`）。
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import http from 'node:http'
import https from 'node:https'

const NOTE_MIME = 'application/vnd.olrapi.note+json'

const here = dirname(fileURLToPath(import.meta.url))
const CERT_DIR = join(here, 'certs')

const loadTlsAssets = () => ({
  cert: readFileSync(join(CERT_DIR, 'obsidian-test-cert.pem')),
  key: readFileSync(join(CERT_DIR, 'obsidian-test-key.pem')),
})

/** 5.6.0 固定的 markdown-patch 2.1.0：版本是 SHA-256 前 6 个十六进制字符。 */
const versionOf = (content) => createHash('sha256').update(String(content), 'utf8').digest('hex').slice(0, 6)
const etagOf = (content) => `"${versionOf(content)}"`

/** 逐段解码 pathname；坏转义 → null（上游会按原样处理，这里直接 400）。 */
const decodeSegments = (rawRel) => {
  const parts = rawRel.split('/')
  const out = []
  for (const part of parts) {
    try {
      out.push(decodeURIComponent(part))
    } catch {
      return null
    }
  }
  return out
}

/**
 * @param {object} [opts]
 * @param {boolean} [opts.https]      用 test/fixtures/certs 下的自签证书开 TLS
 * @param {string}  [opts.token]      期望的 Bearer 令牌
 * @param {Map<string,string>} [opts.files] vault 相对路径 → 笔记正文
 * @param {boolean} [opts.strictBearer] true（默认）= 必须 `Bearer <token>` 精确匹配
 * @param {string}  [opts.folder]     仅作为元数据存进 state（files 键已是 vault 相对）
 * @returns {Promise<{origin:string, files:Map, state:object, close:()=>Promise<void>}>}
 */
export async function startFakeObsidian({
  https: useTls = false,
  token = 'test-token',
  files = new Map(),
  strictBearer = true,
  folder = '',
} = {}) {
  const state = {
    token,
    /** 每个收到的请求：{method, url, headers（含 authorization，供断言泄露）, ts} */
    requests: [],
    getStatusCount: 0,
    listCount: 0,
    noteCount: 0,
    putCount: 0,
    /** 响应前延迟（毫秒） */
    delayMs: 0,
    /** PUT 收到请求（含正文）后挂起 N ms 再响应：测写结果未知与串行队列（默认关闭，行为不变） */
    putDelayMs: 0,
    /** PUT 永不响应（客户端超时）：测「已发出但结果未知」路径（默认关闭，行为不变） */
    hangPutForever: false,
    /** 文档目标回退（Content-Location），默认开启 */
    fallbackEnabled: true,
    /** 非 0 时 vault 请求返回该 3xx 状态 + Location */
    redirectMode: 0,
    /** 非 null 时给响应加 `content-encoding` 头（模拟服务端无视 identity） */
    encodingOverride: null,
    /** GET 笔记时用 chunked 逐块发 >2MiB 且不设 Content-Length */
    chunkedOversize: false,
    /** 篡改下一个 JSON：'notJson' | 'missingVersions' | 'missingSelf' | 'unauthenticated' | 'notOk' | 'badListShape' */
    badJsonMode: null,
    /** 覆盖 JSON 响应的 content-type */
    contentTypeOverride: null,
    /** 无论令牌对错一律 401 */
    failAuth: false,
    /** 目录存在但没有已索引后代 → 列举 404（模拟"无法区分"的另一半） */
    emptyDirMode: false,
    /** 追加进目录列举的伪造条目（如 '../x.md'、'/abs.md'） */
    forgeEntries: [],
    /** note JSON 的 path 返回一个不匹配请求的路径 */
    lieAboutPath: false,
    /** vault 请求一律 403 */
    forbiddenMode: false,
    lastAuth: null,
    /** 往 note JSON 加噪声字段（每次请求递增）而不改 content：模拟「JSON 表示变化、内容版本不变」 */
    jsonNoise: false,
    noiseSeq: 0,
    /** Map<vault 相对路径, mtime>：覆盖单篇笔记的 stat.mtime（缺省仍是固定值，任务 1 断言不受影响） */
    mtimeOverrides: null,
  }

  const authOk = (req) => {
    if (state.failAuth) return false
    if (!strictBearer) return true
    return req.headers.authorization === `Bearer ${token}`
  }

  const applyOverrides = (headers) => {
    const merged = { ...headers }
    if (state.encodingOverride) merged['content-encoding'] = state.encodingOverride
    if (state.contentTypeOverride && merged['content-type']?.startsWith('application/')) {
      merged['content-type'] = state.contentTypeOverride
    }
    return merged
  }

  /** 直接子项：目录带尾斜杠、已排序；无已索引后代 → null（=404）。 */
  const childrenOf = (dirPath) => {
    const prefix = dirPath ? `${dirPath}/` : ''
    const names = new Map() // name -> isDir
    for (const key of files.keys()) {
      if (!key.startsWith(prefix)) continue
      const rest = key.slice(prefix.length)
      if (!rest) continue
      const slash = rest.indexOf('/')
      if (slash === -1) names.set(rest, false)
      else names.set(rest.slice(0, slash), true)
    }
    if (names.size === 0) return null
    return [...names.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([name, isDir]) => (isDir ? `${name}/` : name))
  }

  const notePayload = (path, content) => {
    const payload = {
      content,
      path,
      stat: {
        ctime: 1_700_000_000_000,
        // mtimeOverrides 可覆盖单篇 mtime；未命中保持任务 1 的固定值
        mtime:
          state.mtimeOverrides instanceof Map && state.mtimeOverrides.has(path)
            ? state.mtimeOverrides.get(path)
            : 1_700_000_500_000,
        size: Buffer.byteLength(String(content), 'utf8'),
      },
      version: versionOf(content),
      tags: [],
      frontmatter: {},
      links: [],
      backlinks: [],
      unresolvedLinks: [],
    }
    // jsonNoise：只改 JSON 表示（每次请求都不同），content 与内容版本不变
    if (state.jsonNoise) {
      state.noiseSeq += 1
      payload.representationNoise = { seq: state.noiseSeq, padding: 'x'.repeat(96) }
    }
    return payload
  }

  const corruptStatusPayload = (payload) => {
    switch (state.badJsonMode) {
      case 'missingVersions':
        return { ...payload, versions: undefined }
      case 'missingSelf':
        return { ...payload, versions: {} }
      case 'wrongManifest':
        return { ...payload, manifest: { id: 'other-service' } }
      case 'unauthenticated':
        return { ...payload, authenticated: false }
      case 'notOk':
        return { ...payload, status: 'ERROR' }
      default:
        return payload
    }
  }

  // 篡改 note JSON 结构：缺 content/path/stat 或 stat 非数值
  const corruptNotePayload = (payload) => {
    switch (state.badJsonMode) {
      case 'noteNoPath':
        return { ...payload, path: undefined }
      case 'noteEncodedPath':
        return { ...payload, path: payload.path.split('/').map(encodeURIComponent).join('/') }
      case 'noteWrongVersion':
        return { ...payload, version: '000000' }
      case 'noteNoContent':
        return { ...payload, content: 42 }
      case 'noteNoStat':
        return { ...payload, stat: undefined }
      case 'noteBadStat':
        return { ...payload, stat: { ...payload.stat, mtime: 'soon' } }
      default:
        return payload
    }
  }

  const server = useTls ? https.createServer(loadTlsAssets(), handler) : http.createServer(handler)

  async function handler(req, res) {
    state.lastAuth = req.headers.authorization ?? null
    const entry = { method: req.method, url: req.url, headers: { ...req.headers }, ts: Date.now(), respBytes: 0 }
    state.requests.push(entry)
    // 记录每个请求实际写出的响应体字节数：供「预算统计真实」断言（body 字节，不含头；
    // 字符串按 UTF-8 字节数计，与线上一致）
    {
      const sizeOf = (chunk) => (Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(chunk))
      const originalWrite = res.write.bind(res)
      const originalEnd = res.end.bind(res)
      let bytes = 0
      res.write = (chunk, ...rest) => {
        if (chunk) bytes += sizeOf(chunk)
        return originalWrite(chunk, ...rest)
      }
      res.end = (chunk, ...rest) => {
        if (chunk) bytes += sizeOf(chunk)
        entry.respBytes = bytes
        return originalEnd(chunk, ...rest)
      }
    }
    if (state.delayMs) await new Promise((r) => setTimeout(r, state.delayMs))

    if (!authOk(req)) {
      res.writeHead(401, { 'www-authenticate': 'Bearer realm="fake"' })
      res.end()
      return
    }

    const url = new URL(req.url, 'http://127.0.0.1')
    const pathname = url.pathname

    if (req.method === 'GET' && pathname === '/') {
      state.getStatusCount += 1
      if (state.badJsonMode === 'notJson') {
        res.writeHead(200, applyOverrides({ 'content-type': 'application/json' }))
        res.end('not-json-at-all')
        return
      }
      res.writeHead(200, applyOverrides({ 'content-type': 'application/json' }))
      res.end(
        JSON.stringify(
          corruptStatusPayload({
            status: 'OK',
            authenticated: true,
            service: 'Obsidian Local REST API',
            manifest: { id: 'obsidian-local-rest-api' },
            versions: { self: '5.6.0', obsidian: '1.15.1' },
          }),
        ),
      )
      return
    }

    if (!pathname.startsWith('/vault/')) {
      res.writeHead(404)
      res.end()
      return
    }
    if (state.forbiddenMode) {
      res.writeHead(403)
      res.end()
      return
    }
    if (state.redirectMode) {
      res.writeHead(state.redirectMode, { location: '/vault/elsewhere/' })
      res.end()
      return
    }

    const rawRel = pathname.slice('/vault/'.length)
    const decoded = decodeSegments(rawRel)
    if (decoded === null) {
      res.writeHead(400)
      res.end()
      return
    }
    const trailingSlash = rawRel.endsWith('/')
    const segments = trailingSlash ? decoded.filter((s) => s !== '') : decoded
    const target = segments.join('/')

    if (req.method === 'GET' && trailingSlash) {
      state.listCount += 1
      const entries = childrenOf(target)
      if (state.emptyDirMode || entries === null) {
        res.writeHead(404)
        res.end()
        return
      }
      const list = [...entries, ...state.forgeEntries].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
      res.writeHead(200, applyOverrides({ 'content-type': 'application/json' }))
      res.end(JSON.stringify(state.badJsonMode === 'badListShape' ? { files: 'oops' } : { files: list }))
      return
    }

    if (req.method === 'GET') {
      state.noteCount += 1
      let servedPath = null
      let content = null
      if (files.has(target)) {
        servedPath = target
        content = files.get(target)
      } else if (state.fallbackEnabled) {
        // 文档目标回退：最长祖先存在为笔记 → 200 + Content-Location
        const parts = target.split('/')
        for (let cut = parts.length - 1; cut >= 1; cut -= 1) {
          const ancestor = parts.slice(0, cut).join('/')
          if (files.has(ancestor)) {
            servedPath = ancestor
            content = files.get(ancestor)
            break
          }
        }
      }
      if (servedPath === null) {
        res.writeHead(404)
        res.end()
        return
      }
      const wantsNoteJson = String(req.headers.accept ?? '').includes(NOTE_MIME)
      if (!wantsNoteJson) {
        res.writeHead(200, applyOverrides({ 'content-type': 'text/markdown; charset=utf-8' }))
        res.end(String(content))
        return
      }
      // Content-Location 只在发生文档目标回退时出现（5.6.0 行为）
      const noteHeaders = { 'content-type': NOTE_MIME }
      if (servedPath !== target) {
        noteHeaders['content-location'] = `/vault/${servedPath.split('/').map(encodeURIComponent).join('/')}`
      }
      const headers = applyOverrides(noteHeaders)
      const payload = notePayload(state.lieAboutPath ? `${servedPath}/替身.md` : servedPath, content)
      if (state.chunkedOversize) {
        // 逐块发 >2MiB 且不设 Content-Length（HTTP/1.1 自动走 chunked）
        res.writeHead(200, headers)
        const bigChunk = Buffer.from('x'.repeat(64 * 1024), 'utf8')
        for (let i = 0; i < 40; i += 1) res.write(bigChunk) // 2.5 MiB
        res.end()
        return
      }
      res.writeHead(200, headers)
      res.end(JSON.stringify(corruptNotePayload(payload)))
      return
    }

    if (req.method === 'PUT') {
      state.putCount += 1
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const body = Buffer.concat(chunks).toString('utf8')
      // 任务 3 的挂起/悬挂开关（默认关闭，既有断言不受影响）：请求已完整收到，
      // hangPutForever 直接返回不响应（客户端将超时 → 写结果未知）；putDelayMs 延迟响应
      if (state.hangPutForever) return
      if (state.putDelayMs) await new Promise((resolve) => setTimeout(resolve, state.putDelayMs))
      const ifNoneMatch = req.headers['if-none-match']
      const ifMatch = req.headers['if-match']
      if (ifNoneMatch === '*' && files.has(target)) {
        res.writeHead(412)
        res.end()
        return
      }
      if (ifMatch !== undefined && (!files.has(target) || ifMatch !== etagOf(files.get(target)))) {
        res.writeHead(412)
        res.end()
        return
      }
      files.set(target, body) // 上游自动创建父目录；这里同样模拟
      res.writeHead(204, { etag: etagOf(body) })
      res.end()
      return
    }

    res.writeHead(405)
    res.end()
  }

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const origin = `${useTls ? 'https' : 'http'}://127.0.0.1:${port}`
  return {
    origin,
    files,
    state,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.()
        server.close(() => resolve())
      }),
  }
}
