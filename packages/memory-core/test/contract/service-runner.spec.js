/**
 * 模型服务运行器的判据测试。
 *
 * ## 这条测试要钉住什么
 *
 * 规范把"必须/不得"当条文。运行器的每一条硬语义都对应一个**可失败的断言**，
 * 而不是一句"看起来对"：
 *
 * | 判据 | 规范依据 | 这里怎么证 |
 * |---|---|---|
 * | 自管历史、调用间无残留 | §4.2 / P2 | 两次 run 的 `messages` 是不同引用，第二次只有 1 条、且不含第一次的 prompt |
 * | 路由：有则带、无则不带 | §4.3 | 直接断言请求对象的键集合 |
 * | 并发上限 | §5.3 | 第 3 个流在第 1 个结束前不启动；峰值并发 == 2 |
 * | 不自动重试 | §5.2 | 失败后上游只被调用 1 次，返回带 `retryOn` |
 * | 四类失败 | §5.2 | quota/interrupted/unparsable/unknown 各造一次 |
 * | drain 超时不抛、不杀 | §5.1 | 超时返回 ok:false，随后原调用仍能成功完成 |
 * | stats 诚实 | §5.2 | pendingRetries 随重试成功而下降，不是累计值 |
 *
 * @module test/contract/service-runner.spec
 */

import { test, describe } from 'node:test'
import assert from 'node:assert/strict'

import { SERVICE_NAMES, createServiceRunner } from '../../src/services/runner.js'

// ══════════════════════════════════════════════════════════════════════
// 测试用的小工具
// ══════════════════════════════════════════════════════════════════════

/**
 * 一个假 llm：记录每次收到的请求，并按 handler 产出流。
 *
 * @param {(request: object, signal: AbortSignal | undefined, call: number) => AsyncIterable<object>} handler
 */
function fakeLlm(handler) {
  /** @type {object[]} */
  const requests = []
  let calls = 0
  return {
    requests,
    get calls() {
      return calls
    },
    stream(request, signal) {
      calls += 1
      requests.push(request)
      return handler(request, signal, calls)
    },
  }
}

/**
 * 产出一段正常正文的流。
 *
 * @param {...string} parts
 */
function textStream(...parts) {
  return (async function* () {
    for (const text of parts) yield { type: 'text-delta', text }
    yield { type: 'finish', reason: 'stop' }
  })()
}

/**
 * 一迭代就抛错的流（模拟上游失败）。
 *
 * @param {string} message
 * @param {string} [name]
 */
function failStream(message, name) {
  return (async function* () {
    const error = new Error(message)
    if (name !== undefined) error.name = name
    throw error
  })()
}

/** 一个可手动 resolve 的承诺。 */
function deferred() {
  /** @type {(value?: unknown) => void} */
  let resolve = () => {}
  const promise = new Promise((res) => {
    resolve = /** @type {any} */ (res)
  })
  return { promise, resolve }
}

/**
 * 轮询等待某个条件成立，超时则让测试失败（而不是永远挂住）。
 *
 * @param {() => boolean} predicate
 * @param {{ label?: string, timeout?: number }} [options]
 */
async function until(predicate, { label = '条件', timeout = 2000 } = {}) {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > timeout) throw new Error(`等待超时：${label}`)
    await new Promise((resolve) => setTimeout(resolve, 1))
  }
}

/** 当前事件循环空转几轮。 */
async function flush() {
  await new Promise((resolve) => setTimeout(resolve, 0))
}

// ══════════════════════════════════════════════════════════════════════
// SERVICE_NAMES
// ══════════════════════════════════════════════════════════════════════

describe('SERVICE_NAMES：七个服务的唯一权威表', () => {
  test('恰好七个、顺序与规范 §4.1 一致', () => {
    assert.deepEqual([...SERVICE_NAMES], [
      'extract',
      'summary',
      'skill-curate',
      'skill-optimize',
      'retrieve',
      'review',
      'finish',
    ])
  })

  test('冻结，防运行期被改写', () => {
    assert.equal(Object.isFrozen(SERVICE_NAMES), true)
  })
})

// ══════════════════════════════════════════════════════════════════════
// 判据 1：自管历史 —— 每次调用独立 messages
// ══════════════════════════════════════════════════════════════════════

describe('判据 1：每次 run 用独立的 messages，调用之间无残留（§4.2 / P2）', () => {
  test('请求形状是单条 user + 单段 text', async () => {
    const llm = fakeLlm(() => textStream('好'))
    const runner = createServiceRunner({ llm })
    await runner.run({ service: 'extract', prompt: '把这条记下来' })
    assert.deepEqual(llm.requests[0].messages, [
      { role: 'user', content: [{ type: 'text', text: '把这条记下来' }] },
    ])
  })

  test('两次调用之间不共享数组、不残留上一轮内容', async () => {
    const llm = fakeLlm(() => textStream('结果'))
    const runner = createServiceRunner({ llm })

    await runner.run({ service: 'extract', prompt: '第一条' })
    // 第一次请求的快照，第二次跑完后必须原封不动（证明没人往里追加）。
    const snapshotOfFirst = JSON.parse(JSON.stringify(llm.requests[0].messages))

    await runner.run({ service: 'summary', prompt: '第二条' })

    const [first, second] = llm.requests
    assert.notEqual(first, second, '两次请求必须是不同的对象')
    assert.notEqual(first.messages, second.messages, '两次请求的 messages 必须是不同的数组')
    assert.equal(second.messages.length, 1, '第二次调用不得携带任何历史轮次')
    assert.equal(second.messages[0].content[0].text, '第二条')
    assert.equal(JSON.stringify(second).includes('第一条'), false, '第二次请求里不得出现第一次的 prompt')
    assert.deepEqual(first.messages, snapshotOfFirst, '第一次的 messages 在第二次调用后不得被改写')
  })

  test('同一 prompt 连续跑两次，仍是两个不同的 messages 引用', async () => {
    const llm = fakeLlm(() => textStream('x'))
    const runner = createServiceRunner({ llm })
    await runner.run({ service: 'review', prompt: '同一个' })
    await runner.run({ service: 'review', prompt: '同一个' })
    assert.notEqual(llm.requests[0].messages, llm.requests[1].messages)
  })
})

// ══════════════════════════════════════════════════════════════════════
// 判据 2：路由
// ══════════════════════════════════════════════════════════════════════

describe('判据 2：路由 —— 有则带 provider/model，无则不得带（§4.3）', () => {
  test('无路由：请求只有 messages，不含 provider/model', async () => {
    const llm = fakeLlm(() => textStream('x'))
    const runner = createServiceRunner({ llm })
    await runner.run({ service: 'retrieve', prompt: 'p' })

    const request = llm.requests[0]
    assert.deepEqual(Object.keys(request).sort(), ['messages'])
    assert.equal('provider' in request, false)
    assert.equal('model' in request, false)
  })

  test('有路由：请求恰好含 provider、model、messages 三项', async () => {
    const llm = fakeLlm(() => textStream('x'))
    const runner = createServiceRunner({
      llm,
      routes: { extract: { provider: 'deepseek', model: 'chat-pro' } },
    })
    await runner.run({ service: 'extract', prompt: 'p' })

    const request = llm.requests[0]
    assert.deepEqual(Object.keys(request).sort(), ['messages', 'model', 'provider'])
    assert.equal(request.provider, 'deepseek')
    assert.equal(request.model, 'chat-pro')
    assert.deepEqual(request.messages, [{ role: 'user', content: [{ type: 'text', text: 'p' }] }])
  })

  test('只给某个服务配路由，其它服务仍复用会话路由', async () => {
    const llm = fakeLlm(() => textStream('x'))
    const runner = createServiceRunner({
      llm,
      routes: { extract: { provider: 'p', model: 'm' } },
    })
    await runner.run({ service: 'extract', prompt: 'a' })
    await runner.run({ service: 'summary', prompt: 'b' })

    assert.equal(llm.requests[0].provider, 'p')
    assert.equal('provider' in llm.requests[1], false)
  })

  test('setRoute：运行期改路由，传 null 退回复用', async () => {
    const llm = fakeLlm(() => textStream('x'))
    const runner = createServiceRunner({ llm })

    runner.setRoute('review', { provider: 'a', model: 'a1' })
    await runner.run({ service: 'review', prompt: '1' })
    assert.equal(llm.requests[0].provider, 'a')

    runner.setRoute('review', { provider: 'b', model: 'b1' })
    await runner.run({ service: 'review', prompt: '2' })
    assert.equal(llm.requests[1].provider, 'b')

    runner.setRoute('review', null)
    await runner.run({ service: 'review', prompt: '3' })
    assert.equal('provider' in llm.requests[2], false)
  })

  test('非法路由形状被拒绝（不静默接受半条路由）', () => {
    const runner = createServiceRunner({ llm: fakeLlm(() => textStream('x')) })
    assert.throws(() => runner.setRoute('extract', { provider: 'only-provider' }), TypeError)
    assert.throws(() => runner.setRoute('extract', { provider: '', model: 'm' }), TypeError)
  })
})

// ══════════════════════════════════════════════════════════════════════
// 判据 3：并发上限
// ══════════════════════════════════════════════════════════════════════

describe('判据 3：并发不超过上限，第 3 个在第 1 个结束前不启动（§5.3）', () => {
  test('concurrency=2：第 3 个请求排队，直到第 1 个结束', async () => {
    /** @type {Array<{ promise: Promise<unknown>, resolve: (v?: unknown) => void }>} */
    const gates = []
    let active = 0
    let maxActive = 0

    const llm = {
      stream() {
        const gate = deferred()
        gates.push(gate)
        active += 1
        maxActive = Math.max(maxActive, active)
        return (async function* () {
          yield { type: 'text-delta', text: 'ok' }
          await gate.promise
          active -= 1
        })()
      },
    }

    const runner = createServiceRunner({ llm, concurrency: 2 })
    const p1 = runner.run({ service: 'extract', prompt: '1' })
    const p2 = runner.run({ service: 'extract', prompt: '2' })
    const p3 = runner.run({ service: 'extract', prompt: '3' })

    // 前两个占满 2 个名额。
    await until(() => gates.length === 2, { label: '前两个流已启动' })
    await flush()
    assert.equal(gates.length, 2, '第 3 个流在第 1 个结束前不得启动')
    assert.equal(runner.stats().inFlight, 2)
    assert.equal(runner.stats().completed, 0)

    // 放行第一个，第三个应立刻补位。
    gates[0].resolve()
    await p1
    await until(() => gates.length === 3, { label: '第 3 个在第 1 个结束后启动' })
    assert.equal(runner.stats().inFlight, 2, '补位后仍是 2 个在跑（第 2、3 个）')

    gates[1].resolve()
    gates[2].resolve()
    const results = await Promise.all([p1, p2, p3])
    for (const result of results) assert.deepEqual(result, { ok: true, text: 'ok' })
    assert.equal(maxActive, 2, '观测到的峰值并发必须等于上限')
  })

  test('concurrency=1：严格串行', async () => {
    const order = []
    let active = 0
    let maxActive = 0
    const llm = {
      stream() {
        active += 1
        maxActive = Math.max(maxActive, active)
        return (async function* () {
          order.push('start')
          yield { type: 'text-delta', text: 'x' }
          await new Promise((resolve) => setTimeout(resolve, 1))
          order.push('end')
          active -= 1
        })()
      },
    }
    const runner = createServiceRunner({ llm, concurrency: 1 })
    await Promise.all([
      runner.run({ service: 'extract', prompt: '1' }),
      runner.run({ service: 'extract', prompt: '2' }),
      runner.run({ service: 'extract', prompt: '3' }),
    ])
    assert.equal(maxActive, 1)
    // 串行时 start/end 必须严格交错。
    assert.deepEqual(order, ['start', 'end', 'start', 'end', 'start', 'end'])
  })
})

// ══════════════════════════════════════════════════════════════════════
// 判据 4：不自动重试
// ══════════════════════════════════════════════════════════════════════

describe('判据 4：run 失败不自动重试，只返回带 retryOn 的失败（§5.2）', () => {
  test('失败后上游只被调用一次，且返回 next-session-run', async () => {
    const llm = fakeLlm(() => failStream('insufficient quota: tokens 额度不足'))
    const runner = createServiceRunner({ llm })

    const result = await runner.run({ service: 'extract', prompt: 'p' })
    assert.equal(result.ok, false)
    assert.equal(result.reason, 'quota')
    assert.equal(result.retryOn, 'next-session-run')

    // 给它足够时间"如果会重试就会重试"。
    await new Promise((resolve) => setTimeout(resolve, 40))
    assert.equal(llm.calls, 1, '不得自动重试：上游只应被调用一次')
    assert.equal(runner.stats().failed, 1)
    assert.equal(runner.stats().pendingRetries, 1)
  })

  test('唯一重试入口是 retryPending，由调用方显式触发', async () => {
    let succeed = false
    const llm = fakeLlm(() => (succeed ? textStream('done') : failStream('boom')))
    const runner = createServiceRunner({ llm })

    await runner.run({ service: 'extract', prompt: 'p' })
    assert.equal(llm.calls, 1)

    // 不调用 retryPending 就不动。
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(llm.calls, 1)

    succeed = true
    const retry = await runner.retryPending()
    assert.deepEqual(retry, { retried: 1, ok: 1, failed: 0 })
    assert.equal(llm.calls, 2)
  })
})

// ══════════════════════════════════════════════════════════════════════
// 判据 5：四类失败
// ══════════════════════════════════════════════════════════════════════

describe('判据 5：四类失败分类（§5.2）', () => {
  const quotaCases = [
    { label: '英文 token', message: 'insufficient tokens remaining' },
    { label: '英文 quota', message: 'Quota exceeded for this billing window' },
    { label: '英文 insufficient', message: 'insufficient credit on account' },
    { label: '中文额度', message: '账户额度不足，请充值' },
  ]
  for (const item of quotaCases) {
    test(`quota：${item.label}`, async () => {
      const llm = fakeLlm(() => failStream(item.message))
      const runner = createServiceRunner({ llm })
      const result = await runner.run({ service: 'extract', prompt: 'p' })
      assert.equal(result.ok, false)
      assert.equal(result.reason, 'quota')
      assert.equal(result.retryOn, 'next-session-run')
    })
  }

  const interruptedCases = [
    { label: 'AbortError', message: 'the operation aborted', name: 'AbortError' },
    { label: '中文中断', message: '上游连接中断' },
    { label: 'timeout', message: 'request timeout after 30s' },
    { label: '中文超时', message: '请求超时' },
  ]
  for (const item of interruptedCases) {
    test(`interrupted：${item.label}`, async () => {
      const llm = fakeLlm(() => failStream(item.message, item.name))
      const runner = createServiceRunner({ llm })
      const result = await runner.run({ service: 'summary', prompt: 'p' })
      assert.equal(result.ok, false)
      assert.equal(result.reason, 'interrupted')
      assert.equal(result.retryOn, 'next-session-run')
    })
  }

  test('interrupted：ABORT_ERR 码优先于文案', async () => {
    const llm = fakeLlm(() =>
      (async function* () {
        const error = Object.assign(new Error('随便什么文案'), { code: 'ABORT_ERR' })
        throw error
      })(),
    )
    const runner = createServiceRunner({ llm })
    const result = await runner.run({ service: 'summary', prompt: 'p' })
    assert.equal(result.reason, 'interrupted')
  })

  test('unparsable：流只有 finish，没有 text-delta', async () => {
    const llm = fakeLlm(() =>
      (async function* () {
        yield { type: 'finish', reason: 'stop' }
      })(),
    )
    const runner = createServiceRunner({ llm })
    const result = await runner.run({ service: 'review', prompt: 'p' })
    assert.equal(result.ok, false)
    assert.equal(result.reason, 'unparsable')
    assert.equal(result.retryOn, 'next-session-run')
  })

  test('unparsable：空串 text-delta 不算有效正文', async () => {
    const llm = fakeLlm(() => textStream('', ''))
    const runner = createServiceRunner({ llm })
    const result = await runner.run({ service: 'review', prompt: 'p' })
    assert.equal(result.reason, 'unparsable')
  })

  test('unparsable：非 text-delta 的其它 chunk 一律忽略', async () => {
    const llm = fakeLlm(() =>
      (async function* () {
        yield { type: 'thinking', text: '我不该被当成正文' }
        yield { type: 'finish' }
      })(),
    )
    const runner = createServiceRunner({ llm })
    const result = await runner.run({ service: 'review', prompt: 'p' })
    assert.equal(result.reason, 'unparsable')
  })

  test('unknown：既非额度也非中断', async () => {
    const llm = fakeLlm(() => failStream('something exploded in the matrix'))
    const runner = createServiceRunner({ llm })
    const result = await runner.run({ service: 'finish', prompt: 'p' })
    assert.equal(result.ok, false)
    assert.equal(result.reason, 'unknown')
    assert.equal(result.retryOn, 'next-session-run')
  })

  test('成功路径：多个 text-delta 拼接为完整正文', async () => {
    const llm = fakeLlm(() => textStream('你', '好', '，世界'))
    const runner = createServiceRunner({ llm })
    const result = await runner.run({ service: 'extract', prompt: 'p' })
    assert.deepEqual(result, { ok: true, text: '你好，世界' })
    assert.equal(runner.stats().completed, 1)
    assert.equal(runner.stats().pendingRetries, 0)
  })
})

// ══════════════════════════════════════════════════════════════════════
// 判据 6：drain 收尾窗口
// ══════════════════════════════════════════════════════════════════════

describe('判据 6：drain 收尾窗口（§5.1）', () => {
  test('没有在跑的调用：立即 ok', async () => {
    const runner = createServiceRunner({ llm: fakeLlm(() => textStream('x')) })
    const result = await runner.drain({ timeoutMs: 50 })
    assert.deepEqual(result, { ok: true, pending: 0 })
  })

  test('等在跑的调用归零后返回 ok', async () => {
    const gate = deferred()
    const llm = {
      stream() {
        return (async function* () {
          yield { type: 'text-delta', text: 'x' }
          await gate.promise
        })()
      },
    }
    const runner = createServiceRunner({ llm })
    const running = runner.run({ service: 'extract', prompt: 'p' })
    await until(() => runner.stats().inFlight === 1, { label: '调用已启动' })

    const draining = runner.drain({ timeoutMs: 1000 })
    gate.resolve()
    const result = await draining
    assert.deepEqual(result, { ok: true, pending: 0 })
    assert.equal((await running).ok, true)
  })

  test('超时返回 ok:false、pending>0，且不杀掉在跑的调用', async () => {
    const gate = deferred()
    let finished = false
    const llm = {
      stream() {
        return (async function* () {
          yield { type: 'text-delta', text: 'x' }
          await gate.promise
          finished = true
        })()
      },
    }
    const runner = createServiceRunner({ llm })
    const running = runner.run({ service: 'extract', prompt: 'p' })
    await until(() => runner.stats().inFlight === 1, { label: '调用已启动' })

    const drainResult = await runner.drain({ timeoutMs: 10 })
    assert.equal(drainResult.ok, false)
    assert.equal(drainResult.pending, 1)
    assert.equal(finished, false, 'drain 不得杀掉在跑的调用')
    assert.equal(runner.stats().inFlight, 1, '超时后调用仍在跑')

    // 放行后原调用仍应成功——证明它只是"等不到"，不是"被打断"。
    gate.resolve()
    const result = await running
    assert.deepEqual(result, { ok: true, text: 'x' })
    assert.equal(finished, true)
  })
})

// ══════════════════════════════════════════════════════════════════════
// 判据 7：stats 诚实 + retryPending 语义
// ══════════════════════════════════════════════════════════════════════

describe('判据 7：stats 数字诚实，pendingRetries 是当前值不是累计（§5.2）', () => {
  test('三条失败 → pendingRetries=3；重试成功 → 降回 0', async () => {
    let succeed = false
    const llm = fakeLlm(() => (succeed ? textStream('ok') : failStream('boom')))
    const runner = createServiceRunner({ llm })

    await runner.run({ service: 'extract', prompt: 'a' })
    await runner.run({ service: 'extract', prompt: 'b' })
    await runner.run({ service: 'extract', prompt: 'c' })
    assert.equal(runner.stats().pendingRetries, 3)
    assert.equal(runner.stats().failed, 3)

    succeed = true
    const retry = await runner.retryPending()
    assert.deepEqual(retry, { retried: 3, ok: 3, failed: 0 })
    assert.equal(runner.stats().pendingRetries, 0, '重试成功后待重试数必须下降')
    assert.equal(runner.stats().completed, 3)
  })

  test('重试仍失败的任务留在待重试表，待下次会话再试', async () => {
    let succeed = false
    const llm = fakeLlm(() => (succeed ? textStream('ok') : failStream('boom')))
    const runner = createServiceRunner({ llm })

    await runner.run({ service: 'extract', prompt: 'x' })
    assert.equal(runner.stats().pendingRetries, 1)

    const firstRetry = await runner.retryPending()
    assert.deepEqual(firstRetry, { retried: 1, ok: 0, failed: 1 })
    assert.equal(runner.stats().pendingRetries, 1, '失败的重试不得从待重试表消失')

    succeed = true
    const secondRetry = await runner.retryPending()
    assert.deepEqual(secondRetry, { retried: 1, ok: 1, failed: 0 })
    assert.equal(runner.stats().pendingRetries, 0)
  })

  test('没有待重试时 retryPending 返回零值，不触发任何上游调用', async () => {
    const llm = fakeLlm(() => textStream('x'))
    const runner = createServiceRunner({ llm })
    const result = await runner.retryPending()
    assert.deepEqual(result, { retried: 0, ok: 0, failed: 0 })
    assert.equal(llm.calls, 0)
  })

  test('inFlight 反映真实在跑数，完成/失败分开计', async () => {
    const gate = deferred()
    const llm = {
      stream() {
        return (async function* () {
          yield { type: 'text-delta', text: 'x' }
          await gate.promise
        })()
      },
    }
    const runner = createServiceRunner({ llm, concurrency: 1 })
    const running = runner.run({ service: 'extract', prompt: 'p' })
    await until(() => runner.stats().inFlight === 1)
    assert.equal(runner.stats().completed, 0)
    assert.equal(runner.stats().failed, 0)
    gate.resolve()
    await running
    assert.equal(runner.stats().inFlight, 0)
    assert.equal(runner.stats().completed, 1)
  })
})

// ══════════════════════════════════════════════════════════════════════
// 其它契约面：signal / 日志 / 入参校验
// ══════════════════════════════════════════════════════════════════════

describe('契约面：signal、日志注入、入参校验', () => {
  test('signal 作为第二个参数交给 llm.stream', async () => {
    const controller = new AbortController()
    const seen = []
    const llm = {
      stream(_request, signal) {
        seen.push(signal)
        return textStream('ok')
      },
    }
    const runner = createServiceRunner({ llm })
    await runner.run({ service: 'extract', prompt: 'p', signal: controller.signal })
    assert.equal(seen[0], controller.signal)
  })

  test('已中止的 signal：直接归为 interrupted，不浪费一次上游调用', async () => {
    const controller = new AbortController()
    controller.abort()
    const llm = fakeLlm(() => textStream('不该被调用'))
    const runner = createServiceRunner({ llm })
    const result = await runner.run({ service: 'extract', prompt: 'p', signal: controller.signal })
    assert.equal(result.ok, false)
    assert.equal(result.reason, 'interrupted')
    assert.equal(llm.calls, 0)
  })

  test('失败会写一条 warn 日志，但不影响返回值', async () => {
    const logs = []
    const llm = fakeLlm(() => failStream('boom'))
    const runner = createServiceRunner({ llm, log: { warn: (message) => logs.push(message) } })
    const result = await runner.run({ service: 'extract', prompt: 'p' })
    assert.equal(result.ok, false)
    assert.equal(logs.length, 1)
    assert.match(logs[0], /unknown/)
  })

  test('日志出口抛错不得影响主流程', async () => {
    const llm = fakeLlm(() => failStream('boom'))
    const runner = createServiceRunner({
      llm,
      log: {
        warn: () => {
          throw new Error('logger is down')
        },
      },
    })
    const result = await runner.run({ service: 'extract', prompt: 'p' })
    assert.equal(result.ok, false)
    assert.equal(result.reason, 'unknown')
  })

  test('now 注入：时刻源抛错也不影响运行', async () => {
    const llm = fakeLlm(() => failStream('boom'))
    const runner = createServiceRunner({
      llm,
      now: () => {
        throw new Error('clock is broken')
      },
    })
    const result = await runner.run({ service: 'extract', prompt: 'p' })
    assert.equal(result.ok, false)
    assert.equal(runner.stats().pendingRetries, 1)
  })

  test('未知服务名抛 TypeError（不做静默新服务）', async () => {
    const runner = createServiceRunner({ llm: fakeLlm(() => textStream('x')) })
    await assert.rejects(() => runner.run({ service: 'not-a-service', prompt: 'p' }), TypeError)
    assert.throws(() => runner.setRoute('not-a-service', { provider: 'p', model: 'm' }), TypeError)
  })

  test('prompt 必须是非空字符串', async () => {
    const runner = createServiceRunner({ llm: fakeLlm(() => textStream('x')) })
    await assert.rejects(() => runner.run({ service: 'extract', prompt: '' }), TypeError)
    await assert.rejects(() => runner.run({ service: 'extract', prompt: '   ' }), TypeError)
    await assert.rejects(() => runner.run({ service: 'extract' }), TypeError)
  })

  test('createServiceRunner 拒绝没有 stream 的 llm', () => {
    assert.throws(() => createServiceRunner({ llm: {} }), TypeError)
    assert.throws(() => createServiceRunner({}), TypeError)
  })
})
