/** Only ordinary cooperating processes share this lock. Never reclaim a lock by age:
 * a slow/live owner must not lose exclusion. An interrupted commit fails closed. */
import { constants, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, sep } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { LibraryError, assertRealpathInside, resolveInside } from './paths.mjs'
import { writeAtomic } from './publish.mjs'

const LOCK = '.dsh-mirror.lock'
const DIRTY = '.dsh-mirror.incomplete'
export function assertComplete(root) {
  if (lstatSync(join(root, DIRTY), { throwIfNoEntry: false })) {
    throw new LibraryError('MIRROR_COMMIT_INCOMPLETE', '镜像提交未完成；请保留现场、改用一个空缓存目录重新同步。')
  }
}

export async function lockedMirror(root, fn) {
  const lock = join(root, LOCK)
  const deadline = Date.now() + 3000
  for (;;) {
    try { mkdirSync(lock, { mode: 0o700 }); break } catch (error) {
      if (error.code !== 'EEXIST' || Date.now() >= deadline) {
        throw new LibraryError('MIRROR_LOCK_UNAVAILABLE', '镜像正被占用或无法加锁；稍后重试，持续失败请改用空缓存目录。')
      }
      await sleep(20)
    }
  }
  try {
    assertComplete(root)
    return fn() // MUST be synchronous; do not hold the lock over a network request.
  } finally { rmdirSync(lock) }
}

/** Only generated filenames in a private temporary directory; no remote pathname is used here. */
export function newStage() {
  let dir
  try { dir = mkdtempSync(join(tmpdir(), 'dsh-mirror-')) } catch {
    throw new LibraryError('MIRROR_STAGE_FAILED', '镜像暂存目录不可用。')
  }
  let preserve = false
  const files = []
  const allocate = () => { const name = join(dir, String(files.length)); files.push(name); return name }
  return {
    allocate,
    store(bytes) {
      const file = allocate()
      try { writeFileSync(file, bytes, { flag: 'wx', mode: 0o600 }) } catch {
        throw new LibraryError('MIRROR_STAGE_FAILED', '镜像下载未能暂存，请检查剩余空间和权限。')
      }
      return file
    },
    retain() { preserve = true },
    close(log = () => {}) {
      if (preserve) return
      try {
      for (const file of files) {
        try { unlinkSync(file) } catch (error) { if (error.code !== 'ENOENT') throw error }
      }
      rmdirSync(dir)
      } catch { log('无法完全清理本次私有暂存目录；请检查临时目录权限') }
    },
  }
}

export function visiblePath(root, rel) {
  const abs = resolveInside(root, rel)
  const parts = rel.split('/')
  if (relative(root, abs).split(sep).join('/') !== rel ||
      parts.some(p => !p || p.startsWith('.') || (process.platform === 'win32' &&
      (/[<>:"|?*\\\u0000-\u001f]/.test(p) || /[. ]$/.test(p) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(p))))) {
    throw new LibraryError('MIRROR_PATH_UNSUPPORTED', '文件路径不能无损映射到当前镜像文件系统')
  }
  return abs
}

/** Detect collisions in the entire plan, including differing spellings of parent directories. */
export function assertNames(paths) {
  const seen = new Map()
  for (const rel of paths) {
    const parts = rel.split('/')
    let prefix = ''
    for (let i = 0; i < parts.length; i++) {
      prefix = prefix ? prefix + '/' + parts[i] : parts[i]
      const key = process.platform === 'win32' ? prefix.toUpperCase() : prefix
      const dir = i < parts.length - 1
      const prior = seen.get(key)
      if (prior && (prior.name !== prefix || prior.dir !== dir)) {
        throw new LibraryError('MIRROR_PATH_COLLISION', '镜像中存在大小写或文件/目录命名冲突；本次不会覆盖任何文件。')
      }
      seen.set(key, { name: prefix, dir })
    }
  }
}

/** Reject links, non-directory ancestors and spelling aliases before creating any directory. */
export function targetFor(root, rel) {
  const abs = visiblePath(root, rel)
  let parent = root
  for (const part of rel.split('/')) {
    if (process.platform === 'win32' && existsSync(parent)) {
      const match = readdirSync(parent).find(n => n.toUpperCase() === part.toUpperCase() && n !== part)
      if (match) throw new LibraryError('MIRROR_PATH_COLLISION', '文件或目录大小写与现有镜像冲突。')
    }
    const p = join(parent, part)
    const st = lstatSync(p, { throwIfNoEntry: false })
    if (st && (st.isSymbolicLink() || !(p === abs ? st.isFile() : st.isDirectory()))) {
      throw new LibraryError('MIRROR_TARGET_INVALID', '镜像目标不是普通文件或普通父目录；未写入。')
    }
    parent = p
  }
  assertRealpathInside(root, abs)
  return abs
}

/** COMMIT is synchronous under lockedMirror(). Undo ordinary I/O failures. If rollback is
 * interrupted or cannot finish, the on-disk marker blocks reads by all future instances. */
export function publishMirror(root, manifestPath, changes, manifest, stage) {
  const marker = join(root, DIRTY)
  const undo = [], createdDirs = new Set()
  let started = false, consistent = false
  try {
    const ops = changes.map(change => ({ ...change, abs: targetFor(root, change.rel) }))
    assertRealpathInside(root, manifestPath)
    ops.push({ abs: manifestPath, body: JSON.stringify(manifest) })
    writeFileSync(marker, 'incomplete\n', { flag: 'wx', mode: 0o600 })
    started = true
    for (const op of ops) {
      const st = lstatSync(op.abs, { throwIfNoEntry: false })
      if (st && !st.isFile()) throw new Error('not a regular mirror file')
      let backup = null
      if (st) {
        backup = stage.allocate()
        copyFileSync(op.abs, backup, constants.COPYFILE_EXCL)
      }
      for (let p = dirname(op.abs); p !== root && !existsSync(p); p = dirname(p)) createdDirs.add(p)
      undo.push({ abs: op.abs, backup })
      if (op.remove) { if (st) unlinkSync(op.abs) }
      else writeAtomic(op.abs, op.stage ? readFileSync(op.stage) : op.body)
    }
    consistent = true
    unlinkSync(marker)
  } catch (error) {
    if (started && !consistent) {
      try {
        for (const { abs, backup } of undo.reverse()) {
          if (backup) writeAtomic(abs, readFileSync(backup))
          else if (existsSync(abs)) unlinkSync(abs)
        }
        for (const dir of [...createdDirs].sort((a,b) => b.length-a.length)) {
          if (existsSync(dir)) rmdirSync(dir)
        }
        unlinkSync(marker)
      } catch {
        stage.retain()
        throw new LibraryError('MIRROR_COMMIT_INCOMPLETE', '镜像提交与回滚未全部完成，已锁定缓存；请保留原目录，改用空缓存重建。')
      }
    }
    if (error instanceof LibraryError) throw error
    throw new LibraryError('MIRROR_COMMIT_FAILED', '镜像未能完成落盘，请检查缓存目录权限与磁盘空间。')
  }
}
