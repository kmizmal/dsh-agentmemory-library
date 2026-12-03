/**
 * G4 / G11：读取面不得跟随符号链接越出库根；原子写保留原文件权限。
 *
 * 这些断言只验证「拒绝 / 不泄漏」，不构造任何可复现的越权步骤：
 * 越界目标里放的是普通文本，断言的重点是工具**看不到**它。
 */
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { writeFile as writeLibraryFile } from '../lib/publish.mjs'
import { listDir, readFile, search } from '../lib/search.mjs'

const work = mkdtempSync(join(tmpdir(), 'aml-read-'))
const root = join(work, 'library')
const outside = join(work, 'outside')

before(() => {
  mkdirSync(join(root, '主题'), { recursive: true })
  mkdirSync(outside, { recursive: true })
  writeFileSync(join(root, '主题', '内部.md'), '# 内部\n\n库里的正常内容')
  writeFileSync(join(outside, '外部秘密.md'), '# 外部\n\n库外内容 outside-needle')
})

after(() => rmSync(work, { recursive: true, force: true }))

test('符号链接到库外：检索不收录、读取被拒、列表跳过', () => {
  const link = join(root, '主题', '外链.md')
  try {
    symlinkSync(join(outside, '外部秘密.md'), link)
  } catch {
    return // 没有建链接权限的环境跳过（例如未开开发者模式的 Windows）
  }

  const found = search(root, 'outside-needle')
  assert.equal(found.total, 0, '检索不能顺着符号链接读到库外文件')
  assert.ok(!found.hits.some((hit) => hit.path.includes('外链')))

  assert.throws(
    () => readFile(root, '主题/外链.md'),
    (error) => error.code === 'PATH_ESCAPES_LIBRARY' || error.code === 'SYMLINK_READ_REFUSED',
    '读取符号链接必须拒绝',
  )

  const listed = listDir(root, '主题')
  assert.ok(!listed.some((entry) => entry.path.includes('外链')), '列表不该把外链当库内文件')
})

test('scoped list：目录符号链接指向库外 → 拒绝，连文件名都不给', () => {
  const link = join(root, '外链目录')
  try {
    symlinkSync(outside, link, 'dir')
  } catch {
    return
  }
  // readdir 会跟着链接走，而子项的 lstat 看不出父链是链接 —— 所以必须在入口拒绝。
  assert.throws(
    () => listDir(root, '外链目录'),
    (error) => error.code === 'SYMLINK_READ_REFUSED' || error.code === 'PATH_ESCAPES_LIBRARY',
    '指向库外的目录链接必须拒绝，不能列出库外条目',
  )
})

test('目录符号链接成环：遍历不会挂死，也不会重复收录', () => {
  try {
    symlinkSync(root, join(root, '主题', '回环'), 'dir')
  } catch {
    return
  }
  const found = search(root, '内部')
  assert.equal(found.total, 1)
  assert.ok(found.hits.every((hit) => !hit.path.includes('回环')))
})

test('G11：原子写保留原文件权限（POSIX）', { skip: process.platform === 'win32' }, () => {
  const rel = '权限.md'
  const abs = join(root, rel)
  writeFileSync(abs, '第一版')
  // 先设成 0640，再走一次覆盖写
  chmodSync(abs, 0o640)
  writeLibraryFile(root, rel, '第二版', { mode: 'overwrite' })
  const mode = statSync(abs).mode & 0o777
  assert.equal(mode, 0o640, '覆盖写不能把原权限放宽/收窄')
  assert.equal(statSync(abs).size > 0, true)
})
