#!/usr/bin/env node
/** Archive local memsearch day notes; no network or model calls. */
import {createHash, randomUUID} from 'node:crypto'
import {lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync} from 'node:fs'
import {basename, dirname, isAbsolute, join, relative, resolve} from 'node:path'
import {homedir} from 'node:os'
import {localRoot} from './local-library.mjs'

const CONFIG = process.env.AGENTMEMORY_MEMSEARCH_CONFIG || join(homedir(), '.config', 'agentmemory-memsearch.json')
function localPath(p) {
  return typeof p === 'string' && (process.platform === 'win32' ? /^[a-z]:[\\/]/i.test(p) : isAbsolute(p))
}
const ARCHIVE = 'memsearch归档'
const help = 'node archive-memsearch.mjs [--check | --list] [--only <absolute-project-path>]\n默认归档；--check 预览；--list 列语料。使用本地库配置，项目清单可通过 AGENTMEMORY_MEMSEARCH_CONFIG 指定。'
const fail = message => { throw new Error(message) }
const usage = message => { throw Object.assign(new Error(`${message}\n${help}`), {exitCode: 2}) }
function options(args) {
  let mode = 'write', only
  while (args.length) {
    const a = args.shift()
    if (['--check','--list'].includes(a) && mode === 'write') mode = a.slice(2)
    else if (a === '--only' && !only && localPath(args[0])) only = resolve(args.shift())
    else usage(`未知选项、冲突或缺少绝对路径：${a}`)
  }
  return {mode, only}
}
function component(value) {
  if (typeof value !== 'string' || !value || /[<>:"/\\|?*\x00-\x1f]/u.test(value) || /[ .]$/u.test(value) || /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(value)) fail('host、label 及文件名必须是安全的单个目录项')
  return value
}
function requireType(path, type) {
  const s = lstatSync(path,{throwIfNoEntry:false})
  if (s && !(type === 'dir' ? s.isDirectory() : s.isFile())) fail(`拒绝链接或类型不符的路径：${path}`)
  return !!s
}
function slug(path) {
  return path.replaceAll('\\','/').split('/').filter(Boolean).map(s=>s.startsWith('.')?'dot-'+s.slice(1):s).join('-').replaceAll(':','').replace(/[^\p{L}\p{N}._-]+/gu,'-').replace(/-+/g,'-').replace(/^-|-$/g,'')
}
function projects(only) {
  if (!localPath(CONFIG)) fail('项目清单必须是本地绝对路径')
  const cfg = requireType(CONFIG,'file') ? JSON.parse(readFileSync(CONFIG,'utf8').replace(/^\uFEFF/,'')) : {}
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg) || (cfg.projects !== undefined && !Array.isArray(cfg.projects))) fail('项目配置无效：期望 {host?, projects?: []}')
  if (!requireType(CONFIG,'file') && process.env.AGENTMEMORY_MEMSEARCH_CONFIG) fail(`找不到指定的项目清单：${CONFIG}`)
  const host = cfg.host == null || cfg.host === '' ? '' : component(cfg.host)
  const rows = new Map(), owners = new Map()
  const add = entry => {
    const input = typeof entry === 'string' ? entry : entry?.path
    if (!localPath(input)) fail('项目 path 必须是本地绝对路径')
    const source = resolve(input), name = component(entry?.label ?? slug(input)), key = name.normalize('NFC').toLowerCase()
    if ((rows.has(source) && rows.get(source) !== name) || (owners.has(key) && owners.get(key) !== source)) fail(`项目归档目录冲突：${name}`)
    owners.set(key,source); rows.set(source,name)
  }
  if (!only && !cfg.projects?.length) fail('请设置 AGENTMEMORY_MEMSEARCH_CONFIG 指向含 projects 的项目清单，或使用 --only <本地绝对路径>')
  for (const entry of cfg.projects ?? []) add(entry)
  if (only && !rows.has(only)) add(only)
  return {host, rows: only ? [[only,rows.get(only)]] : rows}
}
function parse(raw, fallback) {
  let date = fallback, session = null, cur
  const entries = []
  for (const line of raw.replace(/^\uFEFF/,'').split(/\r\n?|\n/)) {
    let m
    if ((m = /^#\s+(\d{4}-\d{2}-\d{2})\s*$/.exec(line))) date = m[1]
    else if ((m = /^##\s+Session\s+(\d{1,2}:\d{2})\s*$/.exec(line))) { session = {time:m[1]}; cur = null }
    else if ((m = /^###\s+(\d{1,2}:\d{2})\s*$/.exec(line))) { cur = {time:m[1],session,anchor:'',lines:[]}; entries.push(cur) }
    else if (cur && (m = /^<!--\s*(session:.*?)\s*-->$/.exec(line))) cur.anchor = m[1]
    else if (cur && line.trim()) cur.lines.push(line.replace(/^\s*-\s?/,'').trim())
  }
  return {date,entries}
}
const good = e => e.lines.some(l=>!l.startsWith('Memory summary unavailable'))
function render(root,project,date,entries,src,bytes) {
  const ok = entries.filter(good), bad = entries.filter(e=>!good(e))
  const summary = `${date} 的 memsearch 自动摘要归档（${project}）・${ok.length} 条真实摘要${bad.length?` + ${bad.length} 条未生成`:''}`
  const out=['---',`date: ${date}`,`project: ${JSON.stringify(project)}`,`summary: ${JSON.stringify(summary)}`,'tags:','  - agentmemory/memsearch','  - memsearch','---','',`# memsearch 语料 · ${project} · ${date}`,'',`> 自动归档自 \`${src}\`（${(bytes/1024).toFixed(1)} KB，${entries.length} 条）`,'> 自动摘要不等于人工验证的结论。','']
  let last
  for (const e of ok) {
    const group = e.session ?? (/^session:(\S+)/.exec(e.anchor)?.[1] || e.time)
    if (group !== last) {out.push(`## Session ${e.session?.time ?? e.time}`,''); last = group}
    out.push(`### ${e.time}`)
    if (e.anchor) out.push(`<!-- ${e.anchor} -->`)
    out.push(...e.lines.map(l=>`- ${l}`),'')
  }
  if (bad.length) out.push('## 未生成摘要的时段','',...bad.map(e=>`- **${e.time}**${e.anchor?` \`${e.anchor}\``:''}`),'')
  out.push('## 相关','','- [[00 总览]]')
  const timeline = join(root,'时间线')
  if (requireType(timeline,'dir')) for (const f of readdirSync(timeline).sort()) if (f.startsWith(date) && f.endsWith('.md')) out.push(`- 当天人工日志：[[${basename(f,'.md')}]]`)
  return out.join('\n')+'\n'
}
function writeChanged(path,text) {
  if (requireType(path,'file') && readFileSync(path,'utf8') === text) return false
  mkdirSync(dirname(path),{recursive:true})
  const temp = `${path}.archive-${randomUUID()}.tmp`
  writeFileSync(temp,text,{flag:'wx'})
  try {renameSync(temp,path)} finally {rmSync(temp,{force:true})}
  return true
}
function main(args) {
  if (args.length === 1 && ['-h','--help'].includes(args[0])) { console.log(help); return }
  const {mode,only} = options(args), root = localRoot(), {host,rows} = projects(only)
  let base = join(root,ARCHIVE); requireType(base,'dir')
  if (host) {base=join(base,host);requireType(base,'dir')}
  const statePath=join(root,host ? `.archive-state.${host}.json` : '.archive-state.json')
  const state = requireType(statePath,'file') ? JSON.parse(readFileSync(statePath,'utf8')) : {}
  if (!state || typeof state !== 'object' || Array.isArray(state)) fail('归档状态不是对象')
  const plan=[], targetKeys=new Set(); let found=0
  for (const [project,label] of rows) {
    const dot = join(project,'.memsearch'), corpus=join(dot,'memory')
    if (!requireType(dot,'dir') || !requireType(corpus,'dir')) {if(only) fail(`找不到语料：${corpus}`);continue}
    found++; if(mode==='list')console.log(`${project} → ${corpus}`)
    const dest=join(base,label);requireType(dest,'dir')
    for (const f of readdirSync(corpus).filter(f=>f.endsWith('.md')).sort()) {
      component(f); const src=join(corpus,f), target=join(dest,f), key=[host,label,f].filter(Boolean).join('/')
      requireType(src,'file');requireType(target,'file')
      const folded=key.normalize('NFC').toLowerCase(); if(targetKeys.has(folded))fail(`归档路径重名：${key}`);targetKeys.add(folded)
      plan.push({project,src,target,key,f})
    }
  }
  if (!found) fail('没找到任何 .memsearch/memory 语料')
  let count=0
  for(const {project,src,target,key,f} of plan) {
    const bytes=readFileSync(src), {date,entries}=parse(bytes.toString('utf8'),basename(f,'.md'))
    if(mode==='list'){console.log(`${src}: ${entries.length} 条（${entries.filter(good).length} 有条文）`);continue}
    const content=render(root,project,date,entries,src,bytes.length)
    if(mode==='check'){const changed=!requireType(target,'file') || readFileSync(target,'utf8')!==content;count+=+changed;console.log(`${changed?'会写':'已是最新'}  ${relative(root,target)}`);continue}
    const changed=writeChanged(target,content), sha=createHash('sha256').update(bytes).digest('hex').slice(0,16);count+=+changed
    if (changed || state[key]?.sha!==sha) state[key]={sha,archivedAt:new Date().toISOString()}
  }
  if(mode==='write')writeChanged(statePath,JSON.stringify(state,null,2))
  if(mode!=='list')console.log(`${mode==='check'?'预览':'归档完成'}：${count} 个变更，${plan.length-count} 个未变`)
}
try {main(process.argv.slice(2))} catch(e){console.error(`✗ ${e.message}`);process.exitCode=e.exitCode ?? 1}
