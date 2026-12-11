/**
 * dsh-agentmemory-library —— 浏览器半端（「设置 → 资料库」这一页）
 * ============================================================================
 * ⭐ client bundle 不是 ESM，是自注册脚本（与 dsh-bili-scroll / dsh-web-search 同一约定）：
 *
 *     window.__ModuleLoader__.load({
 *       id: '<包名>',                     // 必须等于 package.json 的 name
 *       factory: (require) => ({ inject: [...], apply(ctx) {...} }),
 *     })
 *
 * 这一页要做的事（对应需求里的设置页部分）：
 *   · 模式切换控件：本地模式 / 云端模式（WebDAV）/ Obsidian（Local REST API）
 *   · 选本地 → 只显示「库根目录」；选云端 → 显示 WebDAV 地址 / 账号 / 密码（+ 高级项）；
 *     选 Obsidian → 显示四个公开字段（url / folder / timeoutMs / access）和独立凭据区。
 *     API Key 不经过 configForms；启动环境凭据优先。
 *   · 必填校验（前端校验 + 宿主侧二次校验，错误定位到具体字段）
 *   · 保存成功/失败提示（toast）+「测试连接」按钮（保存前就能试）
 *   · 状态卡：当前生效库根/镜像、文件数、上次同步、密码是否已保存；Obsidian 模式
 *     展示请求权限与写能力（区分「配置允许」与「实际写能力未验证」），不展示令牌。
 *
 * 配置的读写走宿主自己的 `configForms`：它负责 revision 冲突检测、写进 profile 补丁、
 * 并且**不会把 `role('secret')` 字段回显给浏览器**（所以密码框永远是空的，
 * 是否已保存由 /api/agentmemory-library/status 回答）。
 * ============================================================================
 */
;(function () {
  'use strict'
  if (typeof window === 'undefined') return
  var loader = window.__ModuleLoader__
  if (!loader || typeof loader.load !== 'function') return

  loader.load({
    id: 'dsh-agentmemory-library',
    factory: function (require) {
      var React = require('react')
      var h = React.createElement

      /** 宿主 loader 条目的 id，也是设置命名空间。 */
      var NS = 'agentmemory-library'
      var API = '/api/agentmemory-library'
      var SLOT = 'settings.section'

      var useSync =
        typeof React.useSyncExternalStore === 'function'
          ? React.useSyncExternalStore
          : function (subscribe, getSnapshot) {
              var pair = React.useState(getSnapshot)
              React.useEffect(function () {
                return subscribe(function () {
                  pair[1](getSnapshot())
                })
              }, [subscribe, getSnapshot])
              return pair[0]
            }

      var EMPTY = Object.freeze({ status: 'loading', value: undefined, revision: undefined, writable: false })

      var CSS = [
        '[data-aml-panel]{display:flex;flex-direction:column;gap:14px;max-width:720px;padding:4px 2px 24px;font-size:13px;color:var(--dsw-alias-label-primary,#e6e6e6)}',
        '[data-aml-panel] h3{margin:0;font-size:16px;line-height:1.4}',
        '[data-aml-panel] p.desc{margin:0;font-size:12px;line-height:1.6;color:var(--dsw-alias-label-tertiary,#9aa0a6)}',
        '[data-aml-card]{border:1px solid var(--dsw-alias-border-l1,rgba(255,255,255,.12));border-radius:10px;padding:12px;display:flex;flex-direction:column;gap:10px}',
        '[data-aml-seg]{display:inline-flex;border:1px solid var(--dsw-alias-border-l1,rgba(255,255,255,.12));border-radius:8px;overflow:hidden;align-self:flex-start}',
        '[data-aml-seg] button{border:0;background:transparent;color:inherit;padding:6px 14px;font-size:12.5px;cursor:pointer}',
        '[data-aml-seg] button[data-on="1"]{background:var(--dsw-alias-bg-accent,rgba(90,140,255,.22));font-weight:600}',
        '[data-aml-field]{display:flex;flex-direction:column;gap:4px}',
        '[data-aml-field] label{font-size:12px;color:var(--dsw-alias-label-secondary,#c2c7cf)}',
        '[data-aml-field] input[type=text],[data-aml-field] input[type=password],[data-aml-field] input[type=number]{background:var(--dsw-alias-bg-base,#1b1c1f);border:1px solid var(--dsw-alias-border-l1,rgba(255,255,255,.14));border-radius:6px;color:inherit;padding:6px 8px;font-size:12.5px;font-family:inherit}',
        '[data-aml-field] select{background:var(--dsw-alias-bg-base,#1b1c1f);border:1px solid var(--dsw-alias-border-l1,rgba(255,255,255,.14));border-radius:6px;color:inherit;padding:6px 8px;font-size:12.5px;font-family:inherit}',
        '[data-aml-field] input:focus,[data-aml-field] select:focus{outline:1px solid var(--dsw-alias-brand-primary,#6f9bff);outline-offset:0}',
        '[data-aml-field] small{font-size:11px;line-height:1.5;color:var(--dsw-alias-label-tertiary,#8b9099)}',
        '[data-aml-field] small[data-err="1"]{color:var(--dsw-alias-state-warn-primary,#ff8a80)}',
        '[data-aml-row]{display:flex;gap:10px;flex-wrap:wrap;align-items:center}',
        '[data-aml-btn]{padding:5px 12px;border-radius:6px;border:1px solid var(--dsw-alias-border-l1,rgba(255,255,255,.16));background:var(--dsw-alias-bg-base,#1b1c1f);color:inherit;font-size:12px;cursor:pointer}',
        '[data-aml-btn][data-primary="1"]{border-color:transparent;background:var(--dsw-alias-brand-primary,#4d7cff);color:#fff}',
        '[data-aml-btn]:disabled{opacity:.5;cursor:not-allowed}',
        '[data-aml-note]{font-size:12px;line-height:1.6;padding:7px 9px;border-radius:7px;border:1px solid transparent}',
        '[data-aml-note="ok"]{color:var(--dsw-alias-state-success-primary,#5bd18b);background:rgba(91,209,139,.08);border-color:rgba(91,209,139,.28)}',
        '[data-aml-note="bad"]{color:var(--dsw-alias-state-warn-primary,#ff8a80);background:rgba(255,138,128,.08);border-color:rgba(255,138,128,.28)}',
        '[data-aml-note="info"]{color:var(--dsw-alias-label-secondary,#c2c7cf);background:rgba(255,255,255,.04);border-color:rgba(255,255,255,.1)}',
        '[data-aml-note="warn"]{color:var(--dsw-alias-state-warn-primary,#ffcc66);background:rgba(255,204,102,.09);border-color:rgba(255,204,102,.32)}',
        '[data-aml-dirty]{display:flex;align-items:center;gap:8px;font-size:12.5px;font-weight:600}',
        '[data-aml-dirty]::before{content:"";width:7px;height:7px;border-radius:50%;background:currentColor;flex:0 0 auto}',
        '[data-aml-kv]{display:grid;grid-template-columns:96px 1fr;gap:4px 10px;font-size:12px}',
        '[data-aml-kv] span:nth-child(odd){color:var(--dsw-alias-label-tertiary,#8b9099)}',
        '[data-aml-kv] span{word-break:break-all}',
        '[data-aml-mono]{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11.5px}',
        '[data-aml-adv]{border-top:1px dashed var(--dsw-alias-border-l1,rgba(255,255,255,.12));padding-top:8px;display:flex;flex-direction:column;gap:10px}',
        '[data-aml-adv] summary{cursor:pointer;font-size:12px;color:var(--dsw-alias-label-secondary,#c2c7cf)}',
      ].join('\n')

      // ── HTTP helpers ───────────────────────────────────────────────────────
      function jget(path) {
        return fetch(API + path, { credentials: 'same-origin', redirect: 'error', referrerPolicy: 'same-origin', headers: { accept: 'application/json' } }).then(function (res) {
          return res.json().then(
            function (body) {
              return body
            },
            function () {
              return { ok: false, code: 'BAD_JSON', message: 'HTTP ' + res.status }
            },
          )
        })
      }
      function jpost(path, body) {
        return fetch(API + path, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify(body || {}),
        }).then(function (res) {
          return res.json().then(
            function (data) {
              // 非 2xx 一律当作失败：否则一次 4xx/5xx 里恰好带 ok:true 的响应会被当成校验通过。
              if (!res.ok) {
                var failed = data && typeof data === 'object' ? data : {}
                failed.ok = false
                if (!failed.code) failed.code = 'HTTP_' + res.status
                return failed
              }
              return data
            },
            function () {
              return { ok: false, code: 'BAD_JSON', message: 'HTTP ' + res.status }
            },
          )
        })
      }

      // ── 小工具 ─────────────────────────────────────────────────────────────
      function isAbsolutePath(value) {
        return typeof value === 'string' && (value.charAt(0) === '/' || /^[A-Za-z]:[\\/]/.test(value))
      }
      /**
       * Obsidian REST 原点：与宿主侧 `normalizeObsidianOrigin` 同一套字面规则
       * （端口可省、允许单个尾斜杠、明文 HTTP 是否可用由启动环境开关决定）。
       * 这里只做即时反馈，宿主那份才是权威；环境变量提供的字段不做本地校验。
       */
      function isLoopbackOrigin(value) {
        var match = /^(https?):\/\/(127\.0\.0\.1|\[::1\])(?::(\d{1,5}))?(\/)?$/i.exec(trimmed(value))
        if (!match) return false
        var port = match[3] === undefined ? (match[1].toLowerCase() === 'https' ? 443 : 80) : Number(match[3])
        return Number.isInteger(port) && port >= 1 && port <= 65535
      }
      /** vault 内非根子目录相对路径：非空、不以 / 开头、无反斜杠、段不含 .. 且段首字符不是 .。 */
      function isValidVaultRelative(value) {
        var v = String(value || '')
        if (!v || v.charAt(0) === '/' || v.indexOf('\\') !== -1) return false
        var segments = v.split('/')
        for (var i = 0; i < segments.length; i += 1) {
          var segment = segments[i]
          if (segment === '' || segment === '.' || segment === '..' || segment.charAt(0) === '.') return false
        }
        return true
      }
      function trimmed(value) {
        return String(value === undefined || value === null ? '' : value).trim()
      }
      function intOr(value, fallback) {
        var text = trimmed(value)
        if (text === '') return fallback
        var n = Number(text)
        return isFinite(n) ? Math.round(n) : fallback
      }
      function fmtTime(ms) {
        if (!ms) return '从未'
        try {
          return new Date(ms).toLocaleString()
        } catch (e) {
          return String(ms)
        }
      }
      /**
       * Obsidian 写能力的一行展示文案：措辞区分「配置允许 X」与「实际写能力未验证」。
       * 只描述后端 /status 给出的 writeCapability，不渲染令牌或独占写声明。
       */
      function writeCapabilityNote(wc) {
        var requested = String((wc && wc.requested) || 'read')
        var reason = wc && wc.reason ? String(wc.reason) : ''
        var lines = []
        if (wc && wc.create === true) {
          lines.push('创建写入：已启用')
        } else if (requested === 'create' || requested === 'update') {
          lines.push('配置允许创建，实际写能力未验证' + (reason ? '（' + reason + '）' : ''))
        } else {
          lines.push('创建写入：未开启（请求权限 ' + requested + '）')
        }
        if (wc && wc.update === true) {
          lines.push('更新写入：已启用')
        } else {
          lines.push('更新写入：未开放' + (requested === 'update' && reason ? '（' + reason + '）' : ''))
        }
        return lines.join('；')
      }

      /**
       * 配置页里**所有可编辑控件**（改动检测的范围）。新增控件时必须同时登记在这里，
       * 否则会出现"改了但保存按钮还是灰的"。
       * key 与 Panel 内 current() 的分支一一对应。
       */
      var EDITABLE_FIELDS = [
        { key: 'mode' }, // 分段控件（本地 / 云端 / Obsidian）
        { key: 'localRoot' }, // 文本输入
        { key: 'url' }, // 文本输入
        { key: 'username' }, // 文本输入
        { key: 'password' }, // 密码输入（基线永远是空串：只写不回显）
        { key: 'cacheDir' }, // 文本输入
        { key: 'ttl' }, // 数字输入
        { key: 'timeout' }, // 数字输入
        { key: 'retries' }, // 数字输入
        { key: 'insecureTls', boolean: true }, // 复选框
        { key: 'obsidianUrl' }, // Obsidian REST 原点（字面回环）
        { key: 'obsidianFolder' }, // vault 内相对子目录
        { key: 'obsidianTimeout' }, // 数字输入（1000–60000）
        { key: 'obsidianAccess' }, // 下拉三选一 read|create|update
      ]

      // ── Obsidian 凭据：独立于 configForms、普通草稿与试连 ────────────────────
      function credentialRequest(path, data) {
        var options = {
          method: data ? 'POST' : 'GET',
          mode: 'same-origin',
          credentials: 'same-origin',
          cache: 'no-store',
          redirect: 'error',
          referrerPolicy: 'same-origin',
          headers: { accept: 'application/json' },
        }
        if (data) {
          options.headers['content-type'] = 'application/json'
          options.body = JSON.stringify(data)
        }
        return fetch(API + '/obsidian-credentials' + path, options).then(function (res) { return res.json() })
      }

      function ObsidianCredentials(props) {
        var metadataState = React.useState(null)
        var metadata = metadataState[0]
        var setMetadata = metadataState[1]
        var feedbackState = React.useState(null)
        var feedback = feedbackState[0]
        var setFeedback = feedbackState[1]
        var busyState = React.useState(true)
        var busy = busyState[0]
        var setBusy = busyState[1]
        var keyInput = React.useRef(null)
        var originInput = React.useRef(null)
        var active = React.useRef(false)
        var pending = React.useRef(false)

        function request(action) {
          if (pending.current) return
          var save = action === 'save'
          var clear = action === 'clear'
          var mutate = save || clear
          if (mutate && (!metadata || metadata.environment !== 'absent' || metadata.writable !== true)) return
          var data = null
          if (save) {
            data = { token: keyInput.current.value, origin: trimmed(originInput.current.value) }
            if (!data.token || !data.origin) {
              setFeedback({ kind: 'bad', text: '请同时输入 API Key 和绑定原点' })
              return
            }
          }
          if (clear) {
            if (!window.confirm('移除本插件保存的页面凭据？不会修改环境变量或 vault 内的笔记。')) return
            data = { confirm: true }
          }
          pending.current = true
          setBusy(true)
          setFeedback(null)
          credentialRequest(clear ? '/clear' : '', data)
            .then(function (result) {
              if (!active.current) return
              if (!result || result.ok !== true) {
                var code = result && result.code
                setFeedback({ kind: 'bad', text: code === 'OBSIDIAN_CREDENTIAL_INVALID'
                  ? '请核对完整 API Key（不加 Bearer 前缀、不含空格）和回环绑定原点'
                  : code === 'OBSIDIAN_HTTP_FORBIDDEN'
                    ? '默认只允许 HTTPS；HTTP 需要在启动环境显式开启'
                    : mutate ? '未能确认凭据操作成功；请重新读取凭据状态' : '无法读取 DSH 凭据状态；请确认从 DSH 本机设置页打开' })
                return
              }
              setMetadata(result)
              if (mutate) {
                keyInput.current.value = ''
                if (clear) originInput.current.value = ''
                setFeedback({ kind: 'ok', text: clear ? '页面凭据已移除' : '页面凭据已保存；如需验证，请单独点击「测试连接」' })
                props.onChange()
              }
            })
            .catch(function () {
              if (active.current) setFeedback({ kind: 'bad', text: '无法确认凭据操作结果；请重新读取凭据状态' })
            })
            .finally(function () {
              pending.current = false
              if (active.current) setBusy(false)
            })
        }

        React.useEffect(function () {
          active.current = true
          request('view')
          return function () { active.current = false }
        }, [])

        var environmentManaged = Boolean(metadata && metadata.environment !== 'absent')
        // 只有「环境变量成对有效」才把页面凭据表单整个收起来（值由环境提供，页面无从改）；
        // 环境不完整/无效时仍显示表单，但一律禁用——宿主同样拒绝写入，且不会回退到页面凭据。
        var environmentValid = Boolean(metadata && metadata.environment === 'valid')
        var writable = Boolean(metadata && !environmentManaged && metadata.writable === true)
        var stored = metadata && metadata.settings === 'stored'
        var invalid = metadata && metadata.settings === 'invalid'
        var source = metadata && (metadata.source === 'environment' ? '启动环境变量' : metadata.source === 'settings' ? '配置页' : '未配置')
        var note = function (kind, text) {
          return h('div', { 'data-aml-note': kind, role: kind === 'warn' || kind === 'bad' ? 'alert' : 'status' }, text)
        }
        return h('div', { 'data-aml-card': '', 'data-aml-obsidian-credentials': '' },
          h('h4', { style: { margin: 0 } }, 'Obsidian Local REST API 凭据'),
          h('p', { className: 'desc' }, '凭据单独保存，不写入普通设置，也不会自动试连。更换 Key 或绑定原点时需重新提交完整组合。'),
          metadata ? h('div', null,
            h('div', null, '当前来源：' + source + (metadata.origin ? ' · 生效绑定原点：' + metadata.origin : '')),
            h('div', null, '页面凭据：' + (stored ? '已保存' + (metadata.savedOrigin ? ' · ' + metadata.savedOrigin : '（当前不生效：环境变量优先）') : invalid ? '无效，需重新保存或移除' : metadata.settings === 'missing' ? '未保存' : '不可读取')),
          ) : null,
          metadata && metadata.environment === 'valid'
            ? note('info', 'API Key：已配置 · 来自环境变量（只读）；绑定原点同样来自环境变量。') : null,
          metadata && metadata.environment === 'invalid'
            ? note('warn', '启动环境中的凭据不完整或无效；请成对修正或移除环境变量并重启，当前不会回退到配置页凭据。') : null,
          metadata && !environmentValid && !writable ? note('info', 'DSH 凭据存储不可用或不可写；仍可使用启动环境变量。') : null,
          environmentValid ? null : h('div', { 'data-aml-field': '' },
            h('label', { htmlFor: 'aml-obsidian-api-key' }, 'API Key（不含 Bearer 前缀）'),
            h('input', { id: 'aml-obsidian-api-key', type: 'password', autoComplete: 'new-password', spellCheck: false, maxLength: 4096, disabled: busy || !writable, ref: keyInput }),
          ),
          environmentValid ? null : h('div', { 'data-aml-field': '' },
            h('label', { htmlFor: 'aml-obsidian-bound-origin' }, '绑定原点（应与 REST 原点一致）'),
            h('input', { id: 'aml-obsidian-bound-origin', type: 'text', autoComplete: 'off', spellCheck: false, placeholder: 'https://127.0.0.1:27124', disabled: busy || !writable, ref: originInput }),
          ),
          h('div', { 'data-aml-row': '' },
            environmentValid ? null : h('button', { type: 'button', 'data-aml-btn': '', disabled: busy || !writable, onClick: function () { request('save') } }, stored ? '轮换凭据' : '保存凭据'),
            environmentValid ? null : h('button', { type: 'button', 'data-aml-btn': '', disabled: busy || !writable || !(stored || invalid), onClick: function () { request('clear') } }, '移除页面凭据'),
            h('button', { type: 'button', 'data-aml-btn': '', disabled: busy, onClick: function () { request('view') } }, '重新读取凭据状态'),
          ),
          busy ? note('info', '正在处理凭据…') : null,
          feedback ? note(feedback.kind, feedback.text) : null,
        )
      }

      // ── 面板 ───────────────────────────────────────────────────────────────
      function Panel() {
        var ctx = Panel.ctx
        var form = ctx && ctx.configForms && typeof ctx.configForms.get === 'function' ? ctx.configForms.get(NS) : null
        if (!form && ctx && ctx.configForms && typeof ctx.configForms.get === 'function') form = ctx.configForms.get('include:' + NS)

        var subscribe = React.useCallback(
          function (listener) {
            return form && typeof form.subscribe === 'function' ? form.subscribe(listener) : function () {}
          },
          [form],
        )
        var getSnapshot = React.useCallback(function () {
          return form && typeof form.getSnapshot === 'function' ? form.getSnapshot() : EMPTY
        }, [form])
        var state = useSync(subscribe, getSnapshot)

        var draftPair = React.useState(null)
        var draft = draftPair[0]
        var setDraft = draftPair[1]
        var errPair = React.useState({})
        var errors = errPair[0]
        var setErrors = errPair[1]
        var phasePair = React.useState('idle') // idle | saving | saved | failed
        var phase = phasePair[0]
        var setPhase = phasePair[1]
        var toastPair = React.useState(null) // {kind:'ok'|'bad'|'info', text}
        var toast = toastPair[0]
        var setToast = toastPair[1]
        var statusPair = React.useState(null)
        var status = statusPair[0]
        var setStatus = statusPair[1]
        var testPair = React.useState(null) // {phase, text, kind}
        var test = testPair[0]
        var setTest = testPair[1]
        var advPair = React.useState(false)
        var advanced = advPair[0]
        var setAdvanced = advPair[1]
        var writeTestPair = React.useState(false)
        var writeTest = writeTestPair[0]
        var setWriteTest = writeTestPair[1]

        var refreshStatus = React.useCallback(
          function () {
            jget('/status')
              .then(function (data) {
                setStatus(data)
              })
              .catch(function (error) {
                setStatus({ ok: false, code: 'STATUS_FAILED', message: String(error) })
              })
          },
          [],
        )

        React.useEffect(function () {
          refreshStatus()
        }, [refreshStatus])

        // 第一次进云端模式且镜像还没建过：自动拉一次，免得状态卡一直显示 0 个文件
        var bootstrapped = React.useRef(false)
        React.useEffect(function () {
          if (bootstrapped.current || !status || status.ok !== true) return
          var s = status.status || {}
          if (s.mode === 'cloud' && !s.lastSyncAt) {
            bootstrapped.current = true
            jpost('/refresh', {})
              .then(function () {
                refreshStatus()
              })
              .catch(function () {})
          }
        }, [status, refreshStatus])

        // 保存成功（revision 变了）后清草稿与错误
        React.useEffect(
          function () {
            setDraft(null)
            setErrors({})
          },
          [state.revision],
        )

        var ready = state && state.status === 'ready'
        var values = (ready && state.value) || {}
        var cloudValue = values.cloud || {}
        var localValue = values.local || {}
        var obsidianValue = values.obsidian || {}
        var passwordSet = Boolean(status && status.ok && status.config && status.config.cloud && status.config.cloud.passwordSet)
        // 环境变量提供的字段：显示生效值、设为只读，且绝不进保存/试连请求体。
        var statusConfig = (status && status.config) || {}
        /** 宿主状态是否已取到：没取到就无法知道哪些字段由环境变量提供，此时绝不能提交 Obsidian 草稿。 */
        var statusReady = Boolean(status && status.config)
        var environmentFields = statusConfig.obsidianEnvironment || {}
        var ENV_FIELD = { obsidianUrl: 'url', obsidianFolder: 'folder', obsidianTimeout: 'timeoutMs', obsidianAccess: 'access' }
        var SERVER_FIELD = { 'obsidian.url': 'obsidianUrl', 'obsidian.folder': 'obsidianFolder', 'obsidian.timeoutMs': 'obsidianTimeout', 'obsidian.access': 'obsidianAccess' }
        function environmentName(key) {
          return ENV_FIELD[key] ? environmentFields[ENV_FIELD[key]] : undefined
        }
        function effectiveObsidian(key) {
          var value = statusConfig.obsidian ? statusConfig.obsidian[ENV_FIELD[key]] : undefined
          return value === undefined || value === null ? '' : value
        }
        /**
         * 页面可改的超时值：只认严格整数文本，其余原样交给宿主判定。
         * 不能在这里四舍五入 —— 否则旧的非法值（abc / 1000.5）会被归一成同一个数，
         * patch 变空、真正的坏值永远写不回去。
         */
        function obsidianTimeoutValue() {
          var text = trimmed(current('obsidianTimeout'))
          return /^\d+$/.test(text) ? Number(text) : text
        }
        /** 只提交页面能改的字段；环境变量提供的字段由宿主按环境取值，不进请求体。 */
        function obsidianDraft() {
          var out = {}
          if (!environmentName('obsidianUrl')) out.url = trimmed(current('obsidianUrl'))
          if (!environmentName('obsidianFolder')) out.folder = trimmed(current('obsidianFolder'))
          if (!environmentName('obsidianTimeout')) out.timeoutMs = obsidianTimeoutValue()
          if (!environmentName('obsidianAccess')) out.access = current('obsidianAccess') || 'read'
          return out
        }

        function current(key) {
          if (draft && Object.prototype.hasOwnProperty.call(draft, key)) return draft[key]
          switch (key) {
            case 'mode':
              return values.mode || 'local'
            case 'localRoot':
              // 兼容字段 root 也要显示出来；留空表示走环境变量/旧配置/默认路径
              return localValue.root || values.root || ''
            case 'url':
              return cloudValue.url || ''
            case 'username':
              return cloudValue.username || ''
            case 'password':
              return ''
            case 'cacheDir':
              return cloudValue.cacheDir || ''
            case 'ttl':
              return cloudValue.refreshTtlMs === undefined ? 60000 : cloudValue.refreshTtlMs
            case 'timeout':
              return cloudValue.timeoutMs === undefined ? 20000 : cloudValue.timeoutMs
            case 'retries':
              return cloudValue.retries === undefined ? 2 : cloudValue.retries
            case 'insecureTls':
              return cloudValue.insecureTls === true
            case 'obsidianUrl':
              return environmentName('obsidianUrl') ? effectiveObsidian('obsidianUrl') : obsidianValue.url || ''
            case 'obsidianFolder':
              return environmentName('obsidianFolder') ? effectiveObsidian('obsidianFolder') : obsidianValue.folder || ''
            case 'obsidianTimeout':
              if (environmentName('obsidianTimeout')) return effectiveObsidian('obsidianTimeout')
              return obsidianValue.timeoutMs === undefined ? 20000 : obsidianValue.timeoutMs
            case 'obsidianAccess':
              return environmentName('obsidianAccess') ? effectiveObsidian('obsidianAccess') : obsidianValue.access || 'read'
            default:
              return ''
          }
        }

        function edit(key, value) {
          // 环境变量提供的字段只读：即使事件绕过 readOnly 传进来也不写草稿。
          if (environmentName(key)) return
          var next = {}
          var base = draft || {}
          for (var k in base) if (Object.prototype.hasOwnProperty.call(base, k)) next[k] = base[k]
          next[key] = value
          setDraft(next)
          if (phase !== 'idle') setPhase('idle')
          if (errors[key]) {
            var cleared = {}
            for (var e in errors) if (Object.prototype.hasOwnProperty.call(errors, e) && e !== key) cleared[e] = errors[e]
            setErrors(cleared)
          }
        }

        /** 前端校验：与宿主侧同一套规则（宿主那份才是权威，这里只为即时反馈）。 */
        function validate() {
          var found = {}
          var mode = current('mode')
          if (mode === 'cloud') {
            var url = trimmed(current('url'))
            if (!url) found.url = '云端模式必须填写 WebDAV 地址'
            else {
              try {
                var parsedDav = new URL(url)
                if (!/^https?:\/\/[^/\\?#]/i.test(url) || /[?#\\\s\u0000-\u001f]/.test(url) ||
                    /^https?:\/\/[^/]*@/i.test(url) || parsedDav.username || parsedDav.password || /\/{2,}/.test(parsedDav.pathname)) {
                  found.url = '请填写有效的 http(s) 目录地址，不带用户信息、查询参数或片段'
                }
              } catch (_) { found.url = '请填写有效的 http(s) WebDAV 目录地址' }
            }
            if (!trimmed(current('username'))) found.username = '云端模式必须填写账号'
            // 换了地址/账号就必须重填密码：旧密码属于旧目标，留着它等于把凭据发给新服务端。
            var urlChanged = trimmed(current('url')) !== trimmed(cloudValue.url)
            var userChanged = trimmed(current('username')) !== trimmed(cloudValue.username)
            if (!current('password')) {
              if (!passwordSet) found.password = '云端模式必须填写密码'
              else if (urlChanged || userChanged) found.password = '换了地址/账号，请重新填写密码'
            }
            var cacheDir = trimmed(current('cacheDir'))
            if (cacheDir && !isAbsolutePath(cacheDir)) found.cacheDir = '镜像目录必须是绝对路径'
            var ttl = intOr(current('ttl'), -1)
            if (ttl < 0 || ttl > 3600000) found.ttl = '刷新间隔需在 0–3600000 毫秒之间'
            var timeout = intOr(current('timeout'), -1)
            if (timeout < 1000 || timeout > 600000) found.timeout = '超时需在 1000–600000 毫秒之间'
            var retries = intOr(current('retries'), -1)
            if (retries < 0 || retries > 5) found.retries = '重试次数需在 0–5 之间'
          } else if (mode === 'obsidian') {
            // 普通 Obsidian 设置只校验四个公开字段；凭据走单独的操作。
            // 各模式的校验互不触发：local / cloud 的规则只在对应模式检查。
            // 环境变量提供的字段由宿主按环境取值并判定，这里一律不校验（它们只读，校验也改不了）。
            if (!environmentName('obsidianUrl')) {
              var obsUrl = trimmed(current('obsidianUrl'))
              if (!obsUrl) found.obsidianUrl = 'Obsidian 模式必须填写 REST 原点'
              else if (!isLoopbackOrigin(obsUrl)) found.obsidianUrl = '必须是字面回环地址'
            }
            if (!environmentName('obsidianFolder')) {
              var obsFolder = trimmed(current('obsidianFolder'))
              if (!isValidVaultRelative(obsFolder)) found.obsidianFolder = '必须是 vault 内相对子目录'
            }
            if (!environmentName('obsidianTimeout')) {
              var obsTimeout = obsidianTimeoutValue()
              if (!Number.isInteger(obsTimeout) || obsTimeout < 1000 || obsTimeout > 60000) {
                found.obsidianTimeout = '超时需为 1000–60000 之间的整数（毫秒）'
              }
            }
            if (!environmentName('obsidianAccess')) {
              var obsAccess = current('obsidianAccess')
              if (obsAccess !== 'read' && obsAccess !== 'create' && obsAccess !== 'update') found.obsidianAccess = '权限只能是 read / create / update'
            }
          } else {
            // 留空是合法的：宿主会按 AGENTMEMORY_ROOT → 旧配置 localRoot → 默认路径解析。
            // 这里只校验"填了就必须是绝对路径"，与 lib/config.mjs 的规则保持一致。
            var root = trimmed(current('localRoot'))
            if (root && !isAbsolutePath(root)) found.localRoot = '库根目录必须是绝对路径（以 / 开头）'
          }
          return found
        }

        /** 只把真正改过的字段发给宿主（数组/对象形式的 patch 宿主会做深合并）。 */
        function operations() {
          var ops = []
          var mode = current('mode')
          if (mode !== (values.mode || 'local')) ops.push({ op: 'set', path: ['mode'], value: mode })
          var root = trimmed(current('localRoot'))
          var rootBaseline = trimmed(localValue.root || values.root)
          if (root !== rootBaseline) {
            // 面板里显示的是兼容字段 root、而 local.root 还是空的时候，清空它只能
            // 用 unset 取消兼容字段，否则保存后基线又回到旧值、按钮永远灰不下去。
            if (root === '' && !trimmed(localValue.root) && trimmed(values.root)) {
              ops.push({ op: 'unset', path: ['root'] })
            } else {
              ops.push({ op: 'set', path: ['local', 'root'], value: root })
            }
          }
          var url = trimmed(current('url'))
          var urlChanged = url !== trimmed(cloudValue.url)
          if (urlChanged) ops.push({ op: 'set', path: ['cloud', 'url'], value: url })
          var username = trimmed(current('username'))
          var userChanged = username !== trimmed(cloudValue.username)
          if (userChanged) ops.push({ op: 'set', path: ['cloud', 'username'], value: username })
          var typedPassword = current('password')
          if (typedPassword) {
            ops.push({ op: 'set', path: ['cloud', 'password'], value: typedPassword })
            // 记住这份密码是给哪个目标填的：以后地址/账号再变，运行时就能判定它过期
            ops.push({ op: 'set', path: ['cloud', 'passwordFor'], value: { url: url, username: username } })
          } else if ((urlChanged || userChanged) && passwordSet) {
            // 双保险：即使校验被绕过，也不让旧密码跟着新目标走下去
            ops.push({ op: 'unset', path: ['cloud', 'password'] })
            ops.push({ op: 'unset', path: ['cloud', 'passwordFor'] })
          }
          var cacheDir = trimmed(current('cacheDir'))
          if (cacheDir !== trimmed(cloudValue.cacheDir)) ops.push({ op: 'set', path: ['cloud', 'cacheDir'], value: cacheDir })
          var ttl = intOr(current('ttl'), 60000)
          if (ttl !== intOr(cloudValue.refreshTtlMs, 60000)) ops.push({ op: 'set', path: ['cloud', 'refreshTtlMs'], value: ttl })
          var timeout = intOr(current('timeout'), 20000)
          if (timeout !== intOr(cloudValue.timeoutMs, 20000)) ops.push({ op: 'set', path: ['cloud', 'timeoutMs'], value: timeout })
          var retries = intOr(current('retries'), 2)
          if (retries !== intOr(cloudValue.retries, 2)) ops.push({ op: 'set', path: ['cloud', 'retries'], value: retries })
          var insecure = current('insecureTls') === true
          if (insecure !== (cloudValue.insecureTls === true)) ops.push({ op: 'set', path: ['cloud', 'insecureTls'], value: insecure })
          var obsUrl = trimmed(current('obsidianUrl'))
          if (!environmentName('obsidianUrl') && obsUrl !== trimmed(obsidianValue.url)) ops.push({ op: 'set', path: ['obsidian', 'url'], value: obsUrl })
          var obsFolder = trimmed(current('obsidianFolder'))
          if (!environmentName('obsidianFolder') && obsFolder !== trimmed(obsidianValue.folder)) ops.push({ op: 'set', path: ['obsidian', 'folder'], value: obsFolder })
          var obsTimeout = obsidianTimeoutValue()
          var obsTimeoutSaved = trimmed(obsidianValue.timeoutMs === undefined ? 20000 : obsidianValue.timeoutMs)
          if (!environmentName('obsidianTimeout') && String(obsTimeout) !== obsTimeoutSaved) {
            ops.push({ op: 'set', path: ['obsidian', 'timeoutMs'], value: obsTimeout })
          }
          var obsAccess = current('obsidianAccess') || 'read'
          if (!environmentName('obsidianAccess') && obsAccess !== (obsidianValue.access || 'read')) ops.push({ op: 'set', path: ['obsidian', 'access'], value: obsAccess })
          return ops
        }

        function save() {
          if (!ready || state.writable === false || phase === 'saving' || !dirty) return
          var found = validate()
          if (Object.keys(found).length) {
            setErrors(found)
            setPhase('failed')
            setToast({ kind: 'bad', text: '还有必填项没填对，见输入框下方的提示' })
            return
          }
          var ops = operations()
          if (!ops.length) {
            setPhase('saved')
            setToast({ kind: 'info', text: '没有改动，未写入配置' })
            return
          }
          setPhase('saving')
          setErrors({})
          setToast(null)
          var mode = current('mode')
          if (mode === 'obsidian' && !statusReady) {
            // 状态没取到时 environmentFields 是空的：此时提交会把被环境覆盖的字段写进休眠页面配置。
            setPhase('failed')
            setToast({ kind: 'bad', text: '还没取到宿主状态，无法确认哪些字段由环境变量提供；请稍候重试（未写入配置）' })
            return
          }
          // Obsidian 保存前先让宿主按同一套规则（含环境变量覆盖）校验一遍：
          // 环境变量提供的字段不出现在请求体里，宿主用环境值补齐后判定必填。
          var checked = mode === 'obsidian' ? jpost('/validate-obsidian', { obsidian: obsidianDraft() }) : Promise.resolve({ ok: true })
          checked
            .then(function (result) {
              if (!result || result.ok !== true) {
                var serverErrors = {}
                var items = (result && result.errors) || []
                for (var i = 0; i < items.length; i += 1) {
                  var key = SERVER_FIELD[items[i] && items[i].field]
                  if (key && !serverErrors[key]) serverErrors[key] = items[i].message
                }
                setErrors(serverErrors)
                setPhase('failed')
                setToast(
                  Object.keys(serverErrors).length
                    ? { kind: 'bad', text: '还有必填项没填对，见输入框下方的提示' }
                    : {
                        kind: 'bad',
                        text:
                          '保存前校验未通过：' +
                          String((result && (result.message || result.code)) || '宿主未返回校验结果') +
                          '（未写入配置）',
                      },
                )
                return null
              }
              return form.mutate(ops, state.revision)
            })
            .then(function (accepted) {
              if (accepted === null) return
              if (!accepted) {
                setPhase('failed')
                setToast({ kind: 'bad', text: '保存失败：宿主拒绝了这次写入（设置可能在别处被改过，请重试）' })
                refreshStatus()
                return
              }
              setPhase('saved')
              setToast({
                kind: 'ok',
                text: '已保存，后端已切换到「' + (mode === 'cloud' ? '云端（WebDAV）' : mode === 'obsidian' ? 'Obsidian' : '本地目录') + '」模式',
              })
              setDraft(null)
              refreshStatus()
            })
            .catch(function (error) {
              setPhase('failed')
              setToast({ kind: 'bad', text: '保存失败：' + String((error && error.message) || error) })
              refreshStatus()
            })
        }

        function runTest() {
          if (test && test.phase === 'running') return
          var found = validate()
          if (Object.keys(found).length) {
            setErrors(found)
            setTest({ phase: 'failed', kind: 'bad', text: '先把必填项填对再测试' })
            return
          }
          setTest({ phase: 'running', text: '正在连接…' })
          var payload = { mode: current('mode') }
          if (payload.mode === 'local') payload.local = { root: trimmed(current('localRoot')) }
          if (payload.mode === 'cloud') {
            payload.cloud = {
              url: trimmed(current('url')),
              username: trimmed(current('username')),
              password: current('password'),
              cacheDir: trimmed(current('cacheDir')),
              refreshTtlMs: intOr(current('ttl'), 60000),
              timeoutMs: intOr(current('timeout'), 20000),
              retries: intOr(current('retries'), 2),
              insecureTls: current('insecureTls') === true,
            }
            payload.write = writeTest === true
          }
          if (payload.mode === 'obsidian') {
            if (!statusReady) {
              setTest({ phase: 'failed', kind: 'bad', text: '还没取到宿主状态，无法确认哪些字段由环境变量提供；请稍候重试' })
              return
            }
            // Obsidian 只送四个公开字段，且永远不做 WebDAV 写探针。
            // Obsidian 只送页面能改的公开字段（环境变量提供的字段由宿主按环境取值），
            // 且永远不做 WebDAV 写探针。
            payload.obsidian = obsidianDraft()
          }
          jpost('/test', payload)
            .then(function (data) {
              if (data && data.ok) {
                var bits = []
                var kind = 'ok'
                if (data.mode === 'obsidian') {
                  // 认证成功 ≠ 目录可读：上游对「目录不存在」和「目录没有被索引的后代」
                  // 都回 404，这里只能如实说「未确认」，不能替它下结论。
                  var fc = data.folderCheck || {}
                  bits.push('服务认证 ✓')
                  if (data.authenticated === false) {
                    bits[0] = '服务认证 ✗'
                    kind = 'bad'
                  }
                  if (fc.status === 'ok') bits.push('目录可读 ✓')
                  else if (fc.status === 'empty') bits.push('目录可读 ✓（暂无笔记）')
                  else if (fc.status === 'undetermined') {
                    bits.push('目录可读 未确认')
                    kind = 'info'
                  } else {
                    bits.push('目录可读 未确认')
                    kind = 'info'
                  }
                } else {
                  bits.push('读取 ✓')
                  if (data.write === null) bits.push('写入未测试')
                  if (data.write === true) bits.push('写入 ✓')
                  if (data.write === false) {
                    bits.push('写入 ✗（' + (data.writeCode || '无权限') + '）')
                    kind = 'bad'
                  }
                }
                setTest({
                  phase: 'done',
                  kind: kind,
                  text: '连接成功：' + bits.join('，') + ' · 延迟 ' + (data.latencyMs || 0) + 'ms',
                })
              } else {
                setTest({
                  phase: 'failed',
                  kind: 'bad',
                  text: (data && data.code ? data.code + '：' : '') + ((data && data.message) || '连接失败'),
                })
              }
            })
            .catch(function (error) {
              setTest({ phase: 'failed', kind: 'bad', text: '请求测试接口失败：' + String((error && error.message) || error) })
            })
        }

        function importLegacy() {
          jget('/legacy?secret=1')
            .then(function (data) {
              if (!data || data.ok !== true || data.found !== true) {
                setToast({ kind: 'info', text: (data && data.message) || '没有找到旧配置' })
                return
              }
              var next = {}
              var base = draft || {}
              for (var k in base) if (Object.prototype.hasOwnProperty.call(base, k)) next[k] = base[k]
              next.mode = 'cloud'
              next.url = data.url || next.url || ''
              next.username = data.username || next.username || ''
              if (data.password) next.password = data.password
              setDraft(next)
              setPhase('idle')
              setToast({
                kind: 'info',
                text: data.passwordSet
                  ? '已填入旧配置的地址/账号；密码不会回传，请手动填写后再保存'
                  : '已填入旧配置（~/.config/agentmemory-webdav.json），确认后点保存',
              })
            })
            .catch(function (error) {
              setToast({ kind: 'bad', text: '读取旧配置失败：' + String((error && error.message) || error) })
            })
        }

        function forceRefresh() {
          setToast({ kind: 'info', text: '正在刷新…' })
          jpost('/refresh', {})
            .then(function (data) {
              if (data && data.ok) {
                var result = data.result || {}
                setToast({
                  kind: 'ok',
                  text:
                    data.mode === 'cloud'
                      ? '已刷新镜像：检查 ' + (result.checked || 0) + ' 个、下载 ' + (result.downloaded || 0) + ' 个、删除 ' + (result.deleted || 0) + ' 个'
                      : '本地模式无需刷新（读的就是磁盘）',
                })
              } else {
                setToast({ kind: 'bad', text: (data && data.code ? data.code + '：' : '') + ((data && data.message) || '刷新失败') })
              }
              refreshStatus()
            })
            .catch(function (error) {
              setToast({ kind: 'bad', text: '刷新失败：' + String((error && error.message) || error) })
            })
        }

        // ── 渲染 ─────────────────────────────────────────────────────────────
        var mode = current('mode')

        /**
         * 初始值基线：全部取自宿主当前值（保存成功后 state.value 更新 ⇒ 基线自动前移）。
         * 文本一律 trim；数字统一成字符串比较（这样用户输 "abc" 也算改动，能看到校验提示）。
         */
        function baselineFrom(v) {
          var cloud = (v && v.cloud) || {}
          var local = (v && v.local) || {}
          var obsidian = (v && v.obsidian) || {}
          return {
            mode: v.mode || 'local',
            localRoot: trimmed(local.root || v.root || ''),
            url: trimmed(cloud.url),
            username: trimmed(cloud.username),
            password: '',
            cacheDir: trimmed(cloud.cacheDir),
            ttl: String(intOr(cloud.refreshTtlMs, 60000)),
            timeout: String(intOr(cloud.timeoutMs, 20000)),
            retries: String(intOr(cloud.retries, 2)),
            insecureTls: cloud.insecureTls === true,
            obsidianUrl: trimmed(obsidian.url),
            obsidianFolder: trimmed(obsidian.folder),
            obsidianTimeout: String(intOr(obsidian.timeoutMs, 20000)),
            obsidianAccess: obsidian.access || 'read',
          }
        }

        function currentValue(key) {
          var value = current(key)
          if (key === 'insecureTls') return value === true
          return trimmed(value)
        }

        var baseline = baselineFrom(values)
        var dirtyKeys = []
        for (var fi = 0; fi < EDITABLE_FIELDS.length; fi += 1) {
          var fieldKey = EDITABLE_FIELDS[fi].key
          // 环境变量提供的字段页面改不了，也不参与「有改动」判定（否则永远灰不下去）。
          if (environmentName(fieldKey)) continue
          if (currentValue(fieldKey) !== baseline[fieldKey]) dirtyKeys.push(fieldKey)
        }
        var dirty = dirtyKeys.length > 0

        /** 撤销全部未保存改动：清空草稿与错误，回到宿主当前值。 */
        function resetDraft() {
          setDraft(null)
          setErrors({})
          setPhase('idle')
          setToast({ kind: 'info', text: '已撤销未保存的改动' })
        }
        var children = [
          h('h3', { key: 't' }, '资料库 · 存储模式'),
          h(
            'p',
            { key: 'd', className: 'desc' },
            '本地模式读写本机目录；云端模式以 WebDAV 为真源，检索/列表走本地镜像缓存；Obsidian 模式经 Local REST API 访问 vault 内配置的子目录。切换后下一次工具调用立即生效，不需要重启。',
          ),
        ]

        if (!form) {
          children.push(
            h('div', { key: 'noform', 'data-aml-note': 'info' }, '当前部署没有提供设置表单（configForms 不可用），请直接改 profile 的 cordis.patch.yml。'),
          )
        } else if (!ready) {
          children.push(h('div', { key: 'loading', 'data-aml-note': 'info' }, '读取设置中…'))
        } else {
          children.push(
            h(
              'div',
              { key: 'seg', 'data-aml-seg': '' },
              h('button', { type: 'button', 'data-on': mode === 'local' ? '1' : '0', onClick: function () { edit('mode', 'local') } }, '本地模式'),
              h('button', { type: 'button', 'data-on': mode === 'cloud' ? '1' : '0', onClick: function () { edit('mode', 'cloud') } }, '云端模式（WebDAV）'),
              h('button', { type: 'button', 'data-on': mode === 'obsidian' ? '1' : '0', onClick: function () { edit('mode', 'obsidian') } }, 'Obsidian'),
            ),
          )

          if (mode === 'local') {
            children.push(
              h(
                'div',
                { key: 'local', 'data-aml-card': '' },
                field({
                  id: 'localRoot',
                  label: '库根目录（绝对路径）',
                  required: true,
                  value: current('localRoot'),
                  placeholder: (status && status.config && status.config.local && status.config.local.effectiveRoot) || '/root/copyparty/library/Obsidian/AgentMemory',
                  hint:
                    '资料库 .md 所在目录；留空按 AGENTMEMORY_ROOT → 旧配置 localRoot → 默认路径解析。生效值：' +
                    ((status && status.config && status.config.local && status.config.local.effectiveRoot) || '未解析'),
                  error: errors.localRoot,
                  onChange: function (v) { edit('localRoot', v) },
                }),
                h(
                  'p',
                  { className: 'desc' },
                  '兼容性：旧配置里的顶层 root 仍然有效（local.root 优先）；留空时按 AGENTMEMORY_ROOT → 旧 WebDAV 配置的 localRoot → 默认路径解析。',
                ),
                values.root && !localValue.root
                  ? h(
                      'p',
                      { 'data-aml-note': 'info' },
                      '当前生效值来自兼容字段 root：' + values.root + '。在上面填了新路径并保存后，local.root 优先生效。',
                    )
                  : null,
              ),
            )
          } else if (mode === 'obsidian') {
            children.push(
              h(
                'div',
                { key: 'obsidian', 'data-aml-card': '' },
                field({
                  id: 'obsidianUrl',
                  label: 'REST 原点',
                  required: true,
                  value: current('obsidianUrl'),
                  placeholder: 'https://127.0.0.1:27124',
                  readOnly: Boolean(environmentName('obsidianUrl')),
                  envName: environmentName('obsidianUrl'),
                  hint: 'Obsidian Local REST API 的 REST 原点（不是 /mcp/）。更改这里不会重绑已保存的 API Key。',
                  error: errors.obsidianUrl,
                  onChange: function (v) { edit('obsidianUrl', v) },
                }),
                field({
                  id: 'obsidianFolder',
                  label: 'Vault 子目录',
                  required: true,
                  value: current('obsidianFolder'),
                  placeholder: 'AgentMemory',
                  readOnly: Boolean(environmentName('obsidianFolder')),
                  envName: environmentName('obsidianFolder'),
                  hint: 'vault 内已存在的非根子目录（相对路径，如 AgentMemory）；不会自动创建目录。',
                  error: errors.obsidianFolder,
                  onChange: function (v) { edit('obsidianFolder', v) },
                }),
                h(
                  'div',
                  { 'data-aml-row': '' },
                  field({
                    id: 'obsidianTimeout',
                    label: '请求超时（毫秒）',
                    type: 'number',
                    value: current('obsidianTimeout'),
                    readOnly: Boolean(environmentName('obsidianTimeout')),
                    envName: environmentName('obsidianTimeout'),
                    hint: '1000–60000，约束一次工具调用的整个网络操作',
                    error: errors.obsidianTimeout,
                    onChange: function (v) { edit('obsidianTimeout', v) },
                  }),
                  field({
                    id: 'obsidianAccess',
                    label: '请求权限上限',
                    value: current('obsidianAccess'),
                    readOnly: Boolean(environmentName('obsidianAccess')),
                    envName: environmentName('obsidianAccess'),
                    options: [
                      { value: 'read', label: 'read（只读）' },
                      { value: 'create', label: 'create（允许创建）' },
                      { value: 'update', label: 'update（允许更新）' },
                    ],
                    hint: '只是请求的权限上限，不代表实际写能力。',
                    error: errors.obsidianAccess,
                    onChange: function (v) { edit('obsidianAccess', v) },
                  }),
                ),
                h(
                  'p',
                  { className: 'desc' },
                  'Obsidian 模式只访问配置的 vault 子目录：不跑本地 publish、不做镜像刷新。保存凭据不会开放写权限。',
                ),
              ),
            )
            children.push(h(ObsidianCredentials, { key: 'obsidian-credentials', onChange: refreshStatus }))
          } else {
            children.push(
              h(
                'div',
                { key: 'cloud', 'data-aml-card': '' },
                field({
                  id: 'url',
                  label: 'WebDAV 地址',
                  required: true,
                  value: current('url'),
                  placeholder: 'https://dav.example.com/dav/AgentMemory/',
                  hint: '要指到库目录本身（不是服务器根），建议以 / 结尾。',
                  error: errors.url,
                  onChange: function (v) { edit('url', v) },
                }),
                field({
                  id: 'username',
                  label: '账号',
                  required: true,
                  value: current('username'),
                  placeholder: 'WebDAV 用户名',
                  error: errors.username,
                  onChange: function (v) { edit('username', v) },
                }),
                field({
                  id: 'password',
                  label: '密码 / 应用密码',
                  required: !passwordSet,
                  type: 'password',
                  value: current('password'),
                  placeholder: passwordSet ? '已保存（留空表示不修改）' : 'WebDAV 密码',
                  hint: passwordSet ? '密码只写不回显；要换密码直接输入新的。' : '保存在 DSH 的插件配置里（profile 补丁），注意该文件的权限。',
                  error: errors.password,
                  onChange: function (v) { edit('password', v) },
                }),
                h(
                  'details',
                  {
                    key: 'adv',
                    'data-aml-adv': '',
                    open: advanced,
                    onToggle: function (event) { setAdvanced(Boolean(event.currentTarget.open)) },
                  },
                  h('summary', null, '高级（镜像目录 / 刷新间隔 / 超时 / 重试 / TLS）'),
                  field({
                    id: 'cacheDir',
                    label: '本地镜像目录',
                    value: current('cacheDir'),
                    placeholder: (status && status.config && status.config.cloud && status.config.cloud.cacheDir) || '留空=~/.cache/dsh-agentmemory-library/<身份哈希：URL+账号>',
                    hint: '远端文件的本地缓存；删掉它等于强制全量重新同步。',
                    error: errors.cacheDir,
                    onChange: function (v) { edit('cacheDir', v) },
                  }),
                  h(
                    'div',
                    { 'data-aml-row': '' },
                    field({
                      id: 'ttl',
                      label: '刷新间隔（毫秒）',
                      type: 'number',
                      value: current('ttl'),
                      hint: '0 = 每次工具调用都对账',
                      error: errors.ttl,
                      onChange: function (v) { edit('ttl', v) },
                    }),
                    field({
                      id: 'timeout',
                      label: '请求超时（毫秒）',
                      type: 'number',
                      value: current('timeout'),
                      error: errors.timeout,
                      onChange: function (v) { edit('timeout', v) },
                    }),
                    field({
                      id: 'retries',
                      label: '重试次数',
                      type: 'number',
                      value: current('retries'),
                      error: errors.retries,
                      onChange: function (v) { edit('retries', v) },
                    }),
                  ),
                  h(
                    'label',
                    { 'data-aml-row': '', style: { fontSize: '12px', gap: '6px' } },
                    h('input', {
                      type: 'checkbox',
                      checked: current('insecureTls') === true,
                      onChange: function (event) { edit('insecureTls', Boolean(event.target.checked)) },
                    }),
                    '跳过 TLS 证书校验（仅自签名/内网服务器）',
                  ),
                ),
                h(
                  'div',
                  { key: 'legacy', 'data-aml-row': '' },
                  h('button', { type: 'button', 'data-aml-btn': '', onClick: importLegacy }, '从 ~/.config/agentmemory-webdav.json 导入'),
                ),
              ),
            )
          }

          // 未保存改动提示：放在按钮正上方，任何控件一改就出现，保存成功/撤销后消失。
          if (dirty) {
            children.push(
              h(
                'div',
                { key: 'dirty', 'data-aml-dirty': '', 'data-aml-note': 'warn', role: 'status', 'aria-live': 'polite' },
                '有 ' +
                  dirtyKeys.length +
                  ' 项未保存的改动 —— 点「保存设置」让它生效（或点「撤销改动」还原）',
              ),
            )
          }

          children.push(
            h(
              'div',
              { key: 'actions', 'data-aml-row': '' },
              h(
                'button',
                {
                  type: 'button',
                  'data-aml-btn': '',
                  'data-primary': '1',
                  // 未改动时禁用；保存失败/校验失败时 draft 仍在 ⇒ dirty 仍为 true ⇒ 保持可点
                  disabled: phase === 'saving' || state.writable === false || !dirty,
                  onClick: save,
                },
                phase === 'saving' ? '保存中…' : '保存设置',
              ),
              h(
                'button',
                { type: 'button', 'data-aml-btn': '', disabled: !dirty || phase === 'saving', onClick: resetDraft },
                '撤销改动',
              ),
              h('button', { type: 'button', 'data-aml-btn': '', onClick: runTest, disabled: test && test.phase === 'running' }, '测试连接'),
              mode === 'cloud'
                ? h(
                    'label',
                    { style: { fontSize: '11.5px', display: 'inline-flex', gap: '5px', alignItems: 'center' } },
                    h('input', { type: 'checkbox', checked: writeTest, onChange: function (e) { setWriteTest(Boolean(e.target.checked)) } }),
                    '同时测试写入',
                  )
                : null,
              // Obsidian 不做 WebDAV 写探针，也没有镜像可刷新 —— 刷新按钮整颗不显示。
              mode !== 'obsidian'
                ? h('button', { type: 'button', 'data-aml-btn': '', onClick: forceRefresh }, mode === 'cloud' ? '立即刷新镜像' : '刷新状态')
                : null,
            ),
          )

          if (toast) children.push(h('div', { key: 'toast', 'data-aml-note': toast.kind, role: 'status' }, toast.text))
          if (test) children.push(h('div', { key: 'test', 'data-aml-note': test.kind || 'info', role: 'status' }, test.text))
        }

        // 状态卡
        if (status) {
          if (status.ok === false && status.errors && status.errors.length) {
            children.push(
              h(
                'div',
                { key: 'cfgerr', 'data-aml-note': 'bad' },
                '配置不完整：' + status.errors.map(function (e) { return e.label + ' — ' + e.message }).join('；'),
              ),
            )
          }
          if (status.ok === true) {
            var s = status.status || {}
            // 配置里存了 obsidian 字段但当前不是 obsidian 模式：只展示非秘密配置摘要。
            var cfgObsidian = status.config && status.config.obsidian ? status.config.obsidian : null
            children.push(
              h(
                'div',
                { key: 'status', 'data-aml-card': '' },
                h('div', { style: { fontWeight: 600, fontSize: '12.5px' } }, '当前状态 · ' + (s.mode === 'cloud' ? '云端（WebDAV）' : s.mode === 'obsidian' ? 'Obsidian' : '本地目录')),
                h(
                  'div',
                  { 'data-aml-kv': '' },
                  s.mode !== 'obsidian' ? h('span', null, '文件数') : null,
                  s.mode !== 'obsidian' ? h('span', null, String(s.files || 0) + '（.md ' + String(s.markdownFiles || 0) + '）') : null,
                  s.mode === 'cloud' ? h('span', null, 'WebDAV') : null,
                  s.mode === 'cloud' ? h('span', { 'data-aml-mono': '' }, String(s.url || '')) : null,
                  s.mode === 'cloud' ? h('span', null, '本地镜像') : null,
                  s.mode === 'cloud' ? h('span', { 'data-aml-mono': '' }, String(s.mirror || '')) : null,
                  s.mode === 'cloud' ? h('span', null, '上次同步') : null,
                  s.mode === 'cloud' ? h('span', null, fmtTime(s.lastSyncAt)) : null,
                  s.mode === 'cloud' ? h('span', null, '密码') : null,
                  s.mode === 'cloud' ? h('span', null, s.passwordSet ? '已保存' : '未保存') : null,
                  s.mode !== 'cloud' && s.mode !== 'obsidian' && s.rootSource ? h('span', null, '来源') : null,
                  s.mode !== 'cloud' && s.mode !== 'obsidian' && s.rootSource ? h('span', null, String(s.rootSource)) : null,
                  s.mode === 'obsidian' ? h('span', null, 'REST 原点') : null,
                  s.mode === 'obsidian' ? h('span', { 'data-aml-mono': '' }, String(s.url || '')) : null,
                  s.mode === 'obsidian' ? h('span', null, 'Vault 目录') : null,
                  s.mode === 'obsidian' ? h('span', { 'data-aml-mono': '' }, String(s.folder || '')) : null,
                  s.mode === 'obsidian' ? h('span', null, '请求权限') : null,
                  s.mode === 'obsidian' ? h('span', null, String(s.access || 'read')) : null,
                  s.mode === 'obsidian' ? h('span', null, '超时') : null,
                  s.mode === 'obsidian' ? h('span', null, String(s.timeoutMs === undefined ? '' : s.timeoutMs) + ' ms') : null,
                ),
                cfgObsidian && s.mode !== 'obsidian'
                  ? h(
                      'div',
                      { 'data-aml-note': 'info' },
                      'Obsidian 配置（当前未启用）：' +
                        (trimmed(cfgObsidian.url) || '未填') +
                        ' · ' +
                        (trimmed(cfgObsidian.folder) || '未填') +
                        ' · 权限 ' +
                        String(cfgObsidian.access || 'read') +
                        ' · ' +
                        String(cfgObsidian.timeoutMs === undefined ? 20000 : cfgObsidian.timeoutMs) +
                        ' ms',
                    )
                  : null,
                s.mode === 'obsidian' && s.writeCapability ? h('div', { 'data-aml-note': 'info' }, writeCapabilityNote(s.writeCapability)) : null,
                s.warning
                  ? h('div', { 'data-aml-note': 'bad' }, (s.warning.code ? s.warning.code + '：' : '') + String(s.warning.message || ''))
                  : null,
                s.lastError
                  ? h('div', { 'data-aml-note': 'bad' }, (s.lastError.code ? s.lastError.code + '：' : '') + String(s.lastError.message || ''))
                  : null,
                s.publish && s.publish.supported === false
                  ? h('div', { 'data-aml-note': 'info' }, s.mode === 'obsidian' ? 'Obsidian 模式不跑本地 publish 脚本' : '云端模式不跑本地 publish（索引/服务健康/备份在库主机上做）')
                  : null,
              ),
            )
          } else if (!status.errors) {
            children.push(
              h('div', { key: 'statusbad', 'data-aml-note': 'bad' }, (status.code ? status.code + '：' : '') + String(status.message || '状态读取失败')),
            )
          }
        }

        return h('div', { 'data-aml-panel': '' }, children)
      }

      /** 一个带标签/提示/错误行的输入框（传 options 时渲染成 <select> 三选一）。 */
      function field(props) {
        var readOnly = props.readOnly === true
        var input = props.options
          ? h(
              'select',
              {
                value: props.value === undefined || props.value === null ? '' : String(props.value),
                disabled: readOnly,
                onChange: function (event) {
                  props.onChange(event.target.value)
                },
              },
              props.options.map(function (option) {
                return h('option', { value: option.value, key: option.value }, option.label)
              }),
            )
          : h('input', {
              type: props.type || 'text',
              value: props.value === undefined || props.value === null ? '' : String(props.value),
              placeholder: props.placeholder || '',
              readOnly: readOnly,
              onChange: function (event) {
                props.onChange(event.target.value)
              },
            })
        return h(
          'div',
          { 'data-aml-field': '', key: props.id },
          h('label', null, props.label, props.required ? h('span', { style: { color: 'var(--dsw-alias-state-warn-primary,#ff8a80)' } }, ' *') : null),
          input,
          props.envName ? h('small', { 'data-env': '1' }, '来自环境变量（' + props.envName + '），只读') : null,
          props.error ? h('small', { 'data-err': '1', role: 'alert' }, props.error) : null,
          props.hint && !props.error ? h('small', null, props.hint) : null,
        )
      }

      function apply(ctx) {
        Panel.ctx = ctx
        try {
          var style = document.createElement('style')
          style.setAttribute('data-plugin-css', 'dsh-agentmemory-library')
          style.textContent = CSS
          document.head.appendChild(style)
          if (typeof ctx.effect === 'function') {
            ctx.effect(function () {
              return function () {
                style.remove()
              }
            }, 'dsh-agentmemory-library: 设置页样式')
          }
        } catch (error) {
          /* 样式失败不影响功能 */
        }

        var slots
        try {
          slots = (typeof ctx.get === 'function' ? ctx.get('slots') : undefined) || ctx.slots
        } catch (error) {
          slots = ctx.slots
        }
        if (!slots || typeof slots.inject !== 'function' || typeof slots.register !== 'function') return
        var registered = false
        try {
          slots.inject(SLOT, function () {
            if (registered) return function () {}
            var dispose = slots.register(
              { name: SLOT, id: NS, order: 35, label: '资料库' },
              function () {
                return h(Panel)
              },
            )
            registered = true
            return function () {
              registered = false
              try {
                dispose()
              } catch (error) {
                /* 已经撤过了 */
              }
            }
          })
        } catch (error) {
          /* 没有设置页槽位就算了；原生「插件设置」仍能编辑（字段都标了 volatile） */
        }
      }

      return { inject: ['slots', 'configForms'], apply: apply }
    },
  })
})()