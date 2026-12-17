import { lstatSync, mkdirSync, mkdtempSync, rmdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, join, posix } from 'node:path'
import { indexNames, isMarkdown, localRoot, metadata, walk } from './local-library.mjs'

function checkOutputs(root) {
  for (const name of indexNames) {
    const st = lstatSync(join(root,name), { throwIfNoEntry:false })
    if (st && !st.isFile()) throw new Error(`索引目标不是普通文件：${name}`)
  }
}
// All bundled index entrypoints (publish/sync/upload) share this lock; keep the
// optional readback inside it so that it verifies this generation.
export function rebuildIndex(root, verify) {
  const lock = join(root, '.agentmemory-publish.lock')
  try { mkdirSync(lock, {mode:0o700}) } catch (e) {
    if (e.code === 'EEXIST') throw new Error('另一项维护持有发布锁；如进程异常退出，请确认无维护任务后再删除：' + lock)
    throw e
  }
  try {
    const result = generate(root)
    verify?.(result)
    return result
  } finally { rmdirSync(lock) }
}

function generate(root) {
  checkOutputs(root)
  const files = [], dirs = Object.create(null)
  for (const { path, abs } of walk(root)) {
    const entry = { path, size:statSync(abs).size }
    if (isMarkdown(path)) {
      const raw = readFileSync(abs,'utf8'); const {title, tags, date, project, summary, issues} = metadata(raw, path)
      Object.assign(entry,{title,tags,date,project,summary,issues,lines:raw.split('\n').length})
    }
    files.push(entry)
    const key = posix.dirname(path); (dirs[key === '.' ? '(根)' : key] ??= []).push(entry)
  }
  const index = {generatedAt:new Date().toISOString(),total:files.length,dirs,files}
  const lines = ['# 资料库索引（自动生成，别手改）','','> '+index.generatedAt+' ・ '+files.length+' 个文件','']
  for (const dir of Object.keys(dirs).sort()) {
    lines.push(`## ${dir}`,'')
    for (const f of dirs[dir]) {
      const link = isMarkdown(f.path) ? `[[${f.path.slice(0,-3)}${f.title && f.title !== posix.basename(f.path).slice(0,-3) ? '|'+f.title : ''}]]` : '`'+f.path+'`'
      lines.push(`- **${link}**${f.date ? ' · '+f.date : ''}${f.tags?.length ? ' · '+f.tags.join(', ') : ''} (${f.size} B)`)
      if (f.summary) lines.push('  - '+f.summary.slice(0,300))
    }
    lines.push('')
  }
  // Stage both files before publishing; rename replaces the directory entry
  // rather than writing through an existing hardlink. Atomic per file, not as a pair.
  const stage = mkdtempSync(join(root,'.agentmemory-index-'))
  try {
    writeFileSync(join(stage,indexNames[0]), JSON.stringify(index,null,2)+'\n', {flag:'wx'})
    writeFileSync(join(stage,indexNames[1]), lines.join('\n'), {flag:'wx'})
    checkOutputs(root)
    for (const name of indexNames) renameSync(join(stage,name),join(root,name))
  } finally { rmSync(stage,{recursive:true,force:true}) }
  return {index,markdown:lines.join('\n')}
}

export function legacyIndexCLI(argv) {
  const flags = argv.slice(2)
  if (flags.length === 1 && ['--help','-h'].includes(flags[0])) {
    console.log(`用法：node ${basename(argv[1])} --index\n仅重建本地索引。独立传输已退役；日常查写请用 library_*。`); return 0
  }
  if (flags.length !== 1 || flags[0] !== '--index') {
    console.error('独立传输已退役。仅支持 --index 或 --help；未访问资料库。'); return 3
  }
  try { const {index:idx} = rebuildIndex(localRoot()); console.log(`✓ 索引已重建：${idx.total} 个文件`); return 0 }
  catch (e) { console.error(`✗ ${e.message}`); return 1 }
}
