/**
 * 云端后端：WebDAV 是**真源**，本机目录只是镜像（缓存）。
 *
 * 为什么不是"直接用 WebDAV 做全文检索"：检索要遍历全部 .md 并逐行匹配，
 * 一次 `library_search` 打几十上百个 GET，慢且对服务端不礼貌。镜像模型把
 * 网络成本压到「每次刷新只下载变化的文件」，检索/列表/读取全部走本机 ——
 * 顺带复用了本地模式那套已经测过的实现，两种模式的行为不会漂移。
 *
 * 一致性规则（很重要，别改坏）：
 * - **写穿（write-through）**：先 PUT 到远端，回读校验通过之后才落本机镜像。
 *   PUT 失败 ⇒ 镜像不动、返回失败 —— 绝不出现"本地改了、远端没有"的分叉。
 * - **写前补水（hydrate）**：远端有、镜像没有的文件（别的客户端刚建、上次下载失败、
 *   TTL 窗口内变更），写之前先补下来；否则 append 会拿空串当原文、create 会拿"不存在"
 *   当真相，把远端整份覆盖掉。这是数据丢失级 bug，别删这段。
 * - **读可降级**：远端连不上但镜像里有内容 ⇒ 照常返回，并带
 *   `stale:true + warning`，让模型知道"这是上次同步的副本"。
 * - **镜像为空 + 连不上 ⇒ 报错**，不返回空结果（空结果会被误读成"库里没有"）。
 * - **远端突然变空 / 大批消失 ⇒ 不删本地镜像**，只告警（URL 填错/权限变化时别把缓存清空）。
 */
import { createHash } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'
import { LibraryError, assertRealpathInside, assertWritableTarget, resolveInside } from './paths.mjs'
import { writeAtomic, writeFile as writeLocalFile } from './publish.mjs'
import { computeReplacement } from './replace.mjs'
import { allMarkdown, listDir, readFile as readLibraryFile, search as searchLibrary } from './search.mjs'
import { WebDavClient, normalizeNetworkError } from './webdav.mjs'

const MANIFEST_NAME = '.dsh-mirror.json'
/** 镜像里超过这个数量、且远端只剩不到 20% 时，不自动删本地文件（防 URL 指错清库）。 */
const MASS_DELETE_MIN_FILES = 20
const MASS_DELETE_RATIO = 0.2

/** 认证类错误：镜像再新也不能拿来冒充「当前账号看得到的内容」。 */
const AUTH_ERROR_CODES = new Set(['CLOUD_AUTH_FAILED', 'CLOUD_FORBIDDEN'])
/** 归属/清单类错误：失败原因不是"远端暂时不可达"，不能降级成 stale。 */
const MIRROR_ERROR_CODES = new Set([
  'MIRROR_IDENTITY_MISMATCH',
  'MIRROR_IDENTITY_UNKNOWN',
  'MIRROR_MANIFEST_CORRUPT',
  'MIRROR_UNOWNED',
  'CLOUD_LIST_INCOMPLETE',
])

/**
 * 隐藏文件（任一路径段以 `.` 开头）不参与镜像。
 * 理由：库里的 `.sync-state.json` / `.publish-manifest.json` 是同步工具自己的状态，
 * 不参与检索（`allMarkdown` 本来就跳过点文件），镜像它们只是白花流量；
 * 而且删除清扫也跳过点文件 —— 不跳过会出现"远端删了、镜像里永远留着"。
 */
const isHidden = (rel) => rel.split('/').some((part) => part.startsWith('.'))

/** 并发执行；返回每个元素的结果（失败也占位），方便统计成功数。 */
const pMap = async (items, concurrency, fn) => {
  const queue = [...items]
  const results = new Array(queue.length)
  let cursor = 0
  const worker = async () => {
    while (cursor < queue.length) {
      const index = cursor++
      const item = queue[index]
      results[index] = await fn(item)
    }
  }
  await Promise.all(Array.from({ length: Math.min(Math.max(1, concurrency), queue.length) }, worker))
  return results
}

/**
 * 读镜像清单。
 *
 * 返回值里 `corrupt` / `present` 是**归属判定**的依据，不能省略：
 * 清单损坏时如果退回「空清单」，下一步就会把整个目录当成陌生目录接管或清空；
 * 而「没有清单」和「有清单但读不出来」在安全上是两件事（后者可能是别人的缓存）。
 */
const readManifest = (file) => {
  const empty = { present: false, corrupt: false, identity: '', url: '', username: '', syncedAt: 0, files: {} }
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch (error) {
    // 不存在 = 完全没有清单；其它错误（EACCES/EISDIR）当作「有但读不了」
    return error?.code === 'ENOENT' ? empty : { ...empty, present: true, corrupt: true }
  }
  try {
    const parsed = JSON.parse(text)
    if (!parsed || typeof parsed !== 'object' || !parsed.files || typeof parsed.files !== 'object') {
      return { ...empty, present: true, corrupt: true }
    }
    return {
      present: true,
      corrupt: false,
      identity: String(parsed.identity ?? ''),
      url: String(parsed.url ?? ''),
      username: String(parsed.username ?? ''),
      syncedAt: Number(parsed.syncedAt) || 0,
      files: parsed.files,
    }
  } catch {
    return { ...empty, present: true, corrupt: true }
  }
}

/** 镜像里的文件清单（跳过隐藏文件与清单自身）。 */
const mirrorFiles = (root) => {
  const out = new Map()
  const walk = (dir) => {
    let names
    try {
      names = readdirSync(dir)
    } catch {
      return
    }
    for (const name of names) {
      if (name.startsWith('.')) continue
      const abs = join(dir, name)
      let st
      try {
        st = lstatSync(abs)
      } catch {
        continue
      }
      if (st.isDirectory()) {
        walk(abs)
        continue
      }
      out.set(relative(root, abs).split(sep).join('/'), { size: st.size, mtime: st.mtimeMs })
    }
  }
  walk(root)
  return out
}

/** 服务端可能做换行归一化（CRLF→LF）或加 BOM；这种"等价但不逐字节相同"不算写失败。 */
const normalizeText = (buf) =>
  String(buf)
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')

export class CloudBackend {
  /**
   * @param {object} effective `config.mjs` 的生效值（`mode=cloud`）
   * @param {object} [opts]
   * @param {(msg:string)=>void} [opts.logger]
   */
  constructor(effective, { logger } = {}) {
    this.mode = 'cloud'
    this.effective = effective
    this.cloud = effective.cloud
    if (this.cloud.passwordStale) {
      throw new LibraryError(
        'CLOUD_CREDENTIAL_REBIND_REQUIRED',
        'WebDAV 密码是按另一个地址/账号保存的，不能拿来连当前目标。请在设置里重新填写密码（或先保存一次空的密码以清除）',
      )
    }
    this.mirror = effective.cloud.cacheDir
    this.log = logger ?? (() => {})
    this.client = new WebDavClient({
      url: this.cloud.url,
      username: this.cloud.username,
      password: this.cloud.password,
      timeoutMs: this.cloud.timeoutMs,
      retries: this.cloud.retries,
      insecureTls: this.cloud.insecureTls,
    })
    this.manifestPath = join(this.mirror, MANIFEST_NAME)
    this.manifest = readManifest(this.manifestPath)
    /** 本后端对应的镜像身份（短哈希，来自 resolveEffective）。 */
    this.identity = this.cloud.identity ?? ''
    this.cacheDirSource = String(this.effective.cloud.cacheDirSource ?? '')
    /** null=还没判定；'managed' 自己管 / 'empty' 空目录（首次同步后转 managed） */
    this.ownership = null
    /** 最近一次成功同步的远端清单：rel → {size, mtime, etag} */
    this.remote = new Map(Object.entries(this.manifest.files ?? {}))
    this.lastSyncAt = Number(this.manifest.syncedAt) || 0
    /** 有没有过一次成功的整库同步。没有就不许用「上次的镜像」回答当前问题。 */
    this.synced = Boolean(this.lastSyncAt)
    /** 认证/权限失败会一直锁着，直到有一次成功认证的请求把它解掉。 */
    this.authFailed = false
    this.authError = null
    this.lastError = null
    this.warning = null
    this.inflight = null
    this.stats = { downloaded: 0, deleted: 0, checked: 0, failed: [] }
    /** null = 还没算过；true/false 由 #hasContent() 维护。 */
    this.mirrorHasContent = null
    /** 云端模式不支持本地 publish 链路（索引/服务健康/备份都在库主机上）。 */
    this.publishSupported = false
    this.publishNote =
      '云端模式的真源在 WebDAV 服务端；_索引.md / copyparty 健康检查 / 备份时效属于**本地库主机的 publish 链路**，' +
      '请在持有 WebDAV 数据的那台机器上用本地模式跑 library_publish（或直接跑 publish.sh）'
  }

  /** 后端标识（工具结果里带出来，便于排查"到底走的哪条路"）。 */
  describe() {
    return {
      mode: 'cloud',
      url: this.cloud.url,
      host: this.cloud.host,
      mirror: this.mirror,
      root: this.mirror,
      ttl: this.cloud.refreshTtlMs,
      lastSyncAt: this.lastSyncAt,
      lastError: this.lastError,
    }
  }

  ensureReady() {
    mkdirSync(this.mirror, { recursive: true })
    this.#assertOwnership()
  }

  /**
   * 镜像归属判定。
   *
   * 只接管两种目录：① 目录里没有可见条目（空）；② 清单里的身份与本后端身份一致。
   * **不**接管「有清单但没身份」（旧版本 / 别的工具 / 别的账号留下的）和「非空且
   * 没有清单」的目录 —— 这两种情况都无法证明里面的文件属于当前账号，一旦接管，
   * 下一次「远端已删 → 本地也删」的清扫就会替别人清盘，检索也会读出错内容。
   *
   * `fresh:true` 时重新读清单（同步前调用）：清单文件可能在运行期被替换/删除，
   * 缓存的结论不能一直当准。
   *
   * @param {{fresh?:boolean}} [opts]
   */
  #assertOwnership({ fresh = false } = {}) {
    if (this.ownership && !fresh) return this.ownership
    const expected = this.identity
    const manifest = readManifest(this.manifestPath)
    const entries = this.#nonHiddenEntries()
    if (manifest.corrupt) {
      if (!entries.length) {
        // 只有一个读不出来的清单、目录本身是空的：重建没有数据风险
        this.ownership = 'empty'
        return this.ownership
      }
      throw new LibraryError(
        'MIRROR_MANIFEST_CORRUPT',
        `镜像目录「${this.mirror}」的清单 ${MANIFEST_NAME} 损坏，且目录里还有 ${entries.length} 个条目，` +
          '无法确认这些条目属于哪个库/账号。为保护数据本次不接管：请先备份再清空该目录，或换一个空目录。',
      )
    }
    if (manifest.identity) {
      if (manifest.identity !== expected) {
        throw new LibraryError(
          'MIRROR_IDENTITY_MISMATCH',
          `镜像目录「${this.mirror}」属于另一个库/账号（清单身份 ${manifest.identity}，当前 ${expected}）。` +
            '为避免读到别人的缓存，请换一个空的镜像目录（或清空并重新同步）。原目录未被改动。',
        )
      }
      this.ownership = 'managed'
      return this.ownership
    }
    if (manifest.present) {
      // 有清单、没身份：来自旧版本或别的工具，无法证明归属。
      if (entries.length) {
        throw new LibraryError(
          'MIRROR_IDENTITY_UNKNOWN',
          `镜像目录「${this.mirror}」里的清单没有身份信息（旧版本或别的工具写的），而目录里还有 ${entries.length} 个条目。` +
            '无法确认它们属于当前账号，本次不接管；请换一个空目录，或确认无用后清空再同步。',
        )
      }
      this.ownership = 'empty'
      return this.ownership
    }
    if (!entries.length) {
      this.ownership = 'empty'
      return this.ownership
    }
    throw new LibraryError(
      'MIRROR_UNOWNED',
      `镜像目录「${this.mirror}」非空且没有清单，无法确认它是本库的缓存。` +
        '为避免覆盖/删除来路不明的文件，本次不接管；请换一个空目录，或手动清理后重试。',
    )
  }

  /** 目录里除隐藏项以外的条目数（判定「空/非空」用）。 */
  #nonHiddenEntries() {
    try {
      return readdirSync(this.mirror).filter((name) => !name.startsWith('.'))
    } catch {
      return []
    }
  }

  /** 镜像里有没有内容（.md）。决定"连不上时降级还是报错"。 */
  hasMirrorContent() {
    try {
      return allMarkdown(this.mirror).length > 0
    } catch {
      return false
    }
  }

  /**
   * 镜像里是否存在任一 .md（找到第一个就返回，不扫全库）。
   *
   * 不用缓存：镜像可能在 TTL 窗口内被清空/删掉，缓存住"有内容"会让读接口
   * 在空目录上回答"库里没有"。代价是每次读多一次目录遍历（命中即停）。
   */
  #hasContent() {
    const walk = (dir) => {
      let names
      try {
        names = readdirSync(dir)
      } catch {
        return false
      }
      for (const name of names) {
        if (name.startsWith('.')) continue
        const abs = join(dir, name)
        let st
        try {
          st = lstatSync(abs)
        } catch {
          continue
        }
        if (st.isDirectory()) {
          if (walk(abs)) return true
          continue
        }
        if (name.endsWith('.md')) return true
      }
      return false
    }
    return walk(this.mirror)
  }

  /** 上一次成功对账时远端确实是空的（此时"返回空结果"才是诚实的）。 */
  #remoteKnownEmpty() {
    return Boolean(this.lastSyncAt) && this.remote.size === 0 && !this.lastError
  }

  #markStale() {
    if (!this.lastError) return
    this.warning = {
      code: this.lastError.code,
      message: `${this.lastError.message}（本次读取用的是上次同步的镜像，最后同步 ${
        this.lastSyncAt ? new Date(this.lastSyncAt).toISOString() : '从未'
      }）`,
      stale: true,
      at: this.lastError.at,
    }
  }

  /**
   * 按 TTL 刷新镜像。
   * 失败后有一个退避窗口（默认 5s–60s）：否则每个工具调用都去撞一次超时。
   *
   * ⚠️ 两条短路都必须先确认「答案是不是真的知道」：
   *   镜像为空、远端也没确认过空 ⇒ 不能短路（否则读接口会把"还没同步"答成"库里没有"）。
   *   退避窗口里同理：没内容就抛上次的错误。
   *
   * @param {{force?:boolean}} [opts]
   * @returns {Promise<{ok:boolean, skipped?:boolean, stale?:boolean, error?:object}>}
   */
  async ensureFresh({ force = false } = {}) {
    this.ensureReady()
    // 统一的「锁存」门禁：401/403 之后不再提供任何镜像内容，直到有一次成功请求。
    // 放在最前面，是因为 lastError 可能被后来的网络错误覆盖、也可能还没被写入。
    // force 是一次显式的"我现在要重新验证"：允许越过锁存去发请求，
    // 否则改对密码后永远没法用 refresh 恢复，只能重启进程。
    if (this.authFailed && !force) {
      const held = this.authError ?? this.lastError ?? { code: 'CLOUD_AUTH_FAILED', message: '凭据失效' }
      throw new LibraryError(held.code, held.message)
    }
    const ttl = this.cloud.refreshTtlMs
    if (!force) {
      if (this.lastError) {
        const backoff = Math.max(5_000, Math.min(Math.max(ttl, 1), 60_000))
        if (Date.now() - this.lastError.at < backoff) {
          // 认证失败不是「网络抖了一下」：缓存里的内容属于上一次有权限的会话，
          // 拿它回答当前账号的检索，等于把别人的库当成自己的库。锁存到下次成功认证为止。
          // 归属/清单类失败同样不给降级：清单不完整说明"哪些文件还在"这件事没结论。
          if (MIRROR_ERROR_CODES.has(this.lastError.code)) {
            throw Object.assign(new LibraryError(this.lastError.code, this.lastError.message), {
              retryAfterMs: Math.max(0, backoff - (Date.now() - this.lastError.at)),
            })
          }
          if (this.authFailed || AUTH_ERROR_CODES.has(this.lastError.code)) {
            throw Object.assign(new LibraryError(this.lastError.code, this.lastError.message), {
              retryAfterMs: Math.max(0, backoff - (Date.now() - this.lastError.at)),
            })
          }
          // 一次都没同步成功过：镜像里的东西不是「上次同步的快照」，不能拿来当答案。
          if (!this.synced) {
            throw Object.assign(new LibraryError(this.lastError.code, this.lastError.message), {
              retryAfterMs: Math.max(0, backoff - (Date.now() - this.lastError.at)),
            })
          }
          if (!this.#hasContent() && !this.#remoteKnownEmpty()) {
            throw Object.assign(new LibraryError(this.lastError.code, this.lastError.message), {
              retryAfterMs: Math.max(0, backoff - (Date.now() - this.lastError.at)),
            })
          }
          this.#assertOwnership({ fresh: true })
          this.#markStale()
          return { ok: false, stale: true, error: this.lastError }
        }
      } else if (this.lastSyncAt && Date.now() - this.lastSyncAt < ttl) {
        // 只有"镜像有内容"或"远端已确认是空的"才允许跳过；否则继续往下刷新。
        if (this.#hasContent() || this.#remoteKnownEmpty()) {
          // TTL 窗口里同样要确认「这目录还归我管」：缓存目录可能在运行期被换成
          // 另一个账号的镜像（挂载/改名/软链），只按构造期结论放行就会读到别人的库。
          this.#assertOwnership({ fresh: true })
          return { ok: true, skipped: true }
        }
      }
    }
    if (this.inflight) return this.inflight
    this.inflight = this.#refreshOnce().finally(() => {
      this.inflight = null
    })
    return this.inflight
  }

  async #refreshOnce() {
    try {
      // 同步前重新确认归属：运行期清单可能被换掉/删掉，缓存的结论不能一直当准。
      this.#assertOwnership({ fresh: true })
      const remote = await this.client.walk()
      const local = mirrorFiles(this.mirror)
      const failed = []
      const downloads = []

      for (const [rel, meta] of remote) {
        // 远端 href 可能带编码斜杠（`a%2F..%2F..%2Fx.md`）⇒ 解码后能逃出镜像根。
        // **先**做库内路径校验再判隐藏：`..` 本身以 `.` 开头，先判隐藏会把它悄悄吞掉，
        // 越界条目应当作为失败被看见。
        try {
          resolveInside(this.mirror, rel)
        } catch (error) {
          failed.push({ rel, code: error.code ?? 'PATH_ESCAPES_LIBRARY', message: String(error.message ?? error) })
          continue
        }
        if (isHidden(rel)) continue
        const mine = local.get(rel)
        const previous = this.remote.get(rel)
        const missing = !mine
        // 没有 ETag 时「字节数相同」不是证据：等长替换、被改成空文件都看不出来。
        // 宁可每次多下一次正文，也不把「无法判断」当成「已确认未变」。
        const version = String(meta.etag ?? '')
        const changed = version
          ? missing || String(previous?.etag ?? '') !== version
          : true
        if (changed) downloads.push({ rel, meta })
      }

      let downloaded = 0
      await pMap(downloads, 4, async ({ rel, meta }) => {
        try {
          const body = await this.client.get(rel)
          this.#storeMirror(rel, body, { etag: meta.etag, mtime: meta.mtime })
          downloaded += 1
        } catch (error) {
          const normalized = normalizeNetworkError(error, { method: 'GET', path: rel, host: this.cloud.host })
          if (normalized.code === 'CLOUD_AUTH_FAILED' || normalized.code === 'CLOUD_FORBIDDEN') throw normalized
          failed.push({ rel, code: normalized.code, message: normalized.message })
        }
      })

      // 远端删掉的文件，镜像也跟着删；但只删**自己清单里记录过**的文件，
      // 并且要求本次枚举完整（failed 为空）—— 半份 PROPFIND / 越界条目被拒
      // 都不能当作「远端确已删除」的证据。陌生文件（别的工具、别的账号放的）一律不碰。
      let deleted = 0
      let skippedDeletes = 0
      // 网络等待期间清单可能被换掉（别的进程/别的账号）。删除前重读一次：
      // ① 身份不符 → 直接报错，一个文件都不删；
      // ② 删除基线改用"刚读到的清单"，不用进程启动时的旧快照。
      const recheck = readManifest(this.manifestPath)
      if (recheck.identity && recheck.identity !== this.identity) {
        throw new LibraryError(
          'MIRROR_IDENTITY_MISMATCH',
          `刷新过程中镜像清单被换成了另一个身份（${recheck.identity}，当前 ${this.identity}）；` +
            '本次不下载、不删除，请确认没有别的进程/账号在写这个目录',
        )
      }
      const baseline =
        recheck.present && !recheck.corrupt ? new Map(Object.entries(recheck.files ?? {})) : this.remote
      const managed = [...baseline.keys()].filter((rel) => local.has(rel) && !remote.has(rel))
      if (remote.size === 0 && local.size > 0) {
        failed.push({
          rel: '*',
          code: 'MIRROR_REMOTE_EMPTY',
          message: '远端此刻返回 0 个文件，为保护本地镜像暂不删除任何文件；请确认 WebDAV 地址是否指到了库目录',
        })
        skippedDeletes = managed.length
      } else if (local.size >= MASS_DELETE_MIN_FILES && remote.size < local.size * MASS_DELETE_RATIO) {
        failed.push({
          rel: '*',
          code: 'MIRROR_MASS_DELETE_GUARD',
          message: `远端只剩 ${remote.size} 个文件（镜像里 ${local.size} 个），疑似地址指错；本次不删除本地镜像，请人工确认`,
        })
        skippedDeletes = managed.length
      } else if (failed.length) {
        // 枚举不完整：任何删除都可能是误判，本次只下载、不清理。
        skippedDeletes = managed.length
      } else {
        for (const rel of managed) {
          try {
            unlinkSync(join(this.mirror, rel))
            this.remote.delete(rel)
            deleted += 1
          } catch {
            /* 删不掉就留着，下次再说 */
          }
        }
      }

      const emptyMismatch = remote.size === 0 && local.size > 0
      this.stats = { downloaded, deleted, checked: remote.size, failed, skippedDeletes }
      this.lastSyncAt = Date.now()
      // 远端"空"而本地有内容：多半是地址/账号指错，或服务端只回了目录自身。
      // 文件保留（不删），但也不能把它们当可信缓存继续供应 —— 否则一次 401 之后
      // 强刷出空清单，就把旧内容又放出来了。
      this.synced = !emptyMismatch
      this.authFailed = emptyMismatch ? this.authFailed : false
      this.authError = null
      this.lastError = null
      this.ownership = 'managed'
      this.manifest = this.#manifestBody()
      this.#persistManifest()
      this.mirrorHasContent = this.hasMirrorContent()
      this.warning = failed.length
        ? {
            code: failed[0].code,
            message: `${failed.length} 个文件没能同步（第一个：${failed[0].rel} — ${failed[0].message}）`,
            details: failed.slice(0, 10),
          }
        : null
      return { ok: true, ...this.stats }
    } catch (error) {
      const normalized = normalizeNetworkError(error, {
        method: 'PROPFIND',
        path: '/',
        host: this.cloud.host,
        timeoutMs: this.cloud.timeoutMs,
      })
      this.lastError = { code: normalized.code, message: normalized.message, at: Date.now() }
      this.log(`云端刷新失败：${normalized.code} ${normalized.message}`)
      // 认证/权限失败直接冒泡并**锁存**：镜像内容是「上次有权限时」的副本，不能拿它当当前答案。
      // 锁存必须持续到有一次成功认证为止 —— 否则紧随其后的一次网络抖动就能把降级打开。
      if (AUTH_ERROR_CODES.has(normalized.code)) {
        this.authFailed = true
        this.authError = { code: normalized.code, message: normalized.message }
        throw normalized
      }
      // 归属类错误不是"远端暂时不可达"：目录到底归谁管这件事没结论，
      // 就**不能**拿它的内容当降级答案（否则「拒绝接管」只是句空话）。
      if (MIRROR_ERROR_CODES.has(normalized.code)) throw normalized
      // 认证失败之后即使这次是网络错误，也不能把上次「有权限时」的镜像当当前答案。
      if (this.authFailed) throw normalized
      if (!this.synced) throw normalized
      if (this.#hasContent()) {
        this.#markStale()
        return { ok: false, stale: true, error: this.lastError }
      }
      throw normalized
    }
  }

  /** 供 `/api` 的「立即刷新」用：强制全量对账。 */
  refresh({ force = true } = {}) {
    return this.ensureFresh({ force })
  }

  #warn(result) {
    if (!this.warning) return result
    return { ...result, stale: this.warning.stale === true, warning: this.warning }
  }

  #mirrorAbs(rel) {
    const abs = resolveInside(this.mirror, rel)
    assertWritableTarget(abs)
    assertRealpathInside(this.mirror, abs)
    return abs
  }

  /** 把远端内容落到镜像（下载与补水共用）。 */
  /**
   * 写成功后更新镜像与清单。
   *
   * 关键：落镜像的必须是**远端回读到的字节**（`check.body`），不是本地想写的字节。
   * 服务端做换行/BOM 归一化时两者不同；若存本地字节却记远端 ETag，
   * 下一次覆盖写就会"正文对不上自己的清单"，永远冲突。
   */
  #commitMirror(rel, intended, check, put) {
    const stored = check.body ?? Buffer.from(String(intended), 'utf8')
    this.#storeMirror(rel, stored, { etag: check.etag ?? put.etag ?? '', mtime: Date.now() })
    this.mirrorHasContent = null
    this.#persistManifest()
  }

  #storeMirror(rel, body, meta = {}) {
    // 注意：这里**不**做 assertWritableTarget —— `_index.json` / `_索引.md` 是库里的
    // 正常内容（镜像必须带上它们给 loadIndex 用），"不许直接写生成物"只约束工具写入。
    const abs = resolveInside(this.mirror, rel)
    mkdirSync(dirname(abs), { recursive: true })
    assertRealpathInside(this.mirror, abs)
    writeAtomic(abs, body)
    this.remote.set(rel, {
      size: Buffer.byteLength(body),
      mtime: meta.mtime ?? Date.now(),
      etag: meta.etag ?? this.remote.get(rel)?.etag ?? '',
    })
    if (this.mirrorHasContent === null) this.mirrorHasContent = true
  }

  /**
   * 写之前确认"远端到底有没有这个文件"。
   *
   * 只有镜像能回答时不能信它：TTL 窗口里别的客户端新建 / 上次下载失败，镜像都可能缺文件。
   * 返回 true 表示文件存在且镜像已就绪；false 表示远端确实没有。
   */
  async #hydrate(rel) {
    const abs = resolveInside(this.mirror, rel)
    if (existsSync(abs)) return true
    if (!this.remote.has(rel)) {
      // 清单里也没有：可能是刚被别人创建（TTL 还没过）⇒ 强制对账一次。
      try {
        await this.ensureFresh({ force: true })
      } catch (error) {
        this.log(`写前对账失败（继续尝试直取）：${error?.code ?? ''} ${error?.message ?? error}`)
      }
      if (!this.remote.has(rel)) {
        // 对账后仍然没有：直接 GET 兜底（服务端可能不在 PROPFIND 里列它）。
        try {
          const body = await this.client.get(rel)
          this.#storeMirror(rel, body)
          return true
        } catch (error) {
          if (error.code === 'CLOUD_NOT_FOUND' || error.code === 'CLOUD_FILE_MISSING') {
            this.remote.delete(rel)
            return false
          }
          this.#noteAuth(error)
          throw error
        }
      }
    }
    // 远端清单有、镜像没有（下载失败或镜像被清）⇒ 补下来再算。
    try {
      const body = await this.client.get(rel)
      this.#storeMirror(rel, body)
      return true
    } catch (error) {
      this.#noteAuth(error)
      throw error
    }
  }

  /**
   * PUT 之后的回读校验。
   *
   * 为什么必须有：有的服务端（copyparty 没开 `daw` 时）对同名 PUT 不覆盖，
   * 而是**另存成 `note.md-<时间戳>.md` 并回 201** —— 只看状态码会以为成功，
   * 实际远端原文没变、本地镜像却改了，两边永久分叉。回读一次就能当场发现。
   *
   * 分级处理：
   * - 逐字节一致 → verified:true
   * - 仅换行/BOM 归一化 → verified:false + warning（不是失败）
   * - 内容确实不一样 → CLOUD_WRITE_NOT_APPLIED（镜像不更新，提示先 read 再决定）
   * - 回读本身失败 → verified:false + warning（PUT 已 2xx，报失败会诱发重复 append）
   */
  async #verifyWrite(rel, expected) {
    const expectedBuf = Buffer.from(expected, 'utf8')
    try {
      const back = await this.client.getWithMeta(rel)
      if (expectedBuf.equals(back.body)) return { verified: true, body: back.body, etag: back.etag }
      if (normalizeText(back.body) === normalizeText(expectedBuf)) {
        return {
          verified: false,
          // 归一化时**以远端字节为准**落镜像：否则镜像存的是本地原文、清单记的是
          // 服务端新 ETag，下一次严格比较必然冲突，甚至因为 ETag 相等而永不重下。
          body: back.body,
          etag: back.etag,
          verificationWarning: {
            code: 'CLOUD_WRITE_NORMALIZED',
            message: '服务端对内容做了换行/编码归一化（回读与写入原文不同但等价），已按成功处理',
          },
        }
      }
      throw new LibraryError(
        'CLOUD_WRITE_NOT_APPLIED',
        `服务端接受了 PUT，但回读「${rel}」内容不一致 —— 它很可能把这次覆盖写另存成了新文件名。` +
          'copyparty 需要卷权限 d（或卷标志 daw）才允许同名覆盖；' +
          '**先 library_read 确认远端现状再决定是否重试，不要盲目重试 append**（会重复追加）',
      )
    } catch (error) {
      if (error instanceof LibraryError && error.code === 'CLOUD_WRITE_NOT_APPLIED') throw error
      // 认证失败必须锁存并冒泡：否则"PUT 成功但读不回来"会把失效凭据掩盖成本地校验问题。
      this.#noteAuth(error)
      if (this.authFailed) {
        const wrapped = new LibraryError(
          'CLOUD_WRITE_UNVERIFIED',
          `「${rel}」的 PUT 已经拿到 2xx，但随后的回读校验失败（${error?.code ?? '认证失败'}）。` +
            '内容**可能已经写进远端**：先 library_read 确认，不要盲目重试 append（会重复追加）。',
          { path: rel, cause: error },
        )
        wrapped.cause = error
        this.authError = wrapped
        throw wrapped
      }
      this.log(`写入回读失败（按已写入处理）：${error?.code ?? ''} ${error?.message ?? error}`)
      return {
        verified: false,
        body: null,
        etag: '',
        verificationWarning: {
          code: 'CLOUD_WRITE_UNVERIFIED',
          message: `PUT 已成功，但回读校验失败（${error?.code ?? '未知'}）：${error?.message ?? error}`,
        },
      }
    }
  }

  /** 远端当前状态：正文与 ETag 必须来自**同一次 GET**（见 webdav.getWithMeta）。 */
  async #remoteState(rel) {
    try {
      const { body, etag } = await this.client.getWithMeta(rel)
      return { exists: true, body, etag: String(etag ?? '') }
    } catch (error) {
      if (error?.code === 'CLOUD_NOT_FOUND' || error?.code === 'CLOUD_FILE_MISSING') {
        return { exists: false, body: null, etag: '' }
      }
      this.#noteAuth(error)
      throw error
    }
  }

  /** 认证/权限失败 → 锁存（直到下一次成功认证）。 */
  #noteAuth(error) {
    if (AUTH_ERROR_CODES.has(error?.code)) {
      this.authFailed = true
      this.authError = { code: error.code, message: String(error.message ?? '凭据失效') }
    }
  }

  /**
   * 条件 PUT。
   *
   * 正确性要求：`base`（本次改写所依据的正文）必须与**远端此刻的正文**逐字节一致，
   * 再用**同一次 GET** 带回来的强 ETag 发 If-Match。只有版本号新、正文对不上
   * （典型：本地镜像旧、远端已被别人改过）就拒绝 —— 否则条件写反而会帮着覆盖新版本。
   *
   * 服务端只给弱 ETag / 不给 ETag 时做不了条件写：即使正文比对通过也拒绝
   * （GET→PUT 之间仍有竞态窗口，不能假装安全）。
   */
  async #putGuarded(rel, content, { create = false, base = null } = {}) {
    try {
      if (create) {
        const remote = await this.#remoteState(rel)
        if (remote.exists) {
          throw new LibraryError('FILE_EXISTS', `${rel} 已存在；要改它请用 overwrite 或 append`)
        }
        const put = await this.client.put(rel, content, { headers: { 'if-none-match': '*' } })
        this.authFailed = false
        this.authError = null
        return { ...put, conditional: true }
      }
      const remote = await this.#remoteState(rel)
      if (!remote.exists) {
        throw new LibraryError(
          'CLOUD_WRITE_CONFLICT',
          `「${rel}」在远端已不存在（可能刚被删除或改名）。本次改写未执行，先用 library_read 确认现状`,
        )
      }
      const baseBuf = base === null ? null : Buffer.isBuffer(base) ? base : Buffer.from(String(base), 'utf8')
      if (baseBuf && !remote.body.equals(baseBuf)) {
        throw new LibraryError(
          'CLOUD_WRITE_CONFLICT',
          `「${rel}」的远端内容在你这次操作期间已经被改过，本次改写未执行。` +
            '先 library_read 取回最新正文再决定怎么改（不要盲目重试 append，会重复追加）',
        )
      }
      const etag = String(remote.etag ?? '')
      // 只接受单个合法的 entity-tag（RFC 9110）：`"..."` 或 `W/"..."`。
      // `*`、逗号列表、裸字符串都不能当版本前提 —— If-Match 会退化成"匹配任意"。
      // opaque-tag 的字符集也按 RFC 9110 卡死：早先 [^"]* 放行了 `"a b"` 这类非法值，
      // 等于把服务端拼错/注入的字符串当版本号。
      const entityTag = /^(?:W\/)?"[\x21\x23-\x7e\x80-\xff]*"$/.test(etag)
      const strong = entityTag && !/^W\//i.test(etag)
      if (!strong) {
        // 弱 ETag（W/"…"）按 RFC 不能用于 If-Match；没有 ETag 更无从判断版本。
        // 这种情况下「正文比对」只覆盖到 GET 之前的变化，GET→PUT 之间仍有窗口 ——
        // 不把它包装成安全的覆盖写，直接拒绝，让调用方先 read 再决定。
        throw new LibraryError(
          'CLOUD_WRITE_NO_VERSION',
          `「${rel}」的远端没有可用的强 ETag（${etag ? `只给了 ${etag}` : '完全没给'}），` +
            '无法做条件覆盖写：这次只比对到正文，写到一半仍可能盖掉别人刚提交的版本。' +
            '本次改写已拒绝 —— 先 library_read 确认现状；服务端支持 ETag 后再写（copyparty/Nextcloud 默认支持）',
        )
      }
      const put = await this.client.put(rel, content, { headers: { 'if-match': etag } })
      this.authFailed = false
      this.authError = null
      // 新内容的版本号只能来自 PUT 自己的响应；拿旧 ETag 顶替会让下一次 If-Match
      // 指向"别人正在改的那一版"，必须留空。
      return { ...put, etag: String(put.etag ?? ''), conditional: true }
    } catch (error) {
      this.#noteAuth(error)
      throw error
    }
  }

  async search(query, options = {}) {
    await this.ensureFresh()
    return this.#warn(searchLibrary(this.mirror, query, options))
  }

  async list(dir = '', options = {}) {
    await this.ensureFresh()
    return this.#warn({ entries: listDir(this.mirror, dir, options) })
  }

  async read(frag, options = {}) {
    await this.ensureFresh()
    return this.#warn(readLibraryFile(this.mirror, frag, options))
  }

  async write(rel, content, { mode = 'overwrite' } = {}) {
    if (typeof content !== 'string') throw new LibraryError('BAD_CONTENT', 'content 必须是字符串')
    await this.ensureFresh()
    // ⚠️ 必须用远端真相判断 exists，不能只看镜像（见 #hydrate 的注释）。
    const exists = await this.#hydrate(rel)
    const abs = this.#mirrorAbs(rel)
    if (mode === 'create' && exists) {
      throw new LibraryError('FILE_EXISTS', `${rel} 已存在；要改它请用 overwrite 或 append`)
    }
    if (exists && statSync(abs).isDirectory()) {
      throw new LibraryError('TARGET_IS_DIR', `${rel} 是目录，不能当文件写`)
    }
    const prevBuf = exists ? readFileSync(abs) : null
    if (prevBuf && mode === 'append' && !Buffer.from(prevBuf.toString('utf8'), 'utf8').equals(prevBuf)) {
      throw new LibraryError(
        'FILE_NOT_UTF8',
        `「${rel}」现有内容不是合法 UTF-8：先在本地解码再拼回去会把它变成替换字符（内容被写坏）。` +
          '请改用 library_read 看清内容，或换一个文件名新建；append/overwrite 都不会替你"猜"编码',
      )
    }
    const prev = prevBuf ? prevBuf.toString('utf8') : ''
    const next =
      mode === 'append' && exists
        ? prev === '' || prev.endsWith('\n')
          ? `${prev}${content}`
          : `${prev}\n${content}`
        : content
    if (exists && next === prev) {
      return { path: rel, bytes: Buffer.byteLength(prev), changed: false, mode, backend: 'cloud' }
    }
    // 先远端、后本地：PUT 失败时镜像保持原样，不会出现"本地改了远端没有"。
    // 条件写：创建用 If-None-Match:*（防「查完到写之间」被别人抢先创建）；
    // 覆盖用 If-Match（防把别人刚写的新版本覆盖掉）。
    const put = await this.#putGuarded(rel, next, { create: !exists, base: prevBuf })
    const check = await this.#verifyWrite(rel, next)
    this.#commitMirror(rel, next, check, put)
    this.mirrorHasContent = null
    this.#persistManifest()
    const warning = check.verificationWarning ?? null
    return {
      path: rel,
      bytes: Buffer.byteLength(next),
      changed: true,
      mode,
      backend: 'cloud',
      remote: {
        status: put.status,
        etag: put.etag || undefined,
        versionKnown: Boolean(put.etag),
        verified: check.verified,
        conditional: put.conditional,
      },
      ...(warning ? { warning } : {}),
    }
  }

  async replace(rel, { oldString, newString, all = false, count } = {}) {
    await this.ensureFresh()
    const exists = await this.#hydrate(rel)
    if (!exists) {
      throw new LibraryError('FILE_NOT_FOUND', `找不到「${rel}」；云端里没有这个文件，先用 library_write 新建`)
    }
    const abs = this.#mirrorAbs(rel)
    if (statSync(abs).isDirectory()) throw new LibraryError('TARGET_IS_DIR', `${rel} 是目录，不能当文件改`)
    // 只读一次：两次 readFileSync 之间镜像可能被外部进程换掉，
    // 那会让"基于旧正文算出的新内容"配上"新正文的字节基线"。
    const beforeBuf = readFileSync(abs)
    if (!Buffer.from(beforeBuf.toString('utf8'), 'utf8').equals(beforeBuf)) {
      throw new LibraryError(
        'FILE_NOT_UTF8',
        `「${rel}」不是合法 UTF-8，无法做无损的字符串替换（重编码会改动原有字节）。`,
      )
    }
    const before = beforeBuf.toString('utf8')
    const computed = computeReplacement(before, { oldString, newString, all, count })
    if (!computed.changed) {
      return {
        path: rel,
        bytes: Buffer.byteLength(before),
        changed: false,
        occurrences: computed.occurrences,
        matches: computed.matches,
        lines: computed.lines,
        backend: 'cloud',
      }
    }
    const put = await this.#putGuarded(rel, computed.after, { create: false, base: beforeBuf })
    const check = await this.#verifyWrite(rel, computed.after)
    this.#commitMirror(rel, computed.after, check, put)
    this.mirrorHasContent = null
    this.#persistManifest()
    const warning = check.verificationWarning ?? null
    return {
      path: rel,
      bytes: Buffer.byteLength(computed.after),
      changed: true,
      occurrences: computed.occurrences,
      matches: computed.matches,
      lines: computed.lines,
      backend: 'cloud',
      remote: {
        status: put.status,
        etag: put.etag || undefined,
        versionKnown: Boolean(put.etag),
        verified: check.verified,
        conditional: put.conditional,
      },
      ...(warning ? { warning } : {}),
    }
  }

  /** 清单非原子写会在断电/并发时留下半截 JSON；复用 writeAtomic。 */
  #persistManifest() {
    this.manifest = this.#manifestBody()
    try {
      writeAtomic(this.manifestPath, JSON.stringify(this.manifest))
    } catch {
      /* 清单只是加速用，写不进去下次会重新对账 */
    }
  }

  /** 清单体：身份是本后端后续判归属的唯一凭据，必须每次都写。 */
  #manifestBody() {
    return {
      identity: this.identity,
      url: this.cloud.url,
      username: this.cloud.username,
      syncedAt: this.lastSyncAt,
      files: Object.fromEntries(this.remote),
    }
  }

  /** 状态（给 library_status 与设置页用）。不主动发网络请求，除非 `probe:true`。 */
  async status({ probe = false } = {}) {
    this.ensureReady()
    const files = mirrorFiles(this.mirror)
    const state = {
      mode: 'cloud',
      url: this.cloud.url,
      host: this.cloud.host,
      username: this.cloud.username,
      passwordSet: Boolean(this.cloud.password),
      mirror: this.mirror,
      identity: this.identity,
      ownership: this.ownership,
      cacheDirSource: this.effective.cloud.cacheDirSource,
      refreshTtlMs: this.cloud.refreshTtlMs,
      timeoutMs: this.cloud.timeoutMs,
      retries: this.cloud.retries,
      insecureTls: this.cloud.insecureTls,
      files: files.size,
      markdownFiles: allMarkdown(this.mirror).length,
      lastSyncAt: this.lastSyncAt,
      lastError: this.lastError,
      warning: this.warning,
      stats: this.stats,
      /** 没有 ETag 的条目只能靠「每次都重下正文」保鲜；把这件事显式说出来。 */
      freshness: (() => {
        const total = this.remote.size
        let withEtag = 0
        for (const meta of this.remote.values()) if (meta?.etag) withEtag += 1
        return { total, withEtag, etagAvailable: total === 0 ? null : withEtag === total }
      })(),
    }
    if (probe) {
      // WebDavClient.probe() 是"体检"，失败时**返回** {ok:false, code} 而不是抛。
      // 之前按"会抛"写，等于既没锁存、又在失败时把已有锁清掉。
      const result = await this.client.probe({ write: false })
      state.probe = result
      if (result?.ok === false) {
        this.#noteAuth({ code: result.code, message: result.message })
      } else {
        this.authFailed = false
        this.authError = null
      }
    }
    return state
  }
}

/** 生成镜像目录名的默认值（与 config.mjs 保持一致，仅用于展示/测试）。 */
export const defaultMirrorName = (url) => createHash('sha1').update(String(url)).digest('hex').slice(0, 12)