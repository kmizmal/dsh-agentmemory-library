/** Public DSH runtime modules + minimal local host adapter; never starts the desktop application or reads a profile. */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { createRequire, registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
const names=['@deepseek-ai/dsh-tools','@deepseek-ai/schemastery']
const runtimeNames=['@deepseek-ai/cordis','@deepseek-ai/dsh-tool-registry-native']
const safeChild = (root,rel) => {
  const dst=path.resolve(root,...rel.split('/'))
  if (!dst.startsWith(root+path.sep)) throw Error('unsafe module directory')
  return dst
}

/** Read the module closure, not any other Electron resources. No external ASAR utility or lifecycle hooks. */
function extractModules(asar,out) {
  const fd=fs.openSync(asar,'r')
  function readAt(n,offset) {
    if(!Number.isSafeInteger(n)||n<0||n>128*1024*1024||!Number.isSafeInteger(offset)||offset<0) throw Error('invalid ASAR metadata')
    const buf=Buffer.alloc(n); let pos=0
    while(pos<n){const got=fs.readSync(fd,buf,pos,n-pos,offset+pos); if(!got) throw Error('truncated ASAR');pos+=got}
    return buf
  }
  try {
    const head=readAt(16,0), tree=JSON.parse(readAt(head.readUInt32LE(12),16).toString('utf8')), start=8+head.readUInt32LE(4)
    const at=n=>n.split('/').reduce((o,k)=>o?.files?.[k],tree)
    const bytes=(n,x=at(n))=>x.unpacked?fs.readFileSync(safeChild(asar+'.unpacked',n)):readAt(x.size,start+Number(x.offset))
    function copy(n,x) {
      if(x.link) return
      if(x.files){for(const [k,v] of Object.entries(x.files)){if(k!=='node_modules')copy(n+'/'+k,v)};return}
      const dst=safeChild(out,n)
      fs.mkdirSync(path.dirname(dst),{recursive:true})
      fs.writeFileSync(dst,bytes(n,x),{flag:'wx'})
    }
    const seen=new Set()
    function extract(pkg,from) {
      const n=[from&&from+'/node_modules/'+pkg,'node_modules/'+pkg].find(s=>s&&at(s+'/package.json'))
      if (!n || seen.has(n)) return
      seen.add(n); copy(n,at(n))
      const m=JSON.parse(bytes(n+'/package.json'))
      for(const d of Object.keys({...m.dependencies,...m.optionalDependencies,...m.peerDependencies}))extract(d,n)
    }
    ;[...names,...runtimeNames].forEach(n=>extract(n))
  } finally { fs.closeSync(fd) }
}

export async function smoke(packageRoot) {
  const work=fs.mkdtempSync(path.join(tmpdir(),'aml-native-'))
  let hooks
  try {
    const home=path.join(work,'home'), library=path.join(work,'library')
    fs.mkdirSync(home);fs.mkdirSync(library)
    // Resolve only executable application resources, not settings, cache or credentials.
    const asar=process.env.DSH_TEST_ASAR || (process.platform==='win32' && process.env.LOCALAPPDATA &&
      path.join(process.env.LOCALAPPDATA,'Programs','DSH NEXT','resources','app.asar'))
    const explicitModules=process.env.DSH_HOST_MODULE_ROOT
    if(!explicitModules && !(asar&&fs.existsSync(asar))) throw Error('native gate requires DSH_HOST_MODULE_ROOT or DSH_TEST_ASAR (installed application resources; not your profile)')
    let anchor
    if(explicitModules) {
      const absolute=path.resolve(explicitModules)
      anchor=path.join(absolute,'native-smoke.mjs')
    } else {
      extractModules(path.resolve(asar),work)
      anchor=path.join(work,'native-smoke.mjs')
    }
    for(const key of Object.keys(process.env))if(/^(?:AGENTMEMORY|DSH|WEBDAV|OBSIDIAN|XDG)_/.test(key))delete process.env[key]
    Object.assign(process.env,{HOME:home,USERPROFILE:home,DSH_HOME:home,DSH_AGENTS_HOME:home})
    const require=createRequire(anchor)
    const urls=Object.fromEntries(names.map(n=>[n,pathToFileURL(require.resolve(n)).href]))
    const rootPrefix=pathToFileURL(path.resolve(packageRoot)+path.sep).href
    hooks=registerHooks({resolve(n,ctx,next){if(Object.hasOwn(urls,n)&&ctx.parentURL?.startsWith(rootPrefix))return {url:urls[n],shortCircuit:true};return next(n,ctx)}})
    const entry=await import(pathToFileURL(path.join(packageRoot,'index.js')).href)
    const [{Context,Service}, dshTools, nativeRegistry]=await Promise.all(
      [runtimeNames[0],names[0],runtimeNames[1]].map(name=>import(pathToFileURL(require.resolve(name)).href)))
    class Prompt extends Service {
      constructor(ctx){super(ctx,'systemPrompt')}
      section(){return ()=>{}} tools(){return ()=>{}}
      assemble(){return {sections:[],contexts:[],tools:[],variables:{}}}
    }
    const ctx=new Context()
    try {
      await ctx.plugin(Prompt).await()
      await ctx.plugin(dshTools.ToolRuntime).await()
      await ctx.plugin(nativeRegistry).await()
      const fiber=ctx.plugin(entry,{mode:'local',local:{root:library},guidance:false})
      await fiber.await()
      assert.equal(ctx.tools.getAll().length,7)
      for(const schema of ctx.tools.getAll()) dshTools.assertSupportedJsonSchema(schema.parameters)
      let seq=0
      const call=async(name,args)=>{
        const id='smoke-'+ ++seq
        const batch=await ctx.tools.execute({calls:[{id,name:'library_'+name,arguments:JSON.stringify(args)}],signal:new AbortController().signal})
        const r=batch.results.find(v=>v.callId===id)?.result
        assert.equal(r?.isError,false,'host rejected '+name)
        const v=JSON.parse(r.content.filter(b=>b.type==='text').map(b=>b.text).join('\n'))
        assert.equal(v.ok,true,'native '+name+': '+(v.code??''));return v
      }
      assert.equal((await call('status',{})).root,library)
    assert.equal((await call('write',{path:'check.md',content:'# Check\n\nblueberry',mode:'create',publish:true})).publish.ok,true)
    assert.equal((await call('list',{})).entries.some(e=>e.path==='check.md'),true)
    assert.match((await call('read',{path:'check.md'})).content,/blueberry/)
    assert.equal((await call('search',{query:'blueberry'})).hits[0].path,'check.md')
    assert.equal((await call('replace',{path:'check.md',oldString:'blueberry',newString:'peach'})).changed,true)
    assert.equal((await call('publish',{check:true})).exitCode,0)
    assert.ok(fs.existsSync(path.join(library,'_index.json'))&&!fs.existsSync(path.join(home,'_index.json')))
      await fiber.dispose()
      assert.equal(ctx.tools.getAll().length,0)
      console.log('Native packaged-entry smoke: real Cordis, ToolRuntime, native tool registry, seven tool schemas/calls and dispose; selected-root publish verified. No desktop GUI.')
    } finally {await ctx.fiber.dispose()}
  } finally { hooks?.deregister();fs.rmSync(work,{recursive:true,force:true}) }
}
