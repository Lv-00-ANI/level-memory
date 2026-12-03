/**
 * 会话生命周期判定测试（规范 §5 / §15.1 V4）。
 *
 * ## 这个文件要钉住什么
 *
 * 生命周期判定一旦出错，后果是**静默的**：要么用户已离开系统还在花额度
 * （过期判定失效），要么重启后把刚恢复的会话当成已停止（deadline 未正确
 * 清理）。两者都不报错，只体现在账单与行为里。所以这里逐条钉住判据。
 *
 * ## 为什么「不用定时器」必须是可测的
 *
 * §15.1 V4 的结论是定时器跨系统休眠没有可靠性承诺。若判据落在定时器上，
 * 测试只能靠「等」，既慢又不确定。这里改用**注入时钟 + 手动推进**：把 `now`
 * 推过 deadline，判定立刻应翻转。测试因此是确定性的，也顺带证明模块没有
 * 依赖任何计时器（静态扫描可执行代码，见下）。
 *
 * ## 时钟契约（主契约 = ISO 8601 字符串）
 *
 * 本项目统一约定 `now()` 返回 `new Date().toISOString()`（见
 * `memory-core/src/docs/store.js`）。本测试先前只用数字时钟，等于「自定契约
 * 自我验证」，接线才会炸。故 {@link isoClock} 覆盖主契约（含端到端、过期、
 * 重启、非法字符串四种情形），{@link fakeClock} 的数字毫秒仅作兼容性覆盖。
 *
 * @module test/host/lifecycle.spec
 */

import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import { createLifecycle, IDLE_WINDOW_MS, FINISH_TASKS } from '../../src/host/lifecycle.js'

/** 固定起点，避免任何真实时间进入测试。 */
const T0 = Date.parse('2026-10-28T10:00:00.000Z')

/** 所有可选任务类别（与接口声明一致）。 */
const ALL_KINDS = [
  'extract',
  'summary',
  'skill-curate',
  'skill-optimize',
  'retrieve',
  'review',
  'finish',
]

/**
 * 可控时钟（数字毫秒）——**兼容性**覆盖用。主契约见 {@link isoClock}。
 * @param {number} [start]
 */
function fakeClock(start = T0) {
  let t = start
  return {
    now: () => t,
    /** @param {number} ms */
    advance: (ms) => {
      t += ms
    },
    /** @param {number} value */
    set: (value) => {
      t = value
    },
  }
}

/**
 * 可控时钟（**ISO 8601 字符串**）——本模块的主契约，也与本项目其余模块一致
 * （`memory-core/src/docs/store.js` 的 `now` 即返回 ISO 字符串）。内部仍用数字
 * 记录，`now()` 每次返回对应的 ISO 字符串。
 * @param {number} [start]
 */
function isoClock(start = T0) {
  let t = start
  return {
    now: () => new Date(t).toISOString(),
    /** @param {number} ms */
    advance: (ms) => {
      t += ms
    },
    /** @param {number} value */
    set: (value) => {
      t = value
    },
  }
}

/**
 * 内存持久化端口，模拟调用方注入的 store。
 * @param {{ deadline?: string } | undefined} [initial]
 */
function memoryStore(initial) {
  let persisted = initial
  /** @type {{ deadline?: string }[]} */
  const saves = []
  return {
    load: () => persisted,
    save: (state) => {
      persisted = state
      saves.push(state)
    },
    saves,
    current: () => persisted,
  }
}

/** 用给定时钟建一个生命周期实例。 */
function make(opts = {}) {
  const clock = opts.clock ?? fakeClock()
  const store = opts.store ?? memoryStore()
  return {
    clock,
    store,
    life: createLifecycle({ now: clock.now, store, ...opts.extra }),
  }
}

// ---------------------------------------------------------------------------
// 导出与入参校验
// ---------------------------------------------------------------------------

describe('lifecycle: 导出与入参校验', () => {
  test('IDLE_WINDOW_MS 为 5 分钟', () => {
    assert.equal(IDLE_WINDOW_MS, 5 * 60 * 1000)
    assert.equal(IDLE_WINDOW_MS, 300000)
  })

  test('未注入 now 必须报错（不允许默认真实时钟）', () => {
    assert.throws(
      () => createLifecycle({ store: memoryStore() }),
      (error) => error instanceof TypeError && /now/.test(error.message),
    )
  })

  test('now 不是函数也报错', () => {
    assert.throws(() => createLifecycle({ now: 123, store: memoryStore() }), TypeError)
  })

  test('缺少 store 或 store 不完整必须报错', () => {
    assert.throws(() => createLifecycle({ now: () => T0 }), TypeError)
    assert.throws(() => createLifecycle({ now: () => T0, store: {} }), TypeError)
    assert.throws(() => createLifecycle({ now: () => T0, store: { load: () => undefined } }), TypeError)
  })

  test('idleWindowMs 非正数必须报错', () => {
    assert.throws(() => createLifecycle({ now: () => T0, store: memoryStore(), idleWindowMs: 0 }), RangeError)
    assert.throws(() => createLifecycle({ now: () => T0, store: memoryStore(), idleWindowMs: -1 }), RangeError)
    assert.throws(() => createLifecycle({ now: () => T0, store: memoryStore(), idleWindowMs: NaN }), RangeError)
  })
})

// ---------------------------------------------------------------------------
// 不使用定时器（§15.1 V4 的直接判据）
// ---------------------------------------------------------------------------

describe('lifecycle: 不使用定时器', () => {
  test('可执行代码不含 setTimeout / setInterval（注释里的说明除外）', () => {
    const source = readFileSync(new URL('../../src/host/lifecycle.js', import.meta.url), 'utf8')
    // 去掉块注释与行注释，只留可执行代码，避免把「为何不用」的说明误判为使用。
    const code = source.replace(/\/\*[\s\S]*?\*\//gu, '').replace(/^[ \t]*\/\/.*$/gmu, '')
    assert.doesNotMatch(code, /\bsetTimeout\b/u)
    assert.doesNotMatch(code, /\bsetInterval\b/u)
    assert.doesNotMatch(code, /\bclearTimeout\b/u)
    assert.doesNotMatch(code, /\bclearInterval\b/u)
  })

  test('手动把时钟推过 deadline 即得正确判定——全程没有任何定时器参与', () => {
    const { life, clock } = make()
    life.onStatus('idle')
    // 到期前一毫秒：窗口仍开。
    clock.advance(IDLE_WINDOW_MS - 1)
    assert.equal(life.canStart({ kind: 'finish' }), true)
    // 推过 deadline：同一进程、未等待、无回调，判定立刻翻转。
    clock.advance(1)
    assert.equal(life.canStart({ kind: 'finish' }), false)
    assert.equal(life.state().expired, true)
  })
})

// ---------------------------------------------------------------------------
// 状态机
// ---------------------------------------------------------------------------

describe('lifecycle: 状态机', () => {
  test('无持久化记录时默认运行中：所有类别可发起', () => {
    const { life } = make()
    assert.deepEqual(life.state(), { active: true, expired: false })
    for (const kind of ALL_KINDS) {
      assert.equal(life.canStart({ kind }), true, kind)
    }
  })

  test('onStatus(running) 对所有类别放行', () => {
    const { life } = make()
    life.onStatus('idle')
    life.onStatus('running')
    assert.equal(life.state().active, true)
    assert.equal(life.state().expired, false)
    for (const kind of ALL_KINDS) {
      assert.equal(life.canStart({ kind }), true, kind)
    }
  })

  test('onStatus(idle) 记录 deadline = now() + idleWindowMs 并持久化', () => {
    const { life, store, clock } = make()
    life.onStatus('idle')
    const expected = new Date(T0 + IDLE_WINDOW_MS).toISOString()
    assert.equal(life.deadline(), expected)
    assert.equal(life.state().deadline, expected)
    assert.equal(life.state().active, false)
    assert.equal(life.state().expired, false)
    // 必须真的落盘，否则重启无从恢复。
    assert.equal(store.saves.length, 1)
    assert.equal(store.saves[0].deadline, expected)
    assert.equal(store.current().deadline, expected)
    // 时钟没动时 deadline 恒定。
    assert.equal(clock.now(), T0)
  })

  test('idle 且未过期：只允许收尾类任务', () => {
    const { life, clock } = make()
    life.onStatus('idle')
    clock.advance(IDLE_WINDOW_MS - 1)
    assert.equal(life.canStart({ kind: 'finish' }), true)
    assert.equal(life.canStart({ kind: 'review' }), true)
    assert.equal(life.canStart({ kind: 'summary' }), true)
    // 可重来者与技能类不在窗口内。
    assert.equal(life.canStart({ kind: 'extract' }), false)
    assert.equal(life.canStart({ kind: 'retrieve' }), false)
    assert.equal(life.canStart({ kind: 'skill-curate' }), false)
    assert.equal(life.canStart({ kind: 'skill-optimize' }), false)
  })

  test('到达 deadline 的边界即算过期（"满 5 分钟"不得发起）', () => {
    const { life, clock } = make()
    life.onStatus('idle')
    clock.set(T0 + IDLE_WINDOW_MS - 1)
    assert.equal(life.canStart({ kind: 'finish' }), true)
    clock.set(T0 + IDLE_WINDOW_MS)
    assert.equal(life.state().expired, true)
    assert.equal(life.canStart({ kind: 'finish' }), false)
  })

  test('idle 且已过期：任何任务都不得发起', () => {
    const { life, clock } = make()
    life.onStatus('idle')
    clock.advance(IDLE_WINDOW_MS + 60_000)
    for (const kind of ALL_KINDS) {
      assert.equal(life.canStart({ kind }), false, kind)
    }
  })

  test('onEvent 从 idle 回到 running 并清除 deadline（持久化同步反映）', () => {
    const { life, store, clock } = make()
    life.onStatus('idle')
    assert.equal(store.saves.length, 1)
    clock.advance(IDLE_WINDOW_MS + 1)
    assert.equal(life.state().expired, true)

    life.onEvent()
    assert.equal(life.state().active, true)
    assert.equal(life.state().expired, false)
    assert.equal(life.deadline(), undefined)
    // 第二次 save 必须是「无 deadline」。
    assert.equal(store.saves.length, 2)
    assert.equal(store.saves[1].deadline, undefined)
    assert.equal(store.current().deadline, undefined)
    for (const kind of ALL_KINDS) {
      assert.equal(life.canStart({ kind }), true, kind)
    }
  })

  test('运行中收到 onEvent 保持运行中（幂等，不产生错误状态）', () => {
    const { life } = make()
    life.onEvent()
    assert.equal(life.state().active, true)
    assert.equal(life.deadline(), undefined)
    assert.equal(life.canStart({ kind: 'extract' }), true)
  })

  test('未知状态值必须报错', () => {
    const { life } = make()
    assert.throws(() => life.onStatus('paused'), TypeError)
  })
})

// ---------------------------------------------------------------------------
// 收尾任务集合
// ---------------------------------------------------------------------------

describe('lifecycle: 收尾任务集合', () => {
  test('finishTasks 固定且有序：finish → review → summary', () => {
    const { life } = make()
    assert.deepEqual(life.finishTasks(), ['finish', 'review', 'summary'])
    assert.deepEqual([...FINISH_TASKS], ['finish', 'review', 'summary'])
  })

  test('集合不含 extract / retrieve / 技能类', () => {
    const { life } = make()
    const tasks = life.finishTasks()
    for (const kind of ['extract', 'retrieve', 'skill-curate', 'skill-optimize']) {
      assert.equal(tasks.includes(kind), false, kind)
    }
  })

  test('过期后收尾窗口关闭，finishTasks 为空', () => {
    const { life, clock } = make()
    life.onStatus('idle')
    clock.advance(IDLE_WINDOW_MS + 1)
    assert.deepEqual(life.finishTasks(), [])
  })

  test('finishTasks 返回副本，外部修改不影响内部常量', () => {
    const { life } = make()
    const tasks = life.finishTasks()
    tasks.push('extract')
    assert.deepEqual(life.finishTasks(), ['finish', 'review', 'summary'])
  })
})

// ---------------------------------------------------------------------------
// 进程重启后仍正确（§15.1 V4 的直接对策）
// ---------------------------------------------------------------------------

describe('lifecycle: 进程重启后仍正确', () => {
  test('重启后拿回未来 deadline：恢复为 idle 未过期，仅收尾可发起', () => {
    // 第一个进程：会话转为 idle 并持久化。
    const store = memoryStore()
    const first = createLifecycle({ now: fakeClock(T0).now, store })
    first.onStatus('idle')
    const savedDeadline = store.current().deadline
    assert.equal(savedDeadline, new Date(T0 + IDLE_WINDOW_MS).toISOString())

    // 第二个进程：在窗口内启动，用同一个 store 恢复。
    const restartAt = T0 + 60_000
    const second = createLifecycle({ now: () => restartAt, store })
    assert.equal(second.deadline(), savedDeadline)
    assert.deepEqual(second.state(), {
      active: false,
      deadline: savedDeadline,
      expired: false,
    })
    assert.equal(second.canStart({ kind: 'finish' }), true)
    assert.equal(second.canStart({ kind: 'review' }), true)
    assert.equal(second.canStart({ kind: 'summary' }), true)
    assert.equal(second.canStart({ kind: 'extract' }), false)
  })

  test('重启后旧 deadline 已过期：canStart 立即为 false，无需等任何定时器', () => {
    // 第一个进程写入 deadline。
    const store = memoryStore()
    createLifecycle({ now: () => T0, store }).onStatus('idle')

    // 第二个进程在很久以后启动（模拟休眠/关机后重启）。
    const longAfter = T0 + IDLE_WINDOW_MS + 24 * 60 * 60 * 1000
    const revived = createLifecycle({ now: () => longAfter, store })

    // 尚未调用任何方法、未注册任何定时器，判定就应已经正确。
    assert.deepEqual(revived.state(), {
      active: false,
      deadline: new Date(T0 + IDLE_WINDOW_MS).toISOString(),
      expired: true,
    })
    for (const kind of ALL_KINDS) {
      assert.equal(revived.canStart({ kind }), false, kind)
    }
    assert.deepEqual(revived.finishTasks(), [])
  })

  test('重启后无持久化记录：退回默认运行中', () => {
    const restored = createLifecycle({ now: () => T0, store: memoryStore(undefined) })
    assert.deepEqual(restored.state(), { active: true, expired: false })
    assert.equal(restored.canStart({ kind: 'extract' }), true)
  })

  test('重启后可被 onEvent 唤醒：清 deadline 并恢复全部任务', () => {
    const store = memoryStore()
    createLifecycle({ now: () => T0, store }).onStatus('idle')
    const revived = createLifecycle({ now: () => T0 + IDLE_WINDOW_MS + 1, store })
    assert.equal(revived.state().expired, true)

    revived.onEvent()
    assert.equal(revived.state().active, true)
    assert.equal(revived.deadline(), undefined)
    assert.equal(store.current().deadline, undefined)
    assert.equal(revived.canStart({ kind: 'extract' }), true)
  })
})

// ---------------------------------------------------------------------------
// 不自动重试
// ---------------------------------------------------------------------------

describe('lifecycle: 不自动重试', () => {
  test('过期后反复询问仍是 false，且不落盘、状态不变（会话不动就不做事）', () => {
    const { life, store, clock } = make()
    life.onStatus('idle')
    clock.advance(IDLE_WINDOW_MS + 1)
    const savesBefore = store.saves.length

    for (let i = 0; i < 5; i += 1) {
      assert.equal(life.canStart({ kind: 'summary' }), false)
    }
    assert.equal(store.saves.length, savesBefore, '判定不应有副作用')
    assert.equal(life.state().active, false)
    assert.equal(life.state().expired, true)
  })

  test('只读方法（canStart / deadline / state / finishTasks）不触发持久化', () => {
    const { life, store } = make()
    life.onStatus('running')
    const savesBefore = store.saves.length
    life.canStart({ kind: 'extract' })
    life.deadline()
    life.state()
    life.finishTasks()
    assert.equal(store.saves.length, savesBefore)
  })
})

// ---------------------------------------------------------------------------
// 自定义窗口
// ---------------------------------------------------------------------------

describe('lifecycle: 自定义窗口', () => {
  test('idleWindowMs 覆盖生效（deadline 随窗口变化）', () => {
    const { life, clock } = make({ extra: { idleWindowMs: 1000 } })
    life.onStatus('idle')
    assert.equal(life.deadline(), new Date(T0 + 1000).toISOString())
    clock.advance(999)
    assert.equal(life.canStart({ kind: 'finish' }), true)
    clock.advance(1)
    assert.equal(life.canStart({ kind: 'finish' }), false)
  })
})

// ---------------------------------------------------------------------------
// ISO 8601 时钟（主契约，与本项目既有约定对齐）
//
// 之前的测试只用数字毫秒时钟，等于「自定义契约再自我验证」。若接线方按项目
// 约定注入 `() => new Date().toISOString()`，旧实现会在 `now() + idleWindowMs`
// 处字符串拼接并抛 RangeError；即便绕过，`now() >= deadlineMs` 也会恒为 false，
// 让 expired 永远为 false。以下判据必须钉死两条路径。
// ---------------------------------------------------------------------------

describe('lifecycle: ISO 8601 时钟（主契约）', () => {
  test('ISO 时钟转 idle 不抛，deadline 为合法 ISO 且等于 T0 + window', () => {
    const clock = isoClock()
    const store = memoryStore()
    const life = createLifecycle({ now: clock.now, store })

    life.onStatus('idle') // 旧实现会在此抛 RangeError: Invalid time value

    const expected = new Date(T0 + IDLE_WINDOW_MS).toISOString()
    assert.equal(life.deadline(), expected)
    // 必须是合法、可往返解析的 ISO 字符串。
    assert.equal(typeof life.deadline(), 'string')
    assert.equal(Date.parse(life.deadline()), T0 + IDLE_WINDOW_MS)
    assert.equal(new Date(life.deadline()).toISOString(), life.deadline())
    // 持久化值同样是 ISO 字符串。
    assert.equal(store.current().deadline, expected)
    assert.equal(life.state().active, false)
    assert.equal(life.state().expired, false)
  })

  test('ISO 时钟下过期判定真的变 true，且全 7 类均不可发起', () => {
    const clock = isoClock()
    const life = createLifecycle({ now: clock.now, store: memoryStore() })
    life.onStatus('idle')

    // 到期前：未过期，仅收尾可发起。
    clock.advance(IDLE_WINDOW_MS - 1)
    assert.equal(life.state().expired, false)
    assert.equal(life.canStart({ kind: 'finish' }), true)

    // 推进过 deadline：ISO 字符串与数字比较若写错，这里会仍为 false。
    clock.advance(1)
    assert.equal(life.state().expired, true, 'ISO 时钟下 expired 必须为 true')
    for (const kind of ALL_KINDS) {
      assert.equal(life.canStart({ kind }), false, kind)
    }
    assert.deepEqual(life.finishTasks(), [])
  })

  test('重启 + ISO 时钟：旧 deadline 取回，逾期启动立即 expired', () => {
    // 进程 A：ISO 时钟下转 idle 并持久化。
    const isoA = isoClock(T0)
    const store = memoryStore()
    createLifecycle({ now: isoA.now, store }).onStatus('idle')
    const saved = store.current().deadline
    assert.equal(saved, new Date(T0 + IDLE_WINDOW_MS).toISOString())

    // 进程 B：很久以后用 ISO 时钟启动（模拟休眠/关机重启）。
    const isoB = isoClock(T0 + IDLE_WINDOW_MS + 24 * 60 * 60 * 1000)
    const revived = createLifecycle({ now: isoB.now, store })
    assert.equal(revived.deadline(), saved)
    assert.equal(revived.state().expired, true)
    for (const kind of ALL_KINDS) {
      assert.equal(revived.canStart({ kind }), false, kind)
    }
  })

  test('now() 返回非 ISO 字符串必须抛 TypeError，不得静默当作未过期', () => {
    const life = createLifecycle({ now: () => 'not-a-date', store: memoryStore() })
    assert.throws(
      () => life.onStatus('idle'),
      (error) => error instanceof TypeError && /ISO 8601/u.test(error.message),
    )

    // 读路径同样不得静默：已有 deadline 时若 now() 不可解析，state() 应抛错，
    // 而不是把 NaN 比较成「未过期」。
    const badRead = createLifecycle({
      now: () => 'not-a-date',
      store: memoryStore({ deadline: new Date(T0 + IDLE_WINDOW_MS).toISOString() }),
    })
    assert.throws(() => badRead.state(), TypeError)
    assert.throws(() => badRead.canStart({ kind: 'finish' }), TypeError)
  })

  test('now() 返回 NaN 数字必须抛 TypeError', () => {
    const life = createLifecycle({ now: () => Number.NaN, store: memoryStore() })
    assert.throws(() => life.onStatus('idle'), TypeError)
  })

  test('数字毫秒时钟仍兼容（兼容性覆盖，非主契约）', () => {
    const clock = fakeClock()
    const life = createLifecycle({ now: clock.now, store: memoryStore() })
    life.onStatus('idle')
    assert.equal(life.deadline(), new Date(T0 + IDLE_WINDOW_MS).toISOString())
    clock.advance(IDLE_WINDOW_MS + 1)
    assert.equal(life.state().expired, true)
  })
})
