/**
 * 技能检索与下载的**工具面**（规范 §9.1 / §9.2）。
 *
 * ## 这个模块只做两件事
 *
 * 1. 把"搜索"限制成一个**查询词**，不接受 URL；
 * 2. 把"下载"限制成**单个文件、单个目标目录、单次一个**，并且**自己再校验一遍主机**。
 *
 * ## 为什么"双重校验"是硬要求
 *
 * 规范 §9.2 的原文要求下载工具**不得**仅依赖上一步的校验结果。原因很直接：
 * 模型可以自己拼一个 URL 传给下载工具，而搜索那一层的白名单管不到这条路径。
 *
 * 所以 `stageDownload` 内部**必须**重新调用 `isAllowedUrl` —— 即使调用方声称
 * "已经校验过"。测试里直接传恶意 URL 来证明这一点。
 *
 * ## 为什么主机比较不许用 `endsWith`
 *
 * `evil-github.com` 的结尾是 `github.com`。用后缀匹配等于把白名单变成
 * "任何以 github.com 结尾的域名"，而攻击者只要注册这样一个域名即可。
 * 所以比较的是 **host 的精确相等**。
 *
 * @module tools/skill-fetch
 */

import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'

import { ERR, MemoryError } from '../contract/errors.js'

/**
 * 允许的代码托管主机。
 *
 * 只用精确匹配（见模块头）。新增主机要同时改这里的测试。
 */
export const ALLOWED_HOSTS = Object.freeze([
  'github.com',
  'raw.githubusercontent.com',
  'gitlab.com',
  'codeberg.org',
])

/** 单个技能文件的大小上限（技能是单文件，不该是大二进制）。 */
export const MAX_SKILL_BYTES = 1024 * 1024

/** 下载只能落到暂存层（规范 §6.2：网上来的只进暂存）。 */
export const STAGING_LAYER = '暂存'

/**
 * 校验一个 URL 是否可用于下载技能。
 *
 * @param {string} url
 * @returns {{ ok: true, host: string, url: string } | { ok: false, reason: string }}
 */
export function isAllowedUrl(url) {
  if (typeof url !== 'string' || url.trim().length === 0) {
    return { ok: false, reason: 'url must be a non-empty string' }
  }

  /** @type {URL} */
  let parsed
  try {
    parsed = new URL(url.trim())
  } catch {
    return { ok: false, reason: 'url is not a valid absolute URL' }
  }

  // 协议白名单：只允许 https。http 可被中间人改写；file/data/javascript 更不消说。
  if (parsed.protocol !== 'https:') {
    return { ok: false, reason: `only https is allowed, got ${parsed.protocol}` }
  }

  // 拒绝带用户信息的 URL：`https://user:pass@github.com/...` 会把人引到别处，
  // 且在日志里泄露凭据。
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    return { ok: false, reason: 'url must not contain user information' }
  }

  // 拒绝非默认端口：443 是 https 的默认端口，其他端口通常是内网服务或代理。
  if (parsed.port.length > 0 && parsed.port !== '443') {
    return { ok: false, reason: `non-default port is not allowed: ${parsed.port}` }
  }

  const host = parsed.hostname.toLowerCase()
  if (!ALLOWED_HOSTS.includes(host)) {
    return { ok: false, reason: `host is not in the allowlist: ${host}` }
  }

  return { ok: true, host, url: parsed.toString() }
}

/**
 * 把搜索请求限制成一个**查询词**。
 *
 * 规范 §9.2：搜索工具只接受查询词，不得接受任意 URL。若调用方传了 URL，
 * 说明它想绕过"先搜索再下载"的流程，直接拒绝。
 *
 * @param {{ query: string }} input
 * @returns {string}
 */
export function buildSearchQuery(input) {
  const raw = String(input?.query ?? '').trim()
  if (raw.length === 0) {
    throw new MemoryError(ERR.INVALID_REQUEST, 'query must be a non-empty string')
  }
  if (/:\/\//.test(raw) || /^www\./i.test(raw)) {
    throw new MemoryError(ERR.INVALID_REQUEST, 'query must be search terms, not a URL', {
      query: raw,
    })
  }
  // 站点限定：把搜索面收在开源代码托管平台上（规范 §9.1）。
  const sites = ALLOWED_HOSTS.map((host) => `site:${host}`).join(' OR ')
  return `${raw} (${sites}) skill filetype:markdown`
}

/**
 * 检索技能。**只返回清单，不落盘**（规范 §9.2）。
 *
 * @param {object} input
 * @param {string} input.query
 * @param {(query: string) => Promise<Array<{ name?: string, url: string, description?: string }>>} input.searchImpl
 * @returns {Promise<{ ok: true, results: Array<{ name: string, url: string, host: string, description: string }> }>}
 */
export async function searchSkills(input) {
  const query = buildSearchQuery({ query: input?.query })
  const raw = await input.searchImpl(query)
  const results = []
  for (const item of Array.isArray(raw) ? raw : []) {
    const checked = isAllowedUrl(String(item?.url ?? ''))
    // 不在白名单的结果直接丢弃，而不是标记为"不可用"再返回 ——
    // 让下游去过滤等于把校验责任外推。
    if (checked.ok === false) continue
    results.push({
      name: String(item?.name ?? ''),
      url: checked.url,
      host: checked.host,
      description: String(item?.description ?? ''),
    })
  }
  return { ok: true, results }
}

/**
 * 清洗调用方给的文件名，只保留安全的 basename。
 *
 * ## 为什么返回结构化失败而不是抛错
 *
 * `stageDownload` 的其它失败（URL 不合规、上游非 2xx、文件过大）都返回
 * `{ ok: false, reason }`。文件名不合法属于同一类"调用方给的输入不能用"，
 * 若这里抛异常，调用方就得写两套错误处理，而模型工具层最怕的就是"有的失败抛、
 * 有的失败返回"——漏一处就是未捕获异常。
 *
 * @param {string} filename
 * @returns {{ ok: true, name: string } | { ok: false, reason: string }}
 */
function safeFileName(filename) {
  const raw = String(filename ?? '').trim()
  if (raw.length === 0) {
    return { ok: false, reason: 'filename must be a non-empty string' }
  }
  // 先取 basename 去掉任何目录成分（Windows 上反斜杠也要处理）。
  const base = basename(raw.replace(/\\/g, '/')).trim()
  if (base.length === 0 || base === '.' || base === '..') {
    return { ok: false, reason: `filename must name a file, not a directory: ${JSON.stringify(raw)}` }
  }
  if (base.includes('..')) {
    return { ok: false, reason: `filename must not contain "..": ${JSON.stringify(base)}` }
  }
  if (!base.toLowerCase().endsWith('.md')) {
    return { ok: false, reason: `skill files must end with .md, got ${JSON.stringify(base)}` }
  }
  return { ok: true, name: base }
}

/**
 * 把一个 URL 的单个文件下载到 `<skillsRoot>/暂存/`。
 *
 * ## 三条不可让的约束
 *
 * 1. **目标路径由本函数构造**，不接受调用方给的绝对路径 —— 否则"只能写暂存区"
 *    这条约束就形同虚设。
 * 2. **自己再校验一遍 URL**（规范 §9.2 的第二道）。
 * 3. **一次一个文件**：签名只收单个 url，不做批量。
 *
 * @param {object} input
 * @param {string} input.url
 * @param {string} input.filename
 * @param {string} input.skillsRoot 技能根（`<docsRoot>/skill`）
 * @param {(url: string) => Promise<{ ok: boolean, status?: number, text: () => Promise<string> }>} input.fetchImpl
 * @returns {Promise<{ ok: true, staged: true, path: string, bytes: number } | { ok: false, reason: string }>}
 */
export async function stageDownload(input) {
  // 第二道校验：不信任调用方。
  const checked = isAllowedUrl(String(input?.url ?? ''))
  if (checked.ok === false) {
    return { ok: false, reason: `url rejected: ${checked.reason}` }
  }

  const named = safeFileName(input?.filename)
  if (named.ok === false) return { ok: false, reason: `filename rejected: ${named.reason}` }
  const targetDir = join(String(input.skillsRoot), STAGING_LAYER)
  const target = join(targetDir, named.name)

  // 目标必须在暂存目录内。`safeFileName` 已经取过 basename，这里是最后一道断言。
  if (!target.startsWith(targetDir)) {
    return { ok: false, reason: 'resolved path escaped the staging directory' }
  }

  /** @type {{ ok: boolean, status?: number, text: () => Promise<string> }} */
  let response
  try {
    response = await input.fetchImpl(checked.url)
  } catch (error) {
    return { ok: false, reason: `fetch failed: ${error instanceof Error ? error.message : String(error)}` }
  }

  if (response?.ok !== true) {
    return { ok: false, reason: `upstream returned status ${response?.status ?? 'unknown'}` }
  }

  const text = await response.text()
  const bytes = Buffer.byteLength(text, 'utf8')
  if (bytes > MAX_SKILL_BYTES) {
    return { ok: false, reason: `file too large: ${bytes} bytes (limit ${MAX_SKILL_BYTES})` }
  }

  mkdirSync(targetDir, { recursive: true })
  // 覆盖写：暂存区是候选池，同名覆盖是预期行为（调用方若想保留旧候选应先改名）。
  writeFileSync(target, text, 'utf8')
  return { ok: true, staged: true, path: target, bytes }
}

/**
 * 判断暂存目录是否已存在某个技能文件（接线方做同名冲突检查用）。
 *
 * @param {{ skillsRoot: string, filename: string }} input
 * @returns {boolean}
 */
export function isStaged(input) {
  const named = safeFileName(input?.filename)
  if (named.ok === false) return false
  return existsSync(join(String(input.skillsRoot), STAGING_LAYER, named.name))
}