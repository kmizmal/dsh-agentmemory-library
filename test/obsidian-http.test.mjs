/**
 * Obsidian 只读传输层的契约测试：出站原点绑定、严格 TLS、作用域响应、
 * 目录 404 两义、流式预算、伪造响应拒绝、错误净化（令牌零泄露）。
 *
 * 命名里带计划点名的断言名（rejectsUnboundOriginBeforeSocket 等）。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { LibraryError } from '../lib/paths.mjs'
import {
  ALLOW_HTTP_ENV,
  EXCLUSIVE_SCOPE_ENV,
  TOKEN_ENV,
  TOKEN_ORIGIN_ENV,
  normalizeObsidianOrigin,
  resolveObsidianConfig,
  validateVaultRelative,
} from '../lib/obsidian-config.mjs'
import { OBSIDIAN_LIMITS, ObsidianBudget, ObsidianClient, normalizeObsidianError } from '../lib/obsidian-http.mjs'
import { startFakeObsidian } from './fixtures/obsidian.mjs'

const TOKEN = 'test-token'
const FOLDER_SEGMENTS = ['AgentMemory']

const stdFiles = () =>
  new Map([
    ['AgentMemory/主题/a.md', '# A\n第一行内容'],
    ['AgentMemory/主题/b.md', '# B'],
    ['AgentMemory/经验库/linux.md', '# Linux'],
    ['AgentMemory/_索引.md', '# 索引'],
  ])

const makeFixture = (files = stdFiles()) => startFakeObsidian({ token: TOKEN, files })

// 明文 http fixture 模拟的是「操作者已显式开启 AGENTMEMORY_OBSIDIAN_ALLOW_HTTP=1」的部署
const clientFor = (fx, overrides = {}) =>
  new ObsidianClient({
    origin: fx.origin,
    folderSegments: FOLDER_SEGMENTS,
    token: TOKEN,
    timeoutMs: 3000,
    allowHttp: true,
    ...overrides,
  })

/** 失败场景通用断言：错误消息/可序列化字段/cause 里都不得出现令牌。 */
const assertNoSecret = (error, secret, label) => {
  const blob = [error?.message ?? '', JSON.stringify({ ...error }), String(error?.cause ?? '')].join('\n')
  assert.ok(!blob.includes(secret), `${label}：错误输出泄漏了凭据`)
}

const codeIs = (code) => (error) => error.code === code

test('rejectsUnboundOriginBeforeSocket：原点未绑定/令牌缺失 → socket 前拒绝，服务器收到 0 请求', async () => {
  const fx = await makeFixture()
  try {
    // tokenOrigin 与配置 origin 不一致：构造可用（测试注入场景），发请求必须被拒
    const mismatched = new ObsidianClient({
      origin: fx.origin,
      folderSegments: FOLDER_SEGMENTS,
      token: TOKEN,
      timeoutMs: 3000,
      allowHttp: true,
      tokenOrigin: 'https://127.0.0.1:27123',
    })
    for (const call of [
      () => mismatched.getStatus(),
      () => mismatched.listDir([]),
      () => mismatched.readNote(['主题', 'a.md']),
    ]) {
      await assert.rejects(call, codeIs('OBSIDIAN_ORIGIN_MISMATCH'))
    }

    // 令牌缺失：同样一个请求都不发
    const noToken = new ObsidianClient({
      origin: fx.origin,
      folderSegments: FOLDER_SEGMENTS,
      token: '',
      timeoutMs: 3000,
      allowHttp: true,
    })
    for (const call of [() => noToken.getStatus(), () => noToken.listDir([]), () => noToken.readNote(['主题', 'a.md'])]) {
      await assert.rejects(call, (error) => {
        assert.equal(error.code, 'OBSIDIAN_TOKEN_MISSING')
        assertNoSecret(error, TOKEN, 'token missing')
        return true
      })
    }
    assert.equal(fx.state.requests.length, 0, '发送前拒绝：服务器必须收到 0 个请求')
  } finally {
    await fx.close()
  }
})

test('请求路径和目录返回条目都拒绝 Windows 禁用名，且不访问违规路径', async (t) => {
  const fx = await makeFixture()
  t.after(() => fx.close())
  const client = clientFor(fx)
  for (const name of ['a:b.md', 'a?.md', 'a<.md', 'CON.md', 'COM¹.md', 'AUX .md', 'a%253Ab.md', 'a%20', '\ud800.md']) {
    assert.throws(() => validateVaultRelative(`主题/${name}`), codeIs('OBSIDIAN_BAD_PATH'), name)
    await assert.rejects(() => client.readNote(['主题', name]), codeIs('OBSIDIAN_BAD_PATH'), name)
  }
  assert.equal(fx.state.requests.length, 0)
  fx.state.forgeEntries = ['NUL.md']
  await assert.rejects(() => client.listDir([]), codeIs('OBSIDIAN_RESPONSE_INVALID'))
  assert.equal(fx.state.requests.length, 1)
})

test('REST 客户端在 URL 解析前拒绝点段与空作用域', async (t) => {
  const fx = await makeFixture()
  t.after(() => fx.close())
  await assert.rejects(() => clientFor(fx).listDir(['..']), codeIs('OBSIDIAN_BAD_PATH'))
  await assert.rejects(() => clientFor(fx, { folderSegments: [] }).listDir([]), codeIs('OBSIDIAN_BAD_PATH'))
  assert.equal(fx.state.requests.length, 0)
})

test('拒绝错误 MIME 或 URL 中的 userinfo，且不反射原始值', async (t) => {
  const fx = await makeFixture()
  t.after(() => fx.close())
  fx.state.contentTypeOverride = TOKEN
  const client = clientFor(fx)
  for (const call of [() => client.getStatus(), () => client.readNote(['主题', 'a.md'])]) {
    await assert.rejects(call, (error) => {
      assert.equal(error.code, 'OBSIDIAN_RESPONSE_INVALID')
      assertNoSecret(error, TOKEN, 'unexpected content-type')
      return true
    })
  }
  fx.state.contentTypeOverride = null
  fx.state.encodingOverride = TOKEN
  await assert.rejects(() => client.readNote(['主题', 'a.md']), (error) => {
    assert.equal(error.code, 'OBSIDIAN_RESPONSE_INVALID')
    assertNoSecret(error, TOKEN, 'unexpected content-encoding')
    return true
  })
  fx.state.encodingOverride = null
  fx.state.forgeEntries = [`../${TOKEN}.md`]
  await assert.rejects(() => client.listDir([]), (error) => {
    assert.equal(error.code, 'OBSIDIAN_RESPONSE_INVALID')
    assertNoSecret(error, TOKEN, 'unexpected directory entry')
    return true
  })
  assert.throws(() => normalizeObsidianOrigin(`https://user:${TOKEN}@127.0.0.1`), (error) => {
    assert.equal(error.code, 'OBSIDIAN_CONFIG_INVALID')
    assertNoSecret(error, TOKEN, 'rejected URL')
    return true
  })
})

test('strictTlsNoDowngrade：自签证书 → TLS_ERROR，绝不降级明文 http', async () => {
  const tlsFx = await startFakeObsidian({ token: TOKEN, https: true, files: stdFiles() })
  const plainFx = await makeFixture(new Map())
  try {
    const strict = new ObsidianClient({ origin: tlsFx.origin, folderSegments: FOLDER_SEGMENTS, token: TOKEN, timeoutMs: 5000 })
    await assert.rejects(() => strict.getStatus(), (error) => {
      assert.equal(error.code, 'OBSIDIAN_TLS_ERROR')
      assertNoSecret(error, TOKEN, 'tls')
      return true
    })
    assert.equal(tlsFx.state.requests.length, 0, 'TLS 握手失败：服务端没收到完整请求')
    assert.equal(plainFx.state.requests.length, 0, 'TLS 失败后不得有任何明文 http 请求（不降级）')

    // https 客户端连一个 http 端口：连接失败，且不是「降级成功」
    const wrongProto = new ObsidianClient({
      origin: plainFx.origin.replace(/^http:/, 'https:'),
      folderSegments: FOLDER_SEGMENTS,
      token: TOKEN,
      timeoutMs: 5000,
    })
    await assert.rejects(() => wrongProto.getStatus(), (error) => {
      assert.ok(error instanceof LibraryError)
      assert.notEqual(error.code, 'OBSIDIAN_AUTH_FAILED')
      assert.notEqual(error.code, 'OBSIDIAN_RESPONSE_INVALID')
      assertNoSecret(error, TOKEN, 'proto mismatch')
      return true
    })
    assert.equal(plainFx.state.requests.length, 0, '明文端口没收到任何完整请求')
  } finally {
    await tlsFx.close()
    await plainFx.close()
  }
})

test('scopedResponseOnly：文档目标回退 / 路径不符一律 TARGET_MISMATCH，不给正文', async () => {
  const files = stdFiles()
  files.set('AgentMemory/主题/a.md', '# 回退祖先正文 SECRET-FALLBACK-CONTENT')
  const fx = await makeFixture(files)
  try {
    const client = clientFor(fx)
    // 请求不存在的深层路径 → 上游 200 回退到祖先 a.md（带 Content-Location）
    await assert.rejects(() => client.readNote(['主题', 'a.md', '幽灵.md']), (error) => {
      assert.equal(error.code, 'OBSIDIAN_TARGET_MISMATCH')
      assertNoSecret(error, 'SECRET-FALLBACK-CONTENT', 'fallback content')
      assertNoSecret(error, TOKEN, 'fallback token')
      return true
    })
    // note JSON 的实际 path 与请求不一致
    fx.state.lieAboutPath = true
    await assert.rejects(() => client.readNote(['主题', 'b.md']), codeIs('OBSIDIAN_TARGET_MISMATCH'))
    fx.state.lieAboutPath = false
    // 对照组：正常读取成功
    const note = await client.readNote(['主题', 'b.md'])
    assert.equal(note.path, '主题/b.md')
    assert.equal(note.content, '# B')
  } finally {
    await fx.close()
  }
})

test('emptyAndMissingDirectory：目录不存在与「存在但没有已索引后代」都 → DIR_UNDETERMINED', async () => {
  const fx = await makeFixture()
  try {
    const client = clientFor(fx)
    // 不存在的目录 → 404
    await assert.rejects(() => client.listDir(['不存在目录']), (error) => {
      assert.equal(error.code, 'OBSIDIAN_DIR_UNDETERMINED')
      assert.match(error.message, /无法区分/)
      return true
    })
    // 存在但上游拒绝列举（emptyDirMode 强制 404）→ 同样的错误
    fx.state.emptyDirMode = true
    await assert.rejects(() => client.listDir([]), codeIs('OBSIDIAN_DIR_UNDETERMINED'))
    fx.state.emptyDirMode = false
    // 对照组：正常列举（直接子项，目录去尾斜杠，已排序）
    const entries = await client.listDir([])
    assert.deepEqual(entries, [
      { name: '_索引.md', kind: 'file' },
      { name: '主题', kind: 'dir' },
      { name: '经验库', kind: 'dir' },
    ])
    const nested = await client.listDir(['主题'])
    assert.deepEqual(nested, [
      { name: 'a.md', kind: 'file' },
      { name: 'b.md', kind: 'file' },
    ])
  } finally {
    await fx.close()
  }
})

test('rejectsChunkedOversize：流式中止，不依赖 Content-Length', async () => {
  const fx = await makeFixture()
  try {
    fx.state.chunkedOversize = true // fixture 不设 Content-Length，chunked 逐块发 >2MiB
    const client = clientFor(fx)
    const budget = new ObsidianBudget({ timeoutMs: 8000 })
    const started = Date.now()
    await assert.rejects(() => client.readNote(['主题', 'a.md'], budget), (error) => {
      assert.equal(error.code, 'OBSIDIAN_BUDGET_EXCEEDED')
      assert.match(error.message, /响应|字节/)
      return true
    })
    assert.ok(Date.now() - started < 5000, '流式中止必须及时')
    assert.ok(budget.bytes > 0, '已收到的字节要真实计入预算')
    assert.ok(budget.bytes <= OBSIDIAN_LIMITS.maxResponseBytes + 128 * 1024, '超限即刻中止，不会整收')
  } finally {
    await fx.close()
  }
})

test('3xx 与非 identity 编码一律 RESPONSE_INVALID，绝不跟随/解压', async () => {
  const fx = await makeFixture()
  try {
    const client = clientFor(fx)
    fx.state.redirectMode = 302
    await assert.rejects(() => client.listDir([]), codeIs('OBSIDIAN_RESPONSE_INVALID'))
    assert.equal(fx.state.requests.length, 1, '302 不得被跟随')
    fx.state.redirectMode = 0

    fx.state.encodingOverride = 'gzip'
    await assert.rejects(() => client.readNote(['主题', 'a.md']), codeIs('OBSIDIAN_RESPONSE_INVALID'))
    fx.state.encodingOverride = null
    assert.equal(fx.state.requests.length, 2)
  } finally {
    await fx.close()
  }
})

test('getStatus 校验服务身份与版本，200 携带 authenticated:false 也报认证失败', async () => {
  const fx = await makeFixture()
  try {
    const client = clientFor(fx)
    for (const mode of ['missingSelf', 'missingVersions', 'wrongManifest', 'notOk', 'notJson']) {
      fx.state.badJsonMode = mode
      await assert.rejects(() => client.getStatus(), (error) => {
        assert.equal(error.code, 'OBSIDIAN_RESPONSE_INVALID', mode)
        assertNoSecret(error, TOKEN, mode)
        return true
      })
    }
    fx.state.badJsonMode = 'unauthenticated'
    await assert.rejects(() => client.getStatus(), (error) => {
      assert.equal(error.code, 'OBSIDIAN_AUTH_FAILED')
      assertNoSecret(error, TOKEN, '200 unauthenticated')
      return true
    })
    fx.state.badJsonMode = null
    const status = await client.getStatus()
    assert.equal(status.status, 'OK')
    assert.equal(status.authenticated, true)
    assert.equal(status.versions.self, '5.6.0')
  } finally {
    await fx.close()
  }
})

test('listDir 伪造条目与坏结构 → RESPONSE_INVALID，不跟随', async () => {
  const fx = await makeFixture()
  try {
    const client = clientFor(fx)
    fx.state.forgeEntries = ['../x.md', '/abs.md', '.hidden.md']
    await assert.rejects(() => client.listDir([]), (error) => {
      assert.equal(error.code, 'OBSIDIAN_RESPONSE_INVALID')
      return true
    })
    fx.state.forgeEntries = []
    fx.state.badJsonMode = 'badListShape'
    await assert.rejects(() => client.listDir([]), codeIs('OBSIDIAN_RESPONSE_INVALID'))
    fx.state.badJsonMode = null
  } finally {
    await fx.close()
  }
})

test('readNote 要求恰好的 note MIME 与完整结构', async () => {
  const fx = await makeFixture()
  try {
    const client = clientFor(fx)
    fx.state.contentTypeOverride = 'application/json'
    await assert.rejects(() => client.readNote(['主题', 'a.md']), (error) => {
      assert.equal(error.code, 'OBSIDIAN_RESPONSE_INVALID')
      assertNoSecret(error, TOKEN, 'mime')
      return true
    })
    fx.state.contentTypeOverride = null
    for (const mode of ['noteNoPath', 'noteNoContent', 'noteNoStat', 'noteBadStat']) {
      fx.state.badJsonMode = mode
      await assert.rejects(() => client.readNote(['主题', 'a.md']), (error) => {
        assert.equal(error.code, 'OBSIDIAN_RESPONSE_INVALID', mode)
        return true
      })
    }
    fx.state.badJsonMode = null
  } finally {
    await fx.close()
  }
})

test('401 → AUTH_FAILED；错误消息与对象不泄露令牌', async () => {
  const fx = await makeFixture()
  try {
    const client = clientFor(fx)
    fx.state.failAuth = true
    await assert.rejects(() => client.getStatus(), (error) => {
      assert.equal(error.code, 'OBSIDIAN_AUTH_FAILED')
      assert.equal(error.status, 401)
      assertNoSecret(error, TOKEN, 'auth failed')
      return true
    })
    // 错令牌同样 401
    const wrong = new ObsidianClient({
      origin: fx.origin,
      folderSegments: FOLDER_SEGMENTS,
      token: 'wrong-token',
      timeoutMs: 3000,
      allowHttp: true,
    })
    await assert.rejects(() => wrong.listDir([]), codeIs('OBSIDIAN_AUTH_FAILED'))
  } finally {
    await fx.close()
  }
})

test('readNote 按原始路径核对笔记，不二次解码或接受编码别名', async (t) => {
  const files = stdFiles()
  files.set('AgentMemory/主题/a%20b.md', '# 字面百分号')
  const fx = await makeFixture(files)
  t.after(() => fx.close())
  const client = clientFor(fx)
  const note = await client.readNote(['主题', 'a%20b.md'])
  assert.equal(note.path, '主题/a%20b.md')
  assert.equal(note.content, '# 字面百分号')
  fx.state.badJsonMode = 'noteEncodedPath'
  await assert.rejects(() => client.readNote(['主题', 'a.md']), codeIs('OBSIDIAN_TARGET_MISMATCH'))
})

test('readNote 返回已校验的响应体内容版本（ETag 形态），HTTP ETag 不参与', async () => {
  const fx = await makeFixture()
  try {
    const client = clientFor(fx)
    const note = await client.readNote(['主题', 'a.md'])
    assert.equal(note.path, '主题/a.md')
    assert.equal(note.content, '# A\n第一行内容')
    assert.equal(note.stat.mtime, 1_700_000_500_000)
    assert.equal(note.stat.size, Buffer.byteLength('# A\n第一行内容'))
    assert.match(note.version, /^"[0-9a-f]{6}"$/)
    fx.state.badJsonMode = 'noteWrongVersion'
    assert.equal((await client.readNote(['主题', 'a.md'])).version, null)
  } finally {
    await fx.close()
  }
})

test('ObsidianBudget：请求/响应字节/目录/笔记/并发各维度独立触顶', () => {
  const requests = new ObsidianBudget({ timeoutMs: 5000, maxRequests: 2 })
  requests.chargeRequest()
  requests.chargeRequest()
  assert.throws(() => requests.chargeRequest(), (e) => e.code === 'OBSIDIAN_BUDGET_EXCEEDED' && /请求/.test(e.message))

  const bytes = new ObsidianBudget({ timeoutMs: 5000, maxTotalBytes: 100 })
  bytes.chargeResponse(60)
  bytes.chargeResponse(40)
  assert.throws(() => bytes.chargeResponse(1), (e) => e.code === 'OBSIDIAN_BUDGET_EXCEEDED' && /字节/.test(e.message))

  const dirs = new ObsidianBudget({ timeoutMs: 5000, maxDirs: 2 })
  dirs.chargeDir()
  dirs.chargeDir()
  assert.throws(() => dirs.chargeDir(), (e) => e.code === 'OBSIDIAN_BUDGET_EXCEEDED' && /目录/.test(e.message))

  const notes = new ObsidianBudget({ timeoutMs: 5000, maxNotes: 2 })
  notes.chargeNote()
  notes.chargeNote()
  assert.throws(() => notes.chargeNote(), (e) => e.code === 'OBSIDIAN_BUDGET_EXCEEDED' && /笔记/.test(e.message))

  const concurrency = new ObsidianBudget({ timeoutMs: 5000 })
  concurrency.chargeConcurrency(OBSIDIAN_LIMITS.maxConcurrency)
  assert.throws(
    () => concurrency.chargeConcurrency(OBSIDIAN_LIMITS.maxConcurrency + 1),
    (e) => e.code === 'OBSIDIAN_BUDGET_EXCEEDED' && /并发/.test(e.message),
  )
})

test('ObsidianBudget：截止时间到点 → OBSIDIAN_TIMEOUT（时限覆盖整个网络操作）', async () => {
  const expired = new ObsidianBudget({ timeoutMs: 40 })
  assert.ok(expired.remainingMs() > 0)
  await new Promise((r) => setTimeout(r, 80))
  assert.equal(expired.remainingMs(), 0)
  assert.throws(() => expired.chargeRequest(), codeIs('OBSIDIAN_TIMEOUT'))
  assert.throws(() => expired.chargeNote(), codeIs('OBSIDIAN_TIMEOUT'))

  // 慢服务 + 短预算：socket 超时取预算剩余时间，而不是 client.timeoutMs
  const fx = await makeFixture()
  try {
    fx.state.delayMs = 400
    const client = clientFor(fx, { timeoutMs: 10_000 })
    const budget = new ObsidianBudget({ timeoutMs: 150 })
    const started = Date.now()
    await assert.rejects(() => client.getStatus(budget), (error) => {
      assert.equal(error.code, 'OBSIDIAN_TIMEOUT')
      assertNoSecret(error, TOKEN, 'budget timeout')
      return true
    })
    assert.ok(Date.now() - started < 2000, '预算时限必须真实生效')
  } finally {
    await fx.close()
  }
})

test('预算统计真实：fixture 请求计数/响应字节与 budget 计数一致', async () => {
  const fx = await makeFixture()
  try {
    const client = clientFor(fx)
    const budget = new ObsidianBudget({ timeoutMs: 5000 })
    await client.getStatus(budget)
    await client.listDir([], budget)
    await client.readNote(['主题', 'a.md'], budget)
    assert.equal(budget.requests, fx.state.requests.length, 'fixture 收到的请求数 = budget 计数')
    const fixtureBytes = fx.state.requests.reduce((sum, entry) => sum + entry.respBytes, 0)
    assert.equal(budget.bytes, fixtureBytes, 'budget.bytes = 实际收到的响应体字节')

    // 从已测的笔记 JSON 大小取上限，不依赖夹具字段或 token 的固定长度。
    const noteBytes = fx.state.requests.at(-1).respBytes
    const small = new ObsidianBudget({ timeoutMs: 5000, maxResponseBytes: noteBytes - 1 })
    await assert.rejects(() => client.readNote(['主题', 'a.md'], small), codeIs('OBSIDIAN_BUDGET_EXCEEDED'))
    assert.equal(small.requests, 1, '被中止的请求也真实计入请求计数')
    assert.equal(fx.state.requests.length, budget.requests + 1)
  } finally {
    await fx.close()
  }
})

test('normalizeObsidianOrigin：只认字面回环 + 默认端口补全为显式', () => {
  assert.equal(normalizeObsidianOrigin('https://127.0.0.1:27124'), 'https://127.0.0.1:27124')
  assert.equal(normalizeObsidianOrigin('https://127.0.0.1'), 'https://127.0.0.1:443')
  assert.equal(normalizeObsidianOrigin('https://[::1]:27124'), 'https://[::1]:27124')
  assert.equal(normalizeObsidianOrigin('https://[::1]'), 'https://[::1]:443')
  assert.equal(normalizeObsidianOrigin('https://127.0.0.1:27124/'), 'https://127.0.0.1:27124')
  assert.equal(normalizeObsidianOrigin('HTTPS://127.0.0.1'), 'https://127.0.0.1:443')
  assert.equal(normalizeObsidianOrigin('http://127.0.0.1:27124', { allowHttp: true }), 'http://127.0.0.1:27124')
  assert.equal(normalizeObsidianOrigin('http://127.0.0.1', { allowHttp: true }), 'http://127.0.0.1:80')

  const rejects = (value, opts = {}, code = 'OBSIDIAN_CONFIG_INVALID') =>
    assert.throws(() => normalizeObsidianOrigin(value, opts), (error) => {
      assert.equal(error.code, code, `${String(value)} 应该抛 ${code}，实际 ${error.code}`)
      return true
    })
  rejects('https://localhost:27124')
  rejects('localhost:27124')
  rejects('https://example.com')
  rejects('https://0.0.0.0')
  rejects('https://127.0.0.2')
  rejects('https://127.1')
  rejects('https://::1') // 缺方括号的 ::1
  rejects('https://user@127.0.0.1')
  rejects('https://user:pass@127.0.0.1')
  rejects('https://127.0.0.1/vault')
  rejects('https://127.0.0.1/?a=1')
  rejects('https://127.0.0.1/#frag')
  rejects('ftp://127.0.0.1')
  rejects('not a url')
  rejects('')
  rejects(null)
  rejects(42)
  rejects('http://127.0.0.1:80', {}, 'OBSIDIAN_HTTP_FORBIDDEN')
  rejects('http://[::1]', {}, 'OBSIDIAN_HTTP_FORBIDDEN')
})

test('validateVaultRelative：段校验矩阵（中文/空格合法，转义穿越与保留名拒绝）', () => {
  assert.deepEqual(validateVaultRelative('主题/a b.md'), ['主题', 'a b.md'])
  assert.deepEqual(validateVaultRelative('中文 目录/嵌套 层/笔记.md'), ['中文 目录', '嵌套 层', '笔记.md'])
  assert.deepEqual(validateVaultRelative('a.md'), ['a.md'])
  assert.deepEqual(validateVaultRelative('', { allowEmpty: true }), [])
  assert.deepEqual(validateVaultRelative('note%20name.md'), ['note%20name.md']) // 解码后是合法名
  assert.deepEqual(validateVaultRelative('主题/笔记.MD', { markdown: true }), ['主题', '笔记.MD'])

  const rejects = (value, opts = {}) =>
    assert.throws(() => validateVaultRelative(value, opts), (error) => {
      assert.equal(error.code, 'OBSIDIAN_BAD_PATH', `${String(value)} 应该抛 OBSIDIAN_BAD_PATH，实际 ${error.code}`)
      assert.ok(error.message.length > 0)
      return true
    })
  rejects(null)
  rejects(42)
  rejects('')
  rejects('/abs/path')
  rejects('\\abs')
  rejects('C:\\x')
  rejects('C:/x')
  rejects('c:/x')
  rejects('a\\b')
  rejects('a\0b')
  rejects('a//b')
  rejects('a/./b')
  rejects('a/../b')
  rejects('.')
  rejects('..')
  rejects('a/.hidden')
  rejects('.hidden')
  rejects('a/x.')
  rejects('a/x ')
  rejects('a/CON')
  rejects('a/con')
  rejects('PRN')
  rejects('AUX')
  rejects('NUL')
  rejects('com1')
  rejects('COM9')
  rejects('lpt1')
  rejects('LPT9')
  rejects('%2F')
  rejects('a%2Fb')
  rejects('%2E%2E')
  rejects('%2E')
  rejects('%252F')
  rejects('a%00b')
  rejects('主题/100%.md') // 无法解码的转义一律拒绝
  rejects('主题/笔记', { markdown: true })
  rejects('主题/笔记.txt', { markdown: true })
  rejects('_索引.md', { markdown: true })
  rejects('_index.json', { markdown: true })
})

test('resolveObsidianConfig：令牌成对 + 原点逐字绑定 + 默认端口等价', () => {
  const INPUT = { url: 'https://127.0.0.1:27124', folder: 'AgentMemory', timeoutMs: 20_000, access: 'read' }
  const envPair = (token = 'tok-secret', tokenOrigin = 'https://127.0.0.1:27124') => ({
    [TOKEN_ENV]: token,
    [TOKEN_ORIGIN_ENV]: tokenOrigin,
  })

  const cfg = resolveObsidianConfig(INPUT, envPair())
  assert.equal(cfg.origin, 'https://127.0.0.1:27124')
  assert.equal(cfg.folder, 'AgentMemory')
  assert.deepEqual(cfg.folderSegments, ['AgentMemory'])
  assert.equal(cfg.token, 'tok-secret')
  assert.equal(cfg.tokenOrigin, 'https://127.0.0.1:27124')
  assert.equal(cfg.allowHttp, false)
  assert.equal(cfg.exclusiveWriteScope, null)
  // 令牌只出现在 token 一个键上
  assert.deepEqual(
    Object.keys(cfg).filter((k) => k.toLowerCase().includes('token')),
    ['token', 'tokenOrigin'],
  )

  // 只有 token / 只有 origin / 全缺 → TOKEN_MISSING
  for (const env of [{ [TOKEN_ENV]: 'tok' }, { [TOKEN_ORIGIN_ENV]: 'https://127.0.0.1:27124' }, {}]) {
    assert.throws(() => resolveObsidianConfig(INPUT, env), codeIs('OBSIDIAN_TOKEN_MISSING'))
  }
  // tokenOrigin 与 origin 不一致（端口不同）→ ORIGIN_MISMATCH
  assert.throws(
    () => resolveObsidianConfig(INPUT, envPair('tok', 'https://127.0.0.1:27123')),
    codeIs('OBSIDIAN_ORIGIN_MISMATCH'),
  )
  // 默认端口补全后逐字相等：443 显式与缺省是同一个原点
  const normalized = resolveObsidianConfig({ ...INPUT, url: 'https://127.0.0.1:443' }, envPair('tok', 'https://127.0.0.1'))
  assert.equal(normalized.origin, 'https://127.0.0.1:443')
  assert.equal(normalized.tokenOrigin, 'https://127.0.0.1:443')
})

test('resolveObsidianConfig：ALLOW_HTTP 开关只对启动环境显式 1 生效', () => {
  const INPUT = { url: 'http://127.0.0.1:27124', folder: 'AgentMemory', timeoutMs: 20_000, access: 'read' }
  assert.throws(
    () => resolveObsidianConfig(INPUT, { [TOKEN_ENV]: 'tok', [TOKEN_ORIGIN_ENV]: 'http://127.0.0.1:27124' }),
    codeIs('OBSIDIAN_HTTP_FORBIDDEN'),
  )
  const cfg = resolveObsidianConfig(INPUT, {
    [TOKEN_ENV]: 'tok',
    [TOKEN_ORIGIN_ENV]: 'http://127.0.0.1:27124',
    [ALLOW_HTTP_ENV]: '1',
  })
  assert.equal(cfg.allowHttp, true)
  assert.equal(cfg.origin, 'http://127.0.0.1:27124')
  assert.equal(cfg.tokenOrigin, 'http://127.0.0.1:27124')
  // 其他值（'true'、'yes'）不生效
  assert.throws(
    () =>
      resolveObsidianConfig(INPUT, {
        [TOKEN_ENV]: 'tok',
        [TOKEN_ORIGIN_ENV]: 'http://127.0.0.1:27124',
        [ALLOW_HTTP_ENV]: 'true',
      }),
    codeIs('OBSIDIAN_HTTP_FORBIDDEN'),
  )
})

test('resolveObsidianConfig：EXCLUSIVE_WRITE_SCOPE 解析、前缀校验与失败关闭', () => {
  const INPUT = { url: 'https://127.0.0.1:27124', folder: 'AgentMemory', timeoutMs: 20_000, access: 'read' }
  const envPair = () => ({ [TOKEN_ENV]: 'tok-secret', [TOKEN_ORIGIN_ENV]: 'https://127.0.0.1:27124' })

  const same = resolveObsidianConfig(INPUT, {
    ...envPair(),
    [EXCLUSIVE_SCOPE_ENV]: JSON.stringify({ origin: 'https://127.0.0.1:27124', folder: 'AgentMemory' }),
  })
  assert.deepEqual(same.exclusiveWriteScope, { origin: 'https://127.0.0.1:27124', folderSegments: ['AgentMemory'] })

  const deeper = resolveObsidianConfig(INPUT, {
    ...envPair(),
    [EXCLUSIVE_SCOPE_ENV]: JSON.stringify({ origin: 'https://127.0.0.1:27124', folder: 'AgentMemory/沙盒' }),
  })
  assert.deepEqual(deeper.exclusiveWriteScope.folderSegments, ['AgentMemory', '沙盒'])

  // 声明指错目录 / 错原点 / 坏 JSON / folder 非法 → SCOPE_MISMATCH
  const scopeThrows = (scope) =>
    assert.throws(
      () =>
        resolveObsidianConfig(INPUT, {
          ...envPair(),
          ...(scope === undefined ? {} : { [EXCLUSIVE_SCOPE_ENV]: scope }),
        }),
      codeIs('OBSIDIAN_SCOPE_MISMATCH'),
    )
  scopeThrows(JSON.stringify({ origin: 'https://127.0.0.1:27124', folder: 'Other' }))
  scopeThrows(JSON.stringify({ origin: 'https://127.0.0.1:9999', folder: 'AgentMemory' }))
  scopeThrows('not-json')
  scopeThrows(JSON.stringify({ origin: 'https://127.0.0.1:27124', folder: 'AgentMemory/' }))
  // 对照：未设置独占声明 → 不报错、scope 为 null（在配对测试里已断言）

  // folder 缺失 → BAD_PATH；url 非回环 → CONFIG_INVALID
  assert.throws(() => resolveObsidianConfig({ ...INPUT, folder: '' }, envPair()), codeIs('OBSIDIAN_BAD_PATH'))
  assert.throws(
    () => resolveObsidianConfig({ ...INPUT, url: 'https://localhost:27124' }, envPair()),
    codeIs('OBSIDIAN_CONFIG_INVALID'),
  )
})

test('putNote 条件写：坏条件一律 UPDATE_NOT_PERMITTED 且 0 出站；if-none-match: * 成功 204+ETag，412 → PRECONDITION_FAILED', async () => {
  const fx = await makeFixture()
  try {
    const client = clientFor(fx)
    // 任务 3 起 putNote 是真身，但只在客户端层校验条件头：无条件/双条件/坏标签一律拒绝
    const refuses = (opts, why) =>
      assert.rejects(() => client.putNote(['新笔记.md'], '# x', opts), (error) => {
        assert.equal(error.code, 'OBSIDIAN_UPDATE_NOT_PERMITTED', `${why}：期望 UPDATE_NOT_PERMITTED，实际 ${error.code}`)
        return true
      })
    await refuses({}, '无条件盲写')
    await refuses({ ifNoneMatch: '*', ifMatch: '"a"' }, '双条件头')
    await refuses({ ifNoneMatch: '"etag"' }, '创建条件只接受 *')
    await refuses({ ifMatch: '*' }, '通配符')
    await refuses({ ifMatch: 'W/"a"' }, '弱标签')
    await refuses({ ifMatch: '"a", "b"' }, '标签列表')
    await refuses({ ifMatch: 'deadbeef' }, '裸值不是强 ETag 形态')
    assert.equal(fx.state.putCount, 0)
    assert.equal(fx.state.requests.length, 0, '条件头不合法：全部在客户端层拒绝，0 出站')

    // 有效创建条件：PUT → 204 + ETag（新内容版本），fixture 落盘
    const put = await client.putNote(['新笔记.md'], '# 条件写', { ifNoneMatch: '*' })
    assert.equal(put.status, 204)
    assert.match(put.version, /^"[0-9a-f]{6}"$/)
    assert.equal(fx.files.get('AgentMemory/新笔记.md'), '# 条件写')
    // 同名再创建 → 上游 412 → OBSIDIAN_PRECONDITION_FAILED（调用方按语义映射 FILE_EXISTS）
    await assert.rejects(() => client.putNote(['新笔记.md'], '# y', { ifNoneMatch: '*' }), codeIs('OBSIDIAN_PRECONDITION_FAILED'))
    assert.equal(fx.state.putCount, 2)
  } finally {
    await fx.close()
  }
})

test('normalizeObsidianError：网络层错误映射到 OBSIDIAN_* 契约码', () => {
  const tls = new Error('self signed certificate')
  tls.code = 'DEPTH_ZERO_SELF_SIGNED_CERT'
  assert.equal(normalizeObsidianError(tls, { host: '127.0.0.1' }).code, 'OBSIDIAN_TLS_ERROR')
  const refused = new Error('connect ECONNREFUSED')
  refused.code = 'ECONNREFUSED'
  assert.equal(normalizeObsidianError(refused, { host: '127.0.0.1' }).code, 'OBSIDIAN_UNREACHABLE')
  const reset = new Error('socket hang up')
  reset.code = 'ECONNRESET'
  assert.equal(normalizeObsidianError(reset, { host: '127.0.0.1' }).code, 'OBSIDIAN_NETWORK_ERROR')
  const timeout = new Error('timeouted')
  timeout.code = 'ETIMEDOUT'
  assert.equal(normalizeObsidianError(timeout, { host: '127.0.0.1' }).code, 'OBSIDIAN_TIMEOUT')
  const library = new LibraryError('OBSIDIAN_NOT_FOUND', 'x')
  assert.equal(normalizeObsidianError(library, {}).code, 'OBSIDIAN_NOT_FOUND')
})
