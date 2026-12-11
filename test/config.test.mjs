/**
 * 双模式配置层的单测：归一化、兼容字段、互斥校验、生效值优先级、签名。
 */
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { publicSettings, publicBackendStatus, publicError, publicResultMetadata } from '../lib/public-output.mjs'
import {
  DEFAULT_CLOUD,
  MODE_CLOUD,
  MODE_LOCAL,
  MODE_OBSIDIAN,
  MODES,
  inspectConfig,
  passwordBindingState,
  readConfig,
  resolveEffective,
  signatureOf,
  validateConfig,
  unwrap,
} from '../lib/config.mjs'
import { ALLOW_HTTP_ENV, TOKEN_ENV, TOKEN_ORIGIN_ENV } from '../lib/obsidian-config.mjs'
import { DEFAULT_ROOT } from '../lib/paths.mjs'

const holder = (value) => ({ get: () => value })

test('unwrap：volatile 持有器解包，普通值原样通过', () => {
  assert.equal(unwrap(holder('x')), 'x')
  assert.equal(unwrap(holder(undefined), 'fallback'), 'fallback')
  assert.equal(unwrap('y'), 'y')
  assert.equal(unwrap(undefined, 'z'), 'z')
  assert.deepEqual(unwrap({ a: 1 }), { a: 1 })
})

test('readConfig：持有器形态（DSH 设置页写入后的 config）也能读', () => {
  const cfg = readConfig({
    mode: holder(MODE_CLOUD),
    local: { root: holder('/srv/library') },
    cloud: {
      url: holder('https://dav.example.com/lib/'),
      username: holder('u'),
      password: holder('p'),
      cacheDir: holder('/var/cache/aml'),
      refreshTtlMs: holder(5000),
      timeoutMs: holder(9000),
      retries: holder(1),
      insecureTls: holder(true),
    },
  })
  assert.equal(cfg.mode, MODE_CLOUD)
  assert.equal(cfg.local.root, '/srv/library')
  assert.equal(cfg.cloud.url, 'https://dav.example.com/lib/')
  assert.equal(cfg.cloud.refreshTtlMs, 5000)
  assert.equal(cfg.cloud.timeoutMs, 9000)
  assert.equal(cfg.cloud.retries, 1)
  assert.equal(cfg.cloud.insecureTls, true)
})

test('readConfig：缺省值 + 旧字段 root 保留', () => {
  const cfg = readConfig({ root: '/old/place' })
  assert.equal(cfg.mode, MODE_LOCAL)
  assert.equal(cfg.legacyRoot, '/old/place')
  assert.equal(cfg.local.root, '')
  assert.equal(cfg.cloud.refreshTtlMs, DEFAULT_CLOUD.refreshTtlMs)
  assert.equal(cfg.cloud.timeoutMs, DEFAULT_CLOUD.timeoutMs)
  assert.equal(cfg.cloud.retries, DEFAULT_CLOUD.retries)
  assert.equal(cfg.cloud.insecureTls, false)
  assert.equal(cfg.cloud.password, '')
})

test('readConfig：整组 local/cloud 被节点级持有器包住也能读', () => {
  const cfg = readConfig({
    mode: 'cloud',
    local: holder({ root: '/srv/lib' }),
    cloud: holder({ url: 'https://dav/x/', username: 'u', password: 'p' }),
  })
  assert.equal(cfg.local.root, '/srv/lib')
  assert.equal(cfg.cloud.url, 'https://dav/x/')
})

test('validate：URL 里带 user:pass 被拒（凭据不能进 URL）', () => {
  const cfg = readConfig({
    mode: 'cloud',
    cloud: { url: 'https://user:pass@dav.example.com/lib/', username: 'u', password: 'p' },
  })
  const result = validateConfig(cfg, { legacy: null })
  assert.equal(result.ok, false)
  assert.equal(result.errors[0].code, 'BAD_URL')
  assert.match(result.errors[0].message, /不要.*URL/)
})

test('readConfig：坏数字回落到默认值（不抛）', () => {
  const cfg = readConfig({ cloud: { refreshTtlMs: 'abc', timeoutMs: null } })
  assert.equal(cfg.cloud.refreshTtlMs, DEFAULT_CLOUD.refreshTtlMs)
  assert.equal(cfg.cloud.timeoutMs, DEFAULT_CLOUD.timeoutMs)
})

test('validate：本地模式只看 local.root，云端字段为空也不报错', () => {
  const cfg = readConfig({ mode: 'local', local: { root: '/srv/library' }, cloud: {} })
  const result = validateConfig(cfg, { legacy: null })
  assert.equal(result.ok, true)
  assert.deepEqual(result.errors, [])
})

test('validate：本地模式空库根只告警（保持旧行为：走环境变量/默认路径）', () => {
  const cfg = readConfig({ mode: 'local' })
  const result = validateConfig(cfg, { legacy: null })
  assert.equal(result.ok, true)
  assert.equal(result.warnings[0].code, 'LOCAL_ROOT_DEFAULTED')
})

test('validate：本地模式相对路径报错', () => {
  const cfg = readConfig({ local: { root: 'relative/dir' } })
  const result = validateConfig(cfg, { legacy: null })
  assert.equal(result.ok, false)
  assert.equal(result.errors[0].field, 'local.root')
  assert.equal(result.errors[0].code, 'RELATIVE_PATH')
})

test('validate：云端模式缺 url/username/password → 三个字段级错误', () => {
  const cfg = readConfig({ mode: 'cloud' })
  const result = validateConfig(cfg, { legacy: null })
  assert.equal(result.ok, false)
  assert.deepEqual(
    result.errors.map((e) => e.field).sort(),
    ['cloud.password', 'cloud.url', 'cloud.username'],
  )
  for (const error of result.errors) assert.equal(error.code, 'REQUIRED')
})

test('validate：云端模式密码已保存时可以留空', () => {
  const cfg = readConfig({ mode: 'cloud', cloud: { url: 'https://dav/x/', username: 'u' } })
  assert.equal(validateConfig(cfg, { hasStoredPassword: true }).ok, true)
  assert.equal(validateConfig(cfg, { hasStoredPassword: false }).ok, false)
})

test('validate：WebDAV 地址协议与端口类型', () => {
  for (const url of ['ftp://dav/x', 'dav.example.com/x', 'https://']) {
    const cfg = readConfig({ mode: 'cloud', cloud: { url, username: 'u', password: 'p', passwordFor: { url, username: 'u' } } })
    const result = validateConfig(cfg, { legacy: null })
    assert.equal(result.ok, false, url)
    assert.equal(result.errors[0].field, 'cloud.url')
  }
  const ok = readConfig({
    mode: 'cloud',
    cloud: {
      url: 'http://127.0.0.1:8080/dav/',
      username: 'u',
      password: 'p',
      passwordFor: { url: 'http://127.0.0.1:8080/dav/', username: 'u' },
    },
  })
  assert.equal(validateConfig(ok, { legacy: null }).ok, true)
})

test('validate：数字范围与镜像目录必须是绝对路径', () => {
  const cfg = readConfig({
    mode: 'cloud',
    cloud: {
      url: 'https://dav/x/',
      username: 'u',
      password: 'p',
      passwordFor: { url: 'https://dav/x/', username: 'u' },
      cacheDir: 'cache',
      refreshTtlMs: 9e9,
      timeoutMs: 10,
      retries: 9,
    },
  })
  const result = validateConfig(cfg, { legacy: null })
  assert.equal(result.ok, false)
  assert.deepEqual(
    result.errors.map((e) => e.field).sort(),
    ['cloud.cacheDir', 'cloud.refreshTtlMs', 'cloud.retries', 'cloud.timeoutMs'],
  )
})

test('resolveEffective：local.root > root > AGENTMEMORY_ROOT > 旧配置 localRoot > 默认', () => {
  const legacy = { localRoot: '/from/legacy' }
  assert.equal(
    resolveEffective(readConfig({ local: { root: '/from/local' }, root: '/from/legacyfield' }), { env: {}, legacy }).local.root,
    resolve('/from/local'),
  )
  assert.equal(resolveEffective(readConfig({ root: '/from/legacyfield' }), { env: {}, legacy }).local.root, resolve('/from/legacyfield'))
  assert.equal(resolveEffective(readConfig({}), { env: { AGENTMEMORY_ROOT: '/from/env' }, legacy }).local.root, resolve('/from/env'))
  assert.equal(resolveEffective(readConfig({}), { env: {}, legacy }).local.root, resolve('/from/legacy'))
  assert.equal(resolveEffective(readConfig({}), { env: {}, legacy: null }).local.root, resolve(DEFAULT_ROOT))
})

test('resolveEffective：来源标签能说清"这个路径哪来的"', () => {
  const legacy = { localRoot: '/from/legacy' }
  assert.equal(resolveEffective(readConfig({ local: { root: '/a' } }), { env: {}, legacy }).local.source, 'local.root')
  assert.equal(resolveEffective(readConfig({ root: '/b' }), { env: {}, legacy }).local.source, 'root（兼容字段）')
  assert.equal(
    resolveEffective(readConfig({}), { env: { AGENTMEMORY_ROOT: '/c' }, legacy }).local.source,
    'AGENTMEMORY_ROOT',
  )
  assert.equal(
    resolveEffective(readConfig({}), { env: {}, legacy }).local.source,
    '~/.config/agentmemory-webdav.json:localRoot',
  )
  assert.equal(resolveEffective(readConfig({}), { env: {}, legacy: null }).local.source, '默认路径')
})

test('resolveEffective：云端模式不从旧配置继承密码/地址（显式配置才算）', () => {
  const effective = resolveEffective(
    readConfig({ mode: 'cloud', cloud: { url: 'https://dav/x/', username: 'u', password: 'p' } }),
    { env: {}, legacy: { url: 'https://other/', username: 'other', password: 'leak' } },
  )
  assert.equal(effective.cloud.url, 'https://dav/x/')
  assert.equal(effective.cloud.password, 'p')
  assert.equal(effective.cloud.host, 'dav')
})

test('resolveEffective：镜像目录默认按身份（URL+账号）哈希，显式配置优先', () => {
  const a = resolveEffective(readConfig({ mode: 'cloud', cloud: { url: 'https://dav/a/', username: 'u', password: 'p' } }), {
    env: {},
    legacy: null,
  })
  const b = resolveEffective(readConfig({ mode: 'cloud', cloud: { url: 'https://dav/b/', username: 'u', password: 'p' } }), {
    env: {},
    legacy: null,
  })
  assert.notEqual(a.cloud.cacheDir, b.cloud.cacheDir)
  assert.match(a.cloud.cacheDir, /dsh-agentmemory-library/)
  assert.equal(a.cloud.cacheDirSource, '默认（按身份哈希）')

  const explicit = resolveEffective(
    readConfig({ mode: 'cloud', cloud: { url: 'https://dav/a/', username: 'u', password: 'p', cacheDir: '/var/cache/x' } }),
    { env: {}, legacy: null },
  )
  assert.equal(explicit.cloud.cacheDir, resolve('/var/cache/x'))
  assert.equal(explicit.cloud.cacheDirSource, '配置')
})

test('signatureOf：密码/地址/模式任一变化都会换后端', () => {
  const base = readConfig({ mode: 'cloud', cloud: { url: 'https://dav/a/', username: 'u', password: 'p' } })
  const one = signatureOf(resolveEffective(base, { env: {}, legacy: null }))
  const same = signatureOf(resolveEffective(base, { env: {}, legacy: null }))
  assert.equal(one, same)
  assert.notEqual(one, signatureOf(resolveEffective(readConfig({ mode: 'local' }), { env: {}, legacy: null })))
  const otherPassword = readConfig({ mode: 'cloud', cloud: { url: 'https://dav/a/', username: 'u', password: 'p2' } })
  assert.notEqual(one, signatureOf(resolveEffective(otherPassword, { env: {}, legacy: null })))
})

test('inspectConfig：一次给出 cfg / 校验 / 生效值 / 密码是否已存', () => {
  const cloud = inspectConfig(
    {
      mode: 'cloud',
      cloud: { url: 'https://dav/a/', username: 'u', password: 'p', passwordFor: { url: 'https://dav/a/', username: 'u' } },
    },
    { legacy: null },
  )
  assert.equal(cloud.ok, true)
  assert.equal(cloud.passwordSet, true)
  assert.equal(cloud.effective.mode, MODE_CLOUD)

  const broken = inspectConfig({ mode: 'cloud', cloud: { url: 'https://dav/a/' } }, { legacy: null })
  assert.equal(broken.ok, false)
  assert.equal(broken.effective, null)
  assert.equal(broken.errors.length, 2)
})
// ---------------------------------------------------------------------------
// obsidian 模式（任务 1）：读配置、校验、生效值、签名、令牌零泄露
// ---------------------------------------------------------------------------

test('MODES：obsidian 加入模式列表，local 仍是默认', () => {
  assert.equal(MODE_OBSIDIAN, 'obsidian')
  assert.deepEqual(MODES, [MODE_LOCAL, MODE_CLOUD, MODE_OBSIDIAN])
  assert.equal(readConfig({}).mode, MODE_LOCAL)
})

test('readConfig：obsidian 组字段解包与默认值', () => {
  const cfg = readConfig({
    mode: holder(MODE_OBSIDIAN),
    obsidian: {
      url: holder('https://127.0.0.1:27124/'),
      folder: holder('AgentMemory'),
      timeoutMs: holder(9000),
      access: holder('create'),
    },
  })
  assert.equal(cfg.obsidian.url, 'https://127.0.0.1:27124/')
  assert.equal(cfg.obsidian.folder, 'AgentMemory')
  assert.equal(cfg.obsidian.timeoutMs, 9000)
  assert.equal(cfg.obsidian.access, 'create')

  const defaults = readConfig({ mode: MODE_OBSIDIAN, obsidian: {} })
  assert.equal(defaults.obsidian.url, '')
  assert.equal(defaults.obsidian.folder, '')
  assert.equal(defaults.obsidian.timeoutMs, 20_000)
  assert.equal(defaults.obsidian.access, 'read')

  // 整组被节点级持有器包住也能读
  const wrapped = readConfig({
    mode: MODE_OBSIDIAN,
    obsidian: holder({ url: 'https://127.0.0.1:9', folder: 'F', timeoutMs: 5000, access: 'update' }),
  })
  assert.equal(wrapped.obsidian.url, 'https://127.0.0.1:9')
  assert.equal(wrapped.obsidian.folder, 'F')
  assert.equal(wrapped.obsidian.timeoutMs, 5000)
  assert.equal(wrapped.obsidian.access, 'update')
})

test('validateConfig：obsidian 分支错误映射（REQUIRED/BAD_URL/BAD_PATH/BAD_NUMBER/BAD_ENUM/HTTP_FORBIDDEN）', () => {
  const env = {}
  const missing = readConfig({ mode: MODE_OBSIDIAN })
  const r1 = validateConfig(missing, { legacy: null, env })
  assert.equal(r1.ok, false)
  assert.deepEqual(
    r1.errors.map((e) => [e.field, e.code]).sort(),
    [
      ['obsidian.folder', 'REQUIRED'],
      ['obsidian.url', 'REQUIRED'],
    ],
  )

  const badUrl = readConfig({ mode: MODE_OBSIDIAN, obsidian: { url: 'https://localhost:27124', folder: 'AgentMemory' } })
  const r2 = validateConfig(badUrl, { legacy: null, env })
  assert.deepEqual(r2.errors.map((e) => e.code), ['BAD_URL'])

  const httpUrl = readConfig({ mode: MODE_OBSIDIAN, obsidian: { url: 'http://127.0.0.1:27124', folder: 'AgentMemory' } })
  const r3 = validateConfig(httpUrl, { legacy: null, env })
  assert.equal(r3.errors[0].field, 'obsidian.url')
  assert.equal(r3.errors[0].code, 'OBSIDIAN_HTTP_FORBIDDEN')
  // 启动环境显式开启后通过
  const withFlag = validateConfig(httpUrl, { legacy: null, env: { [ALLOW_HTTP_ENV]: '1' } })
  assert.equal(withFlag.errors.some((e) => e.field === 'obsidian.url'), false)

  const badFolder = readConfig({ mode: MODE_OBSIDIAN, obsidian: { url: 'https://127.0.0.1:27124', folder: '../逃逸' } })
  const r4 = validateConfig(badFolder, { legacy: null, env })
  assert.deepEqual(r4.errors.map((e) => [e.field, e.code]), [['obsidian.folder', 'BAD_PATH']])

  const badNumbers = readConfig({
    mode: MODE_OBSIDIAN,
    obsidian: { url: 'https://127.0.0.1:27124', folder: 'AgentMemory', timeoutMs: 500, access: 'delete' },
  })
  const r5 = validateConfig(badNumbers, { legacy: null, env })
  assert.deepEqual(
    r5.errors.map((e) => [e.field, e.code]).sort(),
    [
      ['obsidian.access', 'BAD_ENUM'],
      ['obsidian.timeoutMs', 'BAD_NUMBER'],
    ],
  )
  // 超时上限 60000
  const tooBig = readConfig({
    mode: MODE_OBSIDIAN,
    obsidian: { url: 'https://127.0.0.1:27124', folder: 'AgentMemory', timeoutMs: 60_001 },
  })
  assert.deepEqual(validateConfig(tooBig, { legacy: null, env }).errors.map((e) => e.code), ['BAD_NUMBER'])

  const ok = readConfig({
    mode: MODE_OBSIDIAN,
    obsidian: { url: 'https://127.0.0.1:27124', folder: 'AgentMemory', timeoutMs: 20_000, access: 'update' },
  })
  assert.equal(validateConfig(ok, { legacy: null, env }).ok, true)
})

test('Obsidian nonempty environment values override individual fields, not the saved config', () => {
  const raw = { mode: MODE_OBSIDIAN, obsidian: { folder: 'PageFolder', timeoutMs: 9000, access: 'create' } }
  const env = {
    AGENTMEMORY_OBSIDIAN_URL: ' https://127.0.0.1:27124 ',
    AGENTMEMORY_OBSIDIAN_FOLDER: '  ',
    AGENTMEMORY_OBSIDIAN_TIMEOUT_MS: '15000',
    AGENTMEMORY_OBSIDIAN_ACCESS: '',
  }
  const result = inspectConfig(raw, { env, legacy: null })
  assert.equal(result.ok, true)
  assert.equal(result.cfg.obsidian.url, '')
  assert.equal(result.cfg.obsidian.timeoutMs, 9000)
  assert.deepEqual(result.effective.obsidian, {
    url: 'https://127.0.0.1:27124', origin: 'https://127.0.0.1:27124', folder: 'PageFolder',
    folderSegments: ['PageFolder'], timeoutMs: 15000, access: 'create',
  })
  const withoutUrl = inspectConfig(raw, { env: { ...env, AGENTMEMORY_OBSIDIAN_URL: '' }, legacy: null })
  assert.deepEqual(withoutUrl.errors.map(({ field, code }) => [field, code]), [['obsidian.url', 'REQUIRED']])
})

test('Obsidian nonempty invalid environment settings do not fall back to valid page values', () => {
  const raw = { mode: MODE_OBSIDIAN, obsidian: { url: 'https://127.0.0.1:27124', folder: 'PageFolder' } }
  const result = inspectConfig(raw, { legacy: null, env: {
    AGENTMEMORY_OBSIDIAN_FOLDER: '../invalid',
    AGENTMEMORY_OBSIDIAN_TIMEOUT_MS: 'not-a-number',
    AGENTMEMORY_OBSIDIAN_ACCESS: 'invalid',
  } })
  assert.deepEqual(result.errors.map(({ field, code }) => [field, code]), [
    ['obsidian.folder', 'BAD_PATH'], ['obsidian.timeoutMs', 'BAD_NUMBER'], ['obsidian.access', 'BAD_ENUM'],
  ])
})

test('modeConfigChangesSignature：obsidian 四个普通字段任一变更都换签名', () => {
  const sig = (cfg) => signatureOf(resolveEffective(cfg, { env: {}, legacy: null }))
  const base = readConfig({
    mode: MODE_OBSIDIAN,
    obsidian: { url: 'https://127.0.0.1:27124', folder: 'AgentMemory', timeoutMs: 20_000, access: 'read' },
  })
  const one = sig(base)
  assert.equal(one, sig(base))
  assert.notEqual(
    one,
    sig(readConfig({
      mode: MODE_OBSIDIAN,
      obsidian: { url: 'https://127.0.0.1:27125', folder: 'AgentMemory', timeoutMs: 20_000, access: 'read' },
    })),
  )
  assert.notEqual(
    one,
    sig(readConfig({
      mode: MODE_OBSIDIAN,
      obsidian: { url: 'https://127.0.0.1:27124', folder: 'AgentMemory2', timeoutMs: 20_000, access: 'read' },
    })),
  )
  assert.notEqual(
    one,
    sig(readConfig({
      mode: MODE_OBSIDIAN,
      obsidian: { url: 'https://127.0.0.1:27124', folder: 'AgentMemory', timeoutMs: 21_000, access: 'read' },
    })),
  )
  assert.notEqual(
    one,
    sig(readConfig({
      mode: MODE_OBSIDIAN,
      obsidian: { url: 'https://127.0.0.1:27124', folder: 'AgentMemory', timeoutMs: 20_000, access: 'create' },
    })),
  )
  // local/cloud 的既有签名关系不受影响：同配置同签名、异配置异签名
  const localBase = readConfig({ mode: MODE_LOCAL, local: { root: '/srv/library' } })
  assert.equal(sig(localBase), sig(readConfig({ mode: MODE_LOCAL, local: { root: '/srv/library' } })))
  assert.notEqual(sig(localBase), sig(readConfig({ mode: MODE_LOCAL, local: { root: '/other' } })))
  const cloudBase = readConfig({ mode: MODE_CLOUD, cloud: { url: 'https://dav/x/', username: 'u', password: 'p' } })
  assert.equal(sig(cloudBase), sig(readConfig({ mode: MODE_CLOUD, cloud: { url: 'https://dav/x/', username: 'u', password: 'p' } })))
  assert.notEqual(sig(cloudBase), sig(readConfig({ mode: MODE_CLOUD, cloud: { url: 'https://dav/y/', username: 'u', password: 'p' } })))
})

test('resolveEffective：obsidian 组生效值（origin/folderSegments 只在成功时给）', () => {
  const good = resolveEffective(
    readConfig({ mode: MODE_OBSIDIAN, obsidian: { url: 'https://127.0.0.1', folder: 'AgentMemory' } }),
    { env: {}, legacy: null },
  )
  assert.equal(good.obsidian.url, 'https://127.0.0.1')
  assert.equal(good.obsidian.origin, 'https://127.0.0.1:443')
  assert.deepEqual(good.obsidian.folderSegments, ['AgentMemory'])
  assert.equal(good.obsidian.timeoutMs, 20_000)
  assert.equal(good.obsidian.access, 'read')

  const bad = resolveEffective(
    readConfig({ mode: MODE_OBSIDIAN, obsidian: { url: 'https://localhost:27124', folder: '../逃逸' } }),
    { env: {}, legacy: null },
  )
  assert.equal(bad.obsidian.origin, '')
  assert.equal(bad.obsidian.folderSegments, null)
})

test('inspectConfig：obsidian 模式有效时不泄露令牌', () => {
  const env = {
    [TOKEN_ENV]: 'sekrit-token-value',
    [TOKEN_ORIGIN_ENV]: 'https://127.0.0.1:27124',
  }
  const inspection = inspectConfig(
    { mode: MODE_OBSIDIAN, obsidian: { url: 'https://127.0.0.1:27124', folder: 'AgentMemory', timeoutMs: 20_000, access: 'read' } },
    { env, legacy: null },
  )
  assert.equal(inspection.ok, true)
  assert.equal(inspection.effective.mode, MODE_OBSIDIAN)
  assert.equal(inspection.effective.obsidian.origin, 'https://127.0.0.1:27124')
  const blob = JSON.stringify(inspection)
  assert.ok(!blob.includes('sekrit-token-value'), 'inspectConfig 输出（cfg/effective）不得包含令牌')
})

test('密码绑定：可选对象缺省成 {} 时按「没有绑定」处理，不能误报成换了目标', () => {
  const materialized = readConfig({
    mode: MODE_CLOUD,
    cloud: { url: 'http://127.0.0.1:3923/dav/', username: 'u', password: 'p', passwordFor: {} },
  })
  assert.equal(materialized.cloud.passwordFor, null, '没有 url 的绑定要归零，别留 {url:""}')
  assert.equal(passwordBindingState(materialized.cloud), 'legacy', '没记地址是 legacy，不是 stale')

  const codeOf = (cloud) => {
    const inspection = inspectConfig({ mode: MODE_CLOUD, cloud }, { env: {}, legacy: null })
    return inspection.ok ? 'ok' : inspection.errors[0]?.code
  }
  const base = { url: 'http://127.0.0.1:3923/dav/', username: 'u', password: 'p' }
  assert.equal(
    codeOf({ ...base, passwordFor: { url: 'http://127.0.0.1:3923/dav/', username: 'u' } }),
    'ok',
    '绑定一致应放行',
  )
  assert.equal(
    codeOf({ ...base, passwordFor: { url: 'http://evil.example/dav/', username: 'u' } }),
    'STALE_BINDING',
    '换了地址要拦住',
  )
  assert.equal(
    codeOf({ ...base, passwordFor: {} }),
    'PASSWORD_BINDING_UNKNOWN',
    '没有绑定要提示「不知属于谁」（fail closed），而不是含糊地报换了目标',
  )
})

test('default publish uses the bundled portable driver, explicit configuration is not replaced', () => {
  const script = fileURLToPath(new URL('../skills/agentmemory-library/scripts/publish.mjs', import.meta.url))
  assert.equal(readConfig({}).publish.script, script)
  assert.equal(readConfig({ publishScript: 'explicit-script.sh' }).publish.script, 'explicit-script.sh')
})

test('public settings redact invalid active, inactive and formerly bound addresses', () => {
  const marker = 'fixture-private-marker'
  const cloud = { url: 'https://dav.invalid/vault/?key=' + marker, username: 'test', password: marker,
    passwordFor: { url: 'https://dav.invalid/old/?key=' + marker, username: 'test' } }
  for (const mode of ['cloud','local','obsidian']) {
    const inspection = inspectConfig({ mode, cloud, obsidian: { url: 'https://127.0.0.1:27124/#' + marker } }, { env: {}, legacy: null })
    const config = publicSettings(inspection)
    assert.equal(config.cloud.url, '')
    assert.equal(config.cloud.passwordSet, true)
    assert.equal(config.obsidian.url, '')
    assert.equal(JSON.stringify(config).includes(marker), false)
  }
  assert.equal(publicSettings(inspectConfig({ mode: marker }, { env: {}, legacy: null })).mode, null)
})

test('public diagnostics keep known codes/counts without handling note bodies as credentials', () => {
  const marker = 'fixture-private-marker'
  const error = { code:'CLOUD_TIMEOUT', message:marker }
  assert.deepEqual(publicError({ code:marker, message:marker }), publicError(null))
  assert.equal(publicError(error).code, 'CLOUD_TIMEOUT')
  const view = publicBackendStatus({ mode:'cloud', url:'https://dav.invalid/vault/#' + marker,
    lastError:error, warning:error, stats:{ checked:2, failed:[error] }, probe:{ ok:false, ...error } })
  assert.equal(view.stats.checked, 2)
  assert.equal(view.lastError.code, 'CLOUD_TIMEOUT')
  assert.equal(JSON.stringify(view).includes(marker), false)
  const result = publicResultMetadata({ content:marker, warning:error })
  assert.equal(result.content, marker)
  assert.notEqual(result.warning.message, marker)
})

test('local status projection preserves partial enumeration and separates access hint from tested writes', () => {
  const view = publicBackendStatus({mode:'local', partial:true, files:3, warning:'目录未能完整枚举，统计仅包含已确认的条目。',
    probe:{ ok:false, read:null, readScope:'directory-enumeration', partial:true, write:null, writeTested:false, writeAccessHint:true }})
  assert.equal(view.partial,true)
  assert.equal(view.probe.read,null)
  assert.equal(view.probe.write,null)
  assert.equal(view.probe.writeTested,false)
  assert.match(view.warning,/未能完整枚举/)
})
