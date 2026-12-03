/**
 * 库的读取面：遍历、索引、全文检索、列表、读文件。
 *
 * 打分与匹配语义逐字移植自 skill 的 search.mjs（多词 AND、逐行匹配、
 * `score = 命中行数 + 标题命中 50`），保证「插件搜到的」与「命令行搜到的」一致。
 * 区别只有一处：这里返回结构化对象而不是打印，也不再 process.exit。
 *
 * searchDocuments / formatReadDocument / pickDocumentPath 是不碰磁盘、不发网络、
 * 不读配置的纯函数：本地后端把 fs 与安全判定做完后交给它们，远程（Obsidian）
 * 后端直接复用同一套语义，两边不许漂移。
 */
import { lstatSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { basename, join, relative, sep } from 'node:path'
import { frontmatterOf, toLf } from './frontmatter.mjs'
import { LibraryError, GENERATED_FILES, assertRealpathReadable, resolveInside } from './paths.mjs'

export const INDEX_JSON = '_index.json'
const INDEX_MD = '_索引.md'

/** 对外一律用 `/` 分隔：Windows 的 `relative()` 会给 `\`，工具结果不该跟着平台漂。 */
const toPosix = (p) => p.split(sep).join('/')

/**
 * 一段文本占几行（**不把结尾换行算成多一行**）。
 *
 * `'a\n'.split('\n')` 是 `['a','']`，直接取 length 会多算一行，于是 titlesOnly 把
 * 正文第一行当成「标题区命中」报出来 —— 假阳性，而且预览会带正文内容。
 */
const countLines = (value) => {
  const text = String(value ?? '')
  if (!text) return 0
  const breaks = text.split('\n').length - 1
  return text.endsWith('\n') ? breaks : breaks + 1
}

const skipName = (name) => name.startsWith('.') || GENERATED_FILES.has(name) || name === INDEX_MD

/**
 * 单文件硬上限：带 `lines` 时确实只需要一小段，但实现仍是整篇 readFileSync ——
 * 没有上限的话一个 500MB 的文件会把进程内存打满。超过它请用 bash/专用工具。
 * 导出它，让 formatReadDocument 与远程后端引用同一个阈值。
 */
export const HARD_MAX_READ_BYTES = 16 * 1024 * 1024

/** 递归收集库内全部 .md（跳过点文件、索引生成物、符号链接与已访问过的真实目录）。 */
export function allMarkdown(root) {
  const out = []
  const seen = new Set()
  const walk = (dir) => {
    let real
    try {
      real = realpathSync(dir)
    } catch {
      return
    }
    if (seen.has(real)) return
    seen.add(real)
    let names
    try {
      names = readdirSync(dir)
    } catch {
      return
    }
    for (const name of names.sort()) {
      if (skipName(name)) continue
      const abs = join(dir, name)
      let st
      try {
        // lstat：库里的 `外链.md -> /etc/passwd` 不能被当成库内文件收录。
        st = lstatSync(abs)
      } catch {
        continue
      }
      if (st.isSymbolicLink()) continue
      if (st.isDirectory()) {
        walk(abs)
        continue
      }
      if (name.endsWith('.md')) out.push({ abs, rel: toPosix(relative(root, abs)), size: st.size, mtime: st.mtimeMs })
    }
  }
  walk(root)
  return out
}

/** 读 `_index.json`（没有/坏了都返回 undefined，不致命）。 */
export function loadIndex(root) {
  try {
    return JSON.parse(readFileSync(join(root, INDEX_JSON), 'utf8'))
  } catch {
    return undefined
  }
}

/**
 * 按片段解析库内文件路径：精确相对路径 → 同名 basename → 归一化包含匹配。
 * 模糊匹配到多篇时抛 AMBIGUOUS_PATH 并列出候选（与脚本的「请写得更具体」等价）。
 */
export function resolveFile(root, frag) {
  const direct = resolveInside(root, frag)
  try {
    if (statSync(direct).isFile()) {
      // 走符号链接的路径：词法上在库内，真实目标可能在库外。
      assertRealpathReadable(root, direct)
      return direct
    }
  } catch (error) {
    if (error instanceof LibraryError) throw error
    /* 不存在，继续模糊匹配 */
  }
  const md = allMarkdown(root)
  const norm = (s) => s.toLowerCase().replace(/\s+/g, '')
  // rel 一律 POSIX 分隔符；用户从 Windows 资源管理器复制的路径是 \\，这里归一后再比
  const key = String(frag ?? '').replace(/\\/g, '/')
  const exact = md.find((f) => f.rel === key)
  if (exact) return exact.abs
  const base = md.find((f) => basename(f.rel).toLowerCase() === basename(key).toLowerCase())
  if (base) return base.abs
  const partial = md.filter((f) => norm(f.rel).includes(norm(key)))
  if (partial.length === 1) return partial[0].abs
  if (partial.length > 1) {
    throw new LibraryError(
      'AMBIGUOUS_PATH',
      `「${frag}」匹配到 ${partial.length} 个文件，请写得更具体：${partial
        .map((f) => f.rel)
        .join(' / ')}`,
    )
  }
  return undefined
}

/**
 * 片段 → 库内相对路径（**纯函数**，不碰磁盘）。语义与 resolveFile 的字符串匹配层
 * 逐字一致：精确 rel 相等 → basename 大小写不敏感相等 → 归一化（去空白、小写）
 * 包含匹配。命中 1 个返回该路径；多个抛 AMBIGUOUS_PATH 并按枚举顺序列出候选；
 * 0 个返回 undefined。resolveFile 在此之上还有 resolveInside/statSync 的存在性
 * 与越界安全判定，那部分留在本地后端；远程（Obsidian）后端只消费这一个纯函数。
 *
 * @param {string[]} paths 库内相对路径全集（数组顺序即调用方枚举顺序，先命中先赢）
 * @param {string} frag   调用方已通过路径校验的片段
 */
export function pickDocumentPath(paths, frag) {
  const norm = (s) => s.toLowerCase().replace(/\s+/g, '')
  const key = String(frag ?? '').replace(/\\/g, '/')
  const exact = paths.find((p) => p === key)
  if (exact) return exact
  const base = paths.find((p) => basename(p).toLowerCase() === basename(key).toLowerCase())
  if (base) return base
  const partial = paths.filter((p) => norm(p).includes(norm(key)))
  if (partial.length === 1) return partial[0]
  if (partial.length > 1) {
    throw new LibraryError(
      'AMBIGUOUS_PATH',
      `「${frag}」匹配到 ${partial.length} 个文件，请写得更具体：${partial.join(' / ')}`,
    )
  }
  return undefined
}

/**
 * 本地检索的文档流：逐个读文件、逐个 yield，读失败跳过——同一时刻内存里
 * 只有这一个文件的内容。fs 错误在这层吃掉，不进入纯函数 searchDocuments。
 */
function* localDocuments(root) {
  for (const f of allMarkdown(root)) {
    let content
    try {
      content = readFileSync(f.abs, 'utf8')
    } catch {
      continue
    }
    yield { path: f.rel, content, size: f.size, mtime: f.mtime }
  }
}

/**
 * 全文检索（本地后端）。多词 AND；`titlesOnly` 只看 frontmatter 区；`tag` 先按标签过滤。
 * fs 部分（枚举 + 逐个读文件）在这里，匹配与打分全部委托给纯函数 searchDocuments。
 * @returns {{total:number, hits:Array}} hits 已按 score 降序截断到 limit
 */
export function search(root, keyword, opts = {}) {
  return searchDocuments(localDocuments(root), keyword, opts)
}

/**
 * 全文检索（**纯函数**，不碰磁盘、不发网络、不读配置）：逐个消费 `documents`
 * 可迭代流（数组或生成器皆可，绝不整体物化成数组），元素为 `{path, content, size, mtime}`。
 * 多词 AND（空格分隔、大小写不敏感）；`titlesOnly` 只看 frontmatter 区；`tag` 先按
 * frontmatter 标签 includes 过滤；`score = 命中行数 + 标题命中 50`，排序 score 降序
 * 再 path localeCompare 升序，limit 钳到 [1,200]。空 query 抛 EMPTY_QUERY；
 * 畸形文档（缺 path/content、content 非字符串等）防御性跳过，不抛错。
 * @returns {{total:number, hits:Array}} hits 已按 score 降序截断到 limit
 */
export function searchDocuments(
  documents,
  keyword,
  { titlesOnly = false, tag = '', limit = 10, maxMatches = 6 } = {},
) {
  const needles = String(keyword ?? '')
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
  if (!needles.length) throw new LibraryError('EMPTY_QUERY', 'query 不能为空')
  const tagNeedle = String(tag ?? '').trim().toLowerCase()
  const hits = []
  for (const doc of documents) {
    const rel = doc?.path
    const raw = doc?.content
    if (typeof rel !== 'string' || typeof raw !== 'string') continue
    const text = toLf(raw)
    const fm = frontmatterOf(text)
    if (tagNeedle && !fm.tags.some((t) => t.toLowerCase().includes(tagNeedle))) continue
    const bodyStart = fm.bodyStart ?? 0
    const head = text.slice(0, bodyStart)
    const headLines = countLines(head)
    const lines = text.split('\n')
    const matchedLines = []
    for (let i = 0; i < lines.length; i++) {
      const low = lines[i].toLowerCase()
      if (needles.every((n) => low.includes(n))) matchedLines.push({ line: i + 1, text: lines[i].trim() })
    }
    if (titlesOnly) {
      const inHead = needles.every((n) => head.toLowerCase().includes(n))
      if (inHead) {
        // 预览与计数只取被检索的那段范围：正文里的巧合命中不能冒充「标题证据」。
        const scoped = matchedLines.filter((m) => m.line <= headLines)
        hits.push({
          path: rel,
          title: fm.title || basename(rel),
          date: fm.date,
          tags: fm.tags,
          summary: fm.summary,
          score: 100,
          matchCount: scoped.length,
          matches: scoped.slice(0, maxMatches),
        })
      }
    } else if (matchedLines.length) {
      const inTitle = needles.every((n) => `${fm.title} ${head}`.toLowerCase().includes(n))
      hits.push({
        path: rel,
        title: fm.title || basename(rel),
        date: fm.date,
        tags: fm.tags,
        summary: fm.summary,
        score: matchedLines.length + (inTitle ? 50 : 0),
        matchCount: matchedLines.length,
        matches: matchedLines.slice(0, maxMatches),
      })
    }
  }
  hits.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path))
  // limit 必须落在 [1, 200]：0/负数/undefined 以前会"不截断"，把整库命中塞回模型。
  const rawLimit = Number(limit)
  const cap = Number.isFinite(rawLimit) ? Math.max(1, Math.min(Math.trunc(rawLimit), 200)) : 0
  return { total: hits.length, hits: cap ? hits.slice(0, cap) : hits }
}

/** 列目录（带摘要）或按 mtime 列全库最近改动。 */
export function listDir(root, dirArg, { limit = 50 } = {}) {
  const items = []
  if (dirArg) {
    const dir = resolveInside(root, dirArg)
    // readdir 会跟着符号链接走，而子项的 lstat 看不出父链是链接 —— 只查子项等于没查。
    // 先确认「目标本身不是链接、真实路径仍在库根内」，否则 library_list('某链接') 能把
    // 库外的文件名/标题/摘要/标签一起列出来。
    try {
      assertRealpathReadable(root, dir)
    } catch (error) {
      if (error.code === 'FILE_NOT_FOUND') throw new LibraryError('DIR_NOT_FOUND', `目录不存在：${dirArg}`)
      throw error
    }
    let names
    try {
      names = readdirSync(dir).sort()
    } catch {
      throw new LibraryError('DIR_NOT_FOUND', `目录不存在：${dirArg}`)
    }
    for (const name of names) {
      if (skipName(name)) continue
      const abs = join(dir, name)
      let st
      try {
        // lstat：符号链接（含 Windows junction）不参与列表，避免把库外目标当库内条目。
        st = lstatSync(abs)
      } catch {
        // 悬空符号链接 / 权限变化：跳过这一项，不要让整个 library_list 失败
        continue
      }
      if (st.isSymbolicLink()) continue
      const rel = toPosix(relative(root, abs))
      if (st.isDirectory()) {
        items.push({ path: rel, kind: 'dir', size: 0, mtime: st.mtimeMs })
        continue
      }
      const entry = { path: rel, kind: 'file', size: st.size, mtime: st.mtimeMs }
      if (name.endsWith('.md')) {
        try {
          const fm = frontmatterOf(readFileSync(abs, 'utf8'))
          entry.title = fm.title
          entry.summary = fm.summary
          entry.date = fm.date
          entry.tags = fm.tags
        } catch {
          /* 读不到就只给大小 */
        }
      }
      items.push(entry)
    }
    return items
  }
  // 无 dirArg：全库按 mtime 倒序（等价于脚本的「最近改动」）
  const md = allMarkdown(root)
  md.sort((a, b) => b.mtime - a.mtime)
  for (const f of md.slice(0, Number(limit) > 0 ? Number(limit) : md.length)) {
    const entry = { path: f.rel, kind: 'file', size: f.size, mtime: f.mtime }
    try {
      const fm = frontmatterOf(readFileSync(f.abs, 'utf8'))
      entry.title = fm.title
      entry.summary = fm.summary
      entry.date = fm.date
      entry.tags = fm.tags
    } catch {
      /* 忽略 */
    }
    items.push(entry)
  }
  return items
}

/** 读一段（带行号）或整篇。`lines` 形如 `"10-40"` / `"40"`。 */
export function readFile(root, frag, opts = {}) {
  const abs = resolveFile(root, frag)
  if (!abs) throw new LibraryError('FILE_NOT_FOUND', `找不到「${frag}」，用 library_list 看看有什么`)
  // resolveFile 已经校验过一次；这里再校验是为了覆盖「resolveFile 返回 md 枚举项」的路径。
  assertRealpathReadable(root, abs)
  const st = statSync(abs)
  // 硬上限必须在 readFileSync **之前**判：它的意义就是别把超大文件读进内存。
  // formatReadDocument 里还有同一道闸，供内容已经在手（远程后端）的调用方兜底。
  if (st.size > HARD_MAX_READ_BYTES) {
    throw new LibraryError(
      'FILE_TOO_LARGE',
      `文件 ${st.size} 字节超过硬上限 ${HARD_MAX_READ_BYTES}；请用 bash/专用工具分段读取`,
    )
  }
  const rel = toPosix(relative(root, abs))
  const raw = readFileSync(abs, 'utf8')
  return formatReadDocument({ path: rel, content: raw, size: st.size, mtime: st.mtimeMs }, opts)
}

/**
 * 读取面的**纯函数**：输入已解析出的 `{path, content, size, mtime}`，产出与 readFile
 * 逐字同形的结果（content 为带 4 位行号前缀的切片文本）。本地后端把 readFileSync 的
 * 结果交给它；远程（Obsidian）后端把 REST 取回的正文与响应里的 size/mtime 交给它，
 * 共用同一套硬上限 / maxBytes / lines 语义与错误码（FILE_TOO_LARGE / BAD_LINES）。
 */
export function formatReadDocument(doc, { lines: linesArg, maxBytes = 524288 } = {}) {
  const { path: rel, content: raw, size, mtime } = doc
  if (size > HARD_MAX_READ_BYTES) {
    throw new LibraryError(
      'FILE_TOO_LARGE',
      `文件 ${size} 字节超过硬上限 ${HARD_MAX_READ_BYTES}；请用 bash/专用工具分段读取`,
    )
  }
  const fm = frontmatterOf(raw)
  // CRLF 文档按行切片：否则每行尾部都挂一个 `\r`，行号/预览/替换都会带脏字符。
  const all = toLf(raw).split('\n')
  const totalLines = all.length
  let from = 1
  let to = totalLines
  if (linesArg) {
    const m = String(linesArg).match(/^(\d+)(?:-(\d+))?$/)
    if (!m) throw new LibraryError('BAD_LINES', 'lines 要写成 10 或 10-40')
    const want = Number(m[1])
    from = Math.max(1, Math.min(want, totalLines))
    to = Math.min(m[2] ? Number(m[2]) : from + 30, totalLines)
    if (to < from) to = from
  } else if (size > maxBytes) {
    throw new LibraryError(
      'FILE_TOO_LARGE',
      `文件 ${size} 字节超过 maxBytes=${maxBytes}，请用 lines 指定区间`,
    )
  }
  const slice = all.slice(from - 1, to)
  return {
    path: rel,
    size,
    mtime,
    totalLines,
    from,
    to,
    frontmatter: fm,
    content: slice.map((text, i) => `${String(from + i).padStart(4)}│ ${text}`).join('\n'),
  }
}
