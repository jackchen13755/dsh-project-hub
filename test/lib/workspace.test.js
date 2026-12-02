/**
 * lib/workspace.js —— 目录签名 / 会话投影缓存的异步化回归。
 *
 * 路径镜像：`lib/workspace.js` → `test/lib/workspace.test.js`。
 *
 * 这里守的是一条**性能契约**，不是普通返回值：
 *   `GET /projects` 原先同步冷读 2097 个会话投影（196MB）要 2.3–3.0s，把宿主单线程占住，
 *   同期别的请求（含 `GET /requirements`）只能排队到客户端 15s 超时。
 *   所以「异步」的验收不是「函数签名变成 async」，而是**跑一轮完整探测时事件循环的
 *   max lag < 250ms**；并且必须证明这个阈值能红（同一份数据用旧同步读链跑一遍会超）。
 */
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import {
  dirSignature,
  dirSignatureAsync,
  projectCandidatesFrom,
  readProjectCaches,
  readProjectCachesAsync,
  resetWorkspaceCaches,
} from '../../lib/workspace.js'
import { cleanupScratch, makeScratch, writeFixture } from '../helpers.js'

/** 采样周期：10ms 一次，够密到能看见 250ms 级阻塞。 */
const SAMPLE_MS = 10
/** 大夹具规模：实测这台机器上 320 × 1500 条约 136MB，旧同步读链耗时约 615ms。 */
const BIG_FILES = 320
const BIG_MESSAGES = 1500
/** 阻塞预算：异步实现必须留在这条线以内。 */
const MAX_LAG_MS = 250

let scratch = null
let bigHome = null
let bigDir = null
let bigEnv = null
let bigMb = 0

/**
 * 造一条**形态接近真实会话投影**的记录：identity.cwd/createdAt + rows.title + 大量
 * 小对象（text / tool_use 块）。刻意不用「一条超长字符串」——那种 JSON 的 parse
 * 速度比真实投影快一个数量级，会让同步实现的阻塞量测不出来。
 */
function projectionDoc(i, messageCount) {
  const pad = 'lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor'
  const messages = []
  for (let k = 0; k < messageCount; k++) {
    messages.push({
      type: 'message',
      id: `msg_${i}_${k}`,
      role: k % 2 ? 'assistant' : 'user',
      content: [
        { type: 'text', text: `${pad} #${k}` },
        { type: 'tool_use', id: `toolu_${k}`, name: 'Bash', input: { command: `ls -la /work/proj-${i % 5}/src`, description: 'list files' } },
      ],
    })
  }
  return JSON.stringify({
    record: {
      identity: { cwd: `/work/proj-${i % 5}`, createdAt: 1700000000000 + i },
      rows: { title: { val: `会话 ${i}` }, messages },
    },
  })
}

/** 等一拍：让采样器先建立基线，避免把启动抖动算成阻塞。 */
const wait = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * 事件循环延迟采样器（与任务书要求同口径：每 10ms 采样，取最大 lag）。
 *
 * 「延迟」= 本次 tick 的实际到达时间 − 应该到达的时间。同步实现跑的时候 tick
 * 根本进不来，延迟就等于它整段耗时；异步实现批间让出，延迟只有单批的量级。
 * `stop()` 里必须**补最后一次采样**：阻塞发生在最后一个 tick 之后时，
 * 只靠已经跑过的 tick 会漏掉整段（实测漏掉 615ms）。
 */
function startLagSampler(sampleMs = SAMPLE_MS) {
  let last = performance.now()
  let maxLag = 0
  const timer = setInterval(() => {
    const now = performance.now()
    maxLag = Math.max(maxLag, now - last - sampleMs)
    last = now
  }, sampleMs)
  return {
    stop() {
      clearInterval(timer)
      maxLag = Math.max(maxLag, performance.now() - last - sampleMs)
      return maxLag
    },
  }
}

/** 测一次调用：返回 { elapsed, maxLag, value }。 */
async function measure(run) {
  const sampler = startLagSampler()
  await wait(60)
  const t0 = performance.now()
  const value = await run()
  const elapsed = performance.now() - t0
  return { elapsed, maxLag: sampler.stop(), value }
}

before(() => {
  scratch = makeScratch('ph-ws-test')
  bigHome = join(scratch, 'home-big')
  bigDir = join(bigHome, 'storages', 'session_projcache', 'sessions')
  bigEnv = { DSH_HOME: bigHome }
  let bytes = 0
  for (let i = 0; i < BIG_FILES; i++) {
    const doc = projectionDoc(i, BIG_MESSAGES)
    bytes += doc.length
    writeFixture(bigDir, `sess-${String(i).padStart(4, '0')}.json`, doc)
  }
  bigMb = bytes / 1048576
})

after(() => {
  resetWorkspaceCaches()
  cleanupScratch(scratch)
})

test('workspace: 异步目录签名与同步版判据逐字段一致（name+size+mtimeMs 可互认）', async () => {
  const home = join(scratch, 'home-signature')
  const dir = join(home, 'storages', 'session_projcache', 'sessions')
  writeFixture(dir, 'sess-a.json', '{"record":{"identity":{"cwd":"/work/proj-a"}}}')
  writeFixture(dir, 'sess-b.json', '{"record":{"identity":{"cwd":"/work/proj-b"}}}')
  writeFixture(dir, 'notes.txt', '不是投影缓存：不该进签名')

  const asyncSig = await dirSignatureAsync(dir)
  assert.deepEqual(asyncSig, dirSignature(dir), '异步与同步签名的 names/signature/count 必须逐字段相同')
  assert.deepEqual(asyncSig.names, ['sess-a.json', 'sess-b.json'], '只收 .json，且按名字排序')
  assert.equal(asyncSig.count, 2)

  // 判据必须真的带 size/mtime：内容一变，签名必须变（否则缓存会永远命中旧值）
  await wait(20)
  writeFixture(dir, 'sess-a.json', '{"record":{"identity":{"cwd":"/work/proj-aa"}}}')
  assert.notEqual((await dirSignatureAsync(dir)).signature, asyncSig.signature, '内容变化必须改变签名')

  // 目录不存在 → null（调用方当空处理），两个实现一致
  const missing = join(home, 'storages', 'session_projcache', 'nope')
  assert.equal(await dirSignatureAsync(missing), null)
  assert.equal(dirSignature(missing), null)
})

test('workspace: 异步读取返回结构与同步版一致（字段名/顺序/limit 切片/坏输入边界）', async () => {
  const home = join(scratch, 'home-structure')
  const dir = join(home, 'storages', 'session_projcache', 'sessions')
  writeFixture(dir, 'sess-b.json', JSON.stringify({ record: { identity: { cwd: '/work/proj-b', createdAt: 222 }, rows: { title: { val: '标题 B' } } } }))
  writeFixture(dir, 'sess-a.json', JSON.stringify({ record: { identity: { cwd: '/work/proj-a' }, rows: { title: { val: '标题 A' } } } }))
  writeFixture(dir, 'sess-c.json', JSON.stringify({ record: { identity: { cwd: '/work/proj-c' }, rows: {} } }))
  writeFixture(dir, 'sess-empty.json', JSON.stringify({ record: { rows: { title: { val: '没有 cwd' } } } })) // 没有 cwd → 跳过
  writeFixture(dir, 'sess-broken.json', '{ 半截 JSON') // 坏文件 → 跳过，不能让整轮探测失败
  writeFixture(dir, 'notes.txt', 'x') // 非 .json → 忽略
  const env = { DSH_HOME: home }

  resetWorkspaceCaches()
  const syncItems = readProjectCaches(env)
  resetWorkspaceCaches()
  const asyncItems = await readProjectCachesAsync(env)

  assert.deepEqual(asyncItems, syncItems, '异步版必须返回同一结构（字段名/顺序/值）')
  assert.deepEqual(asyncItems.map((c) => c.sessionId), ['sess-a', 'sess-b', 'sess-c'])
  assert.deepEqual(Object.keys(asyncItems[0]).sort(), ['createdAt', 'cwd', 'sessionId', 'title'], '字段名是外部契约，不能变')
  assert.equal(asyncItems[1].createdAt, 222)
  assert.equal(asyncItems[1].title, '标题 B')
  assert.equal(asyncItems[0].createdAt, null, '缺 createdAt → null（与同步版一致）')
  assert.equal(asyncItems[0].title, '标题 A')

  // limit 只在结果上切片，语义与同步版一致
  assert.deepEqual(await readProjectCachesAsync(env, { limit: 2 }), syncItems.slice(0, 2))
  assert.equal((await readProjectCachesAsync(env, { limit: 99 })).length, 3, 'limit 大于条数时不补空')
  // 目录不存在 → []
  assert.deepEqual(await readProjectCachesAsync({ DSH_HOME: join(scratch, 'home-structure', 'nope') }), [])

  // projectCandidatesFrom 的输入形状不变：异步结果能直接喂给它
  assert.deepEqual(
    projectCandidatesFrom([], asyncItems).map((p) => p.root),
    syncItems.map((c) => c.cwd),
    '异步结果必须能原样喂给 projectCandidatesFrom（去重/来源标 session-cache）',
  )
})

test('workspace: 异步项目探测不阻塞事件循环（max lag < 250ms）', async (t) => {
  resetWorkspaceCaches()
  const { elapsed, maxLag, value } = await measure(() => readProjectCachesAsync(bigEnv))
  t.diagnostic(`异步探测：${BIG_FILES} 个投影缓存 / ${bigMb.toFixed(0)}MB，耗时 ${Math.round(elapsed)}ms，max lag ${maxLag.toFixed(1)}ms`)
  assert.equal(value.length, BIG_FILES)
  assert.ok(elapsed > 50, `前提：这一步要够重才有意义（实测 ${Math.round(elapsed)}ms）`)
  assert.ok(maxLag < MAX_LAG_MS, `异步实现不该占住事件循环：max lag ${maxLag.toFixed(1)}ms ≥ ${MAX_LAG_MS}ms`)
})

test('workspace: 同一测量口径下旧的同步读链 max lag > 250ms（证明上一条的阈值能红）', async (t) => {
  // 这不是"另写一份同步代码"：被调的是同一模块里的同步实现，
  // 同一份数据、同一个返回结构 —— 只有同步/异步这一个变量不同。
  // 将来同步版被删掉时，把这里换成测试内的 readFileSync/JSON.parse 复刻即可，
  // 判据与阈值都不用动（那时也是删除这条依赖的同一刻）。
  resetWorkspaceCaches()
  const { elapsed, maxLag, value } = await measure(() => readProjectCaches(bigEnv))
  t.diagnostic(`同步实现：${BIG_FILES} 个投影缓存 / ${bigMb.toFixed(0)}MB，耗时 ${Math.round(elapsed)}ms，max lag ${maxLag.toFixed(1)}ms`)
  assert.equal(value.length, BIG_FILES)
  assert.ok(elapsed > MAX_LAG_MS, `前提：同步实现要真的跑满这么久（实测 ${Math.round(elapsed)}ms），否则证明不了阈值可红`)
  assert.ok(maxLag > MAX_LAG_MS, `同步实现必须被上一条的断言拦住：实测 max lag ${maxLag.toFixed(1)}ms 应 > ${MAX_LAG_MS}ms`)
})

test('workspace: 第二次调用走缓存且明显更快（缓存命中语义不变）', async (t) => {
  resetWorkspaceCaches()
  const cold = await measure(() => readProjectCachesAsync(bigEnv))
  const warm = await measure(() => readProjectCachesAsync(bigEnv))
  t.diagnostic(`缓存：冷读 ${Math.round(cold.elapsed)}ms / 热读 ${Math.round(warm.elapsed)}ms（${bigMb.toFixed(0)}MB）`)
  assert.deepEqual(warm.value, cold.value, '缓存命中的结果必须与冷读完全一致')
  assert.equal(warm.value.length, BIG_FILES)
  assert.ok(warm.elapsed < cold.elapsed / 3, `第二次调用应走缓存：冷 ${Math.round(cold.elapsed)}ms vs 热 ${Math.round(warm.elapsed)}ms`)

  // 同一个 dirCache 被两个实现共享（判据逐字符一致）：异步填好的缓存，同步旧链路必须能命中
  const syncAfterAsync = readProjectCaches(bigEnv)
  assert.deepEqual(syncAfterAsync, cold.value, '异步填好的缓存，同步旧实现读到的必须完全一致（判据没分裂成两套）')

  // limit 只在缓存结果上切片，不会因为换了 limit 又重读一遍
  const limited = await measure(() => readProjectCachesAsync(bigEnv, { limit: 5 }))
  assert.equal(limited.value.length, 5)
  assert.deepEqual(limited.value, cold.value.slice(0, 5))
  assert.ok(limited.elapsed < cold.elapsed / 3, `不同 limit 不该触发重读：${Math.round(limited.elapsed)}ms`)
})

test('workspace: 并发调用共享同一次重建（不会各自把整目录读一遍）', async (t) => {
  // 单次冷读量两遍（并发前/后各一次），取更慢的那次当基线：
  // 并行跑整套测试时 CPU 负载会漂，单次、并发各测一次的比值容易被负载带偏。
  resetWorkspaceCaches()
  const singleA = await measure(() => readProjectCachesAsync(bigEnv))
  resetWorkspaceCaches()
  const concurrent = await measure(() => Promise.all([0, 1, 2, 3].map(() => readProjectCachesAsync(bigEnv))))
  resetWorkspaceCaches()
  const singleB = await measure(() => readProjectCachesAsync(bigEnv))
  const baseline = Math.max(singleA.elapsed, singleB.elapsed)
  const ratio = concurrent.elapsed / baseline
  t.diagnostic(
    `并发：单次冷读 ${Math.round(singleA.elapsed)}/${Math.round(singleB.elapsed)}ms，4 次并发 ${Math.round(concurrent.elapsed)}ms（${ratio.toFixed(2)}×）`,
  )
  assert.equal(concurrent.value.length, 4)
  for (const items of concurrent.value) assert.deepEqual(items, singleA.value, '并发调用的结果必须与单次完全一致')
  // 判据说明：parse 是 CPU 串行的大头（实测单次 ~500ms），4 份各自重建会走成 ~4–5×；
  // 共享重建贴近 1×。取 2.5× 是给并行跑测试时的调度抖动留余量：
  // 关掉在飞共享做变异实测 5.14×（见交付回报），仍会被这条断言拦住。
  assert.ok(
    concurrent.elapsed < baseline * 2.5,
    `4 次并发不该跑四遍：${Math.round(concurrent.elapsed)}ms vs 单次基线 ${Math.round(baseline)}ms`,
  )
})

test('workspace: 新增 / 删除 / 原地改写的缓存失效语义与同步版一致', async () => {
  const home = join(scratch, 'home-invalidate')
  const dir = join(home, 'storages', 'session_projcache', 'sessions')
  const env = { DSH_HOME: home }
  writeFixture(dir, 'sess-a.json', JSON.stringify({ record: { identity: { cwd: '/work/proj-a' }, rows: { title: { val: '原标题' } } } }))
  resetWorkspaceCaches()
  assert.deepEqual((await readProjectCachesAsync(env)).map((c) => c.sessionId), ['sess-a'])

  // ① 新增：下一次读必须立刻看见
  writeFixture(dir, 'sess-b.json', JSON.stringify({ record: { identity: { cwd: '/work/proj-b' } } }))
  assert.deepEqual((await readProjectCachesAsync(env)).map((c) => c.sessionId).sort(), ['sess-a', 'sess-b'], '新增的投影缓存必须立刻可见')

  // ② 删除：下一次读不能把已删的会话留在候选里
  rmSync(join(dir, 'sess-b.json'))
  assert.deepEqual((await readProjectCachesAsync(env)).map((c) => c.sessionId), ['sess-a'], '删掉的文件不能被缓存带出来')

  // ③ 原地改写（文件名与个数都不变）→ 也必须察觉
  await wait(20)
  writeFixture(dir, 'sess-a.json', JSON.stringify({ record: { identity: { cwd: '/work/proj-a2' }, rows: { title: { val: '改过的标题' } } } }))
  const after = await readProjectCachesAsync(env)
  assert.equal(after.length, 1)
  assert.equal(after[0].cwd, '/work/proj-a2', '原地改写后不能再返回旧的 cwd')
  assert.equal(after[0].title, '改过的标题')
})
