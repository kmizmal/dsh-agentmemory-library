/**
 * 设置页的 HTTP 接口（`/api/agentmemory-library/*`）：同源栅栏、状态、试连、刷新。
 *
 * 不发真请求：req/res 用最小替身，WebDAV 用 test/helpers/fake-dav.mjs。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { after, before, test } from 'node:test'
import { createApiHandler } from '../lib/api.mjs'
import { BackendPool, createBackend } from '../lib/backend.mjs'
import { MODE_OBSIDIAN, inspectConfig, resolveEffective, readConfig, signatureOf } from '../lib/config.mjs'
import { makeWriteBeforeSend } from '../lib/write-guard.mjs'
import { LibraryError } from '../lib/paths.mjs'
import { createObsidianCredentials } from '../lib/obsidian-credentials.mjs'
import { startFakeDav } from './helpers/fake-dav.mjs'
import { startFakeObsidian } from './fixtures/obsidian.mjs'

const work = mkdtempSync(join(tmpdir(), 'aml-api-'))
let dav

before(async () => {
  dav = await startFakeDav()
})
after(async () => {
  await dav.close()
  rmSync(work, { recursive: true, force: true })
})

function fakeReq({ method = 'GET', url = '/', headers = {}, body = null } = {}) {
  const req = new Readable({ read() {} })
  req.method = method
  req.url = url
  req.headers = { host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080', ...headers }
  if (body !== null) req.push(typeof body === 'string' ? body : JSON.stringify(body))
  req.push(null)
  return req
}

function fakeRes() {
  const chunks = []
  return {
    statusCode: 200,
    headers: {},
    finished: false,
    writeHead(code, headers) {
      this.statusCode = code
      Object.assign(this.headers, headers || {})
    },
    end(payload) {
      this.finished = true
      if (payload !== undefined && payload !== null) chunks.push(Buffer.isBuffer(payload) ? payload.toString() : String(payload))
    },
    get text() {
      return chunks.join('')
    },
    get body() {
      try {
        return JSON.parse(this.text || '{}')
      } catch {
        return null
      }
    },
  }
}

const inspectionOf = (raw, opts = {}) => inspectConfig(raw, { legacy: null, ...opts })

const makeApi = (
  raw,
  { pool = new BackendPool({ logger: () => {} }), ctx = { connection: { requestRejection: () => undefined } }, readLegacy = () => null } = {},
) => {
  let current = raw
  const api = createApiHandler({
    ctx,
    currentInspection: () => inspectionOf(current),
    pool,
    logger: () => {},
    readLegacy,
  })
  return {
    api,
    pool,
    set(next) {
      current = next
    },
    async call(req) {
      const res = fakeRes()
      await api.handle(req, res)
      return res
    },
  }
}

const credentialRoute = '/api/agentmemory-library/obsidian-credentials'
const credentialCall = async (handler, request) => {
  const res = fakeRes()
  await handler.handle(fakeReq(request), res)
  return res
}

test('credential management requires the host fence and exact origin, and never echoes the key', async () => {
  const key = 'fixture-only-dsh-credential'
  const origin = 'https://127.0.0.1:27124'
  let stored
  const warnings = []
  const store = {
    readRecord: async () => stored,
    describeRecord: async () => ({ writable: true }),
    modifyRecord: async (_id, update) => { stored = update(stored) },
    deleteRecord: async () => { stored = undefined },
  }
  const credentials = createObsidianCredentials({ getStore: () => store, env: {} })
  let connection = { requestRejection: () => undefined }
  const handler = createApiHandler({ ctx: { get: () => connection }, credentials, logger: { warn: (message) => warnings.push(message) } })
  const call = (request) => credentialCall(handler, request)
  const options = { method: 'POST', url: credentialRoute, body: { token: key, origin } }
  const json = { 'content-type': 'application/json; charset=utf-8' }
  for (const headers of [
    { ...json, origin: 'https://127.0.0.1:3080', 'x-forwarded-proto': 'https' },
    { ...json, origin: undefined, referer: 'http://127.0.0.1:3080/settings' },
    { ...json, origin: 'http://127.0.0.1:3080/with-path' },
    { 'content-type': 'application/jsonp' },
  ]) {
    assert.ok((await call({ ...options, headers })).statusCode >= 400)
    assert.equal(stored, undefined)
  }
  connection = undefined
  assert.equal((await call({ url: credentialRoute })).statusCode, 403)
  assert.equal((await call({ ...options, headers: json })).statusCode, 403)
  assert.equal(stored, undefined)
  connection = { requestRejection: () => { throw new Error(key) } }
  assert.equal((await call({ ...options, headers: json })).statusCode, 403)
  assert.doesNotMatch(JSON.stringify(warnings), new RegExp(key))
  connection = { requestRejection: () => undefined }
  const saved = await call({ ...options, headers: json })
  assert.equal(saved.statusCode, 200)
  assert.equal(saved.headers['cache-control'], 'no-store')
  assert.equal(saved.body.source, 'settings')
  assert.equal(saved.body.origin, origin)
  assert.equal(stored.payload.token, key)
  assert.doesNotMatch(saved.text, new RegExp(key))
  const viewed = await call({ url: credentialRoute, headers: { origin: undefined, referer: 'http://127.0.0.1:3080/settings' } })
  assert.equal(viewed.body.settings, 'stored')
  assert.doesNotMatch(viewed.text, new RegExp(key))
  const clear = { method: 'POST', url: `${credentialRoute}/clear`, headers: json }
  assert.equal((await call({ ...clear, body: { confirm: 'true' } })).statusCode, 400)
  assert.equal(stored.payload.token, key)
  const cleared = await call({ ...clear, body: { confirm: true } })
  assert.equal(cleared.body.settings, 'missing')
  assert.equal(stored, undefined)
})

test('credential changes are offline; status and draft probe use the saved pair without accepting a draft key', async (t) => {
  const token = 'fixture-fresh-key'
  const fx = await startFakeObsidian({ token, files: new Map([['AgentMemory/a.md', '# test']]) })
  t.after(() => fx.close())
  const env = { AGENTMEMORY_OBSIDIAN_ALLOW_HTTP: '1' }
  const config = { mode: 'obsidian', obsidian: { url: fx.origin, folder: 'AgentMemory', access: 'read' } }
  let stored
  const credentials = createObsidianCredentials({ env, getStore: () => ({
    readRecord: async () => stored,
    describeRecord: async () => ({ writable: true }),
    modifyRecord: async (_id, update) => { stored = update(stored) },
    deleteRecord: async () => { stored = undefined },
  }) })
  const handler = createApiHandler({
    ctx: { get: () => ({ requestRejection: () => undefined }) },
    env, credentials, pool: new BackendPool(), readLegacy: () => null,
    currentInspection: () => inspectionOf(config, { env }),
  })
  const call = (route, body) => credentialCall(handler, {
    method: body ? 'POST' : 'GET', url: `/api/agentmemory-library/${route}`,
    headers: { 'content-type': 'application/json' }, body,
  })
  assert.equal((await call('obsidian-credentials', { token: 'fixture-expired-key', origin: fx.origin })).body.ok, true)
  assert.equal((await call('status')).body.ok, true)
  assert.equal(fx.state.requests.length, 0)
  assert.equal((await call('test', { obsidian: { token, tokenOrigin: fx.origin } })).body.code, 'OBSIDIAN_AUTH_FAILED')
  const before = fx.state.requests.length
  assert.equal((await call('obsidian-credentials', { token, origin: fx.origin })).body.ok, true)
  assert.equal((await call('test', { obsidian: { url: 'http://127.0.0.1:9' } })).body.code, 'OBSIDIAN_ORIGIN_MISMATCH')
  assert.equal((await call('refresh', { probe: false })).body.ok, true)
  assert.equal(fx.state.requests.length, before)
  const probe = await call('test', {})
  assert.equal(probe.body.ok, true)
  assert.equal(probe.body.write, null)
  assert.doesNotMatch(probe.text, new RegExp(token))
  assert.ok(fx.state.requests.every((request) => request.method === 'GET'))
})

test('Obsidian environment fields are projected while inactive, and omitted fields pass save validation', async (t) => {
  const token = 'fixture-environment-only-key'
  const fx = await startFakeObsidian({ token, files: new Map([['PageFolder/a.md', '# test']]) })
  t.after(() => fx.close())
  const env = {
    AGENTMEMORY_OBSIDIAN_ALLOW_HTTP: '1', AGENTMEMORY_OBSIDIAN_URL: fx.origin,
    AGENTMEMORY_OBSIDIAN_TIMEOUT_MS: '6500', AGENTMEMORY_OBSIDIAN_TOKEN: token,
    AGENTMEMORY_OBSIDIAN_TOKEN_ORIGIN: fx.origin,
  }
  const raw = { mode: 'local', obsidian: { timeoutMs: 8000, access: 'create' } }
  let written = false
  const credentials = createObsidianCredentials({ env, getStore: () => ({
    readRecord: async () => null, describeRecord: async () => ({ writable: true }),
    modifyRecord: async () => { written = true },
  }) })
  const handler = createApiHandler({
    ctx: { get: () => ({ requestRejection: () => undefined }) },
    env, credentials, pool: new BackendPool(), readLegacy: () => null,
    currentInspection: () => inspectionOf(raw, { env }),
  })
  const call = (route, body) => credentialCall(handler, {
    method: body ? 'POST' : 'GET', url: `/api/agentmemory-library/${route}`,
    headers: { 'content-type': 'application/json' }, body,
  })
  const status = await call('status')
  assert.deepEqual(status.body.config.obsidianEnvironment, { url: 'AGENTMEMORY_OBSIDIAN_URL', timeoutMs: 'AGENTMEMORY_OBSIDIAN_TIMEOUT_MS' })
  assert.deepEqual(status.body.config.obsidian, { url: fx.origin, folder: '', timeoutMs: 6500, access: 'create' })
  assert.equal(status.text.includes(token), false)
  const view = await call('obsidian-credentials')
  assert.equal(view.body.environment, 'valid')
  assert.equal(view.body.writable, false)
  assert.equal(view.text.includes(token), false)
  // 环境凭据生效时，Token 与它的绑定原点都只回「已配置」：原点也是凭据的一部分。
  assert.equal(view.body.origin, null)
  assert.equal(view.body.savedOrigin, null)
  assert.equal(view.text.includes(fx.origin), false)

  const refused = await call('obsidian-credentials', { token: 'fixture-page-key', origin: fx.origin })
  assert.equal(refused.statusCode, 409)
  assert.equal(written, false)

  const draft = { mode: MODE_OBSIDIAN, obsidian: { folder: 'PageFolder' } }
  assert.equal((await call('validate-obsidian', draft)).body.ok, true)
  assert.equal((await call('validate-obsidian', { mode: MODE_OBSIDIAN })).body.errors[0].code, 'REQUIRED')
  assert.equal(fx.state.requests.length, 0, 'save validation does not probe')
  const probe = await call('test', draft)
  assert.equal(probe.body.ok, true)
  assert.equal(probe.body.read, true)
  assert.equal(probe.text.includes(token), false)
})

test('status never echoes an environment URL that failed validation', async () => {
  // 环境里的地址带 userinfo：宿主判它不合法，但绝不能连同密码原样回给设置页。
  const env = { AGENTMEMORY_OBSIDIAN_URL: 'https://fixture-user:fixture-secret@127.0.0.1:27124' }
  const raw = {
    mode: 'local',
    root: work,
    obsidian: { url: 'https://127.0.0.1:27124', folder: 'AgentMemory', timeoutMs: 8000, access: 'read' },
  }
  const handler = createApiHandler({
    ctx: { connection: { requestRejection: () => undefined } },
    env,
    pool: new BackendPool({ logger: () => {} }),
    logger: () => {},
    readLegacy: () => null,
    currentInspection: () => inspectionOf(raw, { env }),
  })
  const res = await credentialCall(handler, { method: 'GET', url: '/api/agentmemory-library/status' })
  assert.deepEqual(res.body.config.obsidianEnvironment, { url: 'AGENTMEMORY_OBSIDIAN_URL' })
  assert.equal(res.body.config.obsidian.url, '')
  assert.equal(res.text.includes('fixture-secret'), false)
  assert.equal(res.text.includes('fixture-user'), false)
  // 页面自己的值不受影响：只有环境提供的字段被投影。
  assert.deepEqual(res.body.config.obsidian, { url: '', folder: 'AgentMemory', timeoutMs: 8000, access: 'read' })
})

test('environment-provided address variants stay saveable and are projected normalized', async () => {
  const raw = { mode: MODE_OBSIDIAN, obsidian: { url: 'https://127.0.0.1:1', folder: 'PageFolder', timeoutMs: 8000, access: 'read' } }
  const cases = [
    [{ AGENTMEMORY_OBSIDIAN_URL: 'https://127.0.0.1:27124' }, 'https://127.0.0.1:27124'],
    [{ AGENTMEMORY_OBSIDIAN_URL: 'https://127.0.0.1:27124/' }, 'https://127.0.0.1:27124'],
    [{ AGENTMEMORY_OBSIDIAN_URL: 'https://127.0.0.1' }, 'https://127.0.0.1:443'],
    [{ AGENTMEMORY_OBSIDIAN_URL: 'HTTPS://127.0.0.1:27124' }, 'https://127.0.0.1:27124'],
    [
      { AGENTMEMORY_OBSIDIAN_URL: 'http://127.0.0.1:27124', AGENTMEMORY_OBSIDIAN_ALLOW_HTTP: '1' },
      'http://127.0.0.1:27124',
    ],
  ]
  for (const [env, expected] of cases) {
    const handler = createApiHandler({
      ctx: { connection: { requestRejection: () => undefined } },
      env,
      pool: new BackendPool({ logger: () => {} }),
      logger: () => {},
      readLegacy: () => null,
      currentInspection: () => inspectionOf(raw, { env }),
    })
    const status = await credentialCall(handler, { method: 'GET', url: '/api/agentmemory-library/status' })
    assert.equal(status.body.config.obsidian.url, expected, JSON.stringify(env))
    // 省略环境字段也能通过保存校验（宿主用环境值补齐）。
    const checked = await credentialCall(handler, {
      method: 'POST',
      url: '/api/agentmemory-library/validate-obsidian',
      headers: { 'content-type': 'application/json' },
      body: { obsidian: { timeoutMs: 8000, access: 'read' } },
    })
    assert.equal(checked.statusCode, 200, JSON.stringify(env))
    assert.equal(checked.body.ok, true, JSON.stringify(checked.body))
  }
})

test('validate-obsidian refuses page values for environment-provided fields', async () => {
  const env = { AGENTMEMORY_OBSIDIAN_URL: 'https://127.0.0.1:27124', AGENTMEMORY_OBSIDIAN_FOLDER: 'EnvFolder' }
  const raw = { mode: MODE_OBSIDIAN, obsidian: { url: 'https://127.0.0.1:1', folder: 'PageFolder', timeoutMs: 8000, access: 'read' } }
  const handler = createApiHandler({
    ctx: { connection: { requestRejection: () => undefined } },
    env,
    pool: new BackendPool({ logger: () => {} }),
    logger: () => {},
    readLegacy: () => null,
    currentInspection: () => inspectionOf(raw, { env }),
  })
  const post = (body) =>
    credentialCall(handler, {
      method: 'POST',
      url: '/api/agentmemory-library/validate-obsidian',
      headers: { 'content-type': 'application/json' },
      body,
    })
  const refused = await post({ obsidian: { url: 'https://127.0.0.1:27124', folder: 'PageFolder' } })
  assert.equal(refused.statusCode, 400)
  assert.equal(refused.body.code, 'OBSIDIAN_ENV_FIELD_SUBMITTED')
  assert.deepEqual(refused.body.errors.map((error) => error.field).sort(), ['obsidian.folder', 'obsidian.url'])
  assert.match(refused.body.errors[0].message, /AGENTMEMORY_OBSIDIAN_/)

  const omitted = await post({ obsidian: { timeoutMs: 8000, access: 'read' } })
  assert.equal(omitted.statusCode, 200)
  assert.equal(omitted.body.ok, true)

  const badShape = await post({ obsidian: 'junk' })
  assert.equal(badShape.statusCode, 400)
  assert.equal(badShape.body.code, 'BAD_BODY')
})

test('credential rebind guard uses the normalized mode', async () => {
  const raw = {
    mode: 'local',
    root: work,
    cloud: { url: dav.url, username: 'tester', password: 'secret', passwordFor: { url: dav.url, username: 'tester' } },
  }
  const handler = createApiHandler({
    ctx: { connection: { requestRejection: () => undefined } },
    pool: new BackendPool({ logger: () => {} }),
    logger: () => {},
    readLegacy: () => null,
    currentInspection: () => inspectionOf(raw),
  })
  const before = dav.state.requests.length
  for (const mode of [' cloud ', ['cloud']]) {
    const res = await credentialCall(handler, {
      method: 'POST',
      url: '/api/agentmemory-library/test',
      headers: { 'content-type': 'application/json' },
      body: { mode, cloud: { url: `${dav.origin}/other/`, username: 'other' } },
    })
    assert.equal(res.body.ok, false, JSON.stringify(mode))
    assert.equal(res.body.code, 'CLOUD_CREDENTIAL_REBIND_REQUIRED', JSON.stringify(mode))
    assert.equal(res.body.errors[0].field, 'cloud.password')
  }
  // readConfig 不做大小写折叠：'CLOUD' 根本不是合法模式，同样不许带着旧密码出站。
  const unknown = await credentialCall(handler, {
    method: 'POST',
    url: '/api/agentmemory-library/test',
    headers: { 'content-type': 'application/json' },
    body: { mode: 'CLOUD ', cloud: { url: `${dav.origin}/other/`, username: 'other' } },
  })
  assert.equal(unknown.body.ok, false)
  assert.equal(unknown.body.code, 'CONFIG_INVALID')
  // 旧密码一步也不许出站。
  assert.equal(dav.state.requests.length, before)
})

test('half-configured environment credentials are refused without leaking the origin', async () => {
  const env = { AGENTMEMORY_OBSIDIAN_TOKEN: 'fixture-half-pair-key' }
  let written = false
  const credentials = createObsidianCredentials({ env, getStore: () => ({
    readRecord: async () => null, describeRecord: async () => ({ writable: true }),
    modifyRecord: async () => { written = true },
  }) })
  const handler = createApiHandler({
    ctx: { get: () => ({ requestRejection: () => undefined }) },
    env, credentials, pool: new BackendPool(), readLegacy: () => null,
    currentInspection: () => inspectionOf({ mode: 'local', root: work }, { env }),
  })
  const call = (route, body) => credentialCall(handler, {
    method: body ? 'POST' : 'GET', url: `/api/agentmemory-library/${route}`,
    headers: { 'content-type': 'application/json' }, body,
  })
  const view = await call('obsidian-credentials')
  assert.equal(view.body.environment, 'invalid')
  assert.equal(view.body.writable, false)
  assert.equal(view.body.origin, null)
  assert.equal(view.body.savedOrigin, null)
  assert.equal(view.text.includes('fixture-half-pair-key'), false)

  const refused = await call('obsidian-credentials', { token: 'fixture-page-key', origin: 'https://127.0.0.1:27124' })
  assert.equal(refused.statusCode, 409)
  assert.equal(refused.body.code, 'OBSIDIAN_CREDENTIAL_ENV_OVERRIDE')
  assert.equal(written, false)
})

test('async write guard cancels a rotated selection after consulting fresh configuration', async () => {
  let current = 'old'
  let resets = 0
  const guard = makeWriteBeforeSend({
    currentInspection: ({ fresh }) => ({ ok: fresh, effective: {} }),
    resolveSignature: async () => current,
    signature: 'old', pool: { reset: () => { resets++ } },
  })
  await guard()
  current = 'new'
  await assert.rejects(async () => guard(), { code: 'OBSIDIAN_WRITE_CANCELLED' })
  assert.equal(resets, 1)
})

const localDir = join(work, 'library')
import { mkdirSync } from 'node:fs'
mkdirSync(localDir, { recursive: true })

test('status：本地模式给出生效库根、文件数、来源', async () => {
  const h = makeApi({ mode: 'local', root: localDir })
  const res = await h.call(fakeReq({ url: '/api/agentmemory-library/status' }))
  assert.equal(res.statusCode, 200)
  assert.equal(res.body.ok, true)
  assert.equal(res.body.mode, 'local')
  assert.equal(res.body.status.root, localDir)
  assert.equal(res.body.config.local.source, 'root（兼容字段）')
  assert.equal(res.body.status.publish.supported, true)
})

test('status：配置不完整时返回字段级错误（HTTP 仍是 200，前端好展示）', async () => {
  const h = makeApi({ mode: 'cloud' })
  const res = await h.call(fakeReq({ url: '/api/agentmemory-library/status' }))
  assert.equal(res.statusCode, 200)
  assert.equal(res.body.ok, false)
  assert.equal(res.body.code, 'CONFIG_INVALID')
  assert.deepEqual(
    res.body.errors.map((e) => e.field).sort(),
    ['cloud.password', 'cloud.url', 'cloud.username'],
  )
})

test('test：本地模式目录存在 → 可读，写入未测试；不存在 → LIBRARY_ROOT_MISSING', async () => {
  const h = makeApi({ mode: 'local', root: localDir })
  const ok = await h.call(
    fakeReq({ method: 'POST', url: '/api/agentmemory-library/test', body: { mode: 'local', local: { root: localDir } } }),
  )
  assert.equal(ok.body.ok, true)
  assert.equal(ok.body.read, true)
  assert.equal(ok.body.write, null)

  const missing = await h.call(
    fakeReq({
      method: 'POST',
      url: '/api/agentmemory-library/test',
      body: { mode: 'local', local: { root: join(work, 'nope') } },
    }),
  )
  assert.equal(missing.body.ok, false)
  assert.equal(missing.body.code, 'LIBRARY_ROOT_MISSING')
})

test('test：云端模式真的连一次 WebDAV（成功 / 认证失败 / 目录不存在）', async () => {
  const h = makeApi({ mode: 'local', root: localDir })
  const ok = await h.call(
    fakeReq({
      method: 'POST',
      url: '/api/agentmemory-library/test',
      body: { mode: 'cloud', cloud: { url: dav.url, username: 'tester', password: 'secret' } },
    }),
  )
  assert.equal(ok.body.ok, true, JSON.stringify(ok.body))
  assert.equal(ok.body.mode, 'cloud')
  assert.equal(ok.body.read, true)
  assert.equal(ok.body.write, null, '默认不写探针')

  const bad = await h.call(
    fakeReq({
      method: 'POST',
      url: '/api/agentmemory-library/test',
      body: { mode: 'cloud', cloud: { url: dav.url, username: 'tester', password: 'nope' } },
    }),
  )
  assert.equal(bad.body.ok, false)
  assert.equal(bad.body.code, 'CLOUD_AUTH_FAILED')

  const missing = await h.call(
    fakeReq({
      method: 'POST',
      url: '/api/agentmemory-library/test',
      body: { mode: 'cloud', cloud: { url: `${dav.origin}/nope/`, username: 'tester', password: 'secret' } },
    }),
  )
  assert.equal(missing.body.code, 'CLOUD_NOT_FOUND')

  const writeProbe = await h.call(
    fakeReq({
      method: 'POST',
      url: '/api/agentmemory-library/test',
      body: { mode: 'cloud', cloud: { url: dav.url, username: 'tester', password: 'secret' }, write: true },
    }),
  )
  assert.equal(writeProbe.body.write, true)
})

test('test：草稿里没带密码时沿用已保存的密码（同一目标）', async () => {
  const raw = {
    mode: 'cloud',
    cloud: { url: dav.url, username: 'tester', password: 'secret', passwordFor: { url: dav.url, username: 'tester' } },
  }
  const h = makeApi(raw)
  const res = await h.call(
    fakeReq({
      method: 'POST',
      url: '/api/agentmemory-library/test',
      body: { mode: 'cloud', cloud: { url: dav.url, username: 'tester', password: '' } },
    }),
  )
  assert.equal(res.body.ok, true, JSON.stringify(res.body))
})

test('refresh：云端强制对账并返回统计；本地模式给一句人话', async () => {
  dav.files.set('a.md', Buffer.from('A'))
  const raw = {
    mode: 'cloud',
    cloud: {
      url: dav.url,
      username: 'tester',
      password: 'secret',
      passwordFor: { url: dav.url, username: 'tester' },
      cacheDir: join(work, 'mirror-api'),
      refreshTtlMs: 0,
    },
  }
  const h = makeApi(raw)
  const res = await h.call(fakeReq({ method: 'POST', url: '/api/agentmemory-library/refresh', body: {} }))
  assert.equal(res.body.ok, true, JSON.stringify(res.body))
  assert.equal(res.body.mode, 'cloud')
  assert.equal(res.body.result.checked, 1)
  assert.equal(res.body.status.files, 1)

  const local = makeApi({ mode: 'local', root: localDir })
  const localRes = await local.call(fakeReq({ method: 'POST', url: '/api/agentmemory-library/refresh', body: {} }))
  assert.equal(localRes.body.ok, true)
  assert.match(localRes.body.message, /本地模式/)
})

test('同源栅栏：别的站点发来的请求被 403 拒绝', async () => {
  const h = makeApi({ mode: 'local', root: localDir })
  const res = await h.call(
    fakeReq({ url: '/api/agentmemory-library/status', headers: { origin: 'http://evil.example.com' } }),
  )
  assert.equal(res.statusCode, 403)
  assert.equal(res.body.code, 'FORBIDDEN')
})

test('信任栅栏：connection.requestRejection 返回 401 时照做', async () => {
  const h = makeApi(
    { mode: 'local', root: localDir },
    { ctx: { get: (name) => (name === 'connection' ? { requestRejection: () => 401 } : undefined) } },
  )
  const res = await h.call(fakeReq({ url: '/api/agentmemory-library/status' }))
  assert.equal(res.statusCode, 401)
  assert.equal(res.text, '')
})

test('未知子路径 → 404 JSON', async () => {
  const h = makeApi({ mode: 'local', root: localDir })
  const res = await h.call(fakeReq({ url: '/api/agentmemory-library/nope' }))
  assert.equal(res.statusCode, 404)
  assert.equal(res.body.code, 'NOT_FOUND')
})

test('坏 JSON body → 400（不再静默用已保存配置"测通了"）', async () => {
  const h = makeApi({ mode: 'local', root: localDir })
  const res = await h.call(fakeReq({ method: 'POST', url: '/api/agentmemory-library/test', body: '{ broken' }))
  assert.equal(res.statusCode, 400)
  assert.equal(res.body.code, 'BAD_BODY')
})

test('/legacy：只回 passwordSet，绝不回明文密码', async () => {
  const legacy = { path: '/tmp/x.json', url: 'https://dav/x/', username: 'u', password: 'SECRET', localRoot: '/l', insecureTls: false }
  const h = makeApi({ mode: 'local', root: localDir }, { readLegacy: () => legacy })
  legacy.url += '?token=SECRET'
  const res = await h.call(fakeReq({ url: '/api/agentmemory-library/legacy?secret=1' }))
  assert.equal(res.statusCode, 200)
  assert.equal(res.body.passwordSet, true)
  assert.equal(res.body.password, undefined, '历史密码不能回到浏览器')
  assert.equal(res.body.url, '')
  assert.equal(JSON.stringify(res.body).includes('SECRET'), false)
})

test('已认证但缺 Origin/Referer 的浏览器请求被拒', async () => {
  const h = makeApi({ mode: 'local', root: localDir })
  const res = await h.call(
    fakeReq({ url: '/api/agentmemory-library/status', headers: { origin: '', referer: '' } }),
  )
  assert.equal(res.statusCode, 403)
})

test('后端池：同一份配置复用实例，配置一变就换新实例（模式切换的核心）', () => {
  const pool = new BackendPool({ logger: () => {} })
  const localRaw = { mode: 'local', root: localDir }
  const localEffective = resolveEffective(readConfig(localRaw), { env: {}, legacy: null })
  const one = pool.get(localEffective, signatureOf(localEffective))
  const two = pool.get(localEffective, signatureOf(localEffective))
  assert.equal(one, two)

  const cloudEffective = resolveEffective(
    readConfig({ mode: 'cloud', cloud: { url: dav.url, username: 'tester', password: 'secret' } }),
    { env: {}, legacy: null },
  )
  const three = pool.get(cloudEffective, signatureOf(cloudEffective))
  assert.notEqual(three, one)
  assert.equal(three.mode, 'cloud')
})

// ── Obsidian 模式：草稿试连、状态、刷新、写前守卫（任务 4 红灯清单）──────────

const OBS_TOKEN = 'test-token'
const OBS_FOLDER = 'AgentMemory'

/** 设置 Obsidian 启动环境凭据，返回还原函数（测试后必须还原，避免污染其他用例与本机）。 */
const withObsidianEnv = (origin, { allowHttp = '1' } = {}) => {
  const saved = {
    token: process.env.AGENTMEMORY_OBSIDIAN_TOKEN,
    tokenOrigin: process.env.AGENTMEMORY_OBSIDIAN_TOKEN_ORIGIN,
    allowHttp: process.env.AGENTMEMORY_OBSIDIAN_ALLOW_HTTP,
  }
  process.env.AGENTMEMORY_OBSIDIAN_TOKEN = OBS_TOKEN
  process.env.AGENTMEMORY_OBSIDIAN_TOKEN_ORIGIN = origin
  if (allowHttp) process.env.AGENTMEMORY_OBSIDIAN_ALLOW_HTTP = allowHttp
  else delete process.env.AGENTMEMORY_OBSIDIAN_ALLOW_HTTP
  return () => {
    for (const [key, value] of [
      ['AGENTMEMORY_OBSIDIAN_TOKEN', saved.token],
      ['AGENTMEMORY_OBSIDIAN_TOKEN_ORIGIN', saved.tokenOrigin],
      ['AGENTMEMORY_OBSIDIAN_ALLOW_HTTP', saved.allowHttp],
    ]) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

const obsidianRaw = (origin, overrides = {}) => ({
  mode: MODE_OBSIDIAN,
  obsidian: { url: origin, folder: OBS_FOLDER, timeoutMs: 8000, access: 'read', ...overrides },
})

const obsidianFixtureFiles = () =>
  new Map([
    [`${OBS_FOLDER}/总览.md`, '# 总览\nfolderCheck 需要一篇目录直属笔记'],
    [`${OBS_FOLDER}/主题/a.md`, '# A\nmcp-selftest 内容'],
  ])

test('obsidianDraftProbeNoWrite：同原点草稿只读探测成功且零写请求；异原点草稿 0 出站', async () => {
  const saved = await startFakeObsidian({ token: OBS_TOKEN, folder: OBS_FOLDER, files: obsidianFixtureFiles() })
  const draftTarget = await startFakeObsidian({ token: OBS_TOKEN, folder: OBS_FOLDER, files: obsidianFixtureFiles() })
  const restore = withObsidianEnv(saved.origin)
  try {
    const h = makeApi(obsidianRaw(saved.origin))

    // 同原点草稿：只读探测成功（独立小预算），绝不发写探针
    const ok = await h.call(
      fakeReq({ method: 'POST', url: '/api/agentmemory-library/test', body: { mode: MODE_OBSIDIAN, obsidian: { url: saved.origin, folder: OBS_FOLDER, timeoutMs: 8000, access: 'read' } } }),
    )
    assert.equal(ok.body.ok, true, JSON.stringify(ok.body))
    assert.equal(ok.body.mode, 'obsidian')
    assert.equal(ok.body.read, true)
    assert.equal(ok.body.write, null, '绝不做写探针')
    assert.equal(ok.body.versions, '5.6.0')
    assert.equal(ok.body.folderCheck.status, 'ok')
    assert.equal(saved.state.putCount, 0, '同原点草稿也不得发出 PUT')
    assert.ok(saved.state.requests.every((r) => r.method === 'GET'), '草稿试连只允许 GET')

    // 异原点草稿：配置解析阶段就拒绝（0 出站），草稿指向的服务必须收到 0 个请求
    const mismatch = await h.call(
      fakeReq({ method: 'POST', url: '/api/agentmemory-library/test', body: { mode: MODE_OBSIDIAN, obsidian: { url: draftTarget.origin, folder: OBS_FOLDER, timeoutMs: 8000, access: 'read' } } }),
    )
    assert.equal(mismatch.body.ok, false, JSON.stringify(mismatch.body))
    assert.equal(mismatch.body.code, 'OBSIDIAN_ORIGIN_MISMATCH')
    assert.equal(draftTarget.state.requests.length, 0, '草稿原点与令牌绑定原点不一致：必须 0 请求')
  } finally {
    restore()
    await saved.close()
    await draftTarget.close()
  }
})

test('status：obsidian 模式 configView 四字段公开且无令牌；状态带 writeCapability 分层', async () => {
  const fx = await startFakeObsidian({ token: OBS_TOKEN, folder: OBS_FOLDER, files: obsidianFixtureFiles() })
  const restore = withObsidianEnv(fx.origin)
  try {
    const h = makeApi(obsidianRaw(fx.origin, { access: 'create' }))
    const res = await h.call(fakeReq({ url: '/api/agentmemory-library/status' }))
    assert.equal(res.statusCode, 200)
    assert.equal(res.body.ok, true, JSON.stringify(res.body))
    assert.deepEqual(res.body.config.obsidian, { url: fx.origin, folder: OBS_FOLDER, timeoutMs: 8000, access: 'create' })
    assert.equal(res.text.includes(OBS_TOKEN), false, '令牌绝不进状态响应')
    assert.equal(res.body.status.mode, 'obsidian')
    assert.equal(res.body.status.url, fx.origin)
    assert.equal(res.body.status.folder, OBS_FOLDER)
    assert.ok(res.body.status.writeCapability, '状态必须报告写能力分层（requested/scopeDeclared/verified）')
    assert.equal(res.body.status.writeCapability.requested, 'create')
    assert.equal(res.body.status.writeCapability.verified, false, '实际写能力未验证')
    assert.equal(fx.state.requests.length, 0, 'probe=false 零出站')

    const probed = await h.call(fakeReq({ url: '/api/agentmemory-library/status?probe=1' }))
    assert.equal(probed.body.status.probe.ok, true, probed.text)
    assert.equal(probed.body.status.probe.write, null, '探测也不做写探针')
    assert.equal(fx.state.putCount, 0, '探测只读')
  } finally {
    restore()
    await fx.close()
  }
})

test('refresh：obsidian 模式不做 WebDAV 镜像刷新，返回直连说明与状态', async () => {
  const fx = await startFakeObsidian({ token: OBS_TOKEN, folder: OBS_FOLDER, files: obsidianFixtureFiles() })
  const restore = withObsidianEnv(fx.origin)
  try {
    const h = makeApi(obsidianRaw(fx.origin))
    const res = await h.call(fakeReq({ method: 'POST', url: '/api/agentmemory-library/refresh', body: {} }))
    assert.equal(res.body.ok, true, res.text)
    assert.equal(res.body.mode, 'obsidian')
    assert.match(res.body.message, /镜像/)
    assert.equal(res.body.status.mode, 'obsidian')
    assert.equal(fx.state.requests.length, 0, '无 probe 的 refresh 零出站（不做任何镜像操作）')
  } finally {
    restore()
    await fx.close()
  }
})

test('makeWriteBeforeSend：签名一致放行；签名变化或体检不 ok 时退役旧实例并取消写入', () => {
  const effectiveA = resolveEffective(readConfig({ mode: 'local', root: localDir }), { env: {}, legacy: null })
  const effectiveB = resolveEffective(
    readConfig({ mode: 'cloud', cloud: { url: dav.url, username: 'tester', password: 'secret' } }),
    { env: {}, legacy: null },
  )
  const sigA = signatureOf(effectiveA)
  let resets = 0
  const stubPool = { reset: () => { resets += 1 } }

  const guard = makeWriteBeforeSend({
    currentInspection: () => ({ ok: true, effective: effectiveA }),
    pool: stubPool,
    signature: sigA,
  })
  assert.doesNotThrow(() => guard({ method: 'PUT', target: 'x' }), '签名一致不得拦截写入')

  const changed = makeWriteBeforeSend({
    currentInspection: () => ({ ok: true, effective: effectiveB }),
    pool: stubPool,
    signature: sigA,
  })
  assert.throws(
    () => changed({}),
    (e) => e instanceof LibraryError && e.code === 'OBSIDIAN_WRITE_CANCELLED',
    '配置变化必须取消本次写入',
  )
  assert.equal(resets, 1, '取消前必须先退役旧后端实例（pool.reset）')

  const broken = makeWriteBeforeSend({
    currentInspection: () => ({ ok: false, errors: [], effective: null }),
    pool: stubPool,
    signature: sigA,
  })
  assert.throws(
    () => broken({}),
    (e) => e instanceof LibraryError && e.code === 'OBSIDIAN_WRITE_CANCELLED',
  )
  assert.equal(resets, 2, '体检不 ok 同样先退役再取消')
})

test('publishUnsupportedPreservesWrite（后端层等价断言）：obsidian 无 publish 能力且写保持 fail-closed 零出站', async () => {
  // maybePublish 的码选择在 DSH 宿主内联，无法脱离宿主直接断言；这里核对可本地
  // 验证的等价面：后端声明 publishSupported=false 与 PUBLISH_OBSIDIAN_UNSUPPORTED
  // 文案，且 publish 不可用不放开写 —— 写/替换仍以 LibraryError 拒绝、绝不发出 PUT。
  // 阶段相关的稳定错误码由 obsidian-* 测试（并行线程领地）断言，这里只锁不变量。
  const fx = await startFakeObsidian({ token: OBS_TOKEN, folder: OBS_FOLDER, files: obsidianFixtureFiles() })
  const restore = withObsidianEnv(fx.origin)
  try {
    const effective = resolveEffective(readConfig(obsidianRaw(fx.origin)), {
      env: { AGENTMEMORY_OBSIDIAN_ALLOW_HTTP: '1' },
      legacy: null,
    })
    const backend = createBackend(effective, { logger: () => {} })
    assert.equal(backend.mode, 'obsidian')
    assert.equal(backend.publishSupported, false)
    assert.ok(backend.publishNote.includes('PUBLISH_OBSIDIAN_UNSUPPORTED'))
    await assert.rejects(() => backend.write(`${OBS_FOLDER}/a.md`, 'x', {}), (e) => e instanceof LibraryError)
    await assert.rejects(
      () => backend.replace(`${OBS_FOLDER}/a.md`, { oldString: 'a', newString: 'b' }),
      (e) => e instanceof LibraryError,
    )
    // 给可能已排队的请求留一拍微任务，再核对 0 PUT（写闸必须在 socket 前拒绝）
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(fx.state.putCount, 0, 'publish 不可用绝不转化为放行写请求')
    assert.equal(fx.state.requests.filter((r) => r.method === 'PUT').length, 0)
  } finally {
    restore()
    await fx.close()
  }
})
test('host service is required; normal settings GET passes the original request to the live host service', async () => {
  const request = () => fakeReq({ url: '/api/agentmemory-library/status' })
  for (const decision of [false, null, Promise.resolve(undefined)]) {
    const h = makeApi({ root: work }, { ctx: { connection: { requestRejection: () => decision } } })
    assert.equal((await h.call(request())).statusCode, 403)
  }
  const missing = makeApi({ root: work }, { ctx: {} })
  assert.equal((await missing.call(request())).body.code, 'HOST_AUTH_UNAVAILABLE')
  const req = request()
  const h = makeApi({ root: work }, { ctx: { connection: { requestRejection: input => { assert.equal(input, req) } } } })
  assert.equal((await h.call(req)).body.ok, true)
})

test('Chinese directory name survives split UTF-8 bytes and local probe does not claim write success', async () => {
  const { mkdirSync } = await import('node:fs')
  const root = join(work, '中文目录')
  mkdirSync(root)
  const data = Buffer.from(JSON.stringify({ mode: 'local', local: { root } }))
  const cut = data.indexOf(Buffer.from('中')) + 1
  const req = Readable.from([data.subarray(0,cut), data.subarray(cut)])
  Object.assign(req, { method: 'POST', url: '/api/agentmemory-library/test', headers: { host: 'localhost', origin: 'http://localhost' } })
  const { body } = await makeApi({ root }).call(req)
  assert.deepEqual([body.ok, body.path, body.read, body.write], [true, root, true, null])
})

test('oversized normal draft gets an HTTP 413 response', async () => {
  const req = fakeReq({ method: 'POST', url: '/api/agentmemory-library/test', body: { padding: 'x'.repeat(1_000_000) } })
  const res = await makeApi({ root: work }).call(req)
  assert.equal(res.statusCode, 413)
  assert.equal(res.body.code, 'BODY_TOO_LARGE')
})
