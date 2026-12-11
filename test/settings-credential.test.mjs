/**
 * G5 / G10：设置面的凭据归属与试连结论的可读性。
 *
 * G5：密码只能复用给「同一个 url **且** 同一个账号」。换了账号却没有新密码时，
 *     必须要求重新填，绝不能让宿主把旧密码带过去（那会变成用别人的凭据登录）。
 * G10：Obsidian 试连要分开说「服务认证成功」与「目标目录可读 / 未确认」。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { after, before, test } from 'node:test'
import { createApiHandler } from '../lib/api.mjs'
import { BackendPool } from '../lib/backend.mjs'
import { MODE_OBSIDIAN, inspectConfig, readConfig, resolveEffective, validateConfig } from '../lib/config.mjs'
import { CloudBackend } from '../lib/cloud.mjs'
import { startFakeDav } from './helpers/fake-dav.mjs'
import { startFakeObsidian } from './fixtures/obsidian.mjs'

const work = mkdtempSync(join(tmpdir(), 'aml-settings-'))
let dav
before(async () => {
  dav = await startFakeDav()
})
after(async () => {
  await dav.close()
  rmSync(work, { recursive: true, force: true })
})

function fakeReq({ method = 'GET', url = '/', body = null } = {}) {
  const req = new Readable({ read() {} })
  req.method = method
  req.url = url
  req.headers = { host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080' }
  if (body !== null) req.push(JSON.stringify(body))
  req.push(null)
  return req
}

function fakeRes() {
  const chunks = []
  return {
    statusCode: 200,
    headers: {},
    writeHead(code, headers) {
      this.statusCode = code
      Object.assign(this.headers, headers || {})
    },
    end(payload) {
      if (payload !== undefined && payload !== null) chunks.push(String(payload))
    },
    get body() {
      try {
        return JSON.parse(chunks.join('') || '{}')
      } catch {
        return null
      }
    },
  }
}

const makeApi = (raw) => {
  const handler = createApiHandler({
    ctx: { connection: { requestRejection: () => undefined } },
    currentInspection: () => inspectConfig(raw, { legacy: null }),
    pool: new BackendPool({ logger: () => {} }),
    logger: () => {},
    readLegacy: () => null,
  })
  return async (path, body) => {
    const res = fakeRes()
    await handler.handle(
      fakeReq({ method: body === undefined ? 'GET' : 'POST', url: `/api/agentmemory-library${path}`, body }),
      res,
    )
    return res
  }
}

test('G5：换了账号但没填新密码 → 拒绝试连，且零出站', async () => {
  const call = makeApi({
    mode: 'cloud',
    cloud: { url: dav.url, username: 'alice', password: 'alice-password' },
  })
  const before = dav.state.requests.length
  const res = await call('/test', {
    mode: 'cloud',
    cloud: { url: dav.url, username: 'bob' },
  })
  assert.equal(res.body.ok, false)
  assert.equal(res.body.code, 'CLOUD_CREDENTIAL_REBIND_REQUIRED')
  assert.equal(dav.state.requests.length, before, '换账号的草稿不许带着旧密码出站')
})

test('G5：同账号同地址不填密码 → 仍然复用已保存的密码', async () => {
  const call = makeApi({
    mode: 'cloud',
    cloud: { url: dav.url, username: 'tester', password: 'secret', passwordFor: { url: dav.url, username: 'tester' } },
  })
  const res = await call('/test', { mode: 'cloud', cloud: { url: dav.url, username: 'tester' } })
  assert.equal(res.body.ok, true, JSON.stringify(res.body))
})

test('G10：目录 404 → 认证成功与目录可读分开报，不再显示「读取 ✓」', async () => {
  const OBS_TOKEN = 'obs-token-g10'
  const fx = await startFakeObsidian({ token: OBS_TOKEN, folder: 'EmptyDir', files: [] })
  const savedEnv = {
    token: process.env.AGENTMEMORY_OBSIDIAN_TOKEN,
    tokenOrigin: process.env.AGENTMEMORY_OBSIDIAN_TOKEN_ORIGIN,
    allowHttp: process.env.AGENTMEMORY_OBSIDIAN_ALLOW_HTTP,
  }
  process.env.AGENTMEMORY_OBSIDIAN_TOKEN = OBS_TOKEN
  process.env.AGENTMEMORY_OBSIDIAN_TOKEN_ORIGIN = fx.origin
  // 测试桩是明文回环地址；生产默认拒明文，需显式放行（与 test/api.test.mjs 一致）
  process.env.AGENTMEMORY_OBSIDIAN_ALLOW_HTTP = '1'
  try {
    const call = makeApi({
      mode: MODE_OBSIDIAN,
      obsidian: { url: fx.origin, folder: 'EmptyDir', timeoutMs: 8000, access: 'read' },
    })
    const res = await call('/test', { mode: MODE_OBSIDIAN, obsidian: { url: fx.origin, folder: 'EmptyDir' } })
    assert.equal(res.body.ok, true, JSON.stringify(res.body))
    assert.equal(res.body.authenticated, true, '服务认证是成功的事实')
    assert.notEqual(res.body.folderCheck?.status, 'ok')
    assert.notEqual(res.body.read, true, '目录未确认时不能对外说「可读」')
    assert.ok(['undetermined', 'empty'].includes(res.body.folderCheck?.status))
  } finally {
    for (const [key, value] of [
      ['AGENTMEMORY_OBSIDIAN_TOKEN', savedEnv.token],
      ['AGENTMEMORY_OBSIDIAN_TOKEN_ORIGIN', savedEnv.tokenOrigin],
      ['AGENTMEMORY_OBSIDIAN_ALLOW_HTTP', savedEnv.allowHttp],
    ]) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await fx.close()
  }
})

test('G5：密码绑定过期（换了地址却没重填）→ 配置校验就报 STALE_BINDING', () => {
  const raw = {
    mode: 'cloud',
    cloud: {
      url: 'https://dav.new.example/library/',
      username: 'alice',
      password: 'old-secret',
      // 这份密码是按旧地址保存的
      passwordFor: { url: 'https://dav.old.example/library/', username: 'alice' },
    },
  }
  const inspection = inspectConfig(readConfig(raw), { env: {}, legacy: null })
  assert.equal(inspection.ok, false)
  assert.ok(
    inspection.errors.some((error) => error.field === 'cloud.password' && error.code === 'STALE_BINDING'),
    JSON.stringify(inspection.errors),
  )
})

test('G5：即使绕过校验，后端也拒绝把旧密码用于新目标', () => {
  const raw = {
    mode: 'cloud',
    cloud: {
      url: 'https://dav.new.example/library/',
      username: 'alice',
      password: 'old-secret',
      passwordFor: { url: 'https://dav.old.example/library/', username: 'alice' },
    },
  }
  const effective = resolveEffective(readConfig(raw), { env: {}, legacy: null })
  assert.equal(effective.cloud.passwordStale, true)
  assert.throws(
    () => new CloudBackend(effective, { logger: () => {} }),
    (error) => error.code === 'CLOUD_CREDENTIAL_REBIND_REQUIRED',
  )
})

test('G5：绑定与目标一致（只差尾斜杠）不算过期', () => {
  const raw = {
    mode: 'cloud',
    cloud: {
      url: 'https://dav.same.example/library',
      username: 'alice',
      password: 'secret',
      passwordFor: { url: 'https://dav.same.example/library/', username: 'alice' },
      cacheDir: join(tmpdir(), `aml-bind-${Date.now()}`),
    },
  }
  const inspection = inspectConfig(readConfig(raw), { env: {}, legacy: null })
  assert.equal(inspection.ok, true, JSON.stringify(inspection.errors))
  assert.equal(inspection.effective.cloud.passwordBinding, 'bound')
})

test('G5：旧配置里的密码没有绑定信息 → 配置层直接拒绝（不猜它属于谁）', () => {
  const inspection = inspectConfig(
    { mode: 'cloud', cloud: { url: 'https://dav.a.example/library/', username: 'alice', password: 'legacy-secret' } },
    { env: {}, legacy: null },
  )
  assert.equal(inspection.ok, false)
  assert.ok(
    inspection.errors.some((error) => error.field === 'cloud.password' && error.code === 'PASSWORD_BINDING_UNKNOWN'),
    JSON.stringify(inspection.errors),
  )
})

test('地址里的连续斜杠直接拒绝：身份归一化会把 /dav/ 与 /dav// 当同一目标，请求却走另一个路径', () => {
  const config = readConfig({
    mode: 'cloud',
    cloud: { url: 'https://dav.example.com/dav//', username: 'u', password: 'p' },
  })
  const result = validateConfig(config, { legacy: null, hasStoredPassword: true, env: {} })
  assert.equal(result.ok, false)
  const issue = result.errors.find((error) => error.code === 'AMBIGUOUS_PATH')
  assert.ok(issue, JSON.stringify(result.errors))
  assert.equal(issue.field, 'cloud.url')
})
