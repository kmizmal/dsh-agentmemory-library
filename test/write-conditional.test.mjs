/**
 * G3 / G6：条件写与镜像新鲜度。
 *
 * G3：写入必须以「读到的那个版本」为前提（If-Match / If-None-Match）。没有版本信息时
 * 宁可直接拒绝，也不做「先查后写」这种留竞态窗口的覆盖写。
 * G6：没有 ETag 时不能再拿「字节数相同」当「没变」的证据 —— 重新取正文。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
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

test('覆盖：基于过期版本写入 → 412 冲突，远端原文保持', async () => {
  reset()
  dav.files.set('文档.md', Buffer.from('# 第一版'))
  // TTL 拉长，模拟「读完之后、写之前」别人改了远端（否则每次调用都会先刷新）
  const backend = backendFor(dav, { refreshTtlMs: 60_000 })
  await backend.refresh({ force: true })
  const first = await backend.read('文档', { lines: '1' })
  assert.equal(first.totalLines, 1)

  // 别人改了远端，但我们的清单还是旧 ETag
  dav.files.set('文档.md', Buffer.from('# 第二版（别人写的）'))

  await assert.rejects(
    () => backend.write('文档.md', '# 第三版（我写的）', { mode: 'overwrite' }),
    (error) => error.code === 'CLOUD_WRITE_CONFLICT',
  )
  assert.equal(dav.files.get('文档.md').toString(), '# 第二版（别人写的）')
  assert.ok(dav.state.putChecks.length >= 1)
  assert.match(dav.state.putChecks.at(-1).ifMatch ?? '', /^"\d+-/, '覆盖写必须带上我们已知的那个版本号')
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
