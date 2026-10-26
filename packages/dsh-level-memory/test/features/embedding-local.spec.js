/**
 * `embeddingLocal` 的完整测试。
 *
 * ## 重点：不下载模型也能测什么
 *
 * 本模块**不下载、不内置模型**，所以测试要证明的是**校验与降级逻辑**正确，
 * 而不是"能算出向量"。后者需要真实模型文件，那属于用户环境的事。
 *
 * 能测的四类：
 *
 *   1. **目录检查**：缺文件、缺分词器、维度不符、哈希不符，各自的状态与原因
 *   2. **分词器**：用合成的 `tokenizer.json` 验证贪心最长匹配与特殊 token
 *   3. **mean pooling**：验证池化形状，以及"取错池化方式"不会静默通过
 *   4. **运行时探测**：两条路径（原生 / WASM）都缺失时给出可执行的原因
 *
 * ## 为什么第 3 类重要
 *
 * sentence-transformers 类模型的正确池化是 **mean**，不是取 `[CLS]`。取错
 * 池化方式**不会报错**，只会让向量落在错误的语义空间里——检索质量崩掉但
 * 一切看起来正常。所以必须有一条测试钉住池化的数学。
 */

import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'

import {
  MODEL_CATALOG,
  inspectModelDir,
  createTokenizer,
  loadTokenizer,
  meanPool,
  loadOnnxRuntime,
  activate,
  deactivate,
  getActive,
} from '../../src/features/embedding-local/index.js'

/** 建一个临时模型目录。 */
function makeModelDir(modelId, files = {}) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-models-'))
  const dir = join(root, modelId)
  mkdirSync(dir, { recursive: true })
  for (const [name, content] of Object.entries(files)) {
    if (content === null) continue
    writeFileSync(join(dir, name), content)
  }
  return { root, dir }
}

/** 一个最小的 WordPiece 风格 tokenizer.json。 */
function makeTokenizerJson(vocab = {}) {
  return JSON.stringify({
    model: {
      type: 'WordPiece',
      unk_token: '[UNK]',
      vocab: { '[UNK]': 0, '[CLS]': 1, '[SEP]': 2, ...vocab },
    },
  })
}

describe('embeddingLocal：目录检查', () => {
  test('目录不存在 → missing，并给出路径', () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-missing-'))
    try {
      const result = inspectModelDir({ modelsDir: root, modelId: 'bge-small-zh-v1.5' })
      assert.equal(result.state, 'missing')
      assert.match(result.detail, /model directory not found/)
      assert.ok(result.dir.includes('bge-small-zh-v1.5'))
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('缺 model.onnx → missing 并点名缺的文件', () => {
    const { root } = makeModelDir('bge-small-zh-v1.5', { 'tokenizer.json': makeTokenizerJson() })
    try {
      const result = inspectModelDir({ modelsDir: root, modelId: 'bge-small-zh-v1.5' })
      assert.equal(result.state, 'missing')
      assert.match(result.detail, /model file not found/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('缺 tokenizer.json → missing，且说明为什么需要它', () => {
    const { root } = makeModelDir('bge-small-zh-v1.5', { 'model.onnx': 'weights' })
    try {
      const result = inspectModelDir({ modelsDir: root, modelId: 'bge-small-zh-v1.5' })
      assert.equal(result.state, 'missing')
      assert.match(result.detail, /tokenizer file not found/)
      assert.match(result.detail, /tokenizer\.json/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('未知模型 → unknown 并列出已知模型', () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-unknown-'))
    try {
      const result = inspectModelDir({ modelsDir: root, modelId: 'not-a-model' })
      assert.equal(result.state, 'unknown')
      assert.match(result.detail, /known:/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('维度配错 → bad-config（维度错了相似度会失去意义）', () => {
    const { root } = makeModelDir('bge-small-zh-v1.5', {
      'model.onnx': 'weights',
      'tokenizer.json': makeTokenizerJson(),
    })
    try {
      const result = inspectModelDir({ modelsDir: root, modelId: 'bge-small-zh-v1.5', expectedDim: 384 })
      assert.equal(result.state, 'bad-config')
      assert.match(result.detail, /512/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('未配置哈希 → unverifiable（能用，但必须如实说明）', () => {
    const { root } = makeModelDir('bge-small-zh-v1.5', {
      'model.onnx': 'weights',
      'tokenizer.json': makeTokenizerJson(),
    })
    try {
      const result = inspectModelDir({ modelsDir: root, modelId: 'bge-small-zh-v1.5' })
      assert.equal(result.state, 'unverifiable')
      assert.equal(result.verified, false)
      assert.match(result.detail, /cannot be verified/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('哈希匹配 → ready 且 verified', () => {
    const content = 'weights'
    const expected = createHash('sha256').update(content).digest('hex')
    const { root } = makeModelDir('bge-small-zh-v1.5', {
      'model.onnx': content,
      'tokenizer.json': makeTokenizerJson(),
    })
    try {
      const result = inspectModelDir({ modelsDir: root, modelId: 'bge-small-zh-v1.5', expectedSha256: expected })
      assert.equal(result.state, 'ready')
      assert.equal(result.verified, true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('哈希不符 → corrupt 并拒绝（宁可不工作，也不用错的东西工作）', () => {
    const { root } = makeModelDir('bge-small-zh-v1.5', {
      'model.onnx': 'actual-content',
      'tokenizer.json': makeTokenizerJson(),
    })
    try {
      const result = inspectModelDir({
        modelsDir: root,
        modelId: 'bge-small-zh-v1.5',
        expectedSha256: 'a'.repeat(64),
      })
      assert.equal(result.state, 'corrupt')
      assert.match(result.detail, /sha256 mismatch/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('哈希格式非法 → bad-config（不只是 corrupt）', () => {
    const { root } = makeModelDir('bge-small-zh-v1.5', {
      'model.onnx': 'x',
      'tokenizer.json': makeTokenizerJson(),
    })
    try {
      const result = inspectModelDir({ modelsDir: root, modelId: 'bge-small-zh-v1.5', expectedSha256: 'tooshort' })
      assert.equal(result.state, 'bad-config')
      assert.match(result.detail, /64-character hex/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('embeddingLocal：分词器', () => {
  test('贪心最长匹配优先选长 token', () => {
    const tokenize = createTokenizer(
      JSON.parse(makeTokenizerJson({ 中: 10, 文: 11, 中文: 12, 检索: 13 })),
    )
    // "中文" 应当整体匹配（12），而不是拆成两个单字。
    const ids = tokenize('中文')
    assert.deepEqual(ids, [1, 12, 2], 'greedy longest-match must prefer the 2-char token over two 1-char tokens')
  })

  test('WordPiece 的 ## 续接前缀', () => {
    const tokenize = createTokenizer(
      JSON.parse(makeTokenizerJson({ play: 20, '##ing': 21 })),
    )
    const ids = tokenize('playing')
    assert.deepEqual(ids, [1, 20, 21, 2], 'the continuation piece must be looked up with the ## prefix')
  })

  test('未知字符映射到 UNK id', () => {
    const tokenize = createTokenizer(JSON.parse(makeTokenizerJson({ a: 30 })))
    const ids = tokenize('aΩ')
    assert.ok(ids.includes(0), 'unmapped characters must fall back to UNK')
  })

  test('自动加上 CLS 与 SEP', () => {
    const tokenize = createTokenizer(JSON.parse(makeTokenizerJson({ a: 30 })))
    const ids = tokenize('a')
    assert.equal(ids[0], 1, 'CLS must lead')
    assert.equal(ids[ids.length - 1], 2, 'SEP must trail')
  })

  test('输入被小写化', () => {
    const tokenize = createTokenizer(JSON.parse(makeTokenizerJson({ hello: 40 })))
    assert.deepEqual(tokenize('HELLO'), tokenize('hello'))
  })

  test('标点被拆成独立片段', () => {
    const tokenize = createTokenizer(JSON.parse(makeTokenizerJson({ a: 30, b: 31 })))
    const ids = tokenize('a,b')
    // a 与 b 各自命中，逗号落 UNK，总数说明确实拆开了。
    assert.ok(ids.length >= 5)
  })

  test('空输入返回空数组', () => {
    const tokenize = createTokenizer(JSON.parse(makeTokenizerJson()))
    assert.deepEqual(tokenize(''), [])
  })

  test('畸形 tokenizer.json 给出明确异常', () => {
    assert.throws(() => createTokenizer({}), /no `model` section/)
    assert.throws(() => createTokenizer({ model: {} }), /no `model\.vocab` table/)
  })

  test('loadTokenizer 读文件', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tok-'))
    try {
      const path = join(dir, 'tokenizer.json')
      writeFileSync(path, makeTokenizerJson({ a: 5 }), 'utf8')
      const tokenize = loadTokenizer(path)
      assert.equal(tokenize('a')[1], 5)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('loadTokenizer 对不存在的文件给出可读错误', () => {
    assert.throws(() => loadTokenizer(join(tmpdir(), 'nope-does-not-exist.json')), /cannot read tokenizer\.json/)
  })
})

describe('embeddingLocal：mean pooling', () => {
  test('对 [seqLen, dim] 求均值', () => {
    // 两个 token，dim = 2：[1,2] 与 [3,4] → 均值 [2,3]
    const pooled = meanPool(Float32Array.from([1, 2, 3, 4]), 2, 2)
    assert.deepEqual(Array.from(pooled), [2, 3])
  })

  test('单 token 时等于该向量本身', () => {
    const pooled = meanPool(Float32Array.from([5, 6, 7]), 1, 3)
    assert.deepEqual(Array.from(pooled), [5, 6, 7])
  })

  test('已池化输出（长度恰为 dim）直接使用', () => {
    // 这是 [1, dim] 的情况，调用方不会走 meanPool；但若走了也应当拿到原向量。
    const pooled = meanPool(Float32Array.from([9, 8, 7]), 1, 3)
    assert.deepEqual(Array.from(pooled), [9, 8, 7])
  })

  test('形状不足时退化为取尾部 dim 个（不崩）', () => {
    const pooled = meanPool(Float32Array.from([1, 2, 3, 4, 5, 6]), 10, 2)
    assert.equal(pooled.length, 2)
  })
})

describe('embeddingLocal：运行时探测', () => {
  test('探测返回可用性并说明用了哪条路径', async () => {
    const runtime = await loadOnnxRuntime()
    assert.equal(typeof runtime.available, 'boolean')
    if (runtime.available) {
      assert.ok(runtime.backend === 'node' || runtime.backend === 'wasm')
    } else {
      // 两条路径都不可用时，原因必须同时提到它们，用户才知道能装什么。
      assert.match(runtime.reason, /onnxruntime-node/)
      assert.match(runtime.reason, /onnxruntime-web/)
    }
  })
})

describe('embeddingLocal：激活的三态', () => {
  test('关闭时 disabled，且不触碰文件系统', async () => {
    const ctx = { dataDir: tmpdir(), log: () => {}, env: () => undefined }
    assert.deepEqual(await activate(ctx, { enabled: false }), { state: 'disabled' })
    assert.deepEqual(await activate(ctx, undefined), { state: 'disabled' })
    assert.equal(getActive(), null)
  })

  test('未知模型 → unavailable 并列出已知模型', async () => {
    const ctx = { dataDir: tmpdir(), log: () => {}, env: () => undefined }
    const state = await activate(ctx, { enabled: true, model: 'nope' })
    assert.equal(state.state, 'unavailable')
    assert.match(state.reason, /known models/)
  })

  test('模型缺失 → unavailable，并说明插件不下载模型', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-act-'))
    try {
      const ctx = { dataDir: dir, log: () => {}, env: () => undefined }
      const state = await activate(ctx, { enabled: true })
      assert.equal(state.state, 'unavailable')
      assert.match(state.reason, /does not download models/)
      // 必须给出放置路径，否则用户不知道文件该放哪。
      assert.match(state.reason, /models/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('哈希不符 → unavailable 且原因指向重新下载', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-act2-'))
    try {
      mkdirSync(join(dir, 'models', 'bge-small-zh-v1.5'), { recursive: true })
      writeFileSync(join(dir, 'models', 'bge-small-zh-v1.5', 'model.onnx'), 'x')
      writeFileSync(join(dir, 'models', 'bge-small-zh-v1.5', 'tokenizer.json'), makeTokenizerJson())
      const ctx = { dataDir: dir, log: () => {}, env: () => undefined }
      const state = await activate(ctx, { enabled: true, sha256: 'b'.repeat(64) })
      assert.equal(state.state, 'unavailable')
      assert.match(state.reason, /sha256 mismatch|cannot hash/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('deactivate 幂等', async () => {
    await assert.doesNotReject(() => deactivate())
    await assert.doesNotReject(() => deactivate())
    assert.equal(getActive(), null)
  })
})

describe('embeddingLocal：模型目录', () => {
  test('目录里的每个模型都声明了维度与分词器文件', () => {
    for (const [modelId, meta] of Object.entries(MODEL_CATALOG)) {
      assert.ok(typeof meta.dim === 'number' && meta.dim > 0, `${modelId} must declare a positive dim`)
      assert.ok(typeof meta.tokenizerFile === 'string' && meta.tokenizerFile.length > 0)
      assert.ok(typeof meta.modelFile === 'string' && meta.modelFile.length > 0)
      assert.ok(typeof meta.queryPrefix === 'string', `${modelId} must declare a queryPrefix (may be empty)`)
    }
  })

  test('不预置 sha256（避免"占位值看起来像已经核算过"）', () => {
    for (const meta of Object.values(MODEL_CATALOG)) {
      assert.equal(
        'sha256' in meta,
        false,
        'the catalog must not carry a sha256 field: the hash belongs to the user model file, not to a placeholder',
      )
    }
  })

  test('BGE 系列声明了查询前缀', () => {
    assert.ok(MODEL_CATALOG['bge-small-zh-v1.5'].queryPrefix.length > 0)
    assert.ok(MODEL_CATALOG['bge-small-en-v1.5'].queryPrefix.length > 0)
    assert.equal(MODEL_CATALOG['all-MiniLM-L6-v2'].queryPrefix, '', 'MiniLM is symmetric and must not use a prefix')
  })
})
