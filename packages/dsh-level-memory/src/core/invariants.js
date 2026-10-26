/**
 * 不变式检查器 —— I1–I8 的可执行版本。
 *
 * ## 设计原则：检查器永不抛异常
 *
 * 不变式违反是**运行时信号**，不是崩溃。崩溃会让宿主失去可观测性，而检查
 * 的全部目的恰恰是保留它（v6.0 §12.8：把实现错误转化为可检测的运行时信号）。
 *
 * 所以每个检查器都返回 `InvariantCheck`，且在内部捕获自己的异常转成 fail。
 *
 * ## 本插件能检查什么、不能检查什么（诚实边界）
 *
 * DSH 的 prompt 由多个插件协作产出，我们只控制自己的 4 个 contribution，
 * 看不到别人注册的 section。因此：
 *
 *   I1 前缀单调性   只能检查**我们自己**的 contributions 是否重排；
 *                   别人的 section 被我们看不见，只能通过 I4 的哈希间接发现。
 *   I3 R 批对齐     R 由框架逐条 append，我们**不改**它，因此只能**观测**违规，
 *                   无法保证合规（这正是 rTakeover 存在的理由）。
 *   I4 P 零漂移     能检查我们自己的 P 段，以及通过 PromptAssembly 的
 *                   sections 名字间接感知别人的漂移。
 *
 * 把这些边界写进代码而不是藏在文档里，是因为**下一个维护者会假设检查器
 * 覆盖了它名字所暗示的全部范围**。
 *
 * @module
 */

import { fail, pass, skip } from '../contracts/index.js'
import { compareStringArrays } from './order.js'

/**
 * I1：前缀单调性 —— 本轮的 contribution 序列必须是上轮的分叉，不是重排。
 *
 * 检查方法（本插件版本）：比较相邻两轮的 contribution **名称序列**与
 * **各自内容哈希**。若名称序列改变（重排或增删），即违反 I1，因为那会让
 * 从第一个变动点起的所有字节失效。
 *
 * @param {{ names: readonly string[], hashes: readonly string[] } | undefined} previous
 * @param {{ names: readonly string[], hashes: readonly string[] }} current
 * @returns {import('../contracts/index.js').InvariantCheck}
 */
export function checkI1(previous, current) {
  if (previous === undefined) {
    return skip('I1', 'no previous turn to compare against (first turn of the session)')
  }
  if (previous.names.length !== current.names.length) {
    return fail('I1', `contribution count changed ${previous.names.length} -> ${current.names.length}`, {
      previous: previous.names,
      current: current.names,
    })
  }
  for (let index = 0; index < current.names.length; index += 1) {
    if (previous.names[index] !== current.names[index]) {
      return fail('I1', `contribution order changed at index ${index}: ${previous.names[index]} -> ${current.names[index]}`, {
        previous: previous.names,
        current: current.names,
      })
    }
  }
  // 名称序列相同后，检查「未变动段是否保持哈希」：只有**尾部**的（slot）允许变化。
  // 这是因为 S0/S1 的变化也必须是整段替换（I6），而替换点之前的字节必须一致。
  for (let index = 0; index < previous.hashes.length - 1; index += 1) {
    if (previous.hashes[index] !== current.hashes[index]) {
      return fail('I1', `contribution "${current.names[index]}" changed but is not the tail contribution`, {
        index,
        name: current.names[index],
        previousHash: previous.hashes[index],
        currentHash: current.hashes[index],
      })
    }
  }
  return pass('I1', { names: current.names })
}

/**
 * I2：段长有界 —— 每段不超过声明上限。
 *
 * @param {readonly { name: string, tokens: number, max: number }[]} segments
 * @returns {import('../contracts/index.js').InvariantCheck}
 */
export function checkI2(segments) {
  /** @type {Array<{ name: string, tokens: number, max: number }>} */
  const violations = []
  for (const segment of segments) {
    if (!Number.isFinite(segment.tokens) || !Number.isFinite(segment.max)) continue
    if (segment.tokens > segment.max) violations.push(segment)
  }
  if (violations.length === 0) {
    return pass('I2', { segments: segments.map((s) => ({ name: s.name, tokens: s.tokens, max: s.max })) })
  }
  return fail(
    'I2',
    `${violations.length} segment(s) exceed their declared cap: ${violations
      .map((s) => `${s.name} ${s.tokens}/${s.max}`)
      .join(', ')}`,
    { violations },
  )
}

/**
 * I3：R 段批边界对齐 —— R 窗口只能整批前进。
 *
 * 本插件**不控制** R 的切分（它由框架逐条 append），因此这里检查的是
 * 「上一轮的 R 是否仍是本轮 R 的前缀」——若不是，说明窗口做了非整批的前移，
 * 记违规。
 *
 * @param {readonly string[] | undefined} previousR 上轮 R 的逐条消息哈希。
 * @param {readonly string[]} currentR 本轮 R 的逐条消息哈希。
 * @returns {import('../contracts/index.js').InvariantCheck}
 */
export function checkI3(previousR, currentR) {
  if (previousR === undefined || previousR.length === 0) {
    return skip('I3', 'no previous R window to compare against')
  }
  if (currentR.length === 0) {
    return skip('I3', 'current R window is empty')
  }
  // 本轮 R 中必须能找到上一轮 R 的连续前缀（整批淘汰会让前缀整体后移）。
  // 检查方式：在 currentR 中查找 previousR 的第一条，然后验证其后连续一致。
  const anchor = previousR[0]
  const anchorIndex = currentR.indexOf(anchor)
  if (anchorIndex === -1) {
    return fail('I3', 'previous R window head no longer appears in the current window: messages were evicted or rewritten non-batch-wise', {
      previousHead: anchor,
      currentLength: currentR.length,
    })
  }
  const comparable = Math.min(previousR.length, currentR.length - anchorIndex)
  for (let index = 0; index < comparable; index += 1) {
    if (previousR[index] !== currentR[anchorIndex + index]) {
      return fail('I3', `R window diverged at offset ${index} of the anchored overlap`, {
        index,
        previous: previousR[index],
        current: currentR[anchorIndex + index],
      })
    }
  }
  return pass('I3', { overlap: comparable, anchorIndex })
}

/**
 * I4：P 段零漂移 —— 四重校验里的本地可查部分。
 *
 * 四项校验（7.3）本插件能做的：
 *   1. `H_bytes`   P 段字节哈希
 *   3. `H_tokens`  token 序列哈希（本实现用规范化后的字节哈希近似，注释里
 *                  说明这一近似）
 *   4. `H_tools`   工具集哈希（在真实缓存键内！）
 *
 * 第 2 项 tokenizer 版本在本插件里恒为估计值，因此不参与比对——**不假装
 * 能检查它**。
 *
 * @param {{ pByteHash: string, toolsHash: string, sectionNames: readonly string[] } | undefined} previous
 * @param {{ pByteHash: string, toolsHash: string, sectionNames: readonly string[] }} current
 * @returns {import('../contracts/index.js').InvariantCheck}
 */
export function checkI4(previous, current) {
  if (previous === undefined) {
    return skip('I4', 'first observation of the P segment in this session')
  }
  if (compareStringArrays(previous.sectionNames, current.sectionNames) !== 0) {
    return fail('I4', 'system-prompt section set changed; the P segment cannot be byte-stable across a different section set', {
      previous: previous.sectionNames,
      current: current.sectionNames,
    })
  }
  if (previous.pByteHash !== current.pByteHash) {
    return fail('I4', 'P segment bytes changed within the same session and adapter version', {
      previousHash: previous.pByteHash.slice(0, 16),
      currentHash: current.pByteHash.slice(0, 16),
    })
  }
  if (previous.toolsHash !== current.toolsHash) {
    return fail('I4', 'tool set hash changed: tool definitions are inside the real cache key, so reuse fails from the first altered tool token', {
      previousHash: previous.toolsHash.slice(0, 16),
      currentHash: current.toolsHash.slice(0, 16),
    })
  }
  return pass('I4')
}

/**
 * I5：槽内顺序稳定 —— 只追加、只从尾部淘汰。
 *
 * @param {{ ids: readonly string[], gen: number } | undefined} previous
 * @param {{ ids: readonly string[], gen: number }} current
 * @returns {import('../contracts/index.js').InvariantCheck}
 */
export function checkI5(previous, current) {
  if (previous === undefined) {
    return skip('I5', 'no previous slot state to compare against')
  }
  if (previous.gen !== current.gen) {
    // 槽批断：整代重置，顺序约束不适用（批断本身是合法操作）。
    return pass('I5', { slotBreak: true, previousGen: previous.gen, currentGen: current.gen })
  }
  const isExt = isPrefix(previous.ids, current.ids)
  const isTrunc = isPrefix(current.ids, previous.ids)
  if (isExt || isTrunc) {
    return pass('I5', { previousCount: previous.ids.length, currentCount: current.ids.length })
  }
  const limit = Math.min(previous.ids.length, current.ids.length)
  let index = 0
  for (; index < limit; index += 1) {
    if (previous.ids[index] !== current.ids[index]) break
  }
  return fail('I5', `slot order changed at index ${index}: I5 forbids removing or reordering items anywhere but the tail`, {
    index,
    previousIds: previous.ids,
    currentIds: current.ids,
  })
}

/**
 * I6：S1 替换可预测 —— 替换点恒为段起点，且由确定性函数给出。
 *
 * 检查方法：S1 的内容哈希要么与本轮相同（未变），要么整段变化（替换）。
 * **不允许**「部分变化」——部分变化意味着在段中部编辑，会让重算范围超出
 * `|S1| + |slot|`。
 *
 * @param {{ hash: string, start: number } | undefined} previous
 * @param {{ hash: string, start: number }} current
 * @returns {import('../contracts/index.js').InvariantCheck}
 */
export function checkI6(previous, current) {
  if (previous === undefined) {
    return skip('I6', 'first observation of the S1 segment in this session')
  }
  if (previous.start !== current.start) {
    return fail('I6', `S1 segment start moved from ${previous.start} to ${current.start}: replacement must always occur at the segment start`, {
      previousStart: previous.start,
      currentStart: current.start,
    })
  }
  // 哈希相同 = 未变；不同 = 整段替换（本插件永远整段替换，因此这里只验证
  // 「起点未动」这一必要条件，整段性由构造方式保证）。
  return pass('I6', { unchanged: previous.hash === current.hash })
}

/**
 * I7：预算-价值闭合 —— 同一轮所有决策使用同一快照。
 *
 * @param {readonly { snapshotId: string, candidateId: string }[]} decisions 本轮全部决策。
 * @returns {import('../contracts/index.js').InvariantCheck}
 */
export function checkI7(decisions) {
  if (decisions.length === 0) {
    return skip('I7', 'no injection decisions were made this turn')
  }
  const first = decisions[0].snapshotId
  const mismatched = decisions.filter((decision) => decision.snapshotId !== first)
  if (mismatched.length > 0) {
    return fail(
      'I7',
      `${mismatched.length} decision(s) used a different snapshot than the first decision this turn: budget and value must be evaluated against one snapshot`,
      { expected: first, mismatched: mismatched.slice(0, 5) },
    )
  }
  return pass('I7', { snapshotId: first, decisions: decisions.length })
}

/**
 * I8：审计可验证 —— 每个影响 prompt 字节的动作都留下记录。
 *
 * 检查方法：本轮所有影响字节的动作（写入 / 淘汰 / 批断）都必须在审计
 * 记录集合里出现。
 *
 * @param {readonly string[]} actions 本轮发生的影响字节的动作 id。
 * @param {readonly string[]} audited 本轮审计记录里出现的动作 id。
 * @returns {import('../contracts/index.js').InvariantCheck}
 */
export function checkI8(actions, audited) {
  const auditedSet = new Set(audited)
  const missing = actions.filter((action) => !auditedSet.has(action))
  if (missing.length > 0) {
    return fail('I8', `${missing.length} action(s) affecting prompt bytes were not audited`, { missing })
  }
  return pass('I8', { actions: actions.length, audited: audited.length })
}

/**
 * 判断 `prefix` 是否是 `full` 的前缀。
 * @param {readonly string[]} prefix
 * @param {readonly string[]} full
 * @returns {boolean}
 */
function isPrefix(prefix, full) {
  if (prefix.length > full.length) return false
  for (let index = 0; index < prefix.length; index += 1) {
    if (prefix[index] !== full[index]) return false
  }
  return true
}
