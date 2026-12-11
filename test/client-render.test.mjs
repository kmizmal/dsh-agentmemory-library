/**
 * 设置页面板的**真实渲染**测试（jsdom + React 19）。
 *
 * 为什么值得：设置页是这次改造的主要交付面，而它只有重启宿主后才会出现在 GUI 里。
 * 这里用假 `configForms` + 假 `fetch` 把「模式切换 → 条件字段 → 校验 → 保存 →
 * 测试连接 → 状态卡」整条交互跑一遍，避免"面板写错但没人发现"。
 *
 * 依赖是**可选**的（test/vendor/react-runtime 下 npm 装的 react/react-dom + 本机 jsdom），
 * 缺了就跳过，不让整套测试变红。
 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { test } from 'node:test'
import { inspectConfig } from '../lib/config.mjs'

const here = import.meta.dirname
const vendorPkg = join(here, 'vendor', 'react-runtime', 'package.json')

let JSDOM = null
let React = null
let createRoot = null
let act = null
let sharedDom = null

try {
  ;({ JSDOM } = await import('jsdom'))
  if (JSDOM) {
    // react-dom 在 import 时就会探测 window/document（canUseDOM），所以必须在
    // require 之前把 jsdom 挂到全局，并且整个文件共用同一个 window。
    sharedDom = new JSDOM('<!doctype html><html><head></head><body></body></html>', {
      runScripts: 'outside-only',
      url: 'http://127.0.0.1:3080/',
    })
    globalThis.window = sharedDom.window
    globalThis.document = sharedDom.window.document
    try {
      Object.defineProperty(globalThis, 'navigator', { value: sharedDom.window.navigator, configurable: true })
    } catch {
      /* Node 自带 navigator，改不动就算了 */
    }
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    let requireVendor = createRequire(import.meta.url)
    try { requireVendor.resolve('react'); requireVendor.resolve('react-dom/client') } catch { if (existsSync(vendorPkg)) requireVendor = createRequire(vendorPkg) }
    React = requireVendor('react')
    ;({ createRoot } = requireVendor('react-dom/client'))
    act = React.act
  }
} catch {
  React = null
}
const enabled = Boolean(JSDOM && React && createRoot && act && sharedDom)
if (!enabled && process.env.REQUIRE_RENDER_TESTS === '1') throw Error('设置页验收需要 jsdom、react 和 react-dom；请安装项目测试依赖')
const it = (name, fn) => (enabled ? test(name, fn) : test(name, { skip: '需要 jsdom + test/vendor/react-runtime' }, fn))

const source = readFileSync(join(here, '..', 'client.js'), 'utf8')

function setup({ status = null, testResult = null, credentialResponse = null } = {}) {
  const dom = sharedDom
  const win = dom.window
  win.document.body.innerHTML = '<div id="root"></div>'
  const calls = { fetch: [], mutate: [] }

  win.__ModuleLoader__ = { load: (spec) => (calls.registration = spec) }
  win.fetch = async (url, init) => {
    const path = String(url)
    calls.fetch.push({ path, init })
    let body = { ok: true }
    if (path.startsWith('/api/agentmemory-library/status')) {
      body = status ?? {
        ok: true,
        mode: 'local',
        config: { mode: 'local', local: { configured: '/tmp/lib', effectiveRoot: '/tmp/lib', source: 'local.root' }, cloud: { passwordSet: false } },
        status: { mode: 'local', root: '/tmp/lib', files: 3, markdownFiles: 3, publish: { supported: true } },
      }
    } else if (path.startsWith('/api/agentmemory-library/obsidian-credentials')) {
      body = credentialResponse ? await credentialResponse(path, init) : { ok: true, source: null, environment: 'absent', settings: 'missing', writable: true }
    } else if (path.endsWith('/validate-obsidian')) {
      const draft = JSON.parse(init.body)
      const publicView = status?.config ?? {}
      const overrides = Object.keys(publicView.obsidianEnvironment ?? {}).map((key) => [key, publicView.obsidian[key]])
      const result = inspectConfig({ ...draft, obsidian: { ...draft.obsidian, ...Object.fromEntries(overrides) } }, { env: {}, legacy: null })
      body = { ok: result.ok, errors: result.errors }
    } else if (path.startsWith('/api/agentmemory-library/test')) {
      body = testResult ?? { ok: true, mode: 'cloud', read: true, write: true, latencyMs: 12 }
    } else if (path.startsWith('/api/agentmemory-library/legacy')) {
      body = { ok: true, found: false, message: '没有找到旧配置' }
    } else if (path.startsWith('/api/agentmemory-library/refresh')) {
      body = { ok: true, mode: 'local', message: '本地模式无需刷新（读的就是磁盘）' }
    }
    return { ok: true, status: 200, json: async () => body }
  }

  win.eval(source)
  assert.ok(calls.registration, 'client.js 没有自注册')

  const mod = calls.registration.factory((name) => {
    if (name === 'react') return React
    throw new Error(`unexpected require: ${name}`)
  })

  // 可控的 configForms 替身：state 由测试改，mutate 记录 ops 并更新 state
  const formState = {
    status: 'ready',
    value: { mode: 'local', local: { root: '/tmp/lib' }, cloud: {} },
    revision: 1,
    writable: true,
    base: undefined,
    user: undefined,
  }
  const listeners = new Set()
  const form = {
    getSnapshot: () => formState,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    mutate: async (ops, revision) => {
      calls.mutate.push({ ops, revision })
      // 模拟宿主：把 set 操作写进 value，revision +1，通知订阅者
      const next = JSON.parse(JSON.stringify(formState.value))
      for (const op of ops) {
        if (op.op !== 'set') continue
        let node = next
        for (const key of op.path.slice(0, -1)) node = node[key] ??= {}
        node[op.path[op.path.length - 1]] = op.value
      }
      formState.value = next
      formState.revision += 1
      for (const listener of listeners) listener()
      return true
    },
  }

  const slots = {
    injected: [],
    specs: [],
    components: [],
    inject(name, callback) {
      this.injected.push(name)
      this.dispose = callback()
    },
    register(spec, component) {
      this.specs.push(spec)
      this.components.push(component)
      return () => {}
    },
  }
  const ctx = {
    slots,
    configForms: { get: (ns) => (ns === 'agentmemory-library' ? form : null) },
    get: (name) => (name === 'slots' ? slots : undefined),
    effect: (fn) => fn(),
  }
  mod.apply(ctx)
  const notify = () => {
    formState.revision += 1
    for (const listener of listeners) listener()
  }
  return { dom, win, ctx, slots, calls, formState, form, mod, notify }
}

const flush = async () => {
  await act(async () => {
    // 保存链路现在是「本地校验 → 宿主校验（fetch）→ form.mutate（async）→ setState」，
    // 只等两轮微任务不够；这里多排几轮，仍然不引入真实定时器。
    for (let i = 0; i < 12; i += 1) await Promise.resolve()
  })
}

const click = async (win, element) => {
  await act(async () => {
    element.dispatchEvent(new win.MouseEvent('click', { bubbles: true }))
  })
  await flush()
}

const type = async (win, input, value) => {
  const setter = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, 'value').set
  await act(async () => {
    setter.call(input, value)
    input.dispatchEvent(new win.Event('input', { bubbles: true }))
  })
  await flush()
}

const byText = (win, selector, text) =>
  [...win.document.querySelectorAll(selector)].find((node) => node.textContent.trim() === text)

const choose = async (win, select, value) => {
  const setter = Object.getOwnPropertyDescriptor(win.HTMLSelectElement.prototype, 'value').set
  await act(async () => {
    setter.call(select, value)
    select.dispatchEvent(new win.Event('change', { bubbles: true }))
  })
  await flush()
}

/** 保存按钮 / 未保存提示 —— 需求 2、3 的两个观测点。 */
const saveButton = (win) => byText(win, '[data-aml-btn]', '保存设置')
const isDirty = (win) => Boolean(win.document.querySelector('[data-aml-dirty]'))
const dirtyText = (win) => (win.document.querySelector('[data-aml-dirty]') || {}).textContent || ''

/** Obsidian 模式的 /status 载荷（与 api.mjs 线程共享的契约）。 */
const OBSIDIAN_STATUS = {
  ok: true,
  mode: 'obsidian',
  config: {
    mode: 'obsidian',
    local: { configured: '', effectiveRoot: '', source: '默认路径' },
    cloud: { passwordSet: false },
    obsidian: { url: 'https://127.0.0.1:27124', folder: 'AgentMemory', timeoutMs: 20000, access: 'create' },
  },
  status: {
    mode: 'obsidian',
    url: 'https://127.0.0.1:27124',
    folder: 'AgentMemory',
    timeoutMs: 20000,
    access: 'create',
    writeCapability: { requested: 'create', create: false, update: false, scopeDeclared: false, verified: false, reason: '写能力未通过隔离实证' },
    publish: { supported: false },
  },
}

it('Obsidian credential UI is separate, clears the typed Key, and requires confirmation to remove', async (t) => {
  const origin = 'https://127.0.0.1:27124'
  const token = 'fixture-ui-only-key'
  let settings = 'missing'
  const { win, slots, calls, formState } = setup({
    status: OBSIDIAN_STATUS,
    credentialResponse(path, init) {
      if (path.endsWith('/clear')) settings = 'missing'
      else if (init.method === 'POST') settings = 'stored'
      return { ok: true, source: settings === 'stored' ? 'settings' : null, environment: 'absent', settings, origin, savedOrigin: settings === 'stored' ? origin : null, writable: true }
    },
  })
  formState.value = { mode: 'obsidian', obsidian: { url: origin, folder: 'AgentMemory' } }
  const root = createRoot(win.document.getElementById('root'))
  t.after(() => act(async () => root.unmount()))
  await act(async () => root.render(slots.components[0]()))
  await flush()
  const card = win.document.querySelector('[data-aml-obsidian-credentials]')
  assert.ok(card, 'independent credential controls')
  const key = card.querySelector('input[type=password]')
  const bound = card.querySelector('input[type=text]')
  assert.equal(key.value, '')
  await type(win, key, token)
  await type(win, bound, origin)
  assert.equal(saveButton(win).disabled, true, 'credentials must not change the ordinary draft')
  await type(win, obsidianInputs(win).folder, 'Other')
  await click(win, saveButton(win))
  assert.equal(calls.mutate.length, 1)
  assert.doesNotMatch(JSON.stringify(calls.mutate), new RegExp(token))
  const testButton = byText(win, '[data-aml-btn]', '测试连接')
  await click(win, testButton)
  assert.doesNotMatch(calls.fetch.find((row) => row.path.endsWith('/test')).init.body, new RegExp(token))
  await click(win, byText(win, '[data-aml-obsidian-credentials] button', '保存凭据'))
  const save = calls.fetch.find((row) => row.path.endsWith('/obsidian-credentials') && row.init.method === 'POST')
  assert.deepEqual(JSON.parse(save.init.body), { token, origin })
  assert.equal(save.init.redirect, 'error')
  assert.equal(key.value, '')
  assert.match(card.textContent, /当前来源：配置页/)
  assert.doesNotMatch(card.outerHTML, new RegExp(token))
  win.confirm = () => false
  await click(win, byText(win, '[data-aml-obsidian-credentials] button', '移除页面凭据'))
  assert.equal(calls.fetch.some((row) => row.path.endsWith('/clear')), false)
  win.confirm = () => true
  await click(win, byText(win, '[data-aml-obsidian-credentials] button', '移除页面凭据'))
  assert.deepEqual(JSON.parse(calls.fetch.find((row) => row.path.endsWith('/clear')).init.body), { confirm: true })
  assert.match(card.textContent, /页面凭据已移除/)
})

it('Obsidian env-provided fields are read-only and never enter the settings patch', async (t) => {
  const origin = 'https://127.0.0.1:27124'
  const { win, slots, formState, calls } = setup({
    status: { ...OBSIDIAN_STATUS, config: { ...OBSIDIAN_STATUS.config,
      obsidian: { url: origin, folder: '', timeoutMs: 6500, access: 'update' },
      obsidianEnvironment: { url: 'AGENTMEMORY_OBSIDIAN_URL', timeoutMs: 'AGENTMEMORY_OBSIDIAN_TIMEOUT_MS', access: 'AGENTMEMORY_OBSIDIAN_ACCESS' },
    } },
    credentialResponse: () => ({ ok: true, source: 'environment', environment: 'valid', settings: 'stored', origin, writable: false }),
  })
  formState.value = { mode: 'obsidian', obsidian: { timeoutMs: 8000 } }
  const root = createRoot(win.document.getElementById('root'))
  t.after(() => act(async () => root.unmount()))
  await act(async () => root.render(slots.components[0]()))
  await flush()
  const { url, folder, timeout } = obsidianInputs(win)
  const access = win.document.querySelector('[data-aml-field] select')
  assert.deepEqual([url.value, timeout.value, access.value], [origin, '6500', 'update'])
  assert.ok(url.readOnly && timeout.readOnly && access.disabled)
  for (const input of [url, timeout, access]) assert.match(input.parentElement.textContent, /来自环境变量/)
  assert.equal(isDirty(win), false)
  const card = win.document.querySelector('[data-aml-obsidian-credentials]')
  assert.match(card.textContent, /已配置.*来自环境变量/)
  assert.equal(card.querySelector('input[type=password]')?.value ?? '', '')
  assert.equal([...card.querySelectorAll('button')].some((button) => /保存凭据|轮换凭据/.test(button.textContent) && !button.disabled), false)
  await type(win, folder, 'PageFolder')
  await click(win, saveButton(win))
  assert.equal(calls.mutate.length, 1)
  assert.deepEqual(JSON.parse(JSON.stringify(calls.mutate[0].ops)), [{ op: 'set', path: ['obsidian', 'folder'], value: 'PageFolder' }])
  assert.equal(formState.value.obsidian.timeoutMs, 8000)
  await click(win, byText(win, '[data-aml-btn]', '测试连接'))
  const payload = JSON.parse(calls.fetch.find((call) => call.path.endsWith('/test')).init.body)
  assert.deepEqual(payload.obsidian, { folder: 'PageFolder' })
})

it('Obsidian refuses to submit while the host status has not arrived', async (t) => {
  const { win, slots, formState, calls } = setup({ status: { ok: false, code: 'STATUS_FAILED', message: 'boom' } })
  formState.value = {
    mode: 'obsidian',
    obsidian: { url: 'https://127.0.0.1:27124', folder: 'AgentMemory', timeoutMs: 8000, access: 'read' },
  }
  const root = createRoot(win.document.getElementById('root'))
  t.after(() => act(async () => root.unmount()))
  await act(async () => root.render(slots.components[0]()))
  await flush()
  await type(win, obsidianInputs(win).folder, 'Other')
  await click(win, saveButton(win))
  // 状态没取到 ⇒ 不知道哪些字段由环境变量提供：既不校验也不提交，免得把被覆盖的字段写进页面配置。
  assert.equal(calls.mutate.length, 0)
  assert.equal(calls.fetch.some((row) => row.path.endsWith('/validate-obsidian')), false)
  assert.match(win.document.body.textContent, /还没取到宿主状态/)
  await click(win, byText(win, '[data-aml-btn]', '测试连接'))
  assert.equal(calls.fetch.some((row) => row.path.endsWith('/test')), false)
})

it('Obsidian stored non-integer timeout can be corrected', async (t) => {
  const origin = 'https://127.0.0.1:27124'
  const { win, slots, formState, calls } = setup({ status: OBSIDIAN_STATUS })
  formState.value = { mode: 'obsidian', obsidian: { url: origin, folder: 'AgentMemory', timeoutMs: 1000.5, access: 'read' } }
  const root = createRoot(win.document.getElementById('root'))
  t.after(() => act(async () => root.unmount()))
  await act(async () => root.render(slots.components[0]()))
  await flush()
  // 旧值不能被悄悄四舍五入成合法值：改了别的字段保存时，超时必须报错而不是被归一化掉。
  await type(win, obsidianInputs(win).folder, 'Other')
  await click(win, saveButton(win))
  assert.equal(calls.mutate.length, 0)
  assert.match(obsidianInputs(win).timeout.parentElement.textContent, /整数/)
  await type(win, obsidianInputs(win).timeout, '15000')
  await click(win, saveButton(win))
  assert.equal(calls.mutate.length, 1)
  assert.deepEqual(JSON.parse(JSON.stringify(calls.mutate[0].ops)), [
    { op: 'set', path: ['obsidian', 'folder'], value: 'Other' },
    { op: 'set', path: ['obsidian', 'timeoutMs'], value: 15000 },
  ])
  assert.equal(formState.value.obsidian.timeoutMs, 15000)
})

it('Obsidian address forms accepted by the host are not blocked client-side', async (t) => {
  // 页面值：允许单个尾斜杠（宿主 normalizeObsidianOrigin 接受）。
  const page = setup({ status: OBSIDIAN_STATUS })
  page.formState.value = {
    mode: 'obsidian',
    obsidian: { url: 'https://127.0.0.1:27124/', folder: 'AgentMemory', timeoutMs: 8000, access: 'read' },
  }
  const root = createRoot(page.win.document.getElementById('root'))
  t.after(() => act(async () => root.unmount()))
  await act(async () => root.render(page.slots.components[0]()))
  await flush()
  await click(page.win, byText(page.win, '[data-aml-btn]', '测试连接'))
  const pagePayload = JSON.parse(page.calls.fetch.find((row) => row.path.endsWith('/test')).init.body)
  assert.equal(pagePayload.obsidian.url, 'https://127.0.0.1:27124/')

  // 环境值：端口可省（宿主归一化成 :443）。只读字段不做本地校验，也不进请求体。
  const env = setup({
    status: {
      ...OBSIDIAN_STATUS,
      config: {
        ...OBSIDIAN_STATUS.config,
        obsidian: { url: 'https://127.0.0.1:443', folder: 'AgentMemory', timeoutMs: 20000, access: 'read' },
        obsidianEnvironment: { url: 'AGENTMEMORY_OBSIDIAN_URL' },
      },
    },
  })
  env.formState.value = { mode: 'obsidian', obsidian: { folder: 'AgentMemory' } }
  const envRoot = createRoot(env.win.document.getElementById('root'))
  t.after(() => act(async () => envRoot.unmount()))
  await act(async () => envRoot.render(env.slots.components[0]()))
  await flush()
  assert.equal(obsidianInputs(env.win).url.readOnly, true)
  await click(env.win, byText(env.win, '[data-aml-btn]', '测试连接'))
  const envPayload = JSON.parse(env.calls.fetch.find((row) => row.path.endsWith('/test')).init.body)
  assert.deepEqual(envPayload.obsidian, { folder: 'AgentMemory', timeoutMs: 20000, access: 'read' })
})

it('Obsidian credential UI distinguishes invalid environment and disabled storage', async (t) => {
  const { win, slots, formState } = setup({ credentialResponse: () => ({
    ok: true, source: null, environment: 'invalid', settings: 'unavailable', writable: false,
  }) })
  formState.value = { mode: 'obsidian' }
  const root = createRoot(win.document.getElementById('root'))
  t.after(() => act(async () => root.unmount()))
  await act(async () => root.render(slots.components[0]()))
  await flush()
  const card = win.document.querySelector('[data-aml-obsidian-credentials]')
  assert.ok(card)
  assert.match(card.textContent, /启动环境中的凭据不完整或无效.*不会回退/)
  assert.match(card.textContent, /凭据存储不可用或不可写/)
  assert.equal(byText(win, '[data-aml-obsidian-credentials] button', '保存凭据').disabled, true)
})

it('默认本地模式：只显示库根目录，状态卡出现生效路径', async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const { win, slots } = setup()
  const root = createRoot(win.document.getElementById('root'))
  await act(async () => {
    root.render(slots.components[0]())
  })
  await flush()
  const text = win.document.body.textContent
  assert.match(text, /资料库 · 存储模式/)
  assert.match(text, /库根目录/)
  assert.equal(text.includes('WebDAV 地址'), false)
  assert.match(text, /当前状态 · 本地目录/)
  assert.match(text, /\/tmp\/lib/)
  await act(async () => root.unmount())
})

it('切到云端：出现 WebDAV 三项，库根目录消失；空字段保存 → 字段级错误', async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const { win, slots, calls } = setup()
  const root = createRoot(win.document.getElementById('root'))
  await act(async () => {
    root.render(slots.components[0]())
  })
  await flush()

  await click(win, byText(win, '[data-aml-seg] button', '云端模式（WebDAV）'))
  const text = win.document.body.textContent
  assert.match(text, /WebDAV 地址/)
  assert.match(text, /账号/)
  assert.match(text, /密码 \/ 应用密码/)
  assert.equal(text.includes('库根目录'), false)

  await click(win, byText(win, '[data-aml-btn]', '保存设置'))
  const errText = win.document.body.textContent
  assert.match(errText, /云端模式必须填写 WebDAV 地址/)
  assert.match(errText, /云端模式必须填写账号/)
  assert.match(errText, /云端模式必须填写密码/)
  assert.match(errText, /还有必填项没填对/)
  assert.equal(calls.mutate.length, 0, '校验没过就不能写配置')

  await act(async () => root.unmount())
})

it('填好云端字段保存：提交 mode/url/username/password，并给出成功提示', async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const { win, slots, calls } = setup()
  const root = createRoot(win.document.getElementById('root'))
  await act(async () => {
    root.render(slots.components[0]())
  })
  await flush()
  await click(win, byText(win, '[data-aml-seg] button', '云端模式（WebDAV）'))

  const inputs = [...win.document.querySelectorAll('[data-aml-field] input')]
  const urlInput = inputs.find((node) => node.getAttribute('placeholder')?.includes('dav.example.com'))
  const textInputs = inputs.filter((node) => node.getAttribute('type') !== 'password')
  const usernameInput = textInputs.find((node) => node !== urlInput)
  const passwordInput = inputs.find((node) => node.getAttribute('type') === 'password')
  assert.ok(urlInput && usernameInput && passwordInput, '缺少输入框')

  await type(win, urlInput, 'https://dav.example.com/lib/')
  await type(win, usernameInput, 'zmal')
  await type(win, passwordInput, 'app-password')

  await click(win, byText(win, '[data-aml-btn]', '测试连接'))
  const cloudDraft = JSON.parse(calls.fetch.find(call => call.path.endsWith('/test')).init.body)
  assert.deepEqual(Object.keys(cloudDraft).sort(), ['cloud','mode','write'])
  assert.equal(cloudDraft.cloud.url, 'https://dav.example.com/lib/')

  await click(win, byText(win, '[data-aml-btn]', '保存设置'))
  assert.equal(calls.mutate.length, 1, '应该提交一次')
  const ops = calls.mutate[0].ops
  const byPath = Object.fromEntries(ops.map((op) => [op.path.join('.'), op.value]))
  assert.equal(byPath.mode, 'cloud')
  assert.equal(byPath['cloud.url'], 'https://dav.example.com/lib/')
  assert.equal(byPath['cloud.username'], 'zmal')
  assert.equal(byPath['cloud.password'], 'app-password')
  assert.match(win.document.body.textContent, /已保存，后端已切换到「云端（WebDAV）」模式/)

  await act(async () => root.unmount())
})

it('测试连接：把草稿值发给 /test，展示延迟；失败时展示 code', async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const ok = setup({ testResult: { ok: true, mode: 'cloud', read: true, write: true, latencyMs: 12 } })
  const root = createRoot(ok.win.document.getElementById('root'))
  await act(async () => {
    root.render(ok.slots.components[0]())
  })
  await flush()
  await click(ok.win, byText(ok.win, '[data-aml-btn]', '测试连接'))
  assert.match(ok.win.document.body.textContent, /连接成功：读取 ✓/)
  assert.match(ok.win.document.body.textContent, /12ms/)
  const testCall = ok.calls.fetch.find((call) => call.path.startsWith('/api/agentmemory-library/test'))
  assert.deepEqual(Object.keys(JSON.parse(testCall.init.body)).sort(), ['local','mode'])
  await act(async () => root.unmount())

  const bad = setup({ testResult: { ok: false, code: 'CLOUD_AUTH_FAILED', message: 'WebDAV 认证失败（401）' } })
  const root2 = createRoot(bad.win.document.getElementById('root'))
  await act(async () => {
    root2.render(bad.slots.components[0]())
  })
  await flush()
  await click(bad.win, byText(bad.win, '[data-aml-btn]', '测试连接'))
  assert.match(bad.win.document.body.textContent, /CLOUD_AUTH_FAILED/)
  await act(async () => root2.unmount())
})

it('本地模式改库根再保存：只提交 local.root 一项', async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const { win, slots, calls } = setup()
  const root = createRoot(win.document.getElementById('root'))
  await act(async () => {
    root.render(slots.components[0]())
  })
  await flush()
  const input = win.document.querySelector('[data-aml-field] input')
  await type(win, input, '/tmp/another-lib')
  await click(win, byText(win, '[data-aml-btn]', '保存设置'))
  assert.equal(calls.mutate.length, 1)
  assert.deepEqual(JSON.parse(JSON.stringify(calls.mutate[0].ops)), [{ op: 'set', path: ['local', 'root'], value: '/tmp/another-lib' }])
  await act(async () => root.unmount())
})

it('宿主拒绝写入：给出失败提示（不假装成功）', async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const { win, slots, calls, form } = setup()
  form.mutate = async (ops) => {
    calls.mutate.push({ ops })
    return false
  }
  const root = createRoot(win.document.getElementById('root'))
  await act(async () => {
    root.render(slots.components[0]())
  })
  await flush()
  const input = win.document.querySelector('[data-aml-field] input')
  await type(win, input, '/tmp/another-lib')
  await click(win, byText(win, '[data-aml-btn]', '保存设置'))
  assert.match(win.document.body.textContent, /保存失败：宿主拒绝了这次写入/)
  await act(async () => root.unmount())
})

it('本地库根留空是合法的（走环境变量/旧配置/默认）；未改动时保存按钮禁用', async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const { win, slots, formState, calls } = setup()
  formState.value = { mode: 'local', local: { root: '' }, cloud: {} }
  const root = createRoot(win.document.getElementById('root'))
  await act(async () => {
    root.render(slots.components[0]())
  })
  await flush()
  const text = win.document.body.textContent
  assert.equal(text.includes('必须填写库根目录'), false)
  assert.equal(saveButton(win).disabled, true)
  assert.equal(isDirty(win), false)
  assert.equal(calls.mutate.length, 0)
  await act(async () => root.unmount())
})

it('只有兼容字段 root 时：输入框显示它，并提示来自兼容字段', async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const { win, slots, formState } = setup()
  formState.value = { mode: 'local', root: '/legacy/lib', local: { root: '' }, cloud: {} }
  const root = createRoot(win.document.getElementById('root'))
  await act(async () => {
    root.render(slots.components[0]())
  })
  await flush()
  const input = win.document.querySelector('[data-aml-field] input')
  assert.equal(input.value, '/legacy/lib')
  assert.match(win.document.body.textContent, /来自兼容字段 root/)
  await act(async () => root.unmount())
})

it('改动检测：初始禁用无提示；改一项立即启用并提示；还原后重新禁用、提示消失', async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const { win, slots, calls } = setup()
  const root = createRoot(win.document.getElementById('root'))
  await act(async () => {
    root.render(slots.components[0]())
  })
  await flush()

  assert.equal(saveButton(win).disabled, true, '未改动时保存必须禁用')
  assert.equal(isDirty(win), false)

  const input = win.document.querySelector('[data-aml-field] input')
  await type(win, input, '/tmp/changed-lib')
  assert.equal(saveButton(win).disabled, false, '有改动后保存必须可点')
  assert.equal(isDirty(win), true)
  assert.match(dirtyText(win), /未保存的改动/)

  // 还原成初始值 → 按钮重新禁用、提示消失
  await type(win, input, '/tmp/lib')
  assert.equal(saveButton(win).disabled, true)
  assert.equal(isDirty(win), false)
  assert.equal(calls.mutate.length, 0)
  await act(async () => root.unmount())
})

it('改动检测：模式切换算改动，切回去就不算', async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const { win, slots } = setup()
  const root = createRoot(win.document.getElementById('root'))
  await act(async () => {
    root.render(slots.components[0]())
  })
  await flush()
  assert.equal(saveButton(win).disabled, true)

  await click(win, byText(win, '[data-aml-seg] button', '云端模式（WebDAV）'))
  assert.equal(saveButton(win).disabled, false)
  assert.equal(isDirty(win), true)

  await click(win, byText(win, '[data-aml-seg] button', '本地模式'))
  assert.equal(saveButton(win).disabled, true)
  assert.equal(isDirty(win), false)
  await act(async () => root.unmount())
})

it('改动检测：云端模式每个输入框 / 复选框都能触发，还原即恢复禁用', async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const { win, slots, formState, notify } = setup()
  formState.value = {
    mode: 'cloud',
    local: { root: '/tmp/lib' },
    cloud: { url: 'https://dav.example.com/lib/', username: 'u', refreshTtlMs: 60000, timeoutMs: 20000, retries: 2 },
  }
  const root = createRoot(win.document.getElementById('root'))
  await act(async () => {
    root.render(slots.components[0]())
  })
  await flush()
  assert.equal(isDirty(win), false, '打开时不应算改动')
  assert.equal(saveButton(win).disabled, true)

  const inputs = [...win.document.querySelectorAll('[data-aml-field] input')]
  assert.ok(inputs.length >= 7, '应该有 url/账号/密码/镜像/ttl/timeout/retries 七个输入')
  for (const input of inputs) {
    const original = input.value
    await type(win, input, original === '' ? 'x' : `${original}x`)
    assert.equal(saveButton(win).disabled, false, `改 ${input.type} 后保存应可点`)
    assert.equal(isDirty(win), true)
    await type(win, input, original)
    assert.equal(saveButton(win).disabled, true, `还原 ${input.type} 后保存应禁用`)
    assert.equal(isDirty(win), false)
  }

  const tls = [...win.document.querySelectorAll('input[type=checkbox]')].find((node) =>
    node.parentElement.textContent.includes('跳过 TLS'),
  )
  assert.ok(tls, '应该有 TLS 复选框')
  await click(win, tls)
  assert.equal(isDirty(win), true)
  await click(win, tls)
  assert.equal(isDirty(win), false)
  assert.equal(saveButton(win).disabled, true)

  // 数字框里输入非法值也算改动（否则用户看不到校验提示）
  const ttl = inputs.find((node) => node.type === 'number')
  await type(win, ttl, 'abc')
  assert.equal(isDirty(win), true)
  await type(win, ttl, '60000')
  assert.equal(isDirty(win), false)
  await act(async () => root.unmount())
})

it('撤销按钮：恢复基线、按钮禁用、提示消失', async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const { win, slots, calls } = setup()
  const root = createRoot(win.document.getElementById('root'))
  await act(async () => {
    root.render(slots.components[0]())
  })
  await flush()
  const input = win.document.querySelector('[data-aml-field] input')
  await type(win, input, '/tmp/changed')
  assert.equal(isDirty(win), true)

  await click(win, byText(win, '[data-aml-btn]', '撤销改动'))
  assert.equal(isDirty(win), false)
  assert.equal(saveButton(win).disabled, true)
  assert.equal(input.value, '/tmp/lib', '输入框要回到基线值')
  assert.match(win.document.body.textContent, /已撤销未保存的改动/)
  assert.equal(calls.mutate.length, 0)
  await act(async () => root.unmount())
})

it('保存成功：提示消失、按钮变禁用、基线前移到新值', async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const { win, slots, calls, formState } = setup()
  const root = createRoot(win.document.getElementById('root'))
  await act(async () => {
    root.render(slots.components[0]())
  })
  await flush()
  const input = win.document.querySelector('[data-aml-field] input')
  await type(win, input, '/tmp/new-baseline')
  assert.equal(isDirty(win), true)
  await click(win, byText(win, '[data-aml-btn]', '保存设置'))
  assert.equal(calls.mutate.length, 1)
  assert.equal(formState.value.local.root, '/tmp/new-baseline')
  assert.equal(isDirty(win), false, '保存成功后提示必须消失')
  assert.equal(saveButton(win).disabled, true, '保存成功后按钮必须回到禁用')
  await act(async () => root.unmount())
})

it('保存失败：按钮保持启用、提示保留、草稿不丢', async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const { win, slots, calls, form } = setup()
  form.mutate = async (ops) => {
    calls.mutate.push({ ops })
    return false
  }
  const root = createRoot(win.document.getElementById('root'))
  await act(async () => {
    root.render(slots.components[0]())
  })
  await flush()
  const input = win.document.querySelector('[data-aml-field] input')
  await type(win, input, '/tmp/will-fail')
  await click(win, byText(win, '[data-aml-btn]', '保存设置'))
  assert.match(win.document.body.textContent, /保存失败：宿主拒绝了这次写入/)
  assert.equal(isDirty(win), true, '失败后未保存提示必须还在')
  assert.equal(saveButton(win).disabled, false, '失败后保存按钮必须还能再点')
  assert.equal(input.value, '/tmp/will-fail', '草稿不能丢')
  await act(async () => root.unmount())
})

// ── Obsidian 模式（第三后端）─────────────────────────────────────────────────

const obsidianInputs = (win) => {
  const inputs = [...win.document.querySelectorAll('[data-aml-field] input')]
  return {
    url: inputs.find((node) => node.getAttribute('placeholder') === 'https://127.0.0.1:27124'),
    folder: inputs.find((node) => node.getAttribute('placeholder') === 'AgentMemory'),
    timeout: inputs.find((node) => node.getAttribute('type') === 'number'),
  }
}

it('Obsidian 模式：分段控件第三项，渲染四个公开字段；不显示写探针与镜像刷新', async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const { win, slots } = setup()
  const root = createRoot(win.document.getElementById('root'))
  await act(async () => {
    root.render(slots.components[0]())
  })
  await flush()
  assert.equal(win.document.querySelectorAll('[data-aml-seg] button').length, 3, '分段控件应有三项')

  await click(win, byText(win, '[data-aml-seg] button', 'Obsidian'))
  const text = win.document.body.textContent
  assert.match(text, /REST 原点/)
  assert.match(text, /Vault 子目录/)
  assert.match(text, /请求超时（毫秒）/)
  assert.match(text, /请求权限上限/)
  // 普通字段只讲 REST 原点；凭据区独立说明保存与轮换
  assert.match(text, /不是 \/mcp\//)
  assert.match(text, /更改这里不会重绑已保存的 API Key/)
  assert.match(text, /Obsidian Local REST API 凭据/)
  // local / cloud 字段不出现
  assert.equal(text.includes('库根目录'), false)
  assert.equal(text.includes('WebDAV 地址'), false)
  // obsidian 模式下没有 WebDAV 写探针复选框，也没有镜像刷新按钮
  assert.equal(text.includes('同时测试写入'), false)
  assert.equal(text.includes('立即刷新镜像'), false)
  assert.ok(byText(win, '[data-aml-btn]', '测试连接'), '测试连接按钮保留')

  const { url, folder, timeout } = obsidianInputs(win)
  assert.ok(url && folder && timeout, '应有 url/folder/timeout 三个输入框')
  // access 是三选一 select
  const select = win.document.querySelector('[data-aml-field] select')
  assert.ok(select, 'access 应渲染成 select')
  assert.deepEqual([...select.options].map((o) => o.value), ['read', 'create', 'update'])
  await act(async () => root.unmount())
})

it('Obsidian 校验：非法 url / 非法 folder 报字段级错误；合法后保存产生 obsidian.* set', async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const { win, slots, calls } = setup()
  const root = createRoot(win.document.getElementById('root'))
  await act(async () => {
    root.render(slots.components[0]())
  })
  await flush()
  await click(win, byText(win, '[data-aml-seg] button', 'Obsidian'))
  const { url, folder, timeout } = obsidianInputs(win)
  assert.ok(url && folder && timeout, '缺少 obsidian 输入框')

  // 非法 url（非字面回环）+ 非法 folder（绝对路径）
  await type(win, url, 'https://dav.example.com/mcp/')
  await type(win, folder, '/abs/path')
  await click(win, byText(win, '[data-aml-btn]', '保存设置'))
  let text = win.document.body.textContent
  assert.match(text, /必须是字面回环地址/)
  assert.match(text, /必须是 vault 内相对子目录/)
  assert.equal(calls.mutate.length, 0, '校验没过就不能写配置')

  // 反斜杠 / .. 段 / 点开头的段同样拒绝
  await type(win, folder, 'a\\b')
  await click(win, byText(win, '[data-aml-btn]', '保存设置'))
  assert.match(win.document.body.textContent, /必须是 vault 内相对子目录/)
  await type(win, folder, 'AgentMemory/../etc')
  await click(win, byText(win, '[data-aml-btn]', '保存设置'))
  assert.match(win.document.body.textContent, /必须是 vault 内相对子目录/)

  // 超时范围 1000–60000，且必须是整数（500 越界；1000.5 越界且不能被四舍五入成合法值）
  await type(win, url, 'https://[::1]:27124')
  await type(win, folder, 'AgentMemory')
  await type(win, timeout, '500')
  await click(win, byText(win, '[data-aml-btn]', '保存设置'))
  assert.match(win.document.body.textContent, /超时需为 1000–60000 之间的整数/)
  assert.equal(calls.mutate.length, 0, '校验没过就不能写配置')
  await type(win, timeout, '1000.5')
  await click(win, byText(win, '[data-aml-btn]', '保存设置'))
  assert.match(win.document.body.textContent, /超时需为 1000–60000 之间的整数/)
  assert.equal(calls.mutate.length, 0, '非整数超时不能被悄悄取整后放行')

  // 全部合法 + access 选 create → 保存成功，ops 是 obsidian.* 的 set
  await type(win, timeout, '30000')
  await choose(win, win.document.querySelector('[data-aml-field] select'), 'create')
  await click(win, byText(win, '[data-aml-btn]', '保存设置'))
  assert.equal(calls.mutate.length, 1, '应该提交一次')
  const byPath = Object.fromEntries(calls.mutate[0].ops.map((op) => [op.path.join('.'), op.value]))
  assert.equal(byPath.mode, 'obsidian')
  assert.equal(byPath['obsidian.url'], 'https://[::1]:27124')
  assert.equal(byPath['obsidian.folder'], 'AgentMemory')
  assert.equal(byPath['obsidian.timeoutMs'], 30000)
  assert.equal(byPath['obsidian.access'], 'create')
  assert.match(win.document.body.textContent, /已保存，后端已切换到「Obsidian」模式/)

  // 测试连接：obsidian 载荷发出，且永远不带 WebDAV 写探针
  await click(win, byText(win, '[data-aml-btn]', '测试连接'))
  const testCall = calls.fetch.find((call) => call.path.startsWith('/api/agentmemory-library/test'))
  const body = JSON.parse(testCall.init.body)
  assert.equal(body.mode, 'obsidian')
  assert.deepEqual(body.obsidian, { url: 'https://[::1]:27124', folder: 'AgentMemory', timeoutMs: 30000, access: 'create' })
  assert.deepEqual(Object.keys(body).sort(), ['mode','obsidian'], 'Obsidian 不发送非当前模式字段或 WebDAV 写探针')
  await act(async () => root.unmount())
})

it('状态卡：obsidian 行渲染（原点/目录/权限/超时/写能力/publish 提示），绝不含令牌', async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const { win, slots } = setup({ status: OBSIDIAN_STATUS })
  const root = createRoot(win.document.getElementById('root'))
  await act(async () => {
    root.render(slots.components[0]())
  })
  await flush()
  const statusCard = [...win.document.querySelectorAll('[data-aml-card]')].find((node) =>
    node.textContent.includes('当前状态 · Obsidian'),
  )
  assert.ok(statusCard, '应有 obsidian 状态卡')
  const cardText = statusCard.textContent
  assert.match(cardText, /REST 原点/)
  assert.match(cardText, /https:\/\/127\.0\.0\.1:27124/)
  assert.match(cardText, /Vault 目录/)
  assert.match(cardText, /AgentMemory/)
  assert.match(cardText, /请求权限/)
  assert.match(cardText, /create/)
  assert.match(cardText, /超时/)
  assert.match(cardText, /20000 ms/)
  // 写能力：措辞区分「配置允许」与「实际写能力未验证」
  assert.match(cardText, /配置允许创建，实际写能力未验证/)
  assert.match(cardText, /写能力未通过隔离实证/)
  assert.match(cardText, /更新写入：未开放/)
  // publish 不支持提示
  assert.match(cardText, /Obsidian 模式不跑本地 publish 脚本/)
  // 绝不渲染令牌或独占写声明
  assert.equal(cardText.includes('令牌'), false)
  assert.equal(cardText.includes('token'), false)
  assert.equal(cardText.includes('AGENTMEMORY_OBSIDIAN'), false)
  assert.equal(cardText.includes('EXCLUSIVE'), false)
  await act(async () => root.unmount())
})

it('状态卡：非 obsidian 模式下配置了 obsidian → 展示「当前未启用」摘要', async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const { win, slots } = setup({
    status: {
      ok: true,
      mode: 'local',
      config: {
        mode: 'local',
        local: { configured: '/tmp/lib', effectiveRoot: '/tmp/lib', source: 'local.root' },
        cloud: { passwordSet: false },
        obsidian: { url: 'https://127.0.0.1:27124', folder: 'AgentMemory', timeoutMs: 20000, access: 'read' },
      },
      status: { mode: 'local', root: '/tmp/lib', files: 3, markdownFiles: 3, publish: { supported: true } },
    },
  })
  const root = createRoot(win.document.getElementById('root'))
  await act(async () => {
    root.render(slots.components[0]())
  })
  await flush()
  const text = win.document.body.textContent
  assert.match(text, /Obsidian 配置（当前未启用）/)
  assert.match(text, /https:\/\/127\.0\.0\.1:27124/)
  assert.match(text, /AgentMemory/)
  assert.match(text, /权限 read/)
  assert.match(text, /当前状态 · 本地目录/)
  await act(async () => root.unmount())
})

it('回归：local / cloud 模式不出现 Obsidian 字段，原有渲染不变', async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const { win, slots } = setup()
  const root = createRoot(win.document.getElementById('root'))
  await act(async () => {
    root.render(slots.components[0]())
  })
  await flush()
  let text = win.document.body.textContent
  assert.equal(text.includes('REST 原点'), false)
  assert.equal(text.includes('Vault 子目录'), false)
  assert.match(text, /库根目录/)

  await click(win, byText(win, '[data-aml-seg] button', '云端模式（WebDAV）'))
  text = win.document.body.textContent
  assert.match(text, /WebDAV 地址/)
  assert.equal(text.includes('REST 原点'), false)
  assert.equal(text.includes('Vault 子目录'), false)
  assert.ok(byText(win, '[data-aml-btn]', '立即刷新镜像'), '云端模式的镜像刷新按钮仍在')
  await act(async () => root.unmount())
})
