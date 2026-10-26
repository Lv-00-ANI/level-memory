# DSH 记忆插件设计 v0.2（定稿）

> **状态**：设计定稿，待你最后过一遍即进入实现。
> **变更**：v0.1 → v0.2 已合入全部裁定（默认纯本地无干涉 / 六项增强独立拆分 / 配置走独立 YAML / 记忆后端一次做满 / R 接管与 P 钉住可开 / P 前置 / 抽取复用当前路由）。

---

## 0. 一句话定位

`@local/dsh-memory` 是一个 **Host-only 的 Cordis bundle**：补上 DSH 缺失的记忆服务，并把 v6.0「缓存感知注入」落到 DSH 的真实扩展点上。**默认档纯本地、不联网、不额外调 LLM、不装第三方包**；所有增强能力各自一个开关、各自可降级、互不牵连。

---

## 1. 已确认的裁定（不再讨论）

| # | 议题 | 裁定 | 落点 |
|---|---|---|---|
| R1 | 默认行为 | **纯本地、无干涉、零外部调用** | §3 默认档范围 |
| R2 | R 接管 | **可开，默认关**；只在"本来就要变异"的轮次顺手做 | §7.1 |
| R3 | P 段钉住 | **可开，默认关**；开启时 P 段**前置**到最前 | §7.2 |
| R4 | 增强能力组织 | **六项独立拆分**，各一开关，互不 import | §4 |
| R5 | 记忆后端 | **一次做到极限**（多类型/冲突消解/生命周期/feedback），但默认不自动遗忘 | §5 |
| R6 | 配置文件 | **`$DSH_HOME/storages/dsh-memory/config.yaml`**，热生效，不用 Cordis config | §6 |
| R7 | 向量检索 | 三档：`fts`（默认）/ `api` / `local`；后两者需用户配置 | §5.3 |
| R8 | LLM 抽取 | 默认关；开启时**复用当前轮路由**，不引入第二套凭据 | §7.5 |
| R9 | 三态纪律 | 每个 feature 显式报 `ok/degraded/unavailable`，**绝不把不可用说成可用** | §4.2 |

---

## 2. 从 v6.0 到 DSH：物理映射

| v6.0 元素 | DSH 落点 | 机制 | 依据 |
|---|---|---|---|
| **P 段**（固定前缀） | 系统提示 section 的静态部分 + 工具 schema 集合 | `ctx.systemPrompt.section({order})` | `dsh-system-prompt/README.md:54-72,140` |
| **S0**（低频摘要） | 一个 `context` 贡献，order 较小（靠前） | `ctx.systemPrompt.context()` | 同上 `:100,140`——context 是**带 source 的 user 角色快照** |
| **S1**（高频状态） | 第二个 `context`，order 居中 | 同上 | 同上 |
| **slot**（注入槽） | 第三个 `context`，order 最大（**最靠后 = 尾注**） | 同上 | 同上；正对上 v6.0 §3.2「同内容放尾部 0.836 vs 放前部 0.254」 |
| **R**（历史） | DSH session surface 原生提供 | 不改 | — |
| **Z2**（缓存点观测） | `assistant/message` 的 `usage.cacheReadTokens` | `session/event` 监听 | `TokenUsage` 类型含 `cacheReadTokens` |
| **Z4**（溢出） | 把 R 旧内容转入 S0 | `ctx.compaction` 公开服务 | `dsh-compaction` 服务签名 |
| **审计链** | 插件自有 `audit/` 目录 | append-only + sha256 链 | v6.0 F12/F13 |
| **记忆存储** | `node:sqlite`（**Node 24 内置**，实测 FTS5+bm25 可用） | 无第三方依赖 | 实测通过 |

### 2.1 四条硬约束（诚实记录，不隐藏）

**H-1：R 的批边界不由我们控制。**
DSH 的 surface 逐条 append，框架从不给"批"打标。所以 I3 在默认档只能**观测**不能**保证**；v6.0 的 15.7% 稳态重算**在默认档复现不了**。→ 这是 `rTakover` 存在的原因。

**H-2：S0/S1/slot 是 user 角色消息，不是"段"。**
它们整块替换、位于历史之后。这对 I6（可预测替换）是**利好**（替换点天然是段起点），但代价是**不能承载 P 段内容**，也不能出现在历史之前。

**H-3：P 段零漂移做不到，只能做到可检测。**
系统提示由多插件各自注册 section，我们冻结不了别人的。默认档只能**检测漂移并标定来源**（`PromptAssembly.sections[].name`）；要真正钉住得开 `pPin`。

**H-4：DeepSeek 有 12–30 token 的固定 miss 余数。**
v6.0 §5.4.1 实测：**永远不存在 100% 命中**。所有"命中率 ≥ 95%"的指标一律改为**"覆盖 ≥ 95%"**，并在反推时用 `C_effective = C + fixed_miss_residual`（余数在线估计）。

---

## 3. 默认档范围（零依赖 / 纯本地 / 零外部调用）

| 能力 | 默认实现 | 依赖 | 网络 | 额外 LLM 调用 |
|---|---|---|---|---|
| 存储 | `node:sqlite` + WAL | Node 内置 | 0 | 0 |
| 全文检索 | FTS5 `bm25()` + 结构化过滤 + 确定性定序 | Node 内置 | 0 | 0 |
| 记忆抽取 | **规则化**（显式"记住X"指令 / 工具往返 / `mem://` 引用） | 无 | 0 | 0 |
| 注入 | 尾部 slot（context） | 无 | 0 | 0 |
| 观测 | Z2 状态机 + 块粒度估计 + 四重校验 | 无 | 0 | 0 |
| 审计 | 本地 JSONL + sha256 双链 | 无 | 0 | 0 |
| 溢出 | Z4 判定（只**判定**，动作默认不做） | 无 | 0 | 0 |
| 自动遗忘 | **关**（R5：不自动遗忘） | — | — | — |

> 默认档**运行期不打开任何 socket、不读任何 API key、不下载任何文件**。

---

## 4. 六项增强：独立拆分契约

### 4.1 目录与依赖规则

```
src/features/
├── r-takeover/         R 批对齐重排
├── p-pin/              P 段钉住
├── embedding-api/      外部 API 向量
├── embedding-local/    本地 onnx 向量
├── llm-extraction/     LLM 记忆抽取
└── decay/              记忆自动衰减
```

**铁律（可测）**：
- feature 之间**零互相 import**，只通过 `src/contracts/feature.ts` 的接口通信；
- 关掉任一 feature，其余 feature 的测试必须全绿（`test/features-isolation.spec.ts` 逐个验证）；
- 任一 feature 加载失败，**只降级它自己**，插件整体继续运行。

### 4.2 通用契契约

```ts
interface FeatureModule<C = unknown> {
  readonly name: FeatureName
  // 读取 config.yaml 中的 features.<name>，决定是否激活
  activate(ctx: FeatureContext, cfg: C): Promise<FeatureActivation>
  deactivate(): Promise<void>
}

type FeatureActivation =
  | { state: 'disabled' }                          // enabled=false，静默
  | { state: 'ok' }                                // 能用
  | { state: 'degraded'; reason: string }          // 能用但有损
  | { state: 'unavailable'; reason: string }       // 不能用，明确报告
```

**三态纪律（R9）**：`memory_stats` 必须逐 feature 回显真实状态。**禁止**把 `unavailable` 渲染成 `ok`，**禁止**静默吞掉失败。这是 harness 的三态纪律在插件里的落法。

### 4.3 降级矩阵

| feature | 开启后失败 | 降级到 | 对其他 feature 的影响 |
|---|---|---|---|
| `rTakover` | surface replace 被拒 / 校验失败 | 只观测（记录 I3 违规） | 无 |
| `pPin` | 无法解析 section 装配 / 排除表非法 | 只检测漂移 | 无 |
| `embeddingApi` | key 缺失 / HTTP 失败 / 维度不符 | `fts` 召回 | 无（local 若同开则可兜底） |
| `embeddingLocal` | `onnxruntime-node` 缺失 / 模型未下载 / sha256 不符 | `fts` 召回 | 无 |
| `llmExtraction` | 路由不可用 / JSON 解析失败 | 规则化抽取 | 无 |
| `decay` | 规则非法 | 不衰减 | 无 |

---

## 5. 记忆后端（一次做满）

### 5.1 Schema

```sql
PRAGMA journal_mode=WAL;

CREATE TABLE memories (
  id            TEXT PRIMARY KEY,          -- 内部 id（确定性生成：sha256(kind|normalize(body))[:16]）
  addr          TEXT NOT NULL UNIQUE,      -- mem://dsh-plugin/<id>（B6 地址方案）
  kind          TEXT NOT NULL,             -- fact|preference|decision|pitfall|task_state
  body          TEXT NOT NULL,             -- 正文（去重用 normalize 后比较，存原文）
  norm_body     TEXT NOT NULL,             -- 归一化正文（去重键）
  rev           INTEGER NOT NULL,          -- 由 store 分配，全局单调
  scope         TEXT NOT NULL,             -- session|workspace|global
  scope_key     TEXT NOT NULL,             -- sessionId 或 workspacePath 或 ''
  source        TEXT NOT NULL,             -- JSON: {turn,seq,sessionId} | {kind:'user'}
  created_turn  INTEGER, created_seq INTEGER, created_at INTEGER,
  status        TEXT NOT NULL DEFAULT 'active',  -- active|superseded|tombstoned|expired
  superseded_by TEXT,                      -- 取代链（可为链，非单点）
  confidence    REAL NOT NULL DEFAULT 1.0,
  weight        REAL NOT NULL DEFAULT 1.0, -- 衰减后权重
  inject_count  INTEGER NOT NULL DEFAULT 0,
  use_count     INTEGER NOT NULL DEFAULT 0,   -- feedback（decay 或 llm 关时恒 0）
  last_inject_turn INTEGER
);

CREATE INDEX ix_memories_scope ON memories(scope, scope_key, status);
CREATE INDEX ix_memories_addr  ON memories(addr);

-- 全文索引（默认召回路径）
CREATE VIRTUAL TABLE memories_fts USING fts5(
  body, kind,
  content='memories', content_rowid='rowid',
  tokenize='unicode61 remove_diacritics 2'
);

-- 向量（仅 embedding 档启用时建，dim 由模型决定）
CREATE TABLE IF NOT EXISTS memories_vec (
  id TEXT PRIMARY KEY, dim INTEGER NOT NULL, vec BLOB NOT NULL
);

-- 召回日志（feedback 与价值回流的数据源）
CREATE TABLE recall_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  turn INTEGER NOT NULL, snapshot_id TEXT NOT NULL,
  addr TEXT NOT NULL, rank INTEGER NOT NULL, score REAL NOT NULL,
  injected INTEGER NOT NULL,               -- 0/1（是否真的写进 slot）
  reject_reason TEXT
);
```

**中文分词问题必须说明**：FTS5 的 `unicode61` 对中文按**连续 CJK 串**切词，效果一般。默认档的补救是：
- 建索引时对 CJK 正文额外写一份**二元组（bigram）**版本到 `norm_body` 的辅助列并索引；
- 查询时同样做 bigram 展开，`MATCH` 走 bigram 表。
- **这是默认档"语义召回弱"的已知边界，写进 `memory_stats` 的诊断输出**，不假装它等于语义召回。

### 5.2 三接口（对齐 harness B6）

```ts
// 纯读、确定性：不读时钟、不读随机数、不依赖遍历顺序，可复跑 r1===r2
recall(q: RecallQuery): Promise<RecallResult>
interface RecallQuery {
  query: string; keys: string[]; scope: Scope; scopeKey: string
  k: number; as_of?: number            // as_of 缺省 = 当前写入水位（显式取值，不是"现在"）
}
interface RecallResult {
  hits: Memory[]; miss_keys: string[]; digest: string   // digest = sha256(canon(result))
}

// 写：rev 由系统分配；addr 必须匹配 ^mem://[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$
store(e: StoreEntry): Promise<StoreResult>
interface StoreResult { rev: number; handle: Addr; digest: string; inverse: () => Promise<void> }

// 遗忘：tombstone，不物理删除（B7 语义 = "检索不到"）
forget(target: { addr: Addr } | { kind: Kind; scope: Scope; scopeKey: string }): Promise<ForgetResult>
```

**确定性保证（4.6 契约）**：`recall` 的定序键 = `(score desc, status rank, created_seq desc, id asc)`，全部显式，不含 Map 遍历。

### 5.3 检索三档（R7）

| 档 | 实现 | 用户需做什么 | 状态 |
|---|---|---|---|
| `fts`（**默认**） | FTS5 bm25 + bigram CJK + 结构化加权 | **无** | ✅ 内置 |
| `api` | OpenAI 兼容 `POST /embeddings` | 填 `baseURL` + `apiKeyEnv`（引用环境变量，**不落盘明文**） | ✅ 可选 |
| `local` | onnxruntime + bge-small-zh（**照 DSH sensevoice 的 `assets.json` 做法**：声明 url/bytes/sha256，按需下载并校验） | 批准一次原生模块构建脚本 + 确认一次模型下载 | ✅ 可选 |

**混合策略**（两档同开时）：向量主召回 + bm25 兜底 + 线性加权；权重在 `config.yaml` 里可调，默认 `0.7 vec / 0.3 bm25`。

**三档的共同约束**：结果必须**可复现**——向量档把模型版本与 dim 记进结果 digest，换模型即 digest 变化（不静默）。

### 5.4 抽取（规则化，默认档）

| 触发 | 抽取内容 | 不做的 |
|---|---|---|
| 用户消息含显式指令（"记住…"/"以后都…"/"别用…"） | 按模板切出 `kind=preference/decision` | 不做语义推断 |
| 一次工具往返完成（`tool/result`） | 命令 + 结果摘要（`kind=pitfall` 仅当 `isError`） | 不总结长输出 |
| `mem://` 地址被显式引用 | 引用关系（供 feedback） | — |
| `turn-stopping` | **后台队列**处理，不阻塞前台 | 不 join |

**不阻塞纪律**（来自 MemOS 的成熟结论）：抽取、摘要、embedding、关系分类全部进**每会话串行后台队列**；前台召回有 `recall_timeout_ms`（默认 3000，**只能缩短不能延长**）绝对截止。

---

## 6. 配置文件（R6：(b) 方案）

### 6.1 位置与结构

```
$DSH_HOME/storages/dsh-memory/
├── config.yaml           ← 全部配置（唯一真源）
├── config.yaml.bak       ← 每次热更新前自动备份
├── memory.db             ← sqlite（WAL）
├── models/               ← 仅 local 档
└── audit/
    ├── audit.log.jsonl
    └── chain.json         ← { log_h, audit_h, count }
```

```yaml
version: 1

storage:
  dir: '~/.dsh/storages/dsh-memory'
  journalMode: wal

injection:                     # v6.0 的槽与段参数（全部标注证据等级）
  layout: A                    # P|S0|R|S1|slot（B/C 仅实验）
  slot:
    max_tokens_per_injection: 512
    max_tokens_total_slot: 2048
    max_injections_per_turn: 3
    min_value_threshold: 0.45  # evidence: D（initial，Phase 4 标定）
    slot_break_tokens: 2048
    evict_policy: tail_only    # const，唯一合法值（I5）
  s0: { max_tokens: 4096, min_interval_turns: 10 }
  s1: { max_tokens: 2048, max_updates_per_turn: 2 }

observer:
  enabled: true
  n_min: 5
  m: 3
  block_buffer: 256
  block_candidates: [64, 128, 256, 512, 1024, 2048]
  ttl_ms: 300000
  fixed_miss_max: 30           # H-4：DeepSeek 固定 miss 余数上限

value:
  w1: 0.5, w2: 0.3, w3: 0.2
  lambda: 0.5, c_ref: 256, c_max: 16384

recall:
  tier: fts                    # fts | api | local
  timeout_ms: 3000             # 前台绝对截止，只能缩短
  k: 8

auditor:
  enabled: true

features:                      # 六项增强，默认全关
  rTakeover:
    enabled: false
    trigger: on-mutation       # on-mutation（默认）| streak
    streak_threshold: 3
    theta_break_ratio: 0.4
  pPin:
    enabled: false
    position: front            # front | back
    excludeSections: []        # 人工登记"允许漂移"的 section 名
  embeddingApi:
    enabled: false
    baseURL: ''
    apiKeyEnv: ''              # 引用环境变量名，不落盘
    model: ''
  embeddingLocal:
    enabled: false
    model: 'bge-small-zh-v1.5'
    autoDownload: false        # 必须显式 true 才会下载
  llmExtraction:
    enabled: false
    reuseRoute: true           # 复用当前轮 provider/model
  decay:
    enabled: false
    rules: []                  # 默认空 = 不衰减（R5）
```

### 6.2 热生效机制

- 插件**加载时**读取一次；`config.yaml` 不存在 → **用内置默认值 + 原子写出模板**（不失败）。
- 加载后对文件做 `watch`；变更 → **校验 → 通过则替换内存中的 config 对象、写 `.bak`、逐 feature 重新 `activate/deactivate`**。
- 校验失败 → **保留旧配置继续运行** + 在 `memory_stats` 里报 `configError`（fail-open）。
- 因为 `systemPrompt.context()` 的 `text` 可以是**函数**，渲染时读当前内存配置，所以**热更新不需要重载插件、不会丢 Z2 累积状态**。

### 6.3 Cordis `config` 只留最小启动参数

```yaml
- id: dsh-memory
  name: '@local/dsh-memory'
  config:
    configPath: '~/.dsh/storages/dsh-memory/config.yaml'   # 唯一一项，允许换位置
    failOpen: true
```

---

## 7. 六项增强的详细设计

### 7.1 `rTakeover` — R 批对齐重排（默认关）

**问题**：默认档只能观测 I3 违规（H-1），无法消除。

**策略（R2：只在"本来就要变异"的轮次顺手做）**：
```
触发条件（全部满足才做）：
  ① 本轮本来就会发生一次 surface 变异
     （compaction 替换 / Z4 转移 / S0 重建 —— 由各自事件信号判定）
  ② 当前 R 的批布局不满足 I3（存在活跃批之外的批内切分）
  ③ 预估重排代价 ≤ 本轮已付出的变异代价（不做亏本生意）
动  作：
  session.append(..., { surfaceOp: { op:'replace', startSeq, endSeq } })
  把 R 重写成"按批边界对齐"的等价内容（**内容不丢、不改语义**，只重排分段点）
后  效：
  记录本次重排的代价与"回收期"（预计多少轮后摊销回本）
  之后 N 轮观测 I3 是否转为满足；若继续违规 → 停止重试，报 degraded
```
**风险已承认**：replace 本身是一次失效。所以本 feature 的专业设计就是**绝不主动制造一次失效**，只搭便车。

### 7.2 `pPin` — P 段钉住（默认关，R3：前置）

```
开启后：
  ① 解析当前 PromptAssembly.sections 的 name/order 列表，计算 P 段哈希
  ② 把我们的 memory-preamble section 放到 **最前**（order 取比所有现有 section 更小的值）
  ③ 登记 excludeSections（人工确认的可变 section 名单），其余 section 变化即告警
  ④ 每轮比对：若 P 段（我们之前的内容 + 我们的 preamble）哈希变了 → 立即 ANOMALY，标定是哪个 section
关闭时：
  仅做 ④ 的漂移检测与来源标定（零干预）
```
**不做 `complete: true` 独占**：那会打掉所有其他插件的提示贡献（harness 身份、工具指南、技能目录），不可接受。

### 7.3 `embeddingApi`（默认关）

- OpenAI 兼容 `POST {baseURL}/embeddings`，模型名可配；
- **凭据只从环境变量读**（`apiKeyEnv` 存变量名，不落盘明文）；
- 维度变化 → 重建 `memories_vec`（dim 不符则清表重嵌，记审计）；
- 超时独立（默认 5000ms），失败即降级 `fts`，**不重试**。

### 7.4 `embeddingLocal`（默认关）

- 照 `dsh-experimental-speech-to-text-sensevoice` 的既定做法：`runtime/assets.json` 声明 `url/bytes/sha256`；
- **`autoDownload: false` 时绝不联网**；用户显式置 true 才下载；
- 下载后 **sha256 校验**，不符即 `unavailable`，绝不使用坏模型；
- 需要 `onnxruntime-node`（原生模块）。DSH 安装器遇未审核构建脚本 fail closed，所以这一档需要**用户批准一次**；未批准时状态为 `unavailable`，原因写明。

### 7.5 `llmExtraction`（默认关，R8：复用当前路由）

- 在 `turn-stopping` 后台队列里，用**当前轮路由的 provider/model** 做一次抽取；
- 复用 `ctx.llm.stream()`（与 compaction 的摘要调用同一套机制）；
- 输出严格 JSON schema；解析失败 → 降级规则化抽取，**不重试**（MemOS 结论）；
- 抽出的每条都带 `source: {turn, seq}`，可追溯；
- **不引入第二套凭据**：`reuseRoute: true` 时完全走 DSH 已有路由。

### 7.6 `decay`（默认关，R5：不自动遗忘）

- 只调 `weight`，**不改 `status`**（不自动 tombstone）；
- 规则示例：`task_state` 半衰期短、`preference` 极长；
- **默认 `rules: []` 即完全不衰减**——这是 R5 的落法。

---

## 8. 每轮数据流（精确到事件）

```
① agent/pre-step (serial，在 request derivation 之前)
     ├─ snap_t = { z2 状态, CP_upper, B_mod, 各段长度, budget_remaining, turn, seq }   ← I7 唯一快照
     ├─ 取后台队列的最近召回结果（不等待）
     ├─ decide_injection() × N 候选 → ACCEPT / REJECT_* / DEFER（**每条都写审计**）
     └─ 冻结 slot_items 与本轮 renders
② systemPrompt 组装（框架调用 contributions，text 为函数 → 读当前内存配置）
     └─ memory-preamble(section) / memory-digest(S0) / memory-state(S1) / memory-slot(尾)
③ agent/request (waterfall)：记录本轮 route，不改请求
④ 模型返回 → assistant/message
     ├─ usage.cacheReadTokens → Z2 采样 → 状态迁移 + B 更新
     ├─ I3 校验（R 前缀比对）→ 违规则标 I3_VIOLATION，Z2 进 ANOMALY
     ├─ P 段四重校验（H_bytes / H_tokens / H_tools / cache_key_snapshot）
     └─ 审计：recompute_request = prompt − cached；recompute_marginal = 冻结时算出的值
⑤ agent/turn-stopping (serial)
     └─ 投递"抽取 + feedback"到每会话后台队列（不阻塞）
```

---

## 9. 不变式 I1–I8 → 可执行检查

| 不变式 | 检查点 | 违反时 |
|---|---|---|
| I1 前缀单调性 | 相邻两轮 contributions 渲染哈希与顺序 | 告警 + 审计（看不到别人的 section，不阻断） |
| I2 段长有界 | 渲染前断言 | 段内压缩；仍超 → 拒绝本轮注入（fail-open） |
| I3 R 批对齐 | R 可见前缀比对 | `I3_VIOLATION` → Z2 进 ANOMALY，`B_mod` 回退保守 |
| I4 P 零漂移 | 四重校验 | ANOMALY，P 命中率从指标剔除，标定来源 section |
| I5 槽顺序稳定 | `prev_items` 是 `cur_items` 的前缀（批断除外） | **丢弃本轮写入并回滚**（不能把违规写进 prompt） |
| I6 S1 可预测替换 | 只整段替换，每轮 ≤ `max_updates_per_turn` | 拒绝第二次写入 |
| I7 预算-价值闭合 | 所有决策带同一 `snapshot_id` | 冻结 + 告警 |
| I8 审计可验证 | 双链尾部比对 | 冻结合成上下文生成 + 告警 |

---

## 10. 测试设计

### 10.1 纯内核（无 DSH，`node --test`）
- **Z2 状态机**：12.2.1 每条边 + **12.2.4 优先级**（重点：全零样本恒 0 时不得判 NORMAL）；
- **块粒度估计**：离散分布优先、GCD 兜底、断点式路由 `B=1`；
- **价值模型**：`value` 上界可达性（DR-3）、乘性惩罚收敛；
- **预算冲突**：10.3.1 八步顺序 + **同输入两次运行输出逐字节相同**（4.6 确定性契约测试化）；
- **I5 反例**：中部删除输入必须被拒；
- **审计链**：篡改一条 record，链校验必须失败；
- **中文 bigram 召回**：给定语料，断言查询能命中。

### 10.2 Feature 隔离
- 逐个 feature 关闭 → 其余全绿（`features-isolation.spec.ts`）；
- 逐个 feature 故意失败（mock 缺失依赖）→ 断言状态为 `degraded/unavailable` 且**插件仍可用**；
- 断言 `memory_stats` 在三态下都不撒谎。

### 10.3 宿主契约
- 用 `dsh-agent-loop-testkit` 搭最小 loop；
- 断言 contributions 注册/释放正确、`usage` 被消费、fail-open 不阻断宿主。

### 10.4 端到端
- 安装 → 开会话跑 10 轮 → 读 `memory_stats`：slot 渲染逐字节稳定、P 覆盖、`B_mod` 收敛；
- **可复现性**：同一轨迹 + 同配置重放两次，段边界序列与命中序列必须相同（4.6 的定义）。

---

## 11. 实施阶段

| 阶段 | 内容 | 验收 |
|---|---|---|
| **Phase 0** | 包骨架、`config.yaml` 加载/热更新/备份、六 feature 空壳、审计落盘、`install_bundle` 能装能卸 | 装完后 4 个 contribution 可见；卸载无残留；改 config.yaml 热生效 |
| **Phase 1** | 核心算法（Z2 / 价值 / 预算 / 确定性排序）+ slot 真正注入 | 10.1 全绿；slot 逐字节稳定；I5 反例被拒 |
| **Phase 2** | 记忆后端（sqlite + FTS5 + bigram）、三接口、规则化抽取、`memory_search`/`memory_get`/`memory_stats` | 召回可用；`recall` 可复跑一致；`memory_stats` 三态诚实 |
| **Phase 3** | 六项 feature 逐一实现（先 `pPin`/`rTakeover` 的只观测部分，再各档向量与 LLM 抽取） | 10.2 全绿 |
| **Phase 4** | 真实 DeepSeek 实测标定：B 估计、`fixed_miss` 余数、阈值标定 | 标定报告；每参数从 `initial` 升级为 `measured` 或保持标注 |

**Phase 0+1 = 最小可用；Phase 4 = 可被验收**（v6.0 自己的要求：未标定参数是 D 级，不得作为验收门槛）。

---

## 12. 明确不做

1. 不做 **L5 回顾性注入**（需要四道审批链，且在 DSH 上等于改 node 0，会把 P 段打掉）。
2. 不做 **`complete: true` 独占系统提示**（会打掉所有其他插件贡献）。
3. 不做 **GUI 面板**（Host-only；观测经 `memory_stats` 与审计文件暴露；面板是另一个 `dsh-client-ui-*` 插件）。
4. 不做 **`forget` 的物理删除证明**（B7 语义是"检索不到"，tombstone 即满足）。
5. 不改 **任何已装 bundle 的配置**（Z4 只调 `ctx.compaction` 公开服务）。
6. 不在默认档**联网、读 key、装包、调额外 LLM**。

---

## 13. 交付物

```
记忆插件/
├─ 00-设计/DSH记忆插件-设计-v0.2.md          ← 本文
├─ packages/dsh-memory/
│   ├─ package.json                          (dsh.bundle.patch 入口)
│   ├─ cordis.patch.yml
│   ├─ locale/{en,zh}.json
│   ├─ icon.svg
│   ├─ runtime/assets.json                   (local 档模型声明，含 sha256)
│   ├─ lib/index.js                          (编译产物，Host 入口)
│   ├─ src/
│   │   ├─ contracts/                        (类型 + feature 接口)
│   │   ├─ core/                             (Z2 / value / budget / order / cost)
│   │   ├─ host/                             (contributions / listeners / config)
│   │   ├─ backend/                          (sqlite / fts / recall / store)
│   │   └─ features/                         (六个独立目录)
│   └─ test/
└─ _research/dsh-src/                        (DSH 解包源码，只读参考，不入库)
```

---

## 附：v0.1 → v0.2 变更摘要

| 项 | v0.1 | v0.2 |
|---|---|---|
| 配置 | 混合 Cordis config | **全部** `$DSH_HOME/storages/dsh-memory/config.yaml`，热生效 |
| 增强能力 | 散落在各章 | **六项独立 feature**，各一开关，验证隔离 |
| 记忆后端 | JSON + FTS，`forget` 不做 | **node:sqlite + FTS5 + bigram**，一次做满（冲突消解/生命周期/feedback） |
| 向量 | 未定 | 三档 `fts`（默认）/`api`/`local`，后者照 sensevoice 的 assets.json 做法 |
| R 接管 | 建议不做 | **可开**（只在变异轮顺手做） |
| P 钉住 | 建议只检测 | **可开**（前置 + 排除表），默认只检测 |
| 降级 | 未定义 | **三态契约** `ok/degraded/unavailable`，禁止谎报 |
