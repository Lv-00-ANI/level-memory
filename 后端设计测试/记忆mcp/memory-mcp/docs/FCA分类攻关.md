# FCA / 时态性层级：从「不可用」到「可跑」的攻关方案

> 状态：**设计定稿，待 Q2/Q3 确认**（2026-10-27）。上游：[`架构设计.md`](架构设计.md) §4.5；决策台账：`README.md` D5。
> 对象：`FCA-副本-v3`（Lean 4，67 模块可编译，27,879 行）+ `04-哲学依据/`（时态性层级体系）。
> 结论先说：**数学不是障碍，载体的"唯一自由输入"没有定义才是障碍。**

---

## 0. 一句话诊断

`Fate/AlphaFCAConstruction.lean:84-94` 自己写死了这件事：

> **实例观测数据 `AlphaData (E, M, obs)` 是 α 链条上【唯一自由的一步】。**
> 此后一切——形式背景 `I`、导出算子 `'`、概念格、闭包、伪内涵、DG 基、规则、`alpha`——**都由 `(E, M, obs)` 机械导出，不再有任何自由度。**

而 `obs` 在文本记忆上没有定义，载体又是 `Set` + `noncomputable`。所以：

| 层 | 状态 | 后果 |
|---|---|---|
| 数学（概念格、闭包、Galois、α 商） | ✅ 已证 | 不是问题 |
| 载体（`Finset`/`Decidable`） | ❌ 0 处（`深化E1` §1.2 符号级实测） | 不可执行 |
| `obs`（实例 → 属性集） | ❌ 未定义 | 无法接任何真实数据 |
| 命名（概念 → 人类可读节点） | ❌ 未定义 | 概念格有了也用不了 |

**攻关 = 定义 `obs` + 补可计算载体 + 解决命名/存储。** 三件事的难度差两个数量级：载体是纯工程，`obs` 是语义设计，命名是产品决策。

---

## 1. 先把"时态性层级"翻译成可实现的语义

哲学不是装饰——它直接决定算子集合。逐条对照：

| 体系条款 | Lean 落点（已证） | 运行时落点（本方案） |
|---|---|---|
| 要素 = 目光未投出 | `IsElement t := t.gaze = none` | 记忆有内容、**没有 facets**、`gaze=none` |
| 概念 = 至少一种目光捕获 | `IsConcept t := gaze = up ∨ gaze = down` | 有 facets 且 `gaze=up` |
| 要素是目光不在场的概念 | `element_concept_complement` | 同一记忆切换 `gaze`，内容不变 |
| 向上目光 | `gazeUp = polarUp = intent` | 由 facets 求"共同属性集"→ 概念 |
| 向下目光 | `gazeDown = polarDown = extent` | 由概念求"哪些记忆属于它" |
| 悬置（撤回） | `suspend = withGaze none` | `memory_suspend`：退出格，**不删内容、不删 facets** |
| 目光不改变基底 | `gaze_switch_preserves_base`（`rfl`） | `gaze` 是 frontmatter 字段，正文哈希不变 |
| 为什么是要素 | `isElement_iff_no_upper` | `facets = ∅` ⟺ 要素 |
| α 分类 | `alpha e = (instanceConcept e, closure(obs e))` | `conceptOf(m) = (extent, closure(facets))` |
| α 商（同类） | `alphaQuot` | 概念 id 相同 ⟺ 同类 |

**关键区分**：`IsElement` 说的是**目光状态**，不是格位置。一个没有 facets 的记忆，其 `instanceConcept` 照数学是底概念（外延=全部对象），但它在语义上仍是**要素**，不参与分类与注入。这一点必须写进实现，否则"未分类"会被硬塞进某个类别。

---

## 2. 三个硬点与解法

### H1 `obs` 契约：属性词汇表（最硬，决定成败）

FCA 的全部意义取决于属性集是否有语义约束。若把自由文本切成 token 当属性，格会瞬间爆炸且不可读——这是"不可用"的真正来源。

**契约**：

```ts
// 一个属性 = 一个原子，写成 "namespace:value"
type Atom = `${Namespace}:${string}`   // 例：domain:k8s / task:debug / artifact:pod
```

- **命名空间受控**（≤ 12 个，固定枚举）：
  `domain`（领域）· `task`（任务类型）· `artifact`（对象物）· `symptom`（症状）·
  `cause`（成因）· `tool`（工具/命令）· `lang`（语言/框架）· `project`（项目）·
  `person`（人/角色）· `env`（环境）· `status`（状态）· `time`（时间粒度）
- **值受约束但开放**：小写、去空格、`[a-z0-9._-]`、长度 ≤ 32；不允许句子。
- **每条记忆 ≤ 8 个原子**（超出报 `E_ARGS`，不静默截断）。
- **全局属性宇宙 ≤ 5000**；未使用的原子在索引中剪枝（内容保留）。
- **词汇表可读**：`memory_lattice(vocabulary=true)` 返回按出现频次排序的属性表，模型据此**复用**已有原子而不是每次造新词。
- **未知命名空间**：接受但标 `provisional`，进审计；连续 N 次出现才升为正式（防止一次性噪音）。

**为什么这样能收敛**：概念数由"共现属性集"的闭包决定，而不是由 token 数决定。8 个原子、12 个命名空间，实际活跃原子通常在几百量级，闭包后概念数在千级——可算、可读。

**反例（必须拒绝的输入）**：

```
❌ facets: ["kubectl logs pod --previous 显示 OOMKilled"]   // 句子
❌ facets: ["domain:k8s", "domain:kubernetes", "domain:k8s-pod"]  // 同一语义三种写法
❌ facets: 15 个原子                                      // 超过上限
✅ facets: ["domain:k8s", "task:debug", "artifact:pod", "symptom:crashloop"]
```

同一语义多写法是**头号杀手**。对策：写入时用词汇表做同义归一（`kubernetes→k8s`、`k8-pod→pod`），归一张表存在 `meta/atom_aliases.json`，可审计、可回滚。

### H2 可计算载体：有限格上的闭包与增量

不需要 Lean 参与运行时。数学照抄，载体换成有限集：

```ts
// 观测
obs: Map<MemoryId, Set<Atom>>
// 形式背景 I(m,a) := a ∈ obs(m)

extent(B) = { m | B ⊆ obs(m) }                  // 用 posting list 求交
intent(X) = ⋂ { obs(m) | m ∈ X }                // 空交 = 全属性集（顶）
closure(B) = intent(extent(B)) = ⋂ { obs(m) | B ⊆ obs(m) }
```

**边界（数学上必须显式处理）**：

| 情形 | 数学 | 运行时决定 |
|---|---|---|
| `extent(B) = ∅`（无记忆支持 B） | `closure(B) = A`（空真） | **不建概念**，返回 `E_NODE`「无观测支持」；顶概念不落库 |
| `obs(m) = ∅` | `intent({m}) = ∅` | 要素（不入格） |
| `closure(B) = ∅` | 只有全体记忆共享零属性时发生 | 概念为底概念，允许存在 |

**概念 id**：`c_` + `sha1(sortedIntent.join('\u0000')).slice(0,12)`。**身份 = 内涵**，与名字、外延无关（`concept_intent_unique` 的工程对应：外延相同 ⟹ 内涵相同，所以用内涵做键是安全的；反过来不安全）。

#### H2.1 实例概念天然闭包（实现级简化，已落地）

对象 m 自己贡献 `obs(m) = facets(m)`，所以把它放进上下文后：

```
extent(facets) ⊇ {m}           （m 自己满足自己的观测）
intent(extent(facets)) ⊆ facets （因为 m ∈ extent）
intent(extent(facets)) ⊇ facets （extent 里每个对象都覆盖 facets）
⟹ closure(facets) = facets
```

**实例的内涵就是它的 facets**，不需要先算闭包。于是：

- 概念 id 可以直接由 `hash(sorted facets)` 预测（`ClassificationEngine.previewConcept`）；
- label 冲突可以在**写文件之前**拒绝，不会出现"文件写了但分类失败"的半状态；
- 闭包仍然保留，用于**任意属性集**的查询（`FormalContext.closure`）与测试中的 Galois/幂等性质。

这条不是近似——它是 FCA 的严格推论；`classification.test.ts` 用随机子集验证了闭包幂等与 Galois 连接。

**增量插入**（顺序无关，是核心性质）：

```
insert(m):
  A_m := obs(m)
  if A_m = ∅:            m.gaze = none; return ELEMENT
  C  := closure(A_m)
  id := conceptId(C)
  if id ∉ lattice:
      create concept(id, intent=C)
      # 上位 = 那些 intent 严格小于 C 且极大的概念
      ups   = maximal { p | p.intent ⊂ C }
      # 下位 = 那些 intent 严格大于 C 且极小的概念
      downs = minimal { q | q.intent ⊃ C }
      link; 修复 ups/downs 的传递约简（局部）
  add m to extent(id) and to extent(ancestors(id))
  m.concept = id; m.gaze = up
```

复杂度：概念数 C、每条记忆祖先数 d，插入 O(C + d)。千级概念完全够用。

**顺序无关性**：`insert` 集合相同、顺序不同 → 最终格同构且概念 id 相同（id 只依赖内涵）。这是可机器验收的强性质。

### H3 命名与存储：目录不再是格

原设计（S 设计 3.6）说「概念节点直接对应目录路径」。**在真 FCA 下这不成立**：概念格是**偏序/DAG，一个概念可以有多个父**，而目录是树。硬把格压成树 = 丢掉偏序信息。

**修正**：

```
memories/
├── concepts/<label-or-hash>/<memory_id>.md    # 目录只是存储分桶
├── index/fca_lattice.json                     # 真正的格：nodes + edges + extents
└── meta/atom_vocabulary.json                  # 属性词汇表 + 别名 + 版本
```

- **概念身份** = 内涵哈希（稳定、可重建）。
- **概念名字** = 可选 `label`，由写入方（模型/人）给；不给则显示 `c_3f9a…`。
- **同名不同内涵** → 拒绝（`E_NODE` 冲突），避免两个概念抢一个名字。
- **同内涵不同名** → 后者作为 aliases 追加。

这比原设计更诚实：FCA 负责**分组与偏序**，不负责**起名**。起名是语义行为，不能从属性集里推出来。

### H4 稳定性：什么时候该停止细分

Lean 里有一套停止判据（`gradForce` / `histInertia` / `ShouldStop`，`Classification.lean` §6–§10），原本用于"何时停止继续分类/细化"。

工程上不能直接搬（它作用在实数序列上），但可以取**同构的工程判据**：

| Lean | 运行时 |
|---|---|
| `ShouldContinue`（变化仍大） | 近 N 次写入中"新建概念"的比率 > 阈值 |
| `histInertia`（历史惯性） | 概念格增长速度的滑动均值 |
| `ShouldStop`（变化已小） | 比率 < 阈值 → 无需干预 |

**动作**：超过阈值时 `memory_stats` 报 `lattice_growth: warning`，并给出**该合并的属性对**（外延高度重叠的属性）。这是维护提示，不是自动合并——自动合并会改语义。

> 诚实标注：这是**工程类比**，不是 Lean 定理的运行时实例化。文档里不许写成"实现了 ShouldStop"。

---

## 3. 完整算例（5 条记忆）

**facets**

| id | content 摘要 | obs(m) |
|---|---|---|
| m1 | Pod CrashLoopBackOff 排查 | `{domain:k8s, task:debug, artifact:pod, symptom:crashloop}` |
| m2 | Service Mesh 选型 | `{domain:k8s, task:design, artifact:service}` |
| m3 | CI 缓存失效 | `{domain:ci, task:debug, artifact:pipeline}` |
| m4 | 通用调试方法 | `{task:debug}` |
| m5 | 随手记 | `∅` → **要素**，不入格 |

**闭包与概念**

| 输入 B | extent(B) | closure(B) | 概念 |
|---|---|---|---|
| m4 的 `{task:debug}` | `{m1,m3,m4}` | `{task:debug}` | **C1** |
| m1 的 4 元 | `{m1}` | 自身 | **C2** |
| m2 的 3 元 | `{m2}` | 自身 | **C3** |
| m3 的 3 元 | `{m3}` | 自身 | **C4** |
| `∅` | 全体 | `{task:debug}`? 否 → `∅` | **C0**（底） |

**偏序**（外延包含 ⟹ 内涵反向包含）：

```
C0 (∅, {m1..m5})
 ├── C1 ({task:debug}, {m1,m3,m4})
 │     ├── C2 ({domain:k8s,task:debug,artifact:pod,symptom:crashloop}, {m1})
 │     └── C4 ({domain:ci,task:debug,artifact:pipeline}, {m3})
 └── C3 ({domain:k8s,task:design,artifact:service}, {m2})
```

**α 分类结果**：m1→C2，m2→C3，m3→C4，m4→C1，m5→要素（无概念）。
**同类判据**：α 相同 ⟺ facets 相同（`alpha_respects_obs`）。

**检索**：查询 `CrashLoopBackOff` → 无 facets，靠 lexical 命中 m1；查询带 node=C1 → 外延 `{m1,m3,m4}`，再在子树里排序。

---

## 4. 与现有 memory-mcp 设计的接缝

| 现有设计 | 必须改成 | 原因 |
|---|---|---|
| `memory_write(content, node, ...)` | `memory_write(content, facets?, label?)` | 分类是导出的，不是输入的；`node` 变成可选 label |
| frontmatter `fca_node` | `concept_id` + `label?` + `gaze` | 概念身份 = 内涵哈希；`gaze` 承载时态状态 |
| 目录 = 概念格 | 目录 = 存储分桶，格在 `fca_lattice.json` | 格是多父 DAG，目录是树 |
| `memory_lattice(node)` | `memory_lattice(concept?, vocabulary?)` | 既导航格，也暴露属性词汇表 |
| 检索「FCA 通道」 | 概念子树 + 属性共现 | 同上 |
| 新增 | `memory_gaze(memory_id, up\|none)` | 悬置/恢复，落审计 |

**工具契约变更（3 个新语义）**：

| 工具 | 语义 |
|---|---|
| `memory_write` | 无 facets → 要素（合法状态，不是错误）；有 facets → 立刻分类 |
| `memory_gaze` | `up`：重新捕获（facets 不变，概念 id 可复现）；`none`：悬置（退出格，内容与 facets 保留） |
| `memory_lattice` | 无参：词汇表 + 顶层概念；带 `concept`：该概念的内涵/外延/上下位 |

---

## 5. 验收判据（机器可判，不含"看起来对"）

| # | 判据 | 测法 |
|---|---|---|
| A1 | 闭包幂等 `B'''' = B''` | 随机 facets 集，属性测试 |
| A2 | Galois `B ⊆ intent(X) ⟺ X ⊆ extent(B)` | 随机集，属性测试 |
| A3 | 要素判据 `gaze=none ⟺ obs=∅` | 写入矩阵 |
| A4 | α 保结构：facets 相同 ⟹ concept id 相同 | 重复写入 |
| A5 | 概念 id 只依赖内涵：打乱属性顺序、重启重建后不变 | 快照 + 重建对比 |
| A6 | **顺序无关**：同一批记忆任意顺序插入 → 格同构、id 一致 | 随机排列 × 20 |
| A7 | 增量 = 批量：增量构建的格 == 全量重建的格 | 对比 JSON |
| A8 | 无支持不建概念：`extent(B)=∅` 拒绝且不落库 | 边界用例 |
| A9 | 悬置不删数据：`gaze=none` 后 `memory_read` 内容与 facets 不变 | 往返 |
| A10 | 概念数随原子数亚指数增长（8 原子/条、500 原子内 ≤ 2 万概念） | 压测 |

---

## 6. 明确不做（防御性边界）

| 不做 | 理由 |
|---|---|
| 运行时跑 Lean / 抽 `alpha` 的可执行代码 | `noncomputable`，且运行时要的是毫秒级不是证明 |
| 用自由文本 token 当属性 | 格爆炸、不可读，这是"不可用"的原始来源 |
| 用 `_known_broken/` 的多值 FCA（`MVFCA_Positive` 等） | 定义本身破坏单调性（README §5.2），语义未定 |
| 自动给概念起名 | 名字是语义行为，FCA 只给分组与偏序 |
| 自动合并概念 | 合并会改语义，只给建议 |
| 把 `ShouldStop` 说成已实现 | 工程类比 ≠ 定理实例化 |

---

## 7. 分阶段

| 阶段 | 内容 | 可验收 |
|---|---|---|
| **P0（已完成）** | 属性契约 + 有限载体（闭包/概念/格）+ 增量插入 + `gaze` 状态 + 词汇表工具 + A1–A10 | ✅ 82 测试中的 classification/service/mcp 用例 |
| P1 | 词汇表同义归一 + 增长告警 + DG 基（蕴含规则：`domain:k8s ⇒ artifact:pod` 之类的发现） | 规则正确性对拍 |
| P2 | Lean 侧补 `Finset`/`Decidable` 载体（`深化E1` 块 1），把 TS 实现当 conformance oracle 对拍 | `lake build` + 对拍脚本 |

> P2 才是"把 Lean 也变成可用库"。P0 不需要它，也不等它。

---

## 8. 诚实边界

1. `obs` 的质量决定分类质量；FCA 只保证**一致性与可重建**，不保证**语义正确**。
2. 概念数上界是理论上的 `2^|A|`；靠"每条 ≤ 8 原子 + 词汇表复用"把它压到工程可承受范围，这是**经验约束**，不是定理。
3. `alpha` 商在 Lean 里是 `Quotient`（不可计算）；运行时用"内涵哈希"做代表元，**在商上等价，但不是逐字实现 `Quotient`**。
4. 本方案没有改动 `FCA-副本-v3` 任何文件。
