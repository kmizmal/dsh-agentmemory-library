// Shared by the offline CLIs. Never discover a remote mirror or create a missing root.
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, posix, resolve, win32 } from 'node:path'

export const indexNames = ['_index.json', '_索引.md']
export const isMarkdown = name => /\.md$/i.test(name)
function absoluteLocalPath(value, field) {
  if (process.platform === 'win32' && (typeof value !== 'string' || !/^[A-Za-z]:[\\/]/.test(value))) throw new Error(`${field} 需要带盘符的本地绝对路径，不接受 UNC 或设备路径`)
  if (typeof value !== 'string' || !isAbsolute(value)) throw new Error(`${field} 需要本地绝对路径`)
  return value
}
export function localRoot() {
  let root = process.env.AGENTMEMORY_ROOT
  if (!root) {
    const config = process.env.AGENTMEMORY_CONFIG || join(homedir(), '.config', 'agentmemory-local.json')
    absoluteLocalPath(config, '配置路径')
    try { root = JSON.parse(readFileSync(config, 'utf8').replace(/^\uFEFF/, '')).localRoot }
    catch { throw new Error('未找到可读的本地配置；请设置 AGENTMEMORY_ROOT 或 AGENTMEMORY_CONFIG（仅需 localRoot）') }
  }
  const path = resolve(absoluteLocalPath(root, 'localRoot'))
  if (!lstatSync(path).isDirectory()) throw new Error('资料库根必须是目录，不能是链接')
  return realpathSync(path)
}

export function entries(dir) {
  return readdirSync(dir, { withFileTypes: true }).filter(e => !e.name.startsWith('.') && !indexNames.includes(e.name) && !e.isSymbolicLink() && (e.isFile() || e.isDirectory())).sort((a,b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
}
export function* walk(dir, prefix='') {
  for (const e of entries(dir)) {
    const path = prefix + e.name, abs = join(dir, e.name)
    if (e.isDirectory()) yield* walk(abs, path + '/')
    else yield { path, abs }
  }
}

// Run every user-supplied segment through lstat, not just the final path. On
// Windows '.. ', streams and drive-relative inputs are not ordinary note names.
export function checkedPath(root, raw) {
  if (!raw || posix.isAbsolute(raw) || win32.parse(raw).root || /[\x00-\x1f:]/.test(raw)) throw new Error('需要库内相对路径')
  let path = root
  for (const part of raw.replaceAll('\\','/').split('/')) {
    if (!part || part === '.') continue
    if (part.startsWith('.') || /[. ]$/.test(part) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(part)) throw new Error('不支持隐藏、越界或保留路径')
    path = join(path, part)
    if (lstatSync(path, { throwIfNoEntry:false })?.isSymbolicLink()) throw new Error('不跟随资料库内链接')
  }
  return path
}

// Read only the metadata used by these CLIs; this is not a general YAML parser.
export function metadata(raw) {
  const text = raw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
  const match = /^---\n([\s\S]*?)^---[ \t]*(?:\n|$)/m.exec(text)
  const front = match?.index === 0 ? match : null
  const head = front?.[1] || '', body = front ? text.slice(front[0].length) : text
  const unquote = s => s.trim().replace(/^(?:"([\s\S]*)"|'([\s\S]*)')$/, (_,a,b) => a ?? b)
  const out = { head, title: body.match(/^#[ \t]+(.+)$/m)?.[1]?.trim() || '', tags:[], date:'', summary:'' }
  const rows = head.split('\n')
  for (let i=0;i<rows.length;i++) {
    const m = /^(summary|description|date|project|title|tags):[ \t]*(.*)$/.exec(rows[i]); if (!m) continue
    const [,key,value] = m
    if (key === 'tags') {
      if (value.trim()) out.tags.push(...value.replace(/^\s*\[|\]\s*$/g,'').split(',').map(unquote).filter(Boolean))
      else while (i+1 < rows.length && /^\s*-\s+/.test(rows[i+1])) out.tags.push(unquote(rows[++i].replace(/^\s*-\s+/,'')))
    } else {
      let val = value
      if (/^(?:[>|][+-]?)?$/.test(val.trim())) {
        const lines = []; while (i+1<rows.length && /^\s+\S/.test(rows[i+1])) lines.push(rows[++i].trim()); val = lines.join(' ')
      }
      if (key !== 'title' || !out.title) out[key === 'description' ? 'summary' : key] = unquote(val)
    }
  }
  out.tags = [...new Set(out.tags)]
  return out
}
