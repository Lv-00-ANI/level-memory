/**
 * 技能的三层存储（`skill/使用` / `skill/暂存` / `skill/归档`）。
 *
 * 设计依据：`00-设计/文档工作区与自主整理设计-v1.0.md` §6 / §7。
 *
 * ## 只做存储，不做接线
 *
 * 本模块回答"技能文件放在哪一层、怎么写、怎么晋升、怎么归档、怎么校验"，
 * 不参与注入、不参与模型服务、不决定"要不要晋升"。接线由上层统一完成。
 *
 * ## 三条硬语义（每条都有明确后果，不是建议）
 *
 * ### 1. 文件名即层：`<root>/skill/<层>/<name>.md`
 *
 * `name` **必须**是 kebab-case（`^[a-z0-9]+(?:-[a-z0-9]+)*$`）。理由是
 * 文件名会被用户直接看到、也要能当稳定的引用锚点；允许大写/空格/下划线会让
 * "同一个技能"在不同平台上落成不同文件名（大小写不敏感文件系统会静默合并），
 * 于是"我明明写了两份"变成"只有一份"。不合法一律抛 `E_INVALID_REQUEST`，
 * 不做任何自动改写 —— 悄悄把 `Build It` 改成 `build-it` 会让调用方以为
 * 写进了自己给的名字。
 *
 * ### 2. `summary` 必填（规范 §7.1）
 *
 * `summary` 回答"该技能做什么、何时使用"。它**必须**存在，因为技能列表与
 * 后续注入是按 `summary` 让人（和模型）判断"该不该用它"的：没有摘要，
 * 一个技能目录就退化成一串文件名，选择成本比不用技能还高。空字符串、
 * 纯空白都视为缺失。所以 `write` 与 `validate` 都拒绝空摘要。
 *
 * ### 3. 来源必须标注（规范 §7.3）
 *
 * 每份技能**必须**能落 `source_origin`（`session` | `web`）以及 `source_path`
 * 或 `source_url`。理由：`session` 与 `web` 的可信度不同、再审策略不同，
 * 缺了来源就无法判断"这是用户自己的流程还是外部仓库抄来的"，也就无法
 * 决定它该不该留在暂存区。缺 `source_origin` 直接拒绝。
 *
 * ## 为什么 `promote` 必须先归档旧版
 *
 * 「使用」层参与注入，同名技能只能有一份是现行版。若晋升时直接覆盖，
 * 旧版正文会**彻底消失** —— 而旧版往往是"上一个被认可的行为"，
 * 是回滚与审计的唯一样本（规范 §6.1 把归档层定义为"旧版：仅留证据"）。
 * 所以晋升**必须**先把同名旧版移入「归档」（文件名加时间戳后缀，
 * 避免与更早的归档版本互相覆盖），再写入新的「使用」版本。这一步不是
 * "顺手备份"，而是"覆盖即丢失"这个后果的唯一防线。
 *
 * ## 复用而非重写
 *
 * 技能的磁盘形态就是三部分文档（形态层 §3.1），因此**复用**
 * `docs/shape.js` 的 `renderShapedDoc` / `parseShapedDoc`，不另写一套
 * 渲染/解析。`## 文件内容` 标题的剥离沿用 `docs/store.js` 的约定
 * （那里是私有函数，本模块没有改动它的权限，故在此复刻同一正则）。
 *
 * ## 零第三方依赖
 *
 * 只用 `node:` 内置模块。
 *
 * @module docs/skills
 */

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { ERR, MemoryError } from '../contract/errors.js'
import { parseShapedDoc, renderShapedDoc } from './shape.js'

/**
 * 三个层，顺序固定。
 *
 * 顺序即"注入优先级"：`使用` 在最前、`归档` 在最后。`Object.freeze` 让
 * 调用方拿到的是**只读**数组，避免某处 `SKILL_LAYERS.push(...)` 把全局
 * 常量改掉（这类污染极难追踪）。
 */
export const SKILL_LAYERS = Object.freeze(['使用', '暂存', '归档'])

/** 「归档」层名。多处判断用它，避免拼错。 */
const ARCHIVE_LAYER = '归档'

/** 技能目录名（相对文档根）。 */
const SKILL_DIR = 'skill'

/** 合法技能名：小写字母/数字，短横线连接，不允许首尾或连续短横线。 */
const NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

/** 正文分隔标题。与 `docs/store.js` 的 `CONTENT_SECTION` 同一取值。 */
const CONTENT_SECTION = '文件内容'

/**
 * 剥掉正文前面的 `## 文件内容` 标题。
 *
 * 为什么读出来要剥：`body` 的语义是"技能的可执行步骤"，那个标题只是我们
 * 为了让片段路径落位而加的结构标记。把它混进 `body`，注入时会把标题当成
 * 正文的一部分（规范 §7.2 要求只注入正文）。
 *
 * 为什么在这里复刻而不是 import：`docs/store.js` 的同名函数是**私有**的，
 * 本 worktree 的改动范围不允许去改它、也不该为它开一个 export 面。
 *
 * @param {string} body
 * @returns {string}
 */
function stripContentHeading(body) {
  const text = String(body ?? '').replace(/\r\n?/g, '\n')
  const match = new RegExp(`^\\s*##\\s+${CONTENT_SECTION}\\s*(?:\\n|$)`).exec(text)
  if (match === null) return text
  return text.slice(match[0].length).replace(/^\n+/, '')
}

/**
 * 构造技能正文（含 `## 文件内容` 标题），交给 `renderShapedDoc` 作为 `body`。
 *
 * 与 `docs/store.js` 的 `#render` 一致：标题属于正文段，不属于文件头。
 *
 * @param {string} text
 * @returns {string}
 */
function withContentHeading(text) {
  return `## ${CONTENT_SECTION}\n\n${String(text ?? '').replace(/^\n+/, '')}`
}

/**
 * 从技能名派生稳定的 `doc_id`。
 *
 * 稳定（而不是随机）的理由：同名技能重复 `write` 或跨层 `promote` 时应保持
 * 同一身份，否则每次写入都生成新 `doc_id`，历史与引用会断裂。
 * 用名字而非 layer 派生，是为了 `promote` 后身份不变。
 *
 * @param {string} name
 * @returns {string}
 */
function docIdOf(name) {
  return `doc_${createHash('sha256').update(String(name), 'utf8').digest('hex').slice(0, 16)}`
}

/**
 * 判断一个层名是否合法。
 *
 * @param {unknown} layer
 * @returns {boolean}
 */
function isLayer(layer) {
  return typeof layer === 'string' && SKILL_LAYERS.includes(layer)
}

/**
 * 断言层名合法，否则抛 `E_INVALID_REQUEST`。
 *
 * @param {unknown} layer
 * @param {string} context
 * @returns {string}
 */
function assertLayer(layer, context) {
  if (!isLayer(layer)) {
    throw new MemoryError(ERR.INVALID_REQUEST, `${context}: unknown skill layer ${JSON.stringify(layer)}`, {
      layer,
      allowed: [...SKILL_LAYERS],
    })
  }
  return /** @type {string} */ (layer)
}

/**
 * 校验技能名是否"安全可用作文件名"（不含路径分隔符、不是 `..`、非空）。
 *
 * `read` / `archive` 的入参可能是归档名（带时间戳点号），所以这里**不**要求
 * kebab-case；只挡目录穿越。kebab 约束只在 `write` 与 `validate` 里加。
 *
 * @param {unknown} name
 * @param {string} context
 * @returns {string}
 */
function assertSafeName(name, context) {
  const text = typeof name === 'string' ? name.trim() : ''
  if (text.length === 0 || text === '.' || text === '..' || /[\\/]/.test(text) || text.includes('..')) {
    throw new MemoryError(ERR.INVALID_REQUEST, `${context}: unsafe skill name ${JSON.stringify(name)}`, { name })
  }
  return text
}

/**
 * 一个层的目录绝对路径。
 *
 * @param {string} root
 * @param {string} layer
 * @returns {string}
 */
function layerDir(root, layer) {
  return join(root, SKILL_DIR, layer)
}

/**
 * 一个技能文件的绝对路径。
 *
 * @param {string} root
 * @param {string} layer
 * @param {string} name
 * @returns {string}
 */
function skillPath(root, layer, name) {
  return join(layerDir(root, layer), `${name}.md`)
}

/**
 * 把 ISO 时间串压成文件名安全的片段。
 *
 * 例：`2026-10-28T10:00:00.000Z` → `20261028T100000000Z`。
 * 只替换非字母数字，保留可读性；不允许留下 `:` / `.`，否则 Windows 文件名非法。
 *
 * @param {string} at
 * @returns {string}
 */
function stampOf(at) {
  const compact = String(at ?? '').replace(/[^0-9A-Za-z]/g, '')
  return compact.length > 0 ? compact : 'unknown-time'
}

/**
 * 造一个技能存储句柄。
 *
 * @param {object} options
 * @param {string} options.root 文档工作区根（技能目录在 `<root>/skill/`）。
 * @param {() => string} [options.now] 取当前时间（ISO 字符串）。默认 `new Date().toISOString()`。
 * @param {{ commit: (input: { paths?: string[], message: string }) => unknown }} [options.git]
 *   可选的事件层。传了就尝试提交，失败**降级**（不抛错）。
 * @returns {object}
 */
export function createSkillStore(options) {
  if (options === null || typeof options !== 'object') {
    throw new MemoryError(ERR.INVALID_REQUEST, 'createSkillStore needs an options object')
  }
  const root = typeof options.root === 'string' ? options.root.trim() : ''
  if (root.length === 0) {
    throw new MemoryError(ERR.INVALID_REQUEST, 'createSkillStore needs a non-empty root')
  }
  const now = typeof options.now === 'function' ? options.now : () => new Date().toISOString()
  const git = options.git

  /**
   * 可选地提交一批路径。
   *
   * **提交失败不得抛错**（硬语义 7）。理由：技能是真相，git 只是历史；
   * 一次 `git commit` 失败（比如仓库被占用、git 不可用）不该让"技能已经
   * 正确落盘"这件事变成一次失败的写入。降级即可，历史下一轮补。
   *
   * @param {string[]} paths
   * @param {string} message
   */
  function commitSafe(paths, message) {
    if (git === undefined || git === null || typeof git.commit !== 'function') return
    try {
      git.commit({ paths, message })
    } catch {
      // 刻意吞掉：见上方注释。
    }
  }

  /**
   * 读一份技能文件的"原始形态"（body 仍含 `## 文件内容` 标题）。
   *
   * @param {string} layer
   * @param {string} name
   * @returns {{ meta: Record<string, unknown>, summary: string, body: string, history: { index: number, at: string, op: string, note: string }[], path: string, text: string } | undefined}
   */
  function readRaw(layer, name) {
    const path = skillPath(root, layer, name)
    if (!existsSync(path)) return undefined
    let text
    try {
      text = readFileSync(path, 'utf8')
    } catch {
      return undefined
    }
    const shaped = parseShapedDoc(text)
    // 认不出三部分形态：不装懂，返回 undefined（让调用方知道"这不是技能文件"）。
    if (shaped === undefined) return undefined
    return {
      meta: shaped.meta,
      summary: shaped.summary,
      body: shaped.body,
      history: shaped.history,
      path,
      text,
    }
  }

  /**
   * 把一条记录渲染成文件文本。
   *
   * @param {object} input
   * @param {string} input.name
   * @param {number} input.version
   * @param {string} input.createdAt
   * @param {string} input.updatedAt
   * @param {Record<string, unknown>} input.source
   * @param {string} input.summary
   * @param {string} input.body 已剥掉 `## 文件内容` 的纯正文。
   * @param {{ index: number, at: string, op: string, note: string }[]} input.history
   * @returns {string}
   */
  function renderSkill(input) {
    const meta = {
      doc_id: docIdOf(input.name),
      version: input.version,
      title: input.name,
      kind: 'skill',
      created_at: input.createdAt,
      updated_at: input.updatedAt,
    }
    for (const key of ['source_origin', 'source_path', 'source_url', 'source_repo']) {
      const value = input.source?.[key]
      if (value !== undefined && value !== null && String(value).trim().length > 0) {
        meta[key] = String(value).trim()
      }
    }
    return renderShapedDoc({
      meta: /** @type {Record<string, unknown>} */ (meta),
      summary: input.summary,
      relations: [],
      history: input.history,
      body: withContentHeading(input.body),
      metaComment: '',
      status: 'active',
    })
  }

  /**
   * 归档层里一个不冲突的"名字.时间戳"词干。
   *
   * 时间戳提供"不覆盖更早归档版本"的基本保证；同一时刻多次归档时再追加
   * `-2` / `-3`，保证绝不覆盖（要求 4 的"避免覆盖"是硬性的）。
   *
   * @param {string} name
   * @param {string} at
   * @returns {string}
   */
  function uniqueArchiveStem(name, at) {
    const base = `${name}.${stampOf(at)}`
    const dir = layerDir(root, ARCHIVE_LAYER)
    if (!existsSync(join(dir, `${base}.md`))) return base
    let index = 2
    while (existsSync(join(dir, `${base}-${index}.md`))) index += 1
    return `${base}-${index}`
  }

  /**
   * 把一个文件**原样移动**进归档层（不改内容），返回新路径。
   *
   * 用 `renameSync`（同一 `root` 之下，同卷）保证"只移动、不改内容"：
   * 重命名不重写字节，天然满足硬语义 5。跨卷时 rename 会失败 —— 但技能
   * 目录与归档目录一定同根，不存在跨卷。
   *
   * @param {{ name: string, layer: string }} input
   * @returns {string} 归档后的绝对路径。
   */
  function moveToArchive(input) {
    const sourcePath = skillPath(root, input.layer, input.name)
    if (!existsSync(sourcePath)) {
      throw new MemoryError(ERR.NOT_FOUND, `no skill file to archive at ${JSON.stringify(sourcePath)}`, {
        name: input.name,
        layer: input.layer,
      })
    }
    const dir = layerDir(root, ARCHIVE_LAYER)
    mkdirSync(dir, { recursive: true })
    const stem = uniqueArchiveStem(input.name, now())
    const destPath = join(dir, `${stem}.md`)
    renameSync(sourcePath, destPath)
    return destPath
  }

  /**
   * 校验一条"将要落盘"的技能记录。
   *
   * 返回**全部**理由（不是只返回第一条）：调用方一次就能看到所有要改的点，
   * 而不必"改一条报一条"地往返。
   *
   * @param {object} record
   * @returns {{ ok: true } | { ok: false, reasons: string[] }}
   */
  function validate(record) {
    const input = record ?? {}
    /** @type {string[]} */
    const reasons = []

    const name = typeof input.name === 'string' ? input.name.trim() : ''
    if (name.length === 0) reasons.push('name 缺失：技能名必填')
    else if (!NAME_PATTERN.test(name)) reasons.push(`name 不合法：${JSON.stringify(name)} 必须是 kebab-case（小写字母/数字，短横线连接）`)

    if (typeof input.summary !== 'string' || input.summary.trim().length === 0) {
      reasons.push('summary 缺失：摘要必填（回答"该技能做什么、何时使用"）')
    }

    const source = input.source
    if (source === null || typeof source !== 'object') {
      reasons.push('source 缺失：来源必须标注（source_origin 与 source_path/source_url）')
    } else {
      const origin = source.source_origin
      if (origin === undefined || origin === null || String(origin).trim().length === 0) {
        reasons.push('source.source_origin 缺失：必须标明来源为 session 或 web')
      } else if (origin !== 'session' && origin !== 'web') {
        reasons.push(`source.source_origin 不合法：${JSON.stringify(origin)} 只能是 session 或 web`)
      }
      const hasPath = source.source_path !== undefined && source.source_path !== null && String(source.source_path).trim().length > 0
      const hasUrl = source.source_url !== undefined && source.source_url !== null && String(source.source_url).trim().length > 0
      if (!hasPath && !hasUrl) {
        reasons.push('source 缺少可定位来源：source_path 与 source_url 至少要有一个非空')
      }
    }

    if (typeof input.body !== 'string' || input.body.trim().length === 0) {
      reasons.push('body 缺失：正文不能为空（技能是待执行步骤）')
    }

    return reasons.length === 0 ? { ok: true } : { ok: false, reasons }
  }

  /**
   * 列出某一层（或全部层）的技能。
   *
   * @param {{ layer?: string }} [input]
   * @returns {{ name: string, summary: string, source_origin: string, path: string, layer: string }[]}
   */
  function list(input = {}) {
    const layers = input.layer === undefined ? [...SKILL_LAYERS] : [assertLayer(input.layer, 'list')]
    /** @type {{ name: string, summary: string, source_origin: string, path: string, layer: string }[]} */
    const entries = []
    for (const layer of layers) {
      const dir = layerDir(root, layer)
      if (!existsSync(dir)) continue
      /** @type {import('node:fs').Dirent[]} */
      let dirents
      try {
        dirents = readdirSync(dir, { withFileTypes: true })
      } catch {
        continue
      }
      /** @type {{ name: string, summary: string, source_origin: string, path: string, layer: string }[]} */
      const local = []
      for (const dirent of dirents) {
        if (!dirent.isFile()) continue
        if (!dirent.name.endsWith('.md')) continue
        if (dirent.name.startsWith('.')) continue
        const name = dirent.name.slice(0, -'.md'.length)
        const path = join(dir, dirent.name)
        let summary = ''
        let sourceOrigin = ''
        try {
          const shaped = parseShapedDoc(readFileSync(path, 'utf8'))
          if (shaped !== undefined) {
            summary = shaped.summary
            sourceOrigin = String(shaped.meta.source_origin ?? '')
          }
        } catch {
          // 读不出就当空摘要，不因为一个坏文件让整份列表失败。
        }
        local.push({ name, summary, source_origin: sourceOrigin, path, layer })
      }
      local.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
      entries.push(...local)
    }
    return entries
  }

  /**
   * 读一份技能。
   *
   * @param {{ layer?: string, name?: string }} input
   * @returns {{ meta: Record<string, unknown>, summary: string, body: string, text: string } | undefined}
   */
  function read(input = {}) {
    const layer = assertLayer(input.layer, 'read')
    const name = assertSafeName(input.name, 'read')
    const raw = readRaw(layer, name)
    if (raw === undefined) return undefined
    return {
      meta: raw.meta,
      summary: raw.summary,
      body: stripContentHeading(raw.body),
      text: raw.text,
    }
  }

  /**
   * 写入一份技能（新建或整篇覆盖）。
   *
   * @param {object} input
   * @param {string} input.layer
   * @param {string} input.name
   * @param {string} input.body
   * @param {string} input.summary
   * @param {{ source_origin: string, source_path?: string, source_url?: string, source_repo?: string }} input.source
   * @param {string} [input.actor]
   * @returns {{ path: string, created: boolean }}
   */
  function write(input = {}) {
    const layer = assertLayer(input.layer, 'write')

    // 用一个统一的 record 形状跑 `validate`：name / summary / source / body
    // 的判据只有一份实现，write 与 validate 不可能各说各话。
    const record = { name: input.name, summary: input.summary, source: input.source, body: input.body }
    const verdict = validate(record)
    if (verdict.ok === false) {
      throw new MemoryError(ERR.INVALID_REQUEST, `invalid skill record: ${verdict.reasons.join('; ')}`, {
        reasons: verdict.reasons,
        name: input.name,
        layer,
      })
    }

    const name = /** @type {string} */ (record.name).trim()
    const summary = /** @type {string} */ (record.summary).trim()
    const body = /** @type {string} */ (record.body)
    const source = /** @type {Record<string, unknown>} */ (record.source)

    const path = skillPath(root, layer, name)
    const previous = existsSync(path) ? readRaw(layer, name) : undefined
    const at = String(now())

    const version = previous === undefined ? 1 : Number(previous.meta.version ?? 1) + 1
    const createdAt = previous === undefined ? at : String(previous.meta.created_at ?? at)
    const history = previous?.history ?? []
    const nextIndex = history.reduce((max, row) => Math.max(max, Number(row.index) || 0), 0) + 1
    const op = previous === undefined ? 'create' : 'update'
    const note = previous === undefined && typeof input.actor === 'string' && input.actor.trim().length > 0
      ? `由 ${input.actor.trim()} 创建`
      : ''

    const text = renderSkill({
      name,
      version,
      createdAt,
      updatedAt: at,
      source,
      summary,
      body,
      history: [{ index: nextIndex, at, op, note }, ...history],
    })

    mkdirSync(layerDir(root, layer), { recursive: true })
    writeFileSync(path, text, 'utf8')
    commitSafe([path], `记忆技能：${op === 'create' ? '新建' : '更新'} ${layer}/${name}`)

    return { path, created: previous === undefined }
  }

  /**
   * 把一份技能从一层晋升到另一层（默认「暂存」→「使用」）。
   *
   * 硬语义 4：目标层若已有同名文件，**必须**先把它移入「归档」（文件名带时间戳
   * 后缀），再写入新版本。见模块头"为什么 promote 必须先归档旧版"。
   *
   * 语义是"移动"而非"复制"：晋升成功后源层不再保留同名文件。
   *
   * @param {{ name?: string, from?: string, to?: string }} [input]
   * @returns {{ path: string, archived?: string }}
   */
  function promote(input = {}) {
    const name = assertSafeName(input.name, 'promote')
    const from = assertLayer(input.from ?? '暂存', 'promote.from')
    const to = assertLayer(input.to ?? '使用', 'promote.to')
    if (from === to) {
      throw new MemoryError(ERR.INVALID_REQUEST, `promote: from and to are the same layer ${JSON.stringify(from)}`, {
        from,
        to,
      })
    }

    const sourcePath = skillPath(root, from, name)
    const raw = readRaw(from, name)
    if (raw === undefined) {
      throw new MemoryError(ERR.NOT_FOUND, `no skill to promote at ${JSON.stringify(sourcePath)}`, { name, from })
    }

    // 1) 目标层同名旧版先归档 —— 顺序不能反（先归档、后写入）。
    const destPath = skillPath(root, to, name)
    let archived
    if (existsSync(destPath)) archived = moveToArchive({ name, layer: to })

    // 2) 以源文件内容为蓝本，写出一份新的目标层版本（版本号 +1，记一条历史）。
    const at = String(now())
    const version = Number(raw.meta.version ?? 1) + 1
    const createdAt = String(raw.meta.created_at ?? at)
    const nextIndex = raw.history.reduce((max, row) => Math.max(max, Number(row.index) || 0), 0) + 1
    const text = renderSkill({
      name,
      version,
      createdAt,
      updatedAt: at,
      source: raw.meta,
      summary: raw.summary,
      body: stripContentHeading(raw.body),
      history: [{ index: nextIndex, at, op: 'promote', note: `${from} → ${to}` }, ...raw.history],
    })
    mkdirSync(layerDir(root, to), { recursive: true })
    writeFileSync(destPath, text, 'utf8')

    // 3) 源层文件移除（晋升是移动）。
    rmSync(sourcePath, { force: true })

    commitSafe(
      [...(archived === undefined ? [] : [archived]), destPath, sourcePath],
      `记忆技能：晋升 ${from}/${name} → ${to}`,
    )

    return archived === undefined ? { path: destPath } : { path: destPath, archived }
  }

  /**
   * 把一份技能移入「归档」层，**只移动、不改内容**（硬语义 5）。
   *
   * @param {{ name?: string, layer?: string }} [input]
   * @returns {{ path: string }} 归档后的文件路径。
   */
  function archive(input = {}) {
    const name = assertSafeName(input.name, 'archive')
    const layer = assertLayer(input.layer ?? '使用', 'archive')
    const destPath = moveToArchive({ name, layer })
    commitSafe([destPath, skillPath(root, layer, name)], `记忆技能：归档 ${layer}/${name}`)
    return { path: destPath }
  }

  return {
    /** @returns {readonly string[]} */
    layers() {
      return SKILL_LAYERS
    },
    list,
    read,
    write,
    promote,
    archive,
    validate,
  }
}
