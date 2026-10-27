/**
 * 脱敏规则的三类补全（U-P2-10）。
 *
 * ## 背景
 *
 * 原来的规则集只覆盖"凭据"：API key、JWT、PEM、`password=xxx`、身份证、手机。
 * 实测发现有**三类风险面完全漏过**：
 *
 * | 遗漏 | 例子 |
 * |---|---|
 * | 连接串里内嵌的密码 | `postgres://admin:hunter2@db.internal/prod` |
 * | 带分隔符的卡号 | `6222 0212 3456 7890 123`（旧的 id-card 只认连写 18 位） |
 * | 家目录路径里的用户名 | `/home/alice/.ssh/id_rsa` |
 *
 * ## 补全时发现的两件事
 *
 * 1. **不是所有命中都该整段抹掉**。连接串抹掉整条会丢掉"连的是哪个库"；
 *    路径抹掉整条会丢掉".ssh/id_rsa 这个位置有个私钥"。所以规则支持
 *    `replace`：只抹中间那一段 / 只抹身份。
 * 2. **收紧比覆盖更重要**。卡号规则最初写 3 组起（12 位），会把
 *    `2020 2021 2022` 当卡号——一句带年份的话被整段抹掉，比漏掉一个
 *    冷门卡种糟得多。所以收紧到 4 组起。
 *
 * @module test/contract/sanitize-risk-categories.spec
 */

import { test, describe } from 'node:test'
import assert from 'node:assert/strict'

import { redactSecrets, sanitizeForWrite } from '../../src/contract/sanitize.js'

describe('连接串：只抹密码，保留"连的是哪个库"', () => {
  test('postgres 连接串里的密码被抹掉', () => {
    const { text, hits } = redactSecrets('postgres://admin:hunter2@db.internal:5432/prod')
    assert.ok(hits.includes('connection-password'))
    assert.ok(!text.includes('hunter2'), 'the password must not survive')
    assert.ok(text.includes('postgres://admin:'), 'the user must stay readable')
    assert.ok(text.includes('@db.internal:5432/prod'), 'the host and database must stay readable')
  })

  test('redis / mysql / mongodb 同样适用', () => {
    for (const uri of [
      'redis://default:s3cretpw@cache:6379/0',
      'mysql://root:rootpw@127.0.0.1:3306/app',
      'mongodb://app:mongopw@cluster.example.net/db',
    ]) {
      const { text, hits } = redactSecrets(uri)
      assert.ok(hits.includes('connection-password'), `should catch ${uri}`)
      assert.ok(!/s3cretpw|rootpw|mongopw/.test(text), `password must be gone: ${text}`)
    }
  })

  test('没有密码的连接串不动（不误报）', () => {
    const uri = 'postgres://admin@db.internal/prod'
    const { text, hits } = redactSecrets(uri)
    assert.equal(text, uri)
    assert.equal(hits.length, 0)
  })

  test('普通 URL 不动', () => {
    const uri = 'https://example.com/docs/api'
    assert.equal(redactSecrets(uri).text, uri)
  })
})

describe('卡号：带分隔符的也要认', () => {
  test('空格分组的卡号', () => {
    const { text, hits } = redactSecrets('卡号 6222 0212 3456 7890 123')
    assert.ok(hits.includes('card-number'))
    assert.ok(!text.includes('6222'), 'the digits must be gone')
    assert.ok(text.includes('卡号'), 'surrounding prose must stay')
  })

  test('连字符分组的卡号', () => {
    const { text, hits } = redactSecrets('4111-1111-1111-1111')
    assert.ok(hits.includes('card-number'))
    assert.ok(!text.includes('4111'))
  })

  test('连写 16 位卡号', () => {
    const { text, hits } = redactSecrets('卡 4111111111111111')
    assert.ok(hits.includes('card-number'))
    assert.ok(!text.includes('4111111111111111'))
  })

  test('**年份序列不算卡号**（误报回归）', () => {
    // 这条是最重要的：3 组 12 位会让"2020 2021 2022 三年的数据"被整段抹掉。
    for (const text of ['2020 2021 2022 三年的数据', '2019 2020 2021', '1998 1999 2000 2001']) {
      const result = redactSecrets(text)
      assert.equal(result.text, text, `must not touch year sequences: ${text}`)
      assert.equal(result.hits.length, 0)
    }
  })

  test('普通数字不动（日期、版本、IP、端口）', () => {
    for (const text of ['2026-10-27 23:30 完成', 'pnpm 版本 9.12.0', '服务跑在 192.168.1.100:8080', '耗时 1234 ms']) {
      const result = redactSecrets(text)
      assert.equal(result.text, text, `must not touch: ${text}`)
    }
  })
})

describe('家目录路径：只抹用户名，保留路径结构', () => {
  test('Linux 家目录', () => {
    const { text, hits } = redactSecrets('配置在 /home/alice/.ssh/id_rsa')
    assert.ok(hits.includes('user-name'))
    assert.ok(!text.includes('alice'), 'the user name must be gone')
    assert.ok(text.includes('/home/'), 'the path prefix stays')
    assert.ok(text.includes('.ssh/id_rsa'), 'the path tail stays — it carries the meaning')
  })

  test('macOS 家目录', () => {
    const { text, hits } = redactSecrets('/Users/bob/Library/keys')
    assert.ok(hits.includes('user-name'))
    assert.ok(!text.includes('bob'))
    assert.ok(text.includes('Library/keys'))
  })

  test('Windows 家目录', () => {
    const { text, hits } = redactSecrets('C:\\Users\\carol\\AppData\\Roaming')
    assert.ok(hits.includes('user-name'))
    assert.ok(!text.includes('carol'))
    assert.ok(text.includes('AppData'))
  })

  test('波浪号写法', () => {
    const { text, hits } = redactSecrets('~dave/.ssh/id_rsa')
    assert.ok(hits.includes('user-name'))
    assert.ok(!text.includes('dave'))
    assert.ok(text.includes('.ssh/id_rsa'))
  })

  test('**普通路径不动**（不误报）', () => {
    for (const text of [
      '代码在 /usr/local/lib 下面',
      '配置看 /etc/nginx/nginx.conf',
      './src/index.js 是入口',
      'C:\\Program Files\\App\\bin',
    ]) {
      const result = redactSecrets(text)
      assert.equal(result.text, text, `must not touch: ${text}`)
    }
  })
})

describe('sanitizeForWrite：三类新规则也走写入闸门的同一入口', () => {
  test('只有一条连接串 → 脱敏后没剩实质内容 → dropped', () => {
    const result = sanitizeForWrite('postgres://admin:hunter2@db/prod')
    assert.equal(result.dropped, false, '连接串抹掉密码后仍有 host 信息，不该整条丢')
    assert.ok(result.hits.includes('connection-password'))
  })

  test('只有一条卡号 → dropped', () => {
    const result = sanitizeForWrite('6222 0212 3456 7890 123')
    assert.equal(result.dropped, true, 'a body that is nothing but a card number should be dropped')
  })

  test('只有一条家目录路径 → 不是 dropped（路径结构仍有信息）', () => {
    const result = sanitizeForWrite('/home/alice/.ssh/id_rsa')
    assert.equal(result.dropped, false)
    assert.ok(result.body.includes('.ssh/id_rsa'))
  })
})
