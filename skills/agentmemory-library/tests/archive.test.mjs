import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, readdirSync, rmSync, symlinkSync, statSync, copyFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {spawnSync} from 'node:child_process'
const scripts = fileURLToPath(new URL('../scripts/', import.meta.url))
const file = '2026-01-02.md'
function fixture(t, labels = ['project'], host = 'PC') {
  const temp = mkdtempSync(join(tmpdir(), 'am-archive-')); t.after(() => rmSync(temp,{recursive:true,force:true}))
  const lib = join(temp,'library'); mkdirSync(lib)
  const projects = labels.map((label,i) => {const path = join(temp,`p${i}`); const dir = join(path,'.memsearch','memory'); mkdirSync(dir,{recursive:true}); writeFileSync(join(dir,file),`# 2026-01-02\r\n## Session 09:00\r\n### 09:01\r\n<!-- session:old turn:1 -->\r\n- Memory summary unavailable: timeout\r\n## Session 11:00\r\n### 11:05\r\n<!-- session:new turn:2 -->\r\n- note ${i}\r\n`); return {path,label}})
  const cfg=join(temp,'cfg.json'), mem=join(temp,'mem.json'); writeFileSync(cfg,JSON.stringify({localRoot:lib})); writeFileSync(mem,JSON.stringify({projects,host}))
  const env={...process.env, AGENTMEMORY_ROOT:lib,AGENTMEMORY_CONFIG:cfg, AGENTMEMORY_MEMSEARCH_CONFIG:mem}
  const run=(...args)=>spawnSync(process.execPath,[join(scripts,'archive-memsearch.mjs'),...args],{encoding:'utf8',env,cwd:temp})
  return {temp,lib,projects,run,env}
}
test('session boundary is not a summary and original session start is retained',t=>{const f=fixture(t);assert.equal(f.run('--list').status,0); assert.equal(f.run('--check').status,0);assert.deepEqual(readdirSync(f.lib),[]); const r=f.run(); assert.equal(r.status,0,r.stderr);const out=readFileSync(join(f.lib,'memsearch归档','PC','project',file),'utf8'); assert.match(out,/1 条真实摘要 \+ 1 条未生成/);assert.match(out,/^## Session 11:00$/m);assert.match(out,/session:old turn:1/);assert.match(out,/<!-- session:new turn:2 -->/);assert.doesNotMatch(out,/Memory summary unavailable/);})
test('identical rerun preserves both markdown and state file',t=>{const f=fixture(t,['project'],'');assert.equal(f.run().status,0);const paths=[join(f.lib,'memsearch归档','project',file),join(f.lib,'.archive-state.json')];const old=paths.map(p=>[readFileSync(p,'utf8'),statSync(p).mtimeMs]);assert.equal(f.run().status,0);assert.deepEqual(paths.map(p=>[readFileSync(p,'utf8'),statSync(p).mtimeMs]),old)})
for(const [caseName,labels,host] of [['collision',['Project','project'],'PC'],['label',['../sibling'],'PC'],['host',['project'],'../other']]) test(`reject ${caseName} before writing`,t=>{const f=fixture(t,labels,host);assert.notEqual(f.run().status,0);assert.deepEqual(readdirSync(f.lib),[])})
test('reject redirected output parent before writing',t=>{const f=fixture(t);const outside=join(f.temp,'outside');mkdirSync(outside);symlinkSync(outside,join(f.lib,'memsearch归档'),process.platform==='win32'?'junction':'dir');assert.notEqual(f.run().status,0);assert.deepEqual(readdirSync(outside),[])})
test('no implicit project; --only still works without a project list',t=>{const f=fixture(t);writeFileSync(f.env.AGENTMEMORY_MEMSEARCH_CONFIG,'{}');assert.notEqual(f.run().status,0);assert.deepEqual(readdirSync(f.lib),[]);assert.equal(f.run('--only',f.projects[0].path,'--check').status,0)})
test('Windows rejects non-local project spellings before accessing them',{skip:process.platform!=='win32'},t=>{const f=fixture(t);for(const p of ['\\\\','/root','Q:relative']){writeFileSync(f.env.AGENTMEMORY_MEMSEARCH_CONFIG,JSON.stringify({projects:[p]}));const r=f.run('--check');assert.notEqual(r.status,0);assert.match(r.stderr,/本地绝对路径/)}})
test('an invalid option is never treated as permission to archive',t=>{const f=fixture(t);assert.notEqual(f.run('--chekc').status,0);assert.deepEqual(readdirSync(f.lib),[])})
test('local scheduler runs archive then index and reports failed phase',t=>{const f=fixture(t);const script=join(scripts,'archive-local-runner.mjs');assert.ok(existsSync(script),'missing local-only scheduler');copyFileSync(script,join(f.temp,'runner.mjs'));for(const name of ['archive-memsearch.mjs','sync.mjs'])writeFileSync(join(f.temp,name),`import {appendFileSync} from 'node:fs';appendFileSync(process.env.PROBE, JSON.stringify(['${name}',...process.argv.slice(2)])+'\\n');process.exit(Number(process.env['${name}'])||0)`);for(const [arc,idx] of [[0,0],[7,0],[0,9]]){const probe=join(f.temp,`probe${arc}-${idx}`);const r=spawnSync(process.execPath,[join(f.temp,'runner.mjs')],{encoding:'utf8',env:{...f.env,PROBE:probe,'archive-memsearch.mjs':String(arc),'sync.mjs':String(idx)}});assert.equal(r.status,idx||arc);assert.deepEqual(readFileSync(probe,'utf8').trim().split('\n').map(JSON.parse),[['archive-memsearch.mjs'],['sync.mjs','--index']])}})
