/** Cross-platform source, installed artifact and release gates. No profile plugin installation. */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
const root=resolve(import.meta.dirname,'..')
const release=process.argv.includes('--release')
const acceptance=process.argv.includes('--acceptance')
const packaging=acceptance || release || process.argv.includes('--package')
const privateDir=mkdtempSync(join(tmpdir(),'aml-delivery-'))
const home=join(privateDir,'home'), scratch=join(privateDir,'scratch'); mkdirSync(home);mkdirSync(scratch)
const hostModules=process.env.DSH_HOST_MODULE_ROOT,hostAsar=process.env.DSH_TEST_ASAR
const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>!/^(?:AGENTMEMORY|DSH|WEBDAV|OBSIDIAN|XDG|NODE_OPTIONS|npm_config_)/i.test(k)))
Object.assign(env,{HOME:home,USERPROFILE:home,TEMP:scratch,TMP:scratch,TMPDIR:scratch,DSH_HOME:home,DSH_AGENTS_HOME:home,CI:'1',REQUIRE_RENDER_TESTS:'1',
  npm_config_cache:join(privateDir,'npm-cache'),npm_config_userconfig:join(home,'npmrc'),npm_config_globalconfig:join(home,'npm-globalrc')})
if(hostModules)env.DSH_HOST_MODULE_ROOT=hostModules
if(hostAsar)env.DSH_TEST_ASAR=hostAsar
function run(exe,args,{cwd=root,quiet=false,timeout=180_000}={}){
  const r=spawnSync(exe,args,{cwd,env,encoding:'utf8',timeout,windowsHide:true,maxBuffer:40*1024*1024})
  if(r.error) throw r.error
  if(r.status!==0){
    const excerpts=(r.stdout??'').match(/^not ok [^\n]+[\s\S]{0,650}/gm)
    throw Error(basename(exe)+' '+args[0]+' failed: '+(excerpts?.join('\n')??(r.stdout+'\n'+r.stderr).slice(-1800)))
  }
  if(!quiet&&r.stdout)process.stdout.write(r.stdout)
  return r.stdout.replaceAll('\r\n','\n')
}
const node=(args,opts)=>run(process.execPath,args,opts)
function npm(args,opts){
  // Windows cannot spawn npm.cmd without a shell. Invoke the npm JS entrypoint instead.
  const cli=[process.env.npm_execpath,join(dirname(process.execPath),'node_modules/npm/bin/npm-cli.js'),
    join(dirname(process.execPath),'../lib/node_modules/npm/bin/npm-cli.js')].find(p=>p&&basename(p)==='npm-cli.js'&&existsSync(p))
  if(cli)return node([cli,...args],opts)
  if(process.platform==='win32')throw Error('npm-cli.js not found beside Node; run via npm run test:package')
  return run('npm',args,opts)
}
function sources(dir){
  return readdirSync(join(root,dir),{withFileTypes:true}).filter(x=> !['vendor','node_modules'].includes(x.name))
    .flatMap(x=>x.isDirectory()?sources(join(dir,x.name)):/\.(?:mjs|js|cjs)$/.test(x.name)?[join(dir,x.name)]:[])
}
try{
  const mandatory=['index.js','client.js','package.json','cordis.patch.yml','mcp/server.mjs','lib/public-output.mjs',
    ...['publish','local-index','local-library'].map(n=>'skills/agentmemory-library/scripts/'+n+'.mjs')]
  const code=['index.js','client.js',...['lib','mcp','scripts','test','skills/agentmemory-library/scripts','skills/agentmemory-library/tests'].flatMap(sources)]
  for(const f of code)node(['--check',f],{quiet:true})
  const manifest=JSON.parse(readFileSync(join(root,'package.json'),'utf8'))
  assert.ok(manifest.engines.node&&manifest.engines.dsh&&manifest.type==='module'&&manifest.main==='index.js')
  const patch=readFileSync(join(root,manifest.dsh.bundle.patch),'utf8')
  assert.ok(patch.includes('insert:')&&patch.includes(manifest.name))
  console.log('Syntax: '+code.length+' JS files; DSH manifest OK.')
  // OS-specific checks are never credited on the wrong platform; any unplanned skip is fatal.
  const allowedSkip = process.platform==='win32'
    ? ['G11：原子写保留原文件权限（POSIX）','no-op and same-directory atomic replacement leave permissions unchanged']
    : ['Windows 命名冲突：目录与文件的大小写变体均不落盘','DSH Windows host without packaged Node fails closed even when the Electron marker is absent']
  function tests(files,pattern) {
    const r=node(['--test','--test-reporter=tap',...(pattern?['--test-name-pattern=^(?:'+pattern+')']:[]),...files],{quiet:true,timeout:480_000})
    assert.match(r,/# fail 0\b/)
    for(const line of r.split('\n').filter(l=>/^ok \d+ - .* # SKIP/.test(l))){
      assert.ok(allowedSkip.includes(line.replace(/^ok \d+ - /,'').replace(/ # SKIP.*$/,'')),'unapproved skipped test')
    }
    const pass=Number(r.match(/# pass (\d+)/)?.[1]), skipped=Number(r.match(/# skipped (\d+)/)?.[1])
    assert.ok(pass>0&&Number.isInteger(skipped),'empty test group')
    const skipLines=r.split('\n').filter(l=>/^ok \d+ - .* # SKIP/.test(l)).length
    assert.equal(skipLines,skipped,'unaccounted skipped tests')
    return {pass,skipped}
  }
  if(release){
    const files=readdirSync(join(root,'test')).filter(f=>f.endsWith('.test.mjs')).map(f=>join('test',f))
    const {pass,skipped}=tests(files)
    console.log('Full developer suite: '+pass+' passed; '+skipped+' explicit other-platform skips.')
  }
  if(acceptance){
    // Synthetic product workflows and pure invariants. Integration tests exercising historical
    // hostile inputs are not part of this acceptance profile; npm test retains the entire suite.
    const all=['client-render','client','config','frontmatter','local-write','mcp-config','publish',
      'search-crlf','write-conditional','write-version','obsidian-credentials']
    const groups=[
      [all,null],
      [['api'],'status：本地模式|status：配置不完整|test：本地模式|test：云端模式|test：草稿|refresh：云端|后端池：|status：obsidian|refresh：obsidian|makeWriteBeforeSend|Chinese directory|host service is required'],
      [['cloud'],'首次刷新|TTL 内|远端改动|远端删除|远端突然变空|写入：|写入失败|离线：|replace：|status：|镜像清单写在|服务端不支持覆盖|远端有、镜像没有|退避窗口|服务端做 CRLF'],
      [['mirror-identity'],'身份派生|清单记录身份|远端删除|部分失败的 207|非 UTF-8 的现有|另一进程先发布|快照发布失败|多个下载|Windows 命名冲突'],
      [['search'],'全文检索|空 query|路径片段解析|读取：整篇|读取：行号|读取：超大|列表：|索引读取|写入：新建|写入：不留|写入后|limit：|searchDocuments parity|formatReadDocument|pickDocumentPath parity|查询契约'],
      [['replace'],'唯一命中|命中多处|all:true|count 不符|找不到原文|oldString 为空|文件不存在|大文件只改'],
      [['obsidian-backend'],'matchParity|noteVersionNotRepresentationEtag|searchAndRecent500|budgetErrorNotPartial|读取错误|status：|工厂：|read 四分支|查询契约'],
      [['obsidian-write'],'page credential rotation|PUT checks backend|retiredBackendCannotWrite|unknownOutcomeIsNotRetried|成功路径端到端'],
      [['webdav'],'walk：递归|get / put|错误分类：|5xx|probe：|基础 URL|unsupported：'],
    ]
    let counts={pass:0,skipped:0}
    for(const [names,re] of groups){
      const g=tests(names.map(n=>join('test',n+'.test.mjs')),re)
      counts.pass+=g.pass;counts.skipped+=g.skipped
      console.log(names.join(',')+': '+g.pass+' passed, '+g.skipped+' platform skips')
    }
    const skill=tests(['archive','local-tools'].map(n=>join('skills','agentmemory-library','tests',n+'.test.mjs')),
      'both compatibility|mixed-case markdown|publication supports|session boundary|identical rerun|no implicit project|local scheduler')
    counts.pass+=skill.pass;counts.skipped+=skill.skipped
    console.log('Skill maintenance and archive selection: '+skill.pass+' passed, '+skill.skipped+' platform skips')
    console.log('Acceptance selection: '+counts.pass+' passed, '+counts.skipped+' platform skips. Not the complete developer suite.')
  }
  if(packaging){
    const dist=join(privateDir,'dist'), install=join(privateDir,'install')
    mkdirSync(dist);mkdirSync(install)
    const [info]=JSON.parse(npm(['pack','--offline','--ignore-scripts','--json','--pack-destination',dist],{quiet:true}))
    const listed=new Set(info.files.map(f=>f.path))
    for(const f of mandatory)assert.ok(listed.has(f),'missing packed file '+f)
    for(const f of listed)assert.ok(!/(?:^|\/)(?:\.git|\.codegraph|\.memsearch|\.env|node_modules|\.worktrees)(?:\/|$)/.test(f),'unexpected private file in artifact')
    assert.equal(info.filename,basename(info.filename))
    const tgz=join(dist,info.filename)
    writeFileSync(join(install,'package.json'),'{"name":"isolated-release-check","version":"0.0.0","private":true}')
    npm(['install','--offline','--ignore-scripts','--no-audit','--no-fund','--no-save','--legacy-peer-deps','--omit=dev','--package-lock=false',tgz],{cwd:install,quiet:true})
    env.AML_TEST_PACKAGE_ROOT=join(install,'node_modules',manifest.name)
    for(const f of mandatory)assert.ok(existsSync(join(env.AML_TEST_PACKAGE_ROOT,f)),'installed file missing: '+f)
    for(const mode of ['mcp','dsh-host'])node([join(root,'scripts','test-'+mode+'.mjs'),'--smoke'],{cwd:install})
    console.log('Installed artifact: '+info.filename+', '+info.files.length+' files; discarded isolated installation.')
  }
}finally{rmSync(privateDir,{recursive:true,force:true})}
