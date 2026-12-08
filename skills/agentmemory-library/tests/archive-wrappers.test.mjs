import test from 'node:test'
import assert from 'node:assert/strict'
import {copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {join, dirname, resolve} from 'node:path'
import {tmpdir} from 'node:os'
import {spawnSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
const scripts = fileURLToPath(new URL('../scripts/', import.meta.url))
const win = process.platform === 'win32'
function bash() {
  if (!win) return {exe:'sh'}
  const find = name => (spawnSync('where.exe',[name],{encoding:'utf8'}).stdout ?? '').trim().split(/\r?\n/).filter(Boolean)
  const candidates = [...find('bash.exe'), ...find('git.exe').map(path=>resolve(dirname(path),'..','bin','bash.exe'))]
  for (const exe of candidates) {
    const cygpath = [resolve(dirname(exe),'cygpath.exe'),resolve(dirname(exe),'..','usr','bin','cygpath.exe')].find(existsSync)
    if (existsSync(exe) && cygpath) return {exe,cygpath}
  }
  return null
}
for(const shell of ['cmd','sh']) test(`isolated ${shell} wrapper preserves failure and logs both stages`,t=>{
  const cmd = shell === 'cmd'
  const {exe,cygpath} = cmd ? {exe:process.env.ComSpec} : (bash() ?? {})
  if ((cmd && !win) || !exe) return t.skip('shell unavailable')
  const tmp = mkdtempSync(join(tmpdir(),'am wrapper-')); t.after(()=>rmSync(tmp,{recursive:true,force:true}))
  const entry = cmd ? 'archive-memsearch-local.cmd' : 'cron-upload.sh'
  for (const path of [entry,'archive-local-runner.mjs']) copyFileSync(join(scripts,path),join(tmp,path))
  for (const [path,status] of [['archive-memsearch.mjs',8],['sync.mjs',0]]) writeFileSync(join(tmp,path),`process.exit(${status})`)
  const env = {...process.env, USERPROFILE:tmp,HOME:tmp,XDG_STATE_HOME:tmp,AGENTMEMORY_NODE:process.execPath}
  if (win && !cmd) {
    // Git Bash's command lookup takes MSYS spelling; cygpath handles Unicode/spaces.
    const posix=p=>{const r=spawnSync(cygpath,['-u',p],{encoding:'utf8'}); assert.equal(r.status,0,String(r.error||r.stderr));return r.stdout.trim()}
    env.HOME=env.XDG_STATE_HOME=posix(tmp); env.AGENTMEMORY_NODE=posix(process.execPath)
  }
  const r=spawnSync(exe,cmd?['/d','/c',entry]:[entry],{cwd:tmp,env,encoding:'utf8'})
  assert.equal(r.status,8,String(r.error||r.stderr||r.stdout))
  const log=cmd?join(tmp,'.local','state','agentmemory-library','archive.log'):join(tmp,'agentmemory-library','upload.log')
  assert.match(readFileSync(log,'utf8'),/archive=8 index=0/)
})
