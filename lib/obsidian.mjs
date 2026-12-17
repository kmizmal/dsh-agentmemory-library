/**
 * Obsidian 第三后端（共享只读阶段）：库范围、检索/列举/读取语义、工具版本与写闸。
 *
 * 分层（设计文档为权威）：
 * - lib/obsidian-config.mjs   纯配置判定（原点/路径/启动环境凭据配对）
 * - lib/obsidian-http.mjs     出站安全与 REST 协议（原点绑定、预算、错误净化）
 * - lib/obsidian.mjs（本文件） 后端语义：目录枚举、并发受限读取、与本地 search
 *   完全同形的检索结果、不透明工具 version、fail-closed 写方法
 *
 * 关键约定：
 * - 每个出站方法一次调用一个 ObsidianBudget（时限 + 各维度上限）；触顶/超时抛
 *   OBSIDIAN_BUDGET_EXCEEDED / OBSIDIAN_TIMEOUT，绝不返回部分成功。
 * - limit 只截断返回，不是扫描上限：检索与全库列举必须扫完整个配置目录。
 * - 工具 version = HMAC-SHA256(实例随机密钥, path + '\n' + 上游内容版本) 的
 *   base64url：绑定路径与内容版本，JSON 表示（HTTP ETag）变化不影响它；实例
 *   销毁（密钥与登记表随之消失）即全部失效。写闸用 versionRegistry 把工具
 *   version 解包回上游版本（create 成功后同样登记，供任务 6 的更新闸消费）。
 * - 写方法（任务 3 起）：更新形态（overwrite/append/replace/ifMatch）一律
 *   OBSIDIAN_UPDATE_NOT_PERMITTED（更新闸任务 6 才开放）；create 走「隔离声明 +
 *   版本白名单 + 父目录规范拼写核验 → If-None-Match: * 条件 PUT」的串行队列，
 *   实例退役（retire()）即取消排队中的写。任何路径都绝不自动重试。
 * - 遍历只消费合法直接子项（client 层已校验条目）；枚举对齐本地 allMarkdown 的
 *   语义：小写 `.md` 后缀、跳过索引生成物，保证与本地检索结果 parity。
 */
import { createHmac, randomBytes } from 'node:crypto'
import { GENERATED_FILES, LibraryError } from './paths.mjs'
import { resolveObsidianConfig, validateVaultRelative } from './obsidian-config.mjs'
import { ObsidianBudget, ObsidianClient } from './obsidian-http.mjs'
import { comparePaths, formatReadDocument, listLimit, listMetadata, pickDocumentPath, QUERY_LIMITS, searchDocuments } from './search.mjs'
import { validateChange } from './note-format.mjs'

/** 工具版本登记表上限（FIFO）：任务 3 的写闸按它把 ifMatch 解包回上游版本。 */
const VERSION_REGISTRY_LIMIT = 512

export class ObsidianBackend {
  #versionKey = null
  #verifiedVersions = new Set()
  /** 实例退役标记：配置一变即置位，排队中/未开始的写请求在队列入口与 beforeSend 位取消。 */
  #retired = false
  /** 实例级写串行队列：从「目标核验」到「PUT 完成」整体串行（同实例并发写依次执行）。 */
  #writeQueue = Promise.resolve()

  /**
   * @param {object} effective `config.mjs` 的生效值（mode=obsidian）
   * @param {object} [opts]
   * @param {(msg:string)=>void} [opts.logger]
   * @param {object} [opts.client] 注入的 ObsidianClient（测试用；生产路径从
   *                               effective.obsidian + 启动环境解析并自建）
   * @param {Iterable<string>} [opts.verifiedPluginVersions] 已实证的插件版本白名单
   *                               （测试注入模拟隔离实证；生产接线不传 = 未解锁）
   */
  constructor(effective, { logger, client, verifiedPluginVersions, resolvedObsidian } = {}) {
    this.mode = 'obsidian'
    this.effective = effective
    this.log = logger ?? (() => {})
    this.publishSupported = false
    this.publishNote =
      'obsidian 模式不支持本地 publish 脚本：真源在 Obsidian vault，_索引.md 等生成物由 vault 侧维护；' +
      '在此模式调用 library_publish 会返回 PUBLISH_OBSIDIAN_UNSUPPORTED'

    const obsidian = effective?.obsidian ?? {}
    this.timeoutMs = obsidian.timeoutMs
    this.access = obsidian.access
    /** 构造绝不抛：配置解析失败暂存到这里，由 ensureReady() 抛出（library_status 也能给出可读错误）。 */
    this.configError = null
    this.exclusiveWriteScope = null

    // 每实例随机版本签名密钥：实例销毁即全部工具版本失效
    this.#versionKey = randomBytes(32)
    this.#verifiedVersions = new Set(
      verifiedPluginVersions && typeof verifiedPluginVersions[Symbol.iterator] === 'function'
        ? [...verifiedPluginVersions].filter((version) => typeof version === 'string' && version !== '')
        : [],
    )
    /** 工具 version → {path, upstream}，有界 FIFO；任务 3 的写闸消费。 */
    this.versionRegistry = new Map()

    if (client) {
      // 测试注入：不读启动环境，直接采用注入 client 与生效配置的普通字段
      this.client = client
      this.origin = typeof client.origin === 'string' ? client.origin : obsidian.origin || obsidian.url || ''
      this.folderSegments =
        Array.isArray(obsidian.folderSegments) && obsidian.folderSegments.length
          ? [...obsidian.folderSegments]
          : Array.isArray(client.folderSegments)
            ? [...client.folderSegments]
            : null
    } else {
      // DSH 提供当前凭据快照；独立 MCP 直接解析启动环境，错误暂存到 ensureReady。
      let resolved = null
      try {
        resolved = resolvedObsidian ?? resolveObsidianConfig(obsidian, process.env)
      } catch (error) {
        this.configError = error
      }
      if (resolved) {
        this.client = new ObsidianClient({
          origin: resolved.origin,
          folderSegments: resolved.folderSegments,
          token: resolved.token,
          tokenOrigin: resolved.tokenOrigin,
          timeoutMs: resolved.timeoutMs,
          allowHttp: resolved.allowHttp,
        })
        this.origin = resolved.origin
        this.folderSegments = [...resolved.folderSegments]
        this.exclusiveWriteScope = resolved.exclusiveWriteScope
      } else {
        this.client = null
        this.origin = obsidian.origin || obsidian.url || ''
        this.folderSegments = Array.isArray(obsidian.folderSegments) ? obsidian.folderSegments : null
      }
    }
  }

  /** 后端标识（工具结果里带出来）：库内相对根 + 原点，无 secret。 */
  describe() {
    return {
      mode: 'obsidian',
      root: Array.isArray(this.folderSegments) ? this.folderSegments.join('/') : '',
      url: this.origin,
    }
  }

  /** 零出站：配置错误在这里抛（构造器绝不抛），folder 必须是已配置的非根子目录。 */
  async ensureReady() {
    if (this.configError) throw this.configError
    if (!Array.isArray(this.folderSegments) || this.folderSegments.length === 0) {
      throw new LibraryError(
        'OBSIDIAN_BAD_PATH',
        'Obsidian 库子目录未配置或非法：只连非根子目录（例如 AgentMemory），请在设置里填写库内子目录',
      )
    }
  }

  /**
   * 标记实例已退役（配置变更/池换实例时由 BackendPool 调用）：排队中/未开始的
   * 写请求在队列入口与 beforeSend 位抛 OBSIDIAN_WRITE_CANCELLED，绝不发往旧目标；
   * 读方法不受影响（在途读自然完成）。旧实例签发的工具 version 全部作废——
   * 登记表随之清空，随机密钥在实例销毁（无引用）后由 GC 回收。
   */
  retire() {
    this.#retired = true
    this.versionRegistry.clear()
  }

  /** 实例级串行队列：前一个写落定（无论成败）后才轮到下一个。 */
  #enqueueWrite(task) {
    const run = this.#writeQueue.catch(() => {}).then(task)
    this.#writeQueue = run.then(
      () => {},
      () => {},
    )
    return run
  }

  /**
   * 递归枚举配置目录下的全部 .md（**只列举，不读内容**）。目录项逐层入队并
   * chargeDir；非 .md 与索引生成物跳过（与本地 allMarkdown 的 skipName 对齐）。
   */
  async #enumerateNotes(budget) {
    const notes = []
    const pending = [[]]
    let scannedEntries = 0
    while (pending.length) {
      const current = pending.shift()
      const entries = await this.client.listDir(current, budget)
      budget.chargeDir()
      scannedEntries += entries.length
      if (scannedEntries > QUERY_LIMITS.entries) throw new LibraryError('OBSIDIAN_BUDGET_EXCEEDED', '目录项已超出查询预算')
      for (const entry of entries) {
        if (entry.name.startsWith('.')) continue
        if (entry.kind === 'dir') {
          pending.push([...current, entry.name])
          continue
        }
        if (!entry.name.endsWith('.md') || GENERATED_FILES.has(entry.name)) continue
        const segments = [...current, entry.name]
        if (notes.length >= budget.maxNotes) throw new LibraryError('OBSIDIAN_BUDGET_EXCEEDED', '笔记数超出查询预算')
        notes.push({ segments, path: segments.join('/') })
      }
    }
    return notes
  }

  /**
   * 并发受限地读一批笔记。读到 404（扫描间隙被删）跳过该篇；404 以外的读取
   * 错误向上抛，不降级。返回与 items 对齐的数组（跳过项为 null）。
   */
  async #readNotes(budget, items) {
    const total = items.length
    if (total === 0) return []
    const concurrency = Math.min(budget.maxConcurrency, total)
    budget.chargeConcurrency(concurrency)
    const notes = new Array(total).fill(null)
    let cursor = 0, stopped = false
    const worker = async () => {
      while (!stopped && cursor < total) {
        const index = cursor
        cursor += 1
        let note
        try {
          note = await this.client.readNote(items[index].segments, budget)
        } catch (error) {
          if (error instanceof LibraryError && error.code === 'OBSIDIAN_NOT_FOUND') continue
          throw error
        }
        budget.chargeNote()
        notes[index] = note
      }
    }
    await Promise.all(Array.from({ length: concurrency }, () => worker().catch(error => {
      stopped = true // 其余在途请求可结束，不再为已失败的操作领取新笔记。
      throw error
    })))
    return notes
  }

  /** 统一扫描：枚举 + 并发读取 → 文档数组（形状与本地检索的文档流一致）。 */
  async #collectDocuments(budget) {
    const items = await this.#enumerateNotes(budget)
    const notes = await this.#readNotes(budget, items)
    const docs = []
    for (let index = 0; index < items.length; index += 1) {
      const note = notes[index]
      if (!note) continue
      docs.push({ path: items[index].path, content: note.content, size: note.stat.size, mtime: note.stat.mtime })
    }
    return docs
  }

  /**
   * 全文检索：先扫完整配置目录（limit 不是扫描上限），匹配与打分全部委托给
   * 纯函数 searchDocuments，与本地 search 完全同形。
   * `options.budget` 是测试注入位：生产路径不传，每次调用新建默认预算。
   */
  async search(query, options = {}) {
    await this.ensureReady()
    const { budget: budgetOverride, ...rest } = options ?? {}
    // 参数校验前置：空 query 在花任何预算之前就抛 EMPTY_QUERY（语义与 searchDocuments 一致）
    searchDocuments([], query, rest)
    const budget =
      budgetOverride instanceof ObsidianBudget ? budgetOverride : new ObsidianBudget({ timeoutMs: this.timeoutMs })
    const docs = await this.#collectDocuments(budget)
    return searchDocuments(docs, query, rest)
  }

  /**
   * 列目录（带 frontmatter 摘要）或全库最近改动。dirArg 为库内相对路径。
   * 无 dirArg 时扫描全库（不受 limit 影响），mtime 数值倒序、同时间按路径升序。
   * 上游 404（目录不存在/空/未索引）→ OBSIDIAN_DIR_UNDETERMINED 原样传播。
   */
  async list(dirArg = '', options = {}) {
    await this.ensureReady()
    const { limit = 50, budget: budgetOverride } = options ?? {}
    const budget =
      budgetOverride instanceof ObsidianBudget ? budgetOverride : new ObsidianBudget({ timeoutMs: this.timeoutMs })
    const cap = listLimit(limit)
    const result = (entries) => entries.some(e => e.metadataPartial)
      ? { entries, partial: true, warning: '部分笔记的元数据仅检查了文件开头，未确认全部字段' }
      : { entries }
    const noteEntry = (path, note) => ({
      path, kind: 'file', size: note.stat.size, mtime: note.stat.mtime, ...listMetadata(note.content, false, path),
    })
    if (dirArg) {
      const segments = validateVaultRelative(dirArg)
      const entries = await this.client.listDir(segments, budget)
      budget.chargeDir()
      if (entries.length > QUERY_LIMITS.entries) throw new LibraryError('OBSIDIAN_BUDGET_EXCEEDED', '目录项已超出查询预算')
      const selected = entries.filter(e => !e.name.startsWith('.') && !GENERATED_FILES.has(e.name) &&
        (e.kind === 'dir' || e.name.endsWith('.md'))).sort((a,b) => comparePaths(a.name, b.name)).slice(0, cap)
      const paths = selected.map(e => [...segments, e.name])
      const files = selected.flatMap((e, i) => e.kind === 'file' ? [{ segments: paths[i] }] : [])
      const notes = await this.#readNotes(budget, files)
      const out = []
      let iNote = 0
      for (const [i, e] of selected.entries()) {
        const path = paths[i].join('/')
        if (e.kind === 'dir') out.push({ path, kind: 'dir', size: 0, mtime: 0 })
        else {
          const note = notes[iNote++]
          if (note) out.push(noteEntry(path, note))
        }
      }
      return result(out)
    }
    // Local REST API 没有批量 stat/head；按最近时间排序必须读取笔记，网络预算超限按原协议明确失败。
    const docs = await this.#collectDocuments(budget)
    docs.sort((a,b) => b.mtime - a.mtime || comparePaths(a.path, b.path))
    return result(docs.slice(0, cap).map(d => ({
      path: d.path, kind: 'file', size: d.size, mtime: d.mtime, ...listMetadata(d.content, false, d.path),
    })))
  }

  /**
   * 读一篇：精确路径优先（合法库内 .md 路径直接读）；精确 404 → 片段匹配
   * （枚举库内 .md 路径清单，只列举不读内容）→ pickDocumentPath；0 命中
   * FILE_NOT_FOUND，歧义 AMBIGUOUS_PATH（候选为库内相对路径）。
   * 上游 note JSON 带内容版本时签发不透明工具 version；上游无版本（null）→
   * 结果不含 version 字段（不给可更新版本）。
   */
  async read(frag, options = {}) {
    await this.ensureReady()
    if (typeof frag !== 'string' || frag.trim() === '') {
      throw new LibraryError('EMPTY_PATH', 'path 不能为空；请给库内相对路径或路径片段')
    }
    const { lines, maxBytes } = options ?? {}
    const budget = new ObsidianBudget({ timeoutMs: this.timeoutMs })
    let exactSegments = null
    try {
      exactSegments = validateVaultRelative(frag, { markdown: true })
    } catch {
      exactSegments = null // 不是合法 .md 路径 → 不当精确路径，直接走片段匹配
    }
    if (exactSegments) {
      try {
        const note = await this.client.readNote(exactSegments, budget)
        return this.#toReadResult(note, { lines, maxBytes })
      } catch (error) {
        if (!(error instanceof LibraryError && error.code === 'OBSIDIAN_NOT_FOUND')) throw error
        // 精确 404：落到片段匹配
      }
    }
    const items = await this.#enumerateNotes(budget)
    const picked = pickDocumentPath(items.map((item) => item.path), frag)
    if (!picked) {
      throw new LibraryError('FILE_NOT_FOUND', `找不到「${frag}」，用 library_list 看看有什么`)
    }
    const note = await this.client.readNote(picked.split('/'), budget)
    return this.#toReadResult(note, { lines, maxBytes })
  }

  /** 读取结果的纯函数包装 + 工具版本签发与登记（有界 FIFO）。 */
  #toReadResult(note, { lines, maxBytes }) {
    const result = formatReadDocument(
      { path: note.path, content: note.content, size: note.stat.size, mtime: note.stat.mtime },
      { lines, maxBytes },
    )
    const toolVersion = this.#registerVersion(note.path, note.version)
    if (toolVersion) result.version = toolVersion
    return result
  }

  /**
   * 把上游内容版本用实例密钥签发成不透明工具 version 并登记（有界 FIFO）。
   * create 与 read 共用：同一 path + 同一上游内容版本 → 同一工具 version。
   * 上游版本缺失（null/空）时不签发（不给可更新版本），返回 null。
   */
  #registerVersion(path, upstream) {
    if (typeof upstream !== 'string' || upstream === '') return null
    const toolVersion = createHmac('sha256', this.#versionKey)
      .update(`${path}\n${upstream}`)
      .digest('base64url')
    this.versionRegistry.set(toolVersion, { path, upstream })
    if (this.versionRegistry.size > VERSION_REGISTRY_LIMIT) {
      this.versionRegistry.delete(this.versionRegistry.keys().next().value)
    }
    return toolVersion
  }

  /**
   * 状态。无 probe 零出站；`probe:true` 用独立小预算发 getStatus + listDir(配置
   * 目录) 各一次，错误折叠进 probe:{ok:false} 不抛。写能力分四层报告：配置
   * 权限（requested）、独占声明（scopeDeclared）、实际写能力未验证（verified），
   * create 只在三者齐备时为 true；不做写探针。
   */
  async status({ probe = false } = {}) {
    await this.ensureReady()
    const state = {
      mode: 'obsidian',
      url: this.origin,
      folder: this.folderSegments.join('/'),
      timeoutMs: this.timeoutMs,
      access: this.access,
      writeCapability: this.#writeCapability(null),
      publish: { supported: false },
    }
    if (!probe) return state
    const started = Date.now()
    const budget = new ObsidianBudget({ timeoutMs: this.timeoutMs, maxRequests: 2, maxDirs: 1 })
    try {
      const info = await this.client.getStatus(budget)
      const versions = typeof info?.versions?.self === 'string' ? info.versions.self : null
      let folderCheck
      try {
        const entries = await this.client.listDir([], budget)
        const hasNote = entries.some((entry) => entry.kind === 'file' && entry.name.toLowerCase().endsWith('.md'))
        folderCheck = hasNote ? { status: 'ok' } : { status: 'empty' }
      } catch (error) {
        if (error instanceof LibraryError && error.code === 'OBSIDIAN_DIR_UNDETERMINED') {
          // 上游对「不存在」与「存在但没有已索引后代」都回 404，无法区分
          folderCheck = { status: 'undetermined', code: 'OBSIDIAN_DIR_UNDETERMINED' }
        } else {
          throw error
        }
      }
      state.writeCapability = this.#writeCapability(versions)
      state.probe = { ok: true, read: true, write: null, versions, folderCheck, latencyMs: Date.now() - started }
    } catch (error) {
      state.probe = {
        ok: false,
        code: error instanceof LibraryError ? error.code : 'OBSIDIAN_NETWORK_ERROR',
        message: error?.message ?? String(error),
      }
    }
    return state
  }

  /**
   * 写能力计算：配置权限只是请求上限，不是实际写能力。create 需要
   * access∈{create,update} + 独占声明 + 上游版本在已实证白名单里；probe 拿不到
   * 版本时（或没 probe）verified 恒为 false —— 状态里始终报告「实际写能力未验证」。
   */
  #writeCapability(upstreamVersion) {
    const requested = this.access
    const scopeDeclared = Boolean(this.exclusiveWriteScope)
    const accessAllows = requested === 'create' || requested === 'update'
    const verified = typeof upstreamVersion === 'string' && this.#verifiedVersions.has(upstreamVersion)
    const create = Boolean(accessAllows && scopeDeclared && verified)
    let reason
    if (!accessAllows) {
      reason = `配置权限为 ${requested ?? 'read'}（写入按阶段过闸：创建需要 access=create|update 加独占声明与已实证插件版本，更新另有可信审批闸）`
    } else if (!scopeDeclared) {
      reason = '共享资料库只读：未设置 AGENTMEMORY_OBSIDIAN_EXCLUSIVE_WRITE_SCOPE 独占写声明（共享/同步目录一律拒绝写入）'
    } else if (!verified) {
      reason = '上游插件版本不在已实证白名单：实际写能力未验证，创建保持关闭（不为测试夹具通过而开放写入）'
    }
    return { requested, create, update: false, scopeDeclared, verified, reason }
  }

  /**
   * 隔离创建（任务 3 真身）。签名已冻结：`write(rel, content, {mode, ifMatch, beforeSend})`。
   *
   * 闸门顺序（任一不过 → 对应错误，0 出站 0 PUT）：
   * 1. 已退役 → OBSIDIAN_WRITE_CANCELLED；content 非字符串 → BAD_CONTENT；
   *    索引生成物（_索引.md / _index.json）→ INDEX_FILE_WRITE_REFUSED；
   *    路径校验 validateVaultRelative(markdown) → OBSIDIAN_BAD_PATH。
   * 2. access∈{create,update} → 否则 OBSIDIAN_WRITE_FORBIDDEN；
   *    exclusiveWriteScope 已声明且覆盖目标 → 否则 OBSIDIAN_SCOPE_NOT_DECLARED /
   *    OBSIDIAN_SCOPE_MISMATCH；mode 缺省按 create，overwrite/append →
   *    OBSIDIAN_UPDATE_NOT_PERMITTED（更新闸任务 6 才开放），非法值沿用 BAD_MODE；
   *    create 携带 ifMatch → OBSIDIAN_UPDATE_NOT_PERMITTED；
   *    getStatus 取 versions.self 必须在已实证白名单（构造注入；生产默认空 =
   *    永远 OBSIDIAN_WRITE_NOT_VERIFIED）。
   * 3. 串行队列（实例级 promise 链）：逐级列举父目录核对规范拼写（404 →
   *    OBSIDIAN_DIR_UNDETERMINED，不自动建目录；大小写变体 → OBSIDIAN_CONFLICT），
   *    通过后在 beforeSend 位（含退役复查与入口层透传复查）→ putNote + If-None-Match: *。
   *    412 → FILE_EXISTS；OBSIDIAN_WRITE_OUTCOME_UNKNOWN 原样向上，绝不重试。
   * 成功返回 {path, bytes, changed, backend:'obsidian', mode:'create', version}，
   * version 由响应 ETag（新内容版本）经实例密钥签发并登记。
   */
  async write(rel, content, { mode, ifMatch, beforeSend } = {}) {
    if (this.#retired) {
      throw new LibraryError('OBSIDIAN_WRITE_CANCELLED', '实例已退役（配置已变更）：写请求在入口即被取消，不发往旧目标')
    }
    await this.ensureReady()
    if (typeof content !== 'string') throw new LibraryError('BAD_CONTENT', 'content 必须是字符串')
    // 索引生成物写保护（与 lib/paths.mjs 的 assertWritableTarget 同语义）：在任何闸门与出站之前拒绝
    const relText = typeof rel === 'string' ? rel : ''
    const rawLast = relText.slice(relText.lastIndexOf('/') + 1)
    if (GENERATED_FILES.has(rawLast)) {
      throw new LibraryError('INDEX_FILE_WRITE_REFUSED', `${rawLast} 是索引生成物，别直接写它；obsidian 模式不执行本地 publish（生成物由 vault 侧维护），请只写内容文件`)
    }
    const segments = validateVaultRelative(rel, { markdown: true })
    // 闸门 1：配置权限（请求上限，不是授权）
    if (this.access !== 'create' && this.access !== 'update') {
      throw new LibraryError(
        'OBSIDIAN_WRITE_FORBIDDEN',
        `配置权限为 ${this.access ?? 'read'}（写入按阶段过闸）：创建需要 access=create|update 加独占声明与已实证插件版本，更新另有可信审批闸`,
      )
    }
    // 闸门 2：独占写声明（共享/同步目录一律只读）
    if (!this.exclusiveWriteScope || !Array.isArray(this.exclusiveWriteScope.folderSegments)) {
      throw new LibraryError(
        'OBSIDIAN_SCOPE_NOT_DECLARED',
        '未设置 AGENTMEMORY_OBSIDIAN_EXCLUSIVE_WRITE_SCOPE 独占写声明：共享/同步目录一律只读' +
          '（编辑器、同步任务与其他写者都在上游路径锁之外，If-None-Match 不能提供防覆盖保证）',
      )
    }
    const vaultTarget = [...this.folderSegments, ...segments]
    const covered = this.exclusiveWriteScope.folderSegments.every((segment, index) => segment === vaultTarget[index])
    if (!covered) {
      throw new LibraryError(
        'OBSIDIAN_SCOPE_MISMATCH',
        `独占写声明只覆盖 ${this.exclusiveWriteScope.folderSegments.join('/')}，目标 ${vaultTarget.join('/')} 不在其中：写到声明范围之外等于在共享目录写入，拒绝`,
      )
    }
    // 闸门 3：mode（缺省 create；overwrite/append 属更新闸；非法值沿用入口层的 BAD_MODE）
    const normalizedMode = mode === undefined ? 'create' : mode
    if (!['overwrite', 'create', 'append'].includes(normalizedMode)) {
      throw new LibraryError('BAD_MODE', `mode 只能是 overwrite / create / append，收到 ${String(mode)}`)
    }
    if (normalizedMode !== 'create') {
      throw new LibraryError(
        'OBSIDIAN_UPDATE_NOT_PERMITTED',
        `mode=${normalizedMode} 属于更新：更新闸未开放（需要可信审批通道，任务 6 按入口解锁）；本阶段 create 之外一律拒绝，不以更新兜底`,
      )
    }
    if (ifMatch !== undefined && ifMatch !== null) {
      throw new LibraryError(
        'OBSIDIAN_UPDATE_NOT_PERMITTED',
        'create 不接受 ifMatch：条件更新闸未开放；ifMatch 是更新闸的可信审批链专用参数，普通参数携带一律拒绝',
      )
    }
    // 闸门 4：上游版本白名单（getStatus 计预算；生产默认空 = 永远拒绝）
    const budget = new ObsidianBudget({ timeoutMs: this.timeoutMs })
    const info = await this.client.getStatus(budget)
    const upstreamSelf = typeof info?.versions?.self === 'string' ? info.versions.self : null
    if (!upstreamSelf || !this.#verifiedVersions.has(upstreamSelf)) {
      throw new LibraryError(
        'OBSIDIAN_WRITE_NOT_VERIFIED',
        `上游插件版本（${upstreamSelf ?? '未知'}）不在已实证白名单（${[...this.#verifiedVersions].join(', ') || '空'}）：` +
          '实际写能力未验证，创建保持关闭；白名单只由隔离真实服务的实证解锁，不为测试夹具通过而开放',
      )
    }

    const fileName = segments[segments.length - 1]
    const parentSegments = segments.slice(0, -1)
    // beforeSend 位：最后的闸——退役复查 + 入口层（任务 4）透传的 fresh-signature 复查；
    // 抛错即中止，请求不出 socket
    const assertActive = () => {
      if (this.#retired) {
        throw new LibraryError('OBSIDIAN_WRITE_CANCELLED', '实例已退役（配置已变更）：本次写请求在 beforeSend 位被取消，不发往旧目标')
      }
    }
    const guard = (requestInfo) => {
      assertActive()
      const pending = beforeSend?.(requestInfo)
      // 返回同步收尾检查，由传输层在 await 返回后、开 socket 前执行。
      return pending?.then ? pending.then(() => assertActive) : assertActive
    }
    return this.#enqueueWrite(async () => {
      // 队列入口复查：排队期间实例可能已退役
      if (this.#retired) {
        throw new LibraryError('OBSIDIAN_WRITE_CANCELLED', '实例已退役（配置已变更）：排队中的写请求在队列入口被取消，不发往旧目标')
      }
      // 目标核验：逐级列举父目录，核对规范拼写（大小写别名会绕过上游路径锁）
      for (let level = 0; level <= parentSegments.length; level += 1) {
        const prefix = parentSegments.slice(0, level)
        let entries
        try {
          entries = await this.client.listDir(prefix, budget)
          budget.chargeDir()
        } catch (error) {
          if (error instanceof LibraryError && error.code === 'OBSIDIAN_DIR_UNDETERMINED') {
            throw new LibraryError(
              'OBSIDIAN_DIR_UNDETERMINED',
              `父目录不存在或存在但没有已索引后代（404，无法区分）：${vaultTarget.slice(0, this.folderSegments.length + level).join('/')}；` +
                '不自动创建目录——请先在 vault 里建好父目录（放一篇笔记让目录被索引）',
            )
          }
          throw error
        }
        const wanted = level < parentSegments.length ? parentSegments[level] : fileName
        const variant = entries.find((entry) => entry.name.toLowerCase() === wanted.toLowerCase() && entry.name !== wanted)
        if (variant) {
          throw new LibraryError(
            'OBSIDIAN_CONFLICT',
            `目标「${wanted}」与实际存在的「${variant.name}」只差大小写：路径别名会绕过上游路径锁，拒绝创建；请用已存在的规范拼写`,
          )
        }
        if (level < parentSegments.length) {
          const exact = entries.find((entry) => entry.name === wanted && entry.kind === 'dir')
          if (!exact) {
            throw new LibraryError(
              'OBSIDIAN_DIR_UNDETERMINED',
              `父目录不存在或存在但没有已索引后代（列举中无目录「${wanted}」）：${vaultTarget.slice(0, this.folderSegments.length + level).join('/')}；不自动创建目录`,
            )
          }
        }
      }
      // 核验通过 → beforeSend 位 → 条件 PUT（创建只发 If-None-Match: *）
      const { warnings } = validateChange({ path: segments.join('/'), mode: 'create', before: null, after: content })
      const put = await this.client.putNote(segments, content, { ifNoneMatch: '*', budget, beforeSend: guard })
      const toolVersion = this.#registerVersion(segments.join('/'), put.version)
      return {
        path: segments.join('/'),
        bytes: Buffer.byteLength(content),
        changed: true,
        backend: 'obsidian',
        mode: 'create',
        ...(warnings.length ? { formatWarnings: warnings } : {}),
        ...(toolVersion ? { version: toolVersion } : {}),
      }
    }).catch((error) => {
      if (error instanceof LibraryError && error.code === 'OBSIDIAN_PRECONDITION_FAILED') {
        throw new LibraryError(
          'FILE_EXISTS',
          `${segments.join('/')} 已存在同名文件；create 不覆盖（上游 If-None-Match: * 拒绝），要修改请等更新闸开放后携带读取时签发的版本提交`,
        )
      }
      throw error // OBSIDIAN_WRITE_OUTCOME_UNKNOWN 等原样向上，绝不重试
    })
  }

  /**
   * 条件更新：更新闸未开放（任务 6 才按入口实现真身）。签名已冻结。
   * 无论参数多可信（有效工具 version、ifMatch、approved 之类）都拒绝，0 出站。
   */
  async replace(rel, { oldString, newString, all, count, ifMatch, beforeSend } = {}) {
    throw new LibraryError(
      'OBSIDIAN_UPDATE_NOT_PERMITTED',
      '条件更新闸未开放：library_replace 需要可信审批通道（绑定原点/库子目录/规范路径/读取版本/正文摘要的一次性授权，任务 6 按入口验证后解锁）；' +
        '持有工具 version 或携带审批样参数都不是授权，不发任何写请求',
    )
  }
}
