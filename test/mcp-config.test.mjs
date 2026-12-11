/**
 * G9：MCP 环境配置只归一化一次。
 *
 * 之前 `configFromEnv()` 先跑了一次 `readConfig()`，`current()` 又跑一次：第二次读到的
 * 对象里已经没有 `publishScript` 了（第一次已经把它改写成 `publish.script`），于是
 * 自定义脚本路径被默认值顶掉 —— 用户配置了脚本，实际却在跑/找不到另一个路径。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { inspectConfig, resolveEffective } from '../lib/config.mjs'
import { configFromEnv, validToolArguments } from '../lib/mcp-config.mjs'

const env = (extra = {}) => ({ ...extra })

test('G9：AGENTMEMORY_PUBLISH_SCRIPT 经统一入口后仍然生效', () => {
  const raw = configFromEnv(env({ AGENTMEMORY_MODE: 'local', AGENTMEMORY_PUBLISH_SCRIPT: '/opt/custom/publish.sh' }))
  const inspection = inspectConfig(raw, { legacy: null, env: {} })
  assert.equal(inspection.ok, true, JSON.stringify(inspection.errors))
  assert.equal(inspection.cfg.publish.script, '/opt/custom/publish.sh')
  assert.equal(inspection.effective.publish.script, '/opt/custom/publish.sh')
})

test('G9：configFromEnv 只构造原始配置，不预先归一化', () => {
  const raw = configFromEnv(env({ AGENTMEMORY_PUBLISH_SCRIPT: '/opt/custom/publish.sh' }))
  assert.equal(raw.publishScript, '/opt/custom/publish.sh', '适配器必须交出原始键')
  assert.equal(raw.publish, undefined, '适配器不该提前归一化成 publish.script')
})

test('G9：没配环境变量时仍落到默认脚本（不回归）', () => {
  const inspection = inspectConfig(configFromEnv(env({})), { legacy: null, env: {} })
  assert.ok(inspection.effective.publish.script.endsWith('publish.mjs'))
  assert.ok(inspection.effective.publish.script.includes('agentmemory-library'))
})

test('G9：defaultLimit / maxReadBytes 等数值键同样只归一化一次', () => {
  const inspection = inspectConfig(
    configFromEnv(env({ AGENTMEMORY_DEFAULT_LIMIT: '25', AGENTMEMORY_MAX_READ_BYTES: '1048576' })),
    { legacy: null, env: {} },
  )
  assert.equal(inspection.cfg.defaultLimit, 25)
  assert.equal(inspection.cfg.maxReadBytes, 1048576)
  // 与 resolveEffective 一起看，确保没有第二处偷偷覆盖
  const effective = resolveEffective(inspection.cfg, { env: {}, legacy: null })
  assert.equal(effective.defaultLimit, 25)
})

test('G5：环境变量里的密码原子绑定到同一份快照的地址/账号，配置立即可用', () => {
  const raw = configFromEnv(
    env({
      AGENTMEMORY_MODE: 'cloud',
      AGENTMEMORY_CLOUD_URL: 'https://dav.example.test/dav/library',
      AGENTMEMORY_CLOUD_USERNAME: 'mcp-user',
      AGENTMEMORY_CLOUD_PASSWORD: 'env-secret',
    }),
  )
  assert.deepEqual(raw.cloud.passwordFor, {
    url: 'https://dav.example.test/dav/library',
    username: 'mcp-user',
  })
  const inspection = inspectConfig(raw, { legacy: null, env: {} })
  assert.equal(inspection.ok, true, JSON.stringify(inspection.errors))
  assert.equal(inspection.effective.cloud.passwordBinding, 'bound')
})


test('MCP descriptor validation rejects wrong types before touching any backend', () => {
  const schema = { type: 'object', additionalProperties:false, required:['s'],properties:{
    s:{type:'string',enum:['a','b']}, flag:{type:'boolean'}, n:{type:'integer',minimum:1,maximum:200}
  }}
  assert.equal(validToolArguments(schema,{s:'a',n:1,flag:false}),true)
  assert.equal(validToolArguments(schema,{s:'b',n:200}),true)
  for(const args of [null, [], {}, {s:0}, {s:'c'}, {s:'a',flag:'false'}, {s:'a',n:1.5},
    {s:'a',n:0}, {s:'a',n:201}, {s:'a',n:'1'}, {s:'a',unused:false}]) {
    assert.equal(validToolArguments(schema,args),false)
  }
})
