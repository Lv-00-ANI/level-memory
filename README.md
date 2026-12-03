# level-memory

> 给 \[DeepSeek-Harness](https://github.com/deepseek-ai/deepseek-harness) 的\*\*缓存感知记忆系统\*\*。
>
> 一个仓库三个包：统一后端 + 两个前端（DSH 原生插件、独立 MCP 服务）。
> 默认纯本地、零依赖、零外部调用。

\---

本项目不建议过于不成熟使用只建议参考"\00-设计\缓存感知的记忆注入架构_v6.0.md"

## 仓库结构（三个包）

| 包 | 作用 | 测试 |
|---|---|---|
| [`packages/memory-core`](packages/memory-core) | **统一后端**：markdown 为真相 + 可重建索引 + Git 事件日志 + FCA 分类 + 四通道检索 + 写入闸门 + 注入编译器 + 文档层 + 片段注入 + 摘要 + 安全 | 585 |
| [`packages/dsh-level-memory`](packages/dsh-level-memory) | **前端 A**：DSH 原生插件，能写 prompt 段（P/S0/S1/SLOT）、看 usage、自动抽取 | 583 |
| [`packages/memory-mcp`](packages/memory-mcp) | **前端 B**：独立 MCP 服务，任何 MCP 客户端都能用 | 144 |

依赖方向单向：两个前端 → `memory-core`，core 不认识任何前端（由架构测试守护）。

两个前端**读写同一批记忆**：在 DSH 里说过的"构建用 pnpm"，通过 MCP 连到别的客户端也能查到。
### 顶层目录

| 目录 | 是什么 | 入库 |
|---|---|---|
| [`packages/`](packages) | 三个包的代码与测试 | ✅ |
| [`00-设计/`](00-设计) | 设计文档（决策、取舍、实施登记） | ✅ |
| [`docs/`](docs) | 面向用户的文档 | ✅ |
| `外部参考/` | 别人的源码副本 + 自己的调研笔记 | ❌ 本地材料 |
| `后端设计测试/` | 早期原型与实验材料 | ❌ 本地材料 |
| `本地脚本/` | 一次性诊断脚本 | ❌ 本地材料 |

**入库的是交付物，不是工作台。** 上面三个 ❌ 的目录在本机保留一份，
但**不随仓库分发** —— 它们不参与构建、不参与测试，删掉不影响任何功能。

这条线的判据是「这是不是本项目的正式产物」：

| 入库 | 不入库 |
|---|---|
| 代码与测试、设计文档、用户文档 | 别人的代码副本、调研笔记、原型、一次性脚本 |

早期这条线画得宽一些（调研笔记和原型都入过库），理由是「自己写的、以后还要查」。
但仓库的语义是**交付物**：过程材料入库只会让读的人分不清哪些是这个项目
正式主张的东西。

> 因此，设计文档里出现的 `外部参考/…`、`后端设计测试/…` 路径指向的是
> **本机副本**，不是仓库内容。那些引用是证据出处，不是可点开的东西。

设计文档：[00-设计/后端统一与MCP双前端设计-v1.0.md](00-设计/后端统一与MCP双前端设计-v1.0.md)
（含 P0/P1/P2 实施登记、偏差说明、15 个已修缺陷）

## 它解决什么问题

大模型应用想要两件事，而它们互相冲突：

* **记忆**：把过去学到的东西带进当前对话
* **缓存**：让重复的 prompt 前缀走便宜的路径

前缀缓存按 token 序列哈希命中，不是语义匹配。所以**在历史中间插入一句话，
会让它之后的所有内容都无法命中缓存**。实测数据（同一段 512 token 内容）：

|放置方式|缓存命中率|尾窗重算占比|
|-|-|-|
|放历史前部（语义最优）|0.254|74.6%|
|**放尾部（本系统）**|**0.836**|**16.4%**|
|不注入|0.928|7.2%|

**内容完全相同，位置带来的命中率差 58 个百分点。**

本系统的立场是：**接受位置损失，换缓存稳定**。它不是又一个 RAG 封装——它
要做的是证明"记忆注入可以不把缓存打烂"。

### 文档索引

|文档|读它做什么|
|-|-|
|[docs/运行行为.md](docs/运行行为.md)|**装完之后到底发生什么**——按时间顺序的实际行为（插件本体）|
|[docs/文档层与片段注入.md](docs/文档层与片段注入.md)|**第二轮新增能力**：文档层、片段注入、每轮摘要、LLM 修正|
|[PHILOSOPHY.md](PHILOSOPHY.md)|**为什么这样设计**——五条核心判断与它们的取舍|
|[00-设计/后端统一与MCP双前端设计-v1.0.md](00-设计/后端统一与MCP双前端设计-v1.0.md)|**架构基础**：一个后端两个前端、六个关键决策、分期实施登记|
|[00-设计/文档层与片段级注入设计-v1.0.md](00-设计/文档层与片段级注入设计-v1.0.md)|**当前形态**：文档层、片段级注入、锚点、形态档、LLM 写入修正、别名存成记忆|
|[00-设计/文档形态与工作区存储-v1.0.md](00-设计/文档形态与工作区存储-v1.0.md)|**文档放哪**：<workspace>/.level-memory/、三部分形态、两级删除、移动与断链|
|[00-设计/文档工作区与自主整理设计-v1.0.md](00-设计/文档工作区与自主整理设计-v1.0.md)|**工作区里住什么**：七类内容、七个模型服务、技能三层、修改中标记、工具面与审核|
|[00-设计/DSH记忆插件-设计-v0.2.md](00-设计/DSH记忆插件-设计-v0.2.md)|早期设计规格（历史参考）|
|[docs/配置参考.md](docs/配置参考.md)|每一个配置字段：控制什么、默认值为什么是这个|
|[docs/本地向量召回配置指南.md](docs/本地向量召回配置指南.md)|语义召回怎么配（模型由你提供）|
|[docs/未完成清单.md](docs/未完成清单.md)|**没做完的东西在哪**——全部未完成项 + ID + 触发条件（P0-2 机制的产物）|
|[docs/排障手册.md](docs/排障手册.md)|症状 → 原因 → 动作|
|[docs/API参考.md](docs/API参考.md)|面向改代码的人：**插件**内部的模块契约与可复用纯函数|
|[docs/memory-core-API参考.md](docs/memory-core-API参考.md)|面向改代码的人：**后端**（memory-core）的 176 个导出与三条容易踩的契约|
|[packages/dsh-level-memory/docs/缺陷记录.md](packages/dsh-level-memory/docs/缺陷记录.md)|已修缺陷的形态与教训（53 个）|

\---

## 快速开始

### 前提

* DeepSeek-Harness `>= 0.2.0-rc.1 < 0.3.0`（`package.json` 的 `engines.dsh`）
* Node `>= 24`（用到内置的 `node:sqlite`）

> **兼容性怎么保证的**：工具 schema 会在**注册前**按宿主的 JSON Schema 子集
> 本地校验（`src/host/tool-schema.js`），不合格的工具会被跳过并记一条
> `startupWarning`，而不是把整个会话的请求搞成 `INVALID_REQUEST`。
> 换句话说：宿主契约变了，最坏情况是"少一个工具"，不是"会话发不出话"。

### 安装

```bash
dsh plugin install ./packages/dsh-level-memory
```

或让会话里的 agent 安装（它会调用 `plugin_manager`）：

> 安装 `packages/dsh-level-memory` 这个 bundle

装完后重启 Harness。首次启动会自动写出配置文件：

```
$DSH_HOME/storages/dsh-level-memory/
├── config.yaml        ← 全部配置，改完约 1 秒自动生效
├── memory.db          ← 记忆库（sqlite，含 FTS5 索引）
└── audit/
    ├── audit.log.jsonl
    └── chain.json
```

### 验证装好了

在任意会话里问模型：

> 用 memory_stats 看看记忆插件的状态

或直接检查文件是否存在：

```powershell
Test-Path "$env:DSH_HOME\storages\dsh-level-memory\config.yaml"
```

### 卸载

```bash
dsh plugin remove @lv-00-ani/dsh-level-memory
```

数据目录不会自动删除。要清干净就手动删 `$DSH_HOME/storages/dsh-level-memory`。

\---

## 默认档做了什么、没做什么

|能力|默认|依赖|网络|额外 LLM 调用|
|-|-|-|-|-|
|记忆存储（sqlite + FTS5）|✅|Node 内置|0|0|
|中文检索（bigram + BM25）|✅|Node 内置|0|0|
|尾部注入（4 个 prompt 贡献）|✅|无|0|0|
|缓存点观测（Z2 状态机）|✅|无|0|0|
|审计哈希链|✅|无|0|0|
|**自动记忆抽取（用会话模型）**|✅|宿主 LLM 服务|0|**闸门通过的轮次 +1**|
|规则化兜底（模型不可用时）|✅|无|0|0|
|**写入闸门（四态 + 遗忘日志）**|✅|无|0|0|
|**`ctx.memory` 服务缝（供其他插件）**|✅|宿主 Cordis|0|0|
|语义召回（向量）|❌|需配置|可选|视档位|
|R 段批对齐重排|❌|compaction 服务|0|0|
|P 段钉住|❌|无|0|0|
|自动遗忘|❌|—|—|—|

**默认档运行期不打开任何 socket、不读任何 API key、不下载任何文件。**

\---

## 配置

配置文件是 `$DSH_HOME/storages/dsh-level-memory/config.yaml`。

**为什么配置不在 Cordis config 里**：Cordis 的 config 在装载时解析一次，
改它需要重载插件；而重载会丢掉缓存点观测的跨轮累积状态——那是缓存估计的
全部依据。所以运行期配置全部放在独立 YAML 里，插件自己监听变更。

### 最常改的几个

```yaml
injection:
  slot:
    maxTokensTotal: 2048        # 注入槽总预算（与宿主同密度：约 4 字符/token）
                                # 注意：v0.2.0 起口径变过，中文场景同等数字
                                # 如今装进的内容约是改前的 2.6 倍。见 docs/配置参考.md
    maxInjectionsPerTurn: 3     # 每轮最多注入几条
    minValueThreshold: 0.45     # 价值硬门槛：低于它的候选绝不进槽

recall:
  timeoutMs: 3000               # 前台召回的等待截止（**建议性**：见下）
                                # 它只能让"等待方"放弃，拦不住已经在跑的
                                # 同步 sqlite 查询。真的越界了 memory_stats
                                # 会报 degraded —— 不谎称硬截止
  k: 8                          # 单次召回条数

observer:
  enabled: true                 # 关掉仍可注入，只是不感知缓存
```

### 完整的配置项

见插件首次启动写出的 `config.yaml` 模板——里面每一项都带注释。

### 热更新

改完保存，约 1 秒自动生效。每次成功重载前会把旧文件备份为 `config.yaml.bak`。

**校验失败不会让插件挂掉**：类型错误的字段降级为默认值，问题在
`memory_stats` 里可见。

\---

## 六项增强

全部默认关闭。开启任一项都是独立决策：**关掉任意一项，其余功能不受影响。**

|名称|作用|需要什么|缺失时|
|-|-|-|-|
|`decay`|记忆权重衰减（**不删除记录**）|`rules` 非空|`degraded`（说明什么也没做）|
|`pPin`|P 段钉住：preamble 前置 + 漂移归因|无|退化为「只检测」并报 `degraded`|
|`llmExtraction`|模型驱动的记忆抽取|宿主 LLM 服务|`unavailable` 并说明缺 `ctx.llm`|
|`embeddingApi`|外部 HTTP 向量精排|`baseURL` + 环境变量名 + `model`|`unavailable` 并指出缺哪一项|
|`embeddingLocal`|本地 onnx 向量精排|`onnxruntime-node` + 已校验的模型文件 + 分词器|`unavailable` 并指出缺哪一项|
|`rTakeover`|R 段批对齐重排|`ctx.compaction.compactRegion` + surface 读取|退化为「只记录 I3 违规」并报 `degraded`|

### 各增强是**真的实现了**

不是骨架。每项都有行为测试覆盖"它真的做了事"：

* `decay`：半衰期计算真的改了数据库里的 `weight`（30 轮后精确到 0.125）
* `pPin`：真的重注册 preamble 的 order 到 `-999`（身份句之后、所有 section 之前）
* `llmExtraction`：真的把模型输出解析成记忆并写库（带 `source.turn`）
* `embeddingApi`：真的发 HTTP 请求、真的做 L2 归一化与混合精排
* `embeddingLocal`：真的检查模型哈希并拒绝未校验的模型
* `rTakeover`：真的按工具往返切批、真的判定回收期、真的调用 `compactRegion`

### 三态纪律

每一项能力在任何时刻只有四种状态之一：

|状态|含义|
|-|-|
|`disabled`|用户明确关闭（静默）|
|`ok`|完全可用|
|`degraded`|能用但有损失，**必带原因**|
|`unavailable`|不能用，**必带原因**|

`memory_stats` 会逐项如实回显。**绝不把 `unavailable` 显示成 `ok`。**

### decay 的语义边界（重要）

衰减**只降入选优先级，不删除记录**：

* `weight` 低 → 该记忆不会被选进注入槽
* 但它仍然 `active`，`memory_search` 仍然**查得到**
* 要真正让它消失，得显式 `forget`（标 tombstone，原文仍保留）

这是「有衰减机制但不自动删」的落法，对应 harness 原则 11（记忆长期保留）。

### pPin 不做的事

**不做 `complete: true` 独占系统提示。** 那确实能让 P 段绝对稳定，但代价是
打掉所有其他插件的提示贡献——harness 身份句、工具使用指南、技能目录全部
消失。那个代价远高于缓存收益。

pPin 只做两件事：把我们的 preamble 放到**比所有现有 section 更靠前、但不越过
身份句**的位置，以及维护「允许漂移」名单做归因。

\---

## 给模型的三个工具

|工具|用途|
|-|-|
|`memory_search`|主动检索：给定查询与可选类型，返回命中条目与 `mem://` 地址|
|`memory_get`|按地址精确读取一条记忆|
|`memory_stats`|**诊断**：缓存观测状态、槽使用量、召回档位、审计链状态、各增强项真实状态|

`memory_stats` 是理解这个插件在做什么的唯一入口。推荐第一次使用时先看它。

\---

## 缓存健康度怎么读

三个指标：

**P 段覆盖率** — 系统提示的稳定部分是否每次都被完整命中。应接近 1.0。
注意 DeepSeek 有 12–30 token 的固定 miss 余量，**永远不存在 100% 命中**。

**尾窗重算占比** — `(prompt_tokens - cached_tokens) / prompt_tokens`。
目标 ≤ 30%。若长期高于 50%，通常意味着槽顺序被破坏或 S0 在频繁重建。

**注入的实际价值** — 保守代理：被注入的条目后续是否被 `memory_get` 按地址
读过。一条被注入 20 次却从未被引用的记忆，占着预算没有贡献。

### observer 状态的含义

|状态|含义|该做什么|
|-|-|-|
|`NORMAL`|观测稳定，边界可信|无|
|`LOW_CONFIDENCE`|样本不足或波动大，边界保守|看 `history` 里的原因|
|`COLD_START`|刚启动，样本不够|等几轮|
|`TTL_EXPIRED`|距上次命中超过 TTL|正常事件，下次命中自动恢复|
|`ANOMALY`|P 段漂移 / 缓存键变化 / 读数越界|**看审计日志的 reason**|

`LOW_CONFIDENCE` 的两个常见原因：

* `hit ratio ... below floor 50%` → 缓存几乎没在工作（查 P 段长度、模型路由）
* `volatility d=... > dHigh=...` → 缓存点真的在动（这是真信号）

\---

## 架构

```
contracts   类型与契约，零依赖
   ↑
core        纯算法：确定性排序 / I5 槽 / Z2 观测 / 价值模型 / 预算 / 不变式
   ↑
backend     存储与接口语义：node:sqlite + FTS5 + 中文 bigram
   ↑
host        装配：config 热更新 / 审计哈希链 / 贡献管理 / 门面
   ↑
features    六项增强（只依赖 contracts、core/order、features/shared）
   ↑
index.js    宿主绑定（唯一接触 @deepseek-ai/\* 的文件）
```

每一道边界由 `test/architecture.spec.js` 强制——违反一次，测试红一次。

\---

## 开发

```bash
cd packages/dsh-level-memory

# 全部测试（1312 项）
npm test                       # 等价于 node --test "test/**/*.spec.js"
```

> **不要写 `node --test test/`**：Node 在 Windows 上会把 `test/` 当模块路径解析，
> 直接 `MODULE_NOT_FOUND`；而且 `--test` 默认的匹配规则不覆盖 `*.spec.js`。
> 这是实测报告里第 3 个问题，已在 `package.json` 里改死。

```bash
# 分组
npm run test:core        # 内核算法（含写入闸门）
npm run test:host        # 装配、配置、入口契约、服务缝
npm run test:backend     # 存储与接口
npm run test:features    # 六项增强的实现
node --test test/architecture.spec.js          # 依赖方向
node --test test/features-isolation.spec.js    # 增强隔离
```

### 真宿主冒烟（**必须能跑就跑一次**）

```bash
npm run smoke:host        # 需要 DSH_BIN 或 PATH 上有 dsh；找不到则明确跳过
```

它在一个**临时 DSH_HOME + 临时 profile** 里装本包、跑一轮、断言"数据目录真的
生成了、`memory_stats` 真的调得到、没有 `last-error.json`"。

**为什么需要它**：单测用 mock 上下文，而 mock 不会像真宿主那样对"未声明的
服务访问"抛错。曾经有 536 条测试全绿、插件在真宿主里却完全起不来的情况。
`test/host/entry-contract.spec.js` 已经把那条规则搬进了单测（忠实的 Proxy），
这个脚本补的是再下一层：真实的 Loader + 真实的 CLI。

**没有构建步骤**：源码直接是 ESM，`main` 指向 `lib/index.js`，而 `lib/`
是一个重导出到 `src/` 的薄文件。这样改代码不需要编译。

> 如果你在 Windows 上用系统自带的 `node`（< 24），`node:sqlite` 不可用，
> 测试会失败。用 DSH 自带的 Node 24：
> `C:\Users\<you>\AppData\Local\Programs\DeepSeek-Harness\resources\runtime\primary-runtime\dependencies\node\bin\node.exe`

\---

## 可能冲突的地方（装之前先看）

记忆系统和别的东西挤在同一段上下文里，冲突是**结构性的**，不是实现缺陷。

### 零、两个前端的共存姿态**不一样**（先看这个，否则下面的结论会读错）

| | 插件（前端 A） | MCP 服务（前端 B） |
|---|---|---|
| 姿态 | **面向对象**：进宿主的对象模型，是一个有生命周期/配置/事件的对象 | **MCP 优先**：它是个独立服务，自带完整能力，不协商 |
| 与别人的关系 | 让位：P/S0/S1/SLOT 是宿主提示里的**若干 section**，不是整段提示 | 不让位：固定暴露 **15 个 `memory_*` 工具**（表在构造时冻结，ADR-04） |
| 别人不在时 | 按 `CapacityBits` 降级并留痕（`systemPromptSegment`/`runtimeContext`/`usage` 均可为 false） | 照常全量提供；它不知道也不关心同机还有哪些 MCP 服务 |
| 冲突了谁解决 | 宿主的组合规则 + 本插件的让位逻辑（例如 `pPin` 之所以存在，正因为 P 段钉不住别人的 section） | **客户端**的命名空间/工具选择；本服务不会因为"可能重名"而缩表 |

一句话：**插件会为别人留位置，MCP 不会。** 所以下面"不要同时装两个"那类结论
只适用于插件侧；MCP 侧的正确说法是"它会照常全量暴露，重名由客户端解决"。

### 一、与 DSH 自己的会话压缩（`@deepseek-ai/dsh-compaction`）

DSH 的压缩做的事：会话变长时把**较早的一段历史**替换成**一条模型写的摘要**，
保留最近的尾部逐字不变，然后对话从摘要继续。触发有三种：token 压力自动、
`/compact` 手动、或对显式区间（`ctx.compactRegion`）。

本插件和它的关系分三层：

| 事实（来自 DSH 文档） | 后果 |
|---|---|
| 摘要是一条 **`user` 消息**（`source.kind === 'compact-checkpoint'`） | 它比我们注入的 `system` 消息更"像用户说的"，**更容易被当成指令** |
| 压缩选区从**第一个非 `system/message`** 节点开始；节点 0 的系统提示永不被遮蔽 | 我们的 **P 段（真 prompt 段）安全** |
| 后追加的 `system/message` 算普通历史，**可能被遮蔽** | 经运行时上下文注入的 **S0 / S1 / SLOT 会被折进摘要** |
| 摘要由模型写（默认用最近路由的模型） | 它是**不可审计的转述**：不是我们的记忆，也没有哈希 |

**具体会出什么事。** 假设第 10 轮记下"构建用 pnpm"，第 40 轮改成"用 bun"并取代了
旧记忆。若第 25 轮发生过压缩，摘要里可能留着"按之前约定用 pnpm"，而摘要以
`user` 角色出现在上下文里。模型看到的是：

```
user:      （摘要）…之前确认过构建用 pnpm…
system:    [mem] decision · 构建改用 bun（取代 pnpm 那条）
```

它很可能跟着摘要走 —— 因为那是"用户说的"。

**本插件的应对**：检测到历史里有压缩检查点时，在 S1 **最前面**加一行
优先级说明（"摘要可能与记忆条目不一致，以记忆条目为准"）。检测走
`surfaceNodes()` 上的 `source.kind`，不依赖任何 DSH 包的 import。
读数在 `memory_stats.compaction`：`detectable`（能不能判断）/ `compacted`
（这次判断的结果）/ `notices`（累计发出多少次提醒）。

**它解决不了的部分**（诚实说明）：摘要正文我们改不了，也不该改 —— 那是宿主的
资产。所以极端情况下模型仍可能采用摘要里的陈旧细节。若这成为一个真问题，
正确的做法是**减少压缩频率**（调大 `thresholdRatio`）或**缩短会话**，
而不是让本插件去改写摘要。

**另一个方向的影响**：我们的注入本身会推高 token 压力，从而**让压缩更早发生**。
这不是 bug，但它意味着"注入得多"会间接缩短"历史能留多久"。调 `slot` 预算时
值得把这层算进去。

### 二、`rTakeover` 会**主动调用**压缩

`features.rTakeover`（默认**关闭**）在需要重排历史时调用 `ctx.compactRegion` ——
也就是**同一个压缩服务**。所以开启它意味着：本插件会主动把中段历史换成摘要。

这是刻意的（重排本来就是压缩），但要知道两件事：

1. 它会让上面那条"摘要 vs 记忆"的优先级问题**更容易出现**（因为压缩是我们触发的）；
2. 它消耗一次模型调用（摘要由模型写）。

不想要就保持默认关闭 —— 默认档只**观测**违规，不动历史。

### 三、与其它记忆插件（插件侧：别装两个；MCP 侧：装了就并存）

#### 插件侧 —— 面向对象，所以它会**让位**，但要避免两个争同一块地

**不要同时装两个记忆插件。** 这不是"可能冲突"，是几乎必然出问题：

| 冲突面 | 具体表现 |
|---|---|
| 注入内容互相矛盾 | 两个插件各自记着"构建用 pnpm"和"构建用 npm"，模型无从裁决 |
| 同一段上下文被写两次 | 两份记忆格式不同、约定不同，模型要同时遵守两套引用规则 |
| 抽取各跑一遍 | 每轮两次 LLM 抽取调用，token 与延迟都翻倍 |
| 各自往提示里插 section | 宿主里多出一组 section，稳定区被摊薄，缓存命中率下降 |
| 数据目录各一套 | 记忆分裂在两个库里，谁也查不到对方的 |

因为插件是"对象"，它会遵守宿主的组合规则、按能力位降级 —— 但它**不会自动
让出"记忆"这件事的语义权**：两套记忆同时说"用户偏好简答"和"用户偏好详答"时，
让位的是格式，不是矛盾本身。矛盾只能由人裁决。

#### MCP 侧 —— MCP 优先，所以它**不会缩减自己**

本服务固定暴露 **15 个 `memory_*` 工具**（`memory_write` / `memory_read` /
`memory_search` / `memory_context` / `memory_forget` / `memory_lattice` /
`memory_audit` / `memory_stats` / `memory_update` / `memory_session` + 5 个文档工具），
工具表在构造时**冻结**（ADR-04：动态增删会让 prompt 前缀从第一个变化的 schema
token 起失效）。所以：

- 它**不会**因为"同机可能还有别的记忆 MCP 服务"而少暴露几个工具；
- 两个记忆 MCP 服务并存是**允许的**，冲突表现为模型看到两组语义相近的工具；
- 解决位置在**客户端**（命名空间、工具白名单/禁用），不在服务端。

**哪些是真的会出问题**：同一个 DSH 会话里，插件（前端 A）与 MCP（前端 B）**指向
不同的库**时，你会有两份记忆，而且模型看到两套工具描述同一件事。
两个前端读同一个 `$DSH_HOME` 时才是"同一批记忆、两个入口" —— 这是推荐配置。
判据：对比两边的 `memory_stats.storage.home`。

### 四、与其它上下文 / 提示词插件

| 类型 | 冲突面 | 怎么判断 |
|---|---|---|
| 往系统提示里插 section 的插件 | 抢占**稳定区**，让本插件的前缀更容易被判为"变了" → 缓存命中率下降 | 看 `memory_stats.cache.stableBytes` 与命中率是否随某个插件一起变差 |
| 改写/重排历史节点的插件 | 与本插件的 `rTakeover`（默认关闭）抢同一件事；两边都开时可能互相抵消 | 看审计里 `surface-rebalance` 记录是否反常增多 |
| 压缩后端（`dsh-compaction-*` 的替代实现） | 摘要的 `source.kind` 若不是 `compact-checkpoint`，本插件**检测不到**压缩 | `memory_stats.compaction.detectable` 为 `true` 但 `compacted` 长期为 `false`，而你确认用过 `/compact` |
| 工具结果裁剪器（`dsh-compaction-tool-result-pruner`） | 无冲突：它裁的是**工具结果**，不碰记忆条目。但被裁掉的工具结果里若有值得记住的内容，本插件再也看不到 | 无 |
| 另一个 MCP 记忆服务 | 本服务**不会**因此缩表（见第三节）。真实风险是它只挂在一个客户端上，于是**同一个 DSH 会话在不同客户端里记忆不同** | 对比两边的 `memory_stats.storage.home` |

### 五、怎么自查有没有撞

```
memory_stats   → compaction（压缩检测）/ cache（前缀健康）/ storage（库是不是同一个）
memory_audit   → 看 surface-rebalance、write.gate 里有没有你没预期的动作
```

三条经验判据：

1. **同一件事出现两种说法** → 有两个记忆源在写（或摘要里留着旧版本）。
2. **命中率突然掉、而本插件配置没动** → 有别的插件在改系统提示或历史。
3. **`compaction.detectable` 是 `false`** → 当前组合没暴露 `surfaceNodes`
   （MCP 前端就是如此），此时本插件**无法**判断有没有压缩过，那行提醒不会出现。

---

### 六、`.level-memory/` 会不会影响你别的操作

**不会。而且我们对你的仓库零写入。**

| 我们做什么 | 我们**不**做什么 |
|---|---|
| 建 `.level-memory/` 目录，写它自己的 `README.md` | 不写 `.gitignore` |
| 在 `memory_stats.docsRoot.ignore` 里**只读检测**你有没有加忽略规则 | 不写 `.git/info/exclude` |
| 在工作区 `README.md` 里告诉你要加哪一行 | 不碰 `.git/` 里任何东西 |
| — | 不往项目根放任何文件（你的 `AGENTS.md`、`.dsh/`、`.agents/` 全部原样） |

**所以这一步需要你自己做。** 不做的后果：`git add -A` 会把这里的内容提交进你的
仓库；你的仓库若是公开的，那就是一次真实泄漏。

加的地方任选一处，内容就是一行 `.level-memory/`：

| 加到哪 | 效果 |
|---|---|
| `.git/info/exclude`（推荐） | **纯本地**，永不进版本库，不影响别人 clone 下来的规则 |
| `.gitignore` | 会进版本库 —— 团队共享的仓库里所有人都会看到这一行 |

```bash
# 推荐做法：写进本地忽略清单（不进版本库）
printf ".level-memory/\n" >> .git/info/exclude
```

加过之后 `memory_stats.docsRoot.ignore.state` 会变成 `ignored` 并指出在哪找到的；
没加就是 `not-ignored`；这里不是 git 仓库则是 `no-git-repo`（无需处理）。

除此之外，这个目录不参与你的构建、测试、lint、打包 —— 删掉它你的项目毫发无损。

**唯一需要你知道的副作用**：若它被忽略，`git clean -xdf` 会**连它一起删掉**
（连同里面的文档）。跑那条命令之前确认你真的要清它。删了也不影响记忆：记忆库在
`DSH_HOME` 下，与这个目录是两套东西 —— 丢的是"记忆指向的文档正文"，那些记忆的
来源位点会变 `missing`，仍可读记忆本身。
### 七、两个原生挂载点（我们自己不注入）

文档工作区里有两样东西**给模型看**，但它们走宿主原生机制，不由我们的注入通道发送：

| 位置 | 走哪条路 | 说明 |
|---|---|---|
| `.level-memory/.agent.md` | **我们自己的注入**（`memory-agent` 段），渲染成原生形态 | 不占用你的 `AGENTS.md`；你那份仍由 DSH 原生加载 |
| `.level-memory/skill/` | **宿主原生技能目录**（注册到 `ctx.skills`） | 模型能在目录里看见、按需加载正文，用户能 `/name` 调 |

技能文件的格式是**原生 skill 格式**（不是我们的文档 frontmatter）：

```
.level-memory/skill/
├── my-skill/SKILL.md      # 目录 bundle
└── quick-note.md          # 或平铺文件
```

```yaml
---
name: my-skill            # 必须 kebab-case
description: 一句话说明这个技能做什么
---

正文…
```

只扫**一层**（与宿主一致，嵌套不发现）。同名时**你的项目技能优先** —— 我们注册
的 provider rank 是 250，排在项目级（100/200）之后。

---

## 已知限制

* **默认检索是词形匹配，不是语义匹配。** 中文用 bigram（"用户偏好" → "用户
户偏 偏好"），英文按词。搜"怎么处理缓存失效"不会命中"避免前缀被改写"。
要语义召回就开 `embeddingApi` 或 `embeddingLocal`。
* **向量精排是两阶段的**：先用 FTS 粗筛，再用向量重排。所以**零词形重叠的
记忆搜不到**——向量只能改善已召回候选的排序，不能扩大召回面。
* **`embeddingLocal` 的模型由你自己提供**，插件不下载也不内置。配置步骤见
[本地向量召回配置指南](docs/本地向量召回配置指南.md)。分词器从模型自带的
`tokenizer.json` 读取，不依赖 DSH 暴露分词能力。
* **P 段不能真正"钉住"**（除非开 `pPin`）。系统提示由多个插件的 section
拼接，我们冻结不了别人的。
* **R 段的批边界不由我们控制。** DSH 逐条 append 历史，我们只能观测违规，
不能保证合规——这是 `rTakeover` 存在的原因，也是它默认关闭的原因。
* **DeepSeek 永远有 12–30 token 的固定 miss。** 所有"命中率"指标都要按
"覆盖"理解。
* **不做物理删除。** `forget` 只让记忆检索不到，原文保留在库里。这是刻意的
——本地文件系统层面无法证明物理删除，与其假装，不如明确边界。

\---

## Roadmap

|阶段|内容|状态|
|-|-|-|
|Phase 0|骨架、配置热更新、审计、安装/卸载|✅ 完成|
|Phase 1|核心算法（Z2 / 价值 / 预算 / 槽）+ slot 注入|✅ 完成|
|Phase 2|记忆后端（sqlite + FTS5 + bigram）、三接口、三个工具|✅ 完成|
|Phase 3|六项增强的完整实现|✅ 完成|
|Phase 4|真实 DeepSeek 实测标定（块粒度、`fixed_miss`、阈值）|⬜ 待做|

**Phase 4 为什么重要**：v6.0 明确要求未标定的参数是 D 级证据，"不得作为验收
门槛"。当前配置里的 `minValueThreshold: 0.45`、各半衰期等都是初始值，标定后
才可信。

**Phase 4 还需要补的两处**（代码已留好位置）：

1. `runtime/assets.json` 里 BGE 模型的真实 sha256 与字节数
2. 一个可用的 BPE 分词器实现（或等 DSH 暴露分词能力）

\---

## 参与贡献

改代码前请读：

1. [PHILOSOPHY.md §8](PHILOSOPHY.md#八如果你要改这个项目) — 三条硬规则
2. [docs/缺陷记录.md](packages/dsh-level-memory/docs/缺陷记录.md) — 53 个曾经踩过的坑，
形态高度可复现

提交前跑全量测试。**测试失败时先判断是实现错了还是测试错了**——本项目里
两种情况都真实发生过。

\---

## 许可

[MIT](LICENSE)

## 致谢

设计依据来自 `缓存感知的记忆注入架构 v6.0`（ANI）"00-设计\缓存感知的记忆注入架构_v6.0.md"与
`HARNESS-SPEC 06-记忆系统` 的三接口契约。

