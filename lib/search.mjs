/** 只读查询。匹配、路径选择和呈现共用纯函数；磁盘与远程传输各有自己的读取预算。 */
import { closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readSync, realpathSync, statSync } from 'node:fs'
import { basename, join, relative, sep } from 'node:path'
import { firstH1, frontmatterOf, toLf } from './frontmatter.mjs'
import { LibraryError, GENERATED_FILES, assertRealpathReadable, resolveInside } from './paths.mjs'

export const INDEX_JSON = '_index.json'
export const HARD_MAX_READ_BYTES = 16 * 1024 * 1024
export const QUERY_LIMITS = Object.freeze({
  entries: 20000, documents: 2000, fileBytes: 2 * 1024 * 1024, scanBytes: 64 * 1024 * 1024,
  metadataBytes: 32 * 1024, resultItems: 200, matches: 20, previewChars: 400,
})
const toPosix = (p) => p.split(sep).join('/')
const skipName = (name) => name.startsWith('.') || GENERATED_FILES.has(name)
export const comparePaths = (a, b) => a < b ? -1 : a > b ? 1 : 0
const clamp = (n, fallback, low, high) =>
  Number.isFinite(Number(n)) ? Math.min(high, Math.max(low, Math.trunc(Number(n)))) : fallback
export const listLimit = (n) => clamp(n, 50, 1, QUERY_LIMITS.resultItems)
const report = (result, notes) => notes.size ? { ...result, partial: true, warning: [...notes].join('；') } : result
const notesBudget = '扫描已达预算，结果不完整'
const notesUnreadable = '部分条目不可读，结果不完整'
const notesMetadata = '部分笔记的元数据仅检查了文件开头，未确认全部字段'
const softReadCap = (n) => clamp(n, 524288, 0, HARD_MAX_READ_BYTES)
const exceedsSoft = (size, cap) => new LibraryError('FILE_TOO_LARGE', '文件 ' + size + ' 字节超过 maxBytes=' + cap + '，请用 lines 指定区间')
const fileTooLarge = (size) => new LibraryError('FILE_TOO_LARGE', '文件 ' + size + ' 字节超过硬上限 ' + HARD_MAX_READ_BYTES + '；请用专用工具分段读取')

// 不一次读取无限目录；即使目录内全是隐藏/非 Markdown 文件也计入遍历预算。
function directoryNames(dir, state) {
  const d = opendirSync(dir)
  const names = []
  try {
    let entry
    while ((entry = d.readSync()) !== null) {
      if (++state.entries > QUERY_LIMITS.entries) { state.notes.add(notesBudget); break }
      if (!skipName(entry.name)) names.push(entry.name)
    }
  } finally { d.closeSync() }
  return names.sort(comparePaths)
}

function scan(root, state) {
  const out = [], seen = new Set(), pending = [root]
  while (pending.length && state.entries <= QUERY_LIMITS.entries) {
    const dir = pending.pop()
    let names
    try {
      assertRealpathReadable(root, dir)
      const real = realpathSync(dir)
      if (seen.has(real)) continue
      seen.add(real)
      names = directoryNames(dir, state)
    } catch { state.notes.add(notesUnreadable); continue }
    const dirs = []
    for (const name of names) {
      const abs = join(dir, name)
      let st
      try { st = lstatSync(abs) } catch { state.notes.add(notesUnreadable); continue }
      if (st.isDirectory()) { dirs.push(abs); continue }
      if (st.isFile() && name.endsWith('.md')) {
        if (out.length >= QUERY_LIMITS.documents) { state.notes.add(notesBudget); return out }
        out.push({ abs, rel: toPosix(relative(root, abs)), size: st.size, mtime: st.mtimeMs })
      }
    }
    for (let i = dirs.length - 1; i >= 0; i--) pending.push(dirs[i])
  }
  return out
}

export function allMarkdown(root) {
  const state = { entries: 0, notes: new Set() }
  const out = scan(root, state)
  if (state.notes.has(notesBudget)) throw new LibraryError('SCAN_LIMIT', notesBudget)
  return out
}

// 上限在打开的句柄上执行；文件增长也不可能触发无限 readFileSync 或分配。
function boundedRead(root, abs, cap, prefix = false, soft = cap) {
  assertRealpathReadable(root, abs)
  const fd = openSync(abs, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0))
  try {
    const st = fstatSync(fd)
    if (!st.isFile()) throw new LibraryError('NOT_REGULAR_FILE', '只能读取普通文件')
    if (!prefix && st.size > cap) throw fileTooLarge(st.size)
    if (!prefix && st.size > soft) throw exceedsSoft(st.size, soft)
    const length = Math.min(st.size, cap)
    const buf = Buffer.allocUnsafe(length)
    let at = 0
    while (at < length) {
      const n = readSync(fd, buf, at, length - at, null)
      if (!n) break
      at += n
    }
    if (!prefix && at === length && readSync(fd, Buffer.allocUnsafe(1), 0, 1, null)) {
      throw new LibraryError('READ_CHANGED', '读取时文件增长，请重试')
    }
    return { content: buf.toString('utf8', 0, at), size: at, mtime: st.mtimeMs, clipped: st.size > length }
  } finally { closeSync(fd) }
}

export function loadIndex(root) {
  try { return JSON.parse(boundedRead(root, join(root, INDEX_JSON), HARD_MAX_READ_BYTES).content) }
  catch { return undefined }
}

export function pickDocumentPath(paths, frag) {
  const norm = (s) => s.toLowerCase().replace(/\s+/g, '')
  const key = String(frag ?? '').replace(/\\/g, '/')
  const exact = paths.find(p => p === key)
  if (exact) return exact
  const bases = paths.filter(p => basename(p).toLowerCase() === basename(key).toLowerCase())
  const choices = bases.length ? bases : paths.filter(p => norm(p).includes(norm(key)))
  if (choices.length <= 1) return choices[0]
  choices.sort(comparePaths)
  const error = new LibraryError('AMBIGUOUS_PATH', '「' + frag + '」匹配到 ' + choices.length + ' 个文件，请写得更具体：' +
    choices.slice(0, 20).join(' / ') + (choices.length > 20 ? ' / …' : ''))
  error.details = { candidates: choices.slice(0, 20) }
  throw error
}

export function resolveFile(root, frag) {
  const direct = resolveInside(root, frag)
  try {
    if (statSync(direct).isFile()) { assertRealpathReadable(root, direct); return direct }
  } catch (e) { if (e instanceof LibraryError) throw e }
  const state = { entries: 0, notes: new Set() }
  const files = scan(root, state)
  if (state.notes.size) throw new LibraryError('SCAN_INCOMPLETE', '文件列表不完整，无法确认唯一匹配；请给精确相对路径')
  const rel = pickDocumentPath(files.map(f => f.rel), frag)
  return rel === undefined ? undefined : join(root, rel)
}

function* localDocuments(root, notes) {
  let remaining = QUERY_LIMITS.scanBytes
  const docs = scan(root, { entries: 0, notes }).sort((a,b) => comparePaths(a.rel, b.rel))
  for (const f of docs) {
    if (f.size > Math.min(QUERY_LIMITS.fileBytes, remaining)) { notes.add(notesBudget); continue }
    let doc
    try { doc = boundedRead(root, f.abs, Math.min(QUERY_LIMITS.fileBytes, remaining)) }
    catch { notes.add(notesUnreadable); continue }
    remaining -= doc.size
    yield { path: f.rel, ...doc }
  }
}

export function search(root, keyword, opts = {}) {
  const notes = new Set()
  const result = searchDocuments(localDocuments(root, notes), keyword, opts)
  if (result.warning) notes.add(result.warning)
  return report(result, notes)
}

// 迭代带偏移的行，不给每一行分配常驻对象。保留与 split('\n') 相同的结尾空行。
function* linesOf(text) {
  let start = 0, number = 1
  for (;;) {
    const end = text.indexOf('\n', start)
    yield { start, number: number++, value: text.slice(start, end < 0 ? text.length : end) }
    if (end < 0) break
    start = end + 1
  }
}

/** 全文多词同一行 AND；标题范围内的 AND 可跨 frontmatter、首个 H1 和文件名。 */
export function searchDocuments(documents, keyword, { titlesOnly = false, tag = '', limit = 10, maxMatches = 6 } = {}) {
  const needles = String(keyword ?? '').toLowerCase().split(/\s+/).filter(Boolean)
  if (!needles.length) throw new LibraryError('EMPTY_QUERY', 'query 不能为空')
  const tagNeedle = String(tag ?? '').trim().toLowerCase()
  const cap = clamp(limit, 10, 1, QUERY_LIMITS.resultItems)
  const previews = clamp(maxMatches, 6, 0, QUERY_LIMITS.matches)
  const hits = [], notes = new Set()
  let total = 0, scanned = 0, remaining = QUERY_LIMITS.scanBytes
  const byScore = (a,b) => b.score - a.score || a.path.localeCompare(b.path) || comparePaths(a.path,b.path)
  for (const doc of documents) {
    if (++scanned > QUERY_LIMITS.documents) { notes.add(notesBudget); break }
    const rel = doc?.path, raw = doc?.content
    if (typeof rel !== 'string' || typeof raw !== 'string') continue
    const bytes = Math.max(Number(doc.size) || 0, Buffer.byteLength(raw))
    if (bytes > Math.min(QUERY_LIMITS.fileBytes, remaining)) { notes.add(notesBudget); continue }
    remaining -= bytes
    const text = toLf(raw)
    const fm = frontmatterOf(text, { path: rel })
    if (tagNeedle && !fm.tags.some(t => t.toLowerCase().includes(tagNeedle))) continue
    const head = text.slice(0, fm.bodyStart)
    const heading = firstH1(text, fm.bodyStart)
    const h1Start = heading?.index ?? -1
    const title = heading?.title || basename(rel)
    const titleScope = (head + '\n' + title + '\n' + basename(rel)).toLowerCase()
    const inTitle = needles.every(n => titleScope.includes(n))
    if (titlesOnly && !inTitle) continue
    const matches = []
    let matchCount = 0
    for (const row of linesOf(text)) {
      if (titlesOnly && row.start >= fm.bodyStart && row.start !== h1Start) {
        if (row.start > h1Start) break
        continue
      }
      const low = row.value.toLowerCase()
      if (!needles.every(n => low.includes(n))) continue
      ++matchCount
      if (matches.length < previews) {
        const original = row.value.trim()
        matches.push({ line: row.number, text: original.length <= QUERY_LIMITS.previewChars ? original : original.slice(0, QUERY_LIMITS.previewChars - 1) + '…' })
      }
    }
    if (!titlesOnly && !matchCount) continue
    ++total
    // 仅留有机会进入前 cap 的候选，避免匹配多时把整库内容常驻内存。
    const hit = { path: rel, title: title.slice(0, 512), date: fm.date.slice(0,128),
      tags: fm.tags.slice(0,64).map(t => t.slice(0,128)), summary: fm.summary.slice(0,2048),
      ...(fm.issues ? { issues: fm.issues } : {}),
      score: titlesOnly ? 100 : matchCount + (inTitle ? 50 : 0), matchCount, matches }
    if (hit.title !== title || hit.date !== fm.date || hit.summary !== fm.summary ||
        hit.tags.length !== fm.tags.length || hit.tags.some((t,i) => t !== fm.tags[i])) hit.metadataPartial = true
    if (hits.length < cap || byScore(hit, hits[hits.length - 1]) < 0) {
      hits.push(hit)
      hits.sort(byScore)
      if (hits.length > cap) hits.pop()
    }
  }
  if (hits.some(h => h.metadataPartial)) notes.add('部分命中的元数据过长，已截短展示')
  return report({ total, hits }, notes)
}

/** list 仅读前 32 KiB，避免从半个 UTF-8 字符/半个字段伪造完整元数据。 */
function metadataPrefix(raw, alreadyClipped = false) {
  const buffer = Buffer.from(raw.slice(0, QUERY_LIMITS.metadataBytes), 'utf8')
  const clipped = alreadyClipped || raw.length > QUERY_LIMITS.metadataBytes || buffer.byteLength > QUERY_LIMITS.metadataBytes
  let text = buffer.subarray(0, QUERY_LIMITS.metadataBytes).toString('utf8')
  if (clipped) text = text.slice(0, text.lastIndexOf('\n') + 1)
  return { text, clipped }
}

export function listMetadata(raw, alreadyClipped = false, path) {
  const { text, clipped } = metadataPrefix(raw, alreadyClipped)
  const fm = frontmatterOf(text, path === undefined ? undefined : { path })
  const title = fm.title || (firstH1(toLf(text), fm.bodyStart)?.title ?? '')
  const headerStart = text.replace(/^\uFEFF/, '').startsWith('---')
  // A clipped prefix that never reached the closing delimiter is not evidence
  // that the real header is malformed: report only the metadata limitation.
  const incomplete = clipped && headerStart && !fm.bodyStart
  const partial = clipped && (!title || (headerStart && !fm.bodyStart))
  return { title, summary: fm.summary, date: fm.date, tags: fm.tags,
    ...(!incomplete && fm.issues ? { issues: fm.issues } : {}), ...(partial ? { metadataPartial: true } : {}) }
}

export function listResult(root, dirArg = '', { limit = 50 } = {}) {
  const notes = new Set(), state = { entries: 0, notes }, cap = listLimit(limit)
  const items = []
  const pushFile = (abs, path, size, mtime) => {
    const entry = { path, kind: 'file', size, mtime }
    if (path.endsWith('.md')) {
      try {
        const doc = boundedRead(root, abs, QUERY_LIMITS.metadataBytes, true)
        Object.assign(entry, listMetadata(doc.content, doc.clipped, path))
        if (entry.metadataPartial) notes.add(notesMetadata)
      } catch { entry.metadataPartial = true; notes.add(notesUnreadable) }
    }
    items.push(entry)
  }
  if (dirArg) {
    const dir = resolveInside(root, dirArg)
    let names
    try { assertRealpathReadable(root, dir); names = directoryNames(dir, state) }
    catch (e) {
      if (e instanceof LibraryError && e.code !== 'FILE_NOT_FOUND') throw e
      throw new LibraryError('DIR_NOT_FOUND', '目录不存在或不可读：' + dirArg)
    }
    for (const name of names) {
      if (items.length >= cap) break
      const abs = join(dir, name)
      let st
      try { st = lstatSync(abs) } catch { notes.add(notesUnreadable); continue }
      const path = toPosix(relative(root, abs))
      if (st.isDirectory()) items.push({ path, kind: 'dir', size: 0, mtime: st.mtimeMs })
      else if (st.isFile()) pushFile(abs, path, st.size, st.mtimeMs)
    }
  } else {
    const docs = scan(root, state).sort((a,b) => b.mtime - a.mtime || comparePaths(a.rel, b.rel))
    for (const f of docs.slice(0, cap)) pushFile(f.abs, f.rel, f.size, f.mtime)
  }
  return report({ entries: items }, notes)
}
export const listDir = (root, dir, options) => listResult(root, dir, options).entries

export function readFile(root, frag, opts = {}) {
  const abs = resolveFile(root, frag)
  if (!abs) throw new LibraryError('FILE_NOT_FOUND', '找不到「' + frag + '」，用 library_list 看看有什么')
  const doc = boundedRead(root, abs, HARD_MAX_READ_BYTES, false, opts.lines ? HARD_MAX_READ_BYTES : softReadCap(opts.maxBytes))
  return formatReadDocument({ path: toPosix(relative(root, abs)), ...doc }, opts)
}

export function formatReadDocument(doc, { lines: linesArg, maxBytes = 524288 } = {}) {
  const { path, content: raw, size, mtime } = doc
  const bytes = Math.max(Number(size) || 0, Buffer.byteLength(raw))
  if (bytes > HARD_MAX_READ_BYTES) throw fileTooLarge(bytes)
  const soft = softReadCap(maxBytes)
  if (!linesArg && bytes > soft) throw exceedsSoft(bytes, soft)
  const text = toLf(raw)
  let totalLines = 1
  for (let at = text.indexOf('\n'); at >= 0; at = text.indexOf('\n', at + 1)) ++totalLines
  let from = 1, to = totalLines
  if (linesArg) {
    const m = String(linesArg).match(/^(\d+)(?:-(\d+))?$/)
    if (!m) throw new LibraryError('BAD_LINES', 'lines 要写成 10 或 10-40')
    from = Math.max(1, Math.min(Number(m[1]), totalLines))
    to = Math.max(from, Math.min(m[2] ? Number(m[2]) : from + 30, totalLines))
  }
  const out = []
  let outputBytes = 0
  for (const row of linesOf(text)) {
    if (row.number < from) continue
    if (row.number > to) break
    const s = String(row.number).padStart(4) + '│ ' + row.value
    outputBytes += Buffer.byteLength(s) + (out.length ? 1 : 0)
    if (outputBytes > QUERY_LIMITS.fileBytes)
      throw new LibraryError('FILE_TOO_LARGE', '带行号的输出超过 2 MiB，请缩小 lines 区间')
    out.push(s)
  }
  // 即使只读一行，也不能让一段很长的 frontmatter 绕过输出边界。
  const prefix = metadataPrefix(text)
  const frontmatter = frontmatterOf(prefix.text, { path })
  const headerStart = prefix.text.replace(/^\uFEFF/, '').startsWith('---')
  const incompleteHeader = prefix.clipped && headerStart && !frontmatter.bodyStart
  // Do not turn a deliberately clipped metadata prefix into a fake syntax error.
  if (incompleteHeader) delete frontmatter.issues
  const partial = prefix.clipped && headerStart && (!frontmatter.bodyStart || !frontmatter.title)
  return { path, size: bytes, mtime, totalLines, from, to, frontmatter, content: out.join('\n'),
    ...(partial ? { partial: true, warning: notesMetadata } : {}) }
}
