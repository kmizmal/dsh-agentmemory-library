/**
 * MCP 环境变量 → 原始配置对象的适配器（lib 侧，不启动任何进程）。
 *
 * 单独成模块的理由有二：
 * 1. **正确性（G9）**：这里**只构造原始配置**，不做归一化。`readConfig()` 会把
 *    `publishScript` 改写成 `publish.script`；若这里先跑一遍，后面的统一入口
 *    `inspectConfig()` 就读不到原始键，自定义发布脚本会被默认值悄悄顶掉。
 * 2. **可测性**：`mcp/server.mjs` 在模块加载时就会 `createInterface` 监听 stdin
 *    （MCP 的 stdio 传输），把它 import 进测试会让测试进程永不退出。适配器
 *    不含任何副作用，放进 lib 才能被单元测试直接引用。
 */

/**
 * 从环境变量拼出与插件同形的配置对象。
 * @param {NodeJS.ProcessEnv|Record<string, string|undefined>} env
 */
export function configFromEnv(env = process.env) {
  const pick = (key) => (env[key] ?? '').trim()
  const mode = pick('AGENTMEMORY_MODE') || 'local'
  const cloudUrl = pick('AGENTMEMORY_CLOUD_URL')
  const cloudUser = pick('AGENTMEMORY_CLOUD_USERNAME')
  const cloudPassword = env.AGENTMEMORY_CLOUD_PASSWORD ?? ''
  return {
    mode,
    // 兼容字段：AGENTMEMORY_ROOT 与插件里 local.root 的关系一致（local.root 优先）
    root: pick('AGENTMEMORY_ROOT'),
    local: { root: pick('AGENTMEMORY_LOCAL_ROOT') },
    cloud: {
      url: cloudUrl,
      username: cloudUser,
      password: cloudPassword,
      // 三个值来自同一次启动环境的同一份快照 ⇒ 天然是同一个目标，可以原子地声明绑定。
      // （用户改环境变量后重启即重新绑定；不会把旧密码发给新地址。）
      passwordFor: cloudPassword ? { url: cloudUrl, username: cloudUser } : null,
      cacheDir: pick('AGENTMEMORY_CLOUD_CACHE_DIR'),
      refreshTtlMs: Number(pick('AGENTMEMORY_CLOUD_REFRESH_TTL_MS') || 60_000),
      timeoutMs: Number(pick('AGENTMEMORY_CLOUD_TIMEOUT_MS') || 20_000),
      retries: Number(pick('AGENTMEMORY_CLOUD_RETRIES') || 2),
      insecureTls: pick('AGENTMEMORY_CLOUD_INSECURE_TLS') === '1',
    },
    // Obsidian 只收四个公开字段；令牌/绑定原点不进 config —— 后端构造时经
    // resolveObsidianConfig 从启动环境自取（成对校验 + 原点绑定在那里做）。
    obsidian: {
      url: pick('AGENTMEMORY_OBSIDIAN_URL'),
      folder: pick('AGENTMEMORY_OBSIDIAN_FOLDER'),
      timeoutMs: Number(pick('AGENTMEMORY_OBSIDIAN_TIMEOUT_MS') || 20_000),
      access: pick('AGENTMEMORY_OBSIDIAN_ACCESS') || 'read',
    },
    publishScript: pick('AGENTMEMORY_PUBLISH_SCRIPT') || undefined,
    defaultLimit: Number(pick('AGENTMEMORY_DEFAULT_LIMIT') || 10),
    maxReadBytes: Number(pick('AGENTMEMORY_MAX_READ_BYTES') || 524_288),
  }
}


/** Pure validator for the descriptors advertised by the seven stdio tools.
 * The language is deliberately small; reject unknown schema types rather than coercing input.
 * Values are never logged or copied into the protocol error.
 */
export function validToolArguments(schema, args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return false
  if (!(schema.required ?? []).every((key) => Object.hasOwn(args, key))) return false
  return Object.entries(args).every(([key, value]) => {
    if (!Object.hasOwn(schema.properties, key)) return schema.additionalProperties === true
    const field = schema.properties[key]
    switch (field.type) {
      case 'boolean': if (typeof value !== 'boolean') return false; break
      case 'string': if (typeof value !== 'string') return false; break
      case 'integer':
        if (!Number.isSafeInteger(value) || value < (field.minimum ?? -Infinity) || value > (field.maximum ?? Infinity)) return false
        break
      default: return false
    }
    return !field.enum || field.enum.includes(value)
  })
}
