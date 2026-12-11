#!/usr/bin/env node
import { lstatSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { localRoot, walk } from './local-library.mjs'
import { rebuildIndex } from './local-index.mjs'

function main(args) {
  const usage='publish [--check | --verify | --no-verify]：默认重建本地索引；--check 仅列最近 15 分钟的变更；--verify 重建后回读核对索引。'
  if (args.length === 1 && ['-h','--help'].includes(args[0])) { console.log(usage); return 0 }
  const flags = new Set(args)
  if (args.some(a=>!['--check','--verify','--no-verify'].includes(a)) || flags.size!==args.length || (flags.has('--verify') && flags.size>1)) { console.error(usage); return 1 }
  const root = localRoot()
  if (flags.has('--check')) {
    console.log(`资料库：${root}\n最近 15 分钟改动：`)
    const since = Date.now()-15*60_000
    for (const {path,abs} of walk(root)) if (statSync(abs).mtimeMs >= since) console.log('  '+path)
    return 0
  }
  try {
    const {index} = rebuildIndex(root, flags.has('--verify') ? ({index, markdown}) => {
      try {
        const json=join(root,'_index.json'), md=join(root,'_索引.md')
        if (![json,md].every(p=>lstatSync(p).isFile()) || JSON.stringify(JSON.parse(readFileSync(json,'utf8'))) !== JSON.stringify(index) || readFileSync(md,'utf8') !== markdown) throw new Error('索引不匹配')
      } catch (cause) { throw Object.assign(new Error('本地核验失败：'+cause.message), {code:'VERIFY_FAILED'}) }
    } : undefined)
    console.log('✓ 本地索引已重建：'+index.total+' 个文件')
    if (flags.has('--verify')) console.log('✓ 本地索引回读通过（未检查服务或备份）')
  } catch(e) { if(e.code !== 'VERIFY_FAILED') throw e; console.error('✗ '+e.message); return 2 }
  return 0
}
try { process.exitCode=main(process.argv.slice(2)) } catch(e) {console.error(`✗ ${e.message}`);process.exitCode=1}
