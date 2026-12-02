/**
 * /code/scan 的**编排层**契约（lib/store.js scanCode → lib/api.js 路由）。
 *
 * 单测 git-index 已经证明「异步 exec 不卡事件循环」；这里补三件编排层的事：
 *   ① 逐仓库串行、单仓库失败只记该仓库（results[].error + code_scans.error），不整轮抛错；
 *   ② 落库字段（code_scans）与改造前逐字段一致；
 *   ③ HTTP 返回结构（/code/scan 的 JSON key 集合）不变。
 */
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, test } from 'node:test'
import { captureApi, callApi, openStore, useTempHome } from '../helpers.js'

const FAKE_LOG_RAW = '\u0001abc1234|2026-09-29|feat: 做点事（#5829）|HEAD -> master\nisomorph/views/A/index.tsx\n'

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

/**
 * 按仓库分派的假 git：`args[1]` 就是 runGit 传进去的 root。
 * 不在 okRoots 里的仓库一律「非 git 仓库」（非零退出）。
 */
function fakeGitByRoot(okRoots, { logRaw = FAKE_LOG_RAW, merges = '', diff = '' } = {}) {
  return async (file, args) => {
    const root = args[1]
    if (!okRoots.includes(root)) {
      throw Object.assign(new Error('Command failed: git log\nfatal: not a git repository (or any of the parent directories): .git'), { code: 128 })
    }
    if (args.includes('--merges')) return { stdout: merges }
    if (args.includes('rev-parse')) return { stdout: 'abc1234deadbee\n' }
    if (args.includes('diff')) return { stdout: diff }
    return { stdout: logRaw }
  }
}

function makeProjectDir(name) {
  const dir = join(tmp.dir, name)
  mkdirSync(dir, { recursive: true })
  return dir
}

test('多仓库扫描：坏仓库只记自己失败，好仓库照常落库（不整轮抛错）', async () => {
  const goodRoot = makeProjectDir('repo-good')
  const badRoot = makeProjectDir('repo-bad')
  store.upsertProject({ id: 'repo-good', name: 'repo-good', root: goodRoot })
  store.upsertProject({ id: 'repo-bad', name: 'repo-bad', root: badRoot })

  const scan = await store.scanCode({ force: true, sinceDays: 3650, exec: fakeGitByRoot([goodRoot]) })
  assert.equal(scan.ok, true, '整轮仍是 ok')
  assert.equal(scan.results.length, 2)

  const good = scan.results.find((row) => row.project === 'repo-good')
  assert.ok(good, '好仓库必须有结果行')
  assert.equal(good.commits, 1)
  assert.equal(good.numbered, 1)
  assert.equal(good.coverage, 1)
  assert.equal(good.merges, 0)
  assert.equal(good.mergeNumbered, 0)
  assert.equal(good.signals, 1)
  assert.equal(good.requirements, 1)
  assert.equal(good.files, 1)
  assert.equal(good.error, undefined)

  const bad = scan.results.find((row) => row.project === 'repo-bad')
  assert.ok(bad, '坏仓库也要有结果行（而不是让整轮抛错）')
  assert.match(bad.error, /不是 git 仓库/)

  // 好仓库的索引照常可查
  assert.equal(store.listCodeFiles('5829').length, 1)

  // code_scans：好仓库逐字段、坏仓库记 error + head=null
  const coverage = store.codeCoverage()
  const goodScan = coverage.find((row) => row.project_id === 'repo-good')
  assert.equal(goodScan.commits, 1)
  assert.equal(goodScan.numbered, 1)
  assert.equal(Number(goodScan.coverage), 1)
  assert.equal(goodScan.merges, 0)
  assert.equal(goodScan.merge_numbered, 0)
  assert.equal(goodScan.signals, 1)
  assert.equal(goodScan.skipped_huge_merges, 0)
  assert.equal(goodScan.since_days, 3650)
  assert.equal(goodScan.error, null)
  assert.equal(goodScan.head, 'abc1234deadbee')

  const badScan = coverage.find((row) => row.project_id === 'repo-bad')
  assert.ok(badScan, '失败的仓库也要留下扫描记录（可诊断）')
  assert.match(badScan.error, /不是 git 仓库/)
  assert.equal(badScan.head, null)
  assert.equal(Number(badScan.commits), 0)
})

test('单仓库超时：只记该仓库失败，不抛错也不留半条 code_scans', async () => {
  const root = makeProjectDir('repo-slow')
  store.upsertProject({ id: 'repo-slow', name: 'repo-slow', root })
  const never = () => new Promise(() => {})

  const scan = await store.scanCode({ force: true, exec: never, timeoutMs: 50 })
  assert.equal(scan.ok, true)
  assert.equal(scan.results.length, 1)
  assert.match(scan.results[0].error, /超时/)
  assert.equal(scan.results[0].commits, undefined, '失败行不带成功字段')

  const row = store.codeCoverage().find((item) => item.project_id === 'repo-slow')
  assert.ok(row, '超时也要落一条 code_scans（下次能看见）')
  assert.match(row.error, /超时/)
})

test('HTTP /code/scan：返回 JSON key 集合与改造前一致（只加 await，不改形状）', async () => {
  const root = makeProjectDir('repo-http')
  store.upsertProject({ id: 'repo-http', name: 'repo-http', root })

  // 路由不直接收 exec：包一层把假 git 注进 store.scanCode（等价于真跑 git，但不需要真仓库）
  const original = store.scanCode.bind(store)
  store.scanCode = (opts = {}) => original({ ...opts, exec: fakeGitByRoot([root]) })

  const api = captureApi(store, { version: '0.0.0-test' })
  const res = await callApi(api.spec.handler, {
    method: 'POST',
    url: '/project-hub/api/code/scan',
    body: { project: 'repo-http', sinceDays: 3650 },
  })

  assert.equal(res.statusCode, 200)
  assert.equal(res.json.ok, true)
  assert.equal(res.json.sinceDays, 3650)
  assert.equal(res.json.results.length, 1)
  assert.deepEqual(
    Object.keys(res.json.results[0]).sort(),
    ['commits', 'coverage', 'files', 'mergeNumbered', 'merges', 'numbered', 'project', 'requirements', 'signals', 'skippedHugeMerges'],
    'HTTP 行的字段集合必须与改造前完全一致',
  )
  assert.equal(res.json.results[0].project, 'repo-http')
  assert.equal(res.json.results[0].commits, 1)
});
/**
 * 「部分超时」的假 git —— 线上真实形态：
 *   · rev-parse 很便宜，通常成功（HEAD 拿得到）；
 *   · 贵的是 `git log --name-only`（60s 超时 / 256MB maxBuffer 就是为它设的），它超时。
 */
function fakeGitHeadThenLogHangs({ sha = 'abc1234deadbee' } = {}) {
  return async (file, args) => {
    if (args.includes('rev-parse')) return { stdout: `${sha}\n` }
    if (args.includes('--merges')) return { stdout: '' }
    if (args.includes('diff')) return { stdout: '' }
    return new Promise(() => {}) // git log 永远不返回 → 由 runGit 的竞速超时收口
  }
}

test('P2：rev-parse 成功但 git log 超时，失败行不得让下一轮误判「HEAD 未变，跳过」', async () => {
  const root = makeProjectDir('repo-partial-timeout')
  store.upsertProject({ id: 'repo-partial-timeout', name: 'repo-partial-timeout', root })
  const exec = fakeGitHeadThenLogHangs()

  const first = await store.scanCode({ force: true, exec, timeoutMs: 50 })
  assert.equal(first.ok, true)
  assert.match(first.results[0].error, /超时/)
  assert.equal(first.results[0].commits, undefined, '失败行不带成功字段')

  const row = store.codeCoverage().find((item) => item.project_id === 'repo-partial-timeout')
  assert.equal(row.head, 'abc1234deadbee', 'HEAD 确实拿到了（贵的是 git log，不是 rev-parse）')
  assert.match(row.error, /超时/, 'prev.error 必须落库：下一轮的跳过判据要用它')

  // 关键回归：不 force 紧接着再扫一次，必须「重试」，不能因为 head 相同就 skipped
  const second = await store.scanCode({ force: false, exec, timeoutMs: 50 })
  assert.equal(second.results[0].skipped, undefined, '上一轮失败（prev.error 非空）时绝不能跳过')
  assert.match(second.results[0].error, /超时/, '本轮应当真的再试一次（并仍然失败）')

  // ② 恢复链路：下一轮 git 好了 → 必须真的把索引补上、error 清空
  const third = await store.scanCode({ force: false, exec: fakeGitByRoot([root]), timeoutMs: 50 })
  assert.equal(third.results[0].commits, 1, '失败的仓库下一轮必须能补上')
  assert.equal(third.results[0].error, undefined)
  const recovered = store.codeCoverage().find((item) => item.project_id === 'repo-partial-timeout')
  assert.equal(recovered.error, null, '成功后 error 必须清空')
  assert.equal(store.listCodeFiles('5829').length, 1)

  // ③ 只有「同一 HEAD 且上一轮成功」才允许跳过
  const fourth = await store.scanCode({ force: false, exec: fakeGitByRoot([root]) })
  assert.match(fourth.results[0].skipped ?? '', /HEAD 未变/, '恢复成功后，增量跳过才重新生效')
})

test('P2：失败不清空上一轮成功的 merges/signals（code_touches 本来就没删，口径要一致）', async () => {
  const root = makeProjectDir('repo-partial-preserve')
  store.upsertProject({ id: 'repo-partial-preserve', name: 'repo-partial-preserve', root })

  // ① 先成功扫一轮：1 个带号提交 + 1 个特性合并 → commits 1 / merges 1 / signals 2
  const ok = await store.scanCode({
    force: true,
    sinceDays: 3650,
    exec: fakeGitByRoot([root], {
      merges: "def5678|2026-09-11|Merge branch 'feature/20260910-queue-record-5922'",
      diff: 'src/queue/list.tsx',
    }),
  })
  assert.equal(ok.results[0].merges, 1)
  const before = store.codeCoverage().find((item) => item.project_id === 'repo-partial-preserve')
  assert.equal(before.merges, 1)
  assert.equal(before.signals, 2)
  assert.equal(before.commits, 1)

  // ② 再来一轮只 rev-parse 成功、git log 超时
  const bad = await store.scanCode({ force: true, exec: fakeGitHeadThenLogHangs(), timeoutMs: 50 })
  assert.match(bad.results[0].error, /超时/)

  const after = store.codeCoverage().find((item) => item.project_id === 'repo-partial-preserve')
  assert.match(after.error, /超时/, '这一轮的错误必须记下')
  assert.equal(after.merges, 1, '一次超时不该把 35s 才扫出来的 merges 抹成 0')
  assert.equal(after.signals, 2, 'signals 同理')
  assert.equal(after.commits, 1, 'commits 保留上一轮成功值：code_touches 没删，口径必须一致')
  assert.equal(store.listCodeFiles('5922').length, 1, 'code_touches 本来就没被删')
})
// ── P2b：合并段（git log --merges / 单条 diff）失败也必须「本轮不干净」→ 下轮重试 ──────────

/**
 * commit 段正常、合并段按参数出问题的假 git：
 *   · mergesMode='hang' → `git log --merges` 永不返回（由 runGit 竞速超时收口）；
 *   · mergesMode='fail' → 非零退出；
 *   · failDiffFor: [sha] → 该合并的 `git diff` 抛错（损坏对象）。
 */
function fakeGitMergeDegraded({ merges = '', diff = '', mergesMode = 'ok', failDiffFor = [] } = {}) {
  return async (file, args) => {
    if (args.includes('rev-parse')) return { stdout: 'abc1234deadbee\n' }
    if (args.includes('--merges')) {
      if (mergesMode === 'hang') return new Promise(() => {})
      if (mergesMode === 'fail') throw Object.assign(new Error('Command failed: git log --merges'), { code: 128 })
      return { stdout: merges }
    }
    if (args.includes('diff')) {
      const sha = args[args.length - 1]
      if (failDiffFor.includes(sha)) throw Object.assign(new Error('Command failed: git diff\nfatal: bad object'), { code: 128 })
      return { stdout: diff }
    }
    return { stdout: FAKE_LOG_RAW }
  }
}

const MERGE_5922 = "def5678|2026-09-11|Merge branch 'feature/20260910-queue-record-5922'"

test('P2b：合并段超时 → code_scans.error 非空、下一轮必重试、恢复后 5922 归因回来', async () => {
  const root = makeProjectDir('repo-merge-timeout')
  store.upsertProject({ id: 'repo-merge-timeout', name: 'repo-merge-timeout', root })
  const degraded = fakeGitMergeDegraded({ mergesMode: 'hang' })

  const first = await store.scanCode({ force: true, sinceDays: 3650, exec: degraded, timeoutMs: 50 })
  assert.equal(first.ok, true, '合并段失败不能把整次扫描判死（commit 段已经成功）')
  assert.equal(first.results[0].commits, 1, 'commit 段数据必须保留')
  assert.deepEqual(
    Object.keys(first.results[0]).sort(),
    ['commits', 'coverage', 'files', 'mergeNumbered', 'merges', 'numbered', 'project', 'requirements', 'signals', 'skippedHugeMerges'],
    'results[] / HTTP 响应的 key 集合保持不变',
  )
  const row1 = store.codeCoverage().find((item) => item.project_id === 'repo-merge-timeout')
  assert.ok(row1.error, '合并段失败必须落成 code_scans.error（非空）')
  assert.match(row1.error, /合并段/, '错误信息要指出是合并段')
  assert.equal(row1.head, 'abc1234deadbee', 'head 照常记录（commit 段确实扫成功了）')

  // 关键：不 force 紧接着再扫，必须重试而不是被新跳过判据吞掉
  const second = await store.scanCode({ force: false, sinceDays: 3650, exec: degraded, timeoutMs: 50 })
  assert.equal(second.results[0].skipped, undefined, '上一轮合并段不干净 → 不允许 skipped')
  assert.ok(store.codeCoverage().find((item) => item.project_id === 'repo-merge-timeout').error)

  // 恢复：合并段正常 → merges 与 5922 归因回来、error 清空
  const recovered = fakeGitByRoot([root], { merges: MERGE_5922, diff: 'src/queue/list.tsx' })
  const third = await store.scanCode({ force: false, sinceDays: 3650, exec: recovered })
  assert.equal(third.results[0].merges, 1, '恢复后 merges 必须有值')
  const row3 = store.codeCoverage().find((item) => item.project_id === 'repo-merge-timeout')
  assert.equal(row3.error, null, '恢复成功后 error 必须清空')
  assert.equal(store.listCodeFiles('5922').length, 1, '分支名归因必须补回来')

  // 只有「同 HEAD 且上轮成功」才重新允许增量跳过
  const fourth = await store.scanCode({ force: false, exec: recovered })
  assert.match(fourth.results[0].skipped ?? '', /HEAD 未变/, '恢复成功后增量跳过才重新生效')
})

test('P2b：git log --merges 非零退出同样算「本轮不干净」（仍不是 ok:false）', async () => {
  const root = makeProjectDir('repo-merge-fail')
  store.upsertProject({ id: 'repo-merge-fail', name: 'repo-merge-fail', root })
  const scan = await store.scanCode({ force: true, sinceDays: 3650, exec: fakeGitMergeDegraded({ mergesMode: 'fail' }), timeoutMs: 50 })
  assert.equal(scan.ok, true)
  assert.equal(scan.results[0].commits, 1, 'commit 段不受影响')
  const row = store.codeCoverage().find((item) => item.project_id === 'repo-merge-fail')
  assert.match(row.error, /合并段扫描失败/, '非零退出也要落 error')
})

test('P2b：单个损坏 merge 对象（failedDiffs:1）也要落 error 并触发下一轮重试', async () => {
  const root = makeProjectDir('repo-merge-diff-fail')
  store.upsertProject({ id: 'repo-merge-diff-fail', name: 'repo-merge-diff-fail', root })
  const merges = [
    MERGE_5922,
    "bbbbbbbb|2026-09-12|Merge branch 'feature/20260912-lost-found-5933'",
  ].join('\n')
  const degraded = fakeGitMergeDegraded({ merges, diff: 'src/queue/list.tsx', failDiffFor: ['bbbbbbbb'] })

  const first = await store.scanCode({ force: true, sinceDays: 3650, exec: degraded, timeoutMs: 50 })
  assert.equal(first.results[0].merges, 1, '好的那个合并仍算进统计')
  const row1 = store.codeCoverage().find((item) => item.project_id === 'repo-merge-diff-fail')
  assert.match(row1.error, /1 个合并提交的 git diff 失败/, '失败 diff 数要写进 error')

  const second = await store.scanCode({ force: false, sinceDays: 3650, exec: degraded, timeoutMs: 50 })
  assert.equal(second.results[0].skipped, undefined, '有损坏 merge → 下一轮必须重试')

  // 恢复：两个合并都能 diff → error 清空，5933 也归因回来
  const recovered = fakeGitMergeDegraded({ merges, diff: 'src/queue/list.tsx' })
  const third = await store.scanCode({ force: false, sinceDays: 3650, exec: recovered })
  assert.equal(store.codeCoverage().find((item) => item.project_id === 'repo-merge-diff-fail').error, null)
  assert.equal(store.listCodeFiles('5922').length, 1)
  assert.equal(store.listCodeFiles('5933').length, 1, '恢复后损坏合并的文件归属补回来')
})
