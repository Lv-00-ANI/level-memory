# DSH 记忆插件设计 v0.1（待审核）

> 目标：把 `缓存感知的记忆注入架构 v6.0` 落到 DeepSeek-Harness（下称 DSH）上，做成一个**可安装的 Cordis bundle / 插件**。
> 本文只做设计与契约，不含实现。请先审核「第 9 章 否决点与待你裁定项」。

---

## 0. 一句话定位

**一个宿主侧插件 `@local/dsh-memory`：声明式组合出一条缓存感知的注入管线——把记忆检索结果写进受 token 预算约束的「注入槽」，每轮只动尾部的少数几个字节，并全程观测服务商缓存命中、记录审计、按不变式 I1–I8 自检。**

它不是"又一个 RAG"。它要证明的是：在 DSH 的 prompt 组装约定下，记忆注入可以把稳定前缀的命中率保住。

---

## 1. 输入依据（本设计读了什么）

| 来源 | 位置 | 用到了什么 |
|---|---|---|
| 注入架构正式规范 | `C:\Users\xingg\Desktop\记忆注入系统\缓存感知的记忆注入架构_v6.0.md`（3851 行，已通读） | 不变式 I1–I8、P/S0/R/S1/slot 分段、Z1–Z4、批边界（I3）、槽尾部淘汰（I5）、S1 可预测替换（I6）、价值模型 F10、Z2 状态机（12.2）、四重校验（7.3）、两个成本口径（13.1）、审计哈希链（F12/F13） |
| harness 规格·记忆系统 | `harness/02-规格/HARNESS-SPEC/06-记忆系统/README.md` | `memory.recall` / `memory.store` / `memory.forget` 三接口契约（B6）、确定性 D1–D6、`mem://<unit>/<local-id>` 地址方案、R1–R5 读集判定、三态（0/1/2）纪律、`forget` 的「检索不到」语义（非物理删除） |
| harness 实现·记忆读写 | `harness/03-实现/remember-design-digest/impl/harness/memory.py` | 写路径 W0–W4、十个具名退出码、读集声明粒度、两套 `2` 撞名（本设计不复制该缺陷） |
| harness 记忆设计笔记 | `harness/04-项目资料/memory-design-digest/_notes/batch_005.md` | **MemOS 已有一个 DSH adapter**（同进程 Cordis bundle）：`recallTimeoutMs ≤ 3000` 绝对截止、前台不 join 后台队列、fail-open 生命周期、凭据不外流、数据放 `$DSH_HOME` |
| DSH 真相源（实读） | 已把 `app.asar` 解包到 `_research/dsh-src/`（305 个 `@deepseek-ai/*` 包，版本 `0.2.1-rc.3`） | `dsh-system-prompt` / `dsh-agent-loop` / `dsh-session` / `dsh-compaction-basic` / `dsh-token-meter` 的真实契约与 KV cache 说明 |

**关键断言（有据）**：DSH 里**没有任何记忆包**（`@deepseek-ai` 下无 `*memory*`、无 `*recall*`），记忆服务是一个**纯空缺**。所以本插件不是适配层，是"从零造那个缺失的服务 + 按 v6.0 造注入协议"。

---

## 2. 从 v6.0 到 DSH：物理映射（这是全设计的地基）

v6.0 假设我们能自由拼 an prompt 字符串。DSH 不是这样——prompt 由多个服务协作产出，且**位置由框架决定**。下表是逐个落位，以及由此产生的**硬约束**。

| v6.0 元素 | DSH 落点 | 机制 | 证据 |
|---|---|---|---|
| **P 段**（固定前缀，I4 零漂移） | 系统提示 section 的**静态部分** + 工具 schema 集合 | `ctx.systemPrompt.section({order})`；`toolOrder` 配置 | `dsh-system-prompt/README.md:54-72,140`；`dsh-agent-loop` 的 "KV Cache effect" 明写「前缀复用要求更早的消息与声明在同一 provider/model 路由下保持逐字节一致」 |
| **P 段的"字节级稳定"判定** | 同一会话内 section 文本渲染结果 + `getSectionOrder` + 工具 schema 序列化 | 四重校验的 1–3 项（`H_bytes`、`H_tokens`、tokenizer）+ 新增 `H_tools` | 7.3 扩展 |
| **S0 段**（低频滚动摘要） | 一个 `ctx.systemPrompt.context()` 贡献（**user 角色**，不是 system） | DSH 的 context 是"带 source 的 user 消息快照"，天然是**可替换的投影** | `dsh-system-prompt/README.md:100,140`：「ordered dynamic contexts 是独立的，变成 sourced user-role snapshots」 |
| **R 段**（近期历史原文） | DSH 已由 session surface 提供 | 不动 | `dsh-agent-loop/README.md:164` |
| **S1 段**（高频状态） | 第二个 `ctx.systemPrompt.context()`，order 大于 S0 | 同上 | 同上 |
| **注入槽 slot** | 第三个 `ctx.systemPrompt.context()`，order 最大（最靠后） | 同上 | 同上 |
| **Z2 缓存点观测** | `assistant/message` 事件上的 `usage.cacheReadTokens` | `session/event` 监听 | `dsh-compaction` 的类型里的 `TokenUsage { inputTokens, outputTokens, cacheReadTokens?, cacheWriteTokens?, reasoningTokens? }` |
| **Z4 溢出管理** | 把 R 的旧内容转入 S0（即 `compaction` 的区域替换），并驱动 S0 重建 | `ctx.compaction.compactRegion()`（已有服务） | `dsh-compaction` 服务签名；`dsh-compaction-basic` 已实现 |
| **审计链** | 插件自有存储：`$DSH_HOME/storages/dsh-memory/` | `ctx.storageDomain`（JSON/SQLite）+ append-only 记录 | `dsh-storage-domain` 服务 |
| **确定性排序** | 全部决策用显式排序键，不依赖 Map 遍历 | 4.6 确定性契约 | — |

### 2.1 由此得到的四条硬约束（**它们会部分削弱 v6.0 的定量承诺，必须承认**）

**H-1：R 段的批边界不由我们控制 → I3 只能"观测"不能"保证"。**
DSH 的历史是 session surface 的**连续消息序列**，由 agent loop 逐条 append，框架从不给"批"打标。因此：
- 在 DSH 上 `ΔR_evict` 等于「这一轮挤出窗口的那条/那组消息的长度」，不是批对齐的摊薄值；
- v6.0 的 15.7% 稳态重算**不能在纯 DSH 上复现**；
- 我们能做的是：**定义"批"= 一次工具调用往返（`tool/call` + `tool/result` 对）或一个 turn 边界**，把批边界**记录进审计**，并对 I3 做**后验校验**（R 的可见前缀是否与上轮一致）。

> 这一条直接决定"要不要做 Phase 2 的「R 接管」"。**见第 9 章裁定项 Q1。**

**H-2：S0/S1/slot 是 user 角色消息，不是"段"。**
在 DSH 里它们是 **user-role context 快照**，插在历史之后（context 在 messages 序列里位于历史与当前 user message 之间）。这带来三个后果：
- 它们是**整块替换**，天然满足 I6 的"替换点恒为段起点"（比 v6.0 假设的"在 prompt 中间某段替换"更干净）；
- 但它们**不在"前缀"上**，所以它们本来就不该被缓存覆盖——这与 v6.0 布局 A 的设计意图（S0/S1/slot 都在缓存点之后）**完全一致**；
- 代价：它们是 `context` 而非 `section`，**不能承载 P 段内容**，也不能承载"模型必须当规则读"的内容。

**H-3：P 段做不到"零漂移"的绝对承诺，只能做到"可检测的漂移"。**
DSH 的系统提示由多个插件各自注册 section，任何一个插件的 order 或文本变化都会移动前缀。我们**不能**冻结别人的 section。能做到的是：
- 每轮计算 `H_bytes(P)` 与 `H_tools`，与上一轮比对；
- 漂移时**立即进 ANOMALY**（12.8 最后一行"批边界违反"的同构处理），并把 P 段命中率从指标里剔除，不污染 Z2 的均值；
- 把"漂移来源"标定到具体 section 名（我们能看到 `PromptAssembly.sections[].name`）。

**H-4：模型的真实缓存命中字段对 DeepSeek 是 `prompt_cache_hit_tokens`，DSH 归一到 `cacheReadTokens`；有固定 miss 余数。**
v6.0 实测（5.4.1）：DeepSeek 每次 miss 恒为 12–30 token（即使完全命中）。所以 **永远不存在 100% 命中**，所有"命中率 ≥ 95%"的指标必须写成"覆盖 ≥ 95%"。本设计的验收门槛按此修正。

---

## 3. 架构总览

```
                       ┌────────────────────────────────────────────────┐
   DSH Host            │  @local/dsh-memory (本插件)                     │
═══════════════════════╪════════════════════════════════════════════════
 systemPrompt.section  │  ┌─────────────┐                              │
 systemPrompt.context  │  │ Composer    │  P/S0/S1/slot 四个 contributions │
  (order 决定位置)     │  │             │  + 确定性排序 + 预算            │
                       │  └──────┬──────┘                              │
 agent/pre-step ───────┼───────► │ ① 取快照 snap_t（唯一快照，I7）   │
 agent/request ────────┼───────► │ ② 组装并冻结本轮渲染            │
 session/event ────────┼───────► │ ③ 观测 usage → Z2 状态机         │
                       │         │ ④ 更新价值模型                  │
                       │  ┌──────▼──────┐      ┌──────────────┐       │
                       │  │ Observer(Z2)│◄────►│ Auditor(I8)  │       │
                       │  └──────┬──────┘      └──────────────┘       │
                       │  ┌──────▼──────┐      ┌──────────────┐       │
                       │  │ Overflow(Z4)│─────►│ Memory Backend│      │
                       │  └─────────────┘      │  (recall/store)│     │
                       │                       └──────────────┘       │
                       └────────────────────────────────────────────────┘
```

五层，**依赖方向单向**（下层不得 import 上层）：

| 层 | 目录 | 职责 | 依赖 |
|---|---|---|---|
| L0 契约 | `src/contracts/` | 全部类型、不变式编号、参数 schema、退出码 | 无（纯类型） |
| L1 核心算法 | `src/core/` | 批切分、Z2 反推与状态机、价值模型、预算冲突、成本口径、确定性排序 | L0 |
| L2 DSH 适配 | `src/host/` | prompt contributions、事件监听、`ctx.*` 服务调用 | L0、L1 |
| L3 后端 | `src/backend/` | 记忆存储（SQLite/JSON）、召回、写路径 W0–W4、per-fact 句柄 | L0 |
| L4 组合 | `src/index.ts` + `cordis.patch.yml` | 插件入口、配置、组合装配 | 全部 |

**这条依赖规则是可验证的**：一个 `test/architecture.spec.ts` 扫 `import` 图，禁止 L0/L1 import 任何 `@deepseek-ai/*` 运行时包。

---

## 4. 模块设计

### 4.1 Composer（prompt 组装）— 对应 6.1 / 6.5 变更代数

注册 **4 个 contributions**，位置由 order 保证（v6.0 的布局 A：`P | S0 | R | S1 | slot`，其中 R 由框架提供）：

| 贡献 | 类型 | order | 每轮变化 | 承载内容 |
|---|---|---|---|---|
| `memory-preamble` | `section` | 固定（`getSectionOrder` 未提供名字时用一个收敛值） | **永不变化** | 记忆索引头：字段定义、`mem://` 地址格式说明、引用约定。属于 P 段。 |
| `memory-digest` | `context` | `S0_order` | 低频（≥ `min_interval_turns` 或 Z4 触发） | 会话滚动摘要、阶段结论、稳定目标 |
| `memory-state` | `context` | `S1_order` | 高频但**可预测替换** | 当前进度、待办、临时约束、高频偏好 |
| `memory-slot` | `context` | `slot_order`（最大） | **每轮只追加 / 只从尾部淘汰**（I5） | 本轮召回的记忆条目 |

**关键设计决策 D1：注入槽不是"段落插入"，而是"最靠后的一个 context"。**
理由：DSH 里 context 位于历史的**末尾之后**，天然就是"尾注"。这恰好满足 v6.0 §3.2 的定量结论（同一内容放前部命中率 0.254，放尾部 0.836）。**我们不做回顾性注入（L5 路径）**，理由见 D6。

**关键设计决策 D2：slot 的内容是"条目序列"，用 JSON 结构化承载，而不是纯文本。**
```jsonc
// memory-slot 的渲染结果（每轮重新渲染，但渲染必须是确定性函数）
<memory-injections>
{"v":1,"t":14,"gen":3,"items":[
  {"id":"m_7f3a","addr":"mem://dsh-plugin/7f3a","kind":"decision","tok":186,
   "body":"用户否决了在 profile 里手写 package.json 的方案；原因是 install_bundle 已代管。"},
  {"id":"m_81b2","addr":"mem://dsh-plugin/81b2","kind":"preference","tok":92,
   "body":"回答用中文，代码注释也中文。"}
]}
</memory-injections>
```
- `t` = 写入时的 turn 序号（**冻结值，不是"几轮前"**——相对时间会制造漂移，见 8.1）；
- `gen` = 槽代次，用于**槽批断**（10.3.3）：一次批断 `gen += 1` 并清空 items；
- 渲染是 `items` 的**确定函数**（稳定排序、无时钟、无随机），所以"同 items ⇒ 同字节"。

**I5 的实现（尾部淘汰）**：`items` 只允许 `pop_back()`。被判定为"已消费/低价值"的条目**不删**，而是置 `consumed: true`（内容保留在 prompt 中占位），等它滚到尾部再删。这就是 10.3.2 的"打标记而不是删除"。

### 4.2 Observer / Z2 — 对应第 12 章

订阅 `session/event`，只关心 `assistant/message`（带 `usage`）。每次采样：

```
输入：usage.cacheReadTokens（归一化后的 C）、usage.inputTokens（prompt_tokens）、
      本轮的 segment layout（|P| |S0| |R| |S1| |slot|，由 Composer 冻结）、
      H_bytes(P)、H_tools、tokenizer_version、route(provider, model)、sampling params
输出：状态 ∈ {COLD_START, LOW_CONFIDENCE, NORMAL, TTL_EXPIRED, ANOMALY, RECALIBRATING}
      CP_lower / CP_upper / B_est / B_mod
```

**12.x 的逐条落位**：
- **12.3.2 归一化**：DeepSeek/OpenAI 走"仅前缀缓存命中"分支 `normalized = raw`；若 `cacheWriteTokens` 存在（Anthropic 形态）则 `normalized = raw - cacheWriteTokens`；**越界即 ANOMALY**（12.3.2 末句）。
- **12.4 波动度**：`d = max(C_1..C_K) - min(C_1..C_K)`，`K = N_min = 5`；`d_low = B`，`d_high = 2B + block_buffer`。
- **12.2.4 规则优先级**（v6.0 D-11 的修复，必须照抄，否则实现分叉）：
  `异常检测 > 全零规则 > TTL 规则 > 波动度 > 样本量`。
- **12.7 块粒度**：候选集 `{64,128,256,512,1024,2048}`；先做"离散分布检测"（C 是否集中在 `{0,B,2B,...}`），样本不足再用最近 20 次 GCD；对**断点式**路由（`declaresCacheBreakpoints`）直接 `B = 1`。
- **12.6 保守后界**：`margin = max(B, 256)`；`B_mod = CP_upper + margin (+ B if 低置信) (+ 256 if B 未知)`；`B` 未知时 `margin = 512` 且不额外加 B（12.6.1 的裁决）。
- **12.9.1 作用域键**：`z2_scope_key = hash(provider, model, tools_hash, system_hash, sampling_hash, layout)`，**不含 sessionId**（前缀缓存跨会话共享）。
- **12.2.3 TTL_EXPIRED**：DeepSeek 无固定 TTL；实现为"距上次命中 > `ttl_ms`（默认 5 min）且本次 C 显著下降"→ TTL_EXPIRED，只清"缓存可用"标记，**保留 B 估计与置信度历史**。

**H-4 的针对性修正**：DeepSeek 有 12–30 token 的固定 miss 余数。因此反推时使用
```
C_effective = C + fixed_miss_residual   // 余数从观测样本中在线估计（取"满命中"样本的 miss 中位数）
```
只在"命中率达到 P 段末尾"的样本上估计余数，其余情况不做补偿。

### 4.3 Value Model — 对应第 14 章

DR-3 已处理的一个坑：v6.0 把成本项从减法改成**乘性惩罚**：
```
value(c) = (w1·rel + w2·crit + w3·time) · (1 − λ·norm_cost(c))            (F10)
norm_cost(c) = log(1 + c/c_ref) / log(1 + c_max/c_ref)                   (F-C)
c = Cost_marginal(c)                                                     (F-R2)
```
- 三类分量：`rel`（与当前 query 的相关度，0–1）、`crit`（是否被约束/指令显式要求）、`time`（新近度，由 `turn/seq` 计算，**不用挂钟**）；
- **可达区间**：v6.0 给出了阈值表，本插件把 `θ` 全部放进 config，默认值照抄，但在**阶段二标定前全部标注 `initial`**，并且 —— 重要 —— **默认配置下阈值只作用于相对排序，不产生硬拒绝**（见 4.4 的 fail-open）。

### 4.4 Budget & Conflict Resolution — 对应 10.3

严格按 10.3.1 的 8 步：
```
1 价值过滤 → 2 价值排序(降序；同值按 (source_priority, candidate_id) 稳定排序)
→ 3 每轮次数上限 → 4 单条截断 → 5 总预算写入(按价值降序)
→ 6 仅从尾部淘汰 → 7 淘汰审计 → 8 触发 Z4 判定
```
**确定性契约（4.6）的落地**：`items` 的最终顺序 = `(value desc, source_priority asc, id asc)`。**禁止**任何依赖 Map/Set 遍历或 `Array.sort` 不稳定性的写法。

### 4.5 I3 批切分与 R 边界校验

在 DSH 上，"批"由我们自己**定义并记录**（因为我们不能改 R 的实际切分）：
```
批边界判定（按优先级，取首个可达）：
  ① 一次工具往返完成：event 序列出现 tool/result 且其后 event 不是同 step 的 tool/call
  ② turn 边界：turn/end
  ③ 兜底：累计 token ≥ θ_batch（由审计里的 token 估计累计）
```
每轮记录 `batch_layout`（每批起止 seq 与哈希）。**I3 校验**：本轮 R 的可见前缀（上轮 R 去掉挤出部分）是否与本轮 R 的前缀逐字节一致——不一致则记 `I3_VIOLATION`，并把该会话的 Z2 观测标记为"不可信"，`B_mod` 回退保守值（照 12.8 最后一行）。

### 4.6 Memory Backend — harness B6 的裁剪版

**范围决策 D3：第一阶段不实现 `forget`。** 理由：harness 的 `forget` 语义是"检索不到"且要求一个可复跑的 `digest` 见证（B7），而它在本插件里没有用户入口。留接口不实现，比实现一个"假遗忘"好。

**三接口**（与 harness B6 对齐，但字段按 DSH 场景裁剪）：

```ts
// 只读、确定性（不读时钟、不读随机数、不依赖遍历顺序）
recall(q: RecallQuery): Promise<RecallResult>
interface RecallQuery { query: string; keys: string[]; scope: 'session'|'workspace'|'global';
                        k: number; as_of?: number }        // as_of 必填或显式取"当前写入水位"
interface RecallResult { hits: Memory[]; miss_keys: string[]; digest: string }

// 写：rev 由 store 分配，不接受调用方给值（B6.6）；addr 必须是 mem://<unit>/<id>
store(e: StoreEntry): Promise<StoreResult>
interface StoreEntry { addr: string; body: string; kind: MemoryKind; 
                       readset: string[];                    // W2：显式读集声明
                       source: {kind:'turn', turn:number, seq:number} | {kind:'user'} 
                     }
interface StoreResult { rev: number; handle: string; digest: string; inverse: () => Promise<void> }
```

- **存储**：`ctx.storageDomain` 开一个 `dsh-memory` 域；第一阶段用 JSON backend（可读、可 diff、便于审计），第二阶段可换 SQLite。
- **召回**：第一阶段用 **FTS/关键词 + 结构化过滤**（kind、scope、时间窗），不上向量。理由：向量需要 embedding 服务与索引，而 DSH 的 `ctx.llm` 不提供 embedding；引入第三方是另一条支线。**FTS 是"够用的下限"，向量是 Phase 3 的可选升级。**
- **写入时机**：`agent/turn-stopping`（serial 事件）里做"本轮记忆候选提取"，但**绝不阻塞前台**——投递到每会话串行后台队列（借用 MemOS 的成熟结论，见 batch_005.md:1148）。

### 4.7 Auditor — 对应 I8 / 11.3.6 / 18.2

两条哈希链，append-only：
```
log_h_i  = hash(record_i ‖ log_h_{i-1})      会话历史完整性（F12）
audit_h_i = hash(record_i ‖ audit_h_{i-1})    审计链（F13）
```
每次注入/替换/淘汰/槽批断/审批/异常都记一条 record，字段照 10.7 的 14 项（含 `snapshot_id`、`path`、`recompute_marginal`、`recompute_request`、`invariants_checked`）。

**13.1.4 记账纪律必须写进代码**：
- 审计里**同时**记两个口径，字段名 `recompute_request` 与 `recompute_marginal`；
- 禁止用 `recompute_marginal` 求和当"总成本"；
- 禁止用 `recompute_request` 做"值不值"的判断。

### 4.8 导出给模型的工具（Stage 2，默认关）

| 工具 | 作用 | 默认 |
|---|---|---|
| `memory_search(query, k, scope)` | 主动检索（对应 MemOS 的 `memos_search`） | 开 |
| `memory_get(addr)` | 按 `mem://` 地址精确读取（B8 的 per-fact 句柄） | 开 |
| `memory_stats()` | 返回本会话的缓存健康度（命中率、重算占比、Z2 状态、当前 B_mod） | 开 |
| `memory_forget(addr)` | 标 tombstone，召回不再返回 | **关**（见 D3） |

`memory_stats` 是本插件区别于所有既有记忆插件的点：**它让模型自己能看到"我这次注入花了多少缓存"**，从而可以自我调节。

---

## 5. 每轮数据流（精确到事件）

```
① agent/pre-step  (serial, 在 request derivation 之前)
     ├─ 快照 snap_t = { z2 状态, CP_upper, B_mod, 各段 len, budget_remaining, turn, seq }
     │   ← 本轮**唯一**快照（I7：禁止先用旧快照评估价值再用新快照查预算）
     ├─ 后台队列的召回结果（不等待；无结果则沿用上轮 items）
     ├─ decide_injection()  × N 候选   → accept / reject / defer（每条都写审计）
     └─ 冻结 slot_items 与 renders
② systemPrompt 组装（框架调用 contributions）
     └─ memory-digest / memory-state / memory-slot 的 text() 返回冻结后的确定字符串
③ agent/request (waterfall)：记录本轮 route（provider/model/sampling），不修改请求
④ 模型返回 → assistant/message 事件
     ├─ usage.cacheReadTokens → Z2 采样 → 状态迁移 + B 更新
     ├─ I3 校验（R 前缀比对）
     └─ 审计：recompute_request = prompt − cached；recompute_marginal = 冻结时算出的边际值
⑤ agent/turn-stopping (serial)
     └─ 投递"本轮记忆提取"到每会话后台队列（不阻塞）
```

---

## 6. 配置 schema（全部参数集中一处，带证据等级）

```yaml
- id: dsh-memory
  name: '@local/dsh-memory'
  config:
    enabled: true
    failOpen: true                  # 任何内部错误 → 退化为"不注入"，绝不阻断宿主（MemOS 同款结论）
    layout: A                       # P|S0|R|S1|slot；B/C 仅实验对照，不实现
    p:
      preamble: static              # P 段记忆索引头（进入 section，不是 context）
    slot:
      max_tokens_per_injection: 512
      max_tokens_total_slot: 2048
      max_injections_per_turn: 3
      min_value_threshold: 0.45     # initial
      slot_break_tokens: 2048
      evict_policy: tail_only       # 唯一合法值（I5），schema 里做成 const
    s0: { max_tokens: 4096, min_interval_turns: 10 }
    s1: { max_tokens: 2048, max_updates_per_turn: 2 }
    z2:
      n_min: 5; m: 3; block_buffer: 256
      block_candidates: [64,128,256,512,1024,2048]
      ttl_ms: 300000
      fixed_miss_max: 30            # DeepSeek 固定 miss 余数上限（H-4）
    batch: { theta_break_ratio: 0.4, theta_batch_tokens: 2048 }
    value: { w1: 0.5, w2: 0.3, w3: 0.2, lambda: 0.5, c_ref: 256, c_max: 16384 }   # initial
    backend:
      kind: json                    # json | sqlite(FTS)
      dir: '$DSH_HOME/storages/dsh-memory'
      recall_timeout_ms: 3000       # 前台绝对截止（MemOS 结论：只能缩短不能延长）
    observer: true                  # 是否开 Z2 观测（关掉仍可注入，只是不感知缓存）
    auditor: true
    tools: { search: true, get: true, stats: true, forget: false }
```

**每条 `initial` 参数在代码里必须有 `EVIDENCE: 'B'|'C'|'D'` 标注**，并在 `memory_stats` 里可见。v6.0 §1.9 的要求：**验收时只对 A/B 级指标做阻断判定**。

---

## 7. 不变式 → 可执行检查（I1–I8）

| 不变式 | 在 DSH 上的检查点 | 违反时的行为 |
|---|---|---|
| I1 前缀单调性 | 比较相邻两轮各 contribution 的渲染哈希与顺序 | 告警 + 审计；不阻断（我们看不到别人的 section） |
| I2 段长有界 | 每次渲染前断言 `len ≤ max` | 超限即压缩段内；仍超则**拒绝本轮注入**（fail-open） |
| I3 R 批对齐 | 4.5 的 R 前缀比对 | 标记 `I3_VIOLATION`，Z2 进 ANOMALY，`B_mod` 回退保守 |
| I4 P 零漂移 | `H_bytes`、`H_tokens`、`H_tools` 三重比对 | 进 ANOMALY，把 P 命中率从指标剔除 |
| I5 槽顺序稳定 | 断言 `prev_items` 是 `cur_items` 的前缀（或反之 ×批断） | 断言失败即**丢弃本轮写入并回滚**（不能把违规写进 prompt） |
| I6 S1 可预测替换 | S1 只在 `S1.start` 整段替换；同一 turn 内至多 `max_updates_per_turn` 次 | 拒绝第二次写入 |
| I7 预算-价值闭合 | 所有决策带同一个 `snapshot_id` | 不一致即冻结并告警（v6.0"须冻结并告警"） |
| I8 审计可验证 | 两条哈希链尾部比对 | 链不一致 → 冻结合成上下文生成 + 告警 |

`invariant_check_result` 每轮写进审计（12.3 的 v6.0 新增字段）。

---

## 8. 测试设计（三层）

### 8.1 纯内核测试（无 DSH，`node --test`）
- **Z2 状态机**：12.2.1/12.2.2 的每条边 + **12.2.4 的优先级**（尤其"全零样本恒为 0 时不得判 NORMAL"）；
- **块粒度估计**：给定采样序列，断言派出 `{64,128,...}` 的哪一个；断点式路由断言 `B=1`；
- **价值模型**：断言 `value` 上界可达 0.80 区间（DR-3 的可达性），断言乘性惩罚对 `norm_cost→1` 的收敛；
- **预算冲突**：断言 10.3.1 的 8 步顺序与确定性排序（同一输入两次运行，输出逐字节相同 —— **4.6 确定性契约的测试化**）；
- **I5 反例**：构造"中部删除"的输入，断言被拒绝；
- **审计链**：篡改一条 record，断言链校验失败。

### 8.2 宿主契约测试（有 DSH 的 testkit）
- `dsh-agent-loop-testkit`（它是 devDependency 里的公开包）可用于搭最小 loop；
- 断言：contributions 的注册与 disposer 正确释放；`usage` 事件被正确消费；fail-open 时宿主不受影响。

### 8.3 端到端（真实 profile）
- 安装后开一个会话，跑 10 轮，导出 `memory_stats`，核对：`slot` 渲染逐字节稳定（无时钟漂移）、`P` 命中率、`B_mod` 收敛。
- **可复现性验收**：同一份会话轨迹导出 + 同一配置，两次重放应得到同一个 `段边界序列` 与 `命中序列`（4.6）——这是本规范"可实现"的定义。

---

## 9. 否决点与待你裁定项（**请重点看这一章**）

我读完了三份材料，有三处**设计冲突**必须由你决定，不能我替你定：

### Q1（最重要）：要不要做「R 接管」？
- **v6.0 的定量承诺（稳态重算 15.7%–25%）建立在 I3「R 只按整批前进」之上**，而 DSH 的 R 由框架逐条 append，我们不改它就只能**观测违规**、不能**消除违规**。
- **选项 A（推荐，保守）**：不接管 R，只做观测 + 报告。插件能力 = P 保护 + 尾部注入 + Z2 观测。**不对"稳态重算 ≤30%"做承诺**，改为对"注入不使重算超过基线 + slot 增量"做承诺。
- **选项 B（激进）**：接管历史——用 `session.append` 的 `surfaceOp: replace` 或 `compaction.compactRegion` 主动把 R 重写成批对齐形式。**代价**：每次重写本身就是一次 `replace`，按 DSH 的 KV cache 说明「replace 会从第一个被遮蔽的消息起失效」——**我们可能自己制造了想避免的失效**。技术上能测，但风险高。
- **我的建议**：先做 A，用 A 的实测数据（真实 DeepSeek 的 `cacheReadTokens`）决定要不要做 B。**A 也能产出 B 需要的全部证据。**

### Q2：P 段能不能"钉住"？
- 我们控制不了别的插件的 section order。**选项 A**：接受漂移，只检测；**选项 B**：注册一个 `complete: true` 的 section 来独占整个系统提示——这会**打掉所有其他插件的提示贡献**（包括 harness 身份、工具指南、技能目录），不可接受。
- **我的建议**：A。并且在 `memory_stats` 里给出"P 段漂移来源"（哪个 section 名变了），让用户自己修配置。

### Q3：记忆后端做到什么程度？
- **选项 A（推荐）**：JSON + FTS 关键词召回，`recall` 确定性可复跑（harness B6 要求）。**优点**：无外部依赖、可 diff、可审计、符合 harness 的确定性纪律。**缺点**：语义召回弱。
- **选项 B**：加向量召回。需要 embedding 来源（DSH 无 embedding 服务），要么调外部 API，要么本地嵌入模型。**这会显著增加依赖面**。
- **选项 C**：不自建后端，直接对接你已经有的 MemOS（`$DSH_HOME/memos-plugin/`）。**优点**：复用成熟算法。**缺点**：那是两套设计（MemOS 的四层记忆 vs v6.0 的注入协议）拼接，边界容易糊。
- **我的建议**：A 起步，把 `MemoryBackend` 做成接口，Phase 3 再决定接 B 还是 C。

### 另外三个小裁定（可以一句话回）
- **D1**：不做**回顾性注入（L5）**——它需要审批链、访问审查、白名单、重算预算四道，且在 DSH 上等于「改 node 0 的 system/message」，会把 P 段彻底打掉。**我默认不做。**
- **D3**：第一阶段**不实现 `forget`**（见 4.6）。**我默认不做。**
- **D6**：`slot` 用 JSON 结构化承载而非纯文本，便于机器核验与审计。**我默认用 JSON**（可改）。

---

## 10. 实施阶段（审核通过后按此推进）

| 阶段 | 内容 | 验收 | 依赖 Q |
|---|---|---|---|
| **Phase 0** | 包骨架、`cordis.patch.yml`、4 个 contributions 的空实现、审计落盘、`plugin_manager install_bundle` 能装能卸 | 装完后会话里能看到 4 个 contribution 的 order 与渲染结果；卸载后无残留 | — |
| **Phase 1** | L1 核心算法（Z2 / 价值 / 预算 / 确定性排序）+ 纯内核测试；slot 真正注入 | 8.1 全绿；注入后 slot 逐字节稳定 | Q1=A |
| **Phase 2** | 记忆后端（JSON+FTS）、`recall`/`store`、写路径 W0–W4、三个工具 | 召回可用、`memory_stats` 能出缓存健康度 | Q3 |
| **Phase 3** | S0/S1 联动 + Z4（用 `compaction` 服务）+ 11.3 的成本分级 | 溢出时 S0 重建且审批级别正确 | Q1 |
| **Phase 4** | 真实 DeepSeek 实测标定：B 估计、`fixed_miss` 余数、阈值标定；产出标定报告 | 报告里每个参数从 `initial` 升级为 `measured` 或保持标注 | — |

**Phase 0+1 是"最小可用"**：装上去就能注入，能观测，能统计。**Phase 4 是"能被验收"**：没有实测数据，v6.0 的所有阈值都只是 D 级估计，不能当验收门槛（这是 v6.0 自己的要求）。

---

## 11. 交付物清单

```
记忆插件/
├─ 00-设计/DSH记忆插件-设计-v0.1.md        ← 本文
├─ packages/dsh-memory/
│   ├─ package.json                        (dsh.bundle.patch 入口)
│   ├─ cordis.patch.yml
│   ├─ locale/{en,zh}.json
│   ├─ icon.svg
│   ├─ lib/index.js                        (Host 插件入口)
│   ├─ src/contracts/ core/ host/ backend/ (TS 源码，编译到 lib)
│   └─ test/
└─ _research/dsh-src/                      (DSH 解包源码，只读参考，不入库)
```

---

## 12. 我明确"不做"的东西（避免范围蔓延）

1. **不做回顾性注入（L5）** —— 见 D1。
2. **不做 R 接管** —— 除非你选 Q1=B。
3. **不做多级缓存分层建模**（12.3.3）—— DSH 目前只暴露一层 `cacheReadTokens`，分层需要服务商字段，先留接口。
4. **不做 `forget` 的物理删除证明** —— 见 D3。
5. **不做 UI** —— 本插件是 Host-only；观测结果通过 `memory_stats` 工具与审计文件暴露。**如果需要 GUI 面板，那是另一个插件**（`dsh-client-ui-*`），不混在本包里。
6. **不改 DSH 已装的任何 bundle 配置** —— 不改 `compaction-basic` 的阈值。Z4 只**调用**它的公开服务。
