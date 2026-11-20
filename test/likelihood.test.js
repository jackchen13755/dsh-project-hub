/**
 * M4：证据池 **likelihood ratio → 后验** 的贝叶斯步进（`lib/likelihood.js`）。
 *
 * 这份测试的重点不是「公式跑得动」，而是**闸门真的会红**：
 *   - 噪声带是**开区间**（正好 1.25 / 1/1.25 收，往里挪一点点就拒收）—— 闭区间是常见手滑，
 *     所以用两对「边界 + 边界内一丁点」把口径钉死；
 *   - 无回执 / 回执等级 none / 方向填反，都必须拒收且 `reason` 可读；
 *   - p 的单调性与饱和夹取：连续 support 抬、连续 refute 压，但永远不越 [0.01, 0.99]；
 *   - 迁移连跑两次不报错、重放不丢数据（表建了一半的库也能救）。
 *
 * 另注：这里与 `lib/review.js` 的 `WEIGHT` 相关度加权**无关**。那套权重只给「相关历史需求」
 * 排序、不是概率；本文件的断言不碰它（各自的口径分开钉）。
 */
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { closeDb, migrate, openDb } from '../lib/db.js'
import {
  EVIDENCE_DIRECTIONS,
  LR,
  LR_CAP,
  LR_NOISE_HIGH,
  LR_NOISE_LOW,
  P_MAX,
  P_MIN,
  RECEIPT_GRADES,
  W_RECEIPT,
  admit,
  clampP,
  formatLr,
  formatPpair,
  logit,
  nextP,
  sigmoid,
  step,
} from '../lib/likelihood.js'
import { MIGRATIONS, SCHEMA_VERSION } from '../lib/schema.js'
import { EVIDENCE_PRIOR } from '../lib/store.js'
import { buildTools } from '../lib/tools.js'
import { openStore, useTempHome } from './helpers.js'

/** 一条「合法」证据的最小形状（各测试在此基础上改一处，保证只测一个变量）。 */
const good = (patch = {}) => ({
  claim: '接口返回 403',
  pTrue: 0.9,
  pFalse: 0.1,
  receipt: 'curl -s -o /dev/null -w "%{http_code}" /api/x → 403',
  receiptGrade: 'verified',
  ...patch,
})

// ── 公式本体 ────────────────────────────────────────────────────────────────

test('LR：pTrue/pFalse 的比值，夹在 [1/50, 50]（数学层，不管值域）', () => {
  assert.equal(LR(0.9, 0.1), 9)
  assert.equal(LR(1, 1), 1)
  // 上夹：lr=1000 必须夹到 50（单条证据不许把概率一次打满）
  assert.equal(LR(1000, 1), LR_CAP)
  assert.equal(LR_CAP, 50)
  // 下夹：1/1000 夹到 1/50
  assert.equal(LR(1, 1000), 1 / 50)
  // pFalse=0 不产生 Infinity（用 1e-9 兜底 → 仍是上限）
  assert.equal(LR(0.5, 0), LR_CAP)
  // 非有限数不给「假装 LR=1」：返回 NaN
  assert.ok(Number.isNaN(LR(Number.NaN, 0.2)))
  assert.ok(Number.isNaN(LR(0.2, undefined)))
  assert.ok(Number.isNaN(LR(-0.5, 0.2)))
})

// ── 闸①：没有回执 ──────────────────────────────────────────────────────────

test('无 receipt → 拒收（无法区分「真看到」与「编出来」）', () => {
  for (const receipt of ['', '   ', undefined, null]) {
    const verdict = admit(good({ receipt }))
    assert.equal(verdict.ok, false, `receipt=${JSON.stringify(receipt)} 应被拒收`)
    assert.match(verdict.reason, /回执/)
  }
})

test('receipt 必须是非空**字符串**：数字/布尔/对象都不能算回执（P2-3）', () => {
  // String(0) === '0'、String(false) === 'false' —— 只看 trim 会把这些当合法回执放过去
  for (const receipt of [0, 1, false, true, {}, [], ['x'], () => 'x']) {
    const verdict = admit(good({ receipt }))
    assert.equal(verdict.ok, false, `receipt=${String(receipt)}（${typeof receipt}）应被拒收`)
    assert.match(verdict.reason, /必须是非空字符串/)
  }
  // 只有空白也不行（trim 后为空）
  assert.match(admit(good({ receipt: '\t\n ' })).reason, /必须是非空字符串/)
})

test('缺 pTrue / pFalse → 拒收（没先立预期就是事后诸葛亮）', () => {
  for (const patch of [{ pTrue: undefined }, { pFalse: null }, { pTrue: 0.9, pFalse: '' }, { pTrue: Number.NaN }]) {
    const verdict = admit(good(patch))
    assert.equal(verdict.ok, false, `${JSON.stringify(patch)} 应被拒收`)
    assert.match(verdict.reason, /先立预期|不合法/)
  }
})

// ── 闸②：p 必须是 (0,1] 的概率 ──────────────────────────────────────────────

test('值域闸归 admit 管：LR() 是数学层（比值），admit 才要求 p ∈ (0,1]', () => {
  // 同一个越界输入：数学层给夹取后的比值，闸②直接拒收 —— 两层职责分开，不许互相替代
  assert.equal(LR(5, 0.1), LR_CAP)
  assert.equal(admit(good({ pTrue: 5, pFalse: 0.1 })).ok, false)
  assert.equal(admit(good({ pTrue: 1, pFalse: 1.4 })).ok, false)
  // 也正因为如此，`LR(pTrue, pFalse)` 里 pFalse=0 的 1e-9 兜底在证据入口永远走不到
  assert.equal(admit(good({ pTrue: 0.5, pFalse: 0 })).ok, false)
})

test('值域闸：p 必须在 (0,1]，越界一律拒收（含 pTrue=pFalse=0 单独给「没有信息」）', () => {
  // 上越界（评审实测 P1：原先 5 / 1.4 会被收下并顶到 LR 上限）
  for (const patch of [{ pTrue: 5 }, { pTrue: 1.0001 }, { pFalse: 1.4 }, { pTrue: 1, pFalse: 1.4 }]) {
    const verdict = admit(good(patch))
    assert.equal(verdict.ok, false, `${JSON.stringify(patch)} 应被拒收`)
    assert.match(verdict.reason, /不在 \(0,1\] 内/)
    assert.equal(verdict.pAfter, null)
  }
  // 下越界（0 不是概率：pTrue=0 意味着「为真时绝看不到」，语义上等于把 LR 拉到 0）
  for (const patch of [{ pTrue: 0 }, { pFalse: 0 }, { pTrue: 0, pFalse: 0.5 }]) {
    const verdict = admit(good(patch))
    assert.equal(verdict.ok, false, `${JSON.stringify(patch)} 应被拒收`)
    assert.match(verdict.reason, /不在 \(0,1\] 内/)
  }
  // 0/0 单独给理由：这是「两个世界里都不可能出现 = 没有信息」，不是「最强反驳」
  const zero = admit(good({ pTrue: 0, pFalse: 0 }))
  assert.equal(zero.ok, false)
  assert.match(zero.reason, /都没有信息|没有信息/)
  assert.match(zero.reason, /两个世界/)
  assert.equal(zero.lr, null, '0/0 不许被翻译成 [1/50, 50] 里的某个极端值')
  // 合法边界 (0,1] 的两端都要收
  assert.equal(admit(good({ pTrue: 1, pFalse: 0.8 })).ok, true)
  assert.equal(admit(good({ pTrue: 0.8, pFalse: 1 })).ok, true)
})

test('step = weight × ln(LR)；nextP = clamp(sigmoid(logit(p) + step))', () => {
  assert.equal(step(1, 1), 0)
  assert.equal(step(9, 1), Math.log(9))
  assert.equal(step(9, 0.6), 0.6 * Math.log(9))
  // 与手算的串式一致
  const p = nextP(0.5, 9, 1)
  assert.equal(p, clampP(sigmoid(logit(0.5) + Math.log(9))))
  assert.ok(p > 0.89 && p < 0.91, `0.5 抬到约 0.9，实际 ${p}`)
  // lr=1 原地不动
  assert.equal(nextP(0.42, 1, 1), 0.42)
  // 饱和夹取：再猛的证据也进不了 0 / 1
  assert.equal(nextP(0.5, 1000, 1), P_MAX)
  assert.equal(nextP(0.5, 1 / 1000, 1), P_MIN)
  assert.equal(nextP(P_MAX, 50, 1), P_MAX)
  assert.equal(nextP(P_MIN, 1 / 50, 1), P_MIN)
  // 非有限输入按「无先验」= 0.5 处理，而不是 NaN 传播
  assert.equal(clampP(Number.NaN), 0.5)
  assert.equal(clampP(Number.POSITIVE_INFINITY), 0.5)
})

// ── 闸③：噪声带（开区间） ──────────────────────────────────────────────────

test('噪声带：lr=1.1 落在 (0.8, 1.25) 内 → 拒收', () => {
  const verdict = admit(good({ pTrue: 0.55, pFalse: 0.5 }))
  assert.equal(verdict.ok, false)
  assert.match(verdict.reason, /LR=1\.100/)
  assert.match(verdict.reason, /推不动信念/)
  // 拒收不给出任何「推了一点」的结果
  assert.equal(verdict.pAfter, null)
  assert.equal(verdict.lr, null)
})

test('噪音带文案：显示值不许把 1.24984 印成 1.250（否则「落在开区间」读起来像 bug）', () => {
  // pTrue=1, pFalse=0.8001 → LR=1.2498437695…，落在带内；3 位小数会印成 1.250 —— 与判据矛盾
  const raw = 1 / 0.8001
  assert.ok(raw > LR_NOISE_LOW && raw < LR_NOISE_HIGH, `前提：${raw} 应在带内`)
  assert.equal(raw.toFixed(3), '1.250', '前提：3 位小数确实会印成 1.250（这正是要修的现象）')
  assert.notEqual(raw.toFixed(6), '1.250000')

  const verdict = admit(good({ pTrue: 1, pFalse: 0.8001 }))
  assert.equal(verdict.ok, false)
  // 文案里的 LR 必须与**原始值**一致（6 位），且必须严格小于上界
  const m = verdict.reason.match(/LR=([\d.]+)/)
  assert.ok(m, `reason 应带 LR 读数：${verdict.reason}`)
  assert.equal(Number(m[1]), Number(raw.toFixed(6)), '文案里的 LR 应与原始值（6 位）一致')
  assert.notEqual(Number(m[1]), LR_NOISE_HIGH, '不许把 1.24984 印成边界 1.250')
  assert.ok(Number(m[1]) < LR_NOISE_HIGH)
  // 原始值也一并给出，读的人不必猜"到底多少"
  assert.ok(verdict.reason.includes(String(raw)), `reason 应含原始 Number：${verdict.reason}`)
  // 判据本身没变：1.25 这个边界仍是**收**的
  assert.equal(admit(good({ pTrue: 1, pFalse: 0.8 })).ok, true)
})

test('成功文案同样用 6 位 LR；p 两条不同值不许印成同一个数', () => {
  const verdict = admit(good({ pTrue: 0.9, pFalse: 0.1, receiptGrade: 'artifact' }))
  assert.equal(verdict.ok, true)
  assert.match(verdict.reason, /LR=9\.000000/)
  // p 显示值：默认 3 位
  assert.match(verdict.reason, /p 0\.500 → 0\.789/) // artifact w=0.6：step=0.6·ln9≈1.318 → 0.789
  // 位移极小（p 已饱和到 0.99）时，显示仍要能看出「没动」而不是假位移
  const saturated = admit(good({ p: 0.99 }))
  assert.equal(saturated.ok, true)
  assert.equal(saturated.pAfter, 0.99)
  assert.match(saturated.reason, /未动/)
  // formatPpair：两个不同但 3 位会撞的值 → 补到 6 位
  const [a, b] = formatPpair(0.5000001, 0.5001)
  assert.notEqual(a, b, '不同值的显示值不许相等')
  assert.equal(a.length, 8, '应补到 6 位小数（0.500000）')
  assert.equal(b, '0.500100')
  // 6 位仍撞（差 1e-7）→ 退回原始值，也不许印成同一个数
  const [c, d] = formatPpair(0.5000001, 0.5000002)
  assert.notEqual(c, d, '6 位仍撞时必须退回原始值')
  assert.equal(c, '0.5000001')
  // 真的没动（相等）→ 保持 3 位，别把 "未动" 印成两个不同的数
  assert.deepEqual(formatPpair(0.99, 0.99), ['0.990', '0.990'])
})

test('噪声带边界：1.25 与 1/1.25 是**开区间**，边界本身要收（往里挪一点才拒）', () => {
  // 常量口径：下界写成 1/1.25，与 0.8 是同一个 double
  assert.equal(LR_NOISE_LOW, 1 / 1.25)
  assert.equal(LR_NOISE_LOW, 0.8)
  assert.equal(LR_NOISE_HIGH, 1.25)

  // 边界：收。用**合法概率**凑出 1.25 / 0.8（1/0.8 === 1.25、0.8/1 === 0.8，都是精确的）
  const up = admit(good({ pTrue: 1, pFalse: 0.8 }))
  assert.equal(up.ok, true, `lr=1.25 是边界、属开区间外，应**收**。reason=${up.reason}`)
  assert.equal(up.lr, 1.25)

  const down = admit(good({ pTrue: 0.8, pFalse: 1 }))
  assert.equal(down.ok, true, `lr=0.8 是边界，应**收**。reason=${down.reason}`)
  assert.equal(down.lr, 0.8)

  // 边界内一丁点：拒（证明是开区间，且边界贴得很紧；p 仍全部合法）
  assert.equal(admit(good({ pTrue: 0.9999, pFalse: 0.8 })).ok, false, 'LR≈1.249875 在带内')
  assert.equal(admit(good({ pTrue: 0.8001, pFalse: 1 })).ok, false, 'LR=0.8001 在带内')
})

// ── 闸④：回执等级权重 ──────────────────────────────────────────────────────

test('W_RECEIPT 口径：verified 1.0 / artifact 0.6 / none 0（none 拒收）', () => {
  assert.deepEqual(W_RECEIPT, { verified: 1.0, artifact: 0.6, none: 0 })
  assert.deepEqual(RECEIPT_GRADES, ['verified', 'artifact', 'none'])
  assert.deepEqual(EVIDENCE_DIRECTIONS, ['support', 'refute'])

  const none = admit(good({ receiptGrade: 'none' }))
  assert.equal(none.ok, false)
  assert.match(none.reason, /权重为 0/)

  // 不认识的等级也要拒收，不许静默按 artifact 处理
  const weird = admit(good({ receiptGrade: 'ground-truth' }))
  assert.equal(weird.ok, false)
  assert.match(weird.reason, /无法识别的回执等级/)

  // 权重真的影响位移：同一 LR，artifact 推得比 verified 少
  const verified = admit(good({ receiptGrade: 'verified' }))
  const artifact = admit(good({ receiptGrade: 'artifact' }))
  assert.equal(verified.ok, true)
  assert.equal(artifact.ok, true)
  assert.ok(verified.weight > artifact.weight)
  assert.ok(verified.pAfter > artifact.pAfter, 'weight 1.0 应比 0.6 推得更远')
})

test('回执等级：省略 → artifact；显式空串 / null / 非字符串 → 拒收（不许静默当 artifact）', () => {
  // 省略：默认 artifact（自述级）
  const omitted = admit(good({ receiptGrade: undefined }))
  assert.equal(omitted.ok, true)
  assert.equal(omitted.receiptGrade, 'artifact')
  assert.equal(omitted.weight, 0.6)
  // 别名 receipt_grade 同样生效
  assert.equal(admit(good({ receipt_grade: 'verified' })).receiptGrade, 'verified')

  // 显式空串：这是「给错了」而不是「没给」
  const blank = admit(good({ receiptGrade: '' }))
  assert.equal(blank.ok, false)
  assert.match(blank.reason, /空串/)
  assert.equal(blank.weight, 0)

  // 只有空白字符也一样
  assert.equal(admit(good({ receiptGrade: '   ' })).ok, false)

  // 非字符串（null / 数字 / 布尔 / 对象）一律拒收
  for (const grade of [null, 42, true, {}]) {
    const verdict = admit(good({ receiptGrade: grade }))
    assert.equal(verdict.ok, false, `receiptGrade=${JSON.stringify(grade)} 应被拒收`)
    assert.match(verdict.reason, /必须是字符串/)
  }

  // 大小写与空白的宽容（合法值只做归一，不改变语义）
  assert.equal(admit(good({ receiptGrade: ' VERIFIED ' })).receiptGrade, 'verified')
})

// ── 闸⑤：方向一致性 ────────────────────────────────────────────────────────

test('方向一致性：direction 与 LR>1 / LR<1 相反 → 拒收', () => {
  const wrong = admit(good({ direction: 'refute' })) // LR=9 是支撑，却填反驳
  assert.equal(wrong.ok, false)
  assert.match(wrong.reason, /填反了/)
  assert.match(wrong.reason, /support/)

  const wrongLow = admit(good({ pTrue: 0.1, pFalse: 0.9, direction: 'support' }))
  assert.equal(wrongLow.ok, false)
  assert.match(wrongLow.reason, /refute/)

  // 一致时收，并把方向回填到结果里
  const agree = admit(good({ direction: 'support' }))
  assert.equal(agree.ok, true)
  assert.equal(agree.direction, 'support')

  const refute = admit(good({ pTrue: 0.1, pFalse: 0.9, direction: 'refute' }))
  assert.equal(refute.ok, true)
  assert.equal(refute.direction, 'refute')
  assert.ok(refute.pAfter < 0.5)

  // 不给 direction 就不校验（方向由 LR 自己决定）
  const auto = admit(good({ direction: undefined }))
  assert.equal(auto.ok, true)
  assert.equal(auto.direction, 'support')

  // 写了不认识的方向：拒收（不许当成"没填"放过去）
  const bogus = admit(good({ direction: 'maybe' }))
  assert.equal(bogus.ok, false)
  assert.match(bogus.reason, /direction 只认/)

  // 显式空串 / 非字符串也不当「没填」：这是给错了
  assert.match(admit(good({ direction: '' })).reason, /direction 只认/)
  assert.match(admit(good({ direction: '   ' })).reason, /direction 只认/)
  assert.match(admit(good({ direction: 1 })).reason, /direction 只认/)
})

// ── 后验推进 ────────────────────────────────────────────────────────────────

test('p 单调性：连续 support 严格提升、连续 refute 严格降低（不越 [0.01, 0.99]）', () => {
  let p = 0.5
  const ups = []
  for (let i = 0; i < 4; i += 1) {
    const verdict = admit(good({ pTrue: 0.6, pFalse: 0.2, p })) // LR=3，weight=1
    assert.equal(verdict.ok, true)
    assert.ok(verdict.pAfter > p, `第 ${i + 1} 条支撑必须提升 p：${p} → ${verdict.pAfter}`)
    assert.ok(verdict.pAfter <= P_MAX)
    p = verdict.pAfter
    ups.push(p)
  }
  for (let i = 1; i < ups.length; i += 1) assert.ok(ups[i] > ups[i - 1], '连续支撑必须严格递增')
  assert.ok(p < P_MAX, `4 条支撑还没饱和（实际 ${p}），单调性才有意义`)

  const downs = []
  for (let i = 0; i < 4; i += 1) {
    const verdict = admit(good({ pTrue: 0.2, pFalse: 0.6, p })) // LR=1/3
    assert.equal(verdict.ok, true)
    assert.ok(verdict.pAfter < p, `第 ${i + 1} 条反驳必须压低 p：${p} → ${verdict.pAfter}`)
    assert.ok(verdict.pAfter >= P_MIN)
    p = verdict.pAfter
    downs.push(p)
  }
  for (let i = 1; i < downs.length; i += 1) assert.ok(downs[i] < downs[i - 1], '连续反驳必须严格递减')
  assert.ok(downs[0] < ups[ups.length - 1])
})

test('p 饱和：推到边界后停在 P_MAX / P_MIN，不会越界也不会翻回来', () => {
  let up = 0.5
  for (let i = 0; i < 30; i += 1) up = nextP(up, LR_CAP, 1)
  assert.equal(up, P_MAX)

  let down = 0.5
  for (let i = 0; i < 30; i += 1) down = nextP(down, 1 / LR_CAP, 1)
  assert.equal(down, P_MIN)
})

test('delta 与 step 自洽：pAfter − pBefore = delta，符号跟 LR 走', () => {
  const up = admit(good())
  assert.ok(up.delta > 0)
  assert.equal(up.pAfter - up.pBefore, up.delta)
  assert.equal(up.step, Math.log(up.lr) * up.weight)

  const down = admit(good({ pTrue: 0.1, pFalse: 0.9 }))
  assert.ok(down.delta < 0)
})

// ── 迁移 ────────────────────────────────────────────────────────────────────

test('迁移幂等：连跑两次不报错、重放不丢数据、表结构与约定列一致', () => {
  const tmp = useTempHome()
  const dir = join(tmp.home, 'project-hub')
  mkdirSync(dir, { recursive: true })
  const db = openDb(join(dir, 'hub.db'))
  try {
    // ① 首跑：建到最新版本
    const first = migrate(db)
    assert.equal(first.to, SCHEMA_VERSION)
    assert.equal(SCHEMA_VERSION, 15)
    const columns = db
      .prepare('PRAGMA table_info(requirement_evidence)')
      .all()
      .map((row) => row.name)
    assert.deepEqual(columns, [
      'id',
      'requirement_id',
      'claim',
      'evidence_class',
      'receipt',
      'p_true',
      'p_false',
      'lr',
      'weight',
      'p_before',
      'p_after',
      'created_at',
    ])

    // ② 版本已是最新 → 再跑一次是空转（applied=0，不报错）
    const second = migrate(db)
    assert.equal(second.applied, 0)
    assert.equal(second.to, SCHEMA_VERSION)

    // ③ 强制重放 v15：模拟「表已建好、版本却没写进去」的半成品库
    db.prepare("UPDATE meta SET value = '14' WHERE key = 'schema_version'").run()
    db.prepare("INSERT INTO requirement_evidence (requirement_id, claim, p_after, created_at) VALUES ('DEMO-1', '重放前的行', 0.7, 1)").run()
    const replay = migrate(db)
    assert.equal(replay.applied, 1)
    assert.equal(replay.to, SCHEMA_VERSION)
    const kept = db.prepare("SELECT COUNT(*) AS n FROM requirement_evidence WHERE requirement_id = 'DEMO-1'").get()
    assert.equal(Number(kept.n), 1, '重放迁移不许丢数据')

    // ④ 连跑两次迁移函数本体：不报错、不重复建索引/列
    const v15 = MIGRATIONS.find((m) => m.version === 15)
    assert.ok(v15 && typeof v15.run === 'function', 'v15 应是可重入的 run(db) 形态')
    v15.run(db)
    v15.run(db)
    assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM requirement_evidence').get().n), 1)
    const indexes = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'requirement_evidence'").all().map((row) => row.name)
    assert.ok(indexes.includes('idx_evidence_req'))
  } finally {
    closeDb(db)
    tmp.restore()
  }
})

// ── 工具接线（ph_evidence） ────────────────────────────────────────────────

test('ph_evidence：拒收不写库；通过则落库并用 p_after 覆盖该需求后验', async () => {
  const tmp = useTempHome()
  const store = openStore()
  try {
    await store.saveRequirement({ id: 'DEMO-1001', title: '证据池接线示例' })
    const tools = new Map(buildTools({ store, config: {}, version: '0.0.0-test' }).map((t) => [t.name, t]))
    const tool = tools.get('ph_evidence')
    assert.ok(tool, '应注册 ph_evidence')
    // description 必须说清「似然比」与「与 ph_review 相关度加权不是一回事」
    assert.match(tool.description, /似然比|likelihood ratio/i)
    assert.match(tool.description, /ph_review/)
    assert.match(tool.description, /相关度/)
    // description 必须写「五道闸」，且五条一条不漏（读者靠它决定要不要一次给全）
    assert.match(tool.description, /五道闸/)
    assert.doesNotMatch(tool.description, /四道闸/)
    for (const gate of ['receipt', 'pTrue', '(0,1]', '噪声带', 'none', 'direction']) {
      assert.ok(tool.description.includes(gate), `description 应提到 ${gate}`)
    }

    assert.deepEqual(tool.parameters.properties.action.enum, ['add', 'list'])
    assert.deepEqual(tool.parameters.required, ['action', 'id'])

    // 开局没有任何证据 → 先验 0.5
    assert.equal(store.evidencePosterior('DEMO-1001').p, EVIDENCE_PRIOR)
    assert.equal(EVIDENCE_PRIOR, 0.5)

    // 拒收：噪声带（reason 原样返回，且不写库）
    const rejected = await tool.execute({ action: 'add', id: 'DEMO-1001', claim: '两条记录长得一样', pTrue: 0.55, pFalse: 0.5, receipt: 'npm test 输出', receiptGrade: 'verified' })
    assert.equal(rejected.ok, false)
    assert.match(rejected.text, /^拒收：/)
    assert.match(rejected.text, /LR=1\.100/)
    assert.equal(store.listEvidence('DEMO-1001').length, 0)
    assert.equal(store.evidencePosterior('DEMO-1001').p, EVIDENCE_PRIOR)

    // 拒收：无 receipt
    const noReceipt = await tool.execute({ action: 'add', id: 'DEMO-1001', claim: '听说', pTrue: 0.9, pFalse: 0.1 })
    assert.equal(noReceipt.ok, false)
    assert.match(noReceipt.text, /拒收：.*回执/)
    assert.equal(store.listEvidence('DEMO-1001').length, 0)

    // 拒收：越界 p（评审 P1-1 的工具层复现：pTrue=5 曾被收下并把后验顶到 0.98）
    const outOfRange = await tool.execute({ action: 'add', id: 'DEMO-1001', claim: '越界概率', pTrue: 5, pFalse: 0.1, receipt: 'x', receiptGrade: 'verified' })
    assert.equal(outOfRange.ok, false)
    assert.match(outOfRange.text, /不在 \(0,1\] 内/)
    assert.equal(store.listEvidence('DEMO-1001').length, 0)
    assert.equal(store.evidencePosterior('DEMO-1001').p, EVIDENCE_PRIOR, '越界证据不许偷偷推后验')

    // 拒收：显式空串回执等级（P2-2）
    const emptyGrade = await tool.execute({ action: 'add', id: 'DEMO-1001', claim: '空等级', pTrue: 0.9, pFalse: 0.1, receipt: 'x', receiptGrade: '' })
    assert.equal(emptyGrade.ok, false)
    assert.match(emptyGrade.text, /空串/)
    assert.equal(store.listEvidence('DEMO-1001').length, 0)

    // 未知 action 不许落进 add 去写库（P2-4；宿主 enum 只是第一道）
    for (const action of ['delete', 'ADD', '', undefined]) {
      const bogus = await tool.execute({ action, id: 'DEMO-1001', claim: '拼错的 action', pTrue: 0.9, pFalse: 0.1, receipt: 'x', receiptGrade: 'verified' })
      assert.equal(bogus.ok, false, `action=${JSON.stringify(action)} 应被挡下`)
      assert.match(bogus.text, /不认识的 action/)
      assert.equal(store.listEvidence('DEMO-1001').length, 0, '未知 action 不许写库')
    }

    // 收下第一条（LR=9，verified）
    const first = await tool.execute({
      action: 'add',
      id: 'DEMO-1001',
      claim: '接口对无权限用户返回 403',
      pTrue: 0.9,
      pFalse: 0.1,
      receipt: 'curl -s -o /dev/null -w "%{http_code}" /api/x → 403',
      receiptGrade: 'verified',
      direction: 'support',
    })
    assert.equal(first.ok, true)
    assert.equal(first.lr, 9)
    const rows1 = store.listEvidence('DEMO-1001')
    assert.equal(rows1.length, 1)
    assert.equal(rows1[0].lr, 9)
    assert.equal(rows1[0].weight, 1)
    assert.equal(rows1[0].pBefore, 0.5)
    // 「用 p_after 覆盖该 requirement 的证据后验」
    assert.equal(store.evidencePosterior('DEMO-1001').p, first.pAfter)
    assert.equal(store.evidencePosterior('DEMO-1001').count, 1)

    // 第二条链式推进：从上一 p_after 起，不回落到先验
    const second = await tool.execute({
      action: 'add',
      id: 'DEMO-1001',
      claim: '审计日志里出现同一次拒绝',
      pTrue: 0.9,
      pFalse: 0.1,
      receipt: 'grep 403 /var/log/app.log → 1 hit',
      receiptGrade: 'artifact',
    })
    assert.equal(second.ok, true)
    const rows2 = store.listEvidence('DEMO-1001')
    assert.equal(rows2.length, 2)
    assert.equal(rows2[1].pBefore, rows2[0].pAfter, '第二条的起点必须是第一条的后验')
    assert.ok(second.pAfter > rows2[0].pAfter, 'artifact 权重 0.6 也要继续抬升')
    assert.equal(store.evidencePosterior('DEMO-1001').p, second.pAfter)

    // list：证据链 + 当前后验
    const listed = await tool.execute({ action: 'list', id: 'DEMO-1001' })
    assert.equal(listed.ok, true)
    assert.equal(listed.count, 2)
    assert.equal(listed.items.length, 2)
    assert.equal(listed.pAfter, second.pAfter)
    assert.match(listed.text, /当前后验 p=0\.9\d\d/)

    // 需求不存在 → 明确说没找到，不静默成功
    const missing = await tool.execute({ action: 'list', id: 'DEMO-NOPE' })
    assert.equal(missing.ok, false)
    assert.match(missing.text, /没有找到/)
  } finally {
    try {
      store.close()
    } catch {
      /* 已关闭 */
    }
    tmp.restore()
  }
})
