/**
 * 模型可见的工具面（`ph_*`）。
 *
 * 注册成**原始 JSON Schema 定义**（不走 `defineTool`）：本插件零依赖、不 import
 * `@deepseek-ai/dsh-tools`，避免版本漂移与安装期依赖解析；契约只要求
 * `output { schema, render }` + `name/description/parameters/execute`。
 */
import { resolveDocTitle } from './doc-title.js'
import { deriveRequirementId } from './paths.js'
import { normLinkKind } from './store.js'
import { buildRequirementBrief } from './brief.js'
import { normBranchMode } from './branch.js'
import { admit, formatLr, formatPpair } from './likelihood.js'

const TEXT = (text) => [{ type: 'text', text }]
const obj = (properties, required = []) => ({ type: 'object', additionalProperties: false, properties, required })
const str = (description) => ({ type: 'string', description })
const bool = (description) => ({ type: 'boolean', description })
const num = (description) => ({ type: 'number', description })
const strArr = (description) => ({ type: 'array', items: { type: 'string' }, description })
const TEXT_OUT = (extra = {}, required = ['text']) => ({
  schema: obj({ text: str('Human-readable result.') , ...extra }, required),
  render: (_args, value) => TEXT(value.text),
})

const ARCHIVED_ARG = {
  type: 'string',
  enum: ['exclude', 'only', 'include'],
  description: '归档过滤：exclude（默认，只看未归档）| only（只看已归档）| include（都要）。',
}
const KIND_ARG = {
  type: 'string',
  enum: ['dev', 'bug', 'doc', 'review', 'meeting', 'release', 'other'],
  description: '记录类型：dev 开发 / bug 修缺陷 / doc 文档 / review 评审 / meeting 会议 / release 发布 / other 其它。',
}

/** 工具执行时的当前会话工作目录（项目缺省值就取它）。 */
export function cwdOf(exec) {
  try {
    return exec?.agent?.session?.header?.cwd ?? null
  } catch {
    return null
  }
}

function bullets(lines) {
  return lines.filter(Boolean).join('\n')
}

/** 链接按类渲染（每类可以多条）。 */
function renderLinkLines(links = []) {
  if (links.length === 0) return ['（还没有链接：需求文档 / WBS / 后端设计 / UI 设计 都可以加，且每类可多条）']
  const order = ['doc', 'wbs', 'design', 'ui', 'other']
  const grouped = new Map()
  for (const link of links) {
    if (!grouped.has(link.kind)) grouped.set(link.kind, [])
    grouped.get(link.kind).push(link)
  }
  const lines = []
  for (const kind of order) {
    const rows = grouped.get(kind)
    if (!rows || rows.length === 0) continue
    const label = rows[0].kindLabel ?? kind
    rows.forEach((link, index) => {
      const head = index === 0 ? `${label}（${rows.length} 条）` : ' '.repeat(label.length + 4)
      lines.push(`${head}：${link.url}${link.title ? `  《${link.title}》` : ''}${link.note ? `  （${link.note}）` : ''}`)
    })
  }
  return lines
}

export function buildTools({ store, config = {}, version = '0.0.0' }) {
  const projectFor = (args, exec) => {
    if (args?.project) return args.project
    const cwd = cwdOf(exec)
    return cwd ?? null
  }

  const saveRequirement = {
    name: 'ph_save_requirement',
    description:
      'Save or update ONE requirement record in the project ledger, keyed by requirement id. ' +
      'Links: 需求文档 docUrl / WBS wbsUrl / 后端设计 designUrl / UI 设计 uiUrl，且**每一类都可以有多条**（用 links 数组）。' +
      'Given docUrl (or a doc link) the document title is read back automatically and saved (readTitle=false to skip). ' +
      '需求 id 缺省时按 `<项目名大写>-<需求号>` 自动拼接（如 SPMS-5921）。',
    parameters: obj(
      {
        id: str('需求 ID（如 SPMS-5921）。缺省时用 project + no 自动拼。'),
        no: str('需求号（如 5921）。只给号时自动拼出 id。'),
        project: str('所属项目（项目 id / 名称 / 别名 / 工作目录绝对路径）。缺省用当前会话工作目录。'),
        title: str('需求标题。缺省时用需求文档标题。'),
        docUrl: str('需求文档地址（URL 或本地文件路径）—— 语义是「替换该类主链接」。'),
        wbsUrl: str('WBS 地址（替换主链接）。'),
        wbsNote: str('WBS 备注（如排期、里程碑）。'),
        designUrl: str('后端设计文档地址（替换主链接）。'),
        designNote: str('后端设计备注。'),
        uiUrl: str('UI 设计链接（Figma / MasterGo / 蓝湖等；替换该类主链接）。'),
        uiNote: str('UI 设计备注。'),
        links: {
          type: 'array',
          description:
            '多条链接：UI / 需求 / WBS / 设计 都可多条。kind 认 doc(需求文档) | wbs | design(后端设计) | ui(UI 设计) | other，也认中文（需求/WBS/后端设计/UI设计）。默认按 (kind,url) 追加或更新。',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              kind: { type: 'string', description: 'doc | wbs | design | ui | other（或中文标签）。' },
              url: str('链接地址。'),
              title: str('这条链接的标题（文档类缺省会自动读回）。'),
              note: str('备注。'),
            },
            required: ['url'],
          },
        },
        replaceLinks: bool('true = links 里没出现的类别整类替换（面板整份保存时用）；默认只追加/更新。'),
        projects: {
          type: 'array',
          description:
            '这条需求要在哪些项目里开发（**可以多个**），每项自带「端」：`{project, platform, root?}`。' +
            '第一条 = 主项目（决定需求 ID 前缀）。传了就整体替换；只传 project 时按单项目处理。',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              project: str('项目 id / 名称 / 绝对路径。'),
              platform: str('这一端做什么：PC / APP / 服务端 / 小程序…（开新会话时提示词按它裁剪）。'),
              root: str('可选：该项目的目录（候选项目里带着时用）。'),
            },
            required: ['project'],
          },
        },
        platform: str('单项目写法时的「端」（PC / APP…）。'),
        status: str('状态：draft | planning | developing | testing | released | paused | dropped。'),
        priority: str('优先级（自由文本，如 P0/P1）。'),
        tags: strArr('标签。'),
        readTitle: bool('是否读取需求文档标题（默认 true）。'),
      },
      [],
    ),
    output: TEXT_OUT({ id: str('需求 ID。'), created: bool('是否新建。'), linkCount: num('链接条数。') }, ['text']),
    async execute(args, exec) {
      const project = projectFor(args, exec)
      const res = await store.saveRequirement({
        id: args.id,
        no: args.no,
        project,
        title: args.title,
        docUrl: args.docUrl,
        wbsUrl: args.wbsUrl,
        wbsNote: args.wbsNote,
        designUrl: args.designUrl,
        designNote: args.designNote,
        uiUrl: args.uiUrl,
        uiNote: args.uiNote,
        links: args.links,
        replaceLinks: args.replaceLinks,
        /** 多项目：每个项目自带「端」；不传时沿用单 project 字段 */
        projects: Array.isArray(args.projects) ? args.projects : undefined,
        platform: args.platform,
        status: args.status,
        priority: args.priority,
        tags: args.tags,
        readTitle: args.readTitle,
      })
      const r = res.requirement
      return {
        id: r.id,
        created: res.created,
        linkCount: (r.links ?? []).length,
        text: bullets([
          `${res.created ? '已新建' : '已更新'}需求 ${r.id}${r.title ? ` · ${r.title}` : ''}`,
          (r.projects ?? []).length > 1
            ? `项目（多项目，第一条是主项目）：${r.projects.map((p) => `${p.projectName ?? p.projectId}${p.platform ? `·${p.platform}` : ''}`).join('、')}`
            : `项目：${(r.projectName ?? r.projectId) || '-'}${(r.projects ?? [])[0]?.platform ? `·${r.projects[0].platform}` : ''}    状态：${r.status ?? '-'}`,
          ...renderLinkLines(r.links ?? []),
          res.titleRead?.ok ? `文档标题：${res.titleRead.title}（来源 ${res.titleRead.source}）` : null,
          res.noFromTitle ? `需求号 ${res.noFromTitle} 取自文档标题` : null,
          r.creator || r.product ? `创建人：${r.creator ?? '-'}　产品：${r.product ?? '-'}` : null,
          res.uiFromDoc ? `文档里的 UI 设计链接已自动带入 ${res.uiFromDoc} 条` : null,
          // 读文档认出来的「工作区 + 端」：真回填了就说回填了什么；只是建议就说建议（不覆盖手填）
          res.targetsFromDoc?.applied?.projects?.length
            ? `文档里认出的工作区已自动挂上：${res.targetsFromDoc.applied.projects.join('、')}`
            : null,
          // 「建议但没改」只在**真的什么都没动**时才提，否则会同时出现「没有改动」和「已补上」两句
          res.targetsFromDoc?.matched?.length && !res.targetsFromDoc?.applied?.projects?.length
            ? `文档里认出的工作区${res.targetsFromDoc?.applied?.platforms?.length ? '' : '（已有手填项目，**没有改动**）'}：${res.targetsFromDoc.matched.map((m) => m.projectId).join('、')}`
            : null,
          res.targetsFromDoc?.weakMatches?.length
            ? `文档里还疑似提到（只是提示，没写库）：${res.targetsFromDoc.weakMatches.map((m) => m.projectId).join('、')}`
            : null,
          res.targetsFromDoc?.applied?.platforms?.length ? `端已按文档补上：${res.targetsFromDoc.applied.platforms.join('、')}` : null,
          res.targetsFromDoc?.platforms?.length ? `文档里提到的端：${res.targetsFromDoc.platforms.join('、')}` : null,
          res.titleRead && !res.titleRead.ok ? `（文档标题没读到：${res.titleRead.error}）` : null,
          `→ ph_get_requirement {"id":"${r.id}"} 看详情`,
        ]),
      }
    },
  }

  const getRequirement = {
    name: 'ph_get_requirement',
    description: 'Read ONE requirement with its links (需求文档 / WBS / 后端设计 / UI 设计, each may have several), its development records and the days it was worked on.',
    parameters: obj({ id: str('需求 ID 或需求号。'), project: str('可选：项目（用于按号查找）。') }, ['id']),
    output: TEXT_OUT({ id: str('需求 ID。'), linkCount: num('链接条数。') }, ['text']),
    execute(args) {
      const row = store.getRequirement(args.id, { project: args.project ?? null })
      if (!row) {
        return { id: args.id, text: `没有找到需求 ${args.id}。可以用 ph_search 或 ph_list_requirements 找一下。` }
      }
      const req = store.attachLinksOne(store.requirementDetail(row.id))
      const logs = store.listLogs({ requirement: row.id, limit: 30, archived: 'include' })
      const days = store.timeline({ requirement: row.id, limit: 14 })
      return {
        id: req.id,
        linkCount: (req.links ?? []).length,
        text: bullets([
          `${req.id}${req.title ? ` · ${req.title}` : ''}`,
          (req.projects ?? []).length > 0
            ? `项目：${req.projects.map((p) => `${p.projectName ?? p.projectId}${p.platform ? `·${p.platform}` : ''}${p.primary ? '（主）' : ''}`).join('、')}    状态：${req.status ?? '-'}${req.priority ? `    优先级：${req.priority}` : ''}`
            : `项目：${(req.projectName ?? req.projectId) || '-'}    状态：${req.status ?? '-'}${req.priority ? `    优先级：${req.priority}` : ''}`,
          req.product ? `产品：${req.product}　创建人：${req.creator ?? '-'}` : null,
          (req.codeTouches ?? []).length
            ? `代码落点（git 事实，近一年的带号提交）：${req.codeTouches.map((t) => `${t.module}（${t.commits} 次，最近 ${t.lastSeen}）`).join('；')}`
            : null,
          (req.figmaOverlaps ?? []).length
            ? `⚠ 同稿冲突信号：与 ${req.figmaOverlaps.map((o) => `${o.id}${o.title ? `（${o.title}）` : ''}`).join('、')} 引用同一份 Figma 稿（${req.figmaOverlaps[0].fileKey.slice(0, 12)}…）`
            : null,
          Object.keys(req.roles ?? {}).length ? `角色：${Object.entries(req.roles).map(([k, v]) => `${k} ${v}`).join('　·　')}` : null,
          ...renderLinkLines(req.links ?? []),
          req.tags?.length ? `标签：${req.tags.join(', ')}` : null,
          req.archivedAt ? '（该需求已归档）' : null,
          req.lastWorkedAt ? `最近开发：${req.lastWorkedAt}` : null,
          '',
          `开发记录 ${logs.total} 条：`,
          ...logs.items.slice(0, 12).map((l) => `  ${l.date}  [${l.kind}] ${l.title ?? ''}${l.source === 'session-scan' ? '（会话扫描）' : ''}`),
          days.length ? '' : null,
          days.length ? '按天活动（会话扫描）：' : null,
          ...days.map((d) => `  ${d.date}  ${d.msgs} 条消息${d.projects[0]?.requirements?.[0]?.msgs ? ` / 该需求 ${d.projects[0].requirements[0].msgs} 条` : ''}`),
        ]),
      }
    },
  }

  const listRequirements = {
    name: 'ph_list_requirements',
    description: 'List requirement records, optionally filtered by project, keyword or status.',
    parameters: obj(
      {
        project: str('项目过滤。'),
        q: str('关键词（匹配需求 ID / 标题 / 文档标题 / 标签）。'),
        status: str('状态过滤。'),
        archived: ARCHIVED_ARG,
        limit: num('最多返回条数（默认 30）。'),
      },
      [],
    ),
    output: TEXT_OUT({ count: num('条数。'), total: num('总数。') }, ['text']),
    execute(args) {
      const res = store.listRequirements({
        project: args.project ?? null,
        q: args.q ?? null,
        status: args.status ?? null,
        archived: args.archived ?? 'exclude',
        limit: args.limit ?? 30,
      })
      if (res.total === 0) return { count: 0, total: 0, text: '（没有匹配的需求）' }
      return {
        count: res.items.length,
        total: res.total,
        text: bullets([
          `共 ${res.total} 条，显示 ${res.items.length} 条：`,
          ...res.items.map(
            (r) =>
              `- ${r.id}${r.title ? ` · ${r.title}` : ''}  [${(r.projectName ?? r.projectId) || '-'} / ${r.status ?? '-'}]` +
              `${r.lastWorkDate ? `  最近开发 ${r.lastWorkDate}` : ''}${r.workCount ? `  记录 ${r.workCount} 条` : ''}${r.links?.length ? `  链接 ${r.links.length} 条` : ''}${r.archivedAt ? '  （已归档）' : ''}`,
          ),
        ]),
      }
    },
  }

  const listProjects = {
    name: 'ph_list_projects',
    description: 'List projects in the ledger plus the project candidates discovered from the current workspace, the host workspace registry and past sessions.',
    parameters: obj({ cwd: str('可选：以哪个工作目录为基准找候选项目（缺省用当前会话工作目录）。') }, []),
    output: TEXT_OUT({ count: num('条数。') }, ['text']),
    async execute(args, exec) {
      const cwd = args.cwd ?? cwdOf(exec)
      const projects = store.listProjects({ cwd })
      const candidates = await store.candidateProjects(cwd)
      return {
        count: projects.length,
        text: bullets([
          `台账里的项目 ${projects.length} 个：`,
          ...projects.map(
            (p) => `- ${p.name}（${p.id}）${p.root ? `  ${p.root}` : ''}${p.requirementCount ? `  需求 ${p.requirementCount} 条` : ''}${p.lastWorkedDate ? `  最近开发 ${p.lastWorkedDate}` : ''}`,
          ),
          '',
          `候选项目（当前工作区 / 宿主工作区注册表 / 历史会话）${candidates.length} 个：`,
          ...candidates.slice(0, 30).map((c) => `- ${c.name}（${c.id}）  [${c.source}]${c.root ? `  ${c.root}` : ''}`),
          cwd ? `\n（基准工作目录：${cwd}）` : null,
        ]),
      }
    },
  }

  const logWork = {
    name: 'ph_log_work',
    description:
      'Add or edit ONE development record — e.g. "今天解决了 bug 55036"（kind=bug）、"评审了 X 需求的设计"（kind=review）。' +
      '传 id 即为**编辑**（只改传了的字段；扫描派生的记录也能改，且不会被下次增量扫描覆盖）。' +
      'Add defaults to today and to the current session project.',
    parameters: obj(
      {
        id: num('记录 id：传了就是编辑这条记录（只改传了的字段）。'),
        title: str('记录标题，如「修复 55036 分页越界」（新增必填；编辑时可省）。'),
        date: str('日期 YYYY-MM-DD，缺省今天。'),
        project: str('项目（缺省当前会话工作目录）。'),
        requirement: str('关联需求 ID / 需求号（可空，如纯 bug 修复）。'),
        kind: KIND_ARG,
        detail: str('详情。'),
        minutes: num('耗时分钟。'),
      },
      [],
    ),
    output: TEXT_OUT({ id: num('记录 id。'), created: bool('是否新建。') }, ['text']),
    execute(args, exec) {
      if (args.id !== undefined) {
        const updated = store.updateLog(args.id, {
          date: args.date,
          project: args.project,
          requirement: args.requirement,
          kind: args.kind,
          title: args.title,
          detail: args.detail,
          minutes: args.minutes,
        })
        if (!updated) return { id: Number(args.id), created: false, text: `没找到记录 #${args.id}` }
        return {
          id: updated.id,
          created: false,
          text: `已更新 #${updated.id}：${updated.date}  [${updated.kind}] ${updated.title}（项目 ${(updated.projectName ?? updated.projectId) || '-'}${updated.requirementId ? ` / 需求 ${updated.requirementId}` : ''}）`,
        }
      }
      if (!args.title) return { id: 0, created: false, text: '新增记录需要 title' }
      const log = store.addLog({
        date: args.date,
        project: projectFor(args, exec),
        requirement: args.requirement,
        kind: args.kind ?? 'dev',
        title: args.title,
        detail: args.detail,
        minutes: args.minutes,
        source: 'manual',
      })
      return {
        id: log.id,
        created: true,
        text: `已记录 #${log.id}：${log.date}  [${log.kind}] ${log.title}（项目 ${(log.projectName ?? log.projectId) || '-'}${log.requirementId ? ` / 需求 ${log.requirementId}` : ''}）`,
      }
    },
  }

  const search = {
    name: 'ph_search',
    description: 'Search the whole ledger across requirements, development records and per-day activity; filter by project, requirement, date range or kind.',
    parameters: obj(
      {
        q: str('关键词。'),
        project: str('按项目过滤。'),
        requirement: str('按需求过滤（ID 或号）。'),
        from: str('起始日期 YYYY-MM-DD。'),
        to: str('结束日期 YYYY-MM-DD。'),
        kind: KIND_ARG,
        archived: ARCHIVED_ARG,
        limit: num('每类最多返回条数（默认 30）。'),
      },
      [],
    ),
    output: TEXT_OUT({ requirements: num('命中需求数。'), logs: num('命中记录数。') }, ['text']),
    execute(args) {
      const res = store.search({
        q: args.q ?? null,
        project: args.project ?? null,
        requirement: args.requirement ?? null,
        from: args.from ?? null,
        to: args.to ?? null,
        kind: args.kind ?? null,
        archived: args.archived ?? 'exclude',
        limit: args.limit ?? 30,
      })
      const fmtDay = (d) =>
        `- ${d.date}  ${d.msgs} 条消息 / ${d.projects.length} 个项目：` +
        d.projects
          .map((p) => `${(p.projectName ?? p.projectId) || '未指定'}${p.requirements.length ? `（${p.requirements.map((r) => r.id).join('、')}）` : ''}`)
          .join('；')
      return {
        requirements: res.requirementTotal,
        logs: res.logTotal,
        text: bullets([
          `需求命中 ${res.requirementTotal} 条，开发记录命中 ${res.logTotal} 条。`,
          res.requirements.length ? '\n需求：' : null,
          ...res.requirements.slice(0, 15).map((r) => `- ${r.id}${r.title ? ` · ${r.title}` : ''}  [${(r.projectName ?? r.projectId) || '-'}]`),
          res.logs.length ? '\n开发记录：' : null,
          ...res.logs.slice(0, 20).map((l) => `- ${l.date} [${l.kind}] ${l.title ?? ''}${l.requirementId ? `  (${l.requirementId})` : ''}`),
          res.days.length ? '\n按天活动：' : null,
          ...res.days.slice(0, 14).map(fmtDay),
        ]),
      }
    },
  }

  const scanSessions = {
    name: 'ph_scan_sessions',
    description:
      'Scan DSH session logs (multi-frame zstd) and record which project / which requirement was worked on, day by day. ' +
      'Incremental only: sessions whose mtime+size are unchanged since the last scan are skipped; dryRun=true only reports.',
    parameters: obj(
      {
        dryRun: bool('只报告不写库。'),
        since: str('只扫 mtime 晚于该时间戳（毫秒）或日期 YYYY-MM-DD 的会话。'),
        limit: num('本轮最多真正扫描多少个会话（默认 300；文件枚举看全量，超出部分留给下一轮）。'),
      },
      [],
    ),
    output: TEXT_OUT({ changed: num('本次实际扫描的会话数。'), logs: num('新增开发记录数。') }, ['text']),
    async execute(args) {
      const since = args.since ? (String(args.since).includes('-') ? Date.parse(`${args.since}T00:00:00+08:00`) : Number(args.since)) : null
      const res = await store.scanSessions({ dryRun: args.dryRun === true, since, limit: args.limit ?? 300 })
      return {
        changed: res.changed,
        logs: res.logs,
        text: bullets([
          `会话文件 ${res.files} 个：实际扫描 ${res.changed} 个，跳过 ${res.skipped} 个（未变化/空会话）${args.dryRun ? '（dryRun，未写库）' : ''}。`,
          `写入活动 ${res.activities} 条、开发记录 ${res.logs} 条；覆盖日期：${res.days.join(', ') || '（无）'}`,
          res.errors.length ? `错误 ${res.errors.length} 个：${res.errors.slice(0, 3).map((e) => `${String(e.file ?? '').split('/').slice(-2).join('/')} → ${e.error}`).join(' | ')}` : null,
          res.sessions.length ? '\n明细：' : null,
          ...res.sessions.slice(0, 20).map((s) => `- ${s.cwd ?? '?'} → ${s.projectId ?? '?'}  ${s.msgs} 条消息  ${s.days.join(' ')}${s.title ? `  「${s.title}」` : ''}`),
        ]),
      }
    },
  }

  const report = {
    name: 'ph_report',
    description: 'Development report: for each day, which projects were worked on and which requirements — built from session scans plus manual records.',
    parameters: obj({ from: str('起始日期 YYYY-MM-DD。'), to: str('结束日期 YYYY-MM-DD。'), project: str('项目过滤。'), limit: num('最多天数（默认 30）。') }, []),
    output: TEXT_OUT({ days: num('天数。') }, ['text']),
    execute(args) {
      const res = store.report({ from: args.from ?? null, to: args.to ?? null, project: args.project ?? null, limit: args.limit ?? 30 })
      if (res.days.length === 0) return { days: 0, text: '（这段时间没有任何开发记录；先跑 ph_scan_sessions 扫一遍会话）' }
      return {
        days: res.days.length,
        text: bullets([
          `${res.totals.days} 天 / ${res.totals.projectCount} 个项目 / ${res.totals.requirementCount} 个需求 / ${res.totals.logCount} 条记录`,
          '',
          ...res.days.map((d) => {
            const head = `${d.date}（${d.msgs} 条消息，${d.sessionCount} 个会话${d.logCount ? `，${d.logCount} 条记录` : ''}）`
            const lines = d.projects.map((p) => {
              const reqs = p.requirements.map((r) => `${r.id}${r.title ? `(${r.title})` : ''}×${r.msgs}`).join('、')
              return `    - ${(p.projectName ?? p.projectId) || '未指定项目'}：${reqs || '（无需求号）'}`
            })
            return [head, ...lines].join('\n')
          }),
        ]),
      }
    },
  }

  const archive = {
    name: 'ph_archive',
    description:
      'Archive / restore / hard-delete a requirement, development record or project. Archived rows stay in the database and are hidden from default lists; ' +
      '`hard:true` permanently deletes (irreversible — a deleted requirement also drops all of its links).',
    parameters: obj(
      {
        target: { type: 'string', enum: ['requirement', 'log', 'project'], description: '归档对象。' },
        id: str('对象 id（需求的 id / 记录的数字 id / 项目 id）。'),
        archived: bool('true 归档（默认），false 恢复。'),
        hard: bool('true = 彻底删除（不可恢复，忽略 archived）。面板归档视图里的「删除」按钮走的就是这条。'),
      },
      ['target', 'id'],
    ),
    output: TEXT_OUT({ changed: num('实际改动的行数。'), deleted: bool('是否彻底删除。') }, ['text']),
    execute(args) {
      if (args.hard === true) {
        if (args.target === 'requirement') {
          const deleted = store.deleteRequirement(args.id)
          return { changed: deleted, deleted: Boolean(deleted), text: deleted ? `已彻底删除需求 ${args.id}（连同它的全部链接，不可恢复）` : `没找到需求 ${args.id}` }
        }
        if (args.target === 'log') {
          const deleted = store.deleteLog(args.id)
          return { changed: deleted, deleted: Boolean(deleted), text: deleted ? `已彻底删除记录 #${args.id}（不可恢复）` : `没找到记录 #${args.id}` }
        }
        return { changed: 0, deleted: false, text: '项目不支持彻底删除（避免误删一整条台账线）；需要的话先归档它。' }
      }
      const flag = args.archived !== false
      if (args.target === 'requirement') {
        const res = store.archiveRequirement(args.id, flag)
        return { changed: res.changed, deleted: false, text: res.changed ? `${flag ? '已归档' : '已恢复'}需求 ${args.id}` : `没找到需求 ${args.id}` }
      }
      if (args.target === 'log') {
        const res = store.archiveLog(args.id, flag)
        return { changed: res.changed, deleted: false, text: res.changed ? `${flag ? '已归档' : '已恢复'}记录 #${args.id}` : `没找到记录 #${args.id}` }
      }
      const res = store.archiveProject(args.id, flag)
      return { changed: res.changed, deleted: false, text: res.changed ? `${flag ? '已归档' : '已恢复'}项目 ${args.id}` : `没找到项目 ${args.id}` }
    },
  }

  const docTitle = {
    name: 'ph_doc_title',
    description:
      'Read a requirement document (URL or local file) and return its structure: 标题、谁创建的、谁是「产品」、角色表（UI/前端/后端/QA…）、' +
      '页面里的 UI 设计链接（Figma/MasterGo/蓝湖…），以及**这条需求要落在哪些工作区、每个工作区做哪一端**的线索（targets：platforms + projectTokens）。' +
      '内部站点（Confluence/禅道）走浏览器中继带登录态读。projectTokens 是候选串，要拿已知项目清单去对（ph_list_projects 的结果）。',
    parameters: obj({ url: str('文档 URL 或本地路径。') }, ['url']),
    output: TEXT_OUT(
      {
        title: str('读到的标题。'),
        creator: str('谁创建的（Confluence 走 REST，禅道/正文从页面里认）。'),
        product: str('谁是「产品」（页面角色表里的 产品/产品经理）。'),
        roles: { type: 'object', description: '角色表全量：{ 产品, UI, 前端, 后端, QA… }。' },
        uiLinks: { type: 'array', description: '页面里的 UI 设计链接（Figma/MasterGo/蓝湖…），带 PC端/APP端 标签。' },
        targets: {
          type: 'object',
          description: '要落在哪些工作区 / 每个工作区做哪一端的线索：{ platforms: ["PC","APP"], projectTokens: ["demo-app","org/repo"] }。',
        },
      },
      ['text'],
    ),
    async execute(args) {
      const res = await resolveDocTitle(args.url, { timeoutMs: config.docTimeoutMs })
      if (!res.ok) return { title: '', text: `没读到标题：${res.error}` }
      const roleLines = Object.entries(res.roles ?? {}).map(([role, who]) => `${role} ${who}`)
      const targets = res.targets ?? { platforms: [], projectTokens: [] }
      return {
        title: res.title,
        creator: res.creator ?? '',
        product: res.product ?? '',
        roles: res.roles ?? {},
        uiLinks: res.uiLinks ?? [],
        targets,
        text: bullets([
          `${res.title}（来源 ${res.source}${res.viaSession ? ` · 经 ${res.strategy}` : ''}）`,
          res.creator ? `创建人：${res.creator}${res.createdDate ? `（${String(res.createdDate).slice(0, 10)}）` : ''}` : null,
          res.product ? `产品：${res.product}　← 需求负责人` : null,
          roleLines.length ? `角色：${roleLines.join('　·　')}` : null,
          res.space ? `空间：${res.space}` : null,
          (res.uiLinks ?? []).length ? `UI 设计链接 ${res.uiLinks.length} 条：` : null,
          ...(res.uiLinks ?? []).map((l) => `  · ${l.title ? `[${l.title}] ` : ''}${l.url}`),
          (targets.platforms ?? []).length ? `这条需求涉及的端：${targets.platforms.join('、')}` : null,
          (targets.projectTokens ?? []).length ? `文档里提到的项目/仓库候选：${targets.projectTokens.slice(0, 10).join('、')}（用 ph_list_projects 对一下真名）` : null,
        ]),
      }
    },
  }

  const link = {
    name: 'ph_link',
    description:
      'Manage the links of ONE requirement: 需求文档 / WBS / 后端设计 / UI 设计（Figma、MasterGo、蓝湖…）/ 其它，**每类都可以有多条**。' +
      'action=add 追加（或按 (kind,url) 更新标题/备注）、remove 删一条、list 列全部。',
    parameters: obj(
      {
        action: { type: 'string', enum: ['add', 'remove', 'list'], description: 'add | remove | list。' },
        id: str('需求 ID（如 SPMS-5921）。'),
        kind: str('doc(需求文档) | wbs | design(后端设计) | ui(UI 设计) | other，也认中文（需求/ WBS /后端设计/UI设计/设计稿）。'),
        url: str('链接地址（add / remove 用）。'),
        title: str('这条链接的标题（add 用；文档类缺省自动读回）。'),
        note: str('备注（add 用）。'),
        linkId: num('链接 id（remove 用它更精确，可替代 kind+url）。'),
        readTitle: bool('add 文档类链接时是否读回标题（默认 true）。'),
      },
      ['action', 'id'],
    ),
    output: TEXT_OUT({ ok: bool('是否成功。'), count: num('操作后的链接条数。') }, ['text', 'ok']),
    async execute(args) {
      const row = store.getRequirement(args.id)
      if (!row) return { ok: false, count: 0, text: `没有找到需求 ${args.id}` }
      if (args.action === 'list') {
        return { ok: true, count: store.listLinks(row.id).length, text: bullets([`${row.id} 的链接：`, ...renderLinkLines(store.listLinks(row.id))]) }
      }
      if (args.action === 'remove') {
        const removed = store.removeLink({ id: args.linkId ?? null, requirementId: row.id, kind: args.kind ?? null, url: args.url ?? null })
        store.syncPrimaryMirrors(row.id)
        const links = store.listLinks(row.id)
        return { ok: removed > 0, count: links.length, text: removed ? `已删除 ${removed} 条链接\n${renderLinkLines(links).join('\n')}` : '没找到要删的链接（可用 ph_link action=list 看 id）' }
      }
      if (!args.url) return { ok: false, count: store.listLinks(row.id).length, text: 'add 需要 url' }
      let title = args.title ? String(args.title) : null
      if (!title && normLinkKind(args.kind) === 'doc' && args.readTitle !== false) {
        const res = await resolveDocTitle(args.url, { timeoutMs: config.docTimeoutMs })
        if (res?.ok) title = res.title
      }
      const added = store.upsertLink(row.id, { kind: args.kind, url: args.url, title, note: args.note ?? null })
      store.syncPrimaryMirrors(row.id)
      const links = store.listLinks(row.id)
      return { ok: Boolean(added), count: links.length, text: bullets([`已添加 ${added?.kindLabel ?? ''}链接：${added?.url ?? args.url}`, ...renderLinkLines(links)]) }
    },
  }

  const brief = {
    name: 'ph_brief',
    description:
      'Render ONE requirement as a ready-to-use brief/prompt: 需求 ID/标题/**本次开发的项目与端**/状态 + 相关资料链接（需求文档/WBS/后端设计/UI 设计）' +
      '+ 最近开发记录 + 明确「本次只做哪一端」的任务提示。面板「开新会话」用的就是同一份文本。',
    parameters: obj(
      {
        id: str('需求 ID 或需求号。'),
        project: str('可选：按哪个项目来做这份简报（多项目需求用它挑；不传用主项目）。提示词会剔除属于其它端的资料。'),
        platform: str('可选：本次要做的端（PC / APP / 服务端…）；不传就用该项目自带的端。'),
        branch: str('可选：提示词里要不要带「开工前拉新分支」那段、以及**从哪儿拉**：`master` = 从 master 拉（旧写法 true 等价于此）；`current` = 从当前分支拉；不传 / `false` = 不带分支段。分支名格式 feature/YYYYMMDD-需求名称英文-需求号。'),
        task: str('可选：覆盖结尾那句任务提示。'),
        logs: num('带上多少条最近开发记录（默认 8，0 = 不带）。'),
        resume: str('可选：要不要带「上次做到哪」段（按需求号聚合关联分支与未收口项）。默认带；传 `false` / `0` 关闭。'),
      },
      ['id'],
    ),
    output: TEXT_OUT(
      {
        ok: bool('是否找到需求。'),
        brief: str('简报全文。'),
        platform: str('本次要做的端。'),
        branch: str('要拉的分支名（没带分支段时为空）。'),
        branchMode: str('拉分支的基线：master / current（没带分支段时为空）。'),
      },
      ['text', 'ok'],
    ),
    async execute(args) {
      // 续做段需要读 git 与账本，所以先异步聚合再交给同步渲染。
      // fail-soft：聚合失败就当没有，绝不让 ph_brief 报错。
      const wantResume = !(args.resume === false || String(args.resume ?? '') === 'false' || String(args.resume ?? '') === '0')
      let resume = null
      if (wantResume) {
        try {
          const { resumeForBrief } = await import('./resume.js')
          resume = await resumeForBrief(store, args.id, { project: args.project ?? null })
        } catch {
          resume = null
        }
      }
      const result = buildRequirementBrief(store, args.id, {
        project: args.project ?? null,
        platform: args.platform ?? null,
        branch: normBranchMode(args.branch),
        task: args.task ?? null,
        logLimit: args.logLimit ?? args.logs ?? 8,
        resume,
      })
      if (!result.ok) return { ok: false, brief: '', text: `没有找到需求 ${args.id}` }
      return {
        ok: true,
        brief: result.brief,
        platform: result.platform ?? '',
        branch: result.branch ?? '',
        branchMode: result.branchMode ?? '',
        text: result.brief,
      }
    },
  }

  const drift = {
    name: 'ph_drift',
    description:
      '需求漂移对账（DESIGN §9.3）：把「需求文档（意图）× 代码（事实）× 会话/记录（过程）」三条时间线对齐，' +
      '⚠️ 判据是**记录里出现了文档之外的变更语义**（改成/新增/去掉…）才叫 `doc-stale`；' +
      '「文档在前、开发在后」是 `work-since-doc`（正常推进，不是漂移）；文档最近有更新是 `doc-newer`；都停了是 `silent`。' +
      'action=refresh 会先抓文档版本/正文指纹（**只存 hash + 摘要，不存全文**）。',
    parameters: obj(
      {
        action: { type: 'string', enum: ['list', 'refresh', 'todos', 'sync-todos', 'enable-todos', 'disable-todos', 'close-todo'], description: 'list 读上次结果；refresh 抓快照再重算；todos 看待办；sync-todos 同步；enable/disable-todos 开关（默认关）；close-todo 关掉某条。' },
        id: str('可选：只对这条需求 refresh。'),
        silentDays: num('多久没动静算「很久」（默认 30 天）。'),
        todoId: num('close-todo 用：待办 id。'),
      },
      [],
    ),
    output: TEXT_OUT({ items: { type: 'array', description: '对账结果。' } }, ['text']),
    async execute(args) {
      if (args.action === 'todos') {
        const enabled = store.driftTodoEnabled()
        const items = store.listDriftTodos({ status: args.todoId ? 'all' : 'open', limit: 100 })
        return {
          items,
          text: bullets([
            `变更待办（${enabled ? '已启用' : '**默认关闭**'}）：${items.length} 条`,
            ...items.slice(0, 20).map((t) => `#${t.id}　${t.requirement_id}　${t.title}${t.signal_date ? `（${t.signal_date}）` : ''}`),
            enabled ? null : '要启用：ph_drift {"action":"enable-todos"} —— 启用后「文档可能没跟上」的需求会自动生成待办',
          ]),
        }
      }
      if (args.action === 'enable-todos' || args.action === 'disable-todos') {
        const enabled = args.action === 'enable-todos'
        store.setDriftTodoEnabled(enabled)
        const synced = enabled ? store.syncDriftTodos() : null
        return { items: synced?.todos ?? [], text: `${enabled ? '已启用' : '已关闭'}变更待办${synced ? `；同步结果：新建 ${synced.created} / 更新 ${synced.updated} / 自动关闭 ${synced.closed}` : ''}` }
      }
      if (args.action === 'sync-todos') {
        if (!store.driftTodoEnabled()) return { items: [], text: '变更待办是关闭状态（默认）。先 ph_drift {"action":"enable-todos"}' }
        const synced = store.syncDriftTodos({ force: true })
        return { items: synced.todos, text: `同步完成：新建 ${synced.created} / 更新 ${synced.updated} / 自动关闭 ${synced.closed}` }
      }
      if (args.action === 'close-todo') {
        if (!args.todoId) return { items: [], text: 'close-todo 需要 todoId' }
        const closed = store.closeDriftTodo(args.todoId, { reason: 'agent 标记完成' })
        return { items: [], text: closed.changed ? `已关闭待办 #${args.todoId}` : `没找到开放的待办 #${args.todoId}` }
      }
      if (args.action === 'refresh') {
        const snapshots = await store.refreshDocSnapshots({ id: args.id ?? null, all: !args.id, limit: 50 })
        const computed = store.computeDrift({ silentDays: args.silentDays ?? 30 })
        const stale = computed.rows.filter((r) => r.verdict === 'doc-stale')
        return {
          items: computed.rows,
          text: bullets([
            `文档快照：${snapshots.snapshots.filter((s) => s.ok).length}/${snapshots.snapshots.length} 成功（只存版本号 + 正文 hash + 摘要）`,
            `对账完成：${computed.rows.length} 条需求`,
            stale.length ? `⚠ 文档可能没跟上 ${stale.length} 条：${stale.map((r) => r.requirementId).join('、')}` : '没有「文档没跟上」的需求',
          ]),
        }
      }
      const items = store.listDrift({ limit: 200 })
      if (items.length === 0) return { items: [], text: '还没有对账结果。先 ph_drift {"action":"refresh"}' }
      return {
        items,
        text: bullets([
          `对账结果（${items.length} 条）：`,
          ...items.slice(0, 20).map((r) => `${r.verdict === 'doc-stale' ? '⚠ ' : ''}${r.requirement_id}　${r.verdict}　文档 ${r.doc_changed_at ?? '-'} / 代码 ${r.code_last_at ?? '-'} / 记录 ${r.session_last_at ?? '-'}`),
        ]),
      }
    },
  }

  const review = {
    name: 'ph_review',
    description:
      '一键「评审影响报告」（DESIGN §9.4）：给一条需求，输出 ① 相关历史需求（同 Figma 稿/同代码模块/同项目端/关键词）' +
      '② 潜在冲突点（按证据强度）③ 建议在会上问清楚的问题 ④ 文档缺口检查（权限/边界异常/兼容/回滚/接口/验收/迁移）。' +
      '全部基于台账 + git 索引 + 文档快照，**只给证据，不替你做冲突判定**。',
    parameters: obj({ id: str('需求 ID 或需求号。'), project: str('可选：按哪个项目/端做这份报告。'), platform: str('可选：本次要做的端。') }, ['id']),
    output: TEXT_OUT({ markdown: str('报告全文（Markdown，也可当新会话提示词）。'), related: { type: 'array', description: '相关历史需求。' } }, ['text']),
    execute(args) {
      const report = store.buildReviewReport(args.id, { project: args.project ?? null, platform: args.platform ?? null })
      if (!report.ok) return { ok: false, markdown: '', text: `没有找到需求 ${args.id}` }
      return { ok: true, markdown: report.markdown, related: report.related, text: report.markdown }
    },
  }

  const evidence = {
    name: 'ph_evidence',
    description:
      '需求**证据池**：似然比（likelihood ratio）口径的贝叶斯步进 —— 一条证据把「这条判断成立」的置信度从 p_before 推到 p_after。' +
      '⚠️ 与 `ph_review` 的「相关度加权」**不是一回事**：ph_review 的 WEIGHT（同 Figma 稿 5 / 同代码模块 4 / 同设计文档 3 / 同项目同端 2 / 标题关键词 1）' +
      '只用来给「相关历史需求」**排序**，数值没有概率含义、相加也不能当置信度；' +
      'ph_evidence 才是概率口径：`LR = p(证据|真) / p(证据|假)`（夹在 [1/50, 50]），`p_after = clamp(sigmoid(logit(p_before) + 回执权重 × ln LR))`。两者并存，互不替代。' +
      'action=add 收录一条证据（**五道闸**，任一不过即拒收：① `receipt` 不是非空字符串 / ② `pTrue`·`pFalse` 缺失、非有限数或不在 (0,1]（`pTrue=pFalse=0` 单独按「没有信息」拒收）/ ' +
      '③ LR 落在开区间 (0.8, 1.25) 的噪声带 / ④ 回执等级 `none`、不认识或显式空串 / ⑤ `direction` 与 LR 方向不一致（填反了）；' +
      '拒收时把 reason 原样返回，不写库）；action=list 看证据链与该需求当前后验（= 最新一条证据的 p_after，写一条覆盖一次）。',
    parameters: obj(
      {
        action: { type: 'string', enum: ['add', 'list'], description: 'add 收录一条证据；list 看证据链与当前后验。' },
        id: str('需求 ID 或需求号（如 DEMO-1001）。'),
        claim: str('这条证据证明了哪一句话（add 必填；一句话，不参与判定，只影响可读性）。'),
        evidenceClass: str('证据类别（自由文本，如 test / doc / git / session / api）；只作分类，不参与判定。'),
        pTrue: num('p(证据 | 该判断为真)：判断为真时看到这个观测的可能性，**必须在 (0,1] 内**（概率，不是随便一个比值）。'),
        pFalse: num('p(证据 | 该判断为假)：判断为假时也能看到它的可能性，**必须在 (0,1] 内**。pTrue / pFalse 就是 LR（夹在 [1/50,50]）。'),
        receipt: str('回执：命令与退出码、文件路径、URL、测试输出…（必须是**非空字符串**，否则拒收：无法区分「真看到」与「编出来」）。'),
        receiptGrade: {
          type: 'string',
          enum: ['verified', 'artifact', 'none'],
          description: '回执等级：verified 亲眼验证（权重 1.0）| artifact 有产物可复算（0.6）| none 无回执（权重 0 = 拒收）。省略 = artifact；传空串/非字符串会被拒收。',
        },
        direction: {
          type: 'string',
          enum: ['support', 'refute'],
          description: '可选：这条证据是支撑还是反驳。给了就必须与 LR 方向一致（LR>1 → support，LR<1 → refute）；填反了会被拒收（否则证据会朝反方向推）。',
        },
        p: num('可选：起点置信度。缺省用该需求当前后验（没有证据时先验 0.5），即链式推进。'),
      },
      ['action', 'id'],
    ),
    output: TEXT_OUT(
      {
        ok: bool('是否收下（拒收时 false）。'),
        lr: num('似然比（拒收时为空）。'),
        pAfter: num('推进后的后验（拒收时为当前后验）。'),
        count: num('该需求的证据条数。'),
        items: { type: 'array', description: '证据链（旧 → 新）。' },
      },
      ['text', 'ok'],
    ),
    execute(args) {
      const row = store.getRequirement(args.id)
      if (!row) return { ok: false, lr: null, pAfter: null, count: 0, items: [], text: `没有找到需求 ${args.id}` }
      const posterior = store.evidencePosterior(row.id)
      if (args.action === 'list') {
        const items = store.listEvidence(row.id)
        return {
          ok: true,
          lr: null,
          pAfter: posterior.p,
          count: items.length,
          items,
          text: bullets([
            `${row.id} 的证据链（似然比口径）：${items.length} 条，当前后验 p=${posterior.p.toFixed(3)}（先验 ${posterior.prior.toFixed(2)}）`,
            ...items.map(
              (e) =>
                `#${e.id}　${e.lr?.toFixed(2) ?? '-'}　w=${e.weight?.toFixed(2) ?? '-'}　p ${e.pBefore?.toFixed(3) ?? '-'} → ${e.pAfter?.toFixed(3) ?? '-'}　${e.claim}` +
                `${e.evidenceClass ? `　[${e.evidenceClass}]` : ''}`,
            ),
            items.length === 0 ? '（还没有证据。收录：ph_evidence {"action":"add","id":"…","claim":"…","pTrue":0.9,"pFalse":0.2,"receipt":"…","receiptGrade":"verified"}）' : null,
          ]),
        }
      }
      // 显式挡掉未知 action：别让「拼错 action」默默落进 add 去写库（宿主 enum 只是第一道）
      if (args.action !== 'add') {
        return {
          ok: false,
          lr: null,
          pAfter: posterior.p,
          count: posterior.count,
          items: store.listEvidence(row.id),
          text: `不认识的 action：${args.action}（只认 add / list）`,
        }
      }
      const claim = String(args.claim ?? '').trim()
      if (!claim) {
        return { ok: false, lr: null, pAfter: posterior.p, count: posterior.count, items: store.listEvidence(row.id), text: '拒收：claim 不能为空 —— 证据得说清它证明了哪一句话' }
      }
      const verdict = admit({
        claim,
        pTrue: args.pTrue,
        pFalse: args.pFalse,
        receipt: args.receipt,
        receiptGrade: args.receiptGrade,
        direction: args.direction,
        p: args.p ?? posterior.p,
      })
      const items = store.listEvidence(row.id)
      if (!verdict.ok) {
        return { ok: false, lr: null, pAfter: posterior.p, count: posterior.count, items, text: `拒收：${verdict.reason}` }
      }
      const saved = store.addEvidence(row.id, {
        claim,
        evidenceClass: args.evidenceClass ?? null,
        receipt: String(args.receipt).trim(),
        pTrue: Number(args.pTrue),
        pFalse: Number(args.pFalse),
        lr: verdict.lr,
        weight: verdict.weight,
        pBefore: verdict.pBefore,
        pAfter: verdict.pAfter,
      })
      return {
        ok: true,
        lr: verdict.lr,
        pAfter: verdict.pAfter,
        count: posterior.count + 1,
        items: store.listEvidence(row.id),
        text: bullets([
          `已收录证据 #${saved?.id ?? '?'}（${row.id}，${verdict.direction === 'support' ? '支撑' : '反驳'}）`,
          `LR=${formatLr(verdict.lr)}　回执 ${verdict.receiptGrade}（w=${verdict.weight.toFixed(2)}）　p ${formatPpair(verdict.pBefore, verdict.pAfter).join(' → ')}`,
          `该需求当前后验：p=${verdict.pAfter.toFixed(3)}（证据 ${posterior.count + 1} 条）`,
        ]),
      }
    },
  }

  const discover = {
    name: 'ph_discover',
    description:
      '发现历史需求（**不是导入**）：从共享源找出"看起来是需求"的东西排进**候选箱**，采纳了才进台账。' +
      '来源 ① Confluence 文档树（`ancestor=<需求文档根>`，能看到**别人建的**文档）② git 带号分支（零成本骨架：需求号+代码落点）。' +
      '候选带打分：近期改过文档/代码、**与你在做的需求同模块**的排前面。多人协作下这是唯一可行的入口（同事的会话日志看不到，只有 git 与文档是共享的）。',
    parameters: obj(
      {
        action: { type: 'string', enum: ['scan', 'list', 'adopt', 'ignore'], description: 'scan 扫共享源；list 看候选；adopt 采纳进台账；ignore 忽略。' },
        rootPageId: str('需求文档根页面的 pageId（首次要传；之后可写进插件配置 discover.rootPageId）。'),
        sinceDay: str('只扫这个日期之后改过的文档（增量，如 2026-06-01）。'),
        git: { type: 'boolean', description: '是否同时从 git 索引找候选（默认 true）。' },
        zentao: { type: 'boolean', description: '是否从禅道需求单找候选（默认 true；禅道是权威来源）。' },
        zentaoProducts: { type: 'string', description: '禅道产品 ID（逗号分隔，如 "1,3"）；缺省用插件配置 discover.zentaoProducts。' },
        zentaoMaxPages: num('每个产品最多翻几页需求（默认 3 页 × 20 条）。'),
        zentaoMaxDetails: num('每个产品最多拉多少条需求单详情（默认 20；详情里有 STORY #号 与描述里的需求 wiki）。'),
        intervalMinutes: num('定时**增量**发现的周期（分钟，0=关闭；存 meta，一开即生效不用重启）。建议 1440（一天一次）。'),
        zentaoBase: str('禅道站点地址（如 https://zen.example.com）——仓库里不写内部地址，首次传真值即可，之后记住。'),
        wikiBase: str('需求 wiki 站点地址（如 https://wiki.example.com）——同上，首次传真值即可。'),
        no: str('adopt/ignore 用：需求号。'),
        project: str('adopt 用：挂到哪个项目（缺省用候选里带的项目）。'),
        platform: str('adopt 用：端（PC / APP / H5）。'),
      },
      ['action'],
    ),
    output: TEXT_OUT({ items: { type: 'array', description: '候选清单。' }, report: { type: 'object', description: '各来源扫描统计。' } }, ['text']),
    async execute(args) {
      if (args.action === 'scan') {
        const result = await store.discoverCandidates({
          rootPageId: args.rootPageId ?? null,
          sinceDay: args.sinceDay ?? null,
          git: args.git !== false,
          zentao: args.zentao !== false,
          zentaoProducts: args.zentaoProducts ? String(args.zentaoProducts).split(',').map((x) => x.trim()).filter(Boolean) : null,
          zentaoMaxPages: args.zentaoMaxPages ?? 3,
          zentaoMaxDetails: args.zentaoMaxDetails ?? 20,
          intervalMinutes: args.intervalMinutes ?? undefined,
          zentaoBase: args.zentaoBase ?? null,
          wikiBase: args.wikiBase ?? null,
        })
        const top = result.candidates.slice(0, 15)
        return {
          items: result.candidates,
          report: result.report,
          text: bullets([
            `扫描完成：${result.saved} 个候选（只进候选箱，没动台账）`,
            result.report.confluence?.total ? `Confluence 文档树：共 ${result.report.confluence.total} 页，本次读 ${result.report.confluence.pages} 页（${result.report.confluence.calls} 次请求）` : `Confluence：${result.report.confluence?.skipped ?? result.report.confluence?.error ?? '未扫描'}`,
            result.report.zentao?.ok
              ? `禅道需求单（权威入口）：读 ${result.report.zentao.stories} 条 → ${result.report.zentao.candidates} 个候选，其中 ${result.report.zentao.wikiFound ?? 0} 条描述里带了需求 wiki`
              : `禅道：${result.report.zentao?.skipped ?? '未扫描'}`,
            result.report.git ? `git 索引：${result.report.git.touches} 行落点 → ${result.report.git.candidates} 个带号候选` : null,
            '候选（按分排序）：',
            ...top.map((c) => `${c.no}　[${c.score}]　${String(c.title ?? '').slice(0, 40)}${c.doc_url ? '　有文档' : ''}${c.code_commits ? `　代码 ${c.code_commits} 次` : ''}`),
            '采纳：ph_discover {"action":"adopt","no":"5829"}',
          ]),
        }
      }
      if (args.action === 'adopt') {
        const result = await store.adoptCandidate(args.no, { project: args.project ?? null, platform: args.platform ?? null })
        return { items: [], text: result.ok ? `已采纳 ${args.no} → 台账需求 ${result.requirement?.id ?? ''}（标签「历史导入」）` : `采纳失败：${result.error}` }
      }
      if (args.action === 'ignore') {
        const result = store.ignoreCandidate(args.no)
        return { items: [], text: result.ok ? `已忽略 ${args.no}（以后扫描不再提它）` : `没找到候选 ${args.no}` }
      }
      const items = store.listDiscoverCandidates({ limit: 100 })
      const state = store.discoverState()
      return {
        items,
        text: bullets([
          `候选箱：${items.length} 条${state.length ? `（上次扫描：${state.map((s) => `${s.source} ${s.scanned} 条→${s.found} 个`).join('、')}）` : ''}`,
          ...items.slice(0, 20).map((c) => `${c.no}　[${c.score}]　${String(c.title ?? '').slice(0, 40)}${c.same_module_as && c.same_module_as !== '[]' ? '　⚠同模块' : ''}`),
        ]),
      }
    },
  }

  return [saveRequirement, getRequirement, listRequirements, listProjects, logWork, link, brief, drift, review, evidence, discover, search, scanSessions, report, archive, docTitle]
}

export { deriveRequirementId }
