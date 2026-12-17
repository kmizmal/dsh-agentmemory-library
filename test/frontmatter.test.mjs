/**
 * frontmatter 解析单测 —— 覆盖库里真实用到的几种写法。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { EMPTY_FM, frontmatterOf } from '../lib/frontmatter.mjs'
import { FORMAT_LIMITS, inspectNote } from '../lib/note-format.mjs'

const doc = (fm, body) => `---\n${fm}\n---\n${body}`

test('没有 frontmatter 时返回空壳', () => {
  const fm = frontmatterOf('# 标题\n正文')
  assert.equal(fm.title, '') // 无 frontmatter 就不解析 body，与脚本行为一致
  assert.deepEqual(fm.tags, [])
  assert.equal(fm.bodyStart, 0)
  assert.equal(frontmatterOf('').bodyStart, 0)
  assert.equal(frontmatterOf(undefined).bodyStart, 0)
})

test('未闭合的 --- 视为无 frontmatter', () => {
  assert.equal(frontmatterOf('---\nsummary: x\n').bodyStart, 0)
})

test('基本键与 title 提取', () => {
  const raw = doc(
    ['summary: 一句话结论', 'date: 2026-11-05', 'project: dsh'].join('\n'),
    '# 真标题\n\n正文',
  )
  const fm = frontmatterOf(raw)
  assert.equal(fm.summary, '一句话结论')
  assert.equal(fm.date, '2026-11-05')
  assert.equal(fm.project, 'dsh')
  assert.equal(fm.title, '真标题')
  assert.ok(fm.bodyStart > 0)
})

test('description 视同 summary', () => {
  assert.equal(frontmatterOf(doc('description: 描述文字', '# t')).summary, '描述文字')
})

test('行内 tags 数组与 YAML 列表两种写法', () => {
  const inline = frontmatterOf(doc('tags: [技术/hid, 排障]', '# t'))
  assert.deepEqual(inline.tags, ['技术/hid', '排障'])
  const block = frontmatterOf(doc(['tags:', '  - 技术/hid', '  - 排障'].join('\n'), '# t'))
  assert.deepEqual(block.tags, ['技术/hid', '排障'])
})

test('行内 tags 的方括号与空格被清干净', () => {
  const fm = frontmatterOf(doc('tags: [ 时间线 , agentmemory/时间线,webdav ]', '# t'))
  assert.deepEqual(fm.tags, ['时间线', 'agentmemory/时间线', 'webdav'])
})

test('带冒号的 tag 被过滤（避免把 k: v 误当标签）', () => {
  const fm = frontmatterOf(doc(['tags:', '  - a:b', '  - ok'].join('\n'), '# t'))
  assert.deepEqual(fm.tags, ['ok'])
})

test('折叠块 >- 与 | 收集续行', () => {
  const folded = frontmatterOf(doc(['summary: >-', '  第一行', '  第二行'].join('\n'), '# t'))
  assert.equal(folded.summary, '第一行 第二行')
  const block = frontmatterOf(doc(['summary: |', '  甲', '  乙'].join('\n'), '# t'))
  assert.equal(block.summary, '甲 乙')
})

test('引号被剥掉', () => {
  assert.equal(frontmatterOf(doc('summary: "带引号"', '# t')).summary, '带引号')
  assert.equal(frontmatterOf(doc("summary: '单引号'", '# t')).summary, '单引号')
})

test('tags 去重且 EMPTY_FM 不被污染', () => {
  const fm = frontmatterOf(doc(['tags:', '  - x', '  - x'].join('\n'), '# t'))
  assert.deepEqual(fm.tags, ['x'])
  assert.deepEqual(EMPTY_FM.tags, [], '空壳常量必须保持干净')
})

test('标题范围：首个非代码块 H1；围栏或分隔线前缀不是有效字段边界', () => {
  const body = ['~~~md', '# 示例注释', '~~~', '  # 正式标题 ###'].join('\n')
  assert.equal(frontmatterOf(doc('summary: 简报', body)).title, '正式标题')
  assert.equal(frontmatterOf('---x\nsummary: 非元数据\n---\n# 正文').bodyStart, 0)
  assert.equal(frontmatterOf('---\nsummary: 需要闭合\n---x\n# 正文').bodyStart, 0)
})

const validNote = (overrides = {}, body = '# 标题\n正文') => {
  const fields = { summary: '一句话结论', date: '2026-01-01', tags: '[测试]', ...overrides }
  return doc(
    Object.entries(fields)
      .filter(([, value]) => value !== undefined)
      .map(([key, value]) => `${key}: ${value}`)
      .join('\n'),
    body,
  )
}

test('invalidColon：未加引号的标量冒号给出 COLON_IN_SCALAR', () => {
  const { issues } = inspectNote(validNote({ summary: '结论: 含冒号' }))
  assert.deepEqual(issues, [{ code: 'COLON_IN_SCALAR', field: 'summary', line: 2 }])
  // 合法引号与逻辑行号不漂移
  assert.deepEqual(inspectNote(validNote({ summary: '"结论: 合法引号"' })).issues, [])
})

test('quotedTags：引号内的逗号、空格与 # 不被当成结构', () => {
  const { metadata, issues } = inspectNote(
    validNote({ tags: '["技术,hid", \'排障 #1\']' }, '# 标题'),
  )
  assert.deepEqual(issues, [])
  assert.deepEqual(metadata.tags, ['技术,hid', '排障 #1'])
})

test('duplicateKey：重复的顶层键给出 DUPLICATE_KEY，而不是静默覆盖', () => {
  const raw = doc(
    ['summary: 第一份', 'date: 2026-01-01', 'tags: [a]', 'summary: 第二份'].join('\n'),
    '# 标题',
  )
  const { issues } = inspectNote(raw)
  assert.ok(issues.some((i) => i.code === 'DUPLICATE_KEY' && i.field === 'summary' && i.line === 5))
})

test('bomCrlf：BOM 与 CRLF 不误切头部，正文与标题仍正确', () => {
  const raw = `\uFEFF---\r\nsummary: BOM 样本\r\ndate: 2026-01-01\r\ntags: [a]\r\n---\r\n# 正文标题\r\n内容`
  const { metadata, issues, bodyStart } = inspectNote(raw)
  assert.deepEqual(issues, [])
  assert.equal(metadata.summary, 'BOM 样本')
  assert.equal(metadata.title, '正文标题')
  assert.ok(bodyStart > 0)
  assert.equal(frontmatterOf(raw).bodyStart, bodyStart, '读取兼容层偏移一致')
})

test('calendarDate：只接受真实存在的 YYYY-MM-DD 日历日期', () => {
  assert.deepEqual(inspectNote(validNote({ date: '2024-02-29' })).issues, [])
  assert.deepEqual(inspectNote(validNote({ date: '2026-02-29' })).issues, [
    { code: 'INVALID_DATE', field: 'date', line: 3 },
  ])
  assert.deepEqual(inspectNote(validNote({ date: '2026-13-01' })).issues, [
    { code: 'INVALID_DATE', field: 'date', line: 3 },
  ])
  assert.deepEqual(inspectNote(validNote({ date: '2026-1-1' })).issues, [
    { code: 'INVALID_DATE', field: 'date', line: 3 },
  ])
})

test('issueLimit：诊断数量有上限，不让畸形头部放大响应', () => {
  const duplicates = Array.from({ length: 80 }, () => 'summary: 重复').join('\n')
  const raw = doc(['summary: 首份', 'date: 2026-01-01', 'tags: [a]', duplicates].join('\n'), '# 标题')
  const { issues } = inspectNote(raw)
  assert.equal(issues.length, FORMAT_LIMITS.issues)
  assert.ok(issues.every((i) => i.code === 'DUPLICATE_KEY' && i.field === 'summary'))
})
