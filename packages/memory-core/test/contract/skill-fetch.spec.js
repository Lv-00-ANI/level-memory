/**
 * 技能检索与下载工具面（规范 §9.1 / §9.2）的判据测试。
 *
 * 这个模块的价值全在"能不能被绕过"，所以测试的主体是**恶意输入**，
 * 而不是正常路径。
 *
 * @module test/contract/skill-fetch.spec
 */

import { test, describe, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  ALLOWED_HOSTS,
  MAX_SKILL_BYTES,
  buildSearchQuery,
  isAllowedUrl,
  isStaged,
  searchSkills,
  stageDownload,
} from '../../src/tools/skill-fetch.js'

/** @type {string} */
let base

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'dsh-fetch-'))
})

afterEach(() => {
  try {
    rmSync(base, { recursive: true, force: true })
  } catch {
    // Windows 上偶发句柄未释放。
  }
})

/** 造一个假的 fetch。 */
function fakeFetch(body, options = {}) {
  return async () => ({ ok: options.ok ?? true, status: options.status ?? 200, text: async () => body })
}

describe('isAllowedUrl：白名单必须是精确比较', () => {
  test('允许清单里的 https 主机', () => {
    for (const host of ALLOWED_HOSTS) {
      assert.equal(isAllowedUrl(`https://${host}/a/b.md`).ok, true, host)
    }
  })

  test('**后缀式绕过必须被拒**（evil-github.com）', () => {
    const result = isAllowedUrl('https://evil-github.com/x.md')
    assert.equal(result.ok, false)
    assert.match(/** @type {any} */ (result).reason, /allowlist/)
  })

  test('子域名也必须被拒（gist.github.com 不在清单里）', () => {
    assert.equal(isAllowedUrl('https://gist.github.com/x.md').ok, false)
  })

  test('http 被拒', () => {
    assert.equal(isAllowedUrl('http://github.com/x.md').ok, false)
  })

  test('file / data / javascript 协议被拒', () => {
    for (const url of ['file:///etc/passwd', 'data:text/plain,x', 'javascript:alert(1)']) {
      assert.equal(isAllowedUrl(url).ok, false, url)
    }
  })

  test('带用户信息的 URL 被拒', () => {
    assert.equal(isAllowedUrl('https://user:pass@github.com/x.md').ok, false)
  })

  test('非默认端口被拒，443 放行', () => {
    assert.equal(isAllowedUrl('https://github.com:8080/x.md').ok, false)
    assert.equal(isAllowedUrl('https://github.com:443/x.md').ok, true)
  })

  test('非法 / 空 URL 被拒', () => {
    assert.equal(isAllowedUrl('').ok, false)
    assert.equal(isAllowedUrl('not a url').ok, false)
    assert.equal(isAllowedUrl(/** @type {any} */ (undefined)).ok, false)
  })

  test('返回 host 已归一为小写', () => {
    const result = /** @type {any} */ (isAllowedUrl('https://GitHub.com/x.md'))
    assert.equal(result.ok, true)
    assert.equal(result.host, 'github.com')
  })
})

describe('buildSearchQuery：只收查询词，不收 URL', () => {
  test('普通查询词被限定到白名单站点', () => {
    const query = buildSearchQuery({ query: 'pnpm build' })
    assert.match(query, /pnpm build/)
    assert.match(query, /site:github\.com/)
  })

  test('**传 URL 直接抛错**（想绕过"先搜再下"）', () => {
    for (const query of ['https://github.com/x/y', 'ftp://a/b', 'www.example.com']) {
      assert.throws(() => buildSearchQuery({ query }), (error) => {
        assert.equal(/** @type {any} */ (error).code, 'E_INVALID_REQUEST')
        return true
      }, query)
    }
  })

  test('空查询抛错', () => {
    assert.throws(() => buildSearchQuery({ query: '   ' }), /non-empty/)
  })
})

describe('searchSkills：只返回清单，不落盘', () => {
  test('白名单外的结果被丢弃', async () => {
    const result = await searchSkills({
      query: 'x',
      searchImpl: async () => [
        { name: 'good', url: 'https://github.com/a/b.md', description: 'ok' },
        { name: 'evil', url: 'https://evil-github.com/c.md', description: 'bad' },
      ],
    })
    assert.equal(result.results.length, 1)
    assert.equal(result.results[0].name, 'good')
  })

  test('不产生任何文件', async () => {
    await searchSkills({
      query: 'x',
      searchImpl: async () => [{ name: 'a', url: 'https://github.com/a.md' }],
    })
    assert.deepEqual(readdirSync(base), [])
  })
})

describe('stageDownload：第二道校验与目标目录约束', () => {
  test('正常下载落到 暂存/ 下', async () => {
    const skillsRoot = join(base, 'skill')
    const result = await stageDownload({
      url: 'https://raw.githubusercontent.com/a/b/main/s.md',
      filename: 'my-skill.md',
      skillsRoot,
      fetchImpl: fakeFetch('# 技能\n'),
    })
    assert.equal(result.ok, true)
    assert.equal(existsSync(join(skillsRoot, '暂存', 'my-skill.md')), true)
    assert.equal(readFileSync(join(skillsRoot, '暂存', 'my-skill.md'), 'utf8'), '# 技能\n')
    assert.equal(isStaged({ skillsRoot, filename: 'my-skill.md' }), true)
  })

  test('**直接传恶意 URL 必须被拒**（第二道校验）', async () => {
    for (const url of ['https://evil-github.com/x.md', 'http://github.com/x.md', 'file:///etc/passwd']) {
      const result = await stageDownload({
        url,
        filename: 'x.md',
        skillsRoot: join(base, 'skill'),
        fetchImpl: fakeFetch('bad'),
      })
      assert.equal(result.ok, false, url)
      assert.match(/** @type {any} */ (result).reason, /url rejected/)
    }
    assert.equal(existsSync(join(base, 'skill')), false, '被拒绝时不得创建任何目录')
  })

  test('文件名里的路径成分被剥掉，不能逃出暂存目录', async () => {
    const skillsRoot = join(base, 'skill')
    const result = await stageDownload({
      url: 'https://github.com/a/b.md',
      filename: '../../../etc/evil.md',
      skillsRoot,
      fetchImpl: fakeFetch('x'),
    })
    assert.equal(result.ok, true)
    assert.equal(result.ok === true ? result.path : '', join(skillsRoot, '暂存', 'evil.md'))
  })

  test('非 .md 文件被拒', async () => {
    const result = await stageDownload({
      url: 'https://github.com/a/b.md',
      filename: 'evil.sh',
      skillsRoot: join(base, 'skill'),
      fetchImpl: fakeFetch('x'),
    })
    assert.equal(result.ok, false)
    assert.match(/** @type {any} */ (result).reason, /\.md/)
  })

  test('超过大小上限被拒', async () => {
    const result = await stageDownload({
      url: 'https://github.com/a/b.md',
      filename: 'big.md',
      skillsRoot: join(base, 'skill'),
      fetchImpl: fakeFetch('x'.repeat(MAX_SKILL_BYTES + 1)),
    })
    assert.equal(result.ok, false)
    assert.match(/** @type {any} */ (result).reason, /too large/)
  })

  test('上游非 2xx 被拒', async () => {
    const result = await stageDownload({
      url: 'https://github.com/a/b.md',
      filename: 'x.md',
      skillsRoot: join(base, 'skill'),
      fetchImpl: fakeFetch('nope', { ok: false, status: 404 }),
    })
    assert.equal(result.ok, false)
    assert.match(/** @type {any} */ (result).reason, /status 404/)
  })

  test('fetch 抛错被捕获为失败，不向上抛', async () => {
    const result = await stageDownload({
      url: 'https://github.com/a/b.md',
      filename: 'x.md',
      skillsRoot: join(base, 'skill'),
      fetchImpl: async () => {
        throw new Error('ECONNRESET')
      },
    })
    assert.equal(result.ok, false)
    assert.match(/** @type {any} */ (result).reason, /ECONNRESET/)
  })
})