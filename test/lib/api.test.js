/**
 * lib/api.js 的慢请求观测点（本次新增的唯一观测改动）。
 *
 * 判据：请求耗时超过阈值时**只打一行日志**（method / path / 耗时 / 事件循环 lag），
 *      响应体一个字节都不变；低于阈值不写。这样下次复现「15s 请求超时」能直接钉死是哪个请求。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { eventLoopLagMs } from '../../lib/api.js'
import { captureApi, callApi } from '../helpers.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('慢请求：> 阈值时打一行日志（含 method/path/耗时/lag），响应体不变', async () => {
  const lines = []
  const stub = {
    async scanCode() {
      await sleep(40)
      return { ok: true, sinceDays: 365, results: [] }
    },
  }
  const api = captureApi(stub, { slowRequestMs: 10, log: (line) => lines.push(line) })

  const before = Date.now()
  const res = await callApi(api.spec.handler, {
    method: 'POST',
    url: '/project-hub/api/code/scan',
    body: { sinceDays: 365 },
  })
  const elapsed = Date.now() - before

  assert.equal(res.statusCode, 200)
  assert.deepEqual(res.json, { ok: true, sinceDays: 365, results: [] }, '响应体必须与没有观测点时完全一致')
  assert.equal(lines.length, 1, '慢请求只打一行')
  assert.match(lines[0], /POST/)
  assert.match(lines[0], /\/code\/scan/)
  assert.match(lines[0], /慢请求 POST \/code\/scan \d+ms/, '日志要带 method/path/耗时')
  assert.match(lines[0], /事件循环 lag \d+ms/, '日志要带当前 loop lag')
  assert.ok(elapsed >= 40)
})

test('快请求：低于阈值不写日志（默认 1000ms，这里用注入阈值验证行为）', async () => {
  const lines = []
  const stub = {
    status() {
      return { ok: true, counts: { requirements: 0 } }
    },
  }
  const api = captureApi(stub, { slowRequestMs: 500, log: (line) => lines.push(line) })
  const res = await callApi(api.spec.handler, { method: 'GET', url: '/project-hub/api/status' })
  assert.equal(res.statusCode, 200)
  assert.deepEqual(res.json, { ok: true, counts: { requirements: 0 } })
  assert.equal(lines.length, 0, '快请求不该刷日志')
})

test('404 / 抛错路径同样受观测点保护：不改状态码与响应体', async () => {
  const lines = []
  const api = captureApi({}, { slowRequestMs: 0, log: (line) => lines.push(line) })
  const missing = await callApi(api.spec.handler, { method: 'GET', url: '/project-hub/api/nope' })
  assert.equal(missing.statusCode, 404)
  assert.equal(missing.json.ok, false)
  assert.match(missing.json.error, /未知路由/)
  assert.ok(lines.length >= 1, '刚超过阈值（0ms）就会记一行，但响应不变')
})

test('eventLoopLagMs：始终返回非负整数（没有采样也不炸）', () => {
  const lag = eventLoopLagMs()
  assert.equal(typeof lag, 'number')
  assert.ok(Number.isInteger(lag))
  assert.ok(lag >= 0)
})
test('GET /projects：路由必须 await 候选项目（异步 store 的 Promise 不能漏进 JSON）', async () => {
  let called = 0
  const stub = {
    listProjects: () => [],
    async candidateProjects() {
      called += 1
      await sleep(5)
      return [{ id: 'demo', name: 'demo', root: '/w/demo', source: 'db' }]
    },
  }
  const api = captureApi(stub, {})
  const res = await callApi(api.spec.handler, { method: 'GET', url: '/project-hub/api/projects' })
  assert.equal(res.statusCode, 200)
  assert.equal(called, 1, '必须真的走 store.candidateProjects')
  assert.deepEqual(res.json.candidates, [{ id: 'demo', name: 'demo', root: '/w/demo', source: 'db' }], 'candidateProjects 必须被 await，漏掉会是 {}')
  assert.deepEqual(res.json.projects, [])
})
