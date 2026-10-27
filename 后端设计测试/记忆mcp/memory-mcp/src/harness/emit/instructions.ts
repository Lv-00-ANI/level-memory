import type { HarnessProfile } from '../../core/types.ts'
import { MemError } from '../../core/errors.ts'

/**
 * Static P-segment text carried through MCP `initialize.instructions`.
 *
 * Hard rules (design §4, 实现约定 §4):
 * - no timestamps, versions, hostnames or random values — the bytes must be
 *   identical on every connection, otherwise the cached prefix dies (I4);
 * - per-profile appendices may explain the harness channel but must stay static;
 * - total size must fit `defaults.maxInstructionBytes` (and the DSH cap 32768).
 */

const P_SKELETON = `你有一个可持久化的记忆库。规则：
1. 用户要求「记住」或有值得跨会话保留的结论时，调用 memory_write。
2. 写记忆时给出 facets（3–8 个 \`namespace:value\` 原子），不要长句；优先复用 memory_lattice(vocabulary) 里已存在的原子。
3. 回答历史相关问题时，先 memory_search；需要成块上下文时用 memory_context（带 cursor 只取增量）。
4. 未分类的记忆（要素）是正常的：没有 facets 就保持未分类，不要硬塞。
5. 文本里的 [memory:delivery=...] 是注入方式标记，不是内容。
`

function toolPrefix(profile: HarnessProfile): string {
  const server = profile.entry.serverName
  const pattern = profile.capabilities.toolNaming.pattern
  const example = pattern.replaceAll('{server}', server).replaceAll('{tool}', 'memory_search')
  return example
}

function dshAppendix(profile: HarnessProfile): string {
  const example = toolPrefix(profile)
  return `## DSH 接入说明
- 记忆工具以 \`${example}\` 的形态暴露（serverName=${profile.entry.serverName}）；工具集在一次连接内固定，不按需增减。
- 自动注入由 \`UserPromptSubmit\` 钩子完成，落点是尾部追加（hook-tail），不是系统提示分段。
- 注入文本里的 \`[memory:delivery=...]\` 只标记落点，不是记忆内容。
- 当前能力级别 ${profile.tier} 不支持 R 段改写与回顾性注入；这两类请求会在规划期显式降级并记入 manifest。
`
}

function genericAppendix(profile: HarnessProfile): string {
  const example = toolPrefix(profile)
  const auto =
    profile.capabilities.channels.hookContext === true
      ? '自动注入通过钩子以尾部追加（hook-tail）方式提供。'
      : '没有自动注入通道；请主动调用 memory_search / memory_context 获取记忆。'
  return `## 接入说明
- 记忆工具以 \`${example}\` 的形态暴露（serverName=${profile.entry.serverName}）。
- ${auto}
- 当前能力级别 ${profile.tier}；不可用的注入通道已显式降级，不会静默改写内容语义。
`
}

const PROVIDER_GUIDANCE = `## 提供方注意事项
- 注入位置由服务端决定；回答里不要复述 \`[memory:delivery=...]\` 标记。
- 不要假设记忆一定被自动注入：需要时主动检索。
`

/** Compose the deterministic P-segment text for a profile. */
export function composeInstructions(profile: HarnessProfile): string {
  const appendix = profile.id === 'dsh' ? dshAppendix(profile) : genericAppendix(profile)
  const sections = [P_SKELETON.trimEnd(), appendix.trimEnd()]
  if (profile.instructions.includeProviderGuidance) sections.push(PROVIDER_GUIDANCE.trimEnd())
  const text = `${sections.join('\n\n')}\n`

  const limit = Math.min(profile.defaults.maxInstructionBytes, 32768)
  const bytes = Buffer.byteLength(text, 'utf8')
  if (bytes > limit) {
    throw new MemError('E_PROFILE', `instructions exceed the size limit: ${bytes} > ${limit} bytes`, {
      details: { profile: profile.id, bytes, limit },
    })
  }
  return text
}
