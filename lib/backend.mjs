/**
 * 后端选择：`mode` 决定把读写发给谁，别的代码不再判断模式。
 *
 * 统一接口（三套实现必须同形）：
 *   describe()                    → 这条后端是谁（写进每条工具结果）
 *   ensureReady()                 → 不可用就抛契约错误
 *   search / list / read          → 读
 *   write / replace               → 写（本地=直接落盘；云端=先 PUT 再落镜像；
 *                                    obsidian=按阶段过闸，首阶段 fail-closed）
 *   status({probe})               → 给 library_status 与设置页
 *   publishSupported / publishNote
 *
 * 为什么后端要缓存：云端后端的镜像状态（lastSyncAt / remote 清单）必须跨调用
 * 保留，否则每次工具调用都会全量对账。缓存键由 `signatureOf()` 算，配置一变
 * 就换新后端 —— 所以「在设置页切换模式」下一次工具调用立刻生效，不用重启。
 */
import { createHmac, randomBytes } from 'node:crypto'
import { accessSync, constants, lstatSync, opendirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { GENERATED_FILES, LibraryError } from './paths.mjs'
import { MODE_CLOUD, MODE_OBSIDIAN, signatureOf } from './config.mjs'
import { resolveObsidianForDsh } from './obsidian-credentials.mjs'
import { QUERY_LIMITS, listResult, readFile as readLibraryFile, search as searchLibrary } from './search.mjs'
import { writeFile as writeLocalFile } from './publish.mjs'
import { replaceInFile } from './replace.mjs'
import { CloudBackend } from './cloud.mjs'
import { ObsidianBackend } from './obsidian.mjs'

const rootState = (root) => {
  try {
    if (!statSync(root).isDirectory()) return { ok: false, reason: 'not-a-directory' }
    return { ok: true }
  } catch (error) {
    return { ok: false, reason: error?.code === 'ENOENT' ? 'missing' : 'inaccessible' }
  }
}

/** Count regular files without following links. Counts are lower bounds if enumeration
 * was interrupted. 'read' certifies directory enumeration, not every note's body. */
const countFiles = (root) => {
  let files = 0, markdownFiles = 0, entries = 0, partial = false, rootReadable = false
  const dirs = [root]
  outer: while (dirs.length) {
    const dir = dirs.pop()
    let handle
    try {
      if (!lstatSync(dir).isDirectory()) { partial = true; continue }
      handle = opendirSync(dir)
      if (dir === root) rootReadable = true
      for (let item; (item = handle.readSync());) {
        if (++entries > QUERY_LIMITS.entries) { partial = true; break outer }
        const name = item.name
        if (name.startsWith('.') || item.isSymbolicLink()) continue
        if (item.isDirectory()) dirs.push(join(dir,name))
        else if (item.isFile()) {
          files++
          if (name.endsWith('.md') && !GENERATED_FILES.has(name)) markdownFiles++
        }
      }
    } catch { partial = true } finally { handle?.closeSync() }
  }
  return { files, markdownFiles, read: !rootReadable ? false : partial ? null : true, partial }
}

export class LocalBackend {
  constructor(effective) {
    this.mode = 'local'
    this.effective = effective
    this.root = effective.local.root
    this.warning = null
    this.publishSupported = true
    this.publishNote = ''
  }

  describe() {
    return { mode: 'local', root: this.root, rootSource: this.effective.local.source }
  }

  ensureReady() {
    const state = rootState(this.root)
    if (!state.ok) {
      throw new LibraryError(
        'LIBRARY_ROOT_MISSING',
        `资料库根不可用（${state.reason}）：${this.root}；把设置里的「本地库根目录」指到实际目录，` +
          '或用环境变量 AGENTMEMORY_ROOT 覆盖',
      )
    }
  }

  async search(query, options) {
    this.ensureReady()
    return searchLibrary(this.root, query, options)
  }

  async list(dir, options) {
    this.ensureReady()
    return listResult(this.root, dir, options)
  }

  async read(frag, options) {
    this.ensureReady()
    return readLibraryFile(this.root, frag, options)
  }

  async write(rel, content, options) {
    this.ensureReady()
    const result = writeLocalFile(this.root, rel, content, options)
    return { ...result, backend: 'local' }
  }

  async replace(rel, options) {
    this.ensureReady()
    const result = replaceInFile(this.root, rel, options)
    return { ...result, backend: 'local' }
  }

  async status({ probe = false } = {}) {
    const start = Date.now()
    const state = rootState(this.root)
    const status = {
      mode: 'local',
      root: this.root,
      rootSource: this.effective.local.source,
      exists: state.ok,
      reason: state.ok ? undefined : state.reason,
      files: 0,
      markdownFiles: 0,
      writable: false,
      publish: { supported: true, script: this.effective.publish.script },
    }
    if (state.ok) {
      const counts = countFiles(this.root)
      status.files = counts.files
      status.markdownFiles = counts.markdownFiles
      if (counts.partial) {
        status.partial = true
        status.warning = '目录未能完整枚举，统计仅包含已确认的条目。'
      }
      try {
        accessSync(this.root, constants.W_OK)
        status.writable = true
      } catch {
        status.writable = false
      }
      if (probe) status.probe = { ok: counts.read === true, read: counts.read,
        readScope: 'directory-enumeration', write: null, writeTested: false,
        writeAccessHint: status.writable, latencyMs: Date.now() - start,
        ...(counts.partial ? { partial: true, message: status.warning } : {}),
      }
    } else if (probe) {
      status.probe = { ok: false, read: false, readScope: 'directory-enumeration', write: null, writeTested: false,
        writeAccessHint: null, code: 'LIBRARY_ROOT_MISSING', message: '本机资料库目录不可用。' }
    }
    return status
  }
}

const selectionKey = randomBytes(32)

/** DSH 每次取后端时读取当前凭据；带密钥的代际签名只用于池内比较。 */
export async function resolveBackendSelection(effective, { credentials, env = process.env } = {}) {
  const base = signatureOf(effective)
  if (effective.mode !== MODE_OBSIDIAN) return { signature: base }
  const resolvedObsidian = await resolveObsidianForDsh(effective.obsidian, credentials, env)
  const signature = createHmac('sha256', selectionKey)
    .update(JSON.stringify([base, resolvedObsidian]))
    .digest('hex')
  return { signature, resolvedObsidian }
}

/** 按生效配置造后端。独立 MCP 不传入宿主凭据，沿用环境变量路径。 */
export function createBackend(effective, { logger, resolvedObsidian } = {}) {
  if (effective.mode === MODE_CLOUD) return new CloudBackend(effective, { logger })
  if (effective.mode === MODE_OBSIDIAN) return new ObsidianBackend(effective, { logger, resolvedObsidian })
  return new LocalBackend(effective)
}

/**
 * 后端缓存：同一份生效配置复用同一个实例。
 * 换模式 / 换 URL / 换账号 / 换密码 / 换镜像目录 / 换超时 —— 任何一项变了都重建。
 * 配置一变旧实例立即退役，排队中的写请求在 beforeSend 位被取消（见 obsidian.mjs retire()）。
 */
export class BackendPool {
  constructor({ logger } = {}) {
    this.logger = logger
    this.current = null
  }

  get(effective, signature, { resolvedObsidian } = {}) {
    if (this.current?.signature === signature) return this.current.backend
    // 旧实例立即退役：已排队/未开始的写请求在队列入口与 beforeSend 位被取消，绝不发往旧目标
    this.current?.backend?.retire?.()
    this.current = { signature, backend: createBackend(effective, { logger: this.logger, resolvedObsidian }) }
    return this.current.backend
  }

  /** 配置改了但还没到下一次工具调用时，设置页可以主动丢弃旧后端（当前实例一并退役）。 */
  reset(expectedSignature) {
    if (expectedSignature !== undefined && this.current?.signature !== expectedSignature) return
    this.current?.backend?.retire?.()
    this.current = null
  }

  resetObsidian() {
    if (this.current?.backend.mode === MODE_OBSIDIAN) this.reset()
  }
}