import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createObsidianCredentials } from '../lib/obsidian-credentials.mjs'
import { resolveObsidianConfig, TOKEN_ENV, TOKEN_ORIGIN_ENV } from '../lib/obsidian-config.mjs'

const origin = 'https://127.0.0.1:443'
const saved = { token: 'stored-test-key-123', origin }
const envToken = 'environment-test-key-456'
const input = { url: origin, folder: 'AgentMemory', timeoutMs: 20000, access: 'read' }
const environment = { [TOKEN_ENV]: envToken, [TOKEN_ORIGIN_ENV]: 'https://127.0.0.1' }
const safeError = (code, secret) => (error) => error.code === code && !String(error).includes(secret)

function memoryStore() {
  const records = new Map()
  return {
    async readRecord(key) { return records.get(key) },
    async describeRecord(key) { return { configured: records.has(key), writable: true } },
    async modifyRecord(key, update) { records.set(key, await update(records.get(key))) },
    async deleteRecord(key) { records.delete(key) },
  }
}

test('paired store writes and clears independently of the active environment', async () => {
  const store = memoryStore()
  const credentials = createObsidianCredentials({ getStore: () => store, env: environment })
  await credentials.save({ ...saved, origin: 'https://127.0.0.1' })
  assert.deepEqual(await credentials.readSettings(), saved)
  const view = await credentials.view()
  assert.deepEqual(view, {
    source: 'environment', environment: 'valid', settings: 'stored', origin,
    savedOrigin: origin, writable: true,
  })
  assert.ok(!JSON.stringify(view).includes(saved.token) && !JSON.stringify(view).includes(envToken))
  assert.equal(resolveObsidianConfig(input, environment, await credentials.readSettings()).token, envToken)
  await credentials.clear()
  assert.equal(await credentials.readSettings(), null)
  assert.equal((await credentials.view()).source, 'environment')
  assert.equal((await credentials.view()).settings, 'missing')
})

test('page pair is used only when the environment provides neither field', () => {
  const noEnv = { [TOKEN_ENV]: '', [TOKEN_ORIGIN_ENV]: '' }
  assert.equal(resolveObsidianConfig(input, noEnv, saved).token, saved.token)
  assert.equal(resolveObsidianConfig(input, noEnv, saved).credentialSource, 'settings')
  for (const env of [{ [TOKEN_ENV]: envToken }, { [TOKEN_ORIGIN_ENV]: origin }]) {
    assert.throws(() => resolveObsidianConfig(input, env, saved), safeError('OBSIDIAN_TOKEN_MISSING', envToken))
  }
  assert.throws(
    () => resolveObsidianConfig(input, { ...environment, [TOKEN_ORIGIN_ENV]: 'https://127.0.0.1:27124' }, saved),
    safeError('OBSIDIAN_ORIGIN_MISMATCH', envToken),
  )
})

test('a defective environment override is visible but never selects settings', async () => {
  const store = memoryStore()
  const invalidEnv = { ...environment, [TOKEN_ENV]: ` ${envToken}\r\n` }
  const credentials = createObsidianCredentials({ getStore: () => store, env: invalidEnv })
  await credentials.save(saved)
  assert.throws(() => resolveObsidianConfig(input, invalidEnv, saved), safeError('OBSIDIAN_CREDENTIAL_INVALID', envToken))
  const view = await credentials.view()
  assert.equal(view.environment, 'invalid')
  assert.equal(view.source, null)
  assert.equal(view.settings, 'stored')
  assert.ok(!JSON.stringify(view).includes(envToken))
})

test('unsupported stores do not stop env-only use or accept a page save', async () => {
  const credentials = createObsidianCredentials({ getStore: () => undefined, env: environment })
  assert.equal(await credentials.readSettings(), null)
  assert.equal((await credentials.view()).source, 'environment')
  assert.equal((await credentials.view()).writable, false)
  await assert.rejects(credentials.save(saved), safeError('OBSIDIAN_CREDENTIAL_STORE_UNAVAILABLE', saved.token))
})

test('provider exceptions and malformed records do not leak credential data', async () => {
  const malfunction = async () => { throw new Error(saved.token) }
  const credentials = createObsidianCredentials({
    getStore: () => ({ readRecord: malfunction, describeRecord: malfunction, modifyRecord: malfunction, deleteRecord: malfunction }),
    env: {},
  })
  assert.equal((await credentials.view()).settings, 'unavailable')
  await assert.rejects(credentials.readSettings(), safeError('OBSIDIAN_CREDENTIAL_STORE_UNAVAILABLE', saved.token))
  await assert.rejects(credentials.save(saved), safeError('OBSIDIAN_CREDENTIAL_STORE_UNAVAILABLE', saved.token))
  const malformed = createObsidianCredentials({ getStore: () => ({ readRecord: async () => ({ kind: 'grant', payload: { token: saved.token } }) }), env: {} })
  assert.equal((await malformed.view()).settings, 'invalid')
  await assert.rejects(malformed.readSettings(), safeError('OBSIDIAN_CREDENTIAL_INVALID', saved.token))
})

test('credentials reject whitespace and userinfo rather than returning unvalidated metadata', async () => {
  const store = memoryStore()
  const credentials = createObsidianCredentials({ getStore: () => store, env: {} })
  await assert.rejects(credentials.save({ token: `Bearer ${saved.token}`, origin }), safeError('OBSIDIAN_CREDENTIAL_INVALID', saved.token))
  await assert.rejects(credentials.save({ token: saved.token, origin: `https://${saved.token}@127.0.0.1` }), (error) => !String(error).includes(saved.token))
  assert.equal((await credentials.view()).settings, 'missing')
})
