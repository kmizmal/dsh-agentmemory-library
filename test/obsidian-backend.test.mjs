/**
 * Obsidian 后端（共享只读阶段）的契约测试：与本地 search 的 parity、工具版本
 * 来源、作用域与精确匹配、500 篇预算、预算错误不部分成功、状态零出站、
 * 工厂接线与 read 四分支。
 *
 * 命名里带计划点名的断言名（matchParity / noteVersionNotRepresentationEtag /
 * respectsScopeAndExactMatch / searchAndRecent500 / budgetErrorNotPartial）。
 * 全部打 test/fixtures/obsidian.mjs 的内存伪服务与临时本地目录，不碰真库、不碰网络。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, test } from 'node:test'
import { CloudBackend } from '../lib/cloud.mjs'
import { startFakeDav } from './helpers/fake-dav.mjs'
import { BackendPool, createBackend, LocalBackend } from '../lib/backend.mjs'
import { MODE_OBSIDIAN, readConfig, resolveEffective, signatureOf } from '../lib/config.mjs'
import { ObsidianBackend } from '../lib/obsidian.mjs'
import { ALLOW_HTTP_ENV, TOKEN_ENV, TOKEN_ORIGIN_ENV } from '../lib/obsidian-config.mjs'
import { ObsidianBudget, ObsidianClient } from '../lib/obsidian-http.mjs'
import { LibraryError } from '../lib/paths.mjs'
import { readFile as readLocal, search as searchLocal } from '../lib/search.mjs'
import { startFakeObsidian } from './fixtures/obsidian.mjs'

const TOKEN = 'test-token'
const FOLDER = 'AgentMemory'
const MIB = 1024 * 1024

const toPosix = (value) => String(value).split('\\').join('/')

const codeIs = (code) => (error) => {
  assert.ok(error instanceof LibraryError, `期望 LibraryError，收到 ${error?.name}: ${error?.message}`)
  assert.equal(error.code, code)
  return true
}

/**
 * 生效配置（readConfig → resolveEffective 全链路）。http fixture 模拟的是
 * 「操作者已显式开启 AGENTMEMORY_OBSIDIAN_ALLOW_HTTP=1」的部署，所以 env 里带开关。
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

/** 测试注入路径：直接给指向 fixture 的 client（生产路径由工厂从启动环境解析并自建）。 */
const injectedBackend = (fx, { access, timeoutMs, verifiedPluginVersions, client } = {}) =>
  new ObsidianBackend(effectiveFor(fx.origin, { access, timeoutMs }), {
    client:
      client ??
      new ObsidianClient({
        origin: fx.origin,
        folderSegments: [FOLDER],
        token: TOKEN,
        timeoutMs: 8000,
        allowHttp: true,
      }),
    verifiedPluginVersions,
  })

const stdFiles = () =>
  new Map([
    [`${FOLDER}/主题/a.md`, '# A\n第一行内容'],
    [`${FOLDER}/主题/b.md`, '# B'],
    [`${FOLDER}/经验库/linux.md`, '# Linux'],
    [`${FOLDER}/_索引.md`, '# 索引'],
  ])

const makeFixture = (files = stdFiles()) => startFakeObsidian({ token: TOKEN, files })

/** parity 夹具树（本地目录与 fixture files Map 同源）：中文、空格、同名 basename、tags、索引生成物。 */
const PARITY_TREE = [
  ['00 总览.md', '---\nsummary: 库首页\ndate: 2026-11-05\n---\n# 总览\n中文检索关键词在正文'],
  ['主题/网络调试.md', '---\nsummary: 网络调试总结\ntags: [网络]\n---\n# 网络调试\n中文检索关键词 出现在这一行'],
  ['主题/网络调试笔记.md', '---\nsummary: 笔记\n---\n# 网络调试笔记\n中文检索关键词在另一行'],
  ['主题/调试 笔记.md', '---\nsummary: 带空格路径\n---\n# 调试 笔记\n中文检索关键词 文件名带空格'],
  ['主题/踩坑.md', '---\nsummary: 主题踩坑\n---\n# 踩坑\n中文检索关键词 主题版'],
  ['经验库/踩坑.md', '---\nsummary: 经验踩坑\ntags: [linux]\n---\n# 踩坑\n中文检索关键词 经验版'],
  ['经验库/Notes.md', '---\nsummary: ascii notes\n---\n# Notes\n中文检索关键词 in ascii file'],
  ['_索引.md', '# 索引'],
  ['_index.json', '{"total":0,"files":[]}'],
]

const writeTreeToDisk = (root) => {
  for (const [rel, content] of PARITY_TREE) {
    const abs = path.join(root, ...rel.split('/'))
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    fs.writeFileSync(abs, content)
  }
}

const fixtureFilesFromTree = (extra = []) =>
  new Map([...PARITY_TREE.map(([rel, content]) => [`${FOLDER}/${rel}`, content]), ...extra])

test('matchParity：同一棵夹具树在 local 与 Obsidian 的 search 结果逐字段一致', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aml-obs-parity-'))
  writeTreeToDisk(root)
  // 兄弟目录与配置目录之外的内容：local 树里没有，obsidian 也绝不允许出现
  const fx = await makeFixture(
    fixtureFilesFromTree([
      ['兄弟目录/secret.md', '---\nsummary: 兄弟\n---\n# 兄弟\n中文检索关键词 不该出现在obsidian结果'],
      ['Other/其他.md', '# 其他'],
    ]),
  )
  try {
    const backend = injectedBackend(fx)
    const cases = [
      ['中文检索关键词', {}],
      ['中文检索关键词 主题版', {}], // AND：同一行内同时出现
      ['中文检索关键词', { tag: 'linux' }],
      ['中文检索关键词', { tag: '不存在的标签' }],
      ['网络调试总结', { titlesOnly: true }],
      ['中文检索关键词', { limit: 2 }],
      ['中文检索关键词', { limit: 0 }],
      ['中文检索关键词', { maxMatches: 2 }],
      ['中文检索关键词 经验版', {}],
      ['不存在的词', {}],
    ]
    for (const [query, opts] of cases) {
      const local = searchLocal(root, query, opts)
      const obsidian = await backend.search(query, opts)
      // 本地在 Windows 上返回 \ 分隔路径；obsidian 契约恒为 /，归一后逐字段比对
      const normalized = {
        total: local.total,
        hits: local.hits.map((hit) => ({ ...hit, path: toPosix(hit.path) })),
      }
      assert.equal(
        JSON.stringify(normalized),
        JSON.stringify(obsidian),
        `query=${query} opts=${JSON.stringify(opts)}`,
      )
    }
    const leak = await backend.search('不该出现')
    assert.equal(leak.total, 0, '兄弟目录内容不得进 obsidian 检索结果')
  } finally {
    await fx.close()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('noteVersionNotRepresentationEtag：工具版本来自响应体内容版本，JSON 表示加噪声不影响', async () => {
  const fx = await makeFixture()
  try {
    const backend = injectedBackend(fx)
    const first = await backend.read('主题/a.md')
    assert.ok(first.version, '上游 note JSON 自带内容版本 → 结果签发不透明工具 version')
    const registered = backend.versionRegistry.get(first.version)
    assert.ok(registered, '工具版本已登记进实例内有界 Map')
    assert.equal(registered.path, '主题/a.md')
    assert.match(registered.upstream, /^"[0-9a-f]{6}"$/, '登记的 upstream 是响应体内容版本（强 ETag 形态）')

    fx.state.jsonNoise = true // JSON 表示每次请求都变（噪声字段递增），content 不变
    const second = await backend.read('主题/a.md')
    assert.equal(second.version, first.version, '内容版本没变 → 工具版本不变（版本不来自 JSON 表示的 ETag）')

    const other = await backend.read('主题/b.md')
    assert.notEqual(other.version, first.version, '不同文件的版本不同（版本绑定路径 + 上游内容版本）')
    assert.equal(backend.versionRegistry.get(other.version).path, '主题/b.md')
  } finally {
    await fx.close()
  }
})

test('respectsScopeAndExactMatch：零兄弟目录访问；中文/空格路径命中；歧义给库内相对候选', async () => {
  const fx = await makeFixture(
    fixtureFilesFromTree([
      ['兄弟目录/secret.md', '# 兄弟密件'],
      ['Other/x.md', '# 其他'],
    ]),
  )
  try {
    const backend = injectedBackend(fx)
    await backend.search('中文检索关键词')
    await backend.list('', { limit: 10 })
    await backend.list('主题', { limit: 10 })
    const spaced = await backend.read('主题/调试 笔记.md')
    assert.equal(spaced.path, '主题/调试 笔记.md', '含空格的路径精确命中')
    const fragment = await backend.read('总览')
    assert.equal(fragment.path, '00 总览.md', '片段命中含空格的路径')

    // 全部请求都钉在配置目录前缀内（getStatus 是 GET /，vault 请求必须带配置目录前缀）
    for (const request of fx.state.requests) {
      assert.ok(
        request.url === '/' || request.url.startsWith(`/vault/${FOLDER}/`),
        `出现配置目录之外的请求：${request.url}`,
      )
    }
    assert.equal(
      fx.state.requests.some((request) => request.url.includes('兄弟目录')),
      false,
      '零兄弟目录访问',
    )
    // 兄弟目录对精确路径也不可见：客户端把请求结构性地钉在配置目录内 → 404 → 片段也无候选
    await assert.rejects(() => backend.read('兄弟目录/secret.md'), codeIs('FILE_NOT_FOUND'))
    // 歧义片段：候选必须是 folder 相对路径（/ 分隔）
    await assert.rejects(() => backend.read('踩坑'), (error) => {
      assert.equal(error.code, 'AMBIGUOUS_PATH')
      assert.ok(error.message.includes('主题/踩坑.md'), error.message)
      assert.ok(error.message.includes('经验库/踩坑.md'), error.message)
      assert.ok(!error.message.includes('\\'), '候选必须是库内相对路径（/ 分隔）')
      return true
    })
  } finally {
    await fx.close()
  }
})

// ---------------------------------------------------------------------------
// 500 篇 × 20 目录 × 每篇约 8KiB 的大夹具（searchAndRecent500 与 budgetErrorNotPartial 共用）
// ---------------------------------------------------------------------------

const BIG = { notes: 500, perDir: 25 }
let big

const bigContent = (n) => {
  const filler = Array.from(
    { length: 165 },
    (_, i) => `填充行${String(i).padStart(3, '0')} padding-for-budget-scan-xxxxxxxxxxxx`,
  ).join('\n')
  // 只有按名排序最后的 0499 是高分篇（3 个命中行，其余 1 行）：limit:1 命中它
  // 就证明扫描没有因 limit 提前停止。标题由正文 H1 提供（frontmatterOf 的语义）。
  const keywordLines = Array.from({ length: n === 499 ? 3 : 1 }, (_, i) => `扫描标记命中行 ${i + 1}`).join('\n')
  return `---\nsummary: 第 ${n} 篇预算扫描笔记\n---\n\n# 预算笔记 ${String(n).padStart(4, '0')}\n\n${keywordLines}\n\n${filler}`
}

before(async () => {
  const files = new Map()
  const mtimeOverrides = new Map()
  for (let n = 0; n < BIG.notes; n += 1) {
    const dir = `目录${String(Math.floor(n / BIG.perDir)).padStart(2, '0')}`
    const rel = `${dir}/笔记${String(n).padStart(4, '0')}.md`
    files.set(`${FOLDER}/${rel}`, bigContent(n))
    mtimeOverrides.set(`${FOLDER}/${rel}`, 1_700_000_000_000 + n * 1000)
  }
  big = await startFakeObsidian({ token: TOKEN, files })
  big.state.mtimeOverrides = mtimeOverrides
})

after(async () => {
  await big?.close()
})

test('searchAndRecent500：500 篇×20 目录×约 8KiB —— 记录耗时/请求/字节；limit:1 命中靠后文件；list 按 mtime 倒序', async () => {
  const backend = injectedBackend(big)
  const budget = new ObsidianBudget({ timeoutMs: 60_000 })
  const beforeSearch = big.state.requests.length
  const started = Date.now()
  const result = await backend.search('扫描标记', { limit: 1, budget })
  const elapsedMs = Date.now() - started

  assert.equal(result.total, BIG.notes, '全部 500 篇命中（total 是全量命中数，不是截断后的）')
  assert.equal(result.hits.length, 1)
  assert.equal(
    result.hits[0].path,
    '目录19/笔记0499.md',
    'limit:1 仍命中按名排序靠后的文件（唯一高分篇在扫描末尾 → limit 不是扫描上限）',
  )
  assert.equal(budget.requests, big.state.requests.length - beforeSearch, 'budget 请求计数与 fixture 实收一致')
  assert.ok(budget.requests >= 521, `请求 ${budget.requests} ≥ 21 目录 + 500 篇`)
  assert.ok(budget.requests <= 850, `请求 ${budget.requests} ≤ 850`)
  const fixtureBytes = big.state.requests.slice(beforeSearch).reduce((sum, entry) => sum + entry.respBytes, 0)
  assert.equal(budget.bytes, fixtureBytes, '累计字节 = 实际收到的响应体字节（预算统计真实）')
  assert.ok(budget.bytes <= 64 * MIB, `累计 ${(budget.bytes / MIB).toFixed(2)} MiB ≤ 64MiB`)
  assert.ok(elapsedMs < 60_000, `耗时 ${elapsedMs}ms 应在预算时限内完成`)
  console.log(`[searchAndRecent500] 耗时 ${elapsedMs}ms，请求 ${budget.requests} 次，累计 ${(budget.bytes / MIB).toFixed(2)} MiB`)

  // list 不传 dir：全库按 mtime 倒序，扫描不受 limit=50 影响
  const beforeList = big.state.requests.length
  const listed = await backend.list('', { limit: 50 })
  const listRequests = big.state.requests.length - beforeList
  assert.equal(listRequests, 521, 'list 扫描全库：21 个目录 + 500 篇（不因 limit 提前停止）')
  assert.equal(listed.entries.length, 50)
  assert.equal(listed.entries[0].path, '目录19/笔记0499.md', '第一名是最新 mtime 的文件')
  assert.equal(listed.entries[0].mtime, 1_700_000_000_000 + 499 * 1000)
  assert.equal(listed.entries[0].title, '预算笔记 0499')
  assert.equal(listed.entries[0].summary, '第 499 篇预算扫描笔记')
  for (let i = 1; i < listed.entries.length; i += 1) {
    const prev = listed.entries[i - 1]
    const cur = listed.entries[i]
    assert.ok(
      prev.mtime > cur.mtime || (prev.mtime === cur.mtime && prev.path < cur.path),
      `mtime 数值倒序、同时间按路径升序：#${i - 1} ${prev.path} → #${i} ${cur.path}`,
    )
  }

  // 配置目录只有子目录、没有根级 .md → probe 的 folderCheck 是 empty（可判定为空）
  const probed = await backend.status({ probe: true })
  assert.equal(probed.probe.folderCheck.status, 'empty')
})

test('budgetErrorNotPartial：maxNotes=10 的预算跑 500 篇 → OBSIDIAN_BUDGET_EXCEEDED，不是部分成功', async () => {
  const backend = injectedBackend(big)
  const searchBudget = new ObsidianBudget({ timeoutMs: 60_000, maxNotes: 10 })
  const beforeSearch = big.state.requests.length
  await assert.rejects(() => backend.search('扫描标记', { budget: searchBudget }), codeIs('OBSIDIAN_BUDGET_EXCEEDED'))
  assert.ok(searchBudget.notes <= 11, '第 11 篇即中止（10 篇成功 + 1 次触顶）')
  assert.ok(big.state.requests.length - beforeSearch < 521, '预算触顶后提前中止，没有扫完全库')

  const listBudget = new ObsidianBudget({ timeoutMs: 60_000, maxNotes: 10 })
  await assert.rejects(() => backend.list('', { budget: listBudget }), codeIs('OBSIDIAN_BUDGET_EXCEEDED'))
  assert.ok(listBudget.notes <= 11)
})

test('读取错误不降级：404 以外向上抛；扫描间隙 404 只跳过该篇', async () => {
  const fx = await makeFixture()
  try {
    // 目录列举正常、笔记读取全部 TARGET_MISMATCH → search 必须向上抛，不降级为部分/空结果
    const backend = injectedBackend(fx)
    fx.state.lieAboutPath = true
    await assert.rejects(() => backend.search('第一行'), codeIs('OBSIDIAN_TARGET_MISMATCH'))
    fx.state.lieAboutPath = false
    assert.equal((await backend.search('第一行')).total, 1, '对照组：正常时能命中')

    // 扫描间隙被删（404）：跳过该篇，其余文档照常命中
    const gap = new ObsidianBackend(effectiveFor(fx.origin), {
      client: {
        origin: fx.origin,
        folderSegments: [FOLDER],
        async listDir(segments) {
          return segments.length === 0
            ? [{ name: '主题', kind: 'dir' }]
            : [
                { name: 'a.md', kind: 'file' },
                { name: 'b.md', kind: 'file' },
              ]
        },
        async readNote(segments) {
          if (segments.join('/') === '主题/a.md') throw new LibraryError('OBSIDIAN_NOT_FOUND', '扫描间隙被删')
          return { path: segments.join('/'), content: '# B\n第一行内容', stat: { mtime: 1, size: 20 }, version: null }
        },
      },
    })
    const survived = await gap.search('第一行内容')
    assert.equal(survived.total, 1, '404 的那篇被跳过，另一篇照常命中')
    assert.equal(survived.hits[0].path, '主题/b.md')
  } finally {
    await fx.close()
  }
})

test('status：无 probe 零出站；probe 恰好 2 个请求；probe 失败折叠进 probe 不抛', async () => {
  const fx = await makeFixture()
  try {
    const backend = injectedBackend(fx)
    const before = fx.state.requests.length

    const state = await backend.status()
    assert.equal(fx.state.requests.length, before, '无 probe 必须零出站')
    assert.equal(state.mode, 'obsidian')
    assert.equal(state.url, fx.origin)
    assert.equal(state.folder, FOLDER)
    assert.equal(state.timeoutMs, 8000)
    assert.equal(state.access, 'read')
    assert.deepEqual(state.publish, { supported: false })
    assert.equal(state.writeCapability.requested, 'read')
    assert.equal(state.writeCapability.create, false)
    assert.equal(state.writeCapability.update, false)
    assert.equal(state.writeCapability.scopeDeclared, false)
    assert.equal(state.writeCapability.verified, false, '无 probe 时实际写能力未验证')
    assert.ok(state.writeCapability.reason, '写能力未解锁时给出可读原因')
    assert.equal(state.files, undefined, '不扫描就没有文件数（诚实省略）')

    const probed = await backend.status({ probe: true })
    assert.equal(fx.state.requests.length, before + 2, 'probe 恰好 2 个请求：GET / + 列举配置目录')
    assert.equal(probed.probe.ok, true)
    assert.equal(probed.probe.read, true)
    assert.equal(probed.probe.write, null, '不做写探针')
    assert.equal(probed.probe.versions, '5.6.0')
    assert.equal(probed.probe.folderCheck.status, 'ok')
    assert.ok(Number.isFinite(probed.probe.latencyMs))
    assert.equal(probed.writeCapability.verified, false, '白名单为空（生产接线不传）→ 实际写能力未验证')
    assert.equal(probed.writeCapability.create, false)

    // 注入已实证版本白名单（模拟隔离实证）+ 独占声明（任务 3 前直接置字段模拟 env 解析结果）
    const verified = injectedBackend(fx, { access: 'create', verifiedPluginVersions: ['5.6.0'] })
    verified.exclusiveWriteScope = { origin: fx.origin, folderSegments: [FOLDER] }
    const verifiedState = await verified.status({ probe: true })
    assert.equal(verifiedState.writeCapability.verified, true)
    assert.equal(verifiedState.writeCapability.create, true)
    assert.equal(verifiedState.writeCapability.reason, undefined)

    const wrongVersion = injectedBackend(fx, { access: 'create', verifiedPluginVersions: ['5.7.0'] })
    wrongVersion.exclusiveWriteScope = { origin: fx.origin, folderSegments: [FOLDER] }
    const wrongState = await wrongVersion.status({ probe: true })
    assert.equal(wrongState.writeCapability.create, false)
    assert.ok(/未验证|白名单/.test(wrongState.writeCapability.reason), wrongState.writeCapability.reason)

    fx.state.failAuth = true
    const failed = await backend.status({ probe: true })
    assert.equal(failed.probe.ok, false, 'probe 失败折叠进 probe:{ok:false}，不向上抛')
    assert.equal(failed.probe.code, 'OBSIDIAN_AUTH_FAILED')
  } finally {
    await fx.close()
  }
})

test('工厂：obsidian → ObsidianBackend；缺令牌构造不抛、ensureReady 抛 TOKEN_MISSING 且零出站；签名变化换实例', async () => {
  const fx = await makeFixture()
  const saved = {
    token: process.env[TOKEN_ENV],
    origin: process.env[TOKEN_ORIGIN_ENV],
    allowHttp: process.env[ALLOW_HTTP_ENV],
  }
  const setEnv = (token, origin, allowHttp) => {
    if (token === undefined) delete process.env[TOKEN_ENV]
    else process.env[TOKEN_ENV] = token
    if (origin === undefined) delete process.env[TOKEN_ORIGIN_ENV]
    else process.env[TOKEN_ORIGIN_ENV] = origin
    if (allowHttp === undefined) delete process.env[ALLOW_HTTP_ENV]
    else process.env[ALLOW_HTTP_ENV] = allowHttp
  }
  try {
    // 生产路径：令牌来自启动环境，工厂构造真 client 并可用
    setEnv(TOKEN, fx.origin, '1')
    const effective = effectiveFor(fx.origin)
    const backend = createBackend(effective, { logger: () => {} })
    assert.ok(backend instanceof ObsidianBackend)
    assert.deepEqual(backend.describe(), { mode: 'obsidian', root: FOLDER, url: fx.origin })
    const before = fx.state.requests.length
    await backend.ensureReady()
    assert.equal(fx.state.requests.length, before, 'ensureReady 零出站')
    const found = await backend.search('第一行内容')
    assert.equal(found.total, 1)
    assert.equal(found.hits[0].path, '主题/a.md')

    // 缺令牌：构造不抛（错误暂存），ensureReady 抛出可读契约错误，仍然零出站
    setEnv(undefined, undefined, '1')
    const broken = createBackend(effectiveFor(fx.origin), { logger: () => {} })
    assert.ok(broken instanceof ObsidianBackend)
    const beforeBroken = fx.state.requests.length
    await assert.rejects(() => broken.ensureReady(), codeIs('OBSIDIAN_TOKEN_MISSING'))
    assert.equal(fx.state.requests.length, beforeBroken, '配置坏掉时也零出站')

    // BackendPool：obsidian 签名变化 → 换实例
    const pool = new BackendPool({ logger: () => {} })
    const sig = signatureOf(effective)
    const first = pool.get(effective, sig)
    assert.ok(pool.get(effective, sig) === first, '同签名复用同一实例')
    const other = effectiveFor('http://127.0.0.1:27299')
    const otherSig = signatureOf(other)
    assert.notEqual(sig, otherSig, 'obsidian.url 变化必须改变签名')
    assert.ok(pool.get(other, otherSig) !== first, '签名变化换新实例')
  } finally {
    setEnv(saved.token, saved.origin, saved.allowHttp)
    await fx.close()
  }
})

test('read 四分支 + lines/maxBytes 与本地一致 + 上游无版本时不发 version', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aml-obs-read-'))
  writeTreeToDisk(root)
  const fx = await makeFixture(fixtureFilesFromTree())
  try {
    const backend = injectedBackend(fx)
    // 本地与 obsidian 的可比字段（mtime 来源不同：本地 fs vs note JSON stat，剔除）
    const comparable = (result) => ({
      path: toPosix(result.path),
      size: result.size,
      totalLines: result.totalLines,
      from: result.from,
      to: result.to,
      frontmatter: result.frontmatter,
      content: result.content,
    })

    // 1) 精确路径
    const exact = await backend.read('主题/踩坑.md')
    assert.deepEqual(comparable(readLocal(root, path.join('主题', '踩坑.md'))), comparable(exact))
    assert.ok(exact.version, '上游有内容版本 → 结果带 version')

    // 2) 片段（唯一归一化包含）
    const frag = await backend.read('Notes')
    assert.deepEqual(comparable(readLocal(root, path.join('经验库', 'Notes.md'))), comparable(frag))
    assert.ok(frag.version)
    assert.ok(backend.versionRegistry.get(frag.version), '片段命中的读取同样登记版本')

    // 3) 歧义（候选路径已在 respectsScopeAndExactMatch 里验证）
    await assert.rejects(() => backend.read('踩坑'), codeIs('AMBIGUOUS_PATH'))
    await assert.rejects(() => backend.read('踩坑.md'), e =>
      e.code === 'AMBIGUOUS_PATH' && e.details.candidates.includes('主题/踩坑.md') && e.details.candidates.includes('经验库/踩坑.md'))

    // 4) 不存在
    await assert.rejects(() => backend.read('完全不存在zzz'), codeIs('FILE_NOT_FOUND'))

    // lines / maxBytes 行为与本地一致
    const part = await backend.read('经验库/踩坑.md', { lines: '1-2' })
    assert.deepEqual(comparable(readLocal(root, path.join('经验库', '踩坑.md'), { lines: '1-2' })), comparable(part))
    await assert.rejects(() => backend.read('经验库/踩坑.md', { maxBytes: 10 }), codeIs('FILE_TOO_LARGE'))
    const withLines = await backend.read('经验库/踩坑.md', { maxBytes: 10, lines: '1-3' })
    assert.equal(withLines.from, 1, '带 lines 时 maxBytes 不生效（与本地同语义）')

    // 上游 version 为 null → 结果不含 version 字段（不给可更新版本）
    const stub = new ObsidianBackend(effectiveFor(fx.origin), {
      client: {
        origin: fx.origin,
        folderSegments: [FOLDER],
        async readNote(segments) {
          return { path: segments.join('/'), content: '# 正文\n第二行', stat: { mtime: 42, size: 20 }, version: null }
        },
        async listDir() {
          return []
        },
      },
    })
    const noVersion = await stub.read('主题/踩坑.md')
    assert.equal(noVersion.path, '主题/踩坑.md')
    assert.ok(!('version' in noVersion), '拿不到可信内容版本时不得签发 version')
  } finally {
    await fx.close()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('查询契约：Obsidian 文件名、无元数据 H1、列表排序/limit 与正文预览', async () => {
  const fx = await makeFixture(new Map([
    [FOLDER + '/notes/b.md', '第一行\n# 议程\n正文才有'],
    [FOLDER + '/notes/a.md', '# 开始'],
    [FOLDER + '/notes/c.md', '# 结尾'],
  ]))
  try {
    const backend = injectedBackend(fx)
    const result = await backend.search('议程', {titlesOnly:true})
    assert.equal(result.total, 1)
    assert.deepEqual(result.hits[0].matches, [{line:2, text:'# 议程'}])
    assert.equal((await backend.search('正文才有', {titlesOnly:true})).total, 0)
    assert.deepEqual((await backend.search('b.md', {titlesOnly:true})).hits[0].matches, [])
    const before = fx.state.requests.length
    const list = await backend.list('notes', {limit:1})
    assert.deepEqual(list.entries.map(e => e.path), ['notes/a.md'])
    assert.equal(list.entries[0].title, '开始')
    assert.equal(fx.state.requests.length - before, 2, '只取目录清单和选中笔记')
  } finally { await fx.close() }
})

test('查询契约：本地、WebDAV 镜像、Obsidian 同一组检索/目录/歧义/精确读取', async (t) => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'aml-parity-three-'))
  t.after(() => fs.rmSync(parent, {recursive:true, force:true}))
  const local = path.join(parent, 'vault'), mirror = path.join(parent, 'mirror')
  const files = [['a/note.md', '# 周记\r\n会议内容'], ['a/agenda.md', '# 工单\r\n会议内容'], ['b/note.md', '# 周记\r\n正文']]
  const dav = await startFakeDav()
  t.after(() => dav.close())
  for (const [rel,content] of files) {
    fs.mkdirSync(path.dirname(path.join(local,rel)), {recursive:true})
    fs.writeFileSync(path.join(local,rel),content)
    dav.files.set(rel, Buffer.from(content))
  }
  const obs = await makeFixture(new Map(files.map(([rel,content])=>[FOLDER+'/'+rel,content])))
  t.after(() => obs.close())
  const localBackend = new LocalBackend({local:{root:local}})
  const cloud = new CloudBackend(resolveEffective(readConfig({mode:'cloud',cloud:{
    url:dav.url, username:'tester', password:'secret', cacheDir:mirror, refreshTtlMs:60000, retries:0,
  }}), {env:{},legacy:null}))
  const observed = []
  for (const backend of [localBackend, cloud, injectedBackend(obs)]) {
    const titles = await backend.search('周记', {titlesOnly:true})
    const listing = await backend.list('a', {limit:1})
    await assert.rejects(() => backend.read('note.md'), e=>e.code==='AMBIGUOUS_PATH' &&
      e.details.candidates.join('|')==='a/note.md|b/note.md')
    const exact = await backend.read('a/note.md', {lines:'2-2'})
    observed.push({hits:titles.hits,paths:listing.entries.map(e=>e.path),title:listing.entries[0].title,
      path:exact.path,content:exact.content})
  }
  assert.deepEqual(observed[0], observed[1])
  assert.deepEqual(observed[1], observed[2])
  assert.deepEqual(observed[0].paths,['a/agenda.md'])
  assert.match(observed[0].content,/会议内容/)
})
