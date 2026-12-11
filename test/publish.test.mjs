import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runPublish } from '../lib/publish.mjs'

function roots(t) {
  const temp=mkdtempSync(join(tmpdir(),'aml-publish-'))
  t.after(()=>rmSync(temp,{recursive:true,force:true}))
  const root=join(temp,'我的 notes'), other=join(temp,'other');mkdirSync(root);mkdirSync(other)
  writeFileSync(join(root,'note.md'),'# First')
  return {temp,root,other}
}
test('bundled publish via Node checks and verifies only the explicit local root', async t=>{
  const {root,other}=roots(t)
  const prior=process.env.AGENTMEMORY_ROOT
  try {
    process.env.AGENTMEMORY_ROOT=other
    const check=await runPublish(undefined,['--check'],{root});assert.equal(check.ok,true,check.stderrTail)
    assert.deepEqual(readdirSync(root),['note.md'])
    const verified=await runPublish(undefined,['--verify'],{root})
    assert.equal(verified.ok,true,verified.stderrTail);assert.equal(verified.exitCode,0)
    assert.deepEqual(verified.args,['--verify'])
    assert.equal(JSON.parse(readFileSync(join(root,'_index.json'),'utf8')).files[0].path,'note.md')
    assert.deepEqual(readdirSync(other),[])
    assert.throws(()=>runPublish(undefined,[]),{code:'INVALID_PUBLISH_ROOT'})
    assert.throws(()=>runPublish(undefined,[],{root:join(root,'not-created')}),{code:'INVALID_PUBLISH_ROOT'})
  } finally { if(prior === undefined) delete process.env.AGENTMEMORY_ROOT; else process.env.AGENTMEMORY_ROOT=prior }
})
test('explicit custom Node entry gets exact arguments/root, failure and timeout are structured',async t=>{
  const {root,temp}=roots(t)
  const script=join(temp,'custom maintenance.mjs')
  writeFileSync(script,"console.log(JSON.stringify({args:process.argv.slice(2),root:process.env.AGENTMEMORY_ROOT,exe:process.execPath}));process.exitCode=3")
  const r=await runPublish(script,['--check'],{root,timeoutMs:5000})
  assert.equal(r.ok,false);assert.equal(r.exitCode,3)
  assert.deepEqual(JSON.parse(r.stdoutTail),{root,args:['--check'],exe:process.execPath})
  writeFileSync(script,"setTimeout(()=>{},5000)")
  const pending=runPublish(script,[],{root,timeoutMs:100})
  assert.throws(()=>runPublish(script,[],{root}),{code:'PUBLISH_IN_PROGRESS'})
  const result=await pending
  assert.equal(result.ok,false);assert.equal(result.code,'PUBLISH_TIMEOUT')
  assert.throws(()=>runPublish(join(temp,'missing.mjs'),[],{root}),{code:'PUBLISH_SCRIPT_MISSING'})
})

test('unrecognized Electron host cannot be used to launch a Node script', t=>{
  const {root}=roots(t), saved=Object.getOwnPropertyDescriptor(process.versions,'electron')
  Object.defineProperty(process.versions,'electron',{value:'test',configurable:true})
  try { assert.throws(()=>runPublish(undefined,[],{root}),{code:'PUBLISH_NODE_UNAVAILABLE'}) }
  finally { if(saved) Object.defineProperty(process.versions,'electron',saved); else delete process.versions.electron }
})

test('DSH Windows host without packaged Node fails closed even when the Electron marker is absent', {skip: process.platform!=='win32'}, t=>{
  const {root,temp}=roots(t), saved=process.execPath
  const fixtureExe=join(temp,'DSH NEXT.exe')
  writeFileSync(fixtureExe,'not executable')
  process.execPath=fixtureExe
  try { assert.throws(()=>runPublish(undefined,[],{root}),{code:'PUBLISH_NODE_UNAVAILABLE'}) }
  finally { process.execPath=saved }
})
