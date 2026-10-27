/**
 * 内容仓库 —— 把 `MemoryRecord` 落成 markdown 文件，并从中还原。
 *
 * ## 契约（K1）
 *
 * 1. **文件是唯一真相**：`read()` 只依赖文件，不依赖索引；
 * 2. **原子写**：临时文件 + `rename`，断电不产生半个文件；
 * 3. **版本并存**：`<id>.md` 是最新版本，`<id>.v<N>.md` 是历史版本；
 * 4. **可全量扫描**：`scan()` 不依赖索引，供 `index rebuild` 使用。
 *
 * ## 版本文件为什么并存而不是覆盖
 *
 * 因为"被取代的记忆"要能被审计与回滚。覆盖写会让 `superseded_by` 指向一个
 * 已经不存在的正文。代价是磁盘上有历史副本，但那正是"内容可重建"的代价，
 * 由 `compact()` 在需要时显式回收（不是日常流程）。
 *
 * @module content/store
 */

import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { normalizeFrontmatter, parseMemoryFile, serializeMemoryFile } from './frontmatter.js'

/**
 * 记忆文件仓库。
 */
export class MemoryStore {
  /**
   * @param {object} options
   * @param {string} options.root 记忆根目录（`$MEMORY_HOME/memories`）。
   */
  constructor(options) {
    /** @type {string} */
    this.root = options.root
  }

  /** 目录布局：按记忆 id 的前两位分桶，避免单目录放几万个文件。 */
  get bucketsDir() {
    return join(this.root, 'by-id')
  }

  /**
   * 一条记忆的文件路径。
   *
   * @param {string} memoryId
   * @param {number} [version] 省略 = 最新版本文件。
   * @returns {string}
   */
  pathFor(memoryId, version) {
    const bucket = memoryId.replace(/^mem_/, '').slice(0, 2) || '00'
    const file = version === undefined ? `${memoryId}.md` : `${memoryId}.v${version}.md`
    return join(this.bucketsDir, bucket, file)
  }

  /**
   * 写入一条记忆（原子）。
   *
   * 顺序刻意是"先写版本副本，再写最新文件"：
   * - 若在两步之间断电，结果是**最新文件还是旧的、历史副本多了新的**——
   *   索引重建时会以最新文件为准，历史多一份无害；
   * - 反过来则会出现"最新文件已更新、历史副本缺失"，版本链断掉。
   *
   * @param {Record<string, unknown>} record 必须含 `memory_id` / `version` / `body`。
   * @returns {{ path: string, bytes: number }}
   */
  write(record) {
    const memoryId = /** @type {string} */ (record.memory_id)
    const version = /** @type {number} */ (record.version)
    const body = /** @type {string} */ (record.body ?? '')

    if (typeof memoryId !== 'string' || memoryId.length === 0) {
      throw new TypeError('record.memory_id is required')
    }
    if (!Number.isInteger(version) || version < 1) {
      throw new TypeError(`record.version must be a positive integer, got ${String(version)}`)
    }

    // frontmatter 不含正文；正文单独一段。
    const { body: _ignored, ...meta } = record
    const text = serializeMemoryFile(meta, body)

    const versionPath = this.pathFor(memoryId, version)
    const latestPath = this.pathFor(memoryId)
    this.#ensureDir(versionPath)

    this.#atomicWrite(versionPath, text)
    this.#atomicWrite(latestPath, text)
    return { path: latestPath, bytes: Buffer.byteLength(text, 'utf8') }
  }

  /**
   * 读一条记忆。
   *
   * @param {string} memoryId
   * @param {number} [version] 省略 = 最新版本。
   * @returns {{ frontmatter: Record<string, unknown>, body: string, path: string } | undefined}
   *   `undefined` 表示不存在（不是错误）。
   */
  read(memoryId, version) {
    const path = this.pathFor(memoryId, version)
    let text
    try {
      text = readFileSync(path, 'utf8')
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT') return undefined
      throw error
    }
    const parsed = parseMemoryFile(text)
    return {
      frontmatter: normalizeFrontmatter(parsed.frontmatter),
      body: parsed.body.replace(/\n$/, ''),
      path,
    }
  }

  /**
   * 一条记忆的全部历史版本号（升序）。
   *
   * @param {string} memoryId
   * @returns {number[]}
   */
  versions(memoryId) {
    const dir = join(this.bucketsDir, memoryId.replace(/^mem_/, '').slice(0, 2) || '00')
    let entries
    try {
      entries = readdirSync(dir)
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT') return []
      throw error
    }
    /** @type {number[]} */
    const out = []
    const prefix = `${memoryId}.v`
    for (const name of entries) {
      if (!name.startsWith(prefix) || !name.endsWith('.md')) continue
      const middle = name.slice(prefix.length, -'.md'.length)
      if (!/^\d+$/.test(middle)) continue
      out.push(Number.parseInt(middle, 10))
    }
    out.sort((a, b) => a - b)
    return out
  }

  /**
   * 全量扫描 —— 索引重建的唯一输入。
   *
   * **不依赖索引**：这是"删了索引还能恢复"的实现。
   * 单条文件损坏不会中断整体扫描：记进 `errors` 继续，最后一起报告。
   *
   * @returns {{ records: Record<string, unknown>[], errors: { path: string, message: string }[], scanned: number }}
   */
  scan() {
    /** @type {Record<string, unknown>[]} */
    const records = []
    /** @type {{ path: string, message: string }[]} */
    const errors = []
    let scanned = 0

    let buckets
    try {
      buckets = readdirSync(this.bucketsDir)
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT') {
        return { records, errors, scanned }
      }
      throw error
    }

    for (const bucket of buckets) {
      const bucketDir = join(this.bucketsDir, bucket)
      let entries
      try {
        if (!statSync(bucketDir).isDirectory()) continue
        entries = readdirSync(bucketDir)
      } catch {
        continue
      }
      for (const name of entries) {
        // 只读"最新版本文件"，跳过历史副本（`.v<N>.md`）。
        if (!name.endsWith('.md') || /\.v\d+\.md$/.test(name)) continue
        scanned += 1
        const path = join(bucketDir, name)
        try {
          const text = readFileSync(path, 'utf8')
          const parsed = parseMemoryFile(text)
          records.push({
            ...normalizeFrontmatter(parsed.frontmatter),
            body: parsed.body.replace(/\n$/, ''),
          })
        } catch (error) {
          errors.push({ path, message: error instanceof Error ? error.message : String(error) })
        }
      }
    }

    // 顺序稳定：按 memory_id 排，让重建结果可复现。
    records.sort((a, b) => {
      const left = String(a.memory_id)
      const right = String(b.memory_id)
      return left < right ? -1 : left > right ? 1 : 0
    })

    return { records, errors, scanned }
  }

  /**
   * 回收一条记忆的历史版本（**显式维护操作**，不是日常流程）。
   *
   * @param {string} memoryId
   * @param {number} keepFrom 保留从该版本起的历史（含）；更早的删除。
   * @returns {number} 删除的文件数。
   */
  compact(memoryId, keepFrom) {
    let removed = 0
    for (const version of this.versions(memoryId)) {
      if (version >= keepFrom) continue
      try {
        rmSync(this.pathFor(memoryId, version), { force: true })
        removed += 1
      } catch {
        // 删不掉就跳过：回收失败不该让调用方崩。
      }
    }
    return removed
  }

  /**
   * 确保目录存在。
   * @param {string} filePath
   */
  #ensureDir(filePath) {
    mkdirSync(dirname(filePath), { recursive: true })
  }

  /**
   * 原子写：写临时文件 → `rename`。
   *
   * `rename` 在同一文件系统上原子；临时文件用固定后缀，崩溃后残留可被清理。
   *
   * @param {string} target
   * @param {string} text
   */
  #atomicWrite(target, text) {
    const temp = `${target}.tmp`
    writeFileSync(temp, text, 'utf8')
    renameSync(temp, target)
  }
}
