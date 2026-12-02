/**
 * 宿主 HTTP API：给侧边栏面板与 CLI 提供数据与操作。
 *
 * 注册方式（与 dsh-memory-core 同款，web-only）：
 *   `ctx.inject(['webServer'], (webCtx) => webCtx.webServer.register({ kind:'prefix', path, handler }))`
 * 同一 (kind,path) 重复注册会抛 —— 整块包在 try/catch 里，绝不阻断宿主。
 *
 * 路由表（前缀 `/project-hub/api`）见 DESIGN.md §6。统一 JSON；失败 `{ ok:false, error }`。
 */
import { monitorEventLoopDelay } from 'node:perf_hooks'

/**
 * 极轻量的事件循环 lag 观测（慢请求日志用）。
 *
 * 为什么需要：客户端 15s 超时那次，服务端 `GET /requirements` 本身只要 1.6–2.1ms，
 * 是别处的同步重活把事件循环占住、请求排队才超时——没有这个观测点就钉不死「是哪个请求」。
 *
 * 成本：monitorEventLoopDelay 每 20ms 更新一个直方图（常数内存、无 IO/定时器回调逻辑），
 * 句柄不阻止进程退出（实测 Node 27 下 enable 后进程照常退出），而且只在**慢请求**时才读一次并复位。
 */
const LOOP_LAG_RESOLUTION_MS = 20
let loopDelayHistogram = null

function histogram() {
  if (!loopDelayHistogram) {
    loopDelayHistogram = monitorEventLoopDelay({ resolution: LOOP_LAG_RESOLUTION_MS })
    loopDelayHistogram.enable()
  }
  return loopDelayHistogram
}

/** 当前事件循环 lag（毫秒）：自上次读取以来的最大延迟，读完复位。 */
export function eventLoopLagMs() {
  const h = histogram()
  const max = Number(h.max) / 1e6
  h.reset()
  return Number.isFinite(max) && max > 0 ? Math.round(max) : 0
}

function sendJson(res, code, payload) {
  const body = JSON.stringify(payload, null, 2)
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(body)
}

async function readBody(req, maxBytes = 512 * 1024) {
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    total += chunk.length
    if (total > maxBytes) {
      const error = new Error('body too large')
      error.statusCode = 413
      throw error
    }
    chunks.push(chunk)
  }
  if (chunks.length === 0) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    // 客户端把 body 传坏了是 4xx，不是服务端错误
    const error = new Error('请求体不是合法 JSON')
    error.statusCode = 400
    throw error
  }
}

const asBool = (v) => v === true || v === 'true' || v === '1'
const asNum = (v, fallback) => (v === null || v === undefined || v === '' ? fallback : Number(v))

export function installApi(ctx, deps) {
  const {
    store,
    config = {},
    version = '0.0.0',
    scanIntervalMinutes = 30,
    getSessionCwd = () => null,
    scan = null,
    /** `(path, title) => Promise<{id,path,title,created}|null>`：把项目目录登记成宿主 workspace。 */
    ensureWorkspace = null,
    /** 单请求耗时超过该值（ms）就记一行慢请求日志；默认 1000ms。 */
    slowRequestMs = 1000,
    /** 慢请求日志出口（默认 console.warn）；测试可注入，注入后仍不改响应。 */
    log = (line) => console.warn(line),
  } = deps
  const base = config.apiBase ?? '/project-hub/api'
  // 装 API 时就把 lag 采样器开起来：否则「第一条慢请求」读到的只是启用后的一瞬，等于没有基线。
  histogram()

  const handler = async (req, res) => {
    const startedAt = performance.now()
    const url = new URL(req.url ?? '/', 'http://localhost')
    const path = url.pathname.startsWith(base) ? url.pathname.slice(base.length) || '/' : url.pathname
    const method = (req.method ?? 'GET').toUpperCase()
    const q = url.searchParams
    /** 面板可能只带 sessionId：由宿主服务换算出 cwd，用于「当前工作区项目」候选。 */
    const cwd = q.get('cwd') ?? getSessionCwd(q.get('sessionId')) ?? null

    try {
      // ── 状态 ───────────────────────────────────────────────────────────
      if (method === 'GET' && (path === '/' || path === '/status')) {
        return sendJson(res, 200, store.status({ version, scanIntervalMinutes }))
      }

      // ── 项目 ───────────────────────────────────────────────────────────
      if (method === 'GET' && (path === '/projects' || path === '/candidates')) {
        return sendJson(res, 200, {
          ok: true,
          projects: store.listProjects({ cwd, archived: q.get('archived') ?? 'exclude' }),
          candidates: await store.candidateProjects(cwd),
        })
      }

      if (method === 'POST' && path === '/projects/add') {
        const body = await readBody(req)
        if (!body.name && !body.id) return sendJson(res, 400, { ok: false, error: '缺少项目 name' })
        const project = store.upsertProject({ id: body.id ?? body.name, name: body.name ?? body.id, root: body.root ?? null, aliases: body.aliases ?? null })
        return sendJson(res, 200, { ok: true, project })
      }

      if (method === 'POST' && path === '/projects/archive') {
        const body = await readBody(req)
        const res2 = store.archiveProject(body.id, body.archived !== false)
        return sendJson(res, res2.changed ? 200 : 404, { ok: Boolean(res2.changed), ...res2 })
      }

      // ── 需求台账 ───────────────────────────────────────────────────────
      if (method === 'GET' && path === '/requirements') {
        const result = store.listRequirements({
          project: q.get('project'),
          q: q.get('q'),
          status: q.get('status'),
          tag: q.get('tag'),
          sort: q.get('sort') ?? 'created',
          archived: q.get('archived') ?? 'exclude',
          historical: q.get('historical') ?? 'include',
          limit: asNum(q.get('limit'), 50),
          offset: asNum(q.get('offset'), 0),
        })
        return sendJson(res, 200, { ok: true, ...result })
      }

      // 台账里用过的全部标签（面板的标签下拉 + 表单输入补全）
      if (method === 'GET' && path === '/requirements/tags') {
        return sendJson(res, 200, {
          ok: true,
          tags: store.listTags({ archived: q.get('archived') ?? 'exclude', project: q.get('project') }),
        })
      }

      if (method === 'GET' && path === '/requirements/get') {
        const id = q.get('id')
        if (!id) return sendJson(res, 400, { ok: false, error: '缺少 id' })
        const row = store.getRequirement(id, { project: q.get('project') })
        if (!row) return sendJson(res, 404, { ok: false, error: `没有找到需求 ${id}` })
        const requirement = store.attachLinksOne(store.requirementDetail(row.id))
        const logs = store.listLogs({ requirement: row.id, archived: 'include', limit: 50 })
        const days = store.timeline({ requirement: row.id, limit: 30 })
        return sendJson(res, 200, { ok: true, requirement, logs: logs.items, days })
      }

      if (method === 'POST' && path === '/requirements/save') {
        const body = await readBody(req)
        try {
          const res2 = await store.saveRequirement(body)
          return sendJson(res, 200, { ok: true, ...res2 })
        } catch (error) {
          return sendJson(res, 400, { ok: false, error: error?.message ?? String(error) })
        }
      }

      if (method === 'POST' && path === '/requirements/archive') {
        const body = await readBody(req)
        const res2 = store.archiveRequirement(body.id, body.archived !== false)
        return sendJson(res, res2.changed ? 200 : 404, { ok: Boolean(res2.changed), ...res2 })
      }

      // 只改状态：卡片上直接切换、「开新会话」自动置「开发中」都走这条
      if (method === 'POST' && path === '/requirements/status') {
        const body = await readBody(req)
        if (!body.id || !body.status) return sendJson(res, 400, { ok: false, error: '缺少 id / status' })
        const res2 = store.setRequirementStatus(String(body.id), body.status)
        if (!res2.ok) return sendJson(res, String(res2.error).startsWith('未知状态') ? 400 : 404, { ok: false, ...res2 })
        return sendJson(res, 200, { ok: true, ...res2 })
      }

      // ── 链接（UI / 需求 / WBS / 设计，每类可多条）───────────────────────
      if (method === 'POST' && path === '/requirements/link/add') {
        const body = await readBody(req)
        if (!body.id || !body.url) return sendJson(res, 400, { ok: false, error: '缺少 id / url' })
        const link = store.upsertLink(String(body.id), { kind: body.kind, url: body.url, title: body.title ?? null, note: body.note ?? null, sort: body.sort ?? 0 })
        store.syncPrimaryMirrors(String(body.id))
        return sendJson(res, 200, { ok: true, link, links: store.listLinks(String(body.id)) })
      }

      if (method === 'POST' && path === '/requirements/link/remove') {
        const body = await readBody(req)
        const removed = store.removeLink({ id: body.linkId ?? body.link_id ?? null, requirementId: body.id, kind: body.kind ?? null, url: body.url ?? null })
        if (body.id) store.syncPrimaryMirrors(String(body.id))
        return sendJson(res, removed ? 200 : 404, { ok: Boolean(removed), removed, links: body.id ? store.listLinks(String(body.id)) : [] })
      }

      if (method === 'POST' && path === '/requirements/delete') {
        const body = await readBody(req)
        const deleted = store.deleteRequirement(body.id)
        return sendJson(res, deleted ? 200 : 404, { ok: Boolean(deleted), deleted })
      }

      // ── 开发记录 ───────────────────────────────────────────────────────
      if (method === 'GET' && path === '/logs') {
        const result = store.listLogs({
          project: q.get('project'),
          requirement: q.get('requirement'),
          from: q.get('from'),
          to: q.get('to'),
          kind: q.get('kind'),
          q: q.get('q'),
          source: q.get('source'),
          archived: q.get('archived') ?? 'exclude',
          limit: asNum(q.get('limit'), 100),
          offset: asNum(q.get('offset'), 0),
        })
        return sendJson(res, 200, { ok: true, ...result })
      }

      if (method === 'POST' && path === '/logs/add') {
        const body = await readBody(req)
        if (!body.title) return sendJson(res, 400, { ok: false, error: '缺少 title' })
        const log = store.addLog({ ...body, project: body.project ?? cwd, source: 'manual' })
        return sendJson(res, 200, { ok: true, log })
      }

      if (method === 'POST' && path === '/logs/update') {
        const body = await readBody(req)
        if (body.id === undefined) return sendJson(res, 400, { ok: false, error: '缺少 id' })
        const log = store.updateLog(body.id, body)
        return sendJson(res, log ? 200 : 404, { ok: Boolean(log), log })
      }

      if (method === 'POST' && path === '/logs/archive') {
        const body = await readBody(req)
        const res2 = store.archiveLog(body.id, body.archived !== false)
        return sendJson(res, res2.changed ? 200 : 404, { ok: Boolean(res2.changed), ...res2 })
      }

      if (method === 'POST' && path === '/logs/delete') {
        const body = await readBody(req)
        const deleted = store.deleteLog(body.id)
        return sendJson(res, deleted ? 200 : 404, { ok: Boolean(deleted), deleted })
      }

      // ── 检索 / 报表 ────────────────────────────────────────────────────
      if (method === 'GET' && path === '/search') {
        const result = store.search({
          q: q.get('q'),
          project: q.get('project'),
          requirement: q.get('requirement'),
          tag: q.get('tag'),
          sort: q.get('sort') ?? 'created',
          from: q.get('from'),
          to: q.get('to'),
          kind: q.get('kind'),
          archived: q.get('archived') ?? 'exclude',
          limit: asNum(q.get('limit'), 40),
        })
        return sendJson(res, 200, { ok: true, ...result })
      }

      if (method === 'GET' && path === '/report') {
        const result = store.report({
          from: q.get('from'),
          to: q.get('to'),
          project: q.get('project'),
          limit: asNum(q.get('limit'), 31),
        })
        return sendJson(res, 200, { ok: true, ...result })
      }

      // ── 会话扫描（**只有增量**：不接受 full/rebuild，传了就明确回 ignored）──
      if (method === 'POST' && path === '/scan') {
        const body = await readBody(req)
        const ignored = ['full', 'rebuild'].filter((key) => Object.prototype.hasOwnProperty.call(body, key))
        const runner = scan ?? ((opts) => store.scanSessions(opts))
        const result = await runner({
          dryRun: asBool(body.dryRun),
          since: body.since ?? null,
          limit: asNum(body.limit, 300),
        })
        return sendJson(res, 200, {
          ok: true,
          files: result.files,
          changed: result.changed,
          skipped: result.skipped,
          activities: result.activities,
          logs: result.logs,
          days: result.days,
          errors: result.errors?.length ?? 0,
          errorDetails: (result.errors ?? []).slice(0, 10),
          sessions: (result.sessions ?? []).slice(0, 50),
          ...(ignored.length ? { ignored, note: `扫描只做增量，已忽略：${ignored.join(', ')}（要重新派生请走 schema 迁移清水位）` } : {}),
        })
      }

      // ── 文档标题 ───────────────────────────────────────────────────────
      if (method === 'POST' && path === '/doc-title') {
        const body = await readBody(req)
        const ref = body.url ?? body.path ?? ''
        if (!ref) return sendJson(res, 400, { ok: false, error: '缺少 url / path' })
        const { resolveDocTitle } = await import('./doc-title.js')
        const result = await resolveDocTitle(ref, { timeoutMs: config.docTimeoutMs })
        return sendJson(res, result.ok ? 200 : 200, { ...result })
      }

      // ── 需求简报（提示词）───────────────────────────────────────────────
      if (method === 'GET' && path === '/brief') {
        const id = q.get('id')
        if (!id) return sendJson(res, 400, { ok: false, error: '缺少 id' })
        const { buildRequirementBrief } = await import('./brief.js')
        const { normBranchMode } = await import('./branch.js')
        // 续做段：按需求号聚合关联分支与未收口项（fail-soft，失败就当没有）
        let briefResume = null
        try {
          briefResume = await (await import('./resume.js')).resumeForBrief(store, id, { project: q.get('project') })
        } catch { briefResume = null }
        const result = buildRequirementBrief(store, id, {
          project: q.get('project'),
          platform: q.get('platform'),
          // `?branch=master` / `?branch=current`（`1` / `true` 等价于 master，兼容旧调用）
          branch: normBranchMode(q.get('branch')),
          task: q.get('task'),
          logLimit: asNum(q.get('logs'), 8),
          resume: briefResume,
        })
        return sendJson(res, result.ok ? 200 : 404, {
          ok: result.ok,
          brief: result.brief,
          project: result.project,
          platform: result.platform ?? null,
          branch: result.branch ?? null,
          branchMode: result.branchMode ?? null,
          requirement: result.requirement
            ? { id: result.requirement.id, title: result.requirement.title, status: result.requirement.status, links: (result.requirement.links ?? []).length }
            : null,
        })
      }

      // ── 多项目（一条需求可在多个项目里开发，每个项目带「端」）──────────────
      if (method === 'GET' && path === '/requirements/projects') {
        const id = q.get('id')
        if (!id) return sendJson(res, 400, { ok: false, error: '缺少 id' })
        return sendJson(res, 200, { ok: true, projects: store.listRequirementProjects(id) })
      }
      if (method === 'POST' && path === '/requirements/projects') {
        const body = await readBody(req)
        if (!body.id) return sendJson(res, 400, { ok: false, error: '缺少 id' })
        const res2 = store.setRequirementProjects(String(body.id), body.projects ?? [])
        if (!res2.ok) return sendJson(res, 404, { ok: false, ...res2 })
        return sendJson(res, 200, { ok: true, ...res2 })
      }

      // ── 在项目工作区开新会话（宿主侧只保证 workspace + 简报；会话由客户端创建）──
      //
      // 为什么会话不在这里创建：本机实测（dsh-zentao-workbench 的同一套链路）新建会话的
      // 正确入口在**客户端**：`sessions.create({ workspaceId })` → `sessions.open(id)` →
      // `sessions.scope(id).get('conversation').send(text)`。宿主侧这里负责它做不到的事：
      // 把项目目录登记成宿主 workspace（`workspaceRegistry`），并渲染好要发进去的提示词。
      if (method === 'POST' && path === '/open-session') {
        const body = await readBody(req)
        const id = body.id ?? body.requirementId
        if (!id) return sendJson(res, 400, { ok: false, error: '缺少 id' })
        const { buildRequirementBrief } = await import('./brief.js')
        const { normBranchMode } = await import('./branch.js')
        // 客户端在卡片上点选了哪个项目，就按那个项目（以及它的「端」）开：
        // 提示词里会写死「本次只做 X 端」，并剔除属于其它端的资料
        // 续做段：按需求号聚合关联分支与未收口项（fail-soft，失败就当没有）
        let briefResume = null
        try {
          briefResume = await (await import('./resume.js')).resumeForBrief(store, id, { project: body.project ?? null })
        } catch { briefResume = null }
        const result = buildRequirementBrief(store, id, {
          project: body.project ?? null,
          platform: body.platform ?? null,
          /** 'master' = 从 master 拉（`true` 等价，兼容旧客户端）；'current' = 从当前分支拉；不传 = 不带分支段 */
          branch: normBranchMode(body.branch),
          task: body.task ?? null,
          logLimit: body.logs ?? 8,
          resume: briefResume,
        })
        if (!result.ok) return sendJson(res, 404, { ok: false, error: `没有找到需求 ${id}` })
        const project = result.project
        const root = project && project.root ? String(project.root) : null
        let workspace = null
        let workspaceError = null
        if (!root) {
          workspaceError = '该需求的项目还没有工作目录：请用一个「从工作区选出来的项目」（带 root 路径）重新保存这条需求'
        } else if (typeof ensureWorkspace !== 'function') {
          workspaceError = '宿主没有 workspaceRegistry 服务，无法自动登记项目目录（可在 DSH 里手动添加该目录为项目）'
        } else {
          try {
            workspace = await ensureWorkspace(root, project.name ?? project.id)
          } catch (error) {
            workspaceError = error?.message ?? String(error)
          }
        }
        return sendJson(res, 200, {
          ok: true,
          prompt: result.brief,
          project,
          /** 本次要开发的「端」（来自该项目；提示词已按它裁剪过） */
          platform: result.platform ?? null,
          /** 带分支的那条提示词会给出要拉的分支名 */
          branch: result.branch ?? null,
          /** 拉分支的基线：'master' / 'current'（客户端状态文案据此说「从 master / 从当前分支」） */
          branchMode: result.branchMode ?? null,
          workspace,
          workspaceError,
          requirement: { id: result.requirement.id, title: result.requirement.title, links: (result.requirement.links ?? []).length },
          /** 客户端据此决定：有 workspace.id 就建会话发简报；否则退化成「复制简报」 */
          canCreate: Boolean(workspace?.id),
        })
      }

      // ── 把「评审影响报告」交给子 agent：渲染评审提示词 + 登记项目目录 ──────────
      //
      // 分工与 `/open-session` 完全一致：宿主只负责**渲染提示词** + **登记 workspace**，
      // 建会话与投喂由客户端做（`sessions.create → open → scope().get('conversation').send`）。
      //
      // 为什么新开一条路由、不给 `/open-session` 加 `mode`：
      //   那条路由的主体是 `buildRequirementBrief`（**开发简报**，第一句就是 `getRequirement`），
      //   而评审的候选场景**根本不在台账里** —— 走它必然 404。把一条路由的主要职责降级成可选参数
      //   不叫复用；而且 `prompt` 一旦变成二义，`mode` 拼错就会**静默发出去一份开发简报**。
      if (method === 'POST' && path === '/review-session') {
        const body = await readBody(req)
        const id = body.id ?? body.requirementId ?? body.no
        if (!id) return sendJson(res, 400, { ok: false, error: '缺少 id' })
        const { buildReviewSessionPrompt } = await import('./review-prompt.js')
        let result
        try {
          result = buildReviewSessionPrompt(store, id, {
            project: body.project ?? null,
            platform: body.platform ?? null,
            candidate: asBool(body.candidate),
          })
        } catch (error) {
          // 报告渲染失败 ⇒ 500。**绝不**降级成「只有简报」的提示词：
          // 那会让子 agent 以为自己在评审，手里却没有任何证据（这正是本功能要解决的问题）。
          return sendJson(res, 500, { ok: false, error: `评审提示词生成失败：${error?.message ?? String(error)}` })
        }
        if (!result.ok) return sendJson(res, 404, { ok: false, error: result.error ?? `没有找到需求 ${id}` })

        // 工作目录**只**取报告解析出的项目 root（候选按 project_id 回查 projects 表）。
        //
        // 刻意不接受 `body.root`，也不回落 `cwd`：
        //   · `body.root` 优先级高于项目自己的 root，等于允许调用方把「A 项目的材料」登记到「B 项目的目录」；
        //   · 回落 `cwd`（`?sessionId=` 换算）更糟 —— 实测只要带上 sessionId，就会把**当前会话所在的
        //     不相干目录**登记成 workspace 并返回 canCreate:true，从而把客户端
        //     `fallbackWorkspace:false` 那道「绝不发进不相干项目」的护栏直接架空（且无任何报错）。
        // 这两条都不是理论风险：`scopeQuery(extra, sessionId)` 是本仓库的通用约定，面板多处都带 sessionId。
        const root = String(result.project?.root ?? '').trim() || null

        let workspace = null
        let workspaceError = null
        if (!root) {
          workspaceError = result.candidate
            ? '这条候选还没有对应的工作目录（项目未登记 root）：建议先给项目补目录，或改用「复制提示词」手动粘到目标项目会话'
            : '这条需求的项目还没有工作目录：请用一个「从工作区选出来的项目」（带 root 路径）重新保存这条需求'
        } else if (typeof ensureWorkspace !== 'function') {
          workspaceError = '宿主没有 workspaceRegistry 服务，无法自动登记项目目录（可在 DSH 里手动添加该目录为项目）'
        } else {
          try {
            workspace = await ensureWorkspace(root, result.project?.name ?? result.project?.id ?? null)
            if (!workspace?.id) workspaceError = `宿主没能把目录登记成 workspace：${root}`
          } catch (error) {
            workspaceError = error?.message ?? String(error)
          }
        }
        return sendJson(res, 200, {
          ok: true,
          /** 首条消息全文：元信息 + 评审报告证据 + 「只做判定」的任务段 */
          prompt: result.prompt,
          /** 提示词字符数（面板回显、测试断言防膨胀） */
          chars: result.chars ?? String(result.prompt ?? '').length,
          project: result.project ?? null,
          platform: result.platform ?? null,
          candidate: Boolean(result.candidate),
          workspace,
          workspaceError,
          requirement: result.requirement ?? null,
          /** 宿主侧是否真的登记出了 workspace：为 false 时客户端**必须**退化成「复制提示词」 */
          canCreate: Boolean(workspace?.id),
        })
      }

      // ── 发现：历史需求候选箱（只排队，采纳才进台账）──────────────────────
      if (method === 'POST' && path === '/discover/scan') {
        const body = await readBody(req)
        const result = await store.discoverCandidates({
          rootPageId: body.rootPageId ?? q.get('rootPageId') ?? null,
          sinceDay: body.sinceDay ?? null,
          git: body.git !== false,
          zentao: body.zentao !== false,
          zentaoProducts: Array.isArray(body.zentaoProducts) ? body.zentaoProducts : q.get('zentaoProducts') ? String(q.get('zentaoProducts')).split(',') : null,
          zentaoMaxPages: asNum(body.zentaoMaxPages, 3),
          zentaoMaxDetails: asNum(body.zentaoMaxDetails, 20),
          // 内部站点地址不进仓库：允许运行期设一次（存 meta 记住）
          wikiBase: body.wikiBase ?? null,
          zentaoBase: body.zentaoBase ?? null,
          rootPageIdArg: body.rootPageIdArg ?? null,
          zentaoProductsArg: Array.isArray(body.zentaoProductsArg) ? body.zentaoProductsArg : null,
          maxPages: asNum(body.maxPages, 2000),
        })
        return sendJson(res, 200, result)
      }
      if (method === 'POST' && path === '/discover/settings') {
        const body = await readBody(req)
        const saved = store.saveDiscoverSettings({
          rootPageId: body.rootPageId,
          zentaoBase: body.zentaoBase,
          wikiBase: body.wikiBase,
          zentaoProducts: body.zentaoProducts,
          intervalMinutes: body.intervalMinutes,
        })
        return sendJson(res, 200, { ok: true, settings: saved })
      }
      if (method === 'GET' && path === '/discover') {
        const settings = store.discoverSettings()
        return sendJson(res, 200, {
          settings: {
            intervalMinutes: settings.intervalMinutes,
            rootPageId: settings.rootPageId,
            zentaoBase: settings.zentaoBase,
            wikiBase: settings.wikiBase,
            zentaoProducts: settings.zentaoProducts,
          },
          ok: true,
          items: store.listDiscoverCandidates({ status: q.get('status') ?? 'candidate', limit: asNum(q.get('limit'), 200) }),
          state: store.discoverState(),
        })
      }
      if (method === 'POST' && path === '/discover/adopt') {
        const body = await readBody(req)
        if (!body.no) return sendJson(res, 400, { ok: false, error: '缺少 no' })
        const result = await store.adoptCandidate(String(body.no), { project: body.project ?? null, platform: body.platform ?? null })
        return sendJson(res, result.ok ? 200 : 404, result)
      }
      if (method === 'POST' && path === '/discover/ignore') {
        const body = await readBody(req)
        if (!body.no) return sendJson(res, 400, { ok: false, error: '缺少 no' })
        const result = store.ignoreCandidate(String(body.no))
        return sendJson(res, result.ok ? 200 : 404, result)
      }

      // ── P3：一键评审影响报告 ────────────────────────────────────────────
      if ((method === 'POST' && path === '/review-report') || (method === 'GET' && path === '/review-report')) {
        const body = method === 'POST' ? await readBody(req) : {}
        const id = body.id ?? q.get('id')
        if (!id) return sendJson(res, 400, { ok: false, error: '缺少 id' })
        const report = store.buildReviewReport(String(id), {
          project: body.project ?? q.get('project') ?? null,
          platform: body.platform ?? q.get('platform') ?? null,
          // 候选也能评审（还没采纳）：POST /review-report {no:"5901", candidate:true}
          candidate: body.candidate === true || q.get('candidate') === 'true',
        })
        if (!report.ok) return sendJson(res, 404, { ok: false, ...report })
        return sendJson(res, 200, report)
      }

      // ── P2：文档漂移三方对账（文档 × 代码 × 会话记录）────────────────────
      if (method === 'POST' && path === '/drift/refresh') {
        const body = await readBody(req)
        const snapshots = await store.refreshDocSnapshots({
          id: body.id ?? null,
          all: body.all !== false,
          limit: asNum(body.limit, 50),
        })
        const computed = store.computeDrift({ silentDays: asNum(body.silentDays, 30) })
        return sendJson(res, 200, { ok: true, snapshots: snapshots.snapshots, computedAt: computed.computedAt, rows: computed.rows })
      }
      // P4：变更待办（默认关闭）
      if (method === 'GET' && path === '/drift/todos') {
        return sendJson(res, 200, {
          ok: true,
          enabled: store.driftTodoEnabled(),
          items: store.listDriftTodos({ status: q.get('status') ?? 'open', limit: asNum(q.get('limit'), 100) }),
        })
      }
      if (method === 'POST' && path === '/drift/todos') {
        const body = await readBody(req)
        if (typeof body.enabled === 'boolean') {
          const set = store.setDriftTodoEnabled(body.enabled)
          const synced = body.enabled ? store.syncDriftTodos({ dueDays: asNum(body.dueDays, 0) }) : null
          return sendJson(res, 200, { ok: true, ...set, synced })
        }
        if (body.done !== undefined) {
          const closed = store.closeDriftTodo(body.done, { reason: body.reason ?? '面板标记完成' })
          return sendJson(res, closed.changed ? 200 : 404, { ok: Boolean(closed.changed), ...closed })
        }
        const synced = store.syncDriftTodos({ dueDays: asNum(body.dueDays, 0), force: body.force === true })
        return sendJson(res, 200, { ok: true, ...synced })
      }

      if (method === 'GET' && path === '/drift') {
        return sendJson(res, 200, {
          ok: true,
          items: store.listDrift({ verdict: q.get('verdict'), limit: asNum(q.get('limit'), 200) }),
          snapshots: store.listDocSnapshots({ limit: asNum(q.get('snapshots'), 0) }),
        })
      }

      // ── P1：需求 ↔ 代码 影响索引 ───────────────────────────────────────
      if (method === 'POST' && path === '/code/scan') {
        const body = await readBody(req)
        const result = await store.scanCode({
          project: body.project ?? null,
          sinceDays: asNum(body.sinceDays, 365),
          force: body.force === true,
        })
        return sendJson(res, 200, { ok: true, ...result })
      }
      if (method === 'GET' && path === '/code/coverage') {
        return sendJson(res, 200, { ok: true, projects: store.codeCoverage() })
      }
      if (method === 'GET' && path === '/code/touches') {
        const id = q.get('id') ?? q.get('requirement')
        if (!id) return sendJson(res, 400, { ok: false, error: '缺少 id' })
        return sendJson(res, 200, {
          ok: true,
          modules: store.listCodeTouches(id, { project: q.get('project'), limit: asNum(q.get('limit'), 8) }),
          files: store.listCodeFiles(id, { project: q.get('project'), limit: asNum(q.get('files'), 40) }),
        })
      }
      if (method === 'GET' && path === '/code/recent') {
        return sendJson(res, 200, {
          ok: true,
          items: store.listRecentModuleActivity({ project: q.get('project'), module: q.get('module'), limit: asNum(q.get('limit'), 20) }),
        })
      }

      // ── 导出（人可读快照，也方便我离线核对）──────────────────────────
      if (method === 'GET' && path === '/export') {
        return sendJson(res, 200, {
          ok: true,
          exportedAt: new Date().toISOString(),
          counts: store.counts(),
          projects: store.listProjects({ archived: 'include' }),
          requirements: store.listRequirements({ archived: 'include', limit: 1000 }).items,
          logs: store.listLogs({ archived: 'include', limit: 1000 }).items,
        })
      }

      return sendJson(res, 404, { ok: false, error: `未知路由 ${method} ${path}` })
    } catch (error) {
      const code = Number(error?.statusCode) >= 400 ? Number(error.statusCode) : 500
      return sendJson(res, code, { ok: false, error: error?.message ?? String(error) })
    } finally {
      // 观测点：只写日志，绝不改响应、不拖慢请求。
      // 下次再复现「请求超时」，这行日志能直接指出是哪个 method/path 把事件循环占了多久。
      const elapsedMs = performance.now() - startedAt
      if (elapsedMs > Number(slowRequestMs)) {
        log(`[project-hub] 慢请求 ${method} ${path} ${Math.round(elapsedMs)}ms（事件循环 lag ${eventLoopLagMs()}ms）`)
      }
    }
  }

  try {
    const disposer = ctx.inject(['webServer'], (webCtx) => {
      const server = webCtx.webServer ?? (typeof webCtx.get === 'function' ? webCtx.get('webServer') : undefined)
      if (!server?.register) return undefined
      return server.register({ kind: 'prefix', path: base, handler })
    })
    return { installed: true, disposer }
  } catch (error) {
    return { installed: false, error: error?.message ?? String(error) }
  }
}

export { asBool, asNum }
