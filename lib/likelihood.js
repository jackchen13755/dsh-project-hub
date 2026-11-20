/**
 * 证据池：**似然比（likelihood ratio）→ 后验**的贝叶斯步进。
 *
 * ⚠️ 与 `lib/review.js` 的 `WEIGHT` **不是一回事**，两者刻意并存、互不替代：
 *   - `review.js` 的 `WEIGHT`（figma:5 / module:4 / …）是**相关度加权**：只用来给
 *     「相关历史需求」排序。数值没有概率含义，相加不得当置信度（5+4 不等于「很可能是同一件事」）；
 *   - 本模块是**概率口径**：`LR = p(证据|真) / p(证据|假)`，一条证据把「该需求/该判断成立」
 *     的置信度从 `p_before` 推到 `p_after`。`p_after` 是 [0.01, 0.99] 上的后验，可以连续推进。
 *
 * 口径对齐 outer-brain `belief.mjs`：
 *   `lr = clamp(pTrue / pFalse, 1/50, 50)` → `step = w * ln(lr)` →
 *   `p_next = clamp(sigmoid(logit(p) + step))`。
 *
 * 五道闸（任一不过就**拒收**，`{ ok:false, reason }`，`reason` 原样给人看）：
 *   ① `receipt` 不是**非空字符串** → 无法区分「真看到」与「编出来」；
 *   ② `pTrue` / `pFalse` 缺失、非有限数，或**不在 `(0,1]`**（含 `pTrue = pFalse = 0` 即「两个世界
 *      都不可能出现」= 没有信息）→ 没先立预期 / 不是概率，不是证据；
 *   ③ `LR` 落在**开区间** `(1/1.25, 1.25)` 的噪声带 → 该观测在「真」「假」两个世界里
 *      同样可能出现，推不动信念（注意是**开区间**：正好 1.25 或 1/1.25 是收的，见测试钉住）；
 *   ④ 回执等级权重为 0（`none`）/ 等级不认识（含显式空串）→ 没有可采信的回执；
 *   ⑤ 给了 `direction` 却与 `LR` 方向相反（填反了）→ 收下会朝反方向推。
 *
 * 门数只有一个事实源：**五道**。注释、`tools.js` 的 description、`DESIGN.md` 三处一律照此写。
 *
 * 纯函数：不读环境、不碰数据库 —— 落库在 `store.js`，工具在 `tools.js`。
 */

/** 似然比的上下限：再强的证据一次也只推 ×50（防止单条证据把概率打满）。 */
export const LR_CAP = 50

/**
 * 噪声带（**开区间**）：`LR_NOISE_LOW < lr < LR_NOISE_HIGH` 一律拒收。
 * 下界写成 `1 / 1.25` 而不是 `0.8`：口径是「对称的 ×1.25」，两种写法是同一个 double，
 * 但写成除法能让人一眼看出「上界与下界互为倒数」。
 */
export const LR_NOISE_LOW = 1 / 1.25
export const LR_NOISE_HIGH = 1.25

/** 回执等级权重：亲眼验证 1.0 / 有产物（可复算）0.6 / 无回执 0。 */
export const W_RECEIPT = { verified: 1.0, artifact: 0.6, none: 0 }

/** 后验的饱和边界（与 outer-brain 一致：永远不说「100% 确定」）。 */
export const P_MIN = 0.01
export const P_MAX = 0.99

/** `logit` / `clamp01` 用的极小量：把 0 和 1 挡在 log 之外。 */
const EPS = 1e-6

/** 允许的回执等级（`none` 在表里但权重为 0 → 会被闸④拒收）。 */
export const RECEIPT_GRADES = Object.keys(W_RECEIPT)

/** 方向：支撑 / 反驳。 */
export const EVIDENCE_DIRECTIONS = ['support', 'refute']

function clamp01(x) {
  if (!Number.isFinite(x)) return 0.5
  return Math.min(1 - EPS, Math.max(EPS, x))
}

/** 后验夹在 [P_MIN, P_MAX]；非有限数按 0.5（无先验）处理。 */
export function clampP(x) {
  if (!Number.isFinite(x)) return 0.5
  return Math.min(P_MAX, Math.max(P_MIN, x))
}

export function logit(p) {
  const q = clamp01(p)
  return Math.log(q / (1 - q))
}

export function sigmoid(x) {
  if (x >= 0) return 1 / (1 + Math.exp(-x))
  const e = Math.exp(x)
  return e / (1 + e)
}

/**
 * 似然比：`pTrue / pFalse`，夹在 `[1/LR_CAP, LR_CAP]`。
 *
 * 这是**数学层**：只要给的是有限非负数就算比值，`pFalse` 为 0 时用 `1e-9` 兜底得到上限
 * （而不是 `Infinity`）；任一输入非有限数返回 `NaN`。
 * ⚠️ 「`p` 必须是概率 `∈ (0,1]`」不在这里管 —— 那是 `admit` 的闸②。`admit` 会**先**拒掉越界值，
 * 所以证据入口永远不会走到 `1e-9` 兜底；这里的兜底只服务「直接调数学函数」的调用方。
 * @returns {number} 合法区间内的 LR，或 NaN
 */
export function LR(pTrue, pFalse) {
  const p1 = Number(pTrue)
  const p0 = Number(pFalse)
  if (!Number.isFinite(p1) || !Number.isFinite(p0)) return NaN
  if (p1 < 0 || p0 < 0) return NaN
  const raw = p1 / Math.max(p0, 1e-9)
  return Math.min(LR_CAP, Math.max(1 / LR_CAP, raw))
}

/** 一步的 log-odds 位移：`weight * ln(lr)`。 */
export function step(lr, weight = 1) {
  const w = Number(weight)
  const l = Number(lr)
  if (!Number.isFinite(l) || l <= 0) return 0
  if (!Number.isFinite(w)) return 0
  return w * Math.log(l)
}

/**
 * 后验步进：`clamp(sigmoid(logit(p) + weight * ln(lr)))`。
 * `lr > 1` 抬升、`lr < 1` 压低、`lr = 1` 不动；结果永远夹在 `[P_MIN, P_MAX]`。
 */
export function nextP(p, lr, weight = 1) {
  return clampP(sigmoid(logit(Number(p)) + step(lr, weight)))
}

/** 方向归一：`support` / `refute` 原样；`undefined` / `null` → null（不校验）；其余（含空串、非字符串）→ `'invalid'`。 */
function normalizeDirection(direction) {
  if (direction === undefined || direction === null) return null
  if (typeof direction !== 'string') return 'invalid'
  const value = direction.trim().toLowerCase()
  if (value === '') return 'invalid'
  return EVIDENCE_DIRECTIONS.includes(value) ? value : 'invalid'
}

function reject(reason) {
  return { ok: false, reason, lr: null, weight: 0, receiptGrade: null, direction: null, pBefore: null, pAfter: null, delta: 0, step: 0 }
}

/**
 * LR 的**显示值**（6 位小数），与**判据值**（原始 `Number`）刻意分开。
 *
 * 为什么不用 3 位：`pTrue=1, pFalse=0.8001` 的 LR 是 `1.2498437695…`，3 位会印成 `1.250`，
 * 于是理由变成「LR=1.250 落在开区间 (0.8, 1.25)」—— 读起来像 bug（1.250 并不在那个开区间里）。
 * 判据一律用原始 `Number` 比，文案只负责把那个数**印得足够真**。
 */
export function formatLr(lr) {
  return Number.isFinite(lr) ? lr.toFixed(6) : String(lr)
}

/**
 * p 的显示值：默认 3 位；若两个**不同**的值会被印成同一个数，就先补到 6 位、再不行退回原始值。
 * 口径与 `formatLr` 相同：显示值不许抹掉真实位移，更不许让「没动」与「动了一点点」看起来一样。
 */
export function formatPpair(before, after) {
  const a = before.toFixed(3)
  const b = after.toFixed(3)
  if (a !== b || before === after) return [a, b]
  const a6 = before.toFixed(6)
  const b6 = after.toFixed(6)
  if (a6 !== b6) return [a6, b6]
  return [String(before), String(after)]
}

/**
 * 收一条证据：过完五道闸后给出「这条证据该把置信度推到哪」。
 *
 * @param {object} input
 * @param {string} input.claim        证据说的是什么（一句话，必填；只影响可读性，不参与判定）
 * @param {number} input.pTrue        p(证据 | 判断为真)
 * @param {number} input.pFalse       p(证据 | 判断为假)
 * @param {string} input.receipt      回执：命令、文件路径、URL、测试输出…（**必须是非空字符串**，否则拒收）
 * @param {string} [input.receiptGrade='artifact']  verified | artifact | none（省略 = artifact；给了别的类型/空串 = 拒收）
 * @param {string} [input.direction]  support | refute（给了就必须与 LR 方向一致）
 * @param {number} [input.p=0.5]      当前置信度（先验 / 链上前一步的 p_after）
 * @returns {{ok:boolean, reason:string, lr:number|null, weight:number, receiptGrade:string|null,
 *   direction:string|null, pBefore:number|null, pAfter:number|null, delta:number, step:number}}
 */
export function admit(input = {}) {
  const src = input ?? {}
  // ① 回执：必须是非空**字符串**。只 trim 判空会让 0 / false / {} 混进来（它们 String() 后非空）
  if (typeof src.receipt !== 'string' || src.receipt.trim() === '') {
    return reject('无回执（receipt 必须是非空字符串）⇒ 无法区分「真看到」与「编出来」⇒ 本机制不收')
  }
  // ② 先立预期：缺 pTrue / pFalse 就是事后诸葛亮
  const p1 = Number(src.pTrue)
  const p0 = Number(src.pFalse)
  const missing = [src.pTrue, src.pFalse].some((v) => v === undefined || v === null || v === '')
  if (missing || !Number.isFinite(p1) || !Number.isFinite(p0)) {
    return reject('缺 p_true / p_false（或不是有限数）⇒ 没有先立预期 ⇒ 这是事后诸葛亮，不是证据')
  }
  // ②b 值域：p 是概率，必须在 (0,1]。pTrue=pFalse=0 单独给理由（0/0 是「没有信息」，不是最强反驳）
  if (p1 === 0 && p0 === 0) {
    return reject('p_true = p_false = 0 ⇒ 这个观测在「真」「假」两个世界里都不可能出现 ⇒ 没有信息（多半是输入错了）')
  }
  if (!(p1 > 0 && p1 <= 1) || !(p0 > 0 && p0 <= 1)) {
    return reject(`p_true=${src.pTrue} / p_false=${src.pFalse} 不在 (0,1] 内 ⇒ 这是概率，不是随便一个比值 ⇒ 不收越界值`)
  }
  const lr = LR(p1, p0)
  if (!Number.isFinite(lr)) {
    return reject('p_true / p_false 不合法（负数或非有限数）⇒ LR 无法计算')
  }
  // ③ 噪声带（开区间）
  if (lr > LR_NOISE_LOW && lr < LR_NOISE_HIGH) {
    return reject(
      `LR=${formatLr(lr)}（原始值 ${lr}）落在开区间 (${LR_NOISE_LOW}, ${LR_NOISE_HIGH}) ⇒ ` +
        '这个观测在「真」和「假」两个世界里同样可能出现 ⇒ 推不动信念（僵/马后炮）',
    )
  }
  // ④ 回执等级权重：省略 → artifact；显式空串 / 非字符串 → 拒收（别把「拼错了」当「没给」）
  const gradeRaw = src.receiptGrade === undefined ? src.receipt_grade : src.receiptGrade
  let grade = 'artifact'
  if (gradeRaw !== undefined) {
    if (typeof gradeRaw !== 'string') {
      return reject(`回执等级必须是字符串（${RECEIPT_GRADES.join(' / ')}），收到 ${typeof gradeRaw}：${String(gradeRaw)} ⇒ 拒收（不填就省略该字段）`)
    }
    grade = gradeRaw.trim().toLowerCase()
    if (grade === '') {
      return reject(`回执等级是空串 ⇒ 这不是「没给」而是「给错了」⇒ 拒收（不填就省略该字段，缺省按 artifact）`)
    }
  }
  const weight = W_RECEIPT[grade]
  if (weight === undefined) {
    return reject(`无法识别的回执等级：${gradeRaw}（只认 ${RECEIPT_GRADES.join(' / ')}）`)
  }
  if (!(weight > 0)) {
    return reject(`回执等级 ${grade} 的权重为 0 ⇒ 没有可采信的回执 ⇒ 不收`)
  }
  // ⑤ 方向一致性：填反了会朝反方向推
  const direction = normalizeDirection(src.direction)
  if (direction === 'invalid') {
    return reject(`direction 只认 ${EVIDENCE_DIRECTIONS.join(' / ')}，收到：${src.direction}`)
  }
  const implied = lr > 1 ? 'support' : 'refute'
  if (direction && direction !== implied) {
    return reject(
      `direction=${direction} 与 LR=${formatLr(lr)} 方向相反（LR ${lr > 1 ? '> 1 → support' : '< 1 → refute'}）` +
        ' ⇒ 填反了，收下会朝反方向推 ⇒ 拒收',
    )
  }
  const pBefore = clampP(src.p ?? 0.5)
  const stepValue = step(lr, weight)
  const pAfter = clampP(sigmoid(logit(pBefore) + stepValue))
  const pPair = formatPpair(pBefore, pAfter)
  return {
    ok: true,
    reason:
      `收（LR=${formatLr(lr)}，回执 ${grade} → w=${weight.toFixed(2)}，` +
      `p ${pPair[0]} → ${pPair[1]}${pAfter === pBefore ? '，未动（已饱和或位移过小）' : ''}）`,
    lr,
    weight,
    receiptGrade: grade,
    direction: implied,
    pBefore,
    pAfter,
    delta: pAfter - pBefore,
    step: stepValue,
  }
}
