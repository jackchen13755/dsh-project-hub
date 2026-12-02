/**
 * lib/git-index.js —— P1 需求 ↔ 代码影响索引（DESIGN.md §9.2）。
 *
 * 本文件是 `test/code-index.test.js` 的镜像迁移（lib/git-index.js → test/lib/git-index.test.js），
 * 既有断言一条不丢，只因为同步→异步而加 `await`；新增三段：
 *   ① 异步扫描不阻塞事件循环（假 git 每条 300ms，采样 max lag < 250ms）；
 *   ② 变异自检：同一工作负载换成同步阻塞 exec（execFileSync 版本）必须把环卡住 > 250ms，
 *      证明 ① 的断言真的会红；
 *   ③ 超时 / 非零退出 / 单条命令失败都只降级，不整轮抛错。
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, test } from 'node:test'
import { gitHead, branchRequirementNo, extractNosFromText, groupTouchesByModule, moduleOf, parseGitLog, readMergeLandings, scanGitRepo, usefulPath } from '../../lib/git-index.js'
import { openStore, useTempHome } from '../helpers.js'

let tmp = null
let store = null

beforeEach(() => {
  tmp = useTempHome()
  store = openStore()
})

afterEach(() => {
  try {
    store?.close()
  } catch {
    /* 已关闭 */
  }
  store = null
  tmp?.restore()
  tmp = null
})

test('需求号抽取：认本团队真实的提交/分支写法', () => {
  assert.equal(extractNosFromText('feat(bill-log): 账单变更日志抽屉按设计稿重排并新增操作对象列与筛选（#5829）').join(','), '5829')
  assert.equal(extractNosFromText('fix(5823+5824): 跑case修复发票项目管理问题并优化错误刷新逻辑').join(','), '5823,5824')
  assert.equal(extractNosFromText('feat: 5693 lf 搜索日期范围调整').join(','), '5693')
  assert.equal(extractNosFromText('Merge branch feature/20260922-log-lock-5829 of gitlab…').join(','), '5829')
  assert.equal(extractNosFromText('【5922】L&F Q3 Enhancements/Queue数据记录').join(','), '5922')
  assert.equal(extractNosFromText('fix: 更新 DATE_SELECT_RANGE_MONTH 为 24').length, 0, '没有号就不猜')
})

test('需求号抽取：年份不当需求号，短号/长号也要认', () => {
  assert.equal(extractNosFromText('chore: 2026 年度规划').length, 0, '2026 是年份')
  assert.equal(extractNosFromText('release 2025-09-01').length, 0)
  assert.equal(extractNosFromText('#582').join(','), '582', '3 位号也认')
  assert.equal(extractNosFromText('#123456').join(','), '123456')
})

test('moduleOf / usefulPath：模块取前 3 段，构建产物不进索引', () => {
  assert.equal(moduleOf('isomorph/views/Housekeeping/LostAndFound/index.tsx'), 'isomorph/views/Housekeeping')
  assert.equal(moduleOf('a/b.ts'), 'a', '模块 = 去掉文件名后的目录')
  assert.equal(moduleOf('README.md'), 'README.md', '根目录文件退化成文件名')
  assert.equal(usefulPath('isomorph/views/x.ts'), true)
  assert.equal(usefulPath('node_modules/foo/index.js'), false)
  assert.equal(usefulPath('dist/app.js'), false)
  assert.equal(usefulPath(''), false)
})

test('parseGitLog：按 \\u0001 分块解析，带号提交计数正确', () => {
  const raw = [
    '\u0001abc1234|2026-09-29|feat: 做点事（#5829）|HEAD -> master',
    'isomorph/views/A/index.tsx',
    'isomorph/models/B/index.ts',
    '\u0001def5678|2026-09-28|fix: 顺手改改|',
    'isomorph/views/A/index.tsx',
  ].join('\n')
  const { commits, numbered } = parseGitLog(raw)
  assert.equal(commits.length, 2)
  assert.equal(numbered, 1, '只有一个提交带号')
  assert.equal(commits[0].nos.join(','), '5829')
  assert.equal(commits[0].files.length, 2)
  assert.equal(commits[1].nos.length, 0)
})

test('groupTouchesByModule：按模块聚合、按提交次数排序', () => {
  const rows = [
    { path: 'isomorph/views/LostAndFound/a.tsx', module: 'isomorph/views/LostAndFound', commits: 3, lastSeen: '2026-09-01', sample: 'x' },
    { path: 'isomorph/views/LostAndFound/b.tsx', module: 'isomorph/views/LostAndFound', commits: 2, lastSeen: '2026-09-20', sample: 'y' },
    { path: 'isomorph/models/Other/c.ts', module: 'isomorph/models/Other', commits: 1, lastSeen: '2026-08-01', sample: 'z' },
  ]
  const grouped = groupTouchesByModule(rows, { limit: 5 })
  assert.equal(grouped[0].module, 'isomorph/views/LostAndFound')
  assert.equal(grouped[0].commits, 5)
  assert.equal(grouped[0].files, 2)
  assert.equal(grouped[0].lastSeen, '2026-09-20')
  assert.equal(grouped[1].module, 'isomorph/models/Other')
})

// ── 真实 git 仓库上的端到端 ──────────────────────────────────────────────

function makeRepo(dir, commits) {
  mkdirSync(dir, { recursive: true })
  const run = (args, env = {}) =>
    execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, ...env } })
  run(['init', '-q', '-b', 'master'])
  run(['config', 'user.email', 'test@example.com'])
  run(['config', 'user.name', 'Test'])
  for (const [index, item] of commits.entries()) {
    const file = join(dir, item.path)
    mkdirSync(join(file, '..'), { recursive: true })
    writeFileSync(file, `// ${item.subject}\n`)
    run(['add', '-A'])
    const when = `${item.date}T10:00:00`
    run(['commit', '-q', '-m', item.subject], { GIT_AUTHOR_DATE: when, GIT_COMMITTER_DATE: when })
    assert.ok(index >= 0)
  }
  return dir
}

test('真实 git 仓库：扫描 → 需求↔文件索引 + 覆盖率 + 按模块聚合', async () => {
  const root = join(tmp.dir, 'repo-a')
  makeRepo(root, [
    { date: '2026-09-01', path: 'isomorph/views/LostAndFound/index.tsx', subject: 'feat(lostfound): 新增物品分类（#5829）' },
    { date: '2026-09-02', path: 'isomorph/views/LostAndFound/Options.tsx', subject: 'feat(lostfound): 分类选项顺序调整（#5829）' },
    { date: '2026-09-03', path: 'isomorph/views/LostAndFound/locales/zh.json', subject: 'chore(i18n): 补齐文案' },
    { date: '2026-09-04', path: 'isomorph/models/LostAndFound/index.ts', subject: 'feat: 5693 lf 搜索日期范围调整' },
  ])
  const project = store.upsertProject({ id: 'repo-a', name: 'repo-a', root }) // ⚠️ ensureProject 收的是「引用字符串」，建项目要用 upsertProject

  const scan = await store.scanCode({ project: project.id, sinceDays: 3650 })
  const row = scan.results[0]
  assert.equal(row.commits, 4)
  assert.equal(row.numbered, 3, '带号提交 3 个（5829 ×2 + 5693）')
  assert.equal(row.coverage, 0.75)
  assert.equal(row.requirements, 2)

  const modules = store.listCodeTouches('5829')
  assert.equal(modules[0].module, 'isomorph/views/LostAndFound')
  assert.equal(modules[0].files, 2)
  assert.equal(modules[0].commits, 2)
  assert.match(modules[0].sample, /#5829|分类/)

  const files = store.listCodeFiles('5829')
  assert.equal(files.length, 2)
  assert.ok(files.every((f) => f.last_seen >= '2026-09-01'))

  // 5693 也进了索引（历史需求一样能查）
  assert.equal(store.listCodeTouches('5693')[0].module, 'isomorph/models/LostAndFound')

  // 覆盖率与扫描状态
  const coverage = store.codeCoverage().find((c) => c.project_id === project.id)
  assert.equal(coverage.numbered, 3)
  assert.equal(Number(coverage.coverage), 0.75)
  assert.equal(Number(coverage.touch_rows), 3)
  assert.equal(Number(coverage.requirements), 2)

  // code_recent：不带号的提交也留在"这块最近谁在动"里
  const recent = store.listRecentModuleActivity({ project: project.id, module: 'LostAndFound' })
  assert.ok(recent.length >= 3)
  assert.ok(recent.some((r) => r.path.endsWith('locales/zh.json')), '没带号的 i18n 提交也在 recent 里')
})

test('真实 git 仓库：HEAD 未变时增量跳过；force 可强制重扫', async () => {
  const root = join(tmp.dir, 'repo-b')
  makeRepo(root, [{ date: '2026-09-10', path: 'src/a.ts', subject: 'feat: 初始化（#6001）' }])
  const project = store.upsertProject({ id: 'repo-b', name: 'repo-b', root })

  const first = await store.scanCode({ project: project.id, sinceDays: 3650 })
  assert.equal(first.results[0].commits, 1)
  const second = await store.scanCode({ project: project.id, sinceDays: 3650 })
  assert.match(second.results[0].skipped ?? '', /HEAD 未变/)
  const forced = await store.scanCode({ project: project.id, sinceDays: 3650, force: true })
  assert.equal(forced.results[0].commits, 1, 'force 会重扫但不重复计数')
  assert.equal(store.listCodeFiles('6001').length, 1)
})

test('没有本地目录的项目：如实报跳过，不抛错', async () => {
  const project = store.upsertProject({ id: 'no-root', name: 'no-root' })
  const scan = await store.scanCode({ project: project.id })
  assert.equal(scan.ok, true)
  assert.match(scan.results[0].skipped, /没有本地目录/)
  assert.equal(store.listCodeTouches('6001').length, 0)
})

test('scanGitRepo：非 git 目录返回 ok=false 并带原因（异步，不抛）', async () => {
  const result = await scanGitRepo(join(tmp.dir, 'not-a-repo'))
  assert.equal(result.ok, false)
  assert.match(result.error, /不是 git 仓库/)
})

test('branchRequirementNo：只认分支名**结尾**的号，8 位日期不会切成假号', () => {
  // 实测踩到的坑：uatfix/20260922-payment-method-55716 用宽松正则会被抓成 20260
  assert.equal(branchRequirementNo("Merge branch 'uatfix/20260922-payment-method-55716' into x"), '55716')
  assert.equal(branchRequirementNo("Merge branch 'feature/20260922-log-lock-5829'"), '5829')
  assert.equal(branchRequirementNo('feature-20260526-item-inventory-5728'), '5728')
  assert.equal(branchRequirementNo('feature/202606-cycle'), null, '没有号就不猜（p2p3 这种也不算）')
  assert.equal(branchRequirementNo('release/2026'), null)
  assert.equal(branchRequirementNo('hotfix/2025-09-01'), null, '日期片段不是号')
})

test('真实 git 仓库：需求号写在分支名上时，用「特性合并」归属文件', async () => {
  const root = join(tmp.dir, 'repo-merge')
  const run = (args, env = {}) =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, ...env } })
  mkdirSync(root, { recursive: true })
  run(['init', '-q', '-b', 'master'])
  run(['config', 'user.email', 'test@example.com'])
  run(['config', 'user.name', 'Test'])
  const write = (path, text) => {
    mkdirSync(join(root, path, '..'), { recursive: true })
    writeFileSync(join(root, path), text)
  }
  // 主线
  write('src/base.ts', 'base\n')
  run(['add', '-A'])
  run(['commit', '-q', '-m', 'chore: 初始化'], { GIT_AUTHOR_DATE: '2026-09-01T10:00:00', GIT_COMMITTER_DATE: '2026-09-01T10:00:00' })
  // 特性分支：分支名带需求号，提交信息“不带号”（真实情况就是如此）
  run(['checkout', '-q', '-b', 'feature/20260910-queue-record-5922'])
  write('src/queue/list.tsx', 'list\n')
  write('src/queue/log.tsx', 'log\n')
  run(['add', '-A'])
  run(['commit', '-q', '-m', 'feat: 列表与日志'], { GIT_AUTHOR_DATE: '2026-09-10T10:00:00', GIT_COMMITTER_DATE: '2026-09-10T10:00:00' })
  run(['checkout', '-q', 'master'])
  run(['merge', '-q', '--no-ff', 'feature/20260910-queue-record-5922', '-m', "Merge branch 'feature/20260910-queue-record-5922'"], {
    GIT_AUTHOR_DATE: '2026-09-11T10:00:00',
    GIT_COMMITTER_DATE: '2026-09-11T10:00:00',
  })

  const project = store.upsertProject({ id: 'repo-merge', name: 'repo-merge', root })
  const scan = await store.scanCode({ project: project.id, sinceDays: 3650 })
  const row = scan.results[0]
  // 提交信息里没有号；但 `%D` 里挂着分支 ref（feature/...-5922）→ 提交号也能从 ref 认出来
  assert.equal(row.numbered, 1, '分支 ref 上的号也算信号')
  assert.equal(row.mergeNumbered, 1, '靠分支名认出了 1 个特性合并')

  const files = store.listCodeFiles('5922')
  assert.equal(files.length, 2, '特性合并带来的两个文件都归属到 5922')
  assert.deepEqual(files.map((f) => f.path).sort(), ['src/queue/list.tsx', 'src/queue/log.tsx'])
  assert.equal(files[0].module, 'src/queue')
  assert.match(files[0].sample, /feature\/20260910-queue-record-5922/, '样本留分支名/合并信息')
})

test('聚合要能吃「入库的 snake_case 行」（接口/工具都读它）', () => {
  const rows = [
    { path: 'src/queue/a.ts', module: 'src/queue', commits: 2, last_seen: '2026-09-20', sample: 'x' },
    { path: 'src/queue/b.ts', module: 'src/queue', commits: 1, last_seen: '2026-09-25', sample: null },
  ]
  const grouped = groupTouchesByModule(rows)
  assert.equal(grouped[0].module, 'src/queue')
  assert.equal(grouped[0].commits, 3)
  assert.equal(grouped[0].lastSeen, '2026-09-25', 'lastSeen 不能是 undefined')
})

// ── 异步改造：事件循环不被 git 占住 / 超时与非零退出降级 ─────────────────

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** 假 git 的固定输出（一条需求号提交 + 一条特性合并）。 */
const FAKE_LOG_RAW = '\u0001abc1234|2026-09-29|feat: 做点事（#5829）|HEAD -> master\nisomorph/views/A/index.tsx\n'
const FAKE_MERGES = "def5678|2026-09-11|Merge branch 'feature/20260910-queue-record-5922'\n"
const FAKE_DIFF = 'src/queue/list.tsx\nsrc/queue/log.tsx\n'

/** 按参数分派 fake git 输出（async 版：每条命令先 await delayMs）。 */
function fakeGit({ delayMs = 0, logRaw = FAKE_LOG_RAW, merges = FAKE_MERGES, diff = FAKE_DIFF, failDiffFor = [] } = {}) {
  return async (file, args) => {
    if (delayMs > 0) await sleep(delayMs)
    if (args.includes('--merges')) return { stdout: merges }
    if (args.includes('rev-parse')) return { stdout: 'abc1234deadbee\n' }
    if (args.includes('diff')) {
      const sha = args[args.length - 1]
      if (failDiffFor.includes(sha)) throw Object.assign(new Error(`Command failed: git diff ${sha}\n fatal: bad object`), { code: 128 })
      return { stdout: diff }
    }
    return { stdout: logRaw }
  }
}

/** 采样事件循环最大 lag：每 sampleMs 看一次「这个 interval 迟到了多少」。 */
async function measureMaxLag(run, { sampleMs = 10 } = {}) {
  let expected = performance.now() + sampleMs
  let maxLag = 0
  const timer = setInterval(() => {
    const now = performance.now()
    const drift = now - expected
    if (drift > maxLag) maxLag = drift
    expected = now + sampleMs
  }, sampleMs)
  timer.unref?.()
  try {
    const value = await run()
    // 让阻塞期间被挤住的采样回调补跑一次再收尾，否则最后一段阻塞可能漏测
    await sleep(sampleMs * 3)
    return { value, maxLag }
  } finally {
    clearInterval(timer)
  }
}

test('异步扫描：假 git 每条 300ms，事件循环 max lag < 250ms（同步实现会 ≈300ms×N）', async () => {
  const { value: scan, maxLag } = await measureMaxLag(() => scanGitRepo('/fake/root', { exec: fakeGit({ delayMs: 300 }) }))
  assert.equal(scan.ok, true)
  assert.equal(scan.commits, 1)
  assert.equal(scan.numbered, 1, '提交信息里的 5829')
  assert.equal(scan.mergeNumbered, 1, '分支名里的 5922')
  assert.equal(scan.touches.length, 3, '1 个提交文件 + 2 个合并落地文件')
  assert.equal(new Set(scan.touches.map((row) => row.requirementId)).size, 2)
  assert.equal(scan.merges, 1)
  assert.ok(maxLag < 250, `异步 exec 不应把事件循环卡住；实测 max lag ${Math.round(maxLag)}ms`)
})

test('变异自检：同一工作负载换成同步阻塞 exec（execFileSync 版本），lag 必须 > 250ms（证明上一条会红）', async () => {
  // 用 execFileSync 起一个睡 300ms 的子进程：父进程整段阻塞，等价于改造前的同步实现
  const blockFor300ms = () => {
    execFileSync(process.execPath, ['-e', 'setTimeout(() => {}, 300)'], { stdio: 'ignore' })
  }
  // 同步 exec：先阻塞，再同步返回同样的假输出（与 fakeGit 的输入一一对应）
  const syncExec = (file, args) => {
    blockFor300ms()
    if (args.includes('--merges')) return FAKE_MERGES
    if (args.includes('rev-parse')) return 'abc1234deadbee\n'
    if (args.includes('diff')) return FAKE_DIFF
    return FAKE_LOG_RAW
  }
  const { value: scan, maxLag } = await measureMaxLag(() => scanGitRepo('/fake/root', { exec: syncExec, timeoutMs: 5000 }))
  assert.equal(scan.ok, true, '同步 exec 也能扫出结果，只是把环卡住了')
  assert.ok(maxLag > 250, `同步 exec 必须把事件循环卡住 > 250ms，否则上一条断言形同虚设；实测 ${Math.round(maxLag)}ms`)
})

test('超时降级：一条命令超时只让该仓库失败，不整轮抛错', async () => {
  const never = () => new Promise(() => {})
  const startedAt = Date.now()
  const scan = await scanGitRepo('/fake/root', { exec: never, timeoutMs: 60 })
  const elapsed = Date.now() - startedAt
  assert.equal(scan.ok, false)
  assert.match(scan.error, /超时/, '错误信息要说清是超时（可操作）')
  assert.equal(scan.timedOut, true)
  assert.ok(elapsed < 2000, `超时应该按 timeoutMs 收口，实测 ${elapsed}ms`)
})

test('非零退出降级：git log 失败返回 ok=false，不抛错', async () => {
  const fail = async () => {
    throw Object.assign(new Error('Command failed: git log\nfatal: not a git repository (or any of the parent directories): .git'), { code: 128 })
  }
  const scan = await scanGitRepo('/fake/root', { exec: fail })
  assert.equal(scan.ok, false)
  assert.match(scan.error, /不是 git 仓库/, '沿用旧口径，老调用方/老测试都认它')
  assert.equal(scan.timedOut, false)
})

test('合并段单条 diff 失败：只跳过该合并并计数，不整轮抛错', async () => {
  const exec = fakeGit({
    merges: [
      "aaaaaaaa|2026-09-11|Merge branch 'feature/20260910-queue-record-5922'",
      "bbbbbbbb|2026-09-12|Merge branch 'feature/20260912-lost-found-5933'",
    ].join('\n'),
    failDiffFor: ['bbbbbbbb'],
  })
  const pass = await readMergeLandings('/fake/root', { exec })
  assert.equal(pass.ok, true)
  assert.equal(pass.landings.length, 1, '好的那个合并照样保留')
  assert.equal(pass.landings[0].no, '5922')
  assert.equal(pass.failedDiffs, 1, '坏对象要计数，别静默')
})

test('exec 可注入：同步返回纯字符串的旧假 exec 仍然可用', async () => {
  const syncStringExec = (file, args) => {
    if (args.includes('--merges')) return ''
    if (args.includes('diff')) return ''
    return FAKE_LOG_RAW
  }
  const scan = await scanGitRepo('/fake/root', { exec: syncStringExec })
  assert.equal(scan.ok, true)
  assert.equal(scan.commits, 1)
  assert.equal(scan.touches[0].requirementId, '5829')
})

test('gitHead：注入假 git 拿 HEAD；失败降级为 null', async () => {
  assert.equal(await gitHead('/fake/root', { exec: async () => ({ stdout: ' abc1234\n' }) }), 'abc1234')
  assert.equal(await gitHead('/fake/root', { exec: () => { throw new Error('boom') } }), null)
})
