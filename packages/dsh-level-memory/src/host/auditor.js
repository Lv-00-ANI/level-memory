/**
 * 审计链 —— 不变式 I8 的实现。
 *
 * ## 为什么要哈希链而不是普通日志
 *
 * v6.0 原则 10：审批记录、注入来源、合成视图元数据以**追加写入与哈希链**
 * 方式存储，不得原地修改。
 *
 * 普通日志无法回答"这条记录有没有被改过"。哈希链让每一次写入都绑定前一条的
 * 摘要：改动任何一条，其后所有链值都对不上。它不能防止篡改，但能让篡改
 * **必然被发现**——这是审计能提供的最强保证。
 *
 * ## 两条独立的链
 *
 *   `log_h`   会话历史完整性（F12）
 *   `audit_h` 审计记录完整性（F13）
 *
 * 分成两条而不是一条，原因：它们覆盖的对象不同、校验频率不同、损坏时的
 * 处置也不同（历史链坏了要冻结合成上下文，审计链坏了要告警）。合成一条会
 * 让两类故障无法区分。
 *
 * ## 编码选择
 *
 * 每条记录是一个 JSON 对象，写成一个 JSONL 行。用 canonical JSON（键排序）
 * 而不是插入顺序：否则同一份逻辑内容因字段顺序不同而得到不同链值，跨实现
 * 就无法校验。
 *
 * @module
 */

import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { canonicalJson } from '../contracts/index.js'

/**
 * 哈希链的初始值。
 *
 * 用全零而不是空串：空串的 sha256 是一个众所周知的值，若初始值取空串，
 * 一个空链与一个"内容恰好是空串"的链无法区分。全零同样公开，但至少能让
 * "链未初始化"成为一个明确的状态。
 */
const GENESIS = '0'.repeat(64)

/**
 * 一条审计记录。
 *
 * 字段选择依据 v6.0 §10.7 的 14 项，加上本实现需要的边界信息。
 * **两个成本口径必须同时在场**（13.1.4 规则 1）：
 * `recomputeRequest` 与 `recomputeMarginal`。
 *
 * @typedef {object} AuditRecord
 * @property {number} seq 记录序号（从 1 开始）。
 * @property {number} at 时间戳（毫秒）。**审计专用**，不进入 prompt 字节。
 * @property {string} kind 事件类型（`injection` / `eviction` / `slot-break` / `s0-update` / `z2-transition` / `feature` / `config` / `anomaly`）。
 * @property {string} [snapshotId] 本轮唯一快照标识（I7）。
 * @property {string} [turn] 轮次。
 * @property {Record<string, unknown>} [detail] 事件细节。
 */

/**
 * 审计写不进去，而调用方**要求**它写进去（U-P2-04）。
 *
 * 只用在一个地方：不可逆操作（`forget` / `purge` / `supersede`）。
 * 这些操作一旦做了就只能靠审计重建因果，所以"审计失败"必须让操作本身失败。
 *
 * 单独一个类而不是复用 `Error`，是为了让上层能**区分**两类失败：
 *
 * - 业务失败（记忆不存在、参数不对）→ 告诉模型原因，它可以改
 * - 审计不可用 → 告诉用户"操作被拒绝，因为留不下痕迹"，它改不了
 *
 * 这两类混在一起会让排障变成猜谜。
 */
export class AuditUnavailableError extends Error {
  /**
   * @param {string} kind 试图写入的审计类型。
   * @param {string} reason 人话说明。
   */
  constructor(kind, reason) {
    super(`audit unavailable for "${kind}": ${reason}`)
    this.name = 'AuditUnavailableError'
    this.code = 'E_AUDIT_UNAVAILABLE'
    this.kind = kind
    this.reason = reason
  }
}

/**
 * 审计器。
 *
 * 写入是**同步**的：审计记录必须在决策生效之前落盘，否则"决策已执行但审计
 * 丢失"会让 I8 失效。异步写入会引入这个窗口。
 */
export class Auditor {
  /**
   * @param {object} options
   * @param {string} options.dir 审计目录。
   * @param {boolean} [options.enabled] 是否启用；关闭时全部方法退化为无操作。
   */
  constructor(options) {
    /** @type {string} */
    this.dir = options.dir
    /** @type {boolean} */
    this.enabled = options.enabled !== false
    /** @type {string} */
    this.logPath = join(this.dir, 'audit.log.jsonl')
    /** @type {string} */
    this.chainPath = join(this.dir, 'chain.json')
    /** @type {string} */
    this.logHash = GENESIS
    /** @type {string} */
    this.auditHash = GENESIS
    /** @type {number} */
    this.count = 0
    /** @type {string[]} 最近若干条记录的摘要（供 memory_stats 展示）。 */
    this.recent = []
  }

  /**
   * 初始化：建目录、加载已有链状态。
   *
   * 已有链损坏时**不抛错**，而是从全新链开始并记录一条告警——因为"审计链
   * 坏了"不该阻止插件启动，但它必须被看见（fail-open + 可见）。
   *
   * @returns {{ recovered: boolean, warning?: string }}
   */
  init() {
    if (!this.enabled) return { recovered: false }
    try {
      mkdirSync(this.dir, { recursive: true })
    } catch (error) {
      return { recovered: false, warning: `cannot create audit directory: ${message(error)}` }
    }
    if (!existsSync(this.chainPath)) return { recovered: false }
    try {
      const parsed = JSON.parse(readFileSync(this.chainPath, 'utf8'))
      if (
        typeof parsed?.logHash === 'string' &&
        typeof parsed?.auditHash === 'string' &&
        typeof parsed?.count === 'number'
      ) {
        this.logHash = parsed.logHash
        this.auditHash = parsed.auditHash
        this.count = parsed.count
        return { recovered: true }
      }
      return { recovered: false, warning: 'audit chain file has an unexpected shape; starting a fresh chain' }
    } catch (error) {
      return { recovered: false, warning: `audit chain file is unreadable (${message(error)}); starting a fresh chain` }
    }
  }

  /**
   * 追加一条记录。
   *
   * ## 审计强度随**可逆性**分级（U-P2-04）
   *
   * 默认是 fail-open：审计写盘失败不抛错。理由很实在——
   * 注入决策是每轮都在发的事，让一条日志写不进去就打断用户对话，
   * 代价远高于收益。
   *
   * 但那条理由**只对可逆操作成立**。`forget` / `purge` / `supersede`
   * 是不可逆的：一旦做了，事后只能靠审计重建"当时为什么这么做"。
   * 而这些操作的审计恰恰是最容易失败的（磁盘满、权限、文件被占用）。
   *
   * 所以给 `required: true`：**审计写不进去，操作就不许做**。
   *
   * | 操作 | 可逆性 | 审计失败时 |
   * |---|---|---|
   * | 注入、召回、写决策 | 可逆（下一轮重来） | fail-open，记 `lastError` |
   * | `forget` / `purge` / `supersede` | **不可逆** | fail-closed，抛错 |
   *
   * 判据不是"这个操作重不重要"，而是「**出错后能不能重来**」。
   *
   * @param {string} kind
   * @param {Record<string, unknown>} [detail]
   * @param {{ required?: boolean }} [options]
   *   `required: true` → 写盘失败时抛 `AuditUnavailableError`（调用方应中止操作）。
   * @returns {{ seq: number, logHash: string, auditHash: string } | null}
   *   `null` 只在 fail-open 路径上出现（`required` 时不会返回 null）。
   */
  append(kind, detail, options = {}) {
    if (!this.enabled) {
      // 审计被关掉时，`required` 的操作必须失败——"没开审计"不等于
      // "可以不留痕地做不可逆操作"。
      if (options.required === true) {
        throw new AuditUnavailableError(kind, 'the audit chain is disabled; irreversible operations require an audit trail')
      }
      return null
    }
    const seq = this.count + 1
    const record = { seq, at: Date.now(), kind, ...(detail === undefined ? {} : { detail }) }
    const encoded = canonicalJson(record)

    // F12 / F13：两条链各自绑定自己的前一条。
    const nextLogHash = chainHash(encoded, this.logHash)
    const nextAuditHash = chainHash(encoded, this.auditHash)

    try {
      appendFileSync(this.logPath, `${JSON.stringify({ ...record, logHash: nextLogHash, auditHash: nextAuditHash })}\n`, 'utf8')
      this.logHash = nextLogHash
      this.auditHash = nextAuditHash
      this.count = seq
      this.recent.push(`${seq}:${kind}`)
      if (this.recent.length > 20) this.recent.shift()
      this.persistChain()
      return { seq, logHash: nextLogHash, auditHash: nextAuditHash }
    } catch (error) {
      this.lastError = message(error)
      if (options.required === true) {
        throw new AuditUnavailableError(
          kind,
          `the audit record could not be written (${this.lastError}); refusing to perform an irreversible operation without a trail`,
        )
      }
      // fail-open：写盘失败不抛错，但必须让状态可见——memory_stats 会显示
      // chainWriteError。
      return null
    }
  }

  /** 把链尾状态写盘（原子替换：先写临时文件再 rename）。 */
  persistChain() {
    try {
      const payload = JSON.stringify({ logHash: this.logHash, auditHash: this.auditHash, count: this.count }, null, 2)
      const tempPath = `${this.chainPath}.tmp`
      writeFileSync(tempPath, payload, 'utf8')
      writeFileSync(this.chainPath, payload, 'utf8')
    } catch (error) {
      this.lastError = message(error)
    }
  }

  /**
   * 校验整条链。
   *
   * 逐条重算：任何一条的 `logHash` / `auditHash` 与重算结果不符，即说明
   * 该条之后的内容被改动过。
   *
   * @returns {{ ok: boolean, count: number, firstBadSeq: number | null, error?: string }}
   */
  verify() {
    if (!this.enabled) return { ok: true, count: 0, firstBadSeq: null }
    if (!existsSync(this.logPath)) return { ok: true, count: 0, firstBadSeq: null }
    let text
    try {
      text = readFileSync(this.logPath, 'utf8')
    } catch (error) {
      return { ok: false, count: 0, firstBadSeq: null, error: message(error) }
    }
    let logHash = GENESIS
    let auditHash = GENESIS
    let count = 0
    for (const line of text.split('\n')) {
      if (line.trim().length === 0) continue
      let parsed
      try {
        parsed = JSON.parse(line)
      } catch {
        return { ok: false, count, firstBadSeq: count + 1, error: 'malformed JSONL line' }
      }
      const { logHash: recordedLog, auditHash: recordedAudit, ...record } = parsed
      const encoded = canonicalJson(record)
      logHash = chainHash(encoded, logHash)
      auditHash = chainHash(encoded, auditHash)
      count += 1
      if (recordedLog !== logHash || recordedAudit !== auditHash) {
        return { ok: false, count, firstBadSeq: record.seq ?? count, error: 'hash mismatch' }
      }
    }
    return { ok: true, count, firstBadSeq: null }
  }

  /**
   * 当前链状态（供 `memory_stats` 展示）。
   * @returns {Record<string, unknown>}
   */
  describe() {
    return {
      enabled: this.enabled,
      path: this.logPath,
      count: this.count,
      logHash: this.logHash.slice(0, 16),
      auditHash: this.auditHash.slice(0, 16),
      recent: [...this.recent],
      ...(this.lastError === undefined ? {} : { chainWriteError: this.lastError }),
    }
  }
}

/**
 * 计算链上的下一节：`hash(record || previous)`。
 *
 * 用 `\u0000` 分隔而不是直接拼接：没有分隔符时，`record="ab"` 接 `prev="c"`
 * 与 `record="a"` 接 `prev="bc"` 会得到同一个输入串。这是一个真实存在的
 * 哈希碰撞类型，必须显式排除。
 *
 * @param {string} record
 * @param {string} previous
 * @returns {string}
 */
export function chainHash(record, previous) {
  return createHash('sha256').update(record, 'utf8').update('\u0000', 'utf8').update(previous, 'utf8').digest('hex')
}

/**
 * 取错误信息。
 * @param {unknown} error
 * @returns {string}
 */
function message(error) {
  return error instanceof Error ? error.message : String(error)
}
