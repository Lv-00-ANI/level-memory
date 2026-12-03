# `memory-core` API 参考

> 这份文档覆盖 **`packages/memory-core`** —— 两个前端（DSH 插件、MCP 服务）
> 共用的后端。
>
> - 插件内部的 `contracts/` `core/` `backend/` `host/` `features/` 见
>   [API参考](API参考.md)
> - MCP 的工具表见 [packages/memory-mcp/README.md](../packages/memory-mcp/README.md)
>
> 导出总数 **180**（由 `scripts/check-exports.mjs` 机械核对，改一个数字就红）。`n> 178 → 180 是 `U-DOC-03` 加的两个：`retractSection`（撤回）与 `normalizeRef`（引用路径规范化）。

---

## 一分钟上手

```js
import { MemoryService } from 'memory-core'

const service = new MemoryService({ home: '/path/to/memory-home' })

// 写
const result = service.write({
  body: '构建一律使用 pnpm',
  kind: 'fact',
  facets: ['domain:build', 'tool:pnpm'],
  scope: 'global',
})
console.log(result.decision.action) // 'accept' | 'merge' | 'defer' | 'drop'
console.log(result.memory_id)       // 接受时才有

// 查
const recalled = service.recall({ query: '构建工具', k: 8 })
console.log(recalled.candidates.map((c) => c.memory_id))

// 关
service.close()
```

三句话概括它的形状：

1. **`MemoryService` 是唯一入口。** 其他类（`MemoryStore` / `MemoryIndex` /
   `DocStore`）是它的部件，业务代码不该直接用。
2. **`write()` 返回「决定」而不是「成功/失败」。** 闸门有四态，每一种都是
   合法结果。
3. **所有失败都带稳定错误码**（`MemoryError.code`），不靠匹配文案。

---

## `MemoryService`

### 构造

```js
new MemoryService({
  home,                    // 数据目录（markdown + sqlite + 事件日志都在这里）
  now,                     // () => ISO 字符串。测试注入固定时钟用
  embedder,                // 可选的向量 embedder（见「向量通道」）
  scopeKeyAlias,           // false 关闭工作区键别名（默认开启）
})
```

`home` 是唯一必填项。

### 写入

| 方法 | 说明 |
|---|---|
| `write(request, context)` | 同步写入（不调模型） |
| `writeAsync(request, context)` | 先让模型修正、后过闸门。`context.complete` 可选 |

`request` 的字段：

| 字段 | 必填 | 说明 |
|---|---|---|
| `body` | ✅ | 正文 |
| `kind` | ✅ | `fact` / `preference` / `decision` / `pitfall` / `task_state` |
| `facets` | | 属性原子 `namespace:value`。**非法原子会被丢弃并计数**，不丢整条记忆 |
| `scope` | | `session`（默认）/ `workspace` / `global` |
| `scope_key` | | `session` 与 `workspace` 需要 |
| `confidence` | | `0..1`。不给则闸门按 `unknown` 档放行 |
| `valid_from` / `valid_until` | | 事实有效期（`YYYY-MM-DD` 或 ISO 时间戳） |
| `pin` / `sensitive` | | 常驻注入 / 永不自动注入 |
| `memory_id` | | 显式更新某条（会走版本 +1） |

返回：

```js
{
  decision: {
    action: 'accept' | 'merge' | 'defer' | 'drop',
    code,        // GATE_CODES 里的稳定码
    reason,      // 人话
    uncertainty: { level, basis },   // certain | probable | unsure | unknown
  },
  memory_id,     // accept / merge 才有
  version,
  record,
}
```

**`defer` 与 `drop` 都不是错误。** 前者进观察期（复现则转正），后者只留审计。

### 读取

| 方法 | 查不到时 |
|---|---|
| `get(memoryId)` | 返回 `undefined` |
| `getConcept(idOrAtoms)` | **抛 `CONCEPT_NOT_FOUND`** |

两者的差别是语义而不是实现：记忆 id 是系统生成的，查不到就是没有；概念是
调用方**点名**的，点名了一个不存在的概念是调用方的错。

`getConcept` 接受两种 id 形态：哈希 `c_<16hex>` 与原子列表 `domain:build,tool:pnpm`。

### 检索

```js
service.recall({
  query,           // 词面查询
  conceptIds,      // 或按概念
  k,               // 上限（默认 8）
  scopes,          // 作用域过滤
  includeSensitive,
  asOf,            // 事实在该时刻必须为真
  believedBy,      // 我们那一刻已经知道
  vectorEnabled,   // 打开向量通道（默认关闭）
  diagnostics,     // 返回资格诊断（默认关闭）
})
```

返回：

```js
{
  candidates: [{ memory_id, version, body, kind, status, score, ranks }],
  channels: ['lexical', 'fca', ...],
  strategy_version,
  eligibility,     // 只有 diagnostics: true 才有
}
```

`eligibility` 回答「我记过，为什么搜不到」：

| 字段 | 含义 |
|---|---|
| `matched` | 词面命中的**总**条数（不看资格） |
| `eligible` | 其中资格通过的 |
| `out_of_scope` / `sensitive` | 各自被挡掉多少 |
| `returned` | 实际返回几条 |
| `excluded` | `matched - eligible` |

**没有 `inactive`**：状态在索引维护时生效（`forget` / supersede 会把 FTS 条目
一起删掉），失效记忆不是"被排除"，是"不存在"。报一个恒为 0 的字段会误导。

`asOf` 与 `believedBy` **下推到 SQL**，不是后置过滤 —— 后置过滤会让 top-k
欠返回。两者语义不同：

- `asOf`：「那一刻什么是真的」
- `asOf + believedBy`：「那一刻我们**以为**什么是真的」

`valid_from` 为空的记忆在 `asOf` 查询里**放行**（不知道起点不等于不满足）。

### 编译注入

| 方法 | 说明 |
|---|---|
| `compile(request)` | 编译**记忆卡片**注入计划 |
| `compileCascade(request)` | 级联：记忆 → 文档片段 → 模型取舍 |

卡片适合「提醒有这件事」，片段适合「给出细节」。

### 文档层

| 方法 | 说明 |
|---|---|
| `createDoc({ title, body })` | 创建 |
| `mutateDoc({ doc_id, operation, payload, expected_version })` | 增量修改 |
| `listDocs()` / `readDoc(id)` | 列举 / 读取 |
| `resolveSource(memoryId)` | 这条记忆指向哪个片段（含 `exact`/`superseded`/`drifted`/`missing`） |
| `memoriesForDoc(docId)` | 哪些记忆索引这份文档 |

`operation` 只有三种：`append` / `annotate` / `supersede`。传 `delete` 或
`replace` 直接抛 `E_INVALID_ENUM` —— **结构上不可能删除**，不是靠模型自觉。

写入有**文件锁**（`<文档目录>/.write.lock`），跨进程互斥。等锁超时抛 `E_LOCKED`。

### 摘要与时间线

| 方法 | 说明 |
|---|---|
| `summarizeTurn(input)` | 生成一轮摘要，双写记忆与时间线 |
| `recentDigests({ limit })` | 最近的若干条摘要（时间升序） |

### 遗忘

```js
service.forget(memoryId, { reason })
```

墓碑化：正文保留、状态 `tombstoned`、退出索引。

顺序是「先改 frontmatter，再删索引行」。反过来中途失败会得到"索引没了但状态
还是 active"，而**任何从 markdown 重建索引的动作都会把它复活**。

### 运维读数

```js
service.stats()
```

| 字段 | 说明 |
|---|---|
| `storage` | 存储状态与索引统计 |
| `gate` | 四态动作的累计次数 |
| `candidates` | `total`（现在几条在观察）/ `deferExpired`（累计烂掉多少） |
| `invalidFacets` | 被丢弃的非法 facet（`dropped` + `recent`） |
| `scopeKey` | 工作区键是别名还是明文（`mode` + `state`） |
| `degradations` | 降级记录（I6：不静默降级） |

`candidates.total` 与 `deferExpired` 是**两个数**：前者是当前值，后者只增。
只看前者会以为观察期在正常工作，而它可能一直在烂。

### 其他

| 方法 | 说明 |
|---|---|
| `validateFacets(facets, { strict })` | 非严格返回 `{ valid, invalid }`；严格抛 `INVALID_ATOM` |
| `classifierEngine()` | 概念格（`memory_lattice` 与 doctor 需要） |
| `auditTail()` | 读审计缓冲 |
| `open()` / `close()` | 显式生命周期（多数方法会自动 `open`） |

---

## 向量通道（可插拔）

```js
new MemoryService({
  home,
  embedder: {
    embed(text) {
      return new Map([[维度下标, 权重], ...])   // 稀疏向量
    },
  },
})
```

契约**只有 `embed()` 一个方法**。打分与排序由 `rankWith` 统一负责 ——
换模型只换"文本怎么变向量"，不换"向量怎么比较"（后者换一次就让所有阈值
失去标定意义）。

稀疏 `Map` 而不是稠密数组：真向量动辄 768/1536 维而大部分为 0。

**通道默认仍然关闭**，要显式 `recall({ vectorEnabled: true })`。两个旋钮是
两件事：`embedder` 决定「怎么算」，`vectorEnabled` 决定「用不用」。

默认的 `HashEmbedder` 是**特征哈希**，不是语义模型。实测开启它会让 top1
从 91.7% 掉到 87.5%（噪声多于信号），所以它没有资格默认打开。

### 接一个真模型：稠密 → 稀疏

真模型返回的是**稠密**数组（768 / 1536 维），而契约要**稀疏** `Map`。
`createDenseEmbedder` 做这一层转换：

```js
import { createDenseEmbedder } from 'memory-core'

const service = new MemoryService({
  home,
  embedder: createDenseEmbedder((text) => model.embedSync(text), { tier: 'my-model' }),
})

// 通道默认仍然关闭，要显式开
service.recall({ query: '...', vectorEnabled: true })
```

转换里有两件事非做不可：

| 做什么 | 为什么 |
|---|---|
| 丢掉零 | 1536 维里通常只有几十个非零；留着让每次比较白搬 20 倍数据 |
| 丢掉 NaN / Infinity | 模型偶尔吐 NaN；留着会让余弦变 NaN，**静默污染整批排序** |

`embed()` 是**同步**契约（core 的召回是同步的）。异步模型需要自己先把
向量算好并缓存 —— 那超出本模块范围。

---

## `MemoryError`

所有可预期的失败都抛它：

```js
import { MemoryError, ERR, isMemoryError } from 'memory-core'

try {
  service.getConcept('domain:nope')
} catch (error) {
  if (isMemoryError(error)) {
    console.log(error.code)     // 'E_CONCEPT_NOT_FOUND'
    console.log(error.details)  // { concept_id, requested, reason }
  }
}
```

`code` 来自 `ERR`（32 → 现在 13 个值，其余已删，见 `docs/未完成清单.md`）。

**不要匹配 `message`。** 文案会改，码不会。

---

## 纯函数：什么时候直接用

`memory-core` 导出了 117 个纯函数。它们不是为了凑数 —— 当前端需要**同样的
判断**但不能依赖服务实例时，用它们比复制一遍强。

最常被前端用到的几组：

| 组 | 函数 | 用处 |
|---|---|---|
| 字节与截断 | `byteLength` / `sliceUtf8` / `truncateUtf8` / `describeWindow` | 按 UTF-8 边界截断而不切碎字符 |
| token 计量 | `estimateTokens` / `truncateForBudget` | 与宿主同口径的估算 |
| 原子与规范化 | `parseAtom` / `normalizeAtom` / `partitionFacets` / `normalizeFacets` | facet 语法与归一化 |
| 作用域 | `normalizeScopeKey` / `scopeKeyAlias` / `createScopeKeyAliaser` | 工作区键的别名化 |
| 排序融合 | `fuseRanks` / `sortForInjection` | RRF 融合 |
| 摘要解析 | `parseDigest` / `renderTimelineEntry` | 时间线 |
| 不变量 | `checkNoVolatileTime` / `checkPinnedPrefixStable` / `checkNoSilentDegradation` | 构建期断言 |

**两个前端都动态加载 core**（为了在没有 core 时仍能启动），所以它们的同步代码
不能静态 `import` 这些函数。为此它们各自有一份**镜像**，并有专门的守卫测试
逐个比对镜像与核心的行为一致 —— 见 `test/contract/bytes-mirror.spec.js`。

---

## 常量与表

| 导出 | 是什么 |
|---|---|
| `ERR` | 错误码 |
| `GATE_CODES` | 闸门四态的原因码 |
| `EXTRACTION_CODES` | 抽取结果码 |
| `INVARIANTS` | 不变量编号与说明 |
| `MEMORY_KINDS` / `MEMORY_SCOPES` / `MEMORY_STATUSES` | 枚举 |
| `DOC_OPERATIONS` | 文档的三种封闭操作 |
| `ANCHOR_STATES` | 锚点四态 |
| `LENGTH_TIERS` / `STRUCTURE_TIERS` | 形态档 |
| `SEGMENT_IDS` / `SEGMENT_ORDER` | 注入段的固定顺序 |
| `CHANNELS` / `CHANNEL_WEIGHTS` | 召回通道 |
| `VOLATILE_TIME_PATTERNS` | 铁律二的六类形态（I4b） |

版本常量：`VERSION` / `SCHEMA_VERSION` / `INDEX_SCHEMA_VERSION` /
`RETRIEVAL_STRATEGY_VERSION` / `INJECTION_STRATEGY_VERSION` /
`MIGRATION_REPORT_VERSION`。

---

## 三条容易踩的契约

**1. `write()` 成功不等于记忆被接受。**

`action: 'defer'` 与 `action: 'drop'` 都是正常返回，`memory_id` 是
`undefined`。把它当失败处理会误报错误；把它当成功处理会以为记住了。

**2. `recall()` 的候选不含失效记忆。**

`forget` / supersede 会把记录移出索引。所以「搜不到一条明明存在的记忆」
要么是资格（用 `diagnostics` 看），要么是它已经被取代/遗忘。

**3. 文档写入不可删除。**

`mutateDoc` 只有 `append` / `annotate` / `supersede`。想"删掉一段"必须
`supersede` —— 旧内容留在版本历史里。这是刻意的：文档是真相，真相不做
原地消失。
