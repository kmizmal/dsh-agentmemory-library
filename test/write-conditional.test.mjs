/**
 * G3 / G6：条件写与镜像新鲜度。
 *
 * G3：写入必须以「读到的那个版本」为前提（If-Match / If-None-Match）。没有版本信息时
 * 宁可直接拒绝，也不做「先查后写」这种留竞态窗口的覆盖写。
 * G6：没有 ETag 时不能再拿「字节数相同」当「没变」的证据 —— 重新取正文。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { CloudBackend } from '../lib/cloud.mjs'
import { readConfig, resolveEffective } from '../lib/config.mjs'
import { startFakeDav } from './helpers/fake-dav.mjs'

const work = mkdtempSync(join(tmpdir(), 'aml-cond-'))
let counter = 0
const nextMirror = () => join(work, `case-${(counter += 1)}`, 'mirror')

const backendFor = (dav, overrides = {}) => {
  const effective = resolveEffective(
    readConfig({
      mode: 'cloud',
      cloud: {
        url: dav.url,
        username: 'tester',
        password: 'secret',
        cacheDir: nextMirror(),
        refreshTtlMs: 0,
        timeoutMs: 3000,
        retries: 0,
        ...overrides,
      },
    }),
    { env: {}, legacy: null },
  )
  return new CloudBackend(effective, { logger: () => {} })
}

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
  dav.state.puts = 0
  dav.state.gets = 0
  dav.state.propfindStatus = 0
  dav.state.putStatus = 0
  dav.state.failPut = false
  dav.state.requirePassword = ''
  dav.state.renameOnOverwrite = false
  dav.state.stripEtag = false
  dav.state.putChecks = []
}

test('创建：必须发 If-None-Match:*，服务端 412 时按冲突处理而不是覆盖', async () => {
  reset()
  const backend = backendFor(dav, { refreshTtlMs: 60_000 })
  await backend.refresh({ force: true })

  await backend.write('全新.md', '# 新文件', { mode: 'create' })
  assert.equal(dav.state.putChecks.at(-1).ifNoneMatch, '*', '创建必须带 If-None-Match:*')
  assert.equal(dav.files.get('全新.md').toString(), '# 新文件')

  // 竞态的另一半：服务端已经有同名文件（哪怕 PROPFIND 还没列出来），
  // 条件写必须让它 412，而不是把别人刚创建的内容覆盖掉。
  dav.files.set('并发.md', Buffer.from('# 别人的版本'))
  await assert.rejects(
    () => backend.client.put('并发.md', '# 我的版本', { headers: { 'if-none-match': '*' } }),
    (error) => error.code === 'CLOUD_WRITE_CONFLICT',
  )
  assert.equal(dav.files.get('并发.md').toString(), '# 别人的版本')
})

test('覆盖：本地正文已过期 → 在发出 PUT 之前就拒绝，远端新版本一个字都不动', async () => {
  reset()
  dav.files.set('文档.md', Buffer.from('# 第一版'))
  // TTL 拉长，模拟「读完之后、写之前」别人改了远端（否则每次调用都会先刷新）
  const backend = backendFor(dav, { refreshTtlMs: 60_000 })
  await backend.refresh({ force: true })
  const first = await backend.read('文档', { lines: '1' })
  assert.equal(first.totalLines, 1)

  // 别人改了远端：正文与 ETag 都变了
  dav.files.set('文档.md', Buffer.from('# 第二版（别人写的）'))

  await assert.rejects(
    () => backend.write('文档.md', '# 第三版（我写的）', { mode: 'overwrite' }),
    (error) => error.code === 'CLOUD_WRITE_CONFLICT',
  )
  assert.equal(dav.files.get('文档.md').toString(), '# 第二版（别人写的）')
  // 关键：靠「取一次远端正文 + 它自己带的 ETag」在本地拦下，而不是先 PUT 再吃 412。
  // 旧实现只查 ETag 元数据，会把「旧正文 + 新 ETag」发上去 —— 条件写反而帮着覆盖新版本。
  assert.equal(dav.state.putChecks.length, 0, '正文对不上时不允许发出 PUT')
})

test('覆盖：正文一致时带 If-Match，且版本号来自同一次 GET', async () => {
  reset()
  dav.files.set('同步.md', Buffer.from('# 原文'))
  const backend = backendFor(dav, { refreshTtlMs: 60_000 })
  await backend.refresh({ force: true })
  await backend.write('同步.md', '# 改过', { mode: 'overwrite' })
  assert.equal(dav.state.putChecks.length, 1)
  assert.match(dav.state.putChecks[0].ifMatch ?? '', /^"\d+-/, '覆盖写必须带强 ETag')
  assert.equal(dav.state.putChecks[0].ifNoneMatch, '')
})

test('服务端不提供 ETag：拒绝覆盖写（没有安全前提就不动远端）', async () => {
  reset()
  dav.state.stripEtag = true
  dav.files.set('无版本.md', Buffer.from('# 原文'))
  const backend = backendFor(dav)
  await backend.refresh({ force: true })
  assert.equal(backend.remote.get('无版本.md')?.etag ?? '', '')

  const putsBefore = dav.state.puts
  await assert.rejects(
    () => backend.write('无版本.md', '# 新文', { mode: 'overwrite' }),
    (error) => error.code === 'CLOUD_WRITE_NO_VERSION',
  )
  assert.equal(dav.state.puts, putsBefore, '被拒绝的写不应发出 PUT')
  assert.equal(dav.files.get('无版本.md').toString(), '# 原文')
})

test('G6：无 ETag 时字节数相同但内容变了 → 强制刷新能拿到新正文', async () => {
  reset()
  dav.state.stripEtag = true
  dav.files.set('同日志.md', Buffer.from('# 版本 A'))
  const backend = backendFor(dav)
  await backend.refresh({ force: true })
  assert.equal(readFileSync(join(backend.mirror, '同日志.md'), 'utf8'), '# 版本 A')

  // 等长替换：只有内容变了，size 与（秒级）mtime 都可能看不出来
  dav.files.set('同日志.md', Buffer.from('# 版本 B'))
  const got = await backend.read('同日志', { lines: '1' })
  assert.match(got.content, /版本 B/, '不能把「无法判断」当成「已确认未变」')
})

test('G6：远端文件变成空文件时镜像也要跟着变空', async () => {
  reset()
  dav.files.set('会被清空.md', Buffer.from('原来有内容'))
  const backend = backendFor(dav)
  await backend.refresh({ force: true })
  assert.equal(readFileSync(join(backend.mirror, '会被清空.md'), 'utf8'), '原来有内容')

  dav.files.set('会被清空.md', Buffer.from(''))
  await backend.refresh({ force: true })
  assert.equal(readFileSync(join(backend.mirror, '会被清空.md'), 'utf8'), '')
})

test('配置切换：每一级 MKCOL 及条件 PUT 均在开 socket 前过闸', async () => {
  reset()
  const b = backendFor(dav, { refreshTtlMs: 60_000 })
  await b.refresh()
  const old = dav.state.requests.length, guards = []
  await assert.rejects(() => b.write('one/two/note.md', 'note', {
    mode: 'create',
    beforeSend: async ({ method }) => {
      guards.push(method)
      if (guards.length === 2) { await Promise.resolve(); b.retire(); b.retire() }
    },
  }), { code: 'CLOUD_WRITE_CANCELLED' })
  assert.deepEqual(guards, ['MKCOL', 'MKCOL'])
  assert.deepEqual(dav.state.requests.slice(old).filter(v => /^(?:MKCOL|PUT) /.test(v)), ['MKCOL /dav/one'])
  const after = dav.state.requests.length
  await assert.rejects(() => b.write('other.md', 'other'), { code: 'CLOUD_WRITE_CANCELLED' })
  assert.equal(dav.state.requests.length, after)
})

test('替换：异步发前检查取消后，远端正文及镜像不变', async () => {
  reset()
  dav.files.set('replace.md', Buffer.from('old'))
  const b = backendFor(dav, { refreshTtlMs: 60_000 })
  await b.refresh()
  await assert.rejects(() => b.replace('replace.md', {
    oldString: 'old', newString: 'new',
    beforeSend: () => Promise.resolve().then(() => b.retire()),
  }), { code: 'CLOUD_WRITE_CANCELLED' })
  assert.equal(dav.state.puts, 0)
  assert.equal(dav.files.get('replace.md').toString(), 'old')
  assert.equal(readFileSync(join(b.mirror, 'replace.md'), 'utf8'), 'old')
})

test('PUT 已获 2xx 后退役：只提交一次，明确报告远端成功、本机缓存未更新', async () => {
  reset()
  const b = backendFor(dav, { refreshTtlMs: 60_000 })
  await b.refresh()
  try {
    dav.state.onGet = () => { if (dav.state.puts) b.retire() }
    const result = await b.write('accepted.md', 'accepted', { mode: 'create' })
    assert.equal(result.remote.verified, true)
    assert.equal(result.warning.code, 'CLOUD_WRITE_CACHE_NOT_UPDATED')
    assert.equal(dav.state.puts, 1)
    assert.equal(dav.files.get('accepted.md').toString(), 'accepted')
  } finally { dav.state.onGet = null }
})

const goodManagedNote = (body = '# 标题\n正文\n') =>
  `---\nsummary: 合规\ndate: 2026-01-01\ntags: [测试]\n---\n\n${body}`

test('invalidNoMutation：受管目录非法头在条件 PUT 前拒绝，远端与镜像不变', async () => {
  reset()
  const backend = backendFor(dav, { refreshTtlMs: 60_000 })
  await backend.refresh({ force: true })
  const mirrorFile = join(backend.mirror, '主题', '坏.md')

  await assert.rejects(
    () => backend.write('主题/坏.md', '---\nsummary: 缺日期与标签\n---\n\n正文', { mode: 'overwrite' }),
    (error) => {
      assert.equal(error.code, 'INVALID_FRONTMATTER')
      assert.ok(error.issues.some((i) => i.code === 'MISSING_DATE' && i.field === 'date'))
      assert.ok(!JSON.stringify(error).includes('正文'), '诊断不回显正文')
      return true
    },
  )
  assert.equal(dav.state.puts, 0, '非法输入不发出 PUT')
  assert.equal(dav.state.putChecks.length, 0)
  assert.equal(dav.files.has('主题/坏.md'), false)
  assert.equal(existsSync(mirrorFile), false)
})

test('deniedStillDenied：create 拒绝覆盖仍报 FILE_EXISTS，不被格式校验抢先改写', async () => {
  reset()
  const good = goodManagedNote()
  dav.files.set('主题/合规.md', Buffer.from(good))
  const backend = backendFor(dav, { refreshTtlMs: 60_000 })
  await backend.refresh({ force: true })
  const before = dav.state.puts

  await assert.rejects(
    () => backend.write('主题/合规.md', '# 无头内容', { mode: 'create' }),
    (error) => error.code === 'FILE_EXISTS',
  )
  assert.equal(dav.state.puts, before)
  assert.equal(dav.files.get('主题/合规.md').toString('utf8'), good)
})

test('conflictStillConflict：受管目录远端陈旧基线仍报 CLOUD_WRITE_CONFLICT 且不发 PUT', async () => {
  reset()
  const good = goodManagedNote()
  const remoteV2 = goodManagedNote('# 标题\n远端新版\n')
  dav.files.set('主题/合规.md', Buffer.from(good))
  const backend = backendFor(dav, { refreshTtlMs: 60_000 })
  await backend.refresh({ force: true })
  await backend.read('主题/合规.md', { lines: '1' })
  dav.files.set('主题/合规.md', Buffer.from(remoteV2))

  await assert.rejects(
    () => backend.write('主题/合规.md', goodManagedNote('# 标题\n我的新版\n'), { mode: 'overwrite' }),
    (error) => error.code === 'CLOUD_WRITE_CONFLICT',
  )
  assert.equal(dav.state.putChecks.length, 0, '冲突在发出 PUT 前拦下')
  assert.equal(dav.files.get('主题/合规.md').toString('utf8'), remoteV2)
})
