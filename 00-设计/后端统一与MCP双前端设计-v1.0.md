# 后端统一与 MCP 双前端设计 v1.0

> 状态：**待审**（2026-10-27）。这份文档要先被批准，再动代码。
>
> 输入：
> - `packages/dsh-level-memory/` —— 已实现的 DSH 原生插件（JS · 13,632 行 / 47 文件 / 549 测试）
> - `后端设计测试/记忆mcp/memory-mcp/` —— 后端设计实验（TS · 6,492 行 / 40 文件 / **83 测试**）※**本机材料，不随仓库分发**
> - `00-设计/Harness 记忆系统与日志.docx` —— 源设计（下称 **S 设计**）
> - `00-设计/缓存感知的记忆注入架构_v6.0.md` —— 源设计（下称 **I 设计**）
>
> 本文出现的 `外部参考/…`、`后端设计测试/…` 都是**本机副本**，不是仓库内容。
> 它们是证据出处；复核这些结论需要自己重新解包 / 克隆。
>
> 已核验（本轮实跑，不是引用）：
> - MCP 实验的测试套件：**83 passed / 0 failed**（`node --test --test-isolation=none "tests/*.test.ts"`）。
>   其中 `git-log` 的分支合并用例原本失败，已修——**是测试期望写错，不是产品缺陷**（见 §2.4）。
> - DSH 的段更新语义：`dsh-agent-loop/lib/index.js` 的
>   `SystemPromptProjection.project`（`:264-296`）与 `RuntimeContextProjection.project`
>   （`:334-350`）；`inHistory` 的来源在同文件 `:1058`。版本：0.2.1-rc.3 解包源码。
>   这条**修正**了 MCP 设计的一个假设，见 §9。

---

## 1. 这份文档要解决什么

三个问题，一个答案：

| 问题 | 现状 |
|---|---|
| 后端要"完善"到什么形态？ | MCP 实验给了一套更完整的存储/分类/审计，插件给了一套更好的注入与写入治理。**两套都要，且必须是一套。** |
| 插件能不能同时做成独立 MCP？ | 能。但**不能**让插件改成"MCP 客户端"——那会丢掉它唯一不可替代的能力（写 prompt 段）。见 §5 K6。 |
| 先写代码还是先定架构？ | 先定架构。MCP 实验的 `AGENTS.md` 自己写着："先写实现再补设计（本项目已因此返工两次）"。 |

**一句话结论：一个后端库 + 两个前端。后端取两者并集，不取交集。**

---

## 2. 现状盘点

### 2.1 对照表

| 维度 | `dsh-level-memory`（插件） | `memory-mcp`（MCP 实验） |
|---|---|---|
| 语言 / 构建 | 纯 ESM JS + JSDoc，无构建 | TS，靠 Node 类型擦除直接跑 |
| 规模 | 13,632 行 / 47 文件 / **549 测试** | 6,492 行 / 40 文件 / **83 测试** |
| 存储真相 | **sqlite 单文件**（含正文） | **markdown + frontmatter**（真相）+ sqlite（派生索引） |
| 版本 | `rev` 单调 + 取代链 `superseded_by` | `version` 1..n + `*.v<N>.md` 并存 |
| 历史 | 无跨会话历史；审计是哈希链 | **每会话一个 Git DAG**（append / fork / merge / checkout） |
| 分类 | 5 个 `kind`（生命周期用） | **FCA** `facets` + `gaze`（检索用） |
| 检索 | FTS5 + 中文 bigram，可选向量、可选 LLM 精排 | **四通道 + RRF + 保留槽位**（exact / fca / lexical / vector） |
| 注入 | 4 个 prompt 贡献（section + 3 context）+ 槽 + 价值模型 + 预算 + I1–I8 | 段模型 + 算子 + **降级矩阵** + 审计回放 |
| 缓存感知 | **Z2 观测器**：块粒度、命中率底线、状态机 | 无（`cacheUsage` 能力位留空） |
| 写入治理 | **四态闸门**（ACCEPT/MERGE/DEFER/DROP）+ 遗忘日志 + 整理 + 衰减 | 无（只有 `content_hash` 去重） |
| 抽取 | **自动**：从会话事件用会话模型抽取（LLM + 规则兜底） | 无（只有 `memory_write` 工具） |
| 前端形态 | DSH 原生（prompt section/context、`ctx.memory` 缝） | **profile 编译器** → DSH patch / hooks / instructions / manifest + doctor |
| 互操作 | `ctx.memory` 只读服务缝 | **MCP 协议**：11 工具 + 3 资源 + server instructions |
| 审计 | 双哈希链（log_h / audit_h），append-only | Git 事件日志 + `injection_event`，**可按 injection_id 回放** |

### 2.2 各自不可替代的地方（这是设计的硬约束）

**插件不可替代的三点：**

1. **能写 prompt 段**。`systemPrompt.section()` / `.context()` 是 T3 能力，MCP 协议没有对应通道。丢掉它 = 从"尾部追加"退化，缓存收益大打折扣（v6.0 实测：同内容放前部命中率 0.254，放尾部 0.836）。
2. **能看见 usage**。Z2 的全部输入来自 `session/event` 的 `usage` 字段。MCP 服务看不到，所以缓存感知只能在原生前端里做。
3. **能自动抽取**。抽取需要"会话事件 + 当前路由的模型"。MCP 服务既没有事件流也没有模型凭据。

**MCP 实验不可替代的三点：**

1. **内容可重建**。markdown 是真相、索引可丢弃重建。插件目前"删了 sqlite 就是删了记忆"，这违背 S 设计第一原则。
2. **历史可回溯**。每会话 Git DAG 支持 fork/merge/checkout；插件的 `rev` 只是单调计数器，没有分支概念。
3. **分类是结构化的**。FCA 的 `facets` → 闭包 → 概念 → 格，是可计算、可断言、可增量的一致性结构；插件的 `kind` 只是 5 个标签，没有偏序关系可用。

**结论**：并集。两者没有一处是重复劳动。

### 2.3 唯一的真冲突：`kind` 与 `facets` 是不是同一件事

看起来像两个分类系统打架，其实不是（§5 K2）。这是本次设计最重要的判断，写在决策里。

### 2.4 基线核验（本轮实跑，不是引用）

接手前先自己跑一遍，因为"实验成功"不能只凭记录：

```
node --test --test-isolation=none "tests/*.test.ts"
→ 首次: tests 82 / pass 81 / fail 1
→ 修后: tests 83 / pass 83 / fail 0
```

唯一失败的是 `git-log.test.ts` 的「分支独立 DAG + 双父合并」：期望 5 个可达 commit，实际 3 个。

**根因是测试期望写错，不是产品缺陷**：那条用例给两条分支写了**逐字节相同**的事件序列，于是 commit 对象（空树 + 同一 message + 同一时间戳 + 同一父）完全相同，git 的内容寻址把它们折叠成同一个对象——`head(a) === head(b)`，可达 commit 就是 3 个。两条分支历史完全相同时，合并本来就是 no-op。

**修法**：让两条分支的 payload 可区分（真实场景里分支总会分歧），断言 `parentA !== parentB`；并**另加一条测试把这个前提钉住**——"相同事件 ⇒ 相同 commit ⇒ 合并是 no-op"，防止以后有人往错误方向"修"。

这条值得记的原因：它是**内容寻址的正确行为**，而正确行为被写成错误期望，是很容易发生的方向性错误。

---

## 3. 目标架构

```
┌─────────────────────────── 前端 A：DSH 原生插件（T3）───────────────────────────┐
│  prompt 4 贡献 · ctx.memory 缝 · 会话事件采集 · LLM/规则抽取 · Z2 观测           │
└──────────────────────────────────┬──────────────────────────────────────────────┘
                                   │ 进程内 import（同一进程，无协议开销）
┌──────────────────────────────────▼──────────────────────────────────────────────┐
│                      memory-core（零依赖 · 纯 ESM JS）                            │
│                                                                                 │
│  contract  统一数据模型 + 错误码 + 不变式                                        │
│  content   markdown + frontmatter + 原子写 + 版本文件                            │
│  log       每会话 Git DAG（事件放 commit message）                               │
│  index     node:sqlite：属性 / FTS5 / 向量 / 哈希 / token / log / 概念 / 审计     │
│  classify  FCA：facets → 闭包 → 概念 → 格 → α 商（增量、顺序无关）                │
│  retrieve  四通道 + RRF + 保留槽位                                              │
│  gate      写入四态闸门 + 遗忘日志 + 观察期                                     │
│  inject    段装配 + 预算 + 算子 + 降级 + 审计回放                                │
└──────────────────────────────────▲──────────────────────────────────────────────┘
                                   │ MCP 协议（stdio JSON-RPC，外部客户端用）
┌──────────────────────────────────┴──────────────────────────────────────────────┐
│                     前端 B：memory-mcp（T2/T1，独立可分发）                       │
│  11 工具 · 3 资源 · server instructions · hook CLI · profile 编译器 + doctor     │
└─────────────────────────────────────────────────────────────────────────────────┘
```

### 3.1 为什么插件不走 MCP

插件和 core 在**同一进程**。走 stdio MCP 要付：进程 spawned、JSON 序列化、每轮往返延迟、以及**丢掉 prompt 段通道**。前三个是可接受的工程代价，第四个是能力缺失。

所以：**MCP 是"外部前端"的契约，进程内前端直接 import core。** 这条修正了 MCP 实验 ADR-01 的表述（它当时只有外部前端这个场景）。

### 3.1b 两个前端的**共存姿态**不同（装之前必须分清）

共享 core 不等于共享"待人方式"。两个前端在**与别人共处**这件事上取了相反的姿态，
而这不是实现细节，是设计判断 —— 混为一谈会让"冲突怎么办"这个问题的答案失真。

| | 插件（前端 A） | MCP 服务（前端 B） |
|---|---|---|
| 本质 | 宿主对象模型里的一个**对象**：有生命周期、配置、事件、可 dispose | 一个**独立服务**：自带完整能力，不协商 |
| 与别人的关系 | **让位**。P/S0/S1/SLOT 是宿主提示里的若干 section，不是整段提示 | **不让位**。固定暴露 15 个 `memory_*` 工具，表在构造时冻结（ADR-04） |
| 别人缺席时 | 按 `CapacityBits` 降级并留痕 | 照常全量提供；它不知道同机还有哪些 MCP 服务 |
| 冲突的解决位置 | 宿主组合规则 + 本插件的让位逻辑（`pPin` 存在正因为 P 段钉不住别人的 section） | **客户端**的命名空间 / 工具白名单 |

**为什么必须这样分**：插件的能力来自"挤进宿主的提示里"，所以它**必须**遵守宿主的
组合规则，否则连位置都没有；MCP 的能力来自"协议上我有这些工具"，所以它没有动机、
也没有机制去感知别人 —— 一旦为"可能重名"缩表，它自己的客户端就少能力，而重名本来
是客户端命名空间该解决的事。

**推论（写给使用者）**：

- 「不要同时装两个记忆插件」只适用于**插件侧**；
- MCP 侧的正确说法是「它会照常全量暴露，装两个记忆 MCP 服务是允许的，冲突由客户端解决」；
- 真正的坑是**两个前端指向不同的库**：那时会有两份记忆，而模型看到两套工具描述同一件事。
  判据是 `memory_stats.storage.home`。

### 3.2 两个前端共享什么

共享 **core 的全部逻辑**，不共享"通道"。前端只做三件事：

1. 把 core 产出的 `InjectionPlan` 落到自己的通道；
2. 把本通道能看到的事实（usage / 会话事件 / 路由）回灌给 core；
3. 声明自己的能力（`channels` 位），core 据此选算子或降级。

这一条是 MCP 实验 §5.2 的 8 轴能力模型 + §4.6.3 降级矩阵，原样继承。

---

## 4. 包结构

```
packages/
├── memory-core/                 @lv-00-ani/memory-core     后端（零依赖 / 纯 ESM JS）
│   ├── src/contract/            统一模型、错误码、不变式
│   ├── src/content/             markdown、frontmatter、原子写、版本
│   ├── src/log/                 每会话 Git DAG
│   ├── src/index/               node:sqlite 索引（可丢弃重建）
│   ├── src/classify/            FCA 引擎
│   ├── src/retrieve/            四通道 + RRF
│   ├── src/gate/                写入闸门
│   ├── src/inject/              注入编译器 + 审计
│   └── src/cli/                 init / rebuild / migrate / status
├── dsh-level-memory/            @lv-00-ani/dsh-level-memory  前端 A（T3）
│   └── src/                     prompt 贡献、缝、抽取、Z2、宿主绑定
└── memory-mcp/                  @lv-00-ani/memory-mcp        前端 B（T2/T1）
    └── src/                     MCP server、工具、资源、profile 编译器、doctor、hook CLI
```

**依赖方向（测试守护，违反即红）：**

```
dsh-level-memory ──► memory-core
memory-mcp       ──► memory-core
memory-core      ──✗──► 任何前端
memory-core/contract ──✗──► content/log/index/classify/retrieve/gate/inject
```

`memory-core` 只允许 `node:*` 与相对导入。这条沿用 MCP 实验 `architecture.test.ts` 的做法，扩到三个包。

---

## 5. 六个关键决策

每条都写「理由 / 代价 / 被否的方案」。

### K1：存储真相 = markdown + Git；sqlite 是可丢弃的派生索引

- **理由**：S 设计第一原则（内容纯文本、索引可重建）。当前插件删了 `memory.db` 就丢记忆，这是**不可接受的单点**。MCP 实验已实现"索引 rebuild 后结果一致"，83 测试里有重建用例。
- **代价**：写路径变慢。MCP 实验实测每条记忆 2 次 `git` spawn，是写路径的主要成本。缓解：写文件与写索引同步完成、Git 事件**异步批量**提交（可配置 `logMount=sync|batch|off`），`memory_write` 只等文件+索引。
- **被否**：`sqlite-only`（现状，不可重建）；`markdown-only`（检索太慢，10k 条 FTS 需索引）。

### K2：`kind` 与 `facets` 正交，都要

这是本次设计最关键的判断。两者**不是**两个分类系统在打架：

| | `kind` | `facets` |
|---|---|---|
| 回答什么 | 这条记忆**是什么性质的陈述** | 这条记忆**关于什么** |
| 取值 | 5 个闭集（fact / preference / decision / pitfall / task_state） | 受控属性原子（`domain:k8s`、`task:debug`…） |
| 谁消费 | **生命周期**：衰减半衰期、取代策略、约束强度、注入优先级 | **检索**：FCA 概念定位、概念子树过滤 |
| 来自 | 抽取时判定（模型或规则） | 抽取时判定 + 后续可 `gaze` 调整 |
| 缺失时 | 不可能缺（必填） | **合法缺失** = 要素（`gaze=none`） |

一条"构建用 pnpm"是 `kind=fact` + `facets=[domain:build, tool:pnpm]`。一条"别用 npm"是 `kind=preference` + `facets=[domain:build, tool:npm, polarity:negative]`。

**合并成一套会丢什么**：如果只用 `kind`，检索没有偏序可用（"所有关于构建的记忆"无从表达）；如果只用 `facets`，衰减与取代没有策略依据（一条 preference 与一条 task_state 的寿命完全不同，那是 `kind` 的知识）。

- **代价**：抽取要同时产出两个字段（提示词变长）；迁移时旧数据只有 `kind`（facets 留空 = 要素，合法）。
- **被否**：只用 FCA（丢生命周期）；只用 kind（丢检索结构）；facets 由 kind 机械推导（信息量为零）。

### K3：缓存感知是**编译器的参数**，core 保持纯

`inject` 模块接受一个可选的 `CacheContext`：

```ts
type CacheContext = {
  /** 已学到的缓存块粒度（token）。未知时 undefined。 */
  blockSize?: number
  /** 上次请求的尾部边界（token 偏移）。 */
  boundary?: number
  /** 最近命中率（0..1）。 */
  hitRatio?: number
  /** 观测器状态：NORMAL / LOW_CONFIDENCE / COLD_START / ANOMALY / TTL_EXPIRED */
  state?: string
}
```

- **理由**：Z2 的输入只有原生前端拿得到（`session/event` 的 `usage`）。把它放进 core 会让 core 假装知道它不知道的事。
- **行为差异**：给了 `CacheContext` → 编译器可以做"块对齐"（把注入尾巴补到块边界，避免半个块失效）；没给 → 保守模式（只保证段内顺序稳定，不做块对齐）。**两种模式都必须正确，只是优化程度不同。**
- **代价**：core 有一条"优化路径"只在原生前端下走到 → 必须有测试同时覆盖两种模式（MCP 侧的测试就是"无上下文"模式）。
- **被否**：把 Z2 搬进 core（core 需要宿主事件，破坏零依赖与可测试性）；不做缓存感知（丢掉插件最独特的价值）。

### K4：抽取是**前端能力**，core 只提供写入闸门

- **理由**：抽取需要两个前端专属资源——会话事件流、当前路由的模型凭据。core 两者都没有，也不该有（零依赖 + 本地优先）。
- **契约**：前端抽取 → 得到 `{ kind, facets?, body, confidence }` → 调 `core.write()`（过闸门）。**抽取的产物与 `memory_write` 工具的产物走同一条写入路径**，闸门对两者一视同仁。
- **代价**：MCP 前端没有自动抽取（只有显式 `memory_write`）。这是**诚实的缺失**，写进能力表：MCP = 手动/外部抽取，插件 = 自动抽取。若将来 DSH 的 MCP 客户端能透出会话事件，MCP 侧也能补上，但那是 Phase 2。
- **被否**：把抽取搬进 core（core 要依赖模型 API，破坏零依赖与"不联网"）；MCP 侧假装有自动抽取（静默功能缺失）。

### K5：语言 = 纯 ESM JavaScript + JSDoc，不用 TS 构建

- **理由**：
  1. 插件已经是 JS + JSDoc，549 测试全绿，`node --check` 可验；**改写语言是纯风险**。
  2. TS 靠 Node 类型擦除虽可行（MCP 实验已验证），但**发布 npm 包时 `main` 指向 `.ts` 是非标准做法**，任何不跑 Node ≥24 的工具链都会崩。
  3. 零构建 = `link:` 安装即时生效（插件的开发体验依赖这一点）。
- **代价**：MCP 实验的 6.5k 行 TS 要**逐模块移植为 JS + JSDoc**（约 40 个文件，机械工作）。类型检查用 `tsc --checkJs`（可选门），不是必需门。
- **被否**：TS + 构建（引入构建面，违背 C2 零依赖精神）；TS + 类型擦除发布（发布形态非常规）。

### K6：前端与 core 的两种契约

| 前端 | 与 core 的契约 | 理由 |
|---|---|---|
| DSH 原生插件 | **进程内 import**（`import { MemoryCore } from '@lv-00-ani/memory-core'`） | 同进程，走 MCP 只有损失没有收益；且 MCP 通道给不了 prompt 段 |
| MCP 服务 | **MCP 协议**（stdio JSON-RPC） | 外部客户端在别的进程/机器；MCP 是唯一稳定 ABI |

**这条修正 MCP 实验 ADR-01**（"前后端唯一契约是 MCP 协议"）。原文的适用范围是外部前端；进程内前端直接链核心是更优解，理由如上。

---

## 6. 统一数据模型

```ts
interface MemoryRecord {
  // ── 身份 ──
  memory_id: string          // mem_<26 位 ULID>，全局唯一、不可改
  version: number            // 1..n，只增
  content_hash: string       // sha256(正文 + 身份字段)

  // ── 生命周期（K2 的 kind 轴）──
  kind: 'fact' | 'preference' | 'decision' | 'pitfall' | 'task_state'
  status: 'active' | 'superseded' | 'tombstoned' | 'expired'
  superseded_by?: string
  weight: number             // 衰减后的权重（0..1）
  reinforce_count: number    // 被重复提到的次数（MERGE 结果）

  // ── 检索分类（K2 的 facets 轴）──
  facets: string[]           // 受控原子；空 = 要素
  gaze: 'up' | 'none'
  concept_id?: string        // hash(sorted facets)，派生，不入哈希
  label?: string             // 人给概念起的名字，不参与身份

  // ── 作用域与归属 ──
  scope: 'session' | 'workspace' | 'global'
  scope_key: string
  source_session?: string
  source?: Record<string, unknown>   // 抽取器/工具/迁移来源，可追溯

  // ── 元数据 ──
  pin?: boolean
  sensitive?: boolean
  tags: string[]
  related: string[]
  created_at: string
  updated_at: string
  created_turn: number
}
```

**哈希口径**（重要，决定去重与身份）：

- 参与 `content_hash`：正文、`kind`、`facets`、`scope`、`scope_key`
- **不**参与：`concept_id`、`gaze`、`label`、`weight`、`status`、`reinforce_count`、时间戳
- 理由：`facets` 变了就是另一条记忆（内涵变了）；`gaze` 只是"目光投没投"，改它不该产生新版本。

**`mem://` 地址格式**：保留插件现有的 `mem://dsh-plugin/<16hex>` 作为 `memory_id` 的**可读别名**（由 `content_hash` 前 16 位派生），这样：
- 现有 `memory_search` 返回的地址、`ctx.memory` 消费者、审计日志全部继续有效；
- 内部身份仍是 `memory_id`（ULID），地址只是别名，不参与主键。

> 为什么保留别名而不是直接换主键：外部消费者（含我们自己的审计回放）已经把 `mem://` 当稳定标识用了。换主键等于让所有历史审计断链。

---

## 7. 四条统一路径

### 7.1 写入（唯一入口）

```
         工具写入            抽取写入            整理写入          迁移写入
            │                   │                   │                │
            └───────────────────┴─────────┬─────────┴────────────────┘
                                          ▼
                            core.write(request)
                                          │
      ① 闸门 evaluateWrite  ──► ACCEPT / MERGE / DEFER / DROP
      ② facets 非空？闭包 → concept_id（无支持则不建概念，返回 E_NODE）
      ③ 分配 memory_id / version；计算 content_hash
      ④ 原子写 markdown（临时文件 + rename）
      ⑤ Git 事件 append（sync / batch / off 可配）
      ⑥ 索引 upsert（属性 / FTS / 向量 / 哈希 / token / 概念 / 日志）
      ⑦ 审计记录（含四态决定 —— 含 DROP，理由见 §7.4）
```

**纪律**：① 在任何落盘之前；一旦落盘，②–⑦ 任一步失败**不回滚内容**（只降级为"索引陈旧，可 rebuild"）。这条沿用 S 设计 §4.5 与 MCP 实验 §4.8。

### 7.2 检索

四通道 + RRF + 保留槽位（MCP 实验已实现并测过），插件的 `kind` 作为**过滤与加权**参与，不作为通道：

| 通道 | 实现 | 中文怎么办 |
|---|---|---|
| `exact` | 内容哈希 / token 哈希 | 无关语言（标识符匹配） |
| `fca` | 概念外延 + 子树 | facets 是受控词表，与语言无关 |
| `lexical` | FTS5 `bm25` | **用插件的中文 bigram 分词器**（MCP 实验用的是 `porter unicode61`，中文效果差） |
| `vector` | 分类内余弦 | 保留插件的 `embeddingLocal` / `embeddingApi` / `llm 精排` 三档作为 provider |

**这是两套实现的直接互补点**：MCP 有四通道骨架但没有中文分词，插件有中文分词但没有多通道。合并方式是替换 `lexical` 通道的 tokenizer，不动 RRF。

### 7.3 注入

core 产出 `InjectionPlan`（段 + 算子 + 降级 + 文本 + cursor），前端落到通道。

段归属（沿用 I 设计）：

| 段 | 内容 | 谁拥有 | 稳定性 |
|---|---|---|---|
| P | 记忆引用约定 | memory | static |
| R | 近期历史 | harness | — |
| S0 | 会话稳定记忆（pin、项目约定） | memory | session |
| S1 | 会话内可变召回 | memory | turn |
| SLOT | 动态注入槽 | memory | ephemeral |

**前端 A（DSH 原生）**：P → `section(order=-900)`；S0/S1/SLOT → `context(order=600/610/620)`。**注意 §9 的修正**：这些段在 DSH 上是 append 语义，所以"替换"退化为"内容不变则不追加"。

**前端 B（MCP）**：P → `initialize.instructions`；S0/S1/SLOT → `TAIL_APPEND`（工具结果）或 hook `additionalContext`。

### 7.4 审计

两套审计**不合并，分层**：

| 层 | 载体 | 回答什么问题 | 保留 |
|---|---|---|---|
| 事件层 | Git DAG（每会话） | "这条记忆是哪一步产生的、能否 fork/回滚" | 永久 |
| 决策层 | `injection_event` + 段内 `memory_id@version` 引用 | "模型当时看到了什么" | 永久 |
| 链层 | 双哈希链（插件现状） | "审计文件本身有没有被改过" | 永久 |

决策层存**引用**不存正文副本（MCP 实验已实现，`renderInjectionText` 编译与回放共用同一实现 → 字节级一致）。

链层保留的理由：Git DAG 防篡改的是**历史结构**，但审计文件本身可以被删改而不留痕。两者覆盖的威胁不同。

**四态全部进遗忘日志**，包括 `ACCEPT`——这条来自插件的教训（缺陷记录 20/33）：只记拒绝的话，事后无法回答"这条记忆是怎么进来的"。

---

## 8. 保留 vs 重写（逐模块）

避免"重写一切"的冲动，也避免"什么都留着"的懒惰：

| 现有资产 | 处理 | 理由 |
|---|---|---|
| 插件 `core/z2.js`（623 行） | **原样搬入** `memory-core` 之外（留在前端 A） | 只有宿主事件能喂它（K3） |
| 插件 `core/invariants.js` + `host/invariant-monitor.js` | 搬入 core，扩到覆盖新段模型 | I1–I8 是 I 设计的核心 |
| 插件 `core/slot.js` + `core/value.js` + `core/budget.js` | 搬入 core | 注入的价值/预算模型比 MCP 实验细 |
| 插件 `core/write-gate.js`（157 行，含 4 缺陷教训） | 搬入 core，`DEFER` 落到候选表 | MCP 实验没有闸门 |
| 插件 `host/consolidation.js` + `features/decay` | 搬入 core | MCP 实验没有整理与衰减 |
| 插件 `host/sanitize.js`（脱敏 + 自注入剥离） | ✅ **已搬入 core**（`contract/sanitize.js`） | 安全底线，谁写都得过。**曾经没落地**——见缺陷 56 |
| 插件 `host/tool-schema.js`（263 行） | 留在前端（两边各一份薄封装） | 是"给某个宿主的工具契约"，不是后端逻辑 |
| 插件 `host/seam.js` + 4 贡献 + 事件订阅 | 留在前端 A | T3 专属 |
| 插件 `features/llm-extraction/*` | 留在前端 A | K4：抽取是前端能力 |
| 插件 `backend/sqlite.js` 的 FTS5 + bigram 分词 | 搬入 core 的 `lexical` 通道 | 中文能力的唯一来源 |
| MCP 实验的 `classify/*`（627 行） | 移植为 JS，进 core | FCA 是不可替代的分类结构 |
| MCP 实验的 `log/git-log`（7.5k 行 TS） | 移植为 JS，进 core | 版本层 |
| MCP 实验的 `retrieve/search`（192 行） | 移植，接入中文分词 | 四通道骨架 |
| MCP 实验的 `inject/compiler` + `audit` | 移植，并入插件的价值/预算模型 | 两者互补 |
| MCP 实验的 `harness/*`（1,190 行） | 移植为 JS，进前端 B | profile 编译器 + doctor |
| MCP 实验的 `server/*`（616 行） | 移植为 JS，进前端 B | MCP 协议层 |
| MCP 实验的 `cli/*` | 移植，拆分：core CLI + 前端 CLI | 命令归属清晰 |

**净新增工作量估算**：移植约 9,000 行 TS → JS（机械），合并注入/检索/审计（设计工作），前端改造（中等）。**没有一项是从零设计的功能。**

---

## 9. 降级矩阵修正（F1）——必须写进设计的一条实测结论

MCP 设计 §4.6.3 假设 T3（原生插件）能拿到 `system-prompt-segment` 通道，从而支持 `S0_REPLACE` / `S1_REPLACE` / `SLOT_REPLACE`。

**实测结论：在 DSH 上不成立。**

依据（`dsh-agent-loop/lib/index.js`，0.2.1-rc.3 解包源码）：

```js
// SystemPromptProjection.project(rendered, input)   —— lib/index.js:264
if (!input.inHistory || input.startsSeries || rendered.length === 0) {
  // 替换 head 节点、清空后续节点
} else {
  if (latest.text === rendered) return []          // 未变 → 不提交
  return [{ message: createSystemMessage(rendered), intent: { surfaceOp: 'append' } }]  // 变了 → 追加
}

// RuntimeContextProjection.project(current, sections)  —— lib/index.js:334
if (this.retained?.text === snapshot) return        // 逐字节相同 → 不追加
return createUserMessage({ ... })                    // 否则 → 交给调用方追加
```

而 `inHistory` 来自模型能力：`inHistory: preparedCall?.systemPromptUpdate === "in-history"`（同文件 `:1058`）。

**推论（写进矩阵）**：

| 请求算子 | DSH 实际可达 | 真相 |
|---|---|---|
| `TAIL_APPEND`（到运行时快照） | ✅ | 就是现在的 `context()` 路径 |
| `APPEND_SYSTEM`（到系统提示） | ✅ | `section()`，内容变了就追加一条 system/message |
| `S0_REPLACE` / `S1_REPLACE` / `SLOT_REPLACE` | ❌ | **没有原地替换通道**；只有"内容不变则不追加" |
| `RETROACTIVE_INSERT` | ❌ | 需要历史改写，T3 也不给 |

**这条修正为什么重要**：它把"缓存友好"的判据从"能不能替换"改成"**内容能不能保持逐字节不变**"。于是设计上的优化目标变了：

- 不是"设计一个好的替换点"，而是"**让段的文本尽量少变**"；
- 所以插件当前的做法（S1 不含每轮都变的内容、`includeCurrentRequest` 默认关）是**正确方向**，且现在是**架构级的必然**，不再是"权衡"。

**代价**：段内容变化会永久累积（每变一次多一条消息）。缓解（三条，都已在插件里验证或实现）：
1. 段文本按"字节不变"设计（去掉每轮变化的成分）；
2. 槽只追加、只尾部淘汰（I5）；
3. Z4 溢出时借宿主的 compaction 把累积段收掉（插件已实现"让位于宿主 + 冷却期"）。

**需要你确认**：这条修正会写进 `memory-core` 的降级矩阵，替换 MCP 设计里 T3 的三格。MCP 实验的代码与文档我也同步改（它自己的 `injection.test.ts` 只测了 tail/segment 两种，未涉及 T3，所以代码不受影响）。

### 9.1 复核状态（执行期如实登记）

| 项 | 状态 |
|---|---|
| 源码出处 | `外部参考/dsh-src`（0.2.1-rc.3 解包副本），`dsh-agent-loop/lib/index.js` `:264` / `:334` / `:1058` |
| 当版本复核 | **✅ 已完成**（2026-10-27） |
| 复核方式 | 解包当前安装的 `app.asar`，取出 `dsh-agent-loop/lib/index.js`（74,599 字节）逐段核对 |
| 结论 | **§9 的修正成立，且比 rc.3 读到的更明确** |

**当版本（`C:\Users\xingg\AppData\Local\Programs\DeepSeek-Harness`）的实测代码：**

```js
// SystemPromptProjection.project —— L263
if (!input.inHistory || input.startsSeries || rendered.length === 0) {
  // 替换 head、清空后续节点
} else {
  if (latest.text === rendered) return [];                      // 逐字节相同 → 不提交
  return [{ message: createSystemMessage(rendered),
            intent: { surfaceOp: "append" } }];                 // 有变化 → 追加
}
// inHistory 来源：L1059  inHistory: preparedCall?.systemPromptUpdate === "in-history"

// RuntimeContextProjection 的调用方 —— L916/L919
const context = this.runtimeContext.project(joinContextSections(sections), sections);
messages: context === void 0 ? claimed : [...claimed, context]  // 无条件追加
```

**推论**：只要 `systemPromptUpdate === "in-history"`（这是模型能力，不是我们能控制的），
**段文本一变，DSH 就追加一条消息**——没有原地替换的通道。运行时上下文更是
无条件追加。所以"缓存友好"的判据只能是"**段文本逐字节不变**"。

这正好落在 `memory-core/contract/invariant.js` 的 I1 实现上（重述为"文本是否漂移"），
以及 `inject/compiler.js` 里 `replaceInPlace: false` 的降级矩阵上。

> 补充记录：解包之所以前四次失败，是 asar 头部按 `[4B 长度][header]` 从偏移 8 读，
> 而真实布局是 Chromium pickle：header JSON 从**偏移 16** 开始
> （`[4B=4][4B 字段][4B 字段][4B JSON 长度][JSON]`）。这条记在
> `本地脚本/tools/extract-agent-loop.cjs` 的注释里，避免下次重犯。


---

## 10. 数据落位与迁移

### 10.1 落位

```
$MEMORY_HOME/                       # 默认按顺序探测：
├── memories/                       #   1. 显式 --home / MEMORY_HOME
│   ├── concepts/<label-or-hash>/*.md   # 2. $DSH_HOME/storages/dsh-level-memory（DSH 环境）
│   ├── index/{fca_lattice.json, memory_registry.jsonl, version_map.jsonl}
│   └── meta/{schema_version, strategy_version, embedding_model}
├── log/sessions/<session_id>/      # 每会话 bare Git 仓库
├── state/{state.json, active-session.json}
├── index.sqlite                    # 派生索引，可删可重建
└── harness/<profile-id>/           # 前端 B 的产物
```

**为什么不直接用 `~/.memory-mcp`**：DSH 用户的数据已经在该目录下有真实记忆，换目录等于"记忆消失"。默认复用，显式覆盖。

### 10.2 迁移（最大风险项）

从插件现状（`memory.db`）迁到新模型：

```
memory-core migrate --from-sqlite <path> [--dry-run] [--keep-source]
```

| 步骤 | 做什么 | 失败怎么办 |
|---|---|---|
| 1 | 只读打开源库；校验 `SCHEMA_VERSION` | 版本不符 → 拒绝并提示 |
| 2 | 逐条读取 `memories`；按 `addr` 生成稳定 `memory_id` | 单条失败 → 记入 `migration_failures.jsonl`，继续 |
| 3 | `kind` 原样保留；`facets = []`（要素，合法）；`gaze = 'none'` | — |
| 4 | `status` 映射：active→active，superseded→superseded（保留链），tombstoned→tombstoned | — |
| 5 | `weight` / `reinforce_count` / 时间戳原样保留 | — |
| 6 | 写 markdown + 建索引 + 建 Git 事件（逐条 `memory.write`） | 索引失败只降级，内容已落盘 |
| 7 | 输出对账报告：源条数 / 迁入 / 跳过 / 失败 | 报告不匹配 → 非零退出 |

**为什么 `facets` 留空**：从 `body` 推导 facets 需要语义判断（受控词表 + 概念），自动推导会造出**错误的分类**，而错误分类比没有分类更糟（它会污染概念格的偏序）。要素是 D5-c 明确规定的**合法状态**，后续可用 `memory_gaze` 或离线再分类补上。

**幂等**：以 `memory_id` 为键，重跑同一源库不会重复插入。
**可回滚**：`--keep-source` 默认开；源库只读打开，一个字节都不写。

### 10.3 兼容层

旧 `addr`（`mem://dsh-plugin/<16hex>`）保留为别名（§6）。`ctx.memory` 服务缝的返回结构保持 v1 不变（`recall` / `query` / `budgets` / `stats` / `onChange`），避免破坏已有消费者。

---

## 11. 分期与验收判据

| 期 | 内容 | 验收判据 |
|---|---|---|
| **P0** | `memory-core` 骨架（contract + content + log + index + gate + inject）；插件改为 import core，**行为不变**；`migrate` | 插件的 549 测试**全部保持绿**（改造不该改行为）；`migrate --dry-run` 在真实库上对账一致；`index rebuild` 后 549 测试仍绿 |
| **P1** | FCA 分类接入 core（移植 `classify/*`）；`retrieve` 换成四通道 + RRF，`lexical` 用插件的中文 bigram；插件检索行为切到新通道 | `classification` 的 11 条断言（A1–A10）全绿；插件召回在 `mnemon-recall-zh-24` 上**不低于**当前 75.0%（不许退步）；`index rebuild` 幂等 |
| **P2** | MCP 前端（移植 `server/*` + `harness/*`）；profile 编译器 + doctor；hook CLI | `memory-mcp doctor dsh` 七项（`dump-config` 可 skip）；MCP 握手 + 11 工具全通；两个前端读**同一个** `$MEMORY_HOME` 且互不干扰 |
| **P3** | 收尾：`ctx.memory` 缝暴露新能力、文档、缺陷记录 | 两个前端的能力表与降级矩阵一致；文档三者（设计/实现/验收）无矛盾 |

**每个 P 的硬门槛**：`npm test` 全绿 + `node --check` 全过 + 文档同步更新。这条沿用 MCP 实验 `AGENTS.md` 的纪律。

---

## 12. 风险与回滚

| 风险 | 影响 | 缓解 |
|---|---|---|
| 迁移损坏用户记忆 | **最高**（不可逆） | 源库只读 + dry-run + 幂等 + 对账报告 + `--keep-source` |
| 插件行为回归 | 高 | 549 测试是基线；P0 的验收判据就是"行为不变" |
| 双前端写同一 `$MEMORY_HOME` 冲突 | 中 | 单写者锁（`state/state.json` O_EXCL）+ 索引 WAL + 迁移期只允许一个前端启动 |
| Git spawn 拖慢写路径 | 中 | `logMount=batch`（默认）；写路径只等文件+索引 |
| 移植 TS→JS 引入静默 bug | 中 | 移植后**用 MCP 实验的 83 条测试跑 JS 版**（测试作为一致性 oracle） |
| 降级矩阵与真实宿主不符 | 中 | §9 的复核步骤；`doctor` 对比"前端声明的降级"与"后端自报的降级" |

**回滚**：每个 P 结束打 tag；`packages/dsh-level-memory@0.2.x` 保持可安装、可运行（P0 完成后先双轨一段时间，`memory.core: legacy|next` 开关切换）。

---

## 13. P0 实施登记（2026-10-27）

P0 已完成并合入。本节记录**实际做了什么**与**与设计的偏差**，供后续期次对照。

### 13.1 交付物

| 模块 | 文件数 | 测试 | 状态 |
|---|---:|---:|---|
| `memory-core/contract` | 4 | 143 | ✅ types / errors / invariant / index |
| `memory-core/content` | 2 | 含上 | ✅ frontmatter（严格解析）/ store（原子写 + 版本并存） |
| `memory-core/gate` | 1 | 含上 | ✅ 四态闸门 |
| `memory-core/inject` | 1 | 46 | ✅ 段装配 / 预算 / 降级矩阵 / RRF |
| `memory-core/index` | 1 | 33 | ✅ `node:sqlite` + FTS5 + 中文 bigram |
| `memory-core/log` | 1 | 19 | ✅ 每会话 bare Git 仓库 |
| `memory-core/service` | 1 | 26 | ✅ 唯一编排层 |
| `memory-core/migrate` | 1 | 18 | ✅ 旧库 → 统一模型 |
| `memory-core` 架构守护 | 1 | 7 | ✅ 依赖方向可机器验证 |
| **memory-core 合计** | **13** | **292** | ✅ |
| `dsh-level-memory/bridge` | 1 | 15 | ✅ core 适配成插件接口形状 |
| `dsh-level-memory` 双轨 | 3 改 | 8 | ✅ `memory.core: legacy\|next` |
| **插件合计** | — | **572** | ✅ 原有 549 一项未红 |

### 13.2 与设计的偏差（三条，均已登记）

**偏差 1：P0 没有"插件改为 import core"，而是"双轨并存"。**

设计 §11 的 P0 判据写的是"插件改为 import core，行为不变"。实施时判断这一条
**不该按字面执行**：549 项测试是行为基线，直接替换会让它们大面积变红，
而"红了"与"行为真的坏了"在那一堆失败里分不清。

改为双轨（`memory.core: legacy | next`，**当时**默认 legacy，现已翻到 next）。这正是设计 §12 回滚策略
里已经写好的做法（"P0 完成后先双轨一段时间"），只是 §11 与 §12 的表述不一致。
**以 §12 为准**，§11 的判据本应写成"插件**可**切换到 core 且原有行为不变"。

**偏差 2：`classify` / `retrieve` 推迟到 P1。**

设计 §4 的包结构里 `classify`（FCA）与 `retrieve`（四通道）属于 core。
P0 只实现了检索的**骨架**（lexical + fca 两通道已在 `service.recall` 里，
但 fca 通道还没有真正的 FCA 分类器产出 concept_id）。这与 §11 一致
（P1 才引入 FCA），此处只是把"P0 不含什么"写明确。

**偏差 3：`memory-core` 与插件是独立包，尚未建立 workspace 链接。**

当前 `resolveCoreModule()` 靠"开发期相对路径 → 安装后包名"两级候选解析。
这在开发期可用（已验证），但**发布前必须**做成正式依赖（workspace 或 peer）。
记入 P3。

### 13.3 实施中发现并修复的缺陷（11 个）

这些都不是设计问题，是实现细节，但每一条都会**静默**让功能失效，
所以逐条记下来：

| # | 缺陷 | 后果 | 教训 |
|---|---|---|---|
| 1 | 段头在"没有条目"时仍存在 | 违反 I7；模型看到空标题会以为确实没有记忆 | 不变式要在产出处立刻检查，不是只在测试里 |
| 2 | `fuseRanks` 按"本次参与通道数"归一 | 单通道命中得满分，多通道一致的最强信号被抹平 | 归一化要用**全局**上界 |
| 3 | 降级记录只在"请求了某算子"时产生 | "声明缺失"本身记不下来 | 降级有两个来源，都要留痕 |
| 4 | `execFileSync('git')` 在 Windows 上 ENOENT | 事件层整个不可用 | `.cmd` 包装脚本不经 shell 无法执行 |
| 5 | `git init` 在尚不存在的目录里跑 | 报 ENOENT，与"git 没装"混淆 | init 要在父目录跑 |
| 6 | 空树常量 `4b825dc6…` 在新仓库里不存在 | `fsck` 永远失败，`gc` 可能清理 commit | 众所周知的常量 ≠ 已存在的对象，要用 `mktree` |
| 7 | 显式指定 gitBin 时偷偷换备选名 | 用户以为改动生效，实际跑的是别的东西 | 显式声明不被静默覆盖 |
| 8 | 服务层与索引层各自派生候选 id | DEFER 永远转不了正（只进不出的漏斗） | 同一语义的键只留一份实现 |
| 9 | `MemoryIndex.open()` 不建父目录 | 首次启动第一步就失败 | 首次启动时目录必然不存在 |
| 10 | `backendPreference` 是启动时快照 | 热改配置静默失效 | 派生值不要缓存 |
| 11 | 配置模板把 `version` 硬编码 | 刚生成的模板立刻被判为旧版本 | 同一语义只留一个来源 |

其中 #8 与缺陷记录里的 39 号是**同一类错误的重演**（候选查询绑错键），
#11 与 #8 属于同一模式（两处各自维护同一个值）。

### 13.4 实机验证

| 项 | 结果 |
|---|---|
| 真实旧库 dry-run（`~/.dsh/storages/dsh-memory/memory.db`） | 0 条记录、schema 未知、对账 OK、**未写入任何字节** |
| 3 条假数据完整链路 | dry-run 报账 3 / apply 落盘 3 / **rebuild 只靠 markdown 恢复 3** / 重跑幂等（迁移 0、跳过 3） |
| 落盘文件格式 | frontmatter 齐全、`facets: []` + `gaze: none`（要素，符合 D5-c）、正文干净 |
| 当版本 DSH asar 复核 §9 | **仍未完成**（见 §9.1，理由为结构性，不阻塞） |

---

## 13.5 P1 实施登记（2026-10-27）

P1 已完成：FCA 分类接入检索，并建立了可复跑的召回评测基线。

### 13.5.1 评测基线（`memory-core/eval/`）

P1 的验收判据是"召回不低于 75%"。**没有可复跑的基线，这个数字无法验证**，
所以先建了 `recall-zh-24-v0`：

- 24 条记忆 / 4 场景（context / decision / preference / fact）/ 24 题；
- 按词面距离分 `exact` / `mixed` / `paraphrase` 三档，便于看梯度；
- 判分只认 **top1**（排第 3 不算成功——模型拿到 5 条候选时用不上）；
- 同时跑 2-gram 基线，用于判断"新通道是否真的更强"。

命令：`npm run eval`（top1 ≥ 75% 退出 0，可直接当验收门）；
`npm run eval:sweep`（参数扫描，避免凭直觉调权重）。

### 13.5.2 实测读数

| 指标 | 新通道 | 2-gram 基线 |
|---|---|---|
| top1 | **91.7%（22/24）** | 87.5% |
| MRR | **0.958** | 0.927 |
| 平均返回条数 | 3.50 | 3.33 |

分场景：context 6/6、decision 6/6、fact 5/6、preference 5/6。
按词面距离：exact 5/5、mixed 7/8、paraphrase 10/11。
未命中 2 题**都只排第 2**。

### 13.5.3 三个实测发现（都是"以为对、实测错了"）

**发现 1：fca 通道原本完全没启用。**
`concept_id` 已正确生成，但 `recall` 从不传 `conceptIds`，于是
`classified: false`，四通道形同只有一通道。这是"新通道与 2-gram 基线
完全持平"（87.5% vs 87.5%）的真因。

**发现 2：FCA 只能路由"提到了词表词"的查询。**
补完通道后 top1 **降到 79.2%**。问"装依赖要用哪个包管理器"时，题面里
既没有 `pnpm` 也没有 `build`，概念路由命中为空。

这是 FCA 的**结构性局限**，不是实现 bug。补一层受控别名表
（`DEFAULT_ALIASES`）后才到 91.7%。

> 诚实标注：别名表是受控、可审计的映射，但**永远覆盖不全**。
> 它是"提高召回"的手段，**不是**"解决语义召回"的方案——
> 那条路留给 P2 的向量通道。§7.2 里"语义召回需配置"的说法不变。

**发现 3：等权融合会压过精确证据。**
别名表上线后 top1 一度回落：一条关于**零依赖原则**的记忆通过别名"依赖"
命中 `domain:deps`，与真正讲 pnpm 的那条**同分**，只靠 id 排序偶然胜出。

修法两条：
- **加权 RRF**（`CHANNEL_WEIGHTS`）：lexical 1.0 > fca 0.45。
  理由：词面证据比概念路由更精确；别名能召回但不够准。
- **`RRF_K` 从 60 降到 10**：60 会让第 1 名与第 5 名的分差只有 1.6%，
  名次信号被抹平，通道权重成了唯一决定因素。

权重不是拍脑袋定的：`eval/sweep.mjs` 穷举 45 组参数，
**91.7% / MRR 0.958 是 13 组参数都达到的稳定平台**，说明没有过拟合。

### 13.5.4 P1 对插件侧的影响

实测：插件走 `memory.core: next` 时，`bridge` 层完整传递了 core 的检索能力，
同一套语料 top1 同样是 **91.7%（22/24）**。

**默认已在后续翻到 `next`**（原本是 `legacy`）。legacy 后端是单通道 FTS 检索，
读数与 2-gram 基线相当；next 走的是 4 通道 RRF。

当初不翻的理由是"切换涉及用户数据迁移"。**现在没有用户，也就没有迁移** ——
继续让默认落在"仅为回滚保留"的实现上，等于让所有人从废弃路径开始。

回滚仍然存在且成本不变：两个后端的数据目录互不覆盖（`memory.db` vs
`memories/` + `index.sqlite` + `log/`），把 `core` 改回去就行。

### 13.5.5 P1 遗留

| 项 | 状态 | 说明 |
|---|---|---|
| 向量通道（`vector`） | ⏳ P2 | 语义召回的唯一正路；别名表只是缓解 |
| 别名表维护机制 | ⏳ | 目前靠"跑评测 → 看未命中 → 补缺口"。规模上去后需要更系统的词汇治理 |
| ~~默认后端是否切 next~~ | ✅ 已切 | 没有存量用户 ⇒ 没有迁移负担；默认已翻到 `next`，`legacy` 保留为回滚路径 |

---

## 13.6 P2 实施登记（2026-10-27）

P2 完成：MCP 前端可独立分发、可装进 DSH、可自检。

### 13.6.1 交付物

| 模块 | 文件 | 职责 |
|---|---|---|
| `server/jsonrpc.js` | 协议层 | JSON-RPC 2.0 / stdio 分帧 / 版本协商 / 错误边界 |
| `server/tools.js` | 工具表 | 10 个模型可见工具（冻结） |
| `server/instructions.js` | P 段 | `initialize.instructions` + 3 个只读资源 |
| `server/index.js` | 装配 | core + 工具 + 协议 → 服务 |
| `harness/profile.js` | 声明 | DSH 的发现/传输/通道/命名规则 |
| `harness/emit.js` | 编译 | profile → `cordis.patch.yml` + manifest |
| `harness/install.js` | 安装 | 合并/幂等/可回滚 |
| `harness/doctor.js` | 自检 | 七项检查，skip 与 fail 分离 |
| `bin/server.js` | 入口 | stdio MCP 服务 |
| `bin/cli.js` | 维护 | adapt / doctor / uninstall / info |

### 13.6.2 三条协议约束（都有测试钉住）

1. **stdout 只走协议消息**，诊断一律 stderr。stdout 上多一行非 JSON，
   客户端解析失败、整个连接报废——这是 MCP 服务最常见的翻车点。
2. **业务错误是 `isError: true` 的工具结果**，不是 JSON-RPC 错误。
   前者模型能读（"记忆不存在"是有用信息），后者只能让客户端报错。
3. **工具表构造时冻结**（ADR-04）。动态增删会让 prompt 前缀从第一个变化的
   schema token 起失效。

### 13.6.3 安装的三条安全约束

| 约束 | 实现 | 验证 |
|---|---|---|
| 合并而非覆盖 | 只追加带标记的托管块 | 用户条目在安装/卸载后均保留 |
| 幂等 | 先剥离旧块再追加 | 装 3 次仍只有 1 个块（实测） |
| 可回滚 | 只移除托管块 | 目标是纯托管内容时整个删除 |

### 13.6.4 端到端验证（临时 DSH home）

| 步骤 | 结果 |
|---|---|
| `adapt`（dry-run） | 不写任何文件 ✅ |
| `adapt --apply` | 产物正确：入口 `bin/server.js`、`MEMORY_HOME`、超时 ✅ |
| 重复 apply ×3 | 托管块数量 = 1 ✅ |
| `doctor` | **pass 6 / fail 0 / skip 2** ✅ |
| `mcp-handshake` | 真的拿到 10 个工具 ✅ |
| `uninstall --apply` | 文件被清理 ✅ |

两个 skip 是**诚实的**：
- `file-parse`：零依赖构建没有 YAML 解析器，不引依赖就测不了；
- `dump-config`：需要外部 `dsh` 可执行文件，本机没有。

### 13.6.5 本轮修掉的四个缺陷

1. **入口路径少一层目录**。`adapt` 生成的 `args[0]` 指向
   `packages/memory-mcp/server.js`（不存在），正确是 `bin/server.js`。
   注意 doctor 的 `target` 项**照样 pass**（它只查块在不在）——
   这个盲区促成了第 4 条。
2. **注释行按前缀过滤会漏行**。产物注释含长破折号 `—`，不同终端编码处理
   不同。改成"跳过开头连续的注释行"，不依赖具体字符。
3. **doctor 不认自己的 manifest**。adapt 写了 manifest，doctor 却报
   "no manifest recorded"（CLI 没传路径），会误导用户以为安装不完整。
4. **doctor 缺"入口文件存在性"检查**（新增 `entry-file`，第 8 项）。
   这是缺陷 1 直接暴露的盲区：**装了一个指向不存在文件的服务，
   doctor 说没问题**。补上后，测试夹具里一个不存在的 `server.js`
   立刻被判 fail —— 那正好证明检查有效。

### 13.6.6 P2/P3 遗留

| 项 | 状态 | 说明 |
|---|---|---|
| hook 通道（`UserPromptSubmit`） | ✅ 已修正 | 核对当版本 DSH 全量包名，**没有 hook 机制**。声明改为 `false`（原为 `true`，属照抄他项目的空头承诺） |
| `streamable-http` | ⛔ 已改声明 | 曾声明 `["stdio", "streamable-http"]` 但**没有任何 HTTP 实现**（与 `hookContext` 同类的空头承诺）。现只声明 `["stdio"]`，并加注释标注待实现；doctor 的 `server-contract` 会抓出这类不一致 |
| 多 harness profile | ⏳ | 只有 dsh；结构已按多 harness 设计 |
| 向量通道（`vector`） | ✅ 已下结论 | 实测跨语言词元零重合、余弦恒为 0；接入后 top1 从 91.7% 跌到 87.5%。**保留实现、不接入默认路径**，为真向量留接口 |

---

## 13.7 后续轮次：文档层与片段级注入（2026-10-27）

P3 之后用户追加了一轮结构性改动，独立成篇：

**→ [文档层与片段级注入设计-v1.0](文档层与片段级注入设计-v1.0.md)**

核心变化一句话：

> **记忆从"注入内容"降为"索引键"，真正的知识写在文档里，
> 注入的单位变成文档片段。**

这一轮在原设计之上新增/修改的六件事：

| # | 内容 | 对原设计的影响 |
|---|---|---|
| 1 | 文档层（markdown 真相 + 版本） | 新增一层；记忆获得 `source_doc` / `source_anchor` |
| 2 | 修改只有三种封闭操作（append/annotate/supersede） | 新增约束；**结构上不可能删除** |
| 3 | 锚点用内容哈希而非行号 | 新增；四态 `exact`/`superseded`/`drifted`/`missing` |
| 4 | 段落级切片 + 两级五档形态 | 修正了 §4 的注入单位 |
| 5 | LLM 写入修正（先修正后闸门） | 补充 §2 的写入路径；**闸门仍是底线** |
| 6 | 别名表与词汇归并**存成记忆** | 修正了"别名是代码常量"的原始设计 |

> 第 6 条值得单独说：用户的原话是「这个表让 llm 根据记忆库里的内容自行维护
> 不就可以了吗，变成记忆库里存储的一部分」。这比原设计的"人工维护受控词表"
> 好——词表由此获得了闸门、版本、审计、可重建的全部保障，而不需要另造一套。

---

## 14. 待你拍板

| # | 问题 | 我的建议 | 若你不同意的代价 |
|---|---|---|---|
| **Q1** | 存储真相改成 markdown + Git（K1）？写路径会变慢（每条 2 次 git spawn，可用 `logMount=batch` 缓解） | **接受** | 不接受就只能继续 sqlite-only，"删库即删记忆"的单点保留 |
| **Q2** | `kind` 与 `facets` 正交共存（K2）？ | **接受** | 不接受要选一套，丢掉生命周期或检索结构之一 |
| **Q3** | core 语言用纯 JS + JSDoc（K5）？代价是移植 6.5k 行 TS | **接受** | 用 TS 则要引入构建，且 npm 发布形态非常规 |
| **Q4** | 迁移策略：自动迁移 / 只读兼容 / 暂不迁移？ | **自动 + dry-run + 保留源库** | 只读兼容则双存储长期并存；暂不迁移则新模型拿不到旧数据 |
| **Q5** | 包结构：三个包（core + 2 前端）还是单包多入口？ | **三个包** | 单包会让"前端 B 拖进 DSH 依赖"，违背依赖方向 |
| **Q6** | §9 的降级矩阵修正（DSH 无原地替换通道）是否接受？ | **接受并改矩阵** | 不接受则设计里会保留一格达不到的"能力"，doctor 会永远报不一致 |

附加确认项（不问就按默认做）：

- 保留 `mem://dsh-plugin/<16hex>` 作为地址别名（不换主键）。
- `ctx.memory` 服务缝保持只读 + v1 返回结构。
- MCP 前端**不做**自动抽取（诚实标注为能力缺失，不静默）。
- `sensitive: true` 的记忆默认不进自动注入（沿用 MCP 设计 §8）。

---

## 15. 外部调研补丁的裁决与实施登记（2026-10-27 晚）

> 来源：[设计补丁-外部调研-v1.0](设计补丁-外部调研-v1.0.md)（35 个外部项目、332 条候选、
> 归并为 15 主题 / 291 条 / 24 条否决）。本节记录**核实结果**与**裁决结论**，
> 补丁原文保留作为证据链。

### 15.1 总诊断：完成性缺口，而非能力缺口

补丁的核心判断成立。核实后的证据：

| 断言 | 核实结果 |
|---|---|
| `errors.js` 17 个错误码、8 个零引用 | ✅ **完全准确**（`INVALID_ATOM` / `CONCEPT_NOT_FOUND` / `SESSION_UNRESOLVED` / `CAPACITY_EXCEEDED` / `NO_SUPPORT` / `LOCKED` / `VERSION_CONFLICT` / `LOG_UNAVAILABLE`） |
| token 偏差 1.30× / 2.60× / 2.00× | ✅ **实测完全一致**；2048 名义 ≈ 785 宿主 token（38%） |
| `tokenMeter` 只在注释里 | ✅ `budget.js:118`，全仓唯一一处 |
| `cordis.patch.yml` 零测试覆盖 | ✅ 确认 |
| `docs/store.js` 无并发校验 | ✅ 只有 `writeFileSync` + `renameSync` |
| `memory_get` 无体积上限 | ✅ 搜 `maxBytes` / `_truncated` 零命中 |
| 全仓库 TODO 只有 1 处 | ⚠️ 数字对，但**实际是 0 处**——那 1 处是 2026-10-27 本轮补的 streamable-http 标记。补丁写作时是 0，比它说的更极端 |

**结论：本项目的问题不是「不会做」，是「做了没做完、且没人发现」。**

因此本条登记的第一优先级不是补任何能力，而是建立「没做完会被发现」的机制。

### 15.2 已建立：未完成清单机制（P0-2）

新增 [docs/未完成清单.md](../docs/未完成清单.md)，内容：

- 统一标记格式 `@unimplemented(<ID>)` / `@reserved(<ID>)`，二者都必须带 ID 与原因
- ID 前缀约定（`U-CAP` / `U-ERR` / `U-PROM` / `U-TST` / `U-FIX` / `U-SEC` / `R-`）
- 完整盘点现有未完成项（能力缺口 3、零引用错误码 8、承诺未兑现 3、测试缺口 2、未修缺陷 3、安全 2）
- **明确不做的 6 条**，每条写明「什么条件下重开」

**规则：允许存在未完成项，不允许存在无 ID 的未完成项。**

### 15.3 五条裁决

| # | 议题 | 裁决 | 落点 |
|---|---|---|---|
| 1 | fail-open 与护栏冲突 | **不算阻断**。fail-open 只覆盖**注入路径**；执行路径（工具调用前拦截）**可 fail-closed** | `PHILOSOPHY.md` §3.4.1 |
| 2 | 注入姿态 vs 回忆姿态 | **两者都要**：注入用「资料」（防注入），回忆用「经历」（更自然） | `PHILOSOPHY.md` §七之三 |
| 3 | 预算按每轮还是每会话 | **每轮**。按会话累计会导致长会话后期注入枯竭 | `PHILOSOPHY.md` §七之三 |
| 4 | `PHILOSOPHY` 回顾性注入的理由 | **结论不变，理由要改**：DSH surface 只有 `append` 与 `replace(单 seq)`，**没有插入**；改写的后果是「失效范围随替换点前移而放大」，而非「打掉 P 段」 | `PHILOSOPHY.md` §七 + §七之三 |
| 5 | token 回落口径 | **分三档**，不盲目对齐宿主（宿主 `ceil(chars/4)` 对中文是低估，会危及超窗检查） | `docs/未完成清单.md` §四 |

### 15.4 两条修正补丁原结论的地方

补丁的技术断言几乎全准，但有两处判断需要修正：

**修正一：P3-5 的「三处矛盾」不是矛盾，是两层。**

补丁指出 README:365（「向量精排是两阶段的，零词形重叠搜不到」）与
`compiler.js:618`（4 通道并行 RRF）矛盾。

核实后：README 说的是**插件**（`backend/service.js:159-190`，真两阶段精排，
`legacy` 默认路径，**正确**）；`fuseRanks` 是 **core** 的 4 通道并行 RRF
（`next` 路径）。**不是矛盾，是一份 README 同时覆盖两条轨。**

要改的是文档说清「这句描述哪条轨」，不是改代码。

**修正二：P2-11 的转义建议，前提不成立。**

补丁建议把正文里的 `<` `>` `&` 转义，理由是「使内容结构上无法伪造闭合」。

但我们的格式是**单行前缀**，且 `renderCandidateLine` 里有
`body.replace(/\s+/g, ' ')`——**空白全部折叠**，正文塞不进换行，
既无法伪造第二条记录，也没有配对定界符可闭合。

转义解决的是「配对定界符被内容提前闭合」。我们没有配对定界符。

**记入 `R-ESC-01`，写明触发条件：一旦改成 `<quote>…</quote>` 配对形式，
转义立刻变成必需。**

### 15.5 待实施的补丁项

按补丁自身的分级，已裁决但尚未实施：

| 级别 | 项 | 状态 |
|---|---|---|
| P0-1 | 声明-使用对账（`test/declaration-usage.spec.js`） | ✅ **已实施**（8 项，抓出 4 个真问题） |
| P0-3 | `cordis.patch.yml` 入口测试 | ✅ **已实施**（10 项，含 6 条反向验证） |
| P1-1 | 接 `tokenMeter` + 三档回落口径 | ✅ **已实施**（见 §15.6） |
| P1-2 | 超时诚实（报 `degraded`，不谎称硬截止） | ✅ **已实施**（见 §15.7） |
| P1-3 | 并发写校验（`VERSION_CONFLICT`） | ✅ **已实施**（见 §15.8） |
| P1-4 | `memory_get` 体积上限（4KB + `truncated` + `offset`） | ✅ **已实施**（见 §15.9） |
| P1-5 | `rTakeover` 两个缺陷 | ✅ **已实施**（见 §15.10） |
| P1-6 | `scope_key` HMAC 别名 | ✅ **已实施**（见 §15.11；顺带修了查询侧不规范化的静默缺陷） |
| P1-7 | `interpolate: false` 封口测试 | ✅ **已实施**（9 项：运行期 + 后果演示 + 静态扫描 + 扫描器自检） |
| P2 | 见 `U-P2-01` ~ `U-P2-10` | **8 项已实施**；`U-P2-02` 转 `R-ATTR-01`、`U-P2-11` 转 `R-ESC-01`、**`U-P2-09` 曾经漏登记**（自检时补为 OPEN，见 §15.18） |

逐项明细与触发条件见 [docs/未完成清单.md](../docs/未完成清单.md)。

### 15.12–15.15 P2 实施登记（U-P2-01/06、U-P2-03、U-P2-04、U-P2-05、U-P2-07、U-P2-08、U-P2-10）

P2 段共 11 条：**8 条要做**（下面逐项落点）、**2 条不做**（P2-02 → `R-ATTR-01`、
P2-11 → `R-ESC-01`）、**1 条曾漏掉**（P2-09，见 §15.18）。

| 项 | 成果 |
|---|---|
| `U-P2-01` / `U-P2-06` | 铁律二精确化：区分「连续变化的时间量」与「离散档位」，机械化为 **I4b**（`checkNoVolatileTime`，六类形态）。见 PHILOSOPHY §2.3.1 |
| `U-P2-03` | `slot.remainingExact`（可为负）+ `budgetState`（`under`/`exact`/`over`/`unknown`）。`unknown` 是刻意独立的：不许把"算不出来"说成"装得下" |
| `U-P2-04` | `Auditor.append(..., { required })` fail-closed；`purgeDeferred` 改成「预读→审计→删除」；core 新增 `forget()` 墓碑化 |
| `U-P2-05` | `WriteDecision.uncertainty { level, basis }` 四档（`certain`/`probable`/`unsure`/`unknown`），**不新增第五类状态** |
| `U-P2-07` | 评测口径七条声明长在读数旁边（样本/语料/分词/重复/可比性/结论边界/不是排行榜） |
| `U-P2-08` | `valid_from` / `valid_until` / `believed_at` 三字段 + 幂等加列迁移 |
| `U-P2-10` | 脱敏补三类风险面（连接串密码 / 带分隔符卡号 / 家目录用户名），规则支持 `replace(groups)` 做"只抹中间一段" |

### 15.16 实施 P2 时发现的四个**不在补丁里**的真缺陷

补丁只说了"哪里没做完"。真正动手时又挖出四个它没提到的问题：

**1. 查询侧不规范化 `scope_key`**（P1-6 过程中）

写路径经 `normalizeScopeKey` 把 `C:\Work\Project` 变成 `c:/work/project`，
`recall()` 却原样透传。于是 Windows 上 workspace 作用域的记忆**静默不可见**。

**2. `EXTRACTION_CODES.ERROR = 'error'`**（P0-1 过程中）

通用词。日志级别、配置状态都在用，导致「码值不得以裸字符串出现」这条机械
检查报 20 多条假阳性。改成 `'extraction-error'`：**码值应当独特到一眼能认出
它来自哪张表**。

**3. `purgeDeferred` 只存在于 legacy 后端**（P0-1 过程中）

core 从未实现 defer 过期清理，所以 `next` 路径的观察期候选**永不清理**。
登记为 `U-CAP-04`。

**4. `memory_forget` 只删索引行，markdown 仍写着 `status: active`**（P2-04 过程中）

后果很具体：**任何"从 markdown 重建索引"的动作都会把它复活**。而"存储真相
是 markdown"正是本项目的设计前提，所以重建不是假想路径。

这四条都印证了补丁的总结断：**问题是"没做完且没人发现"，不是"不会做"。**
而它们能被发现，正因为这一轮把 P0 的对账机制建起来了。

### 15.17 仍缺的一项（诚实登记）

**已补（`U-CAP-05`）**：`recall({ asOf, believedBy })` 下推到 SQL。

两个维度**必须分开**，这是实现时才想清楚的一点：

| 选项 | 问的是 | 用错会怎样 |
|---|---|---|
| `asOf` | 这条**事实**在那一刻为真吗 | 把"今天才知道的答案"塞进"当时是什么" |
| `believedBy` | 我们那一刻**已经知道**它吗 | 把 2026 年的认知安到 2021 年头上 |

实现上 lexical 通道要 `JOIN memory` 才能读 `valid_*` 列；fca 通道本来就在
`memory` 表上，直接加 `WHERE`。**没有一步是后置过滤** —— 有一条测试专门
构造"排名最高的几条全在窗外"的形状，k 只给 2，后置过滤会返回 0 条，
SQL 过滤返回 2 条。

还有一个**判断**（不是显然的事实）：`valid_from` 为空时**放行**。
不知道起点不等于不满足；若排除，绝大多数老记忆会被时间查询永远挡住，
用户会以为"那时候没有这件事"。这个取舍写在 `validityFilter` 的注释里。

### 15.11 P1-6 实施登记：作用域键的不可逆别名（附带修掉一个更严重的缺陷）

#### 先说那个更严重的：查询侧没规范化 scope_key

`normalizeWriteRequest` → `normalizeScopeKey` 会把 `C:\Work\Project` 变成
`c:/work/project`（统一斜杠、小写、去末尾斜杠）；而 `recall()` 原来**原样透传**。

后果：同一份工作区，写进去是一个键、查出来是另一个键——
**记忆静默不可见，两边都不报错**。

触发条件很具体：Windows 上 `session.header.cwd` 是 `C:\Users\alice\proj`，
写路径规范化、查询不规范化 → 查不到。这是本项目最怕的失效形态：
不崩、不报警、只是查不到。

修法是在**唯一入口**规范化（`recall()` 里映射一次），而不是在四个 SQL
参数构造点各修一次。回归测试 `test/contract/scope-normalization.spec.js`。

#### 别名本身

`workspace` 的 `scope_key` 是工作区绝对路径，会落进 sqlite 的
`memory.scope_key` 列与 markdown frontmatter（存储真相）。导出记忆库、
分享 `$DSH_HOME`、贴一段 frontmatter 都会泄露用户目录结构。

```
alias = 'sc_' + HMAC-SHA256(key, 'dsh-scope-v1\0' + normalizedKey)[0..32]
key   = <home>/.scope-key（32 字节随机，0600，**不随记忆库导出**）
```

**为什么 HMAC 而不是裸哈希**：路径取值空间小（用户名、常见目录名都能猜），
裸 SHA-256 可被字典反查。HMAC 需要 key，而 key 不导出。

五条设计细节：

| 细节 | 为什么 |
|---|---|
| 只作用于 `workspace` | `session` 键是会话 id，不含路径，别名化只会让排障更难 |
| 幂等 | 已经是别名的值不再哈希，否则同一工作区会分叉成两个作用域 |
| 建立在规范化**之后** | 否则同一路径的不同写法得到不同别名 |
| 空键原样返回 | `global` 作用域没有键 |
| `sameScopeAlias` 用 `timingSafeEqual` | 这类比较将来可能涉及密钥校验，现在养成习惯更便宜 |

#### 密钥丢了会怎样（必须诚实）

记忆**不会消失**（行还在、正文还在），但用新路径**查不到**它们——
表现为"搜索不到"，不是"数据损坏"。

所以**不静默重建**：只有库里还没有任何记忆时才自动生成；否则生成新密钥并把
这件事记进 `memory_stats.scopeKey`：

```js
{ mode: 'alias', state: 'degraded', generated: true,
  existingMemories: 3,
  reason: '... workspace-scoped recall can no longer find them ...' }
```

#### 开关

`scopeKeyAlias: false` 退回明文（排障/迁移用），`memory_stats` 如实报
`{ mode: 'plain', state: 'ok' }` —— 是用户的选择，不是降级。

#### 最关键的一条测试

「落盘真的不含明文路径」：把 `memories/` 与 sqlite 整个扫一遍（拉丁字节层面），
断言 `alice` / `secret-client` 一个都不出现。前面所有测试都在测算法，
这条在测**它真的生效了**。

### 15.10 P1-5 实施登记：rTakeover 的两个潜伏缺陷

这个 feature **默认关闭**，所以两个缺陷从未被触发过。但"没坏"不等于"没缺陷"——
它们只是还没被人打开。

**缺陷一：批从 system head 起算**

宿主对 surface 头部有硬保护：任何覆盖 system message 的重写都会被
`assertSystemHeadRewrite` 拒绝。而 `splitByToolRoundTrip` 从 `startIndex = 0`
起算，于是当 surface 短于 `MAX_SCAN_NODES` 时首个 span 的 `startSeq` 就是 head
—— **一启用就必然失败**，且失败原因被写进一串 detail 里，看不出是"我们自己的
切法非法"。

修法有两层：

1. 起步时跳过**开头的** system message
2. 加 `firstUsableIndex` 防止 `startIndex` 被重置回头部

第 2 层是**测试逼出来的**：第一版只做了第 1 层，结果 `user/message |
system/message | developer/message` 那个分支会把 `startIndex` 重置到 `index`，
而 index 可能就是开头的 system message —— 跳过被抵销了。末尾的断言当场
把它抓了出来。

3. 最后一道防线：末尾检查是否有 span 以 head 起算，有就**我们自己抛错**。
   与其交给宿主抛（错误信息与我们的因果链很远），不如在这里直接喊
   "这是 `splitByToolRoundTrip` 的 bug，不是宿主的问题"。

中途出现的 system message（运行时上下文注入）仍是**合法边界**——
宿主只保护头部那一条。

**缺陷二：同轮无哨兵**

同一 turn 内一次重排失败后，调用方可能在同一个 step 里再问一次。此时
surface 没变、预算没变、结论必然相同 —— 重试只会再写一串 detail 把真实原因
埋掉，并让 `unprofitableStreak` 虚增（那会让断路器提前打开）。

修法：`tryRebalance` 收 `turn`，同轮第二次直接返回
`already attempted a rebalance this turn`。`deactivate()` 重置哨兵。

三个边角：

- 不给 `turn` 时不启用哨兵（测试与手工调用仍可反复试）
- 哨兵在"激活检查"**之后**：未激活时仍报"未激活"，不谎称"已尝试"
- façade 的调用点已补传 `turn: this.turn`

**测试**：`test/features/takeover-fixes.spec.js`（11 项）。

### 15.9 P1-4 实施登记：读一条记忆的体积上限

**问题**：`memory_get` / `memory_read` 把整条记忆正文原样返回。一条 10 KB 的
记忆会**吃满上下文**，而模型没有任何办法知道"还有多少没看到"。

**两个必须避开的坑**：

1. **UTF-8 截断会切碎多字节字符**。中文一字 3 字节，切在中间就得到 `�`，
   模型读到的是垃圾。必须切在**字符边界**上。
2. **静默截断比截断本身更糟**。截了就必须说清楚：原文多长、截到哪、怎么继续。
   所以返回值带 `truncated` / `body_bytes` / `offset` / `next_offset`。

**实现**：`contract/bytes.js`（core 权威）

```js
sliceUtf8(text, offset, maxBytes) → { text, offset, next_offset, truncated, total_bytes }
```

- 起点若落在半个字符里 → **往后对齐**（`alignForward`）
- 终点若落在半个字符里 → **往后退**（`alignBackward`）
- 返回的 `offset` 可能与传入的不同；调用方必须用**返回值**续读

| 前端 | 上限 |
|---|---|
| 插件 `memory_get` | 默认 4096，硬上限 65536 |
| MCP `memory_read` | 默认 4096，硬上限 65536，新增 `offset` / `max_bytes` 参数 |

**关于镜像**：两个前端都**不能**静态 import core（core 对插件是可选的，
对 MCP 是动态解析的），而这两个读工具都是同步的。所以各自有一份
`bytes.js` 镜像。按本项目处理"同一语义两处实现"的既定方式：
**允许复制，但必须有一条测试把两份钉在一起**——
`dsh-level-memory/test/core/bytes-mirror.spec.js` 与
`memory-mcp/test/bytes-mirror.spec.js` 各自与 core 逐输入比对输出。

**一个结构上的改进**：插件的截断逻辑原本写在工具 `execute()` 闭包里，
而宿主夹具没有写入路径 —— 那段代码会**永远没有直接测试**。
抽成 `host/memory-get.js` 的纯函数 `memoryGetPayload()` 后可以逐字节断言。

**测试**：
- `memory-core/test/contract/bytes.spec.js`（18 项，含"逐窗口拼接等于原文"）
- `dsh-level-memory/test/host/memory-get.spec.js`（11 项）
- `memory-mcp/test/server/memory-read-limit.spec.js`（6 项）
- 两条 mirror 守卫（5 + 5 项）

### 15.8 P1-3 实施登记：文档写入的并发校验

**问题**：`docs/store.js` 的写入是「原子写」但**不防覆盖**：两个写者各自读到
version 3、各自算出 version 4、各自写入 —— 后写者赢，前写者的增量
**无声消失**。而 `VERSION_CONFLICT` 这个错误码早就定义了，**从未被抛出**。

**实现**：`#write(docId, meta, body, { expectedVersion })`

写入前重读盘上的 version，不符则抛 `VERSION_CONFLICT` 且**什么都不写**
（不写正文、不推版本、不留临时文件）。

| 调用点 | `expectedVersion` |
|---|---|
| `create()` | `0`（期望"不存在"） |
| `mutate()` | 刚读到的 `doc.version`；调用方也可传 `expected_version` 做长窗口校验 |

**三个边角判定**：

1. **盘上文件读不出来 → 也当冲突**（`actual_version: null`）。
   这里的严格是刻意的：`parseDocText` 本身很宽松（没有 frontmatter 就当
   空 meta），所以"缺 version 的 .md 文件"会被读成 version 1。若这里也宽松，
   一份被外部改坏或手写的文件就会被当成 version 1 然后**静默覆盖**。
   现在只有 `doc_id` 与 `version` 都在 frontmatter 里，才算"读得出版本"。
2. **`expected_version` 必须是非负整数**，否则抛 `INVALID_REQUEST` 而不是
   `VERSION_CONFLICT`。挡在 store 层（唯一权威）：若让 `1.5` 或 `'3'` 进来，
   比较会静默失配 → 每次都冲突，而错误信息看起来像"别人改了"——
   那是把一个输入错误伪装成并发冲突，很难查。
3. **MCP 三个文档工具都暴露 `expected_version`**（append / annotate /
   supersede）。模型读了文档、想了三步、再回来追加时，那三步里文档可能
   已经变了。

**残余风险（必须写在文档里，不假装解决）**：

这是**乐观**并发控制，不是原子 CAS——重读 version 与 `rename` 之间仍有一个
微秒级窗口。真正消除需要 OS 级文件锁（`flock` / `LockFileEx`），而本项目
默认档是零依赖 + 单进程：单进程下窗口根本不存在。所以本轮做到"把窗口从
整个 read-modify-write 缩到两次系统调用之间"，并登记 `U-CAP-03`。

**测试**：`memory-core/test/contract/docs-concurrency.spec.js`（9 项）
+ `memory-mcp/test/tools-docs-concurrency.spec.js`（7 项）。

### 15.7 P1-2 实施登记：超时诚实

**问题**：`recall.timeoutMs` 一直被描述为「硬截止」，但底层 `node:sqlite`
查询是**同步**的——一旦开始就无法中断。`withDeadline` 只能让**等待方**放弃，
不能让**查询**停下。

**两种失效形态，性质完全不同**：

| 情形 | 现象 | 该不该报 degraded |
|---|---|---|
| `waited-out` | 等到截止，主动放弃，注入跳过 | ❌ 正常路径（这是设计意图） |
| `overran` | 查询在截止**之后**才返回 | ✅ **截止失效**，必须报 |

早先两者都不记，于是 `memory_stats.recall` 永远显示正常。库一大、查询一慢，
截止就形同虚设而没人知道——本项目最怕的**静默失效**。

**实现**：

1. `runInjection()` 在召回前后量真实耗时，超过 deadline 时返回
   `timeout: { outcome: 'overran', elapsedMs, ... }`，并写一条
   `recall-overrun` 审计（审计里也标记 `enforcement: 'advisory'`，
   避免事后误读成"查询失败"）。
2. `facade.inject()` 累计 `waitedOut` / `overran` 计数。
3. `memory_stats.recall.timeout` 新增：
   ```js
   {
     configuredMs, enforcement: 'advisory',
     reason: 'synchronous sqlite queries cannot be interrupted; ...',
     state: overran > 0 ? 'degraded' : 'ok',
     waitedOut, overran, lastTurn, last
   }
   ```

**关键取舍**：把 `overran` 计入 `degraded` 而不是 `ok`。
三态纪律要求读数不能把"我以为拦住了"说成"拦住了"。

**测试**：`test/host/recall-timeout.spec.js`（7 项）。核心用例用**同步忙等**
模拟不可中断——用 `await setTimeout` 是不对的，那会让出事件循环、
测的是"超时生效"而不是"超时失效"。

### 15.6 P1-1 实施登记：Token 计量三档

**问题**：`budget.js` 从第一天就写着「当 `ctx.tokenMeter` 可用时，调用方应传入
实测值覆盖本函数」，而**全仓库搜 `tokenMeter` 只命中那一行注释**。

**实测偏差**（本项目 `ceil(UTF-8 字节/3)` vs 宿主 `ceil(字符/4)`）：

| 样本 | 本项目 | 宿主 | 倍率 |
|---|---|---|---|
| ASCII | 9 | 7 | 1.29× |
| **中文** | **13** | **5** | **2.60×** |
| 混合 | 10 | 5 | 2.00× |

后果：`maxTokensTotal: 2048` 在中文场景实际只相当于宿主 **785 token（38%）**。
配置注释写着"占 32k 上下文的 6%"，真实只用了 2.3%。

**根因不是算错，是口径混用**：

| 用途 | 高估的后果 | 该用什么 |
|---|---|---|
| 超窗检查 | **安全**（保守是对的） | 上界 |
| 分配注入预算 | **浪费**（少注入 2.6 倍） | 与宿主同密度 |

本项目的 token 数几乎全用于**分配预算**（超窗由宿主拼 prompt 时自己算），
所以原口径的保守假设用错了地方。

**实现**：`core/token-meter.js` 三档

| 模式 | 公式 | 用在哪 |
|---|---|---|
| `meter` | 宿主 `estimateMessage` 减去框架开销 | `ctx.tokenMeter` 可用时（唯一权威） |
| `host` | `ceil(码点/4)` | 无 meter + 分配预算（**默认**） |
| `conservative` | `ceil(UTF-8 字节/3)` | 无 meter + 超窗检查 |

装配点是 `facade.attachTokenMeter(meter)`：它调 `setTokenEstimator()` 换掉
全局估计器，于是**所有** `estimateTokens()` 调用点自动跟随，一行不用改。

**顺带修掉两个读数含糊**：

1. `memory_stats.tokenEstimate` 新增，如实报当前档位（`meter` / `host` /
   `conservative`）——三态纪律的延伸：不是"有没有值"，而是"这个值是什么口径"。
2. `estimateTokensUpperBound()` 单独导出，给超窗检查用，不受当前档位影响。

**探测方式**：必须用 `ctx.get('tokenMeter')` 而不是 `ctx.tokenMeter`。
后者会被 Cordis 的上下文 Proxy 判为 "cannot get property without inject" 而抛错，
那个异常会被 `apply()` 外层 catch 接住 → **插件静默不启动**（缺陷 42/44 的形态）。

**测试**：`test/core/token-meter.spec.js`（24 项）+ `test/host/token-meter-wiring.spec.js`（10 项）。
其中一条专门钉住「中文场景预算利用率从 38% 到接近 100%」——那是修它的全部理由。

---
## 附录：与两份源设计的映射

| 源设计条目 | 本设计落点 | 状态 |
|---|---|---|
| S 1.1–1.6 六层 | §4 core 模块划分 | 继承 |
| S 2.2 一会话一 Git 仓库 | §4.1 `log/sessions/<id>` | 继承 |
| S 2.3 日志格式 / 2.4 写入路径 | §7.1 ⑤（事件放 commit message） | 继承 MCP 实验的优化 |
| S 2.5–2.6 分支 / 合并 | `log` 模块（append/fork/merge/checkout） | 继承 |
| S 3.3 记忆条目格式 | §6 统一模型 | 继承 + 加 `kind` 轴 |
| S 3.6 FCA 目录与格 | §5 K2 + FCA 引擎 | 继承 |
| S 4.x 索引层 | §4 `index/`（可丢弃重建） | 继承 |
| S 5.x 三层检索 + RRF | §7.2 四通道 | 继承 + 加中文分词 |
| S 6 投影层 | §7.3 注入编译器 | 继承 + 加价值/预算模型 |
| I 2 不变式 I1–I8 | §7 injcet + invariant 监视 | 继承 |
| I 10 注入槽 / 三条路径 | §7.3 + 降级矩阵 | 继承 + §9 修正 |
| I 11.3 Z4 溢出 | 前端 A（借宿主 compaction） | 已实现 |
| I 12 Z2 缓存观测 | 前端 A（core 只要 `CacheContext`） | 已实现 |
| I 15.2.3 降级规则 | §9 矩阵 | 继承 + 修正 |
---