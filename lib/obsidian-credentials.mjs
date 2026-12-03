import { LibraryError } from './paths.mjs'
import {
  ALLOW_HTTP_ENV, environmentObsidianCredential, resolveObsidianConfig, validateObsidianCredentialPair,
} from './obsidian-config.mjs'

// DSH credentials 的 record key 是 <owner>/<id>；不依赖可选的宿主包。
const KEY = 'dsh-agentmemory-library/obsidian-local-rest-api'
const unavailable = () => new LibraryError('OBSIDIAN_CREDENTIAL_STORE_UNAVAILABLE', 'DSH 凭据存储不可用或不可写；仍可通过启动环境配置 Obsidian')
const invalidRecord = () => new LibraryError('OBSIDIAN_CREDENTIAL_INVALID', '配置页保存的 Obsidian 凭据无效；请重新保存完整的 API Key 和绑定原点')

/** 宿主凭据入口。读取与修改使用 DSH 的独立记录，不经过普通插件配置。 */
export function createObsidianCredentials({ getStore = () => null, env = process.env } = {}) {
  const options = () => ({ allowHttp: env?.[ALLOW_HTTP_ENV] === '1' })
  const storeOf = () => {
    try {
      const store = getStore()
      return typeof store?.readRecord === 'function' ? store : null
    } catch {
      throw unavailable()
    }
  }

  const readRecord = async (store) => {
    try {
      return await store.readRecord(KEY)
    } catch {
      throw unavailable()
    }
  }

  const decode = (record) => {
    if (record === undefined) return null
    if (record?.kind !== 'grant' || !record.payload || typeof record.payload !== 'object') throw invalidRecord()
    try {
      return validateObsidianCredentialPair(record.payload, options())
    } catch {
      throw invalidRecord()
    }
  }

  const writable = async (store) => {
    if (typeof store?.modifyRecord !== 'function' || typeof store.deleteRecord !== 'function' || typeof store.describeRecord !== 'function') return false
    try {
      return (await store.describeRecord(KEY))?.writable === true
    } catch {
      throw unavailable()
    }
  }

  const readSettings = async () => {
    const store = storeOf()
    return store ? decode(await readRecord(store)) : null
  }

  const view = async () => {
    let environment = 'absent'
    let envOrigin = null
    try {
      const active = environmentObsidianCredential(env)
      if (active) {
        environment = 'valid'
        envOrigin = active.origin
      }
    } catch {
      environment = 'invalid'
    }

    let settings = 'unavailable'
    let savedOrigin = null
    let canWrite = false
    try {
      const store = storeOf()
      if (store) {
        const raw = await readRecord(store)
        try {
          const pair = decode(raw)
          settings = pair ? 'stored' : 'missing'
          savedOrigin = pair?.origin ?? null
        } catch {
          settings = 'invalid'
        }
        canWrite = await writable(store).catch(() => false)
      }
    } catch {
      // 不回显 provider 的日志或错误内容，可能包含凭据。
    }
    const source = environment === 'valid' ? 'environment' : environment === 'absent' && settings === 'stored' ? 'settings' : null
    return { source, environment, settings, origin: source === 'environment' ? envOrigin : source === 'settings' ? savedOrigin : null, savedOrigin, writable: canWrite }
  }

  return {
    readSettings,
    view,
    async save(input) {
      const pair = validateObsidianCredentialPair(input, options())
      const store = storeOf()
      if (!(await writable(store))) throw unavailable()
      try {
        await store.modifyRecord(KEY, () => ({ kind: 'grant', payload: pair }))
      } catch {
        throw unavailable()
      }
    },
    async clear() {
      const store = storeOf()
      if (!(await writable(store))) throw unavailable()
      try {
        await store.deleteRecord(KEY)
      } catch {
        throw unavailable()
      }
    },
  }
}

/** 同一入口供 DSH 运行态与试连使用：环境有值即不读取凭据库。 */
export async function resolveObsidianForDsh(config, credentials, env = process.env) {
  const envPair = environmentObsidianCredential(env)
  const settingsPair = envPair ? null : await credentials?.readSettings()
  return resolveObsidianConfig(config, env, settingsPair)
}
