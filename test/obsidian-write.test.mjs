/**
 * Obsidian 隔离创建与写闸的契约测试（计划任务 3）：
 * writesFailClosed / createIsConditionalAndSerial / retiredBackendCannotWrite /
 * unknownOutcomeIsNotRetried / untrustedUpdateIsRejected + beforeSend 拒发、
 * 成功路径端到端与启动环境独占声明接线。
 *
 * 全部打 test/fixtures/obsidian.mjs 的内存伪服务与生产构造路径，不碰真库、不碰外部网络。
 * 创建 = If-None-Match: * 的条件 PUT；更新（overwrite/append/replace/ifMatch）本阶段一律
 * OBSIDIAN_UPDATE_NOT_PERMITTED；写请求绝不自动重试。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BackendPool, createBackend } from '../lib/backend.mjs'
import * as backendModule from '../lib/backend.mjs'
import { MODE_OBSIDIAN, readConfig, resolveEffective, signatureOf } from '../lib/config.mjs'
import { ObsidianBackend } from '../lib/obsidian.mjs'
import { ALLOW_HTTP_ENV, EXCLUSIVE_SCOPE_ENV, TOKEN_ENV, TOKEN_ORIGIN_ENV } from '../lib/obsidian-config.mjs'
import { ObsidianClient } from '../lib/obsidian-http.mjs'
import { LibraryError } from '../lib/paths.mjs'
import { startFakeObsidian } from './fixtures/obsidian.mjs'

const TOKEN = 'test-token'
const FOLDER = 'AgentMemory'

const codeIs = (code) => (error) => {
  assert.ok(error instanceof LibraryError, `期望 LibraryError，收到 ${error?.name}: ${error?.message}`)
  assert.equal(error.code, code)
  return true
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// 受管目录（主题/）的写入需符合资料库笔记格式；非受管路径（如 沙盒/）不强制。
const note = (body = '') =>
  `---\nsummary: 测试笔记\ndate: 2026-01-01\ntags: [测试]\n---\n\n${body}`

/**
 * 生效配置（readConfig → resolveEffective 全链路）。http fixture 模拟的是
 * 「操作者已显式开启 AGENTMEMORY_OBSIDIAN_ALLOW_HTTP=1」的部署。
 */
const effectiveFor = (origin, overrides = {}) => {
  const clean = {}
  for (const [key, value] of Object.entries(overrides)) {
    if (value !== undefined) clean[key] = value
  }
  return resolveEffective(
    readConfig({
      mode: MODE_OBSIDIAN,
      obsidian: { url: origin, folder: FOLDER, timeoutMs: 8000, access: 'read', ...clean },
    }),
    { env: { [ALLOW_HTTP_ENV]: '1' }, legacy: null },
  )
}

const clientFor = (fx, overrides = {}) =>
  new ObsidianClient({
    origin: fx.origin,
    folderSegments: [FOLDER],
    token: TOKEN,
    timeoutMs: 8000,
    allowHttp: true,
    ...overrides,
  })

/**
 * 已过全部本地闸的注入后端：access=create + 白名单注入 5.6.0（模拟任务 5 的隔离
 * 实证）+ 独占声明直置（模拟启动环境解析结果）。scope=null 表示未声明。
 */
const unlockedBackend = (fx, { scope = [FOLDER], verified = ['5.6.0'], access = 'create', timeoutMs, client } = {}) => {
  const backend = new ObsidianBackend(effectiveFor(fx.origin, { access, timeoutMs }), {
    client: client ?? clientFor(fx, { timeoutMs: timeoutMs ?? 8000 }),
    verifiedPluginVersions: verified,
  })
  if (scope) backend.exclusiveWriteScope = { origin: fx.origin, folderSegments: [...scope] }
  return backend
}

const stdFiles = () =>
  new Map([
    [`${FOLDER}/主题/a.md`, '# A\n第一行内容'],
    [`${FOLDER}/主题/b.md`, '# B'],
    [`${FOLDER}/经验库/linux.md`, '# Linux'],
    [`${FOLDER}/_索引.md`, '# 索引'],
  ])

const makeFixture = (files = stdFiles()) => startFakeObsidian({ token: TOKEN, files })

const putRequests = (fx) => fx.state.requests.filter((request) => request.method === 'PUT')

test('page credential rotation changes the runtime client without changing ordinary config', async (t) => {
  const fx = await makeFixture()
  t.after(() => fx.close())
  const effective = effectiveFor(fx.origin)
  const pool = new BackendPool()
  const env = { [ALLOW_HTTP_ENV]: '1' }
  const oldPair = { token: 'expired-fixture-key', origin: fx.origin }
  let pair = oldPair
  const credentials = { readSettings: async () => pair }
  const select = () => backendModule.resolveBackendSelection(effective, { credentials, env })
  const oldSelection = await select()
  const oldBackend = pool.get(effective, oldSelection.signature, oldSelection)
  await assert.rejects(oldBackend.read('主题/a.md'), codeIs('OBSIDIAN_AUTH_FAILED'))

  pair = { token: TOKEN, origin: fx.origin }
  const rotated = await select()
  const active = pool.get(effective, rotated.signature, rotated)
  assert.notEqual(active, oldBackend)
  assert.match((await active.read('主题/a.md')).content, /第一行内容/)
  await assert.rejects(active.write('主题/new.md', note('never')), codeIs('OBSIDIAN_WRITE_FORBIDDEN'))
  assert.equal(fx.state.putCount, 0)

  pair = null
  await assert.rejects(select(), codeIs('OBSIDIAN_TOKEN_MISSING'))
})

test('PUT checks backend retirement again after awaiting the credential guard', async (t) => {
  const fx = await makeFixture()
  t.after(() => fx.close())
  const backend = unlockedBackend(fx)
  await assert.rejects(
    backend.write('主题/stale.md', note('must not write'), {
      beforeSend: async () => {
        await Promise.resolve()
        backend.retire()
      },
    }),
    codeIs('OBSIDIAN_WRITE_CANCELLED'),
  )
  assert.equal(fx.state.putCount, 0)
})

test('writesFailClosed：read/无声明/声明指错/索引生成物 → 各自错误码，0 出站 0 PUT', async () => {
  const fx = await makeFixture()
  try {
    const cases = [
      {
        label: 'access=read',
        make: () => unlockedBackend(fx, { access: 'read' }),
        rel: '主题/新.md',
        code: 'OBSIDIAN_WRITE_FORBIDDEN',
      },
      {
        label: '无独占声明（共享/同步目录）',
        make: () => unlockedBackend(fx, { scope: null }),
        rel: '主题/新.md',
        code: 'OBSIDIAN_SCOPE_NOT_DECLARED',
      },
      {
        label: '独占声明指向别的 folder',
        make: () => unlockedBackend(fx, { scope: [FOLDER, '其他'] }),
        rel: '主题/新.md',
        code: 'OBSIDIAN_SCOPE_MISMATCH',
      },
      {
        label: '独占声明是更深的子目录，目标不在其中',
        make: () => unlockedBackend(fx, { scope: [FOLDER, '沙盒'] }),
        rel: '主题/新.md',
        code: 'OBSIDIAN_SCOPE_MISMATCH',
      },
      {
        label: '目标 _索引.md（索引生成物，闸门之前就拒绝）',
        make: () => unlockedBackend(fx, { access: 'read' }),
        rel: '_索引.md',
        code: 'INDEX_FILE_WRITE_REFUSED',
      },
      {
        label: '目标 _index.json（索引生成物）',
        make: () => unlockedBackend(fx),
        rel: '_index.json',
        code: 'INDEX_FILE_WRITE_REFUSED',
      },
    ]
    for (const item of cases) {
      const before = fx.state.requests.length
      await assert.rejects(() => item.make().write(item.rel, note('# 内容')), (error) => {
        assert.equal(error.code, item.code, `${item.label}：期望 ${item.code}，实际 ${error.code}（${error.message}）`)
        return true
      })
      assert.equal(fx.state.requests.length, before, `${item.label}：必须 0 出站（连 getStatus 都不发）`)
    }
    assert.equal(fx.state.putCount, 0, '全部失败关闭：0 PUT')
    assert.equal(putRequests(fx).length, 0)
  } finally {
    await fx.close()
  }
})

test('createIsConditionalAndSerial：省略 mode 按 create；同名并发恰好一成一拒；父目录不自动建；大小写别名拒绝；更新形态全拒', async () => {
  const fx = await makeFixture()
  try {
    const backend = unlockedBackend(fx)

    // 省略 mode → create：PUT 带 If-None-Match: *，content-type 是 markdown
    const created = await backend.write('主题/条件写.md', note('# 条件写\n第一行'))
    assert.equal(created.mode, 'create')
    const puts = putRequests(fx)
    assert.equal(puts.length, 1)
    assert.equal(puts[0].headers['if-none-match'], '*', '创建条件头 = If-None-Match: *')
    assert.equal(puts[0].headers['if-match'], undefined, '创建不发 If-Match')
    assert.equal(puts[0].headers['content-type'], 'text/markdown; charset=utf-8')

    // 同名并发两次 create：恰好一个 204 一个 FILE_EXISTS（412）——第二个真的发出 PUT，
    // 由上游条件写判定，不在本地短路（串行队列保证先后有序）
    const firstPutCount = fx.state.putCount
    const results = await Promise.allSettled([
      backend.write('主题/并发.md', note('# 并发A')),
      backend.write('主题/并发.md', note('# 并发B')),
    ])
    const fulfilled = results.filter((r) => r.status === 'fulfilled')
    const rejected = results.filter((r) => r.status === 'rejected')
    assert.equal(fulfilled.length, 1, '恰好一个成功')
    assert.equal(rejected.length, 1)
    codeIs('FILE_EXISTS')(rejected[0].reason)
    assert.equal(fx.state.putCount - firstPutCount, 2, '两个 create 都发出了 PUT（第二个靠上游 412 判定）')
    assert.ok(
      [note('# 并发A'), note('# 并发B')].includes(fx.files.get(`${FOLDER}/主题/并发.md`)),
      '恰好一份正文落盘',
    )

    // 父目录不在列举中 → 拒绝且 0 PUT（即使上游 PUT 会自动建目录）
    const beforeDeep = fx.state.requests.length
    const beforeDeepPuts = fx.state.putCount
    await assert.rejects(() => backend.write('不存在的目录/新.md', note('# x')), (error) => {
      assert.equal(error.code, 'OBSIDIAN_DIR_UNDETERMINED')
      assert.match(error.message, /不自动创建目录/)
      return true
    })
    assert.equal(fx.state.putCount, beforeDeepPuts, '父目录核验失败：0 PUT')
    assert.ok(fx.state.requests.length > beforeDeep, '父目录核验真的发过列举请求')

    // 目标名与现有文件只差大小写 → OBSIDIAN_CONFLICT 且 0 PUT（消息给出实际存在的规范名）
    const beforeAlias = fx.state.putCount
    await assert.rejects(() => backend.write('主题/A.md', note('# x')), (error) => {
      assert.equal(error.code, 'OBSIDIAN_CONFLICT')
      assert.ok(error.message.includes('a.md'), `消息给出实际存在的规范名：${error.message}`)
      return true
    })
    assert.equal(fx.state.putCount, beforeAlias, '大小写别名：0 PUT')

    // overwrite / append / create+ifMatch → OBSIDIAN_UPDATE_NOT_PERMITTED 且 0 PUT
    // （approved:true 之类额外参数不解锁任何东西）
    const beforeUpdate = fx.state.putCount
    for (const opts of [
      { mode: 'overwrite' },
      { mode: 'append' },
      { mode: 'overwrite', approved: true },
      { ifMatch: '"deadbeef"' },
      { approved: true, ifMatch: '"deadbeef"' },
    ]) {
      await assert.rejects(() => backend.write('主题/a.md', note('# x'), opts), (error) => {
        assert.equal(
          error.code,
          'OBSIDIAN_UPDATE_NOT_PERMITTED',
          `opts=${JSON.stringify(opts)}：期望更新闸拒绝，实际 ${error.code}`,
        )
        return true
      })
    }
    assert.equal(fx.state.putCount, beforeUpdate, '更新闸未开放：0 PUT')

    // 非法 mode：沿用入口层既有 BAD_MODE
    await assert.rejects(() => backend.write('主题/bad.md', note('# x'), { mode: 'banana' }), codeIs('BAD_MODE'))
    assert.equal(fx.state.putCount, beforeUpdate)
  } finally {
    await fx.close()
  }
})

test('retiredBackendCannotWrite：排队中的写被取消（0 PUT）；池换签名退役旧实例；退役后读不受影响', async () => {
  const fx = await makeFixture()
  try {
    // A) 直接 retire：第一个写挂起（putDelayMs），第二个排队；retire 后第二个被取消
    fx.state.putDelayMs = 400
    const backend = unlockedBackend(fx)
    const first = backend.write('主题/挂起.md', note('# 一'))
    const second = backend.write('主题/排队.md', note('# 二'))
    // 等第二个写完成 getStatus 进入队列（first: status+2列举+PUT，second: status → 共 5 个请求）
    const started = Date.now()
    while (fx.state.requests.length < 5 && Date.now() - started < 3000) await sleep(10)
    assert.ok(fx.state.requests.length >= 5, '第二个写已经进入串行队列')
    backend.retire()
    await assert.rejects(() => second, codeIs('OBSIDIAN_WRITE_CANCELLED'))
    const done = await first // 第一个写不受影响，自然完成
    assert.equal(done.path, '主题/挂起.md')
    assert.equal(fx.state.putCount, 1, '只有第一个写发出了 PUT')

    // 退役后读不受影响（在途读自然完成，版本照常签发）
    const stillReadable = await backend.read('主题/a.md')
    assert.equal(stillReadable.path, '主题/a.md')

    // B) 已退役实例再调用 write：入口即拒，0 出站
    const before = fx.state.requests.length
    await assert.rejects(() => backend.write('主题/再写.md', note('# x')), codeIs('OBSIDIAN_WRITE_CANCELLED'))
    assert.equal(fx.state.requests.length, before, '已退役实例的写 0 出站')

    // C) BackendPool：签名变化 → 旧实例 retire，其排队/未开始写在入口被取消
    const saved = {
      [TOKEN_ENV]: process.env[TOKEN_ENV],
      [TOKEN_ORIGIN_ENV]: process.env[TOKEN_ORIGIN_ENV],
      [ALLOW_HTTP_ENV]: process.env[ALLOW_HTTP_ENV],
      [EXCLUSIVE_SCOPE_ENV]: process.env[EXCLUSIVE_SCOPE_ENV],
    }
    const setEnv = (patch) => {
      for (const [key, value] of Object.entries(patch)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
    setEnv({ [TOKEN_ENV]: TOKEN, [TOKEN_ORIGIN_ENV]: fx.origin, [ALLOW_HTTP_ENV]: '1' })
    try {
      const pool = new BackendPool({ logger: () => {} })
      const e1 = effectiveFor(fx.origin)
      const oldBackend = pool.get(e1, signatureOf(e1))
      assert.ok(oldBackend instanceof ObsidianBackend)
      const e2 = effectiveFor('http://127.0.0.1:27299')
      const newBackend = pool.get(e2, signatureOf(e2))
      assert.notEqual(newBackend, oldBackend, '签名变化换新实例')
      const beforeRetired = fx.state.requests.length
      await assert.rejects(() => oldBackend.write('主题/池.md', note('# x')), codeIs('OBSIDIAN_WRITE_CANCELLED'))
      assert.equal(fx.state.requests.length, beforeRetired, '池退役的旧实例：写请求 0 出站（0 PUT）')

      // reset 也退役当前实例
      const e3 = effectiveFor(fx.origin)
      const third = pool.get(e3, signatureOf(e3))
      pool.reset()
      await assert.rejects(() => third.write('主题/池2.md', note('# x')), codeIs('OBSIDIAN_WRITE_CANCELLED'))
      assert.equal(fx.state.requests.length, beforeRetired, 'reset 退役后同样 0 出站')
    } finally {
      setEnv(saved)
    }
  } finally {
    fx.state.putDelayMs = 0
    await fx.close()
  }
})

test('unknownOutcomeIsNotRetried：PUT 挂起超时 → WRITE_OUTCOME_UNKNOWN 恰好 1 次 PUT；发送前网络错误 → UNREACHABLE 0 PUT', async () => {
  const fx = await makeFixture()
  try {
    const backend = unlockedBackend(fx, { timeoutMs: 800 })
    fx.state.hangPutForever = true
    const started = Date.now()
    await assert.rejects(() => backend.write('主题/未知结果.md', note('# 未知')), (error) => {
      assert.equal(error.code, 'OBSIDIAN_WRITE_OUTCOME_UNKNOWN')
      assert.match(error.message, /只读核对|重发/)
      return true
    })
    assert.ok(Date.now() - started < 5000, '短超时真实生效')
    assert.equal(fx.state.putCount, 1, '请求已发出且恰好一次：绝不自动重试')
    fx.state.hangPutForever = false

    // 对照：发送前（连接都没建立）的网络错误照常映射 OBSIDIAN_UNREACHABLE，0 PUT
    const dead = await startFakeObsidian({ token: TOKEN, files: stdFiles() })
    const deadOrigin = dead.origin
    await dead.close()
    const unreachable = unlockedBackend(fx, { client: clientFor(fx, { origin: deadOrigin }) })
    await assert.rejects(() => unreachable.write('主题/连不上.md', note('# x')), codeIs('OBSIDIAN_UNREACHABLE'))
    assert.equal(dead.state.putCount, 0, '发送前失败：0 PUT（不可达端口没有收到任何请求）')
  } finally {
    fx.state.hangPutForever = false
    await fx.close()
  }
})

test('untrustedUpdateIsRejected：有效工具 version + ifMatch、approved:true 都不解锁更新；版本白名单决定 create', async () => {
  const fx = await makeFixture()
  try {
    const backend = unlockedBackend(fx)
    // 先 read 拿到有效工具 version（登记在实例 versionRegistry 里）
    const readNote = await backend.read('主题/a.md')
    assert.ok(readNote.version, '前置：读取签发了工具 version')

    // replace 携带有效 ifMatch：更新闸未开放，依旧拒绝，0 PUT
    const beforeReplace = fx.state.putCount
    await assert.rejects(
      () =>
        backend.replace('主题/a.md', {
          oldString: '第一行',
          newString: '第二行',
          all: false,
          count: 1,
          ifMatch: readNote.version,
        }),
      codeIs('OBSIDIAN_UPDATE_NOT_PERMITTED'),
    )
    assert.equal(fx.state.putCount, beforeReplace, 'replace 0 PUT')

    // write 的 overwrite/append、create+ifMatch 即使带 approved:true 也不写
    for (const opts of [
      { mode: 'overwrite', approved: true },
      { mode: 'append', approved: true, ifMatch: readNote.version },
      { approved: true, ifMatch: readNote.version },
    ]) {
      const before = fx.state.putCount
      await assert.rejects(() => backend.write('主题/a.md', note('# x'), opts), codeIs('OBSIDIAN_UPDATE_NOT_PERMITTED'))
      assert.equal(fx.state.putCount, before)
    }

    // 版本白名单：注入 5.6.0 → create 成功；空/其他版本 → WRITE_NOT_VERIFIED，0 PUT
    const before = fx.state.putCount
    const created = await backend.write('主题/白名单.md', note('# 白名单'))
    assert.equal(created.mode, 'create')
    assert.ok(created.version, 'create 成功后签发登记过的工具 version')
    assert.ok(backend.versionRegistry.get(created.version), 'create 的版本已登记进 versionRegistry')

    const noneBackend = unlockedBackend(fx, { verified: [] })
    await assert.rejects(() => noneBackend.write('主题/未验证.md', note('# x')), codeIs('OBSIDIAN_WRITE_NOT_VERIFIED'))
    const otherBackend = unlockedBackend(fx, { verified: ['5.7.0'] })
    await assert.rejects(() => otherBackend.write('主题/未验证2.md', note('# x')), codeIs('OBSIDIAN_WRITE_NOT_VERIFIED'))
    assert.equal(fx.state.putCount - before, 1, '白名单外的版本：0 PUT（只有白名单内的 create 发出 PUT）')
  } finally {
    await fx.close()
  }
})

test('beforeSend 拒发：抛错即在 socket 前中止，0 PUT；入口拿到 PUT 方法与编码后的目标', async () => {
  const fx = await makeFixture()
  try {
    const backend = unlockedBackend(fx)
    let seen = null
    await assert.rejects(
      () =>
        backend.write('主题/拒发.md', note('# x'), {
          beforeSend: (info) => {
            seen = info
            throw new LibraryError('OBSIDIAN_WRITE_CANCELLED', '入口 fresh-signature 复查失败：实例已退役')
          },
        }),
      codeIs('OBSIDIAN_WRITE_CANCELLED'),
    )
    assert.ok(seen, 'beforeSend 被调用（在扣完预算、socket 发出前）')
    assert.equal(seen.method, 'PUT')
    assert.ok(seen.target.includes(encodeURIComponent('拒发.md')), `目标含编码后的路径：${seen.target}`)
    assert.equal(fx.state.putCount, 0, 'beforeSend 拒发：0 PUT')
  } finally {
    await fx.close()
  }
})

test('成功路径端到端：create 落盘 → read 回读内容与 version 一致 → 再次 create FILE_EXISTS；更深 scope 生效', async () => {
  const fx = await makeFixture(new Map([...stdFiles(), [`${FOLDER}/沙盒/既有.md`, '# 既有']]))
  try {
    const backend = unlockedBackend(fx)
    const content = note('# 新笔记\n第一行内容')
    const created = await backend.write('主题/端到端.md', content)
    assert.deepEqual(
      { ...created, version: created.version ? '有' : '无' },
      {
        path: '主题/端到端.md',
        bytes: Buffer.byteLength(content),
        changed: true,
        backend: 'obsidian',
        mode: 'create',
        version: '有',
      },
    )
    assert.equal(fx.files.get(`${FOLDER}/主题/端到端.md`), content, 'fixture files 里出现该文件且正文一致')
    const back = await backend.read('主题/端到端.md')
    // read 的 content 是带 4 位行号前缀的切片文本（formatReadDocument 语义）；逐行还原后与写入正文一致
    const plain = back.content
      .split('\n')
      .map((line) => line.replace(/^ {1,4}\d+│ /, ''))
      .join('\n')
    assert.equal(plain, content, 'read 回读内容一致')
    assert.equal(back.totalLines, content.split('\n').length)
    assert.equal(back.version, created.version, 'read 签发的工具 version 与 create 返回的一致（同一上游内容版本）')

    await assert.rejects(() => backend.write('主题/端到端.md', content), codeIs('FILE_EXISTS'))

    // 更深的独占声明只覆盖其子树：scope=[AgentMemory/沙盒] 时 沙盒/新.md 可写，主题/新.md 拒绝
    const sandbox = unlockedBackend(fx, { scope: [FOLDER, '沙盒'] })
    const sandboxCreated = await sandbox.write('沙盒/新建.md', '# 沙盒新笔记')
    assert.equal(sandboxCreated.path, '沙盒/新建.md')
    assert.equal(fx.files.get(`${FOLDER}/沙盒/新建.md`), '# 沙盒新笔记')
    await assert.rejects(() => sandbox.write('主题/越界.md', note('# x')), codeIs('OBSIDIAN_SCOPE_MISMATCH'))
  } finally {
    await fx.close()
  }
})

test('生产接线：启动环境 EXCLUSIVE_WRITE_SCOPE 落到实例（env 路径真实生效），坏声明 fail-closed', async () => {
  const fx = await makeFixture()
  const saved = {
    [TOKEN_ENV]: process.env[TOKEN_ENV],
    [TOKEN_ORIGIN_ENV]: process.env[TOKEN_ORIGIN_ENV],
    [ALLOW_HTTP_ENV]: process.env[ALLOW_HTTP_ENV],
    [EXCLUSIVE_SCOPE_ENV]: process.env[EXCLUSIVE_SCOPE_ENV],
  }
  const setEnv = (patch) => {
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
  try {
    setEnv({
      [TOKEN_ENV]: TOKEN,
      [TOKEN_ORIGIN_ENV]: fx.origin,
      [ALLOW_HTTP_ENV]: '1',
      [EXCLUSIVE_SCOPE_ENV]: JSON.stringify({ origin: fx.origin, folder: FOLDER }),
    })
    const same = createBackend(effectiveFor(fx.origin), { logger: () => {} })
    await same.ensureReady()
    assert.deepEqual(same.exclusiveWriteScope, { origin: fx.origin, folderSegments: [FOLDER] }, 'env 独占声明落到实例')

    // 更深的声明也照常解析；access=create 时闸门推进到版本白名单：生产白名单为空 →
    // getStatus 后 WRITE_NOT_VERIFIED（0 PUT）
    setEnv({ [EXCLUSIVE_SCOPE_ENV]: JSON.stringify({ origin: fx.origin, folder: `${FOLDER}/沙盒` }) })
    const deeper = createBackend(effectiveFor(fx.origin, { access: 'create' }), { logger: () => {} })
    await deeper.ensureReady()
    assert.deepEqual(deeper.exclusiveWriteScope.folderSegments, [FOLDER, '沙盒'])
    const before = fx.state.putCount
    await assert.rejects(() => deeper.write('沙盒/生产.md', note('# x')), codeIs('OBSIDIAN_WRITE_NOT_VERIFIED'))
    assert.equal(fx.state.putCount, before, '生产路径白名单为空：0 PUT')

    // 声明坏掉：构造不抛，ensureReady 抛 SCOPE_MISMATCH（生产 fail-closed）
    setEnv({ [EXCLUSIVE_SCOPE_ENV]: 'not-json' })
    const broken = createBackend(effectiveFor(fx.origin), { logger: () => {} })
    await assert.rejects(() => broken.ensureReady(), codeIs('OBSIDIAN_SCOPE_MISMATCH'))
  } finally {
    setEnv(saved)
    await fx.close()
  }
})

test('invalidNoMutation：受管目录坏格式在 PUT 前拒绝，0 PUT 且远端无文件', async () => {
  const fx = await makeFixture()
  try {
    const backend = unlockedBackend(fx)
    const before = fx.state.putCount
    await assert.rejects(
      () => backend.write('主题/坏格式.md', '# 无头内容'),
      (error) => {
        assert.equal(error.code, 'INVALID_FRONTMATTER')
        assert.ok(error.issues.some((i) => i.code === 'MISSING_FRONTMATTER'))
        assert.ok(!JSON.stringify(error).includes('无头内容'))
        return true
      },
    )
    await assert.rejects(
      () => backend.write('主题/坏格式.md', note('bad'), { mode: 'overwrite' }),
      codeIs('OBSIDIAN_UPDATE_NOT_PERMITTED'),
    )
    assert.equal(fx.state.putCount, before, '非法创建与更新形态均 0 PUT')
    assert.equal(fx.files.has(`${FOLDER}/主题/坏格式.md`), false)
  } finally {
    await fx.close()
  }
})

test('deniedStillDenied：权限、范围与更新闸拒绝仍保持原错误码，0 PUT', async () => {
  const fx = await makeFixture()
  try {
    const readOnly = unlockedBackend(fx, { access: 'read' })
    await assert.rejects(() => readOnly.write('主题/坏.md', '# 无头'), codeIs('OBSIDIAN_WRITE_FORBIDDEN'))
    const noScope = unlockedBackend(fx, { scope: null })
    await assert.rejects(() => noScope.write('主题/坏.md', '# 无头'), codeIs('OBSIDIAN_SCOPE_NOT_DECLARED'))
    const backend = unlockedBackend(fx)
    await assert.rejects(
      () => backend.write('主题/坏.md', '# 无头', { mode: 'overwrite' }),
      codeIs('OBSIDIAN_UPDATE_NOT_PERMITTED'),
    )
    assert.equal(fx.state.putCount, 0, '被拒写请求不得出站')
  } finally {
    await fx.close()
  }
})

test('conflictStillConflict：同名冲突与大小写别名仍按冲突拒绝，不被格式校验掩盖', async () => {
  const fx = await makeFixture()
  try {
    const backend = unlockedBackend(fx)
    const before = fx.state.putCount
    await assert.rejects(() => backend.write('主题/a.md', note('# 覆盖同名')), codeIs('FILE_EXISTS'))
    assert.equal(fx.state.putCount, before + 1, '有效内容走到条件 PUT，被 412 判为 FILE_EXISTS')

    const fxAlias = await makeFixture(
      new Map([...stdFiles(), [`${FOLDER}/主题/Note.md`, '# 已存在']]),
    )
    try {
      const aliasBackend = unlockedBackend(fxAlias)
      await assert.rejects(() => aliasBackend.write('主题/note.md', '# 无头内容'), codeIs('OBSIDIAN_CONFLICT'))
      assert.equal(fxAlias.state.putCount, 0, '冲突在出站与格式校验之前拒绝')
    } finally {
      await fxAlias.close()
    }
  } finally {
    await fx.close()
  }
})
