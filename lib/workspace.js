/**
 * 项目来源补充（宿主侧官方数据只读接入）。
 *
 * 两个官方数据源（都只读文件，服务缺席也能用）：
 *   ① `$DSH_HOME/storages/workspace.json` —— 宿主「工作区/项目」注册表
 *      （`ctx.workspaceRegistry` 的持久化形态：`{path, title, sessionIds}`），
 *      这就是「当前工作区有哪些项目」的官方答案；
 *   ② `$DSH_HOME/storages/session_projcache/sessions/<id>.json` —— 会话投影缓存，
 *      里面直接有 `identity.cwd / createdAt / rows.title.val`，
 *      **不解 zstd 就能拿到「哪个项目 / 哪天 / 什么标题」**，用于首屏候选与粗筛。
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { readdir, readFile, stat } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { dshHome, projectIdFromCwd } from './paths.js'

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

/**
 * 目录级结果缓存 —— 本模块的数据源是「宿主机自己写的只读投影」
 * （`session_projcache/sessions/` 在本机有 ~460 个文件 / 108MB）。
 * `GET /projects` 原先**每次请求**都同步读+parse 一遍这 108MB，实测冷 4.2s / 热 2.0s，
 * 直接把宿主事件循环占住。
 *
 * 失效判据 = **逐文件 `name + size + mtimeMs` 签名**，实测取一次签名约 3.9ms
 * （`readdirSync` 1.2ms + 460 次 `statSync` 2.7ms），相对读内容的 2051ms 是 525×。
 *
 * 判据的边界（**环境依赖，不要当成保证**）：
 *   - 宿主自己写会话投影时，`size` 或 `mtime` 必有一个变（本机 APFS 实测 `mtimeMs`
 *     有亚毫秒精度，同名同大小的原地改写也能察觉）→ 日常路径都安全；
 *   - **已知失效形态**：`(name, size, mtimeMs)` 三元组被精确复原时察觉不到 ——
 *     从备份/快照还原、`rsync --times`、`tar -x`、`git checkout` 这类保留 mtime 的写回；
 *     mtime 粒度只到秒的文件系统（部分 SMB/HFS+）会把窗口放大到 1 秒。
 *     这两种都**不是本目录的正常写入方式**（写入方就是宿主自己），故按可接受风险收下。
 *     （将来若要堵上：`utimes` 改不了 `ctime`，把 ctime 纳入签名即可。）
 *
 * 只对**进程内**有意义：多进程共享同一 `DSH_HOME` 时，另一进程写出的文件表现为
 * 本进程下一次取签名时被发现（`DSH_HOME` 的写入方本就是宿主自己）。
 */
const dirCache = new Map()
/** 同一目录的异步重建「在飞」时，并发调用共享同一个 Promise（避免两次整目录读同时开工）。 */
const inflightCache = new Map()

/** 取 metadata 的批大小：批间让出事件循环，长目录不会攒出一段长任务。 */
const STAT_BATCH = 64
/** 读内容 + parse 的批大小：单个投影缓存约 235KB，一批 4 个实测仅几毫秒，远低于 250ms 的阻塞预算。 */
const READ_BATCH = 4

/** 让出事件循环一拍：宿主是单线程，同步长任务期间连一个 HTTP 请求都排不进去。 */
const yieldToLoop = () => new Promise((resolve) => setImmediate(resolve))

/**
 * 目录签名（**异步版：请求路径用这个**）：只做 metadata，不读文件内容。
 * 目录不可读 → `null`（调用方当空处理）。
 *
 * 判据与同步版 `dirSignature` **逐字符一致**（`name + size + mtimeMs` 拼串），
 * 所以两个实现共享同一个 `dirCache`，不会分裂出第二套失效语义。
 * @param {string} dir
 */
export async function dirSignatureAsync(dir) {
  let names
  try {
    names = (await readdir(dir)).filter((n) => n.endsWith('.json')).sort()
  } catch {
    return null
  }
  let signature = ''
  for (let i = 0; i < names.length; i += STAT_BATCH) {
    const slice = names.slice(i, i + STAT_BATCH)
    const stats = await Promise.all(
      slice.map(async (name) => {
        try {
          return [name, await stat(join(dir, name))]
        } catch {
          return [name, null] // 刚被删掉：这次签名里不算它，下次就不会命中
        }
      }),
    )
    for (const [name, st] of stats) {
      if (!st) continue
      signature += `${name}\u0000${st.size}\u0000${st.mtimeMs}\n`
    }
    if (i + STAT_BATCH < names.length) await yieldToLoop()
  }
  return { names, signature, count: names.length }
}

/**
 * 按目录签名缓存一次「读整个目录」的结果（异步版）。
 * 同一目录的并发调用共享在飞的重建，不会各自把整个目录重读一遍。
 * @param {string} dir
 * @param {(names: string[]) => Promise<unknown>} build 只在签名变化时调用
 */
async function memoByDirAsync(dir, build) {
  const running = inflightCache.get(dir)
  if (running) return running
  const task = (async () => {
    const current = await dirSignatureAsync(dir)
    if (current === null) return build([])
    const hit = dirCache.get(dir)
    if (hit && hit.signature === current.signature) return hit.value
    const value = await build(current.names)
    // 只留最近若干目录，避免长期驻留出无界增长（本机实际只会有寥寥几个）
    if (dirCache.size > 16) dirCache.clear()
    dirCache.set(dir, { signature: current.signature, value })
    return value
  })()
  inflightCache.set(dir, task)
  try {
    return await task
  } finally {
    if (inflightCache.get(dir) === task) inflightCache.delete(dir)
  }
}

/**
 * 读一个目录里的全部投影缓存（异步版）：**读内容也分批**。
 *
 * 逐文件 `JSON.parse` 是纯 CPU，把 196MB 一次 parse 完实测 2.3s —— 这才是钉死
 * 事件循环的那一段，所以只把 fs 换成 promises 并不够，必须在批间 `yieldToLoop()`。
 * @param {string} dir
 * @param {string[]} names
 */
async function readCachesAsync(dir, names) {
  const out = []
  for (let i = 0; i < names.length; i += READ_BATCH) {
    const slice = names.slice(i, i + READ_BATCH)
    const docs = await Promise.all(
      slice.map(async (name) => {
        try {
          return [name, JSON.parse(await readFile(join(dir, name), 'utf8'))]
        } catch {
          return [name, null] // 读不到 / 半截 JSON：与同步版同一处理，跳过该文件
        }
      }),
    )
    for (const [name, doc] of docs) {
      const identity = doc?.record?.identity
      const cwd = identity?.cwd
      if (!cwd) continue
      out.push({
        sessionId: name.replace(/\.json$/, ''),
        cwd,
        createdAt: identity.createdAt ?? null,
        title: doc?.record?.rows?.title?.val ?? null,
      })
    }
    if (i + READ_BATCH < names.length) await yieldToLoop()
  }
  return out
}

/**
 * 同步版目录签名 —— **已废弃，只为尚未迁移的调用方 / 既有测试保留**。
 * 新代码一律用 `dirSignatureAsync`；返回值形状与判据两者相同。
 * @deprecated 用 `dirSignatureAsync`。
 * @param {string} dir
 */
export function dirSignature(dir) {
  let names
  try {
    names = readdirSync(dir).filter((n) => n.endsWith('.json')).sort()
  } catch {
    return null
  }
  let signature = ''
  for (const name of names) {
    let meta
    try {
      meta = statSync(join(dir, name))
    } catch {
      continue // 刚被删掉：这次签名里不算它，下次就不会命中
    }
    signature += `${name}\u0000${meta.size}\u0000${meta.mtimeMs}\n`
  }
  return { names, signature, count: names.length }
}

/**
 * 同步版目录缓存 —— **已废弃，只为尚未迁移的调用方 / 既有测试保留**。
 * @deprecated 用 `memoByDirAsync` 的异步读链。
 * @param {string} dir
 * @param {(names: string[]) => unknown} build 只在签名变化时调用
 */
function memoByDir(dir, build) {
  const current = dirSignature(dir)
  if (current === null) return build([])
  const hit = dirCache.get(dir)
  if (hit && hit.signature === current.signature) return hit.value
  const value = build(current.names)
  // 只留最近若干目录，避免长期驻留出无界增长（本机实际只会有寥寥几个）
  if (dirCache.size > 16) dirCache.clear()
  dirCache.set(dir, { signature: current.signature, value })
  return value
}

/** 测试用：丢掉目录缓存（真实调用方不需要）。 */
export function resetWorkspaceCaches() {
  dirCache.clear()
  inflightCache.clear()
}

/** 宿主项目注册表（读不到就返回空数组，绝不抛）。 */
export function readWorkspaceRegistry(env = process.env) {
  const file = join(dshHome(env), 'storages', 'workspace.json')
  if (!existsSync(file)) return []
  const doc = readJson(file)
  const table = doc?.tables?.workspaces
  if (!table || typeof table !== 'object') return []
  const out = []
  for (const [key, record] of Object.entries(table)) {
    const path = record?.path
    if (!path) continue
    out.push({
      id: projectIdFromCwd(path),
      name: record.title ?? basename(path),
      root: path,
      remote: null,
      sessionIds: Array.isArray(record.sessionIds) ? record.sessionIds : [],
      createdAt: record.createdAt ?? null,
      updatedAt: record.updatedAt ?? null,
      source: 'workspace-registry',
      key,
    })
  }
  out.sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')))
  return out
}

/**
 * 会话投影缓存（**异步版，GET /projects 这类请求路径用这个**）：`[{ sessionId, cwd, createdAt, title }]`。
 *
 * 返回结构、去重/切片语义与同步版 `readProjectCaches` **完全一致**（同一 `limit` 切片，
 * 同一 `dirCache` 失效判据）；区别只有一处：读目录与 parse 都分批并让出事件循环，
 * 所以 196MB 的冷读不再把宿主单线程占住 2.3s。
 *
 * 调用方必须 `await`（否则拿到的是 Promise，`slice/length` 都会失效）。
 */
export async function readProjectCachesAsync(env = process.env, { limit = 600 } = {}) {
  const dir = join(dshHome(env), 'storages', 'session_projcache', 'sessions')
  const all = await memoByDirAsync(dir, (names) => readCachesAsync(dir, names))
  return Array.isArray(all) ? all.slice(0, limit) : []
}

/**
 * 会话投影缓存（同步版）—— **已废弃，只为尚未迁移的调用方 / 既有测试保留**。
 *
 * 它阻塞宿主事件循环（实测冷读 2097 文件 / 196MB = 2335ms，`GET /projects` 线上 3.02s，
 * 同期别的请求全部排队）。新代码一律用 `readProjectCachesAsync`。
 * @deprecated 用 `readProjectCachesAsync`。
 */
export function readProjectCaches(env = process.env, { limit = 600 } = {}) {
  const dir = join(dshHome(env), 'storages', 'session_projcache', 'sessions')
  if (!existsSync(dir)) return []
  const all = memoByDir(dir, (names) => {
    const out = []
    for (const name of names) {
      const doc = readJson(join(dir, name))
      const identity = doc?.record?.identity
      const cwd = identity?.cwd
      if (!cwd) continue
      out.push({
        sessionId: name.replace(/\.json$/, ''),
        cwd,
        createdAt: identity.createdAt ?? null,
        title: doc?.record?.rows?.title?.val ?? null,
      })
    }
    return out
  })
  return Array.isArray(all) ? all.slice(0, limit) : []
}

/** 去重后的项目候选（供下拉/工具面用）。 */
export function projectCandidatesFrom(registry, caches, { limit = 80 } = {}) {
  const seen = new Map()
  for (const p of registry) {
    if (!seen.has(p.id)) seen.set(p.id, p)
  }
  for (const c of caches) {
    const id = projectIdFromCwd(c.cwd)
    if (!seen.has(id)) seen.set(id, { id, name: basename(c.cwd) || id, root: c.cwd, remote: null, source: 'session-cache' })
  }
  return [...seen.values()].slice(0, limit)
}
