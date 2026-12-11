/**
 * G1 / G2：镜像归属与账号隔离。
 *
 * 这一组钉死三件事：
 * 1) 默认镜像目录按「规范化 URL + 账号」派生（不是只按 URL），换账号不会读到别人的缓存；
 * 2) 镜像只会删除**自己清单里记录过**的文件，陌生文件一律不碰；
 * 3) 身份不匹配 / 非空且无清单的目录一律拒绝接管（保留原样），401/403 不再降级读缓存。
 */
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { promisify } from 'node:util'
import { LocalBackend } from '../lib/backend.mjs'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { CloudBackend } from '../lib/cloud.mjs'
import { DEFAULT_CACHE_ROOT, mirrorIdentityOf, readConfig, resolveEffective } from '../lib/config.mjs'
import { startFakeDav } from './helpers/fake-dav.mjs'

const work = mkdtempSync(join(tmpdir(), 'aml-mirror-'))
let counter = 0
const nextDir = () => join(work, `case-${(counter += 1)}`)

const effectiveFor = (dav, overrides = {}) =>
  resolveEffective(
    readConfig({
      mode: 'cloud',
      cloud: {
        url: dav.url,
        username: 'tester',
        password: 'secret',
        refreshTtlMs: 0,
        timeoutMs: 3000,
        retries: 0,
        ...overrides,
      },
    }),
    { env: {}, legacy: null },
  )

let dav
before(async () => {
  dav = await startFakeDav()
})
after(async () => {
  await dav.close()
  rmSync(work, { recursive: true, force: true })
})

const reset = () => {
  dav.files.clear()
  dav.state.propfindStatus = 0
  dav.state.propfindBody = ''
  dav.state.putStatus = 0
  dav.state.failPut = false
  dav.state.requirePassword = ''
  dav.state.renameOnOverwrite = false
  dav.state.extraHrefs = []
  dav.state.offline = false
  dav.state.failPropfind = 0
}

test('身份派生：默认镜像目录按 URL+账号，换账号换目录，同账号稳定', () => {
  const davUrl = 'https://dav.example.test/dav/library/'
  const a = mirrorIdentityOf({ url: davUrl, username: 'alice' })
  const b = mirrorIdentityOf({ url: davUrl, username: 'bob' })
  const a2 = mirrorIdentityOf({ url: 'https://dav.example.test/dav/library', username: 'alice' })
  assert.equal(a, a2, '只差结尾斜杠不应换身份')
  assert.notEqual(a, b, '换账号必须换身份')

  const dirA = resolveEffective(readConfig({ mode: 'cloud', cloud: { url: davUrl, username: 'alice' } }), {
    env: {},
    legacy: null,
  }).cloud.cacheDir
  const dirB = resolveEffective(readConfig({ mode: 'cloud', cloud: { url: davUrl, username: 'bob' } }), {
    env: {},
    legacy: null,
  }).cloud.cacheDir
  assert.notEqual(dirA, dirB, '不同账号的默认镜像必须分开')
  assert.ok(dirA.startsWith(DEFAULT_CACHE_ROOT), '默认镜像仍在默认根下')
  // 密码不参与身份：同一账号改密码仍是同一个镜像
  const dirA2 = resolveEffective(
    readConfig({ mode: 'cloud', cloud: { url: davUrl, username: 'alice', password: 'rotated' } }),
    { env: {}, legacy: null },
  ).cloud.cacheDir
  assert.equal(dirA, dirA2)
})

test('清单记录身份；陌生文件永不被镜像清理删除', async () => {
  reset()
  dav.files.set('笔记/a.md', Buffer.from('# a'))
  const mirror = join(nextDir(), 'mirror')
  const backend = new CloudBackend(effectiveFor(dav, { cacheDir: mirror }), { logger: () => {} })

  await backend.search('a')
  const manifest = JSON.parse(readFileSync(join(mirror, '.dsh-mirror.json'), 'utf8'))
  assert.ok(manifest.identity, '清单必须带身份')
  assert.equal(manifest.identity, mirrorIdentityOf({ url: dav.url, username: 'tester' }))

  // 别的工具/别的账号在这个目录里留下的文件：远端没有，也不许删
  writeFileSync(join(mirror, '别人的笔记.md'), '# 别人的')
  mkdirSync(join(mirror, '外来目录'), { recursive: true })
  writeFileSync(join(mirror, '外来目录', 'x.md'), '# x')

  await backend.refresh({ force: true })
  assert.ok(existsSync(join(mirror, '别人的笔记.md')), '陌生文件必须保留')
  assert.ok(existsSync(join(mirror, '外来目录', 'x.md')), '陌生目录里的文件必须保留')
  assert.ok(existsSync(join(mirror, '笔记', 'a.md')), '远端仍在的文件不应被删')
})

test('远端删除：只删自己清单里记录过、且本次枚举完整的文件', async () => {
  reset()
  dav.files.set('keep.md', Buffer.from('# keep'))
  dav.files.set('gone.md', Buffer.from('# gone'))
  const mirror = join(nextDir(), 'mirror')
  const backend = new CloudBackend(effectiveFor(dav, { cacheDir: mirror }), { logger: () => {} })
  await backend.refresh({ force: true })

  dav.files.delete('gone.md')
  await backend.refresh({ force: true })
  assert.ok(!existsSync(join(mirror, 'gone.md')), '自己管理过、远端确已删除的文件要被清理')
  assert.ok(existsSync(join(mirror, 'keep.md')))

  // 枚举出错时不得删除任何东西
  const backend2 = new CloudBackend(effectiveFor(dav, { cacheDir: join(nextDir(), 'mirror') }), { logger: () => {} })
  await backend2.refresh({ force: true })
  dav.files.delete('keep.md')
  dav.state.failPropfind = 1
  const result = await backend2.refresh({ force: true })
  assert.equal(result.ok, false)
  assert.ok(existsSync(join(backend2.mirror, 'keep.md')), '枚举失败时不得删除镜像文件')
})

test('部分失败的 207（有条目非 2xx）→ 整轮同步失败，本地镜像一个都不删', async () => {
  reset()
  dav.files.set('保留.md', Buffer.from('# 保留'))
  dav.files.set('待删.md', Buffer.from('# 待删'))
  const mirror = join(nextDir(), 'mirror')
  const backend = new CloudBackend(effectiveFor(dav, { cacheDir: mirror }), { logger: () => {} })
  await backend.refresh({ force: true })
  assert.ok(existsSync(join(mirror, '待删.md')))

  // 远端确实删了一个文件；同时服务端给了一个「部分失败」的 207（某条 404）。
  // 这时清单是不可信的：既不能据此删除，也不能把缺失当成「远端已删」。
  dav.files.delete('待删.md')
  dav.state.extraHrefs = [{ href: `${new URL(dav.url).pathname}幽灵.md`, status: '404 Not Found' }]
  // 清单不完整不是「远端暂时连不上」：它意味着删除判据不可信，因此整个读取面直接报错，
  // 不拿上一次的镜像当答案（否则"不删"保住了数据，却把过期内容当现状）。
  await assert.rejects(
    () => backend.refresh({ force: true }),
    (error) => error.code === 'CLOUD_LIST_INCOMPLETE',
  )
  assert.ok(existsSync(join(mirror, '待删.md')), '清单不完整时不允许删除任何本地文件')
  await assert.rejects(
    () => backend.read('待删', { lines: '1' }),
    (error) => error.code === 'CLOUD_LIST_INCOMPLETE',
  )
})

test('旧清单没有身份信息：非空目录拒绝接管（不把上一版/别人的缓存当自己的库）', async () => {
  reset()
  dav.files.set('新库.md', Buffer.from('# 新'))
  const mirror = join(nextDir(), 'mirror')
  mkdirSync(mirror, { recursive: true })
  writeFileSync(join(mirror, '别人的笔记.md'), '# 别人的')
  // 0.3.0 之前的清单：有 files、有 url，就是没有 identity
  writeFileSync(
    join(mirror, '.dsh-mirror.json'),
    JSON.stringify({ url: 'https://other.example/dav', syncedAt: 1, files: { '别人的笔记.md': { size: 4 } } }),
  )
  const backend = new CloudBackend(effectiveFor(dav, { cacheDir: mirror }), { logger: () => {} })
  await assert.rejects(
    () => backend.search('别人的'),
    (error) => error.code === 'MIRROR_IDENTITY_UNKNOWN',
  )
  assert.equal(readFileSync(join(mirror, '别人的笔记.md'), 'utf8'), '# 别人的')
})

test('清单损坏且目录非空：拒绝接管，后续不会被当成空目录覆盖/清理', async () => {
  reset()
  dav.files.set('新库.md', Buffer.from('# 新'))
  const mirror = join(nextDir(), 'mirror')
  mkdirSync(mirror, { recursive: true })
  writeFileSync(join(mirror, '半截文件.md'), '# 半截')
  writeFileSync(join(mirror, '.dsh-mirror.json'), '{"identity":"abc","files":{')
  const backend = new CloudBackend(effectiveFor(dav, { cacheDir: mirror }), { logger: () => {} })
  await assert.rejects(
    () => backend.search('半截'),
    (error) => error.code === 'MIRROR_MANIFEST_CORRUPT',
  )
  assert.equal(readFileSync(join(mirror, '半截文件.md'), 'utf8'), '# 半截')
})

test('认证失败锁存：之后即使网络抖动，也不能退回上次的镜像', async () => {
  reset()
  dav.files.set('权限内.md', Buffer.from('# 权限内'))
  const backend = new CloudBackend(effectiveFor(dav, { cacheDir: join(nextDir(), 'mirror') }), { logger: () => {} })
  await backend.refresh({ force: true })
  assert.ok(backend.synced)

  dav.state.requirePassword = '另一个密码'
  await assert.rejects(
    () => backend.search('权限内'),
    (error) => error.code === 'CLOUD_AUTH_FAILED',
  )

  // 401 之后换成网络故障：这条读取仍然必须失败，不能拿「上次有权限时」的副本回答
  dav.state.requirePassword = ''
  dav.state.offline = true
  await assert.rejects(
    () => backend.search('权限内'),
    (error) => error.code !== undefined && error.code.startsWith('CLOUD_'),
  )
})

test('身份不匹配：拒绝接管其它账号的镜像目录，原目录分毫不动', async () => {
  reset()
  dav.files.set('笔记.md', Buffer.from('# 新账号'))
  const mirror = join(nextDir(), 'mirror')
  mkdirSync(mirror, { recursive: true })
  writeFileSync(join(mirror, '旧账号笔记.md'), '# 旧账号内容')
  writeFileSync(
    join(mirror, '.dsh-mirror.json'),
    JSON.stringify({ identity: 'someone-else', url: 'https://other.example/dav', syncedAt: 1, files: {} }),
  )

  const backend = new CloudBackend(effectiveFor(dav, { cacheDir: mirror }), { logger: () => {} })
  await assert.rejects(
    () => backend.search('旧账号'),
    (error) => error.code === 'MIRROR_IDENTITY_MISMATCH',
    '必须报身份不匹配，而不是把别人的缓存当自己的库',
  )
  assert.equal(readFileSync(join(mirror, '旧账号笔记.md'), 'utf8'), '# 旧账号内容')
  assert.deepEqual(readdirSync(mirror).sort(), ['.dsh-mirror.json', '旧账号笔记.md'])
})

test('非空且无清单的显式缓存目录：拒绝接管，不下载也不删除', async () => {
  reset()
  dav.files.set('笔记.md', Buffer.from('# 远端'))
  const mirror = join(nextDir(), 'mirror')
  mkdirSync(mirror, { recursive: true })
  writeFileSync(join(mirror, '来路不明.md'), '# 不知道谁放的')

  const backend = new CloudBackend(effectiveFor(dav, { cacheDir: mirror }), { logger: () => {} })
  const getsBefore = dav.state.gets
  await assert.rejects(
    () => backend.search('远端'),
    (error) => error.code === 'MIRROR_UNOWNED',
  )
  assert.deepEqual(readdirSync(mirror), ['来路不明.md'])
  assert.equal(dav.state.gets, getsBefore, '拒绝接管时不应下载任何文件')
})

test('401/403：不再降级读缓存，直接报认证失败', async () => {
  reset()
  dav.files.set('私有.md', Buffer.from('# 只有登录能看'))
  const mirror = join(nextDir(), 'mirror')
  const backend = new CloudBackend(effectiveFor(dav, { cacheDir: mirror }), { logger: () => {} })
  await backend.search('登录')
  assert.ok(existsSync(join(mirror, '私有.md')))

  // 服务端开始拒绝：用错误的账号重建后端（同一镜像目录 = 同一身份），强制刷新
  dav.state.requirePassword = 'not-the-password'
  const stale = new CloudBackend(effectiveFor(dav, { cacheDir: mirror }), { logger: () => {} })
  await assert.rejects(
    () => stale.search('登录'),
    (error) => error.code === 'CLOUD_AUTH_FAILED',
    '认证失败必须冒泡，不能拿旧镜像冒充新结果',
  )
  dav.state.requirePassword = ''
})

test('认证锁存：probe 的 401 也要锁；改对凭据后 force refresh 能恢复', async () => {
  reset()
  dav.files.set('库内.md', Buffer.from('# 库内'))
  const backend = new CloudBackend(effectiveFor(dav, { cacheDir: join(nextDir(), 'mirror') }), { logger: () => {} })
  await backend.refresh({ force: true })

  dav.state.requirePassword = '另一个密码'
  // probe() 是"体检"，失败时返回 {ok:false, code} 而不是抛 —— 但必须因此锁存。
  const state = await backend.status({ probe: true })
  assert.equal(state.probe?.ok, false)
  assert.equal(state.probe?.code, 'CLOUD_AUTH_FAILED')
  await assert.rejects(
    () => backend.read('库内', { lines: '1' }),
    (error) => error.code === 'CLOUD_AUTH_FAILED',
  )

  // 改对之后：force 是一次显式复验，不能被锁挡住（否则只能重启进程）
  dav.state.requirePassword = ''
  const refreshed = await backend.refresh({ force: true })
  assert.equal(refreshed.ok, true)
  const read = await backend.read('库内', { lines: '1' })
  assert.match(read.content, /# 库内/)
})

test('非 UTF-8 的现有文件不许 append（重编码会把它写坏）', async () => {
  reset()
  dav.files.set('bin.md', Buffer.from([0xff, 0x0a]))
  const backend = new CloudBackend(effectiveFor(dav, { cacheDir: join(nextDir(), 'mirror') }), { logger: () => {} })
  await backend.refresh({ force: true })

  await assert.rejects(
    () => backend.write('bin.md', 'X', { mode: 'append' }),
    (error) => error.code === 'FILE_NOT_UTF8',
  )
  assert.deepEqual([...dav.files.get('bin.md')], [0xff, 0x0a], '远端一个字节都不该变')
})

test('probe 收到 207 但库根条目是 403 → 不解锁（也不假装读到了）', async () => {
  reset()
  dav.files.set('库内.md', Buffer.from('# 库内'))
  const backend = new CloudBackend(effectiveFor(dav, { cacheDir: join(nextDir(), 'mirror') }), { logger: () => {} })
  await backend.refresh({ force: true })

  dav.state.requirePassword = '另一个密码'
  const denied = await backend.status({ probe: true })
  assert.equal(denied.probe?.ok, false)

  // 凭据改回来，但服务端只肯回「207 + 目录 403」：这不是"读到了"，不能解锁
  dav.state.requirePassword = ''
  dav.state.rootStatus = '403 Forbidden'
  const partial = await backend.status({ probe: true })
  assert.equal(partial.probe?.ok, false)
  await assert.rejects(
    () => backend.read('库内', { lines: '1' }),
    (error) => error.code === 'CLOUD_AUTH_FAILED',
  )

  dav.state.rootStatus = '200 OK'
  const ok = await backend.status({ probe: true })
  assert.equal(ok.probe?.ok, true)
})

test('空远端不解锁：强刷出空清单后，旧镜像不再当可信缓存供应', async () => {
  reset()
  dav.files.set('私有笔记.md', Buffer.from('# 只该我看'))
  const backend = new CloudBackend(effectiveFor(dav, { cacheDir: join(nextDir(), 'mirror') }), { logger: () => {} })
  await backend.refresh({ force: true })

  dav.state.requirePassword = '另一个密码'
  await assert.rejects(() => backend.refresh({ force: true }), (error) => error.code === 'CLOUD_AUTH_FAILED')

  // 凭据对了，但库看起来是空的（地址指错/服务端只回目录自身）
  dav.state.requirePassword = ''
  dav.files.clear()
  const result = await backend.refresh({ force: true })
  assert.equal(result.ok, true)
  assert.ok(result.failed.some((item) => item.code === 'MIRROR_REMOTE_EMPTY'))
  await assert.rejects(() => backend.read('私有笔记', { lines: '1' }))
})

test('PUT 已 2xx、回读 403 → CLOUD_WRITE_UNVERIFIED 并提示可能已写入', async () => {
  reset()
  dav.files.set('已存在.md', Buffer.from('old\n'))
  const backend = new CloudBackend(effectiveFor(dav, { cacheDir: join(nextDir(), 'mirror') }), { logger: () => {} })
  await backend.refresh({ force: true })

  dav.state.failGetAfterPut = 1
  await assert.rejects(
    () => backend.write('已存在.md', 'new\n', { mode: 'replace' }),
    (error) =>
      error.code === 'CLOUD_WRITE_UNVERIFIED' &&
      /PUT 已经拿到 2xx/.test(error.message) &&
      /不要盲目重试/.test(error.message),
  )
})

test('另一进程先发布不同身份的快照：迟到的 GET 不会写入已变更归属的目录', { timeout: 10000 }, async () => {
  reset()
  const mirror = join(nextDir(), 'shared')
  const late = new CloudBackend(effectiveFor(dav, { cacheDir: mirror }))
  const other = await startFakeDav()
  const started = Promise.withResolvers(), release = Promise.withResolvers()
  let pending
  try {
    dav.files.set('first.md', Buffer.from('first'))
    other.files.set('second.md', Buffer.from('second'))
    dav.state.onGet = async () => { started.resolve(); await release.promise }
    pending = late.refresh()
    await started.promise
    const code = 'const {CloudBackend}=await import(process.argv[1]);await new CloudBackend(JSON.parse(process.argv[2])).refresh()'
    const args = ['--input-type=module','-e',code,new URL('../lib/cloud.mjs', import.meta.url).href,
      JSON.stringify(effectiveFor(other, { cacheDir: mirror }))]
    await promisify(execFile)(process.execPath, args, { timeout: 5000, windowsHide: true })
    const published = readFileSync(join(mirror,'.dsh-mirror.json'),'utf8')
    release.resolve()
    await assert.rejects(pending, { code: 'MIRROR_IDENTITY_MISMATCH' })
    assert.deepEqual(readdirSync(mirror).sort(), ['.dsh-mirror.json', 'second.md'])
    assert.equal(readFileSync(join(mirror,'.dsh-mirror.json'),'utf8'), published)
    assert.equal(readFileSync(join(mirror,'second.md'),'utf8'), 'second')
  } finally { release.resolve(); await pending?.catch(() => {}); dav.state.onGet = null; await other.close() }
})

test('快照发布失败（清单位置不可写）：恢复本轮新增文件，不推进同步时间', async () => {
  reset()
  dav.files.set('folder/sub/note.md', Buffer.from('sample'))
  const mirror = join(nextDir(), 'mirror')
  mkdirSync(join(mirror, '.dsh-mirror.json'), { recursive: true })
  const b = new CloudBackend(effectiveFor(dav, { cacheDir: mirror }))
  await assert.rejects(() => b.refresh(), err => ['MIRROR_TARGET_INVALID','MIRROR_COMMIT_FAILED'].includes(err.code))
  assert.equal(b.synced, false)
  assert.equal(b.lastSyncAt, 0)
  assert.deepEqual(readdirSync(mirror), ['.dsh-mirror.json'])
})

test('多个下载中有一次认证失效：等待在途 GET 收尾，不发布半份快照', { timeout: 8000 }, async () => {
  reset()
  dav.files.set('before.md', Buffer.from('before'))
  const b = new CloudBackend(effectiveFor(dav, { cacheDir: join(nextDir(), 'mirror') }))
  await b.refresh()
  const manifest = readFileSync(join(b.mirror, '.dsh-mirror.json'), 'utf8')
  dav.files.set('a.md', Buffer.from('a')); dav.files.set('b.md', Buffer.from('b'))
  const inFlight = Promise.withResolvers(), rejected = Promise.withResolvers(), release = Promise.withResolvers()
  try {
    dav.state.onGet = async rel => {
      if (rel === 'a.md') { await inFlight.promise; rejected.resolve(); return 403 }
      if (rel === 'b.md') { inFlight.resolve(); await release.promise }
    }
    const result = b.refresh()
    await rejected.promise
    release.resolve()
    await assert.rejects(result, { code: 'CLOUD_FORBIDDEN' })
    assert.deepEqual(readdirSync(b.mirror).sort(), ['.dsh-mirror.json', 'before.md'])
    assert.equal(readFileSync(join(b.mirror,'.dsh-mirror.json'),'utf8'), manifest)
  } finally { release.resolve(); dav.state.onGet=null }
})

test('Windows 命名冲突：目录与文件的大小写变体均不落盘', { skip: process.platform !== 'win32' }, async () => {
  for (const pair of [['Alpha.md','alpha.md'],['Group/one.md','group/two.md']]) {
    reset()
    for (const p of pair) dav.files.set(p, Buffer.from(p))
    const b = new CloudBackend(effectiveFor(dav, { cacheDir: join(nextDir(), 'mirror') }))
    const gets = dav.state.gets
    await assert.rejects(() => b.refresh(), { code: 'MIRROR_PATH_COLLISION' })
    assert.equal(dav.state.gets, gets)
    assert.deepEqual(readdirSync(b.mirror), [])
  }
})

test('本机状态只计库内普通文件，不遍历外部目录链接', async () => {
  const root = join(nextDir(), 'root'), other = join(nextDir(), 'other')
  mkdirSync(join(root, 'folder'), { recursive: true })
  mkdirSync(other, { recursive: true })
  writeFileSync(join(root,'folder','note.md'),'fixture')
  writeFileSync(join(other,'external.md'),'fixture')
  symlinkSync(other, join(root, 'shortcut'), process.platform === 'win32' ? 'junction' : 'dir')
  const stats = await new LocalBackend({local:{root},publish:{script:''}}).status({probe:true})
  assert.equal(stats.files,1)
  assert.equal(stats.markdownFiles,1)
  assert.equal(stats.writable,true)
  assert.equal(stats.probe.read,true)
  assert.equal(stats.probe.write,null)
  assert.equal(stats.probe.writeTested,false)
  assert.equal(stats.probe.writeAccessHint,stats.writable)
})

test('本机目录计数遇 I/O 失败：报告下界和未知，而非成功读写', async t => {
  const root = join(nextDir(), 'root'), dir = join(root, 'pending')
  mkdirSync(dir, {recursive:true})
  writeFileSync(join(root,'known.md'), 'known')
  const original = fs.opendirSync
  const mock = t.mock.method(fs,'opendirSync', (path,...args) => {
    if (path === dir) throw Object.assign(new Error('synthetic unavailable directory'), {code:'EACCES'})
    return original(path,...args)
  })
  syncBuiltinESMExports()
  try {
    const b = new LocalBackend({local:{root},publish:{script:''}})
    const result = await b.status({probe:true})
    assert.equal(result.files,1)
    assert.equal(result.partial,true)
    assert.equal(result.probe.ok,false)
    assert.equal(result.probe.read,null)
    assert.equal(result.probe.write,null)
    assert.equal(result.probe.writeTested,false)
    const missing = await new LocalBackend({local:{root:join(root,'absent')},publish:{script:''}}).status({probe:true})
    assert.equal(missing.probe.read,false)
    assert.equal(missing.probe.write,null)
    assert.equal(missing.probe.writeAccessHint,null)
  } finally { mock.mock.restore(); syncBuiltinESMExports() }
})
