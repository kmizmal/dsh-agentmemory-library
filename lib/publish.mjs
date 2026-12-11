/** Local library writes and maintenance. */
import { spawn } from 'node:child_process'
import { lstatSync, realpathSync } from 'node:fs'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { atomicCommit, editLocalFile } from './local-write.mjs'
import { LibraryError } from './paths.mjs'

const bundled = fileURLToPath(new URL('../skills/agentmemory-library/scripts/publish.mjs', import.meta.url))
const DEFAULT_TIMEOUT_MS = 120_000
const TAIL_CHARS = 2000

export function writeFile(root, rel, content, { mode = 'overwrite' } = {}) {
  if (typeof content !== 'string') throw new LibraryError('BAD_CONTENT', 'content 必须是字符串')
  if (!['create','append','overwrite'].includes(mode)) throw new LibraryError('BAD_MODE', '不支持的写入模式')
  return editLocalFile(root, rel, mode, (before, exists) => ({
    mode, after: mode === 'append' && exists
      ? before + (!before || before.endsWith('\n') ? '' : '\n') + content
      : content,
  }))
}

// Atomic replacement for generated or cached files, not a local note write.
export function writeAtomic(abs, content) {
  const stat = lstatSync(abs, { throwIfNoEntry: false })
  atomicCommit(abs, content, { mode: stat?.isFile() ? stat.mode & 0o777 : undefined })
}

function nodeForPublish() {
  const dshWindows = process.platform === 'win32' && basename(process.execPath).toLowerCase() === 'dsh next.exe'
  if (!process.versions.electron && !dshWindows) return process.execPath

  // Current Windows DSH NEXT starts its host with the desktop EXE in Node
  // mode. Use its separately packaged interpreter rather than risking a
  // GUI launch or trusting a different executable found on PATH.
  if (dshWindows && isAbsolute(process.execPath)) {
    try {
      const install = dirname(realpathSync(process.execPath))
      const candidate = join(install, 'resources', 'runtime', process.arch, 'primary-runtime', 'dependencies', 'node', 'bin', 'node.exe')
      if (lstatSync(candidate, { throwIfNoEntry: false })?.isFile()) {
        const actual = realpathSync(candidate)
        const back = relative(install, actual)
        if (back !== '..' && !back.startsWith('..' + sep) && !isAbsolute(back)) return actual
      }
    } catch { /* emit a stable error below; do not try Electron or PATH */ }
  }
  throw new LibraryError('PUBLISH_NODE_UNAVAILABLE', '当前宿主没有可用的独立 Node；请用 Node 运行 MCP，不能用 Electron 主程序执行维护脚本')
}

let publishing = false
export function runPublish(script, args = [], { root, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  if (publishing) throw new LibraryError('PUBLISH_IN_PROGRESS', '上一次 library_publish 还在跑')
  if (typeof root !== 'string' || !isAbsolute(root) || (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(root)) || !lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) {
    throw new LibraryError('INVALID_PUBLISH_ROOT', '必须提供已存在的本地资料库绝对路径')
  }
  const actualRoot = realpathSync(root)
  const target = resolve(script || bundled)
  if (!lstatSync(target, { throwIfNoEntry: false })?.isFile()) throw new LibraryError('PUBLISH_SCRIPT_MISSING', 'publish 脚本不存在或不是普通文件：' + target)
  const ext = extname(target).toLowerCase()
  const executable = ['.mjs','.js','.cjs'].includes(ext) ? nodeForPublish() : (process.platform === 'win32' ? 'bash' : '/bin/bash')
  publishing = true
  const started = Date.now()
  return new Promise((done) => {
    let child, timer, timedOut = false, stdout = '', stderr = '', settled = false
    const finish = (result) => {
      if (settled) return
      clearTimeout(timer)
      settled = true; publishing = false
      done({ ...result, stdoutTail: stdout, stderrTail: stderr, durationMs: Date.now()-started, args })
    }
    try {
      child = spawn(executable, [target, ...args], {
        cwd: dirname(target), windowsHide: true, stdio: ['ignore','pipe','pipe'],
        env: { ...process.env, AGENTMEMORY_ROOT: actualRoot, AGENTMEMORY_LIBRARY_PLUGIN: '1' },
      })
    } catch (e) { finish({ ok: false, code: 'PUBLISH_SPAWN_FAILED', message: e.message }); return }
    timer = setTimeout(() => {
      timedOut = true
      try { child.kill('SIGKILL') } catch { /* close/error reports exit */ }
      // A custom script's descendant may still hold inherited pipe descriptors.
      // Stop collecting them; do not let an inherited pipe extend our deadline.
      child.stdout?.destroy()
      child.stderr?.destroy()
    }, timeoutMs)
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout = (stdout + chunk).slice(-TAIL_CHARS) })
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-TAIL_CHARS) })
    child.once('error', e => finish({ ok: false, code: 'PUBLISH_SPAWN_FAILED', message: e.message }))
    child.once('close', (exitCode, signal) => finish(timedOut
      ? {ok:false, code:'PUBLISH_TIMEOUT', message:'维护脚本超时：' + timeoutMs + ' ms', exitCode, signal}
      : {ok:exitCode === 0, exitCode, signal}))
  })
}
