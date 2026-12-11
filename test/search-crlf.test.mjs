/**
 * G7 / G8：CRLF 文档的 frontmatter，以及 titlesOnly 的「证据范围」。
 *
 * G7：Windows 上存下来的 md 常见 CRLF。frontmatter 解析以前只在 LF 下正确，
 *     CRLF 会把 summary/tags 全丢掉（检索命中却「没有摘要」）。
 * G8：titlesOnly 命中时，计数与预览只能来自被检索的那段范围，不能拿正文行冒充标题证据。
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { frontmatterOf } from '../lib/frontmatter.mjs'
import { search, searchDocuments } from '../lib/search.mjs'

const work = mkdtempSync(join(tmpdir(), 'aml-crlf-'))
const root = join(work, 'library')

before(() => mkdirSync(root, { recursive: true }))
after(() => rmSync(work, { recursive: true, force: true }))

const crlfDoc = ['---', 'summary: CRLF 也要读到摘要', 'tags: [crlf, frontmatter]', 'date: 2026-12-03', '---', '# 标题', '', '正文 needle-in-body'].join('\r\n')

test('G7：CRLF 文档的 frontmatter 与 LF 等价', () => {
  const lfDoc = crlfDoc.replace(/\r\n/g, '\n')
  assert.deepEqual(frontmatterOf(crlfDoc), frontmatterOf(lfDoc))
  assert.equal(frontmatterOf(crlfDoc).summary, 'CRLF 也要读到摘要')
  assert.deepEqual(frontmatterOf(crlfDoc).tags.sort(), ['crlf', 'frontmatter'])
})

test('G7：CRLF 文档在检索结果里带摘要与标签', () => {
  writeFileSync(join(root, 'crlf.md'), crlfDoc)
  writeFileSync(join(root, 'lf.md'), crlfDoc.replace(/\r\n/g, '\n'))
  const found = search(root, 'needle-in-body')
  assert.equal(found.total, 2)
  for (const hit of found.hits) {
    assert.equal(hit.summary, 'CRLF 也要读到摘要', `${hit.path} 丢了摘要`)
    assert.ok(hit.tags.includes('crlf'), `${hit.path} 丢了标签`)
  }
})

test('G8：titlesOnly 的证据限 frontmatter 和 H1，不包含普通正文', () => {
  const docs = [
    {
      path: '有标题命中.md',
      content: '---\nsummary: 部署检查\ntags: []\n---\n# 部署检查\n\n正文也提到部署检查两次部署检查',
    },
    { path: '只有正文命中.md', content: '---\nsummary: 别的\n---\n# 别的\n\n部署检查只出现在正文' },
  ]
  const result = searchDocuments(docs, '部署检查', { titlesOnly: true })
  assert.equal(result.total, 1, '匹配必须来自标题范围')
  const hit = result.hits[0]
  assert.equal(hit.path, '有标题命中.md')
  assert.deepEqual(hit.matches.map(m => m.line), [2, 5])
  assert.equal(hit.matchCount, 2)
})
