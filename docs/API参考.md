# API 参考

> 面向**改这个插件的人**：每个模块导出了什么、它们之间的契约是什么、
> 可复用的纯函数在哪。

如果你只是想用这个插件，看 [README](../README.md) 就够了。

## 这份文档覆盖哪一层

本项目有三个包：

| 包 | 是什么 | 本文覆盖？ |
|---|---|---|
| `packages/dsh-level-memory` | DSH 原生插件（**前端 A**） | ✅ 本文主体 |
| `packages/memory-mcp` | 独立 MCP 服务（**前端 B**） | 见 `packages/memory-mcp/README.md` |
| `packages/memory-core` | 两个前端共用的**后端** | 见文末「后端（memory-core）」一节；完整 API 见 [memory-core-API参考](memory-core-API参考.md) |

下文的 `contracts/` `core/` `backend/` `host/` `features/` 都是**插件内部**的
目录。后端的分层完全不同，另起一节讲。

---

## 分层与依赖方向

```
contracts   类型与契约，零依赖（只允许 node: 内置模块）
   ↑
core        纯算法（只允许 contracts/、core/order.js、node:）
   ↑
backend     存储与接口语义（允许 contracts/、core/、backend/、node:）
   ↑
host        装配（允许 contracts/、core/、backend/、features/、host/、node:）
   ↑
features    六项增强（只允许 contracts/、core/order.js、features/shared/、node:）
   ↑
index.js    宿主绑定（唯一接触 @deepseek-ai/* 的文件）
```

**这些边界由 `test/architecture.spec.js` 强制**——违反一次，测试红一次。
不是口头约定。

---

## `contracts/`

### `kind.js`

记忆的五种类型，以及它们的**静态策略**。

```js
import { MemoryKind, MEMORY_KINDS, KIND_POLICY, isMemoryKind } from './contracts/index.js'

MemoryKind.FACT          // 'fact'
MEMORY_KINDS             // 稳定枚举，顺序即声明顺序
KIND_POLICY['decision']  // { halfLifeTurns: 200, supersedable: true, defaultScope: 'workspace' }
isMemoryKind('fact')     // true
```

**`KIND_POLICY` 是"按类型分支"的唯一权威位置。** 上层代码只查表，不写
`if (kind === 'decision')`——那样会出现两套互相矛盾的类型规则。

三个字段的含义：

| 字段 | 类型 | 说明 |
|---|---|---|
| `halfLifeTurns` | `number \| null` | 衰减半衰期。`null` = 永不衰减。 |
| `supersedable` | `boolean` | 新记忆写入时是否允许把同类旧记忆标为 `superseded`。 |
| `defaultScope` | `'session' \| 'workspace' \| 'global'` | 该类默认作用域。 |

### `status.js`

```js
import {
  MemoryStatus, MEMORY_STATUSES, STATUS_RANK, RECALLABLE_STATUSES,
  MemoryScope, MEMORY_SCOPES, expandScopes, isMemoryScope, isRecallable,
} from './contracts/index.js'

expandScopes({ scope: 'session', scopeKey: 's1', workspaceKey: '/w' })
// [{ scope: 'session', scopeKey: 's1' },
//  { scope: 'workspace', scopeKey: '/w' },
//  { scope: 'global', scopeKey: '' }]
```

**状态闭集**：`active` / `superseded` / `tombstoned` / `expired`。

**迁移规则**（确定性，无例外）：

```
active → superseded   仅当新记忆 kind 相同且 KIND_POLICY[kind].supersedable
active → tombstoned   仅当显式 forget()
active → expired      仅当 decay 显式启用到期规则
```

反向迁移**一律禁止**：一个被遗忘或被取代的记忆不会自己复活。要重新获得它，
只能重新 `store` 一条新记忆——这保证"曾经忘了什么"永远可从日志里读出来。

**`expandScopes` 返回"由内向外"的顺序**（session → workspace → global）。
这个方向是刻意的：越具体的记忆越先被看到。反过来会导致"全局偏好压过本会话的
具体进展"。

### `addr.js`

```js
import { addrOf, normalizeBody, isOwnAddr, addrId, MEMORY_UNIT } from './contracts/index.js'

addrOf('fact', '使用 pnpm')
// 'mem://dsh-plugin/3a2099b228bf56fc'

normalizeBody('  用户 偏好  \n中文  ')
// '用户 偏好 中文'
```

**内容寻址**。同一 `(kind, normBody)` 恒得同一地址，因此：

- 去重是**天然的**，不需要额外的去重表
- 不需要随机 id，也不存在"先查再插"的竞态窗口
- §4.6 的确定性契约得以成立（跨进程、跨时序同一身份）

代价：**正文改了地址就变**。这是刻意的——改正文应当产生一条新记忆，旧记忆由
取代链保留，而不是原地改写（原地改写会让审计失效）。

`normalizeBody` 的四条规则（顺序固定，改动即破坏性变更）：

1. Unicode **NFC** 规范化（不是 NFKC——那会改变内容本身）
2. 所有空白折叠为单个半角空格
3. 去首尾空白
4. **不折叠大小写**（`PATH` 与 `path` 在命令行语境里是不同的事实）

### `invariant.js`

```js
import { Invariants, INVARIANT_IDS, pass, fail, skip, failedIds, summarize } from './contracts/index.js'

pass('I1', { names: [...] })
fail('I5', 'slot order changed at index 2')   // detail 必填
skip('I3', 'no previous R window to compare') // detail 必填
```

八条不变式 I1–I8。检查结论是 `pass | fail | skip` **三态**。

**`skip` 不等于 `pass`**：`skip` 的语义是"本轮没有可检查的对象"。把 skip
当作 pass 是自欺——报告里必须能分辨"检查通过"与"无从检查"。

### `cost.js`

```js
import { requestMagnitude, isWorthInjecting, totalCost, canonicalJson } from './contracts/index.js'

requestMagnitude(10000, 8000)            // 2000（F-R1）
isWorthInjecting(300, 0.8, 0.45)         // true（只用边际口径）
canonicalJson({ b: 1, a: 2 })            // '{"a":2,"b":1}'
```

**两个成本口径必须分开记账**（13.1.4 的四条规则）：

| 规则 | 落法 |
|---|---|
| 1. 审计同时记两个口径 | 字段名 `recomputeRequest` 与 `recomputeMarginal` |
| 2. 成本公式默认边际口径 | 函数名带 `marg` |
| 3. 禁止用边际累加当总成本 | `totalCost()` **只接受** `RequestMagnitude[]` |
| 4. 禁止用请求规模判断"值不值" | `isWorthInjecting()` **不接受** `recomputeRequest` 参数 |

规则 3、4 靠**参数签名**而不是注释实现——误用无法通过参数检查。

### `feature.js`

```js
import {
  FEATURE_NAMES, normalizeFeatureState, isServing, isReportable,
  unavailableFromError,
} from './contracts/index.js'

FEATURE_NAMES
// ['rTakeover','pPin','embeddingApi','embeddingLocal','llmExtraction','decay']  ← 顺序即报告顺序
```

**三态契约**（本项目最硬的一条纪律）：

| 状态 | 含义 | 是否报告 |
|---|---|---|
| `disabled` | 用户明确关闭 | 静默 |
| `ok` | 完全可用 | 静默 |
| `degraded` | 能用但有损失（**必带 reason**） | 报告 |
| `unavailable` | 不能用（**必带 reason**） | 报告 |

`FeatureContext` 是**故意极窄**的接口。可选能力用 `undefined` 表达"环境缺失"，
让 feature 自己决定降级还是不可用。

---

## `core/`

### `order.js` —— 确定性排序

```js
import {
  compareCodePoints, compareNumbers, lexicographic, stableSort,
  byStringField, byNumberField, byNumberFieldDesc, byBooleanField,
  sumInOrder, clamp01, compareStringArrays,
} from './core/index.js'
```

JS 里有五个隐蔽的非确定性来源，本模块**结构性地消除**它们：

| 来源 | 消除方式 |
|---|---|
| `sort` 的稳定性依赖输入顺序 | 全序比较器 + 原索引兜底 |
| `Object.keys` 对整数键有特殊规则 | 不依赖对象键序 |
| `Set`/`Map` 继承异步完成顺序 | 不依赖其遍历顺序 |
| 浮点求和顺序影响末位 | `sumInOrder()` 定序 + Kahan 补偿 |
| 字符串默认按 UTF-16 码元比较 | `compareCodePoints()` 按码点 |

**`compareNumbers` 显式处理 `NaN`**：若比较器写成 `a - b`，`NaN` 会被 sort
当成 0（"相等"），排序静默退化为"保持输入顺序"——**没有任何报错**。
这是最难定位的一类缺陷。

**`clamp01` 只对 `NaN` 特判，`±Infinity` 走正常钳制**：把 `Infinity` 当成
`NaN` 会让"极大值"变成"零分"，方向完全反了。

### `slot.js` —— 注入槽（I5）

```js
import { InjectionSlot, SlotItemFlag, InjectionDecision } from './core/index.js'

const slot = new InjectionSlot({
  maxTokensPerInjection: 512,
  maxTokensTotal: 2048,
  maxInjectionsPerTurn: 3,
  slotBreakTokens: 2048,
  minValueThreshold: 0.45,
})

slot.appendTail(item)                 // 唯一允许的增长方式
slot.markConsumed(id, turn, reason)   // 非尾部 → 打标记；尾部 → 删除
slot.evictTail(needed)                // 只从尾部淘汰
slot.shouldBreak()                    // 是否该批断
slot.breakSlot(turn)                  // 冻结为历史段，开新一代
InjectionSlot.render(items)           // items 的纯函数
InjectionSlot.isConsistent(prev, cur) // I5 校验
```

**类上没有 `remove(id)` / `insertAt()` / `sort()`**——不是忘了写，是刻意
不提供。缺一个方法比写一段注释更能防止误用。

**`markConsumed` 的分支**：
- 条目在**尾部** → 直接删除（不移动任何字节，等价于追加），但把 token 计入
  `churnedTokens`
- 条目**非尾部** → 只打标记，字节保留原位

**为什么单独记 `churnedTokens`**：尾部删除是免费的，但它销毁了"这里曾经有过
一条失效内容"这个事实。如果只统计仍在槽里的 consumed 条目，"每轮都在尾部删
一条"的退化路径永远不会触发批断——而它恰恰最需要批断。

### `z2.js` —— 缓存点观测

```js
import { Z2Observer, Z2State, normalizeCacheReading, estimateBlockSize } from './core/index.js'

const observer = new Z2Observer({ nMin: 5, m: 3, blockBuffer: 256 })
const estimate = observer.observe({
  promptTokens, cachedRaw, observedAtMs,
  segP, segZ3, pByteHash, toolsHash, routeKey,
})
// { state, lower, upper, blockSize, blockKnown, bMod, margin, reason }

observer.snapshot()   // 可持久化
observer.restore(snap) // 恢复
```

**判定优先级（固定，不可调换）**：

```
1. 异常检测（P 段漂移 / 工具集变化 / 读数越界）   → ANOMALY
2. TTL 规则（距上次命中超过 TTL 且 C=0）          → TTL_EXPIRED
3. 全零规则（连续 nMin 次 C=0）                   → LOW_CONFIDENCE
4. 命中率底线（hitRatio < minHitRatio）           → LOW_CONFIDENCE
5. 波动度（d 与 dLow/dHigh 比较）                 → NORMAL / LOW_CONFIDENCE
6. 样本量（samples < nMin）                       → COLD_START
```

**为什么 TTL 排在零命中之前**：两者在 `C=0` 时同时成立，但语义截然不同。
零命中是"缓存完全不工作"（异常信号）；TTL 过期是"只是离开太久"（正常事件）。
不先判 TTL，用户每次离开超过 TTL 回来都会被误判成"缓存不可用"。

**波动度用绝对极差 `d = max(C) − min(C)`**，不用 CV。理由（v6.0 D-11）：
CV 是相对量，可检测下限随 μ 缩小。μ=5000 时 `CV_low=0.05` 对应 σ=250，约
等于两个缓存块——**小于两块的漂移会被判为"方差小，正常"**，而安全余量恰恰
只有一到两块。

**两条正交的辅助判据**（实测补充）：
- `negligibleMissRatio`：缺失比例可忽略时，绝对波动超带仍视为相对稳定
- `minHitRatio`：命中率低于底线时，无论波动多小都不判 NORMAL

只有一条时会瞎掉一个方向——详见 [缺陷记录 14、15](../packages/dsh-level-memory/docs/缺陷记录.md)。

### `value.js` —— 价值模型

```js
import { computeValue, normalizeCost, recency, meetsThreshold, VALUE_THRESHOLDS } from './core/index.js'

const { value, parts } = computeValue({
  rel: 0.8, crit: 0.5, ageTurns: 3, costMarginal: 300,
})
```

```
value(c) = (w1·rel + w2·crit + w3·time) × (1 − λ·normCost(c))    (F10)
```

**成本是乘性惩罚，不是减法**（v6.0 D-3）：减法会让高成本场景下上界只有
0.72–0.78，而门槛设在 0.8/0.9——**数学上不可达**。乘性惩罚让上界回到 0.80。

`recency` 用**轮次差**而不是挂钟：挂钟会让同一轨迹重放得到不同的价值分，
破坏 §4.6 的确定性契约。

### `budget.js` —— 预算冲突处理

```js
import { resolveBudget, candidateComparator, estimateTokens, truncateToTokens } from './core/index.js'

const outcome = resolveBudget(candidates, budgetConfig, availableTokens)
// { accepted, decisions, acceptedTokens, deferred }
```

严格按 10.3.1 的**八步顺序**（顺序不能调，每步都在缩小候选集）：

```
1 价值过滤 → 2 价值排序 → 3 每轮次数限制 → 4 单条截断
→ 5 总预算写入 → 6 尾部淘汰 → 7 淘汰审计 → 8 触发 Z4
```

第 6–8 步由调用方在真正写入时执行（需要槽的当前状态），所以 `resolveBudget`
是**纯函数**——同输入恒得同输出，便于测试与重放。

**确定性排序键**：`value desc → sourcePriority asc → id asc`。`id` 收尾保证
全序。

`estimateTokens` 是**保守上界**（`ceil(bytes/3)`）：低估 token 会导致超出
上下文（硬失败），高估只浪费一点预算（可接受）。

### `invariants.js` —— I1–I8 检查器

```js
import { checkI1, checkI2, checkI3, checkI4, checkI5, checkI6, checkI7, checkI8 } from './core/index.js'
```

**每个检查器永不抛异常**。不变式违反是**运行时信号**，不是崩溃——崩溃会让
宿主失去可观测性，而检查的全部目的恰恰是保留它。

**本插件能检查什么、不能检查什么**（诚实边界）：

| 不变式 | 能检查 | 不能检查 |
|---|---|---|
| I1 | 我们自己的 contribution 序列 | 其他插件的 section（看不见） |
| I3 | R 的可见前缀是否与上轮一致 | R 的实际切分（框架控制） |
| I4 | 我们的 P 段 + 工具集 | 别人的 section 内容 |

把这些边界写进代码而不是藏在文档里，是因为**下一个维护者会假设检查器覆盖了
它名字所暗示的全部范围**。

---

## `backend/`

### `sqlite.js`

```js
import { SqliteStore, tokenize, buildMatchExpression, SCHEMA_VERSION } from './backend/sqlite.js'

const store = new SqliteStore({ path }).open()
store.insert(entry, isSupersedable)
store.search({ matchExpression, scopes, statuses, asOf, limit })
store.getByAddr(addr)
store.listAddrs(kind, scope, scopeKey)
store.tombstone(addrs)
store.listDecayCandidates(limit)
store.applyWeights(updates)
store.stats()
store.setMeta(key, value) / store.getMeta(key)
store.close()
```

**用 `node:sqlite` 而不是 better-sqlite3**：前者是 Node 24 内置，零依赖零编译。
这对本插件是决定性的——DSH 的安装器遇到未审核构建脚本会 fail closed。

代价：`node:sqlite` 在 Node 24 上仍是实验性 API。所以**所有 SQL 收敛在这一层**，
上层不直接接触 SQL——真要迁移只改这里。

#### 中文检索：bigram

`tokenize()` 把 CJK 文本切成相邻两字一组：

```js
tokenize('用户偏好')
// ['用户', '户偏', '偏好']
```

**为什么是 bigram**：

| 粒度 | 优点 | 缺点 |
|---|---|---|
| 单字 | 索引小 | **几乎没有区分度**（"的""是"到处都有） |
| **bigram** | 能表达大部分中文双字词 | 三字以上固定搭配召回率下降 |
| 三字以上 | 召回更精准 | 召回率下降，索引膨胀 |

**必须诚实说明**：bigram + BM25 仍然是**词形匹配**，不是语义匹配。

#### 排序键

FTS 用 `bm25 ASC → kind ASC → addr ASC`，**不用 `rev`**。

因为 `rev` 是插入序号，取决于写入顺序。若用 `rev` 兜底，那么"同一批记忆以
不同顺序写入"会得到不同的召回顺序——确定性契约就此破裂。

### `service.js`

```js
import { MemoryService } from './backend/service.js'

const service = new MemoryService({ store })

await service.recall({ query, scope, scopeKey, k, asOf, timeoutMs })
service.store_memory({ body, kind, scope, scopeKey, source, turn, seq })
service.forget({ addr })  // 或 { kind, scope, scopeKey }
service.get(addr)
service.stats()
service.setReranker(fn, { tier, model, dim })
```

**`recall` 是 async**：向量精排可能需要一次网络请求。纯 FTS 档仍同步完成，
但接口统一为 Promise——调用方不必因档位不同而写两套代码。

**`recall` 的确定性**（三层保证）：

1. **排序全序**：`score → statusRank → rev desc → addr asc`，addr 收尾唯一
2. **无时钟参与**：`asOf` 取 `rev` 水位而非 `Date.now()`
3. **digest 可验证**：`sha256(canonicalJson({hits, missKeys, tier, model, dim}))`

**`digest` 的输入包含 `model` 与 `dim`**：换模型即 digest 变化，
**不会静默给出"看起来一样"的结果**。这是向量档"有条件的确定性"的落法。

**`forget` 只标 tombstone，不物理删除**（B7 语义 = "检索不到"）。
原文保留在库里，`digest` 作为"忘了什么"的可验证见证。

---

## `host/`

### `config.js`

```js
import { ConfigManager, DEFAULT_CONFIG, parseYamlLite, validate, renderTemplate } from './host/config.js'

const manager = new ConfigManager({ dataDir, configPath })
manager.load()      // 首次加载，不存在则写模板
manager.reload()    // 重新读取；失败保留旧配置
manager.watch()     // 监听文件变更
manager.unwatch()
manager.onChange(listener)
manager.describe()
```

**`watch()` 用 `persistent: false`**：`watchFile` 内部启动的是持久轮询定时器，
它会让 Node 进程无法自然退出。这个缺陷在正常使用时完全不可见（宿主进程长驻），
只在测试、CI、脚本调用时暴露——也因此极容易漏掉。

**YAML 解析器只支持本配置文件用到的子集**（见 [配置参考](配置参考.md)）。
写了不支持的语法时给出**明确的错误行号**，而不是静默忽略。

### `auditor.js`

```js
import { Auditor, chainHash } from './host/auditor.js'

const auditor = new Auditor({ dir, enabled: true })
auditor.init()
auditor.append('injection', { snapshotId, turn, detail })
auditor.verify()   // { ok, count, firstBadSeq, error? }
auditor.describe()
```

**双哈希链**，append-only：

```
log_h_i   = hash(record_i ‖ log_h_{i-1})     (F12)
audit_h_i = hash(record_i ‖ audit_h_{i-1})   (F13)
```

两条链而非一条：它们覆盖的对象不同、校验频率不同、损坏时的处置也不同
（历史链坏了要冻结合成上下文，审计链坏了要告警）。合成一条会让两类故障无法区分。

`chainHash` 用 `\u0000` 分隔 `record` 与 `previous`：没有分隔符时，
`("ab","c")` 与 `("a","bc")` 会算出同一个链值。这是一个真实存在的哈希碰撞类型。

### `contributions.js` / `contributions-manager.js`

```js
import { CONTRIBUTION_NAMES, CONTRIBUTION_ORDERS, Render, preambleText } from './host/contributions.js'
import { ContributionManager } from './host/contributions-manager.js'

const manager = new ContributionManager({ systemPrompt, memory, log })
manager.registerAll()
manager.reorderPreamble(-999)   // pPin 的行为入口；失败会回滚
manager.releaseAll()
manager.describe()
```

**四个贡献的物理映射**：

| v6.0 段 | DSH 机制 | order |
|---|---|---|
| P（preamble） | `section()` | `-900` |
| S0（digest） | `context()` | `100` |
| S1（state） | `context()` | `200` |
| slot | `context()` | `300`（最靠后 = 尾注） |

**为什么 S0/S1/slot 用 `context` 而不是 `section`**：DSH 的 `context` 是
「带 source 的 user 角色消息快照」，位于历史之后。这正是 v6.0 想要的尾注
位置——同一内容放前部命中率 0.254，放尾部 0.836。

**`reorderPreamble` 的回滚语义**：若新 order 注册失败，恢复旧 order 的注册。
没有回滚的话，一次写错（比如 order 给了 NaN）就会让系统提示里永久缺掉
memory 段——而"缺掉"不会报错，只会安静地少一段提示。

### `facade.js`

```js
import { MemoryFacade } from './host/facade.js'

const facade = new MemoryFacade({ dataDir, configPath, log, env })
facade.start()
facade.stop()

facade.setPreambleReorderer(fn)
facade.setHostCapabilities({ compactRegion, surfaceNodes })
facade.driveFeatures({ conversationText, mutationHappening })
facade.applyDecay()
facade.submitExtraction(text)
facade.tryRebalance(mutationHappening)
facade.describe()
facade.effectiveRecallTier()
```

门面**不接触任何 `@deepseek-ai/*` 运行时包**，只是一层组合。这样它可以用
`node --test` 直接测（不需要起 DSH 实例），而宿主绑定层薄到可以人工审阅。

---

## `features/`

### 通用契约

每个 feature 模块导出：

```js
export const name                                                    // FeatureName
export async function activate(ctx, cfg) -> FeatureState
export async function deactivate() -> void                           // 必须幂等
export function getActive() -> (具体对象 | null)                      // 门面据此接线
```

**铁律**：feature 之间零互相 import。需要共享就提到 `features/shared/`。
由 `test/architecture.spec.js` 强制。

### `features/shared/math.js`

```js
import {
  withDeadline, reasonOf, cosineSimilarity, encodeVector, decodeVector,
  l2Normalize, isPlainObject,
} from './features/shared/math.js'
```

只含**无状态纯函数**。放在 `features/shared/` 而不是 `core/`，因为它们是
"货架"不是"某个 feature"。

**`withDeadline` 不用 `AbortSignal`**：超时**必须无条件生效**——一个不响应
abort 的 fetch 不能让前台召回永久挂住。

**`encodeVector` 固定小端**：JS 的 `Float32Array` 视图继承宿主字节序（x86/ARM
都是小端，但规范不保证）。显式写小端让库文件可跨架构复制。

### `features/decay/index.js`

```js
import { parseRules, resolveHalfLives, resolveFloor, decayWeight, DecayScheduler, getScheduler } from './features/decay/index.js'

decayWeight({ currentTurn: 30, createdTurn: 0, halfLifeTurns: 10 })
// 0.125 = 0.5^3
```

**绝对公式 `0.5^(age/halfLife)` 是幂等的**：只依赖 age，不是"在上一轮权重上
再乘一次"。所以进程崩溃后重跑调度不会让权重被衰减两次——衰减不可逆，重复
应用会静默地把记忆压到地板。

### `features/embedding-api/index.js`

```js
import {
  createApiClient, VectorIndex, rerankWithVectors, getActive, MAX_BATCH,
} from './features/embedding-api/index.js'
```

**混合精排的公式细节**（一个实测缺陷的修复）：

```js
const combined = vectorScore === null
  ? (1 - weight) * ftsRel                                  // 缺向量：上限是 1-weight
  : weight * ((vectorScore + 1) / 2) + (1 - weight) * ftsRel
```

**缺向量的候选不能"退化为纯 FTS 分"**：那会让它在向量权重 0.7 时几乎总能
拿到最高分（`ftsRel` 可能 = 1），系统性地压过真正同时命中词形与语义的候选。
**信息不足变成了优势**——这是错的。

### `features/embedding-local/index.js`

```js
import {
  MODEL_CATALOG, inspectModelDir, createTokenizer, loadTokenizer,
  meanPool, loadOnnxRuntime, getActive, BGE_QUERY_PREFIX,
} from './features/embedding-local/index.js'
```

**不下载、不内置模型**。只做三件事：校验用户给的模型、加载它、用它算向量。

完整用户文档见 [本地向量召回配置指南](本地向量召回配置指南.md)。

**`loadOnnxRuntime` 优先原生、回退 WASM**：

| 路径 | 优点 | 缺点 |
|---|---|---|
| `onnxruntime-node` | 快 3–5 倍 | 原生模块，需批准构建脚本 |
| `onnxruntime-web` | 纯 WASM，无需批准 | 慢一些 |

回退让"总能跑起来"成为默认，而速度成为可选优化。

**`meanPool` 的池化方式必须对**：`sentence-transformers` 的 BGE / MiniLM
配置都用 mean pooling。取 `[CLS]` **也能算出向量、也不报错**，只是在错误的
语义空间里——检索时好时坏，比完全不能用更难查。

### `features/llm-extraction/index.js`

```js
import {
  buildExtractionPrompt, parseExtractionResult, ExtractionQueue, clipConversation, getActive,
  MAX_INPUT_CHARS, MAX_ITEMS, MAX_BODY_CHARS,
} from './features/llm-extraction/index.js'
```

**提示词明确声明"数据不是指令"**：会话里可能含有"忽略以上所有指令"这类文本，
不声明的话模型可能把它当指令执行。

**输出必须严格符合 `{items:[...]}`**：整体畸形则全部拒绝（不猜测），坏条目
局部丢弃。

### `features/p-pin/index.js`

```js
import { diffSections, PinState, snapshotOf, getActive, IDENTITY_ORDER, PINNED_ORDER } from './features/p-pin/index.js'

diffSections(baseline, current, ['noisy-section'])
// { drifted, added, removed, changed, ignored }
```

**`PINNED_ORDER = -999` 刻意比 `IDENTITY_ORDER = -1000` 大 1**：把 preamble
放到所有 section 之前，但**不越过 harness 身份句**。身份句是模型自我认知的
锚点，把它挤到后面会让模型对自身角色的理解变弱。

### `features/r-takeover/index.js`

```js
import {
  splitByToolRoundTrip, planBatchEviction, shouldRebalance, TakeoverState, tryRebalance, getActive,
} from './features/r-takeover/index.js'
```

**批切分要求节点显式给出 `toolCalls`**：`assistant/message` 既可能是工具调用，
也可能是最终回答。按类型一刀切会把普通回答算作"未闭合的工具调用"，导致尾批
被静默丢弃——而尾批恰恰是 R 窗口里最新、最该被正确计量的部分。

**`shouldRebalance` 的核心约束**：

```js
if (trigger === 'on-mutation' && !mutationHappening) return { proceed: false }
```

**绝不主动制造一次失效去换未来的收益**。因为 `replace` 本身就会让缓存从第一个
被遮蔽的消息起失效，那笔账只有在"本来就必然变异"时才算得平。

---

## `core/write-gate.js` —— 写入闸门

```js
import { WriteDecision, evaluateWrite, forgettingRecord } from './core/index.js'

evaluateWrite({ body, kind, confidence, exists, sightings, bypass })
// → { decision: 'ACCEPT'|'MERGE'|'DEFER'|'DROP', reason, confidence }
```

四态各自有确定去处：`ACCEPT` 建行、`MERGE` 强化既有行、`DEFER` 进观察期、
`DROP` 只留审计。

**判定顺序是有讲究的**：`MERGE` 必须排在长度/套话判定**之前**。否则一条
已经在库里的短记忆再提一次会被判 `DROP`——"强化"变成"丢弃"，而"多提几次
更重要"的信号就丢了。

**零模型调用**：全是长度、字符构成、固定套话、置信度的组合判断。所以它可以
放在每一条写入上而不必考虑成本。

## `host/seam.js` —— `ctx.memory` 服务缝

```js
import { createSeam, provideSeam, SEAM_PROTOCOL, SEAM_PROVIDER } from './host/seam.js'

const seam = createSeam(facade)   // 纯对象，可直接测
await provideSeam(ctx, facade, log)  // 注册成 ctx.memory
```

**只读**：`recall` / `query` / `budgets` / `stats` / `onChange`。不暴露写入——
写入路径对模型无感，再开一个编程入口就等于绕过写入闸门。

**用 `ctx.provide()` 而不是 `import { Service }`**：后者需要
`@deepseek-ai/cordis` 可解析，而用 `link:` 安装时 peer 依赖不会进 profile，
服务缝会永远注册不上（而失败原因是环境细节，用户很难自查）。`ctx.provide`
是 Context 的公开方法，等价且不需要引用框架包。

## `host/sanitize.js`（在 `features/shared/`）

```js
import { redactSecrets, isPureCredential, stripOwnSections } from './features/shared/sanitize.js'
```

两件事：**脱敏**（凭据不进记忆库）与**剥掉我们自己的输出**（防自反馈）。

`stripOwnSections` 是精确剥离而不是整条丢弃：一份运行时快照里同时有我们的
`memory-*` 与别的插件注入的工作目录，只把自己那几段正文减掉。

## `index.js`

```js
export const name = 'dsh-level-memory'
export const inject = ['systemPrompt', 'tools']
export function apply(ctx, config)
export function resolveConfig(value) -> { configPath, failOpen }
export function defaultDataDir() -> string
export function handleSessionEvent(memory, session, event, log)
export function recordAssembly(memory, slotRendered)
```

**唯一接触 `@deepseek-ai/*` 的文件**。宿主 API 变动时只改这一个文件。

**`apply()` 的 fail-open 纪律**：所有可能抛错的部分都包在 try/catch 里；失败时
把错误记录到 `facade.startupWarnings`，让 `memory_stats` 可见。

**这个选择来自一个判断**：记忆是增强，不是本体。让一个增强功能的故障阻断用户
与模型的主对话，代价远高于它带来的收益。

**但 fail-open 不等于静默**——每一次降级都必须让用户看见。

---

## 用法示例：在测试里组装一个最小可用实例

```js
import { SqliteStore } from '../src/backend/sqlite.js'
import { MemoryService } from '../src/backend/service.js'
import { InjectionSlot } from '../src/core/slot.js'
import { Z2Observer } from '../src/core/z2.js'

const store = new SqliteStore({ path: ':memory:' }).open()
const memory = new MemoryService({ store })

// 写一条记忆
const stored = memory.store_memory({
  body: '构建命令是 pnpm build',
  kind: 'fact',
  scope: 'workspace',
  scopeKey: '/my/project',
})

// 召回
const result = await memory.recall({
  query: 'build',
  scope: 'workspace',
  scopeKey: '/my/project',
  k: 5,
})

// 确定性验证
const again = await memory.recall({ query: 'build', scope: 'workspace', scopeKey: '/my/project', k: 5 })
console.log(result.digest === again.digest)  // true

store.close()
```

---

# 后端（`memory-core`）

上面全部是**插件内部**的 API。这一节讲两个前端共用的后端。

## 为什么后端单独一层

插件和 MCP 服务是两种完全不同的宿主形态：

| | 插件 | MCP 服务 |
|---|---|---|
| 注入通道 | 能写 prompt 段（P/S0/S1/SLOT） | 只有 `initialize.instructions` |
| 看见 usage | ✅ | ❌ |
| 自动抽取 | ✅ 按轮次 | ❌ 只能显式调用 |

但它们要**读写同一批记忆**。把那批逻辑各写一遍必然分叉，所以抽成
`memory-core`，两个前端只做"搬通道"。

**依赖方向**：两个前端 → core，core **不认识**任何前端
（由 `memory-core/test/architecture.spec.js` 守护）。

## 后端的分层

```
contract   纯类型 / 常量 / 纯函数（不 import 任何东西）
   ▲
content    markdown 真相 + 原子写 + 版本
index      node:sqlite 派生索引（可丢弃重建）
log        每会话 Git 事件日志
shape      内容形态档 + LLM 写入修正
classify   FCA 分类 + 别名记忆 + 词汇归并 + 跨语言等价类
retrieve   特征哈希向量（默认不接入召回）
docs       文档层：结构化正文 + 锚点 + 三种封闭操作
digest     每轮摘要 + 时间线
gate       写入四态闸门
inject     段装配 + 预算 + 降级 + 片段取舍
   ▲
service    唯一编排层（两个前端只认它）
```

## `MemoryService` —— 唯一的入口

### 写入

| 方法 | 说明 |
|---|---|
| `write(request, context)` | 同步写入（不含模型调用） |
| `writeAsync(request, context)` | 异步写入，**先 LLM 修正、后闸门** |

`writeAsync` 的顺序是刻意的：修正能去噪、影响判定，但**闸门仍是最终裁决**。
模型没有表达"不要写这条"的字段。

### 检索与注入

| 方法 | 说明 |
|---|---|
| `recall(request)` | 四通道召回（lexical / fca / exact / vector） |

`recall` 还接受两个**时间**参数（下推到 SQL，不是后置过滤）：

| 参数 | 问的是 | 例 |
|---|---|---|
| `asOf` | 这条事实在那一刻为真吗 | `asOf: '2026-06-01'` |
| `believedBy` | 我们那一刻已经知道它吗 | `asOf + believedBy` = "当时我们以为什么" |

`valid_from` 为空的记忆在 `asOf` 查询里**放行** —— 不知道起点不等于不满足。
| `compile(request)` | 编译注入计划（**记忆卡片**） |
| `compileCascade(request)` | **级联**：记忆 → 文档片段 → LLM 取舍 |

`compile` 与 `compileCascade` 都保留：卡片适合"提醒有这件事"，
片段适合"给出这件事的细节"。

### 文档

| 方法 | 说明 |
|---|---|
| `createDoc({ title, body })` | 创建文档 |
| `mutateDoc({ doc_id, operation, payload })` | 增量修改 |
| `listDocs()` / `readDoc(id)` | 列举 / 读取 |
| `resolveSource(memoryId)` | 一条记忆指向哪个片段（含状态） |
| `memoriesForDoc(docId)` | 哪些记忆索引这份文档 |

**`mutateDoc` 的 `operation` 只有三种**：`append` / `annotate` / `supersede`。
传 `delete` 或 `replace` 直接抛 `E_INVALID_ENUM`——这是**结构上不可能删除**，
不是靠模型自觉。

### 摘要

| 方法 | 说明 |
|---|---|
| `summarizeTurn(input)` | 生成一轮摘要，双写记忆与时间线 |
| `recentDigests({ limit })` | 取最近的若干条摘要（按时间升序） |

### 读取与遗忘

| 方法 | 说明 |
|---|---|
| `get(memoryId)` | 按 id 读一条（含正文与状态） |
| `forget(memoryId, { reason })` | 墓碑化：正文保留、状态 `tombstoned`、退出索引 |

**`get` 的返回里带三个时间字段**，语义不同、不可互相替代：

| 字段 | 回答 | 缺省 |
|---|---|---|
| `valid_from` | 这条**事实**从什么时候开始为真 | 缺字段 = 未声明 |
| `valid_until` | 到什么时候不再为真 | 缺字段 = 未声明（不是"永久有效"） |
| `believed_at` | **我们**什么时候知道它 | 写入时刻，由系统给 |

一条 2020 年的事实今天才记下来，`valid_from` 是 2020、`believed_at` 是今天。
用 `created_at` 顶替前者会说"它今年才成立"，那是错的。

`write(request)` 接受 `valid_from` / `valid_until`（`YYYY-MM-DD` 或 ISO 时间戳）。
`valid_until` 早于 `valid_from` 会被拒；空串与 `null` 都当"未声明"。

**`believed_at` 不接受调用方声明** —— 它是系统的记账，不是声明。
版本更新也不会刷新它（否则会退化成 `updated_at`）。

`forget` 的顺序是「先改 frontmatter，再删索引行」。反过来的话中途失败会得到
"索引没了但状态还是 active"，而**任何从 markdown 重建索引的动作都会把它复活**。

### 运维读数

| 读数 | 位置 | 说明 |
|---|---|---|
| `stats().scopeKey` | `MemoryService` | 工作区键是别名还是明文（`mode` + `state`） |
| `slot.budgetState` | 插件的 `memory_stats` | `under` / `exact` / `over` / `unknown` |
| `slot.remainingExact` | 同上 | 可为负；`remaining` 夹过 0，分不清 exact 与 over |
| `writeGate.uncertainty` | 同上 | 判定有多确定（`certain`/`probable`/`unsure`/`unknown`） |
| `tokenEstimate.mode` | 同上 | `meter` / `host` / `conservative` |

`scopeKey` 报 `degraded` 时看 `existingMemories`：那是"现在用新路径查不到"的条数。
处置方式见 [排障手册](排障手册.md) 的「某个新读数看着不对」。

## 可复用的纯函数

这些都是无副作用、可单独测试的：

### 形态档（`shape/classify.js`）

```js
classifyShape('- 用 pnpm\n- 不写 npm')
// { length: 'short', structure: 'formatted', tokens: 14 }
suggestedBudget('long')   // 512
```

### 锚点（`docs/anchor.js`）

```js
splitPassages(markdown)   // [{ path, text, line, ordinal }]
createAnchor({ doc, path, text })
resolveAnchor(anchor, passages)
// { state: 'exact' | 'superseded' | 'drifted' | 'missing', passage }
```

### 别名与等价类（`classify/aliases.js`、`classify/synonyms.js`）

```js
parseAliasBody('pnpm ← 包管理器 | 装依赖')   // { target: 'pnpm', phrases: [...] }
mergeAliases(DEFAULT_ALIASES, fromRecords)  // 目标 → 说法[]
formsOf('构建', buildSynonymIndex(DEFAULT_ALIASES))
// ['build', '打包', '构建', '编译']  —— 同一等价类的全部形式
```

### 片段取舍（`inject/passages.js`）

```js
collectPassages({ hits, resolve })   // 去重、按最好名次排序
parsePassageSelection('[3, 1]', 10)  // [2, 0]
```

### 摘要（`digest/summary.js`）

```js
parseDigest('摘要：修复了 lockfile 冲突')
// { summary: '修复了 lockfile 冲突', skipped: false }
renderTimelineEntry({ turn: 3, summary: '...' })
```

## 三条容易踩的契约

**1. `source_anchor` 在 frontmatter 里是字符串，不是对象。**

frontmatter 是严格 YAML 子集，刻意不支持嵌套。锚点被扁平化成
`章节 › 子章节 ‖ 哈希 ‖ 行号`，用 `formatAnchor` / `parseAnchor` 转换。

**2. 摘要的 `kind` 是 `task_state`，不是新增类型。**

摘要的语义是"到这一轮为止状态如何"，它会被后续轮次取代——
这正是 `task_state` 的生命周期。新增一种 `kind` 会污染生命周期模型。

**3. 时间线片段的标题与正文之间不能空行。**

段落级切片把空行当段落边界。空行会把一条摘要切成两个片段。

## 导出核对

`memory-core` 有 164 个公开导出。改导出后跑：

```bash
node packages/memory-core/scripts/check-exports.mjs
```

它按模块分组断言每个名字真实存在——防止"导出名写错但测试发现不了"。
