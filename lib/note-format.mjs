/**
 * 笔记 frontmatter 的统一检查器与写入校验。
 *
 * 只支持资料库里实际使用的 YAML 子集：顶层唯一映射、标量、块标量
 * （`|` / `>` 及其 chomping 变体）和字符串序列（行内 `[a, b]` 或块
 * `- a`）。不支持的写法会作为诊断返回，不会被猜测成别的值——本模块
 * 不假装实现了完整 YAML 解析器。
 *
 * 读取面（`frontmatterOf`）保持历史容错，但把诊断放在 `issues` 中；
 * 写入面（`validateChange`）只对受管目录的 Markdown 要求合规，并允许
 * 历史坏头在头部字节不变时只改正文（返回 warnings）。
 */
import { LibraryError } from './paths.mjs'

export const MANAGED_NOTE_DIRS = ['主题', '经验库', '时间线', '项目', '人设']

/** 资源上限：头部再大就不是笔记元数据了，直接拒绝分析。 */
export const FORMAT_LIMITS = {
  headerBytes: 64 * 1024,
  headerLines: 512,
  lineChars: 4096,
  issues: 64,
}

const MANAGED = new Set(MANAGED_NOTE_DIRS)
const EMPTY_DEFAULT = { tags: [], summary: '', description: '', date: '', project: '', title: '' }
const BLOCK_SCALAR = new Set(['|', '|-', '|+', '>', '>-', '>+'])
const BAD_SCALAR_START = /^[-?:](?:[ \t]|$)|^[,[\]{}#&*!|>'"%@`]/

export const toLf = (raw) => String(raw).replace(/\r\n/g, '\n')

/** 定位正文中的首个 ATX H1；示例代码块中的 # 既不是标题也不是标题证据。偏移基于已归一化的文本。 */
export function firstH1(text, start = 0) {
  let fence = '', fenceSize = 0
  for (let at = start; at <= text.length;) {
    const nl = text.indexOf('\n', at)
    const line = text.slice(at, nl < 0 ? text.length : nl)
    const marker = /^ {0,3}(\x60{3,}|~{3,})(.*)$/.exec(line)
    if (marker) {
      const [run, tail] = marker.slice(1)
      if (!fence && (run[0] !== '\x60' || !tail.includes('\x60'))) { fence = run[0]; fenceSize = run.length }
      else if (run[0] === fence && run.length >= fenceSize && !tail.trim()) fence = ''
    } else if (!fence) {
      const heading = /^ {0,3}#[ \t]+(.+)$/.exec(line)
      if (heading) {
        const title = heading[1].replace(/[ \t]+#+[ \t]*$/, '').trim()
        if (title) return { index: at, title }
      }
    }
    if (nl < 0) break
    at = nl + 1
  }
  return null
}

/** 只影响受管目录里的 Markdown；其他路径沿用旧契约。 */
export function isManagedNotePath(rel) {
  if (typeof rel !== 'string') return false
  const normalized = rel.replace(/\\/g, '/').replace(/^\.\//, '')
  if (!/\.md$/i.test(normalized)) return false
  const first = normalized.split('/')[0]
  return MANAGED.has(first)
}

/**
 * 在原始文本里定位头部。返回 `kind`：
 * - `none`：不是从 `---` 开始（可能完全没有头部）；
 * - `block`：开闭分隔符齐全；
 * - `unreliable`：有开头但找不到合法闭合（无法安全判定头部边界）。
 * 偏移都按原始文本计（`bodyStart` 与旧 frontmatterOf 的契约一致：指向闭合
 * 分隔符之后，通常是其后的换行）。
 */
export function locateHeader(raw) {
  const text = String(raw)
  const bom = text.charCodeAt(0) === 0xfeff ? 1 : 0
  const cr = (s) => (s.endsWith('\r') ? s.slice(0, -1) : s)
  const firstNl = text.indexOf('\n')
  const firstLine = cr((firstNl < 0 ? text : text.slice(0, firstNl)).slice(bom))
  if (!/^---[ \t]*$/.test(firstLine)) return { kind: 'none', bodyStart: 0, headerEnd: 0 }
  if (firstNl < 0) return { kind: 'unreliable', bodyStart: 0, headerEnd: 0 }
  let start = firstNl + 1
  let lineNo = 2
  for (;;) {
    if (start > text.length) break
    const nl = text.indexOf('\n', start)
    const line = cr(text.slice(start, nl < 0 ? text.length : nl))
    if (/^---[ \t]*$/.test(line)) {
      const headerEnd = start + line.length
      return {
        kind: 'block',
        bodyStart: headerEnd,
        headerEnd,
        openingEnd: firstNl + 1,
        closingStart: start,
        closingEnd: headerEnd,
        closingLine: lineNo,
      }
    }
    if (nl < 0) break
    start = nl + 1
    lineNo += 1
  }
  return { kind: 'unreliable', bodyStart: 0, headerEnd: 0 }
}

function safeField(key) {
  const s = String(key ?? '')
  return /^[A-Za-z_][\w-]{0,31}$/.test(s) ? s : 'frontmatter'
}

const issue = (issues, code, field, line) => {
  if (issues.length < FORMAT_LIMITS.issues) issues.push({ code, field, line })
}

/** 去掉引号外的 `#` 注释（YAML 要求 `#` 前有空白）。 */
function stripComment(value) {
  let quote = '', escaped = false
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i]
    if (quote === '"') {
      if (escaped) { escaped = false; continue }
      if (ch === '\\') { escaped = true; continue }
      if (ch === '"') quote = ''
      continue
    }
    if (quote === "'") {
      if (ch === "'") {
        if (value[i + 1] === "'") { i += 1; continue }
        quote = ''
      }
      continue
    }
    if (ch === '"' || ch === "'") { quote = ch; continue }
    if (ch === '#' && (i === 0 || /[ \t]/.test(value[i - 1]))) return value.slice(0, i).trimEnd()
  }
  return value
}

function decodeDouble(src, start, issues, line) {
  let out = ''
  for (let i = start; i < src.length; i += 1) {
    const ch = src[i]
    if (ch === '"') return { value: out, next: i + 1 }
    if (ch !== '\\') { out += ch; continue }
    const esc = src[i + 1]
    if (esc === undefined) break
    const simple = { '"': '"', '\\': '\\', '/': '/', n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', '0': '\0', ' ': ' ' }
    if (Object.hasOwn(simple, esc)) { out += simple[esc]; i += 1; continue }
    if (esc === 'x' || esc === 'u' || esc === 'U') {
      const size = esc === 'x' ? 2 : esc === 'u' ? 4 : 8
      const hex = src.slice(i + 2, i + 2 + size)
      if (!new RegExp('^[0-9A-Fa-f]{' + size + '}$').test(hex)) { issue(issues, 'BAD_ESCAPE', 'frontmatter', line); return { value: out, next: -1 } }
      const cp = Number.parseInt(hex, 16)
      if (esc !== 'x' && (cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff))) { issue(issues, 'BAD_ESCAPE', 'frontmatter', line); return { value: out, next: -1 } }
      out += String.fromCodePoint(cp)
      i += size + 1
      continue
    }
    issue(issues, 'BAD_ESCAPE', 'frontmatter', line)
    return { value: out, next: -1 }
  }
  issue(issues, 'UNTERMINATED_QUOTE', 'frontmatter', line)
  return { value: out, next: -1 }
}

function parseScalarToken(token, issues, line, field) {
  const src = token.trim()
  if (src === '') return { value: '', empty: true }
  if (src[0] === '"') {
    const { value, next } = decodeDouble(src, 1, issues, line)
    if (next < 0) return { value, invalid: true }
    if (src.slice(next).trim() !== '') { issue(issues, 'UNEXPECTED_AFTER_QUOTE', field, line); return { value, invalid: true } }
    return { value }
  }
  if (src[0] === "'") {
    let i = 1, out = ''
    for (;;) {
      if (i >= src.length) { issue(issues, 'UNTERMINATED_QUOTE', field, line); return { value: out, invalid: true } }
      if (src[i] === "'") {
        if (src[i + 1] === "'") { out += "'"; i += 2; continue }
        i += 1
        break
      }
      out += src[i]
      i += 1
    }
    if (src.slice(i).trim() !== '') { issue(issues, 'UNEXPECTED_AFTER_QUOTE', field, line); return { value: out, invalid: true } }
    return { value: out }
  }
  if (BAD_SCALAR_START.test(src)) { issue(issues, 'UNSUPPORTED_SCALAR', field, line); return { value: src, invalid: true } }
  if (/:[ \t]/.test(src) || src.endsWith(':')) { issue(issues, 'COLON_IN_SCALAR', field, line); return { value: src, invalid: true } }
  return { value: src }
}

function parseFlowSequence(raw, issues, line, field) {
  let i = 1, out = [], current = '', quote = '', escaped = false
  let closed = false
  const flush = () => {
    const token = current.trim()
    current = ''
    if (token === '') { issue(issues, 'EMPTY_SEQUENCE_ITEM', field, line); return }
    const parsed = parseScalarToken(token, issues, line, field)
    if (parsed.invalid) return
    const v = parsed.value
    if (v !== '') out.push(v)
  }
  for (; i < raw.length; i += 1) {
    const ch = raw[i]
    if (quote === '"') {
      current += ch
      if (escaped) { escaped = false; continue }
      if (ch === '\\') { escaped = true } else if (ch === '"') quote = ''
      continue
    }
    if (quote === "'") {
      current += ch
      if (ch === "'") {
        if (raw[i + 1] === "'") { current += raw[i + 1]; i += 1 } else quote = ''
      }
      continue
    }
    if (ch === '"' || ch === "'") { quote = ch; current += ch; continue }
    if (ch === '[' || ch === '{') { issue(issues, 'UNSUPPORTED_NESTED', field, line); return { value: out, invalid: true } }
    if (ch === ']') { flush(); closed = true; i += 1; break }
    if (ch === ',') { flush(); continue }
    current += ch
  }
  if (!closed) { issue(issues, 'BAD_FLOW_SEQUENCE', field, line); return { value: out, invalid: true } }
  if (raw.slice(i).trim() !== '') { issue(issues, 'UNEXPECTED_AFTER_SEQUENCE', field, line); return { value: out, invalid: true } }
  return { value: out }
}

function parseHeader(body, issues) {
  const lines = body.split('\n')
  if (lines.length && lines[lines.length - 1] === '') lines.pop()
  const fields = Object.create(null)
  const fieldLines = new Map()
  const seen = new Set()
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    const lineNo = 2 + i
    if (line.length > FORMAT_LIMITS.lineChars) { issue(issues, 'LINE_TOO_LONG', 'frontmatter', lineNo); i += 1; continue }
    if (/^\s*$/.test(line) || /^\s*#/.test(line)) { i += 1; continue }
    if (/^[ \t]/.test(line)) { issue(issues, 'UNEXPECTED_INDENT', 'frontmatter', lineNo); i += 1; continue }
    if (line === '-' || line.startsWith('- ')) { issue(issues, 'UNEXPECTED_SEQUENCE', 'frontmatter', lineNo); i += 1; continue }
    const m = /^([^\s:#][^:]*?)(:)([ \t]*)(.*)$/.exec(line)
    if (!m) { issue(issues, 'INVALID_LINE', 'frontmatter', lineNo); i += 1; continue }
    const key = m[1].trim()
    if (!key || /\s$/.test(m[1])) { issue(issues, 'INVALID_KEY', 'frontmatter', lineNo); i += 1; continue }
    const field = safeField(key)
    if (seen.has(key)) issue(issues, 'DUPLICATE_KEY', field, lineNo)
    seen.add(key)
    fieldLines.set(key, lineNo)
    if (m[4] !== '' && m[3] === '') issue(issues, 'BAD_KEY_SEPARATOR', field, lineNo)
    let rawValue = m[4]
    let j = i + 1

    // 收集本键的块内容：空行、缩进行，或列 0 的 `- ` 项。
    const childLines = []
    while (j < lines.length) {
      const l = lines[j]
      if (l === '' || /^\s*#/.test(l)) { childLines.push(l); j += 1; continue }
      if (/^[ \t]/.test(l) || l === '-' || l.startsWith('- ')) { childLines.push(l); j += 1; continue }
      break
    }

    let value = ''
    const afterComment = stripComment(rawValue)
    const bare = afterComment.trim()
    if (bare !== '') {
      if (BLOCK_SCALAR.has(bare)) {
        const chunks = []
        for (const l of childLines) {
          if (l.trim() === '') { continue }
          if (/^\t/.test(l)) issue(issues, 'TAB_INDENT', field, lineNo)
          chunks.push(l.trim())
        }
        value = chunks.join(' ')
      } else if (bare.startsWith('[')) {
        const seq = parseFlowSequence(bare, issues, lineNo, field)
        value = seq.value
        if (seq.invalid) value = []
      } else if (bare.startsWith('{')) {
        issue(issues, 'UNSUPPORTED_FLOW_MAP', field, lineNo)
        value = bare
      } else {
        const scalar = parseScalarToken(bare, issues, lineNo, field)
        value = scalar.value
      }
    } else if (rawValue.trim() === '' && childLines.some((l) => l.trim() !== '')) {
      const nonEmpty = childLines.filter((l) => l.trim() !== '' && !/^\s*#/.test(l))
      const seqItems = nonEmpty.filter((l) => /^[ \t]*-([ \t]+|$)/.test(l))
      if (seqItems.length === nonEmpty.length) {
        const out = []
        for (const l of childLines) {
          if (l.trim() === '' || /^\s*#/.test(l)) continue
          if (/^\t/.test(l)) issue(issues, 'TAB_INDENT', field, lineNo)
          const sm = /^[ \t]*-[ \t]*(.*)$/.exec(l)
          if (!sm) { issue(issues, 'MIXED_BLOCK', field, lineNo); continue }
          const token = stripComment(sm[1]).trim()
          if (token === '') { issue(issues, 'EMPTY_SEQUENCE_ITEM', field, lineNo); continue }
          const parsed = parseScalarToken(token, issues, lineNo, field)
          if (!parsed.invalid && parsed.value !== '') out.push(parsed.value)
        }
        value = out
      } else {
        issue(issues, 'UNSUPPORTED_NESTED', field, lineNo)
        value = ''
      }
    } else if (rawValue.trim() !== '') {
    }
    if (bare !== '' && !BLOCK_SCALAR.has(bare) && childLines.some((l) => l.trim() !== '')) {
      issue(issues, 'UNEXPECTED_INDENT', field, lineNo)
    }

    if (key === 'summary' || key === 'description') {
      if (typeof value !== 'string') issue(issues, 'INVALID_SUMMARY_TYPE', field, lineNo)
      else if (value.trim() === '') issue(issues, 'EMPTY_SUMMARY', field, lineNo)
    }
    if (key === 'tags') {
      if (!Array.isArray(value)) issue(issues, 'INVALID_TAGS', field, lineNo)
      else if (!value.length) issue(issues, 'EMPTY_TAGS', field, lineNo)
    }
    fields[key] = value
    i = j
  }
  return { fields, fieldLines }
}

function calendarDate(value) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
  if (!m) return false
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])]
  if (mo < 1 || mo > 12 || d < 1) return false
  const date = new Date(Date.UTC(y, mo - 1, d))
  return date.getUTCFullYear() === y && date.getUTCMonth() === mo - 1 && date.getUTCDate() === d
}

/**
 * 严格检查一篇笔记。永不抛错，也不回显正文；诊断只含安全字段与 1 基行号。
 * `metadata.summary` 是显示值（`description` 兜底），`metadata.fields` 保留
 * 顶层原始键（未知键不丢）。`issues` 为空才视为可写入的新内容。
 */
export function inspectNote(raw) {
  const text = toLf(typeof raw === 'string' ? raw : '')
  const issues = []
  const metadata = { ...EMPTY_DEFAULT, tags: [], fields: {} }
  if (typeof raw !== 'string') return { metadata, issues, bodyStart: 0 }
  const header = locateHeader(text)
  if (header.kind === 'none') {
    issue(issues, 'MISSING_FRONTMATTER', '', 1)
    return { metadata, issues, bodyStart: 0 }
  }
  if (header.kind === 'unreliable') {
    issue(issues, 'UNCLOSED_FRONTMATTER', '', 1)
    return { metadata, issues, bodyStart: 0 }
  }
  const body = text.slice(header.openingEnd, header.closingStart)
  if (Buffer.byteLength(body, 'utf8') > FORMAT_LIMITS.headerBytes) {
    issue(issues, 'HEADER_TOO_LARGE', '', 1)
    return { metadata, issues, bodyStart: header.bodyStart }
  }
  if (body.split('\n').length > FORMAT_LIMITS.headerLines) {
    issue(issues, 'HEADER_TOO_MANY_LINES', '', 1)
    return { metadata, issues, bodyStart: header.bodyStart }
  }
  const { fields, fieldLines } = parseHeader(body, issues)
  const lineOf = (key) => fieldLines.get(key) ?? 1
  metadata.fields = fields
  const rawSummary = typeof fields.summary === 'string' ? fields.summary : ''
  const rawDescription = typeof fields.description === 'string' ? fields.description : ''
  metadata.summary = rawSummary.trim() !== '' ? rawSummary : rawDescription
  metadata.description = rawDescription
  metadata.date = typeof fields.date === 'string' ? fields.date : ''
  metadata.project = typeof fields.project === 'string' ? fields.project : ''
  const rawTags = Array.isArray(fields.tags) ? fields.tags : []
  const filtered = []
  const tagLine = lineOf('tags')
  for (const tag of rawTags) {
    if (typeof tag !== 'string') { issue(issues, 'INVALID_TAG', 'tags', tagLine); continue }
    const t = tag.trim()
    if (!t) { issue(issues, 'EMPTY_TAG', 'tags', tagLine); continue }
    if (t.includes(':')) { issue(issues, 'INVALID_TAG', 'tags', tagLine); continue }
    if (!filtered.includes(t)) filtered.push(t)
  }
  metadata.tags = filtered
  if (!hasField(fields, 'summary')) {
    if (!hasField(fields, 'description')) issue(issues, 'MISSING_SUMMARY', 'summary', 1)
    else if (rawDescription.trim() === '') issue(issues, 'MISSING_SUMMARY', 'summary', lineOf('description'))
  }
  if (!hasField(fields, 'date')) issue(issues, 'MISSING_DATE', 'date', 1)
  else if (typeof fields.date !== 'string' || !calendarDate(fields.date)) issue(issues, 'INVALID_DATE', 'date', lineOf('date'))
  if (!hasField(fields, 'tags')) issue(issues, 'MISSING_TAGS', 'tags', 1)
  metadata.title = firstH1(text, header.bodyStart)?.title ?? ''
  return { metadata, issues, bodyStart: header.bodyStart }
}

function hasField(fields, key) {
  return Object.prototype.hasOwnProperty.call(fields, key)
}

export function isInspectablyValid(inspected) {
  return inspected.issues.length === 0
}

function invalidFrontmatter(path, issues) {
  const safe = issues.slice(0, 12).map(({ code, field, line }) => ({
    code: String(code).slice(0, 40),
    field: typeof field === 'string' && /^[A-Za-z_][\w-]{0,31}$/.test(field) ? field : (field === '' ? '' : 'frontmatter'),
    line: Number.isInteger(line) ? line : 1,
  }))
  const summary = safe.map((i) => `${i.field || 'frontmatter'} ${i.code}（第 ${i.line} 行）`).join('；')
  const error = new LibraryError('INVALID_FRONTMATTER', `${path} 的 frontmatter 不符合格式要求：${summary}`)
  error.issues = safe
  return error
}

/**
 * 最终文本提交前调用。返回 `{warnings}`（历史坏头且只改正文时非空），
 * 不合规时抛 `INVALID_FRONTMATTER`。非受管路径直接放行。
 */
export function validateChange({ path, mode, before, after } = {}) {
  if (!isManagedNotePath(path)) return { warnings: [] }
  const exists = typeof before === 'string'
  const final = inspectNote(after)
  if (mode === 'create' || mode === 'overwrite' || (mode === 'append' && !exists)) {
    if (final.issues.length) throw invalidFrontmatter(path, final.issues)
    return { warnings: [] }
  }
  if (mode !== 'append' && mode !== 'replace') return { warnings: [] }
  if (!final.issues.length) return { warnings: [] }

  const prior = inspectNote(before)
  if (!prior.issues.length) {
    // 原本合规的头部被改坏或被移除——拒绝。
    throw invalidFrontmatter(path, final.issues)
  }
  const priorHeader = locateHeader(before)
  const finalHeader = locateHeader(after)
  if (priorHeader.kind === 'unreliable' || finalHeader.kind === 'unreliable') {
    const issues = final.issues.length ? final.issues : [{ code: 'UNCLOSED_FRONTMATTER', field: '', line: 1 }]
    throw invalidFrontmatter(path, issues)
  }
  if (priorHeader.kind === 'block' && finalHeader.kind === 'block') {
    const a = before.slice(0, priorHeader.headerEnd)
    const b = after.slice(0, finalHeader.headerEnd)
    if (a === b) return { warnings: prior.issues }
    throw invalidFrontmatter(path, final.issues)
  }
  if (priorHeader.kind === 'none' && finalHeader.kind === 'none') {
    // 无头部的历史笔记：只改正文，保留原样并警告。
    return { warnings: prior.issues.length ? prior.issues : [{ code: 'MISSING_FRONTMATTER', field: '', line: 1 }] }
  }
  throw invalidFrontmatter(path, final.issues)
}
