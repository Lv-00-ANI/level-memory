/**
 * 与 DSH 会话压缩的关系（`host/compaction.js`）。
 *
 * ## 事实来自 DSH 自己的文档，不是猜的
 *
 * 读自 `@deepseek-ai/dsh-compaction` 的 README：
 *
 * | 事实 | 对本插件的影响 |
 * |---|---|
 * | 摘要是一条 **`user/message`**，`source.kind === 'compact-checkpoint'` | 它比我们的 `system/message` 更"像用户说的" |
 * | 选区从**第一个非 `system/message`** 节点开始，节点 0 的系统提示永不被遮蔽 | 我们的 **P 段安全** |
 * | 后追加的 `system/message` 是普通历史，**可能被遮蔽** | 经运行时上下文注入的 S0/S1/SLOT **会被折进摘要** |
 * | 摘要由**模型**写 | 它是**不可审计的转述**：不是我们的记忆，也没有哈希 |
 *
 * ## 所以本插件做两件事
 *
 * 1. **检测**：读 `surfaceNodes()`，找 `source.kind === 'compact-checkpoint'`。
 * 2. **给出优先级**：检测到时，在 S1 **最前面**加一行
 *    「摘要可能与记忆条目不一致，以记忆条目为准」。
 *
 * 为什么必要：摘要以 `user` 角色出现，而我们注入的记忆是 `system` 角色。
 * 若摘要留着一句过时的约定（"按之前约定用 pnpm"），而已被取代的记忆现在说
 * "用 bun"，模型很可能跟着摘要走 —— 因为那是"用户说的"。
 *
 * ## 为什么用字符串而不是 import
 *
 * 标记值来自 `@deepseek-ai/dsh-compaction/checkpoint`。我们**不 import 它**：
 * 插件装在自己的目录、DSH 的包在 app 内，解析不到就是启动失败 —— 为一个
 * 字符串常量冒这个险不值得。代价是版本耦合，所以下面的测试钉住了取值。
 *
 * @module test/host/compaction.spec
 */

import { test, describe } from 'node:test'
import assert from 'node:assert/strict'

import {
  COMPACT_CHECKPOINT_KIND,
  COMPACTION_PRECEDENCE_LINE,
  hasCompactionCheckpoint,
} from '../../src/host/compaction.js'
import { renderState } from '../../src/host/state.js'

describe('检查点标记的取值（与 DSH 契约对齐）', () => {
  test('kind 是 `compact-checkpoint`', () => {
    // 这个值来自 `@deepseek-ai/dsh-compaction` 的 `isCompactCheckpointSource`：
    //   return source.kind === 'compact-checkpoint'
    //
    // 上游改了它，这条会红 —— 那是**该红**的时候：意味着检测会静默失效，
    // 而失效的后果是"模型跟着过时摘要走"，不容易被发现。
    assert.equal(COMPACT_CHECKPOINT_KIND, 'compact-checkpoint')
  })
})

describe('hasCompactionCheckpoint：结构检测', () => {
  test('直接带 source 的节点', () => {
    assert.equal(hasCompactionCheckpoint([{ source: { kind: COMPACT_CHECKPOINT_KIND } }]), true)
  })

  test('包在 event 里的节点（host 常见形状）', () => {
    assert.equal(
      hasCompactionCheckpoint([{ event: { source: { kind: COMPACT_CHECKPOINT_KIND } } }]),
      true,
    )
  })

  test('包在 message 里的节点', () => {
    assert.equal(
      hasCompactionCheckpoint([{ message: { source: { kind: COMPACT_CHECKPOINT_KIND } } }]),
      true,
    )
  })

  test('包在 payload 里再套一层 event', () => {
    assert.equal(
      hasCompactionCheckpoint([
        { payload: { event: { source: { kind: COMPACT_CHECKPOINT_KIND } } } },
      ]),
      true,
    )
  })

  test('别的 source.kind 不算（普通用户消息）', () => {
    assert.equal(
      hasCompactionCheckpoint([
        { source: { kind: 'user' } },
        { source: { kind: 'command' } },
        { source: {} },
        { source: null },
      ]),
      false,
    )
  })

  test('没有 source 的节点不算', () => {
    assert.equal(hasCompactionCheckpoint([{}, { event: {} }, { message: { text: 'hi' } }]), false)
  })

  test('空数组 / 非数组都不炸', () => {
    assert.equal(hasCompactionCheckpoint([]), false)
    assert.equal(hasCompactionCheckpoint(undefined), false)
    assert.equal(hasCompactionCheckpoint(null), false)
    assert.equal(hasCompactionCheckpoint('nope'), false)
  })

  test('深度有界：埋在四级以下的不算（不做全树遍历）', () => {
    // 挖太深会把整棵树走一遍，代价与收益不符；而且那种形状不像真实数据。
    assert.equal(
      hasCompactionCheckpoint([
        { event: { payload: { message: { source: { kind: COMPACT_CHECKPOINT_KIND } } } } },
      ]),
      false,
    )
  })
})

describe('renderState：压缩过时最前面加一行', () => {
  test('compacted 时不加任何东西', () => {
    const text = renderState({ todos: [{ content: '写测试', status: 'pending' }] })
    assert.equal(text.includes('压缩'), false)
  })

  test('compacted 时那一行在**最前面**（S1 内顺序就是显著度）', () => {
    const text = renderState({
      compacted: true,
      todos: [{ content: '写测试', status: 'pending' }],
    })
    assert.ok(text.startsWith(COMPACTION_PRECEDENCE_LINE), `should start with the notice:\n${text}`)
    assert.ok(text.includes('写测试'), 'the rest must still render')
  })

  test('没有其他内容时也照样给出提醒（不能因为空就丢掉）', () => {
    const text = renderState({ compacted: true })
    assert.equal(text, COMPACTION_PRECEDENCE_LINE)
  })

  test('提醒里说清了「以记忆条目为准」', () => {
    assert.match(COMPACTION_PRECEDENCE_LINE, /以记忆条目为准/)
  })

  test('纯函数性质不变：同一输入恒得同一字节', () => {
    const input = { compacted: true, todos: [{ content: 'x', status: 'pending' }] }
    assert.equal(renderState(input), renderState(input))
  })
})
