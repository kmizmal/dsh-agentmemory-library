import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { CloudBackend } from '../lib/cloud.mjs'
import { readConfig, resolveEffective } from '../lib/config.mjs'
import { startFakeDav } from './helpers/fake-dav.mjs'

const work = mkdtempSync(join(tmpdir(), 'aml-version-'))
let dav
before(async () => {
  dav = await startFakeDav()
})
after(async () => {
  await dav.close()
  rmSync(work, { recursive: true, force: true })
})

let caseNo = 0
const nextMirror = () => join(work, `mirror-${(caseNo += 1)}`)

function backendFor(dav, mirror) {
  const effective = resolveEffective(
    readConfig({
      mode: 'cloud',
      cloud: {
        url: dav.url,
        username: 'tester',
        password: 'secret',
        cacheDir: mirror,
        refreshTtlMs: 60_000,
        timeoutMs: 3000,
        retries: 0,
      },
    }),
    { env: {}, legacy: null },
  )
  return new CloudBackend(effective, { logger: () => {} })
}

test('PUT 响应不带 ETag：写完自己现查版本，连续覆盖写不会被误拒', async () => {
  const mirror = nextMirror()
  dav.state.stripPutEtag = true
  try {
    const backend = backendFor(dav, mirror)
    await backend.list('')

    const first = await backend.write('连续.md', '# 第一版\n', { mode: 'create' })
    assert.equal(first.changed, true)

    // 第二次覆盖：清单里没有可用的 PUT ETag，必须靠现查 PROPFIND 补上
    const second = await backend.write('连续.md', '# 第二版\n', { mode: 'overwrite' })
    assert.equal(second.changed, true)
    assert.equal(dav.files.get('连续.md').toString(), '# 第二版\n')
    assert.match(String(dav.state.putChecks.at(-1).ifMatch ?? ''), /^"\d+-/, '第二次覆盖仍要带 If-Match')

    const third = await backend.write('连续.md', '# 第三版\n', { mode: 'overwrite' })
    assert.equal(third.changed, true)
    assert.equal(dav.files.get('连续.md').toString(), '# 第三版\n')
  } finally {
    dav.state.stripPutEtag = false
  }
})

test('replace 同样在缺版本时现查，不会退化成无条件的整篇覆盖', async () => {
  const mirror = nextMirror()
  dav.state.stripPutEtag = true
  try {
    const backend = backendFor(dav, mirror)
    dav.files.set('替换.md', Buffer.from('# 标题\n\n旧句子\n'))
    await backend.list('')

    const once = await backend.replace('替换.md', { oldString: '旧句子', newString: '新句子' })
    assert.equal(once.changed, true)
    const twice = await backend.replace('替换.md', { oldString: '新句子', newString: '再改一次' })
    assert.equal(twice.changed, true)
    assert.equal(dav.files.get('替换.md').toString(), '# 标题\n\n再改一次\n')
    assert.match(String(dav.state.putChecks.at(-1).ifMatch ?? ''), /^"\d+-/)
  } finally {
    dav.state.stripPutEtag = false
  }
})

test('枚举与 GET 版本不同时只发布同次 GET 版本；无 GET ETag 必须重新下载', async () => {
  dav.files.clear()
  dav.files.set('v.md', Buffer.from('cached'))
  const mirror = nextMirror(), b = backendFor(dav, mirror)
  const meta = () => JSON.parse(readFileSync(join(mirror, '.dsh-mirror.json'), 'utf8')).files['v.md']
  try {
    dav.state.getEtagOverride = '"get-only"'
    await b.refresh()
    assert.equal(meta().etag, '"get-only"')
    dav.state.stripGetEtag = true
    let before = dav.state.gets
    await b.refresh()
    assert.ok(dav.state.gets > before)
    assert.equal(meta().etag, '')
    before = dav.state.gets
    await b.refresh()
    assert.ok(dav.state.gets > before)
    assert.equal(meta().etag, '')
  } finally { dav.state.getEtagOverride = null; dav.state.stripGetEtag = false }
})
