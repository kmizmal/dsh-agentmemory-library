/**
 * 检索 / 列表 / 读取 / 写入的单测 —— 全部在临时库根上跑，不碰真库。
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { LocalBackend } from '../lib/backend.mjs'
import { frontmatterOf } from '../lib/frontmatter.mjs'
import { rebuildIndex } from '../skills/agentmemory-library/scripts/local-index.mjs'
import {
  allMarkdown,
  formatReadDocument,
  HARD_MAX_READ_BYTES,
  listDir,
  listResult,
  QUERY_LIMITS,
  loadIndex,
  pickDocumentPath,
  readFile,
  resolveFile,
  search,
  searchDocuments,
} from '../lib/search.mjs'
import { writeFile } from '../lib/publish.mjs'
import { LibraryError } from '../lib/paths.mjs'

const doc = (fm, body) => `---\n${fm}\n---\n${body}`

function makeLibrary() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aml-lib-'))
  fs.mkdirSync(path.join(root, '主题'), { recursive: true })
  fs.mkdirSync(path.join(root, '经验库'), { recursive: true })
  fs.writeFileSync(path.join(root, '00 总览.md'), doc('summary: 库首页\ndate: 2026-11-05', '# 总览\ncopyparty 是新的 WebDAV 真源'))
  fs.writeFileSync(
    path.join(root, '主题', 'copyparty 自建资料库.md'),
    doc(['summary: 用 uv 装 copyparty 替代 cf-fs', 'date: 2026-11-04', 'tags:', '  - copyparty', '  - webdav'].join('\n'), '# copyparty 主题\n\ndav-inf 必须开\ncopyparty 覆盖写需要 daw'),
  )
  fs.writeFileSync(
    path.join(root, '经验库', '踩坑.md'),
    doc(['summary: 环境结论', 'tags: [linux]'].join('\n'), '# 踩坑\n\ncopyparty 的 -ss 会打开 vague-403'),
  )
  fs.writeFileSync(path.join(root, '_index.json'), JSON.stringify({ total: 3, files: [] }))
  fs.writeFileSync(path.join(root, '_索引.md'), '# 索引')
  fs.writeFileSync(path.join(root, '.hidden.md'), doc('summary: 不该出现', '# 隐藏'))
  return root
}

const codeOf = (fn) => {
  try {
    fn()
    return undefined
  } catch (e) {
    assert.ok(e instanceof LibraryError, `期望 LibraryError，收到 ${e?.name}: ${e?.message}`)
    return e.code
  }
}

test('遍历跳过点文件与索引生成物', () => {
  const root = makeLibrary()
  const rels = allMarkdown(root).map((f) => f.rel).sort()
  assert.deepEqual(rels, ['00 总览.md', '主题/copyparty 自建资料库.md', '经验库/踩坑.md'].sort())
})

test('全文检索：单词命中', () => {
  const root = makeLibrary()
  const r = search(root, 'copyparty')
  assert.equal(r.total, 3)
  assert.ok(r.hits.every((h) => h.matches.length > 0))
})

test('全文检索：多词 AND（同一行内同时出现）', () => {
  const root = makeLibrary()
  const r = search(root, 'copyparty daw')
  assert.equal(r.total, 1)
  assert.equal(r.hits[0].matches.length, 1, 'AND 是按行匹配，不是按文件')
  assert.equal(r.hits[0].path, '主题/copyparty 自建资料库.md')
})

test('全文检索：tag 过滤', () => {
  const root = makeLibrary()
  const r = search(root, 'copyparty', { tag: 'webdav' })
  assert.equal(r.total, 1)
  assert.deepEqual(r.hits[0].tags, ['copyparty', 'webdav'])
})

test('全文检索：titlesOnly 只看 frontmatter', () => {
  const root = makeLibrary()
  const hit = search(root, '替代', { titlesOnly: true })
  assert.equal(hit.total, 1, 'summary 里有「替代」')
  const miss = search(root, 'dav-inf', { titlesOnly: true })
  assert.equal(miss.total, 0, 'dav-inf 只在正文里')
})

test('全文检索：limit 截断但 total 保留全量', () => {
  const root = makeLibrary()
  const r = search(root, 'copyparty', { limit: 2 })
  assert.equal(r.total, 3)
  assert.equal(r.hits.length, 2)
})

test('空 query 被拒', () => {
  const root = makeLibrary()
  assert.equal(codeOf(() => search(root, '   ')), 'EMPTY_QUERY')
})

test('路径片段解析：精确 / basename / 唯一包含 / 多义', () => {
  const root = makeLibrary()
  assert.equal(path.basename(resolveFile(root, '00 总览.md')), '00 总览.md')
  assert.equal(path.basename(resolveFile(root, '踩坑.md')), '踩坑.md')
  assert.equal(path.basename(resolveFile(root, '自建资料库')), 'copyparty 自建资料库.md')
  assert.equal(codeOf(() => resolveFile(root, '不存在的')), undefined, '找不到时返回 undefined 而不是抛')
  assert.equal(resolveFile(root, '不存在的'), undefined)
})

test('读取：整篇与行区间', () => {
  const root = makeLibrary()
  const whole = readFile(root, '踩坑.md')
  assert.equal(whole.frontmatter.summary, '环境结论')
  assert.equal(whole.totalLines, whole.to - whole.from + 1)
  assert.ok(whole.content.includes('vague-403'))
  const part = readFile(root, '踩坑.md', { lines: '1-2' })
  assert.equal(part.from, 1)
  assert.equal(part.to, 2)
  assert.ok(part.content.split('\n').length === 2)
})

test('读取：行号越界回退到尾部而不是报错', () => {
  const root = makeLibrary()
  const r = readFile(root, '踩坑.md', { lines: '9999' })
  assert.equal(r.from, r.totalLines)
  assert.ok(r.to >= r.from)
})

test('读取：超大文件必须指定 lines', () => {
  const root = makeLibrary()
  assert.equal(codeOf(() => readFile(root, '踩坑.md', { maxBytes: 10 })), 'FILE_TOO_LARGE')
  assert.equal(codeOf(() => readFile(root, '踩坑.md', { maxBytes: 10, lines: '1-3' })), undefined)
})

test('读取：越界路径被拒', () => {
  const root = makeLibrary()
  assert.equal(codeOf(() => readFile(root, '../../../etc/passwd')), 'PATH_ESCAPES_LIBRARY')
})

test('列表：有 dir 列该目录，无 dir 按 mtime 倒序', () => {
  const root = makeLibrary()
  const dir = listDir(root, '主题')
  assert.equal(dir.length, 1)
  assert.equal(dir[0].kind, 'file')
  assert.equal(dir[0].title, 'copyparty 主题')
  const recent = listDir(root, '', { limit: 2 })
  assert.equal(recent.length, 2)
  assert.equal(codeOf(() => listDir(root, '不存在')), 'DIR_NOT_FOUND')
})

test('索引读取：坏 JSON 返回 undefined 而不是抛', () => {
  const root = makeLibrary()
  assert.equal(loadIndex(root).total, 3)
  fs.writeFileSync(path.join(root, '_index.json'), '{ 坏掉的')
  assert.equal(loadIndex(root), undefined)
})

test('写入：新建 / 覆盖 / 内容相同短路 / create 拒绝覆盖 / append', () => {
  const root = makeLibrary()
  const made = (body) => doc('summary: 测试笔记\ndate: 2026-01-01\ntags: [测试]', body)
  const created = writeFile(root, '主题/新文件.md', made('# 新\n'))
  assert.deepEqual({ changed: created.changed, mode: created.mode }, { changed: true, mode: 'overwrite' })
  assert.ok(fs.existsSync(path.join(root, '主题', '新文件.md')))

  const again = writeFile(root, '主题/新文件.md', made('# 新\n'))
  assert.equal(again.changed, false, '内容一致不应触发写盘')

  const overwrittenContent = made('# 改过\n')
  const overwritten = writeFile(root, '主题/新文件.md', overwrittenContent)
  assert.equal(overwritten.changed, true)
  assert.equal(fs.readFileSync(path.join(root, '主题', '新文件.md'), 'utf8'), overwrittenContent)

  assert.equal(codeOf(() => writeFile(root, '主题/新文件.md', 'x', { mode: 'create' })), 'FILE_EXISTS')

  const appendedContent = made('a\n')
  writeFile(root, '主题/追加.md', appendedContent, { mode: 'append' })
  writeFile(root, '主题/追加.md', 'b\n', { mode: 'append' })
  assert.equal(fs.readFileSync(path.join(root, '主题', '追加.md'), 'utf8'), `${appendedContent}b\n`)
})

test('写入：越界 / 索引生成物 / 目录被拒', () => {
  const root = makeLibrary()
  assert.equal(codeOf(() => writeFile(root, '../evil.md', 'x')), 'PATH_ESCAPES_LIBRARY')
  assert.equal(codeOf(() => writeFile(root, '/tmp/evil.md', 'x')), 'ABSOLUTE_PATH_NOT_ALLOWED')
  assert.equal(codeOf(() => writeFile(root, '_index.json', 'x')), 'INDEX_FILE_WRITE_REFUSED')
  assert.equal(codeOf(() => writeFile(root, '_索引.md', 'x')), 'INDEX_FILE_WRITE_REFUSED')
  assert.equal(codeOf(() => writeFile(root, '主题', 'x')), 'TARGET_IS_DIR')
  assert.equal(codeOf(() => writeFile(root, 'x.md', 123)), 'BAD_CONTENT')
})

test('写入：符号链接被拒（防写穿库外）', () => {
  const root = makeLibrary()
  const outside = path.join(os.tmpdir(), `aml-outside-${process.pid}.md`)
  fs.writeFileSync(outside, 'outside\n')
  const link = path.join(root, '链接.md')
  fs.symlinkSync(outside, link)
  assert.equal(codeOf(() => writeFile(root, '链接.md', 'x')), 'SYMLINK_WRITE_REFUSED')
  fs.rmSync(outside, { force: true })
})

test('写入：不留临时文件', () => {
  const root = makeLibrary()
  writeFile(root, '主题/原子.md', doc('summary: 原子写入\ndate: 2026-01-01\ntags: [测试]', '# 原子\n'))
  const leftovers = fs.readdirSync(path.join(root, '主题')).filter((n) => n.startsWith('.tmp-'))
  assert.deepEqual(leftovers, [])
})

test('写入后能被检索到（同一份实现闭环）', () => {
  const root = makeLibrary()
  writeFile(root, '主题/闭环.md', doc('summary: 闭环验证\ndate: 2026-01-01\ntags: [测试]', '# 闭环\n\n独特标记 zzzqqq'))
  const r = search(root, 'zzzqqq')
  assert.equal(r.total, 1)
  assert.equal(r.hits[0].path, '主题/闭环.md')
})

test('limit：0 / 负数被钳到 1，不会把整库命中塞回模型', () => {
  const root = makeLibrary()
  const zero = search(root, 'copyparty', { limit: 0 })
  assert.equal(zero.total, 3)
  assert.equal(zero.hits.length, 1)
  const negative = search(root, 'copyparty', { limit: -5 })
  assert.equal(negative.hits.length, 1)
  const huge = search(root, 'copyparty', { limit: 10_000 })
  assert.equal(huge.hits.length, 3)
})

test('listDir：悬空符号链接只跳过该项，不让整个列表失败', () => {
  const root = makeLibrary()
  fs.symlinkSync(path.join(root, '不存在的目标.md'), path.join(root, '悬空.md'))
  const entries = listDir(root, '')
  assert.ok(entries.some((e) => e.path.includes('00 总览.md')))
  assert.equal(entries.some((e) => e.path.includes('悬空.md')), false)
})

test('readFile：超过硬上限的文件即使带 lines 也拒绝（防止整篇读进内存）', () => {
  const root = makeLibrary()
  fs.writeFileSync(path.join(root, '大文件.md'), Buffer.alloc(17 * 1024 * 1024, 0x61))
  assert.equal(codeOf(() => readFile(root, '大文件.md', { lines: '1-2' })), 'FILE_TOO_LARGE')
})

// ---------------------------------------------------------------------------
// 纯函数抽取 parity：searchDocuments / formatReadDocument / pickDocumentPath
// 与本地 fs 版本（search / readFile / resolveFile）必须产出完全一致的结果——
// 远程（Obsidian）后端只拿得到纯函数，语义漂移必须在这里被挡住。
// ---------------------------------------------------------------------------

/** parity 夹具：中文、空格、同名 basename、归一化包含歧义、长文（lines 区间用）。 */
function makeParityLibrary() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aml-parity-'))
  fs.mkdirSync(path.join(root, '主题'), { recursive: true })
  fs.mkdirSync(path.join(root, '经验库'), { recursive: true })
  fs.writeFileSync(path.join(root, '00 总览.md'), doc('summary: 库首页\ndate: 2026-11-05', '# 总览\n中文检索关键词在正文'))
  fs.writeFileSync(
    path.join(root, '主题', '网络调试.md'),
    doc(['summary: 网络调试总结', 'tags: [网络]'].join('\n'), '# 网络调试\n中文检索关键词 出现在这一行'),
  )
  fs.writeFileSync(
    path.join(root, '主题', '网络调试笔记.md'),
    doc('summary: 笔记', '# 网络调试笔记\n中文检索关键词在另一行'),
  )
  fs.writeFileSync(path.join(root, '主题', '踩坑.md'), doc('summary: 主题踩坑', '# 踩坑\n中文检索关键词 主题版'))
  fs.writeFileSync(
    path.join(root, '经验库', '踩坑.md'),
    doc('summary: 经验踩坑\ntags: [linux]', '# 踩坑\n中文检索关键词 经验版'),
  )
  fs.writeFileSync(path.join(root, '经验库', 'Notes.md'), doc('summary: ascii notes', '# Notes\n中文检索关键词 in ascii file'))
  const longBody = Array.from({ length: 50 }, (v, i) => `第${i + 1}行 中文检索关键词`).join('\n')
  fs.writeFileSync(path.join(root, '经验库', '长文.md'), doc('summary: 长文', longBody))
  return root
}

const collectDocs = (root) =>
  allMarkdown(root).map((f) => ({
    path: f.rel,
    content: fs.readFileSync(f.abs, 'utf8'),
    size: f.size,
    mtime: f.mtime,
  }))

/** 惰性版本：逐个 yield，验证 searchDocuments 对生成器与数组一视同仁。 */
function* lazyDocs(root) {
  for (const f of allMarkdown(root)) {
    yield { path: f.rel, content: fs.readFileSync(f.abs, 'utf8'), size: f.size, mtime: f.mtime }
  }
}

/** 与 codeOf 同形，但返回整个错误对象（parity 要比对 message 里的候选列表）。 */
const errorOf = (fn) => {
  try {
    fn()
    return undefined
  } catch (e) {
    return e
  }
}

test('searchDocuments parity：数组与惰性生成器都和 search 逐字节一致', () => {
  const root = makeParityLibrary()
  const cases = [
    ['中文检索关键词', {}],
    ['中文检索关键词 主题版', {}],
    ['中文检索关键词', { tag: 'linux' }],
    ['中文检索关键词', { tag: '不存在的标签' }],
    ['网络调试总结', { titlesOnly: true }],
    ['中文检索关键词', { limit: 2 }],
    ['中文检索关键词', { limit: 0 }],
    ['中文检索关键词', { maxMatches: 2 }],
    ['中文检索关键词 经验版', {}],
    ['不存在的词', {}],
  ]
  for (const [q, opts] of cases) {
    const expected = JSON.stringify(search(root, q, opts))
    assert.equal(
      expected,
      JSON.stringify(searchDocuments(collectDocs(root), q, opts)),
      `数组版不一致：query=${q} opts=${JSON.stringify(opts)}`,
    )
    assert.equal(
      expected,
      JSON.stringify(searchDocuments(lazyDocs(root), q, opts)),
      `生成器版不一致：query=${q} opts=${JSON.stringify(opts)}`,
    )
  }
})

test('searchDocuments：EMPTY_QUERY 与畸形文档防御性跳过', () => {
  const root = makeParityLibrary()
  assert.equal(codeOf(() => searchDocuments(collectDocs(root), '   ')), 'EMPTY_QUERY', '空 query 与 search 同样抛 EMPTY_QUERY')
  assert.equal(codeOf(() => searchDocuments([], '任意词')), undefined, '空文档流不是错误，只是 0 命中')
  const good = collectDocs(root)[0]
  const r = searchDocuments(
    [null, undefined, 42, { content: 'x' }, { path: 'a.md' }, { path: 'a.md', content: 123 }, good],
    '中文检索关键词',
  )
  assert.equal(r.total, 1, '畸形文档逐个跳过，只留下合法的那篇')
  assert.equal(r.hits[0].path, good.path)
  function* mixed() {
    yield null
    yield { path: 'x.md' }
    yield good
  }
  assert.equal(searchDocuments(mixed(), '中文检索关键词').total, 1, '生成器中途的畸形文档同样跳过')
})

test('formatReadDocument parity：整篇 / 行区间 / 越界 / 非法 lines / maxBytes', () => {
  const root = makeParityLibrary()
  const rel = '经验库/长文.md'
  const abs = path.join(root, rel)
  const st = fs.statSync(abs)
  const mkDoc = () => ({ path: rel, content: fs.readFileSync(abs, 'utf8'), size: st.size, mtime: st.mtimeMs })
  for (const opts of [undefined, { lines: '10' }, { lines: '10-40' }, { lines: '9999' }, { lines: '10-5' }]) {
    assert.equal(
      JSON.stringify(readFile(root, rel, opts)),
      JSON.stringify(formatReadDocument(mkDoc(), opts)),
      `结果不一致：opts=${opts === undefined ? '整篇' : JSON.stringify(opts)}`,
    )
  }
  const libBadLines = errorOf(() => readFile(root, rel, { lines: 'abc' }))
  const pureBadLines = errorOf(() => formatReadDocument(mkDoc(), { lines: 'abc' }))
  assert.equal(libBadLines.code, 'BAD_LINES')
  assert.equal(pureBadLines.code, 'BAD_LINES')
  assert.equal(libBadLines.message, pureBadLines.message)
  const libTooBig = errorOf(() => readFile(root, rel, { maxBytes: 10 }))
  const pureTooBig = errorOf(() => formatReadDocument(mkDoc(), { maxBytes: 10 }))
  assert.equal(libTooBig.code, 'FILE_TOO_LARGE')
  assert.equal(pureTooBig.code, 'FILE_TOO_LARGE')
  assert.equal(libTooBig.message, pureTooBig.message, 'maxBytes 错误消息逐字一致')
  assert.equal(errorOf(() => formatReadDocument(mkDoc(), { maxBytes: 10, lines: '1-3' })), undefined, '带 lines 时 maxBytes 不生效')
})

test('formatReadDocument：size 超 16MiB 硬上限直接 FILE_TOO_LARGE（mock size，不真造大文件）', () => {
  const doc = { path: '大.md', content: '小正文', size: HARD_MAX_READ_BYTES + 1, mtime: 0 }
  const bare = errorOf(() => formatReadDocument(doc))
  assert.equal(bare.code, 'FILE_TOO_LARGE')
  assert.ok(bare.message.includes(String(HARD_MAX_READ_BYTES)), '消息里给出硬上限数值')
  const withLines = errorOf(() => formatReadDocument(doc, { lines: '1-2' }))
  assert.equal(withLines.code, 'FILE_TOO_LARGE', '带 lines 也不豁免硬上限')
  assert.equal(withLines.message, bare.message)
})

test('pickDocumentPath parity：精确 / basename / 唯一包含 / 歧义候选一致 / 无命中', () => {
  const root = makeParityLibrary()
  const paths = allMarkdown(root).map((f) => f.rel)
  const relOfResolve = (frag) => {
    const abs = resolveFile(root, frag)
    return abs ? path.relative(root, abs).split(path.sep).join('/') : undefined
  }
  // 命中层一一对齐：精确 rel、basename（含大小写不敏感）、唯一归一化包含
  for (const frag of ['00 总览.md', '经验库/踩坑.md', 'notes.md', '长文', '网络调试笔记']) {
    assert.equal(pickDocumentPath(paths, frag), relOfResolve(frag), `frag=${frag}`)
  }
  // 无命中：两边都 undefined
  assert.equal(pickDocumentPath(paths, '不存在xyz'), undefined)
  assert.equal(relOfResolve('不存在xyz'), undefined)
  // 歧义：错误码与候选列表（含顺序）逐字一致
  for (const frag of ['踩坑.md', '踩坑', '网络调试']) {
    const fromLib = errorOf(() => resolveFile(root, frag))
    const fromPure = errorOf(() => pickDocumentPath(paths, frag))
    assert.equal(fromLib.code, 'AMBIGUOUS_PATH', `frag=${frag}`)
    assert.equal(fromPure.code, 'AMBIGUOUS_PATH', `frag=${frag}`)
    assert.equal(fromPure.message, fromLib.message, `frag=${frag} 的候选列表与 resolveFile 不一致`)
  }
})

test('查询契约：精确路径优先，同名候选按相对路径排序', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aml-query-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  for (const dir of ['A', 'B']) {
    fs.mkdirSync(path.join(root, dir))
    fs.writeFileSync(path.join(root, dir, 'daily.md'), '# ' + dir)
  }
  assert.throws(() => readFile(root, 'daily.md'), e =>
    e.code === 'AMBIGUOUS_PATH' && e.details.candidates.join('|') === 'A/daily.md|B/daily.md')
  fs.writeFileSync(path.join(root, 'daily.md'), '# root')
  assert.equal(readFile(root, 'daily.md').path, 'daily.md')
  assert.equal(readFile(root, 'B/daily.md').path, 'B/daily.md')
})

test('查询契约：无 frontmatter 的 H1、文件名可命中，文件名不编造证据行', () => {
  const docs = [{path: 'weekly.md', content: '开头\r\n# 核对单\r\n正文-only\r\n核对单'}]
  const opts = {titlesOnly: true}
  const hit = searchDocuments(docs, '核对单', opts).hits[0]
  assert.equal(hit.title, '核对单')
  assert.deepEqual(hit.matches, [{line: 2, text: '# 核对单'}])
  assert.equal(hit.matchCount, 1)
  assert.deepEqual(searchDocuments(docs, 'weekly.md', opts).hits[0].matches, [])
  assert.equal(searchDocuments(docs, '正文-only', opts).total, 0)
})

test('查询契约：扫描跳过大笔记仍报告其余命中，浅列表明确标记元数据限制', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aml-budget-'))
  t.after(() => fs.rmSync(root, {recursive: true, force: true}))
  fs.mkdirSync(path.join(root, 'notes'))
  fs.writeFileSync(path.join(root, 'notes', 'a.md'), 'x'.repeat(QUERY_LIMITS.fileBytes + 1) + '\n# 尾部')
  fs.writeFileSync(path.join(root, 'notes', 'b.md'), '# 正常\nfixture keyword')
  const result = search(root, 'fixture keyword')
  assert.equal(result.partial, true)
  assert.ok(result.warning)
  assert.deepEqual(result.hits.map(h => h.path), ['notes/b.md'])
  const listing = listResult(root, 'notes', {limit: 1})
  assert.equal(listing.partial, true)
  assert.equal(listing.entries.length, 1)
  assert.equal(listing.entries[0].metadataPartial, true)
  assert.equal(listing.entries[0].title, '')
  assert.ok(readFile(root, 'notes/a.md', {lines: '2-2'}).content.endsWith('# 尾部'))
  assert.throws(() => readFile(root, 'notes/a.md', {lines: '1-1'}), e => e.code === 'FILE_TOO_LARGE')
})

test('查询契约：未提供可信 size 也按 UTF-8 字节计算软上限；计数不受预览限制', () => {
  const doc = { path: 'a.md', content: '甲甲甲\n甲甲\n甲\n', size: 0 }
  assert.throws(() => formatReadDocument(doc, {maxBytes: 8}), e => e.code === 'FILE_TOO_LARGE')
  const hit = searchDocuments([doc], '甲', {maxMatches: 1}).hits[0]
  assert.equal(hit.matchCount, 3)
  assert.equal(hit.matches.length, 1)
})

const metadataView = ({title, summary, date, tags, issues}) => ({title, summary, date, tags, ...(issues ? {issues} : {})})
const expectIssues = [{code: 'MISSING_DATE', field: 'date', line: 1}]

test('sameMetadataAcrossConsumers：合法字段一致，历史异常带安全诊断且行号不漂移', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aml-consumers-'))
  t.after(() => fs.rmSync(root, {recursive: true, force: true}))
  fs.mkdirSync(path.join(root, '主题'))
  const legal = [
    '---', 'summary: "合法摘要: 含冒号"', 'date: 2026-02-28', 'tags: ["a,b", c]', 'project: 项目甲', 'custom: 保留键', '---',
    '', '# 标题', '', '第一行', '正文标记',
  ].join('\n')
  const legacy = ['---', 'summary: 历史摘要', 'tags: [旧, 笔记]', '---', '', '# 历史', '', '旧正文标记'].join('\n')
  fs.writeFileSync(path.join(root, '主题', '合法.md'), legal)
  fs.writeFileSync(path.join(root, '主题', '历史.md'), legacy)

  const searchLegal = search(root, '正文标记').hits[0]
  const searchLegacy = search(root, '旧正文标记').hits[0]
  assert.equal(searchLegal.title, '标题')
  assert.equal(searchLegal.summary, '合法摘要: 含冒号')
  assert.equal(searchLegal.date, '2026-02-28')
  assert.deepEqual(searchLegal.tags, ['a,b', 'c'])
  assert.equal(searchLegal.issues, undefined)
  assert.deepEqual(searchLegal.matches, [{line: 12, text: '正文标记'}])
  assert.deepEqual(searchLegacy.issues, expectIssues)
  assert.deepEqual(searchLegacy.tags, ['旧', '笔记'])
  assert.deepEqual(searchLegacy.matches, [{line: 8, text: '旧正文标记'}])
  assert.ok(!JSON.stringify(searchLegacy.issues).includes('历史摘要'), '诊断不回显内容')

  const entries = listResult(root, '主题').entries
  const listLegal = entries.find(e => e.path === '主题/合法.md')
  const listLegacy = entries.find(e => e.path === '主题/历史.md')
  assert.deepEqual(metadataView(listLegal), metadataView(searchLegal))
  assert.deepEqual(metadataView(listLegacy), metadataView(searchLegacy))
  assert.deepEqual(Object.keys(listLegal).filter(k => ['path','kind','size','mtime','title','summary','date','tags'].includes(k)).sort(),
    ['date','kind','mtime','path','size','summary','tags','title'])

  const readLegal = readFile(root, '主题/合法.md', {lines: '8-12'})
  const readLegacy = readFile(root, '主题/历史.md', {lines: '5-8'})
  assert.deepEqual(readLegal.frontmatter.tags, searchLegal.tags)
  assert.equal(readLegal.frontmatter.summary, searchLegal.summary)
  assert.equal(readLegal.frontmatter.date, searchLegal.date)
  assert.equal(readLegal.frontmatter.title, searchLegal.title)
  assert.equal(readLegal.frontmatter.issues, undefined)
  assert.deepEqual(readLegacy.frontmatter.issues, expectIssues)
  assert.equal(readLegal.totalLines, 12)
  assert.match(readLegal.content, /^\s*8│ .*$/m)
  assert.match(readLegal.content, /\n\s*12│ 正文标记$/m)
  assert.match(readLegacy.content, /\n\s*8│ 旧正文标记$/m)
  for (const field of ['path','size','mtime','totalLines','from','to','frontmatter','content']) {
    assert.ok(field in readLegal && field in readLegacy, `读取保留字段 ${field}`)
  }

  const backend = new LocalBackend({local: {root}, publish: {script: ''}})
  const bSearch = await backend.search('正文标记', {limit: 10})
  const bList = await backend.list('主题', {limit: 10})
  const bRead = await backend.read('主题/合法.md', {lines: '8-12'})
  assert.deepEqual(metadataView(bSearch.hits[0]), metadataView(searchLegal))
  assert.deepEqual(metadataView(bList.entries.find(e => e.path === '主题/合法.md')), metadataView(searchLegal))
  assert.deepEqual(bRead.frontmatter.tags, searchLegal.tags)

  const index = rebuildIndex(root).index
  const idxLegal = index.files.find(f => f.path === '主题/合法.md')
  const idxLegacy = index.files.find(f => f.path === '主题/历史.md')
  assert.deepEqual(metadataView(idxLegal), metadataView(searchLegal))
  assert.deepEqual(metadataView(idxLegacy), metadataView(searchLegacy))

  // MCP enters the same LocalBackend as the DSH tools; keep the actual protocol
  // call here so diagnostic fields cannot be dropped by a projection layer.
  const childEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('AGENTMEMORY_')))
  Object.assign(childEnv, { AGENTMEMORY_MODE: 'local', AGENTMEMORY_LOCAL_ROOT: root, AGENTMEMORY_ROOT: root, HOME: root, USERPROFILE: root, DSH_HOME: root, DSH_AGENTS_HOME: root })
  const child = spawn(process.execPath, [path.join(import.meta.dirname, '..', 'mcp', 'server.mjs')], { cwd: root, env: childEnv, stdio: ['pipe', 'pipe', 'pipe'] })
  let stderr = ''
  child.stderr.on('data', b => { stderr += b })
  const pending = new Map()
  let nextId = 1
  const rl = createInterface({input: child.stdout})
  rl.on('line', line => {
    const message = JSON.parse(line)
    const settle = pending.get(message.id)
    if (settle) { pending.delete(message.id); settle(message) }
  })
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('MCP timeout: ' + stderr)) }, 15_000)
    pending.set(id, message => { clearTimeout(timer); resolve(message) })
    child.stdin.write(JSON.stringify({jsonrpc: '2.0', id, method, params}) + '\n')
  })
  try {
    const init = await rpc('initialize', {protocolVersion: '2025-06-18', capabilities: {}, clientInfo: {name: 'metadata-test', version: '1'}})
    assert.equal(init.result.protocolVersion, '2025-06-18')
    child.stdin.write(JSON.stringify({jsonrpc: '2.0', method: 'notifications/initialized'}) + '\n')
    const call = async (name, args) => (await rpc('tools/call', {name, arguments: args})).result.structuredContent
    const mcpSearch = await call('library_search', {query: '正文标记'})
    const mcpLegacySearch = await call('library_search', {query: '旧正文标记'})
    const mcpList = await call('library_list', {dir: '主题'})
    const mcpRead = await call('library_read', {path: '主题/历史.md', lines: '5-8'})
    assert.deepEqual(metadataView(mcpSearch.hits[0]), metadataView(searchLegal))
    assert.deepEqual(metadataView(mcpLegacySearch.hits[0]), metadataView(searchLegacy))
    assert.deepEqual(metadataView(mcpList.entries.find(e => e.path === '主题/合法.md')), metadataView(searchLegal))
    assert.deepEqual(metadataView(mcpList.entries.find(e => e.path === '主题/历史.md')), metadataView(searchLegacy))
    assert.deepEqual(mcpRead.frontmatter.issues, expectIssues)
    assert.match(mcpRead.content, /\n\s*8│ 旧正文标记$/m)
    const invalidResponse = await rpc('tools/call', {
      name: 'library_write', arguments: {
        path: '主题/非法.md', mode: 'create',
        content: ['---', 'summary: 说明: 未加引号', 'tags: [x]', 'date: 2026-01-01', '---', '', '# 非法'].join('\n'),
      },
    })
    assert.equal(invalidResponse.result.isError, true)
    const mcpInvalid = JSON.parse(invalidResponse.result.content[0].text)
    assert.equal(mcpInvalid.ok, false)
    assert.equal(mcpInvalid.code, 'INVALID_FRONTMATTER')
    assert.deepEqual(mcpInvalid.issues, [{ code: 'COLON_IN_SCALAR', field: 'summary', line: 2 }])
    assert.equal(fs.existsSync(path.join(root, '主题', '非法.md')), false)
  } finally {
    rl.close()
    if (child.exitCode === null) {
      await new Promise(resolve => { child.once('close', resolve); child.kill() })
    }
  }
})

test('查询契约：格式诊断只出现在受管目录，其他路径沿用旧读取契约', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aml-managed-scope-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  fs.mkdirSync(path.join(root, 'notes'))
  fs.mkdirSync(path.join(root, '主题'))
  fs.writeFileSync(path.join(root, 'notes', 'a.md'), '# 普通文件\nplain marker\n')
  fs.writeFileSync(path.join(root, '主题', 'b.md'), '# 受管文件\nmanaged marker\n')

  const plain = search(root, 'plain marker').hits[0]
  const managed = search(root, 'managed marker').hits[0]
  assert.equal('issues' in plain, false)
  assert.deepEqual(managed.issues.map(i => i.code), ['MISSING_FRONTMATTER'])

  const plainRead = readFile(root, 'notes/a.md')
  const managedRead = readFile(root, '主题/b.md')
  assert.equal('issues' in plainRead.frontmatter, false)
  assert.deepEqual(managedRead.frontmatter.issues.map(i => i.code), ['MISSING_FRONTMATTER'])

  const plainList = listResult(root, 'notes').entries[0]
  const managedList = listResult(root, '主题').entries[0]
  assert.equal('issues' in plainList, false)
  assert.deepEqual(managedList.issues.map(i => i.code), ['MISSING_FRONTMATTER'])

  assert.equal('issues' in frontmatterOf('# x', { path: 'notes/a.md' }), false)
  assert.deepEqual(frontmatterOf('# x', { path: '主题/a.md' }).issues.map(i => i.code), ['MISSING_FRONTMATTER'])
})

test('查询契约：32KiB 元数据前缀截断不被误报成格式错误', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aml-clipped-header-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  fs.mkdirSync(path.join(root, '主题'))
  const raw = [
    '---', 'summary: 大头部摘要', 'date: 2026-01-01', 'tags: [大头部]',
    ...Array.from({ length: 45 }, (_, i) => `extra${i}: ${'a'.repeat(800)}`),
    '---', '', '# 大头部', '', '正文关键',
  ].join('\n')
  fs.writeFileSync(path.join(root, '主题', '大.md'), raw)
  assert.equal('issues' in frontmatterOf(raw, { path: '主题/大.md' }), false, '完整头部本身合法')

  const listing = listResult(root, '主题', { limit: 1 })
  assert.equal(listing.partial, true)
  assert.equal(listing.entries[0].metadataPartial, true)
  assert.equal('issues' in listing.entries[0], false)

  const read = readFile(root, '主题/大.md')
  assert.equal(read.partial, true)
  assert.equal('issues' in read.frontmatter, false)
  assert.match(read.content, /正文关键$/m)

  const hit = search(root, '正文关键').hits[0]
  assert.equal('issues' in hit, false, '全文检索不是截断前缀，合法头部不应报错')
})
