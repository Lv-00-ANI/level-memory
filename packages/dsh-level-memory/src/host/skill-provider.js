/**
 * 把 `<workspace>/.level-memory/skill/` 接进 DSH 的**原生技能目录**。
 *
 * ## 为什么不自己注入
 *
 * 技能不是"内容"，是**可调用的能力**：模型要在目录里看见名字与描述、按需加载
 * 正文、用户要能 `/name` 直接调。这三件事都由宿主负责，自己注入复刻不出来。
 *
 * 所以走 `ctx.skills.registerProvider()` —— `dsh-skill` 是 provider 注册表，
 * 任何包都能注册来源。目录合并、同名裁决、正文加载、目录刷新全部由宿主完成，
 * 我们只负责"从哪个目录读、读出来什么"。
 *
 * ## 只读当前工作区的目录
 *
 * 技能根从 `options.cwd` **向上找**最近的、含 `.level-memory/skill/` 的祖先目录。
 * 这样：
 *
 * - 不用只靠 `.git` 判断项目根（有些用户的仓库没有 `.git`，或用 worktree）；
 * - 子目录里的会话也能找到上层的技能目录；
 * - 找不到就返回空目录（**不是错误**）。
 *
 * ## rank 250：用户的技能优先
 *
 * 宿主文件系统 provider 的 rank 是 `100`（项目 `.dsh/skills`）/ `200`（项目
 * `.agents/skills`）/ `300`（自定义）/ `400`/`500`（用户级）。
 *
 * 我们取 **250**：排在项目级之后、自定义与用户级之前。于是**同名时用户自己的
 * 项目技能赢** —— 这符合"我们不该抢用户的位置"。
 *
 * @module host/skill-provider
 */

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

/** 文档工作区里的技能目录名。 */
export const SKILL_DIR_NAME = 'skill'

/** 文档工作区目录名（与 `docs/workspace.js` 一致）。 */
export const DOCS_DIR_NAME = '.level-memory'

/** provider 名（`runtime` 是宿主的保留名，不能用）。 */
export const PROVIDER_NAME = 'level-memory'

/** 同名裁决用的 rank（见模块注释）。 */
export const PROVIDER_RANK = 250

/** skill 名必须是 kebab-case（宿主的校验规则）。 */
const SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

/**
 * 从 cwd 向上找最近的技能目录。
 *
 * @param {string | undefined} cwd
 * @returns {string | undefined}
 */
export function findSkillRoot(cwd) {
  if (typeof cwd !== 'string' || cwd.length === 0) return undefined
  let current = cwd
  for (let depth = 0; depth < 64; depth += 1) {
    const candidate = join(current, DOCS_DIR_NAME, SKILL_DIR_NAME)
    try {
      if (statSync(candidate).isDirectory()) return candidate
    } catch {
      // 这一层没有，继续往上。
    }
    const parent = join(current, '..')
    const resolvedParent = join(parent)
    if (resolvedParent === current) break
    current = resolvedParent
  }
  return undefined
}

/**
 * 解析 YAML frontmatter（**只支持我们需要的子集**）。
 *
 * 零依赖是硬约束，所以不引 `yaml` 包。支持的形状：
 *
 * ```yaml
 * name: my-skill           # 单行标量（可带引号）
 * description: 一句话说明
 * description: |           # 块标量（缩进续行）
 *   第一行
 *   第二行
 * ```
 *
 * 刻意**不支持**嵌套结构、数组、锚点 —— skill frontmatter 用不到它们，
 * 而"半支持的 YAML 解析器"比"明确的小子集"更危险。
 *
 * @param {string} text
 * @returns {{ fields: Record<string, string>, body: string } | undefined}
 */
export function parseFrontmatter(text) {
  const source = String(text ?? '')
  if (!source.startsWith('---')) return undefined
  const end = source.indexOf('\n---', 3)
  if (end < 0) return undefined

  const head = source.slice(3, end).split('\n')
  const body = source.slice(end + 4).replace(/^\n+/, '')

  /** @type {Record<string, string>} */
  const fields = {}
  let index = 0
  while (index < head.length) {
    const line = head[index]
    index += 1
    const trimmed = line.trim()
    if (trimmed.length === 0 || trimmed.startsWith('#')) continue
    const match = /^([A-Za-z][\w-]*)\s*:\s*(.*)$/.exec(trimmed)
    if (match === null) continue
    const key = match[1]
    let value = match[2].trim()

    if (value === '|' || value === '>' || value === '|-') {
      // 块标量：吃掉所有缩进行。
      /** @type {string[]} */
      const lines = []
      while (index < head.length) {
        const next = head[index]
        if (next.trim().length === 0) {
          lines.push('')
          index += 1
          continue
        }
        if (!/^\s/.test(next)) break
        lines.push(next.replace(/^\s+/, ''))
        index += 1
      }
      value = lines.join('\n').trim()
    } else if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1)
    }

    fields[key] = value
  }

  return { fields, body }
}

/**
 * 把 frontmatter 里的布尔写法归一。
 *
 * 宿主的规则：布尔值以及 `true/false`、`yes/no`、`on/off`、`1/0`（不区分大小写）。
 * 认不出的写法**丢弃整个 skill** —— 那是宿主的做法，我们照做：静默放行比丢弃更危险。
 *
 * @param {string | undefined} raw
 * @returns {boolean | undefined}
 */
export function parseBoolean(raw) {
  if (raw === undefined) return undefined
  const value = raw.trim().toLowerCase()
  if (value === 'true' || value === 'yes' || value === 'on' || value === '1') return true
  if (value === 'false' || value === 'no' || value === 'off' || value === '0') return false
  return undefined
}

/**
 * 读一个 skill 文件，转成宿主要的形式。
 *
 * @param {string} path
 * @returns {{ candidate: Record<string, unknown>, content: string } | undefined}
 */
function readSkillFile(path) {
  let text = ''
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    return undefined
  }
  const parsed = parseFrontmatter(text)
  if (parsed === undefined) return undefined

  const name = String(parsed.fields.name ?? '').trim()
  const description = String(parsed.fields.description ?? '').trim()
  if (!SKILL_NAME_RE.test(name) || description.length === 0) return undefined

  // 调用策略：默认两种入口都允许。`disable-model-invocation: true` 只留用户入口。
  const disableModel = parseBoolean(parsed.fields['disable-model-invocation'])
  const userInvocable = parseBoolean(parsed.fields['user-invocable'])
  if (disableModel === undefined && parsed.fields['disable-model-invocation'] !== undefined) return undefined
  if (userInvocable === undefined && parsed.fields['user-invocable'] !== undefined) return undefined

  const whenToUse = String(parsed.fields.whenToUse ?? '').trim()

  return {
    content: parsed.body,
    candidate: {
      name,
      description,
      ...(whenToUse.length === 0 ? {} : { whenToUse }),
      source: PROVIDER_NAME,
      rank: PROVIDER_RANK,
      provider: PROVIDER_NAME,
      path,
      invocation: {
        modelInvocable: disableModel === true ? false : true,
        userInvocable: userInvocable === false ? false : true,
      },
    },
  }
}

/**
 * 列一个技能目录下的条目。
 *
 * 只扫**一层**（与宿主文件系统 provider 一致）：`<name>/SKILL.md` 或 `<name>.md`。
 * 嵌套不发现 —— 这条不是偷懒，是照抄宿主的语义，免得用户在我们这里能用的结构
 * 换个 provider 就不能用。
 *
 * @param {string} root
 * @returns {{ candidates: Record<string, unknown>[], bodies: Map<string, string> }}
 */
export function scanSkillRoot(root) {
  /** @type {Record<string, unknown>[]} */
  const candidates = []
  /** @type {Map<string, string>} */
  const bodies = new Map()

  /** @type {import('node:fs').Dirent[]} */
  let entries = []
  try {
    entries = readdirSync(root, { withFileTypes: true })
  } catch {
    return { candidates, bodies }
  }

  for (const entry of entries) {
    const full = join(root, entry.name)
    const file = entry.isDirectory() ? join(full, 'SKILL.md') : /\.md$/.test(entry.name) ? full : undefined
    if (file === undefined) continue
    if (!existsSync(file)) continue

    const parsed = readSkillFile(file)
    if (parsed === undefined) continue
    candidates.push(parsed.candidate)
    bodies.set(String(parsed.candidate.name), parsed.content)
  }

  return { candidates, bodies }
}

/**
 * 造一个宿主技能 provider。
 *
 * ## 契约（读自 `dsh-skill` 的 `validateCandidate`）
 *
 * candidate 必填：`name`（kebab-case）、`description`、`source`、`rank`（有限数）、
 * `provider`（必须等于 provider 名）。可选 `whenToUse` / `path` / `invocation`。
 *
 * `list()` 可以返回数组，也可以返回 `{ candidates, complete }`；后者用于
 * "有根目录读失败了"的情形。我们只有"目录不存在"这一种（那是**正常**的空），
 * 所以返回数组。
 *
 * @param {{ log?: (level: string, message: string, detail?: unknown) => void }} [options]
 * @returns {{ name: string, list: (options?: { cwd?: string, signal?: AbortSignal }) => Promise<Record<string, unknown>[]>, get: (candidate: Record<string, unknown>, options?: { signal?: AbortSignal }) => Promise<Record<string, unknown> | undefined>, dispose: () => void }}
 */
export function createSkillProvider(options = {}) {
  /** @type {Map<string, string>} */
  let bodies = new Map()
  /** @type {string | undefined} */
  let lastRoot

  return {
    name: PROVIDER_NAME,

    /**
     * @param {{ cwd?: string, signal?: AbortSignal }} [listOptions]
     * @returns {Promise<Record<string, unknown>[]>}
     */
    async list(listOptions = {}) {
      const root = findSkillRoot(listOptions.cwd)
      lastRoot = root
      if (root === undefined) {
        bodies = new Map()
        return []
      }
      const scanned = scanSkillRoot(root)
      bodies = scanned.bodies
      return scanned.candidates
    },

    /**
     * @param {Record<string, unknown>} candidate
     * @param {{ signal?: AbortSignal }} [getOptions]
     * @returns {Promise<Record<string, unknown> | undefined>}
     */
    async get(candidate, getOptions = {}) {
      const name = String(candidate.name ?? '')
      const path = String(candidate.path ?? '')
      if (path.length === 0) {
        // 没有 path：只在 list() 之后、缓存还在时可用。
        const content = bodies.get(name)
        return content === undefined ? undefined : { ...candidate, content }
      }
      // 有 path 就重读：宿主的语义是"每次加载都读当前文件"，
      // 所以正文改了不需要失效缓存。
      const parsed = readSkillFile(path)
      if (parsed === undefined) return undefined
      void getOptions
      return { ...candidate, content: parsed.content }
    },

    dispose() {
      bodies = new Map()
      lastRoot = undefined
    },

    /** @returns {string | undefined} */
    get discoveredRoot() {
      return lastRoot
    },
  }
}