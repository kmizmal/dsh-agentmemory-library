/**
 * PROPFIND 的条目状态判定（G1 的删除前提）。
 *
 * 三个容易判错的地方：
 * 1) propstat 404 是"这个属性不支持"，不是"这个文件没了" —— 整目录都不能因此判坏；
 * 2) 所有 propstat 都失败、或缺 <status>、或 href 解析不了 → 清单不可信，必须整轮拒绝；
 * 3) 目录类型要能从 href 尾斜杠推断（有的服务端把 resourcetype 放在失败的那份 propstat 里）。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseMultistatus } from '../lib/webdav.mjs'

const wrap = (inner) => `<?xml version="1.0"?><D:multistatus xmlns:D="DAV:">${inner}</D:multistatus>`
const base = 'https://dav.example.test/dav/'

test('属性级 404（如不支持 getetag）不影响条目本身：不抛、etag 为空', () => {
  const xml = wrap(`
    <D:response><D:href>/dav/a.md</D:href>
      <D:propstat><D:prop><D:getcontentlength>3</D:getcontentlength></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat>
      <D:propstat><D:prop><D:getetag/></D:prop><D:status>HTTP/1.1 404 Not Found</D:status></D:propstat>
    </D:response>`)
  const entries = parseMultistatus(xml, base, { strict: true })
  const file = entries.find((entry) => entry.rel === 'a.md')
  assert.ok(file, '条目本身是成功的，应保留')
  assert.equal(file.etag, '')
})

test('所有 propstat 都非 2xx → 严格模式整轮拒绝', () => {
  const xml = wrap(`
    <D:response><D:href>/dav/gone.md</D:href>
      <D:propstat><D:prop/><D:status>HTTP/1.1 404 Not Found</D:status></D:propstat>
    </D:response>`)
  assert.throws(
    () => parseMultistatus(xml, base, { strict: true }),
    (error) => error.code === 'CLOUD_LIST_INCOMPLETE',
  )
})

test('响应里一条 <status> 都没有 → 严格模式拒绝（无法区分正常与静默失败）', () => {
  const xml = wrap(`<D:response><D:href>/dav/a.md</D:href><D:propstat><D:prop/></D:propstat></D:response>`)
  assert.throws(
    () => parseMultistatus(xml, base, { strict: true }),
    (error) => error.code === 'CLOUD_LIST_INCOMPLETE',
  )
})

test('href 解析不了 → 记问题并整轮拒绝，不静默丢弃', () => {
  const xml = wrap(`
    <D:response><D:href>http://[bad</D:href><D:propstat><D:prop/><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>
    <D:response><D:href>/dav/a.md</D:href><D:propstat><D:prop/><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`)
  assert.throws(
    () => parseMultistatus(xml, base, { strict: true }),
    (error) => error.code === 'CLOUD_LIST_INCOMPLETE' && /href/.test(error.message),
  )
})

test('目录类型：200 只给 displayname、resourcetype 在 404 里时，靠尾斜杠仍判成目录', () => {
  const xml = wrap(`
    <D:response><D:href>/dav/sub/</D:href>
      <D:propstat><D:prop><D:displayname>sub</D:displayname></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat>
      <D:propstat><D:prop><D:resourcetype/></D:prop><D:status>HTTP/1.1 404 Not Found</D:status></D:propstat>
    </D:response>`)
  const entries = parseMultistatus(xml, base, { strict: true })
  const dir = entries.find((entry) => entry.rel === 'sub')
  assert.ok(dir, JSON.stringify(entries))
  assert.equal(dir.isDir, true, '认成文件会把已登记的子页当"远端已删除"清掉')
})
