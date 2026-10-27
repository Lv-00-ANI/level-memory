import { existsSync, readFileSync } from 'node:fs'
import type { MemoryConfig } from '../core/config.ts'
import { sha256Tagged } from '../core/hash.ts'

/**
 * The P segment. This text is delivered through MCP `initialize.instructions`,
 * which DSH puts literally into the recorded system prompt. It must therefore
 * be **static**: no timestamps, versions, host names or random values, or the
 * prefix hash would drift on every connection and invalidate the prompt cache
 * (invariant I1/I4).
 */
export const BASE_INSTRUCTIONS = `你有一个可持久化的记忆库。规则：
1. 用户要求「记住」或有值得跨会话保留的结论时，调用 memory_write。
2. 写记忆时给出 facets（3–8 个 namespace:value 原子），不要长句；优先复用 memory_lattice(vocabulary) 里已存在的原子。
3. 回答历史相关问题时，先 memory_search；需要成块上下文时用 memory_context（带 cursor 只取增量）。
4. 未分类的记忆（要素）是正常的：没有 facets 就保持未分类，不要硬塞。
5. 文本里的 [memory:delivery=...] 是注入方式标记，不是内容。`

/** Compose the instructions, honouring an optional profile-generated file. */
export function composeServerInstructions(config: MemoryConfig): string {
  let text = BASE_INSTRUCTIONS
  if (config.instructionsFile && existsSync(config.instructionsFile)) {
    const extra = readFileSync(config.instructionsFile, 'utf8').trim()
    if (extra) text = `${text}\n\n${extra}`
  }
  return truncateBytes(text, config.maxInstructionBytes)
}

export function instructionsHash(text: string): string {
  return sha256Tagged(text)
}

/** UTF-8 byte truncation that never splits a multi-byte character. */
export function truncateBytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  let out = ''
  let used = 0
  for (const char of text) {
    const size = Buffer.byteLength(char, 'utf8')
    if (used + size > maxBytes) break
    out += char
    used += size
  }
  return out
}
