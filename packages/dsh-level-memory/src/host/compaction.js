/**
 * 与 DSH 的**会话压缩**（compaction）打交道。
 *
 * ## DSH 的压缩做什么（读自 `@deepseek-ai/dsh-compaction` 的 README）
 *
 * 会话变长时，它把**最早的一段平衡跨度**替换成**一条摘要消息**，保留最近的
 * 尾部逐字不变，然后对话从摘要继续。触发方式有三种：token 压力自动、
 * `/compact` 手动、或对显式区间（`ctx.compactRegion`）。
 *
 * 几个对本项目直接相关的事实：
 *
 * | 事实 | 后果 |
 * |---|---|
 * | 摘要是一条 **`user/message`**（`source.kind === 'compact-checkpoint'`） | 它比我们的 `system/message` 更"像用户说的"，容易被当指令 |
 * | 选区**从第一个非 `system/message` 节点开始**，节点 0 的系统提示永不被遮蔽 | 我们的 **P 段（真 prompt 段）安全** |
 * | 后追加的 `system/message` 是**普通历史**，可能被遮蔽 | 我们经运行时上下文注入的 S0/S1/SLOT **会被折进摘要** |
 * | 摘要由**模型**写（默认用最近路由的模型） | 它是**不可审计的转述**：不是我们的记忆，也没有哈希 |
 *
 * ## 因此这里只做一件事：给出优先级
 *
 * 我们不能阻止压缩（那是宿主的能力，而且它是对的），也不该假装没发生。
 * 能做且该做的是：**当本会话的历史已经被压缩过，就明确告诉模型
 * 「摘要可能与当前记忆不一致，以记忆条目为准」**。
 *
 * 为什么这必要：DSH 的摘要以 `user` 角色出现，而我们的记忆条目是
 * `system` 角色。若摘要里留着一句过时的「按之前约定用 pnpm」，而已被取代的
 * 记忆现在说「用 bun」，模型很可能跟着摘要走 —— 因为那是"用户说的"。
 *
 * ## 为什么用字符串而不是 import
 *
 * 检查点标记的值（`'compact-checkpoint'`）来自
 * `@deepseek-ai/dsh-compaction/checkpoint` 的 `isCompactCheckpointSource`。
 * 我们没有 `import` 它：插件装在自己的目录里，DSH 的包在 app 内，
 * 解析不到就是启动失败 —— 为了一个字符串常量冒这个险不值得。
 *
 * 代价是**版本耦合**：上游改了标记值，我们就检测不到。所以下面的测试同时
 * 钉住了"取值是什么"，并在失配时给出可操作的说明。
 *
 * @module host/compaction
 */

/**
 * 压缩检查点的 `source.kind` 值。
 *
 * 来源：`@deepseek-ai/dsh-compaction` 的 `isCompactCheckpointSource`，
 * 实现是 `source.kind === 'compact-checkpoint'`。
 */
export const COMPACT_CHECKPOINT_KIND = 'compact-checkpoint'

/**
 * 会话被压缩过时，加进运行时上下文的那一行。
 *
 * 放在 S1 的**最前面**：S1 内部的顺序就是显著度顺序，而这条是"读后面的
 * 内容时该带的眼镜"，必须最先看到。
 *
 * 措辞上刻意做了三件事：
 *
 * 1. 说清**哪些**是旧的（"较早历史"）——不是整段对话都被转述过；
 * 2. 给出**裁决方向**（"以记忆条目为准"），而不是让模型自己掂量；
 * 3. 不要求模型复述这句话（否则每轮都多一次无用的输出）。
 */
export const COMPACTION_PRECEDENCE_LINE =
  '**注意**：本会话较早的历史已被压缩成摘要。摘要里的细节可能过时，' +
  '与本轮记忆条目冲突时**以记忆条目为准**，不要引用摘要里的陈旧细节。'

/**
 * 从一堆会话事件里判断"这个会话被压缩过"。
 *
 * ## 接受的形状（宽松是故意的）
 *
 * 宿主给的是 `surfaceNodes()`，但不同版本/不同调用点给的元素形状不完全一样：
 * 可能是事件本身、可能是 `{ event }`、也可能带一层 `payload`。所以这里做
 * **有限深度的结构扫描**，只认 `source.kind` 这一条铁律。
 *
 * 为什么不做严格形状校验：这个判断只影响"要不要多说一句话"。为了它写死
 * 一种形状，一旦上游换了包装就永久静默失效 —— 那比偶尔漏判更糟。
 * 但不做无限递归：那会把整棵树走一遍，代价与收益不符。
 *
 * @param {unknown} nodes
 * @returns {boolean}
 */
export function hasCompactionCheckpoint(nodes) {
  if (!Array.isArray(nodes)) return false

  /**
   * 在一个对象里找 `source.kind`，最多往下两层。
   *
   * @param {unknown} value
   * @param {number} depth
   * @returns {boolean}
   */
  function probe(value, depth) {
    if (value === null || typeof value !== 'object') return false
    const record = /** @type {Record<string, unknown>} */ (value)

    const source = record.source
    if (source !== null && typeof source === 'object') {
      const kind = /** @type {Record<string, unknown>} */ (source).kind
      if (kind === COMPACT_CHECKPOINT_KIND) return true
    }
    if (depth <= 0) return false

    // 只探这几层：事件本身 / `event` / `message` / `payload`。
    for (const key of ['event', 'message', 'payload']) {
      if (probe(record[key], depth - 1)) return true
    }
    return false
  }

  for (const node of nodes) {
    if (probe(node, 2)) return true
  }
  return false
}
