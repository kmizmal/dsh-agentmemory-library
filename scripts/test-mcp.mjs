#!/usr/bin/env node
/**
 * MCP 兼容层的自测：不需要任何 MCP SDK，纯 stdio 管道。
 *
 * 覆盖：
 *  1. initialize 握手（协议版本回声）
 *  2. tools/list 恰好七个工具，且工具名与 index.js 一致
 *  3. library_status 报出**本测试自建的临时根**（封闭化：绝不回落到真实库）
 *  4. 路径逃逸被拒（PATH_ESCAPES_LIBRARY / ABSOLUTE_PATH_NOT_ALLOWED）
 *  5. 未知工具 → -32602
 *  6. 写→读→删除 的临时文件往返（--write 时跑；落在临时根里，不碰真实库）
 *  7. obsidian 往返（进程内 startFakeObsidian + 显式环境变量）：
 *     七工具齐全、probe:false 后零出站、probe:true 只读探测、搜索/列表/读取
 *     读回内容与 version、路径逃逸错误包装、library_write 拒写且 0 PUT、
 *     library_publish 返回 PUBLISH_OBSIDIAN_UNSUPPORTED
 *  8. obsidian 写链路（第二个会话，access=create + 独占写声明）：缺省 mode 走
 *     create 语义（版本白名单闸 → OBSIDIAN_WRITE_NOT_VERIFIED）、mode=overwrite
 *     走更新闸拒绝（OBSIDIAN_UPDATE_NOT_PERMITTED），两者 PUT===0 —— 验证入口
 *     对 obsidian 透传 args.mode、以及「声明存在但版本未实证 → 创建保持关闭」
 *     的生产默认姿态
 *
 * 封闭化：每个子进程启动前，env 先**删除全部 AGENTMEMORY_*** 键（真实库根 /
 * 云端 / Obsidian 凭据都不许进来），再显式给本测试要的键。local 阶段给
 * AGENTMEMORY_MODE=local + 临时根（local.root 与旧兼容字段双保险）；obsidian
 * 阶段给 AGENTMEMORY_MODE=obsidian + 进程内伪服务的原点/目录/令牌成对 +
 * AGENTMEMORY_OBSIDIAN_ALLOW_HTTP=1（伪服务是明文 HTTP 回环）。
 *
 * 用法：
 *   node scripts/test-mcp.mjs           # 只读检查
 *   node scripts/test-mcp.mjs --write    # 额外跑一次写+删的往返
 */
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { dirname, join, resolve } from 'node:path'
import os from 'node:os'
import { startFakeObsidian } from '../test/fixtures/obsidian.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const server = join(here, '..', 'mcp', 'server.mjs')
if (process.argv.includes('--smoke')) {
  const { smoke } = await import('../test/package-mcp-smoke.mjs')
  await smoke(process.env.AML_TEST_PACKAGE_ROOT || resolve(here,'..'))
  process.exit(0)
}
const doWrite = process.argv.includes('--write')

const EXPECTED = [
  'library_search',
  'library_list',
  'library_read',
  'library_write',
  'library_replace',
  'library_publish',
  'library_status',
]

// ── 封闭化：临时根 + 测试夹具（2-3 个带 frontmatter 的小 .md）──────────────
const tmpRoot = mkdtempSync(join(os.tmpdir(), 'aml-mcp-'))
const doc = (fm, body) => `---\n${fm}\n---\n${body}`
mkdirSync(join(tmpRoot, '主题'), { recursive: true })
writeFileSync(join(tmpRoot, '00 总览.md'), doc('summary: 库首页\ndate: 2026-11-28', '# 总览\n\nstdio 自测临时根'))
writeFileSync(join(tmpRoot, '主题', '检索标记.md'), doc('summary: 自测文档\ntags: [selftest]', '# 检索标记\n\n临时根独有标记 mcp-selftest'))

/**
 * 启动一个被封闭化的 MCP 子进程会话：先清洗继承的全部 AGENTMEMORY_*（真实
 * 库根 / 云端 / Obsidian 凭据都不许过继），再显式覆盖本阶段要的键。
 */
const makeSession = (envOverrides) => {
  const childEnv = { ...process.env }
  for (const key of Object.keys(childEnv)) {
    if (key.startsWith('AGENTMEMORY_')) delete childEnv[key]
  }
  Object.assign(childEnv, { HOME: tmpRoot, USERPROFILE: tmpRoot, DSH_HOME:tmpRoot, DSH_AGENTS_HOME:tmpRoot }, envOverrides)
  const child = spawn(process.execPath, [server], { stdio: ['pipe', 'pipe', 'pipe'], env: childEnv })
  child.stderr.on('data', (b) => process.stderr.write(`[server] ${b}`))

  let nextId = 1
  const pending = new Map()
  createInterface({ input: child.stdout }).on('line', (line) => {
    const msg = JSON.parse(line)
    const settle = pending.get(msg.id)
    if (settle) {
      pending.delete(msg.id)
      settle(msg)
    }
  })
  const rpc = (method, params) =>
    new Promise((resolve, reject) => {
      const id = nextId++
      const deadline = setTimeout(() => { pending.delete(id); reject(new Error('timeout '+method)) }, 30_000)
      pending.set(id, msg => { clearTimeout(deadline); resolve(msg) })
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    })
  return {
    child,
    rpc,
    close: () => {
      child.stdin.end()
      child.kill()
    },
  }
}

let failures = 0
const check = (name, ok, detail = '') => {
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`)
  if (!ok) failures += 1
}

/** initialize 握手 + tools/list 恰好七个工具（两种模式共用）。 */
const handshake = async (session, label) => {
  const init = await session.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'self-test', version: '1' } })
  check(`${label}: initialize 握手`, init.result?.protocolVersion === '2025-06-18', init.result?.protocolVersion)
  session.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`)
  const list = await session.rpc('tools/list', {})
  const names = (list.result?.tools ?? []).map((t) => t.name)
  check(`${label}: 七个工具齐全`, EXPECTED.every((n) => names.includes(n)) && names.length === 7, names.join(','))
}

/** structuredContent 或（失败时的）content 文本，供错误码断言。 */
const payloadOf = (reply) => reply.result?.structuredContent ?? reply.result?.content?.[0]?.text ?? ''

try {
  // ── 阶段一：local（临时根，行为与历史版本一致）────────────────────────────
  const local = makeSession({
    AGENTMEMORY_MODE: 'local',
    AGENTMEMORY_LOCAL_ROOT: tmpRoot,
    AGENTMEMORY_ROOT: tmpRoot,
  })
  try {
    await handshake(local, 'local')

    const status = await local.rpc('tools/call', { name: 'library_status', arguments: {} })
    const sc = status.result?.structuredContent ?? {}
    check(
      'library_status 报出临时根（不回落真实库）',
      sc.ok === true && resolve(String(sc.root ?? '')) === resolve(tmpRoot) && Number(sc.markdownFiles) >= 2,
      `${sc.mode} ${sc.root} (${sc.markdownFiles} md)`,
    )

    const escape = await local.rpc('tools/call', { name: 'library_read', arguments: { path: '../../etc/passwd' } })
    check('相对路径逃逸被拒', escape.result?.isError === true && /PATH_ESCAPES_LIBRARY/.test(escape.result?.content?.[0]?.text ?? ''), 'PATH_ESCAPES_LIBRARY')

    const absolute = await local.rpc('tools/call', { name: 'library_read', arguments: { path: '/etc/passwd' } })
    check('绝对路径被拒', absolute.result?.isError === true && /ABSOLUTE_PATH_NOT_ALLOWED/.test(absolute.result?.content?.[0]?.text ?? ''), 'ABSOLUTE_PATH_NOT_ALLOWED')

    const unknown = await local.rpc('tools/call', { name: 'nope', arguments: {} })
    check('未知工具 → -32602', unknown.error?.code === -32602)

    if (doWrite) {
      const p = `技能备份/_mcp-selftest-${Date.now()}.md`
      const w = await local.rpc('tools/call', { name: 'library_write', arguments: { path: p, content: '---\ndate: 2026-11-28\n---\n\nself-test\n', mode: 'create' } })
      check('library_write 落盘', w.result?.structuredContent?.changed === true, w.result?.structuredContent?.path)
      const r = await local.rpc('tools/call', { name: 'library_read', arguments: { path: p } })
      check('library_read 读回', (r.result?.structuredContent?.content ?? '').includes('self-test'))
      const rm = await local.rpc('tools/call', { name: 'library_replace', arguments: { path: p, oldString: 'self-test', newString: 'self-test-2' } })
      check('library_replace 生效', rm.result?.structuredContent?.changed === true)
      // 清理：用 node:fs 直接删（协议面没有 delete 工具，避免与插件语义脱节）
      const { rm: rmFile } = await import('node:fs/promises')
      await rmFile(join(sc.root, p))
      console.log(`  (已清理 ${p})`)
    }
  } finally {
    local.close()
  }

  // ── 阶段二：obsidian 往返（进程内伪服务，显式成对令牌，0 真实凭据）────────
  const TOKEN = 'mcp-selftest-token'
  const FOLDER = 'AgentMemory'
  const fx = await startFakeObsidian({
    token: TOKEN,
    folder: FOLDER,
    files: new Map([
      [`${FOLDER}/总览.md`, doc('summary: vault 总览', '# 总览\n\nobsidian 自测伪库')],
      [`${FOLDER}/主题/a.md`, doc('summary: obsidian 自测文档\ntags: [selftest]', '# A\n\nobsidian 独有标记 mcp-obsidian-selftest')],
    ]),
  })
  const obsidian = makeSession({
    AGENTMEMORY_MODE: 'obsidian',
    AGENTMEMORY_OBSIDIAN_URL: fx.origin,
    AGENTMEMORY_OBSIDIAN_FOLDER: FOLDER,
    AGENTMEMORY_OBSIDIAN_TOKEN: TOKEN,
    AGENTMEMORY_OBSIDIAN_TOKEN_ORIGIN: fx.origin,
    AGENTMEMORY_OBSIDIAN_ALLOW_HTTP: '1',
  })
  try {
    await handshake(obsidian, 'obsidian')

    // probe:false：恒零出站（伪服务必须收到 0 个请求），状态带写能力分层
    const beforeProbe = fx.state.requests.length
    const status = await obsidian.rpc('tools/call', { name: 'library_status', arguments: {} })
    const st = status.result?.structuredContent ?? {}
    check(
      'obsidian library_status（probe:false）零出站且带 writeCapability',
      st.ok === true && st.mode === 'obsidian' && st.url === fx.origin && st.folder === FOLDER &&
        st.writeCapability && st.writeCapability.verified === false && fx.state.requests.length === beforeProbe,
      `requests=${fx.state.requests.length}`,
    )

    // probe:true：只读探测（getStatus + 目录列举，各一次；无 PUT）
    const probed = await obsidian.rpc('tools/call', { name: 'library_status', arguments: { probe: true } })
    const pr = probed.result?.structuredContent ?? {}
    check(
      'obsidian library_status（probe:true）只读探测成功',
      pr.ok === true && pr.probe?.ok === true && pr.probe?.versions === '5.6.0' && pr.probe?.write === null,
      `latency=${pr.probe?.latencyMs}ms`,
    )
    check('obsidian 探测只发 GET', fx.state.requests.every((r) => r.method === 'GET'), `putCount=${fx.state.putCount}`)

    const search = await obsidian.rpc('tools/call', { name: 'library_search', arguments: { query: 'mcp-obsidian-selftest' } })
    const se = search.result?.structuredContent ?? {}
    check(
      'obsidian library_search 读回内容',
      se.ok === true && se.total === 1 && String(se.hits?.[0]?.path ?? '') === '主题/a.md',
      `total=${se.total}`,
    )

    const list = await obsidian.rpc('tools/call', { name: 'library_list', arguments: { dir: '主题' } })
    const li = list.result?.structuredContent ?? {}
    check(
      'obsidian library_list 列出子目录笔记',
      li.ok === true && (li.entries ?? []).some((e) => e.path === '主题/a.md' && e.kind === 'file'),
      `entries=${(li.entries ?? []).length}`,
    )

    const read = await obsidian.rpc('tools/call', { name: 'library_read', arguments: { path: '主题/a.md' } })
    const re = read.result?.structuredContent ?? {}
    check(
      'obsidian library_read 读回正文与工具 version',
      re.ok === true && String(re.content ?? '').includes('mcp-obsidian-selftest') && typeof re.version === 'string' && re.version.length > 0,
      `version=${re.version ? '有' : '无'}`,
    )

    // 路径逃逸：错误必须是结构化包装（isError + 稳定契约码），不是崩溃
    const dirEscape = await obsidian.rpc('tools/call', { name: 'library_list', arguments: { dir: '../逃逸' } })
    check(
      'obsidian 路径逃逸错误包装（OBSIDIAN_BAD_PATH）',
      dirEscape.result?.isError === true && /OBSIDIAN_BAD_PATH/.test(dirEscape.result?.content?.[0]?.text ?? ''),
      'OBSIDIAN_BAD_PATH',
    )
    const readEscape = await obsidian.rpc('tools/call', { name: 'library_read', arguments: { path: '../etc/passwd' } })
    const reEscape = readEscape.result?.isError === true && /FILE_NOT_FOUND|OBSIDIAN_BAD_PATH/.test(readEscape.result?.content?.[0]?.text ?? '')
    check(
      'obsidian 读取路径逃逸不返回外部内容',
      reEscape && !String(readEscape.result?.content?.[0]?.text ?? '').includes('root:'),
      'FILE_NOT_FOUND',
    )

    const write = await obsidian.rpc('tools/call', { name: 'library_write', arguments: { path: '主题/新.md', content: '# x' } })
    const wr = write.result?.structuredContent ?? String(write.result?.content?.[0]?.text ?? '')
    const wrCode = typeof wr === 'string' ? wr : JSON.stringify(wr)
    check(
      'obsidian library_write 拒写（OBSIDIAN_WRITE_FORBIDDEN）且 0 PUT',
      write.result?.isError === true && /OBSIDIAN_WRITE_FORBIDDEN/.test(wrCode) && fx.state.putCount === 0,
      `putCount=${fx.state.putCount}`,
    )

    const publish = await obsidian.rpc('tools/call', { name: 'library_publish', arguments: {} })
    const pu = publish.result?.structuredContent ?? String(publish.result?.content?.[0]?.text ?? '')
    const puCode = typeof pu === 'string' ? pu : JSON.stringify(pu)
    check(
      'obsidian library_publish 返回 PUBLISH_OBSIDIAN_UNSUPPORTED',
      /PUBLISH_OBSIDIAN_UNSUPPORTED/.test(puCode) && !/PUBLISH_CLOUD_UNSUPPORTED/.test(puCode),
      'PUBLISH_OBSIDIAN_UNSUPPORTED',
    )
  } finally {
    obsidian.close()
    await fx.close()
  }

  // ── 阶段三：obsidian 写链路（access=create + 独占声明）——mode 透传与生产默认姿态 ──
  // 第二个伪服务实例（putCount 独立计数）。生产默认姿态收口：独占写声明**存在**，
  // 但上游版本未实证（生产白名单为空）→ 创建保持关闭；同时验证两个入口不再在
  // 调 backend.write 前吃掉 obsidian 的 mode 语义（缺省 mode 原样透传，闸门由后端决定）。
  const fx2 = await startFakeObsidian({
    token: TOKEN,
    folder: FOLDER,
    files: new Map([[`${FOLDER}/主题/a.md`, doc('summary: 占位笔记', '# A')]]),
  })
  const obsidianCreate = makeSession({
    AGENTMEMORY_MODE: 'obsidian',
    AGENTMEMORY_OBSIDIAN_URL: fx2.origin,
    AGENTMEMORY_OBSIDIAN_FOLDER: FOLDER,
    AGENTMEMORY_OBSIDIAN_TOKEN: TOKEN,
    AGENTMEMORY_OBSIDIAN_TOKEN_ORIGIN: fx2.origin,
    AGENTMEMORY_OBSIDIAN_ALLOW_HTTP: '1',
    AGENTMEMORY_OBSIDIAN_ACCESS: 'create',
    AGENTMEMORY_OBSIDIAN_EXCLUSIVE_WRITE_SCOPE: JSON.stringify({ origin: fx2.origin, folder: FOLDER }),
  })
  try {
    await handshake(obsidianCreate, 'obsidian-create')

    // 缺省 mode：证明 create 语义穿过入口到达后端（旧实现会补成 overwrite →
    // 误报 OBSIDIAN_UPDATE_NOT_PERMITTED）。过闸 1–3 后到达版本白名单闸，
    // 生产白名单为空 → OBSIDIAN_WRITE_NOT_VERIFIED，且从未变成 PUT。
    const createAttempt = await obsidianCreate.rpc('tools/call', {
      name: 'library_write',
      arguments: { path: '主题/新.md', content: '# 未实证' },
    })
    const caText = String(createAttempt.result?.content?.[0]?.text ?? JSON.stringify(createAttempt.result?.structuredContent ?? ''))
    check(
      'obsidian-create 缺省 mode 走 create 语义（版本未实证 → OBSIDIAN_WRITE_NOT_VERIFIED）',
      createAttempt.result?.isError === true && /OBSIDIAN_WRITE_NOT_VERIFIED/.test(caText) && fx2.state.putCount === 0,
      `putCount=${fx2.state.putCount}`,
    )

    // 显式 mode:'overwrite'：更新闸拒绝（OBSIDIAN_UPDATE_NOT_PERMITTED），PUT===0
    const beforeOverwrite = fx2.state.requests.length
    const overwriteAttempt = await obsidianCreate.rpc('tools/call', {
      name: 'library_write',
      arguments: { path: '主题/新.md', content: '# 更新', mode: 'overwrite' },
    })
    const oaText = String(overwriteAttempt.result?.content?.[0]?.text ?? JSON.stringify(overwriteAttempt.result?.structuredContent ?? ''))
    check(
      'obsidian-create mode=overwrite 拒绝（OBSIDIAN_UPDATE_NOT_PERMITTED）且 PUT===0',
      overwriteAttempt.result?.isError === true && /OBSIDIAN_UPDATE_NOT_PERMITTED/.test(oaText) && fx2.state.putCount === 0,
      `putCount=${fx2.state.putCount}`,
    )
    // overwrite 在闸 3（mode）就拒绝，连闸 4 的 getStatus 都不发：闸序正确
    check(
      'obsidian-create overwrite 在版本白名单闸之前拦截（零新增请求）',
      fx2.state.requests.length === beforeOverwrite,
      `requests=${fx2.state.requests.length}`,
    )
  } finally {
    obsidianCreate.close()
    await fx2.close()
  }
} catch (e) {
  check('自测异常', false, String(e?.message ?? e))
} finally {
  rmSync(tmpRoot, { recursive: true, force: true })
  console.log(failures === 0 ? '\n全部通过' : `\n${failures} 项失败`)
  process.exit(failures === 0 ? 0 : 1)
}
