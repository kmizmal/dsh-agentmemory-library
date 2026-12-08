import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, rmSync, symlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

const scripts = fileURLToPath(new URL('../scripts/', import.meta.url))
function fixture(t) {
  const temp = mkdtempSync(join(tmpdir(), 'agentmemory-cli-'))
  t.after(() => rmSync(temp, { recursive: true, force: true }))
  const root = join(temp, '资料 库'), home = join(temp, 'home'), config = join(temp, 'local.json')
  mkdirSync(root); mkdirSync(join(home, '.config'), { recursive: true })
  writeFileSync(config, JSON.stringify({ localRoot: root }))
  // Old search reads this path. Both versions see only this throwaway directory.
  writeFileSync(join(home, '.config', 'agentmemory-webdav.json'), JSON.stringify({ localRoot: root }))
  const env = { ...process.env, HOME: home, USERPROFILE: home, AGENTMEMORY_CONFIG: config, AGENTMEMORY_ROOT: '', NODE_OPTIONS: '', NODE_V8_COVERAGE: '' }
  const run = (entry, args = [], override = {}) => {
    const r = spawnSync(process.execPath, [join(scripts, entry + '.mjs'), ...args], { cwd: temp, env: { ...env, ...override }, encoding: 'utf8', timeout: 5000 })
    assert.ifError(r.error); return r
  }
  const note = (path, content) => { const dest = join(root, path); mkdirSync(dirname(dest), { recursive: true }); writeFileSync(dest, content) }
  return { temp, root, config, run, note }
}

test('retired commands reject before configuration; no mirror or state writes', t => {
  const { root, temp, run } = fixture(t)
  for (const name of ['sync', 'upload']) {
    // Missing *explicit* config: even pre-refactor programs cannot reach a transport.
    const env = { AGENTMEMORY_CONFIG: join(temp, 'absent.json') }
    for (const args of [[], ['--list'], ['--check'], ['--force'], ['--prune','--yes'], ['--overwrite-remote'], ['--index','--prune'], ['--index','--help','--prune'], ['--unknown']]) {
      const r = run(name, args, env); assert.notEqual(r.status, 0); assert.match(r.stderr, /退役|停用/, `${name} ${args}: ${r.stderr}`)
    }
    assert.equal(run(name, ['--help'], env).status, 0)
  }
  assert.deepEqual(readdirSync(root), [])
})

test('explicit legacy JSON selects only localRoot; old default is not auto-discovered', t => {
  const {temp,root,run,config,note}=fixture(t); note('here.md','# HERE')
  writeFileSync(config,JSON.stringify({localRoot:root,baseUrl:null,username:null,password:null,rcloneRemote:null}))
  assert.equal(run('sync',['--index']).status,0)
  assert.equal(run('search',['HERE']).status,0)
  const homeConfig=join(temp,'home','.config','agentmemory-local.json')
  assert.notEqual(run('search',['HERE'],{AGENTMEMORY_CONFIG:''}).status,0)
  writeFileSync(homeConfig,JSON.stringify({localRoot:root}))
  assert.equal(run('search',['HERE'],{AGENTMEMORY_CONFIG:''}).status,0)
  assert.equal(run('search',['HERE'],{AGENTMEMORY_ROOT:root,AGENTMEMORY_CONFIG:join(temp,'missing.json')}).status,0)
})

test('both compatibility entry points build the same local index without remote settings', t => {
  const { run, root, note } = fixture(t)
  note('a/one.md', '---\r\ndate: 2026-12-01\r\ntags: [cpu, ram]\r\n---\r\n# 标题\r\n你好')
  note('b/two.md', '---\ntags:\n  - first\n  - second\n---\n# Two')
  for (const entry of ['sync','upload']) {
    const r = run(entry, ['--index']); assert.equal(r.status, 0, r.stderr)
    const idx = JSON.parse(readFileSync(join(root,'_index.json'))); assert.equal(idx.total, 2)
    assert.deepEqual(idx.files[0].tags, ['cpu','ram']); assert.deepEqual(idx.files[1].tags,['first','second']); assert.equal(idx.files[0].size, readFileSync(join(root,'a','one.md')).length)
    assert.match(readFileSync(join(root, '_索引.md'),'utf8'), /\[\[a\/one\|标题\]\]/)
  }
})

test('search finds real titles, rejects ambiguous and outside paths, preserves same-line AND', t => {
  const { temp, run, note } = fixture(t); writeFileSync(join(temp, 'outside.md'), '# OUTSIDE')
  note('a/note.md', '# UNIQUE\nfirst\nsecond\n'); note('b/note.md', '# Another\nfirst second\n')
  assert.equal(run('search', ['UNIQUE', '--titles']).status, 0)
  const hit = run('search',['first','second']); assert.equal(hit.status, 0); assert.match(hit.stdout, /b[\\/]note.md/); assert.doesNotMatch(hit.stdout,/a[\\/]note.md/)
  assert.equal(run('search',['--show','note.md']).status,2)
  assert.equal(run('search',['does-not-match']).status,1)
  assert.equal(run('search',['--show','a/note.md','--lines','2-2']).status,0)
  for (const args of [['--show','../outside.md'],['--list','..']]) { const r=run('search',args); assert.equal(r.status,2); assert.doesNotMatch(r.stdout,/OUTSIDE|outside.md/) }
})

test('Windows rejects root-relative, drive-relative and network/device paths before filesystem use', {skip:process.platform!=='win32'}, t=>{
  const {run,temp}=fixture(t)
  const guard=join(temp,'guard.cjs')
  writeFileSync(guard,`const fs=require('node:fs');for(const key of ['lstatSync','readFileSync']){const orig=fs[key];fs[key]=function(p,...a){if(String(p)===process.env.BAD_PATH || String(p).endsWith('mirror') || String(p).startsWith(String.fromCharCode(92,92)))throw new Error('FS_TOUCHED');return orig.call(this,p,...a)}};require('node:module').syncBuiltinESMExports()`)
  for(const p of ['/root/mirror','\\\\root\\\\mirror','C:relative','\\\\\\\\example.invalid\\\\share','\\\\\\\\?\\\\C:\\\\data','\\\\\\\\.\\\\pipe\\\\bad']) for(const variable of ['AGENTMEMORY_ROOT','AGENTMEMORY_CONFIG']) {
    const r=run('sync',['--index'],{[variable]:p,BAD_PATH:p,NODE_OPTIONS:`--require "${guard.replaceAll('\\','/')}"`});assert.notEqual(r.status,0);assert.match(r.stderr,/盘符/);assert.doesNotMatch(r.stderr,/FS_TOUCHED/)
  }
})

test('verification rejects altered markdown even if generation timestamp survives',t=>{
  const {temp,note,run}=fixture(t);note('note.md','# NOTE');const guard=join(temp,'corrupt.cjs')
  // Model an altered readback at the filesystem boundary, not the verifier itself.
  writeFileSync(guard,`const fs=require('node:fs');const orig=fs.readFileSync;fs.readFileSync=function(p,...a){const v=orig.call(this,p,...a);return String(p).endsWith('_索引.md')&&typeof v==='string'?v+'unexpected bytes':v};require('node:module').syncBuiltinESMExports()`)
  const r=run('publish',['--verify'],{NODE_OPTIONS:`--require "${guard.replaceAll('\\','/')}"`});assert.equal(r.status,2,r.stdout)
})

test('mixed-case markdown is indexed and listed with the same metadata as search',t=>{
  const {root,run,note}=fixture(t);note('notice.Md','---\ndate: 2026-12-01\nsummary: mixed case summary\n---\n# Mixed Title')
  assert.equal(run('sync',['--index']).status,0);assert.equal(JSON.parse(readFileSync(join(root,'_index.json'))).files[0].title,'Mixed Title');assert.match(readFileSync(join(root,'_索引.md'),'utf8'),/\[\[notice\|Mixed Title\]\]/)
  assert.match(run('search',['--list']).stdout,/mixed case summary/);assert.equal(run('search',['--titles','Mixed Title']).status,0)
})

test('publication supports read-only check, explicit verification, no-verify and rejects typos', t => {
  const { root, run, note } = fixture(t); note('notes.md','# notes')
  assert.equal(run('publish',['--check']).status,0); assert.equal(existsSync(join(root,'_index.json')),false)
  for(const args of [[],['--verify'],['--no-verify']]) {const r=run('publish',args); assert.equal(r.status,0,r.stderr)}
  assert.notEqual(run('publish',['--verfiy']).status,0)
})

test('index/search skip external directory links; a redirected index output refuses before writing', t => {
  const { temp, root, run, note }=fixture(t); note('a.md','# local'); const outside=join(temp,'outside'); mkdirSync(outside); writeFileSync(join(outside,'secret.md'),'private text')
  symlinkSync(outside,join(root,'linked'),process.platform==='win32'?'junction':'dir')
  const r=run('sync',['--index']); assert.equal(r.status,0,r.stderr); assert.equal(JSON.parse(readFileSync(join(root,'_index.json'))).total,1)
  assert.equal(run('search',['private']).status,1); assert.notEqual(run('search',['--show','linked/secret.md']).status,0)
  const generated=join(root,'_索引.md'); rmSync(generated); symlinkSync(outside,generated,process.platform==='win32'?'junction':'dir'); const before=readFileSync(join(root,'_index.json'),'utf8')
  assert.notEqual(run('sync',['--index']).status,0); assert.equal(readFileSync(join(root,'_index.json'),'utf8'),before); assert.equal(readFileSync(join(outside,'secret.md'),'utf8'),'private text')
})
