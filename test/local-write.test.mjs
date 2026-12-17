import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { writeFile } from '../lib/publish.mjs'
import { replaceInFile } from '../lib/replace.mjs'

const run = promisify(execFile)
const moduleUrl = new URL('../lib/publish.mjs', import.meta.url).href
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'aml-write-'))
  t.after(() => rmSync(root, {recursive:true, force:true}))
  return root
}

test('simultaneous independent local writers create exactly once and keep each append', async t => {
  const root = fixture(t), body = [
    "const {writeFile} = await import(process.argv[1])",
    "const [root,mode,n] = process.argv.slice(2)",
    "try { console.log(writeFile(root, 'shared.md', n, {mode}).changed) } catch (e) { if(e.code !== 'FILE_EXISTS') throw e; console.log(e.code) }",
  ].join(';')
  const job = async (mode, n) => (await run(process.execPath, ['--input-type=module','-e',body,moduleUrl,root,mode,String(n)], {timeout:10000})).stdout.trim()
  const labels = ['a','b','c','d','e','f']
  const results = await Promise.all(labels.map(n => job('create', n)))
  assert.equal(results.filter(x => x==='true').length,1)
  assert.equal(results.filter(x => x==='FILE_EXISTS').length,labels.length-1)
  const first = readFileSync(join(root,'shared.md'),'utf8')
  assert.ok(labels.includes(first))
  await Promise.all(labels.map(n => job('append', 'line-'+n)))
  const lines=readFileSync(join(root,'shared.md'),'utf8').split('\n')
  assert.equal(lines.shift(), first); assert.deepEqual(lines.sort(), labels.map(n=>'line-'+n))
  assert.deepEqual(readdirSync(root), ['shared.md'])
})

test('literal edits retain UTF-8 BOM, CRLF and non-ASCII text; unchanged overwrite preserves mtime', t => {
  const root=fixture(t), dest=join(root,'hello.md')
  const original='\uFEFF# 世界\r\nHello 🧭\r\n'
  assert.equal(writeFile(root,'hello.md',original,{mode:'create'}).changed,true)
  const time=lstatSync(dest,{bigint:true}).mtimeNs
  assert.equal(writeFile(root,'hello.md',original).changed,false)
  assert.equal(lstatSync(dest,{bigint:true}).mtimeNs,time)
  replaceInFile(root,'hello.md',{oldString:'Hello',newString:'你好'})
  const result=writeFile(root,'hello.md','Bye',{mode:'append'})
  assert.equal(readFileSync(dest,'utf8'), original.replace('Hello','你好')+'Bye')
  assert.equal(result.bytes,readFileSync(dest).length)
})

test('UTF-16 notes are untouched by append and replace but explicit whole-file overwrite is allowed', t => {
  const root=fixture(t), dest=join(root,'note.txt'), bytes=Buffer.from('\uFEFFHello','utf16le')
  writeFileSync(dest,bytes)
  assert.throws(()=>writeFile(root,'note.txt','more',{mode:'append'}), {code:'FILE_NOT_UTF8'})
  assert.throws(()=>replaceInFile(root,'note.txt',{oldString:'Hello',newString:'Salut'}), {code:'FILE_NOT_UTF8'})
  assert.deepEqual(readFileSync(dest),bytes)
  assert.equal(writeFile(root,'note.txt','Bonjour',{mode:'overwrite'}).changed,true)
  assert.equal(readFileSync(dest,'utf8'),'Bonjour')
})

test('no-op and same-directory atomic replacement leave permissions unchanged', {skip: process.platform === 'win32'}, t => {
  const root=fixture(t), dest=join(root,'memo')
  writeFileSync(dest,'before',{mode:0o600})
  writeFile(root,'memo','after')
  assert.equal(lstatSync(dest).mode & 0o777, 0o600)
})

test('independent replacement processes keep disjoint edits to the same note', async t=>{
  const root=fixture(t), dest=join(root,'draft.md'), words=['one','two','three','four']
  writeFileSync(dest,words.join('\n'))
  const url=new URL('../lib/replace.mjs',import.meta.url).href
  const body="const {replaceInFile}=await import(process.argv[1]);const [root,word]=process.argv.slice(2);replaceInFile(root,'draft.md',{oldString:word,newString:word.toUpperCase()})"
  await Promise.all(words.map(word=>run(process.execPath,['--input-type=module','-e',body,url,root,word],{timeout:10000})))
  assert.equal(readFileSync(dest,'utf8'),words.join('\n').toUpperCase())
  assert.deepEqual(readdirSync(root),['draft.md'])
})

const validManagedNote = () => ['---','summary: 原摘要','date: 2026-01-01','tags: [测试]','---','','# 标题','旧正文',''].join('\n')

test('rejectBrokenFinalHeader：写坏头部、清空字段或删掉闭合符均被拒且原文不变', t => {
  const root = fixture(t), dir = join(root, '主题')
  mkdirSync(dir, { recursive: true })
  const rel = '主题/合规.md'
  const original = validManagedNote()
  writeFile(root, rel, original, { mode: 'create' })
  const assertInvalid = (fn, field, code) => {
    let error
    try { fn() } catch (e) { error = e }
    assert.ok(error, '应当抛出 INVALID_FRONTMATTER')
    assert.equal(error.code, 'INVALID_FRONTMATTER')
    assert.ok(Array.isArray(error.issues) && error.issues.length > 0 && error.issues.length <= 12)
    assert.ok(error.issues.some((i) => i.code === code && i.field === field))
    assert.ok(!JSON.stringify(error).includes('旧正文'), '诊断不回显正文')
    return error
  }

  // 整篇覆盖丢掉头部
  assertInvalid(() => writeFile(root, rel, '# 把头部覆盖没了\n'), '', 'MISSING_FRONTMATTER')
  assert.equal(readFileSync(join(dir, '合规.md'), 'utf8'), original)

  // 精准替换把摘要清空
  assertInvalid(
    () => replaceInFile(root, rel, { oldString: 'summary: 原摘要', newString: 'summary: ' }),
    'summary',
    'EMPTY_SUMMARY',
  )
  assert.equal(readFileSync(join(dir, '合规.md'), 'utf8'), original)

  // 精准替换改坏闭合分隔符
  assertInvalid(
    () => replaceInFile(root, rel, { oldString: '\n---\n\n# 标题', newString: '\n---x\n\n# 标题' }),
    '',
    'UNCLOSED_FRONTMATTER',
  )
  assert.equal(readFileSync(join(dir, '合规.md'), 'utf8'), original, '拒绝时原文件逐字节不变')

  // 新建即缺头部：不产生文件
  assertInvalid(() => writeFile(root, '主题/新坏稿.md', '# 无头新稿\n', { mode: 'create' }), '', 'MISSING_FRONTMATTER')
  assert.deepEqual(readdirSync(dir), ['合规.md'], '拒绝后不留文件、锁或临时文件')
})

test('legacyBodyOnly：历史无头笔记只改正文仍可写，并回报可发现的安全警告', t => {
  const root = fixture(t), dir = join(root, '主题')
  mkdirSync(dir, { recursive: true })
  const rel = '主题/历史笔记.md'
  const original = '# 历史笔记\n旧正文\n'
  writeFileSync(join(dir, '历史笔记.md'), original)

  const appended = writeFile(root, rel, '新增行\n', { mode: 'append' })
  assert.equal(readFileSync(join(dir, '历史笔记.md'), 'utf8'), original + '新增行\n')
  assert.equal(appended.changed, true)
  assert.ok(appended.formatWarnings?.some((i) => i.code === 'MISSING_FRONTMATTER'), '追加正文回报格式警告')

  const replaced = replaceInFile(root, rel, { oldString: '旧正文', newString: '新正文' })
  assert.equal(readFileSync(join(dir, '历史笔记.md'), 'utf8'), '# 历史笔记\n新正文\n新增行\n')
  assert.equal(replaced.changed, true)
  assert.ok(replaced.formatWarnings?.some((i) => i.code === 'MISSING_FRONTMATTER'), '替换正文回报格式警告')
  assert.deepEqual(readdirSync(dir), ['历史笔记.md'], '无锁与临时文件残留')
})
