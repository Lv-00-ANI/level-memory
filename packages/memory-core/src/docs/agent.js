/**
 * 工作区指令（`.level-memory/.agent.md`）的**真身**读写。
 *
 * ## 它是什么，不是什么
 *
 * 这是**我们自己的**工作区指令文件，给模型看"在这个项目里该怎么做"。
 *
 * 它**不占用**项目根的 `AGENTS.md` —— 那个名字属于用户。原生
 * `dsh-agent-instructions` 仍然原样加载用户的 `AGENTS.md`，我们一点不动它。
 *
 * | | 用户自己的 | 我们的 |
 * |---|---|---|
 * | 文件 | `<projectRoot>/AGENTS.md` | `<workspace>/.level-memory/.agent.md` |
 * | 注入 | DSH 原生（`dsh-agent-instructions`） | **我们自己的注入代码**，渲染成原生形态 |
 * | 谁维护 | 用户 | 插件（模型可写） |
 *
 * ## 为什么名字是 `.agent.md`（小写、带点、不缩写）
 *
 * 三个字符都有用途，不是风格：
 *
 * | 写法 | 后果 |
 * |---|---|
 * | `AGENTS.md` | 抢用户的名字 |
 * | `AGENT.md`（大写） | 与宿主的 `AGENTS.md` 只差一个字母，人和 glob 都容易混，而且会被 `*.md` 递归扫描当成普通文档 |
 * | **`.agent.md`** | **点开头 = 隐藏**，`*.md` 类扫描默认跳过它 |
 *
 * **点开头是为了防"递归读文件"出事**：这个目录里其它 `.md` 都是可被片段化
 * 遍历的普通文档，而这份是**整篇**语义、且自己会被注入 —— 让遍历器把它当成
 * 一份普通文档去切片段、递归展开，会得到荒唐结果（甚至自引用）。
 *
 * 隐藏名是一道**结构性**的防线，不依赖任何一处遍历器记得"跳过它"。
 *
 * ## 为什么要"渲染成原生形态"
 *
 * 模型对 `<system-reminder>` + `Instructions from: ...` 这个形状有一致的解读：
 * **这是环境给的指引，不是用户的请求**。我们希望自己的指令被同样解读，
 * 所以复刻那个形状（渲染在 `packages/dsh-level-memory/src/host/contributions.js`
 * 的 `renderAgentInstructions`），但用独立标签名标明来源，不冒充原生文件。
 *
 * ## 为什么整篇替换而不是追加
 *
 * 指令是**配置**，不是累积的笔记。追加语义会让它越来越长，直到把上下文
 * 预算吃掉 —— 而且"越后写越重要"这个隐含假设对配置不成立。
 *
 * @module docs/agent
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** 真身：文档工作区里的文件名。 */
export const AGENT_SOURCE_NAME = '.agent.md'

/**
 * 真身路径。
 *
 * @param {string} docsRoot
 * @returns {string}
 */
export function agentSourcePath(docsRoot) {
  return join(docsRoot, AGENT_SOURCE_NAME)
}

/**
 * 读真身内容。
 *
 * 空文件与"没有文件"都返回 `undefined`：两者的语义相同（"没有指令"），
 * 让调用方少一个分支。
 *
 * @param {string} docsRoot
 * @returns {string | undefined}
 */
export function readAgentSource(docsRoot) {
  const path = agentSourcePath(docsRoot)
  if (!existsSync(path)) return undefined
  try {
    const text = readFileSync(path, 'utf8')
    return text.trim().length === 0 ? undefined : text
  } catch {
    // 读不出来等于没有：指令是增强，不该让它拖垮 prompt 组装。
    return undefined
  }
}

/**
 * 写真身内容（整篇替换）。
 *
 * @param {object} input
 * @param {string} input.docsRoot
 * @param {string} input.content
 * @returns {{ path: string, written: boolean }}
 */
export function writeAgentSource(input) {
  const path = agentSourcePath(input.docsRoot)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, input.content, 'utf8')
  return { path, written: true }
}