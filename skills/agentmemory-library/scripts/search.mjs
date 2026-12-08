#!/usr/bin/env node
import { lstatSync, readFileSync } from 'node:fs'
import { join, posix } from 'node:path'
import { checkedPath, entries, isMarkdown, localRoot, metadata, walk } from './local-library.mjs'

const usage = `本地资料库检索（AGENTMEMORY_ROOT 或仅含 localRoot 的 AGENTMEMORY_CONFIG）
  search <关键词…> [--titles] [--tag 标签] [--limit N]  同行 AND；--titles 查标题和 frontmatter
  search --list [目录] | --recent | --index
  search --show <相对路径或唯一片段> [--lines N[-M]]
退出码：0 成功 / 1 无结果或库不可用 / 2 用法错误或路径不安全。`
class UsageError extends Error {}
function scoped(root, path) {
  try { return checkedPath(root,path) } catch(e) {throw new UsageError(e.message)}
}
function* notes(root) { for (const f of walk(root)) if (isMarkdown(f.path)) yield f }
function show(root, frag, range) {
  const direct=scoped(root,frag)
  let hit=lstatSync(direct,{throwIfNoEntry:false})?.isFile() ? {path:frag,abs:direct} : null
  if (!hit) {
    const all=[...notes(root)], key=frag.toLowerCase().replaceAll('\\','/')
    const exact=all.filter(f=>posix.basename(f.path).toLowerCase() === key)
    const norm=s=>s.toLowerCase().replace(/\s+/g,'')
    const matches=exact.length ? exact : all.filter(f=>norm(f.path).includes(norm(key)))
    if (matches.length>1) throw new UsageError(`匹配不唯一，请指定库内相对路径：\n${matches.map(f=>f.path).join('\n')}`)
    hit=matches[0]
  }
  if (!hit) {console.error('找不到：'+frag);return 1}
  const raw=readFileSync(hit.abs,'utf8')
  if (!range) {console.log(raw);return 0}
  const m=/^([1-9]\d*)(?:-([1-9]\d*))?$/.exec(range)
  if (!m || (m[2] && +m[2]<+m[1])) throw new UsageError('--lines 需要 N 或 N-M（从 1 开始）')
  const lines=raw.split(/\r?\n/), from=Math.min(+m[1],lines.length), to=Math.min(+(m[2] || from+30),lines.length)
  console.log(`── ${hit.path}  第 ${from}-${to} 行 / 共 ${lines.length} 行 ──`)
  for(let i=from;i<=to;i++) console.log(`${String(i).padStart(4)}│ ${lines[i-1]}`)
  return 0
}
function list(root, frag) {
  const dir=frag ? scoped(root,frag) : root
  if (!lstatSync(dir,{throwIfNoEntry:false})?.isDirectory()) {console.error('目录不存在：'+frag);return 1}
  console.log(`📁 ${frag || '(根)'}`)
  for (const e of entries(dir)) {
    if (e.isDirectory()) {console.log(`  ${e.name}/`);continue}
    const abs=join(dir,e.name), fm=isMarkdown(e.name) ? metadata(readFileSync(abs,'utf8')) : null
    console.log(`  ${e.name} (${(lstatSync(abs).size/1024).toFixed(1)} KB)${fm ? [' ',fm.date,...fm.tags,fm.summary].filter(Boolean).join(' ') : ''}`)
  }
  return 0
}
function recent(root) {
  const rows=[]
  for (const f of notes(root)) { const m=metadata(readFileSync(f.abs,'utf8')); if (m.date) rows.push({...m,path:f.path}) }
  for(const r of rows.sort((a,b)=>b.date.localeCompare(a.date))) console.log(`${r.date}  ${r.title || posix.basename(r.path)}\n  ${r.path}${r.summary ? '\n  '+r.summary : ''}`)
  return 0
}
function indexSummary(root) {
  const path=scoped(root,'_index.json')
  if(!lstatSync(path,{throwIfNoEntry:false})?.isFile()) {console.error('还没有本地索引，请先运行 sync.mjs --index');return 1}
  const idx=JSON.parse(readFileSync(path,'utf8'))
  console.log(`生成时间 ${idx.generatedAt} ・ ${idx.total} 个文件`)
  for(const [dir,files] of Object.entries(idx.dirs)) { console.log(`\n${dir}`); for(const f of files) console.log(`  ${posix.basename(f.path)} (${(f.size/1024).toFixed(1)}KB)`) }
  return 0
}
function search(root, words, {titles, tag, limit}) {
  const needles=words.join(' ').toLowerCase().split(/\s+/).filter(Boolean)
  if (!needles.length) throw new UsageError(usage)
  const matches=s=>{const low=s.toLowerCase();return needles.every(n=>low.includes(n))}, hits=[]
  for(const f of notes(root)) {
    const raw=readFileSync(f.abs,'utf8'), fm=metadata(raw)
    if(tag && !fm.tags.some(t=>t.toLowerCase().includes(tag.toLowerCase()))) continue
    const inTitle=matches(fm.title+'\n'+fm.head)
    if(titles && !inTitle) continue
    const sample=[]; let n=0
    for(const [i,line] of raw.split(/\r?\n/).entries()) if(matches(line)) {n++; if(sample.length<6) sample.push(`  ${String(i+1).padStart(4)}│ ${line.trim().slice(0,160)}`)}
    if(titles || n) hits.push({f,fm,sample,n,score:titles ? 100 : n+(inTitle?50:0)})
  }
  if(!hits.length) {console.error('没有匹配：'+words.join(' '));return 1}
  hits.sort((a,b)=>b.score-a.score); console.log(`找到 ${hits.length} 篇：`)
  for(const {f,fm,sample,n} of hits.slice(0,limit ?? hits.length)) {
    console.log(`▸ ${fm.title || posix.basename(f.path)}\n  ${[f.path,fm.date,...fm.tags].filter(Boolean).join(' ・ ')}`)
    if(fm.summary) console.log('  '+fm.summary.slice(0,200)); for(const line of sample) console.log(line); if(n>sample.length) console.log(`  …还有 ${n-sample.length} 处命中`)
  }
  return 0
}
function main(args) {
  if (!args.length || (args.length===1 && ['-h','--help'].includes(args[0]))) {console.log(usage);return 0}
  const options={}, words=[]; let mode='search', target
  const select=m=>{if(mode!=='search') throw new UsageError('请选择一个检索模式');mode=m}
  for(let i=0;i<args.length;i++) {
    const a=args[i], value=()=>{if(!args[i+1] || args[i+1].startsWith('--')) throw new UsageError(`${a} 缺少参数`);return args[++i]}
    if(a==='--show') {select('show');target=value()}
    else if(a==='--list') {select('list'); if(args[i+1] && !args[i+1].startsWith('--')) target=value()}
    else if(a==='--recent' || a==='--index') select(a.slice(2))
    else if(a==='--titles') options.titles=true
    else if(a==='--tag') options.tag=value()
    else if(a==='--lines') options.lines=value()
    else if(a==='--limit') {const v=value();if(!/^[1-9]\d*$/.test(v) || !Number.isSafeInteger(+v)) throw new UsageError('--limit 需要正整数');options.limit=+v}
    else if(a.startsWith('-')) throw new UsageError('未知参数：'+a)
    else words.push(a)
  }
  if ((mode!=='show' && options.lines) || (mode!=='search' && (words.length || options.tag || options.titles || options.limit))) throw new UsageError(usage)
  const root=localRoot()
  if (mode==='show') return show(root,target,options.lines)
  if (mode==='list') return list(root,target)
  if (mode==='recent') return recent(root)
  if (mode==='index') return indexSummary(root)
  return search(root,words,options)
}
try {process.exitCode=main(process.argv.slice(2))} catch(e) {console.error(`✗ ${e.message}`);process.exitCode=e instanceof UsageError?2:1}
