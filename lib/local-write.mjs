// All local library writers cooperate via a lock in the destination directory.
// We never steal an unfamiliar lock: after a crash an operator must verify no
// writer is running and remove the named lock directory before retrying.
import { randomUUID } from 'node:crypto'
import { closeSync, fchmodSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { LibraryError, assertRealpathInside, assertWritableTarget, resolveInside } from './paths.mjs'
import { validateChange } from './note-format.mjs'

const sleep = new Int32Array(new SharedArrayBuffer(4))
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

function readCurrent(abs) {
  const stat = lstatSync(abs, { throwIfNoEntry: false })
  if (!stat) return null
  if (!stat.isFile()) throw new LibraryError('TARGET_IS_DIR', '目标不是普通文件，未写入')
  const fd = openSync(abs, 'r')
  try {
    const st = fstatSync(fd, { bigint: true })
    return { data: readFileSync(fd), mode: Number(st.mode & 0o777n), dev: st.dev, ino: st.ino, mtime: st.mtimeNs, ctime: st.ctimeNs }
  } finally { closeSync(fd) }
}

function sameSnapshot(a, b) {
  if (!a || !b) return a === b
  return a.dev === b.dev && a.ino === b.ino && a.mtime === b.mtime && a.ctime === b.ctime && a.data.equals(b.data)
}

function writeConflict() { return new LibraryError('WRITE_CONFLICT', '目标已被其他写入方修改，请重新读取后再试') }

// Callers in cloud.mjs use this as a plain atomic replacement for private cache
// files. Only library transactions request no-replace and a snapshot check.
export function atomicCommit(abs, data, { mode, create = false, beforeInstall } = {}) {
  const dir = dirname(abs)
  mkdirSync(dir, { recursive: true })
  const tmp = join(dir, '.agentmemory-tmp-' + randomUUID())
  const fd = openSync(tmp, 'wx', mode ?? 0o666)
  try {
    try {
      writeFileSync(fd, data)
      if (mode != null) fchmodSync(fd, mode)
    } finally { closeSync(fd) }
    beforeInstall?.()
    if (!create) { renameSync(tmp, abs); return }
    // Same-volume hard link publishes a fully written file, but cannot replace
    // an existing entry (including one created by a non-cooperating process).
    try { linkSync(tmp, abs) } catch (e) {
      if (e.code === 'EEXIST') throw new LibraryError('FILE_EXISTS', '文件已存在，未覆盖')
      throw e
    }
  } finally {
    try { unlinkSync(tmp) } catch (e) { if (e.code !== 'ENOENT') throw e }
  }
}

export function editLocalFile(root, rel, mode, transform) {
  const abs = resolveInside(root, rel), dir = dirname(abs)
  if (relative(root, abs) === '') throw new LibraryError('TARGET_IS_DIR', '资料库根不是文件')
  assertWritableTarget(abs)
  assertRealpathInside(root, abs)
  if (mode === 'replace' && !lstatSync(dir, { throwIfNoEntry: false })) throw new LibraryError('FILE_NOT_FOUND', '待修改文件不存在')
  mkdirSync(dir, { recursive: true })
  assertRealpathInside(root, abs)
  const lock = join(dir, '.agentmemory-write.lock')
  const deadline = performance.now() + 2000
  for (;;) {
    try { mkdirSync(lock, { mode: 0o700 }); break } catch (e) {
      if (e.code !== 'EEXIST') throw e
      if (performance.now() >= deadline) throw new LibraryError('WRITE_BUSY', '目录有写入锁；请稍后重试。如写入进程异常退出，确认没有写入任务后再删除：' + lock)
      Atomics.wait(sleep, 0, 0, 20)
    }
  }
  try {
    assertRealpathInside(root, abs)
    if (mode === 'create' && lstatSync(abs, {throwIfNoEntry:false})) throw new LibraryError('FILE_EXISTS', rel + ' 已存在，未覆盖')
    const previous = mode === 'create' ? null : readCurrent(abs)
    if (!previous && mode === 'replace') throw new LibraryError('FILE_NOT_FOUND', '待修改文件不存在：' + rel)
    let before = ''
    // Explicit overwrite replaces the complete file. Compare the raw snapshot
    // for no-op/conflict detection; decoding old bytes is only needed for edits.
    if (previous && mode !== 'overwrite') {
      try { before = decoder.decode(previous.data) } catch { throw new LibraryError('FILE_NOT_UTF8', '目标不是有效 UTF-8 文本，文件未修改') }
    }
    const { after, ...extra } = transform(before, Boolean(previous))
    if (typeof after !== 'string' || !after.isWellFormed()) throw new LibraryError('BAD_CONTENT', '文本不能无损编码为 UTF-8，文件未修改')
    const { warnings } = validateChange({ path: rel, mode, before: previous ? before : null, after })
    const data = Buffer.from(after, 'utf8')
    const changed = !previous || !data.equals(previous.data)
    if (changed) atomicCommit(abs, data, {
      mode: previous?.mode, create: !previous,
      beforeInstall() {
        assertRealpathInside(root, abs)
        // A missing file is already guarded by linkSync's no-replace semantics.
        if (previous && !sameSnapshot(previous, readCurrent(abs))) throw writeConflict()
      },
    })
    return { ...extra, ...(warnings.length ? { formatWarnings: warnings } : {}), path: rel, bytes: data.length, changed }
  } finally { rmdirSync(lock) }
}
