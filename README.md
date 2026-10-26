# dsh-memory

> 给 \\\[DeepSeek-Harness](https://github.com/deepseek-ai/deepseek-harness) 的\\\*\\\*缓存感知记忆插件\\\*\\\*。
>
> 默认纯本地、零依赖、零外部调用；六项增强各自独立开关。

\---



**附注：本项目重点是设计，实现较为一般，提示词注入为重点设计部分，相关请看设计目录**

## 它解决什么问题

大模型应用想要两件事，而它们互相冲突：

* **记忆**：把过去学到的东西带进当前对话
* **缓存**：让重复的 prompt 前缀走便宜的路径

前缀缓存按 token 序列哈希命中，不是语义匹配。所以**在历史中间插入一句话，
会让它之后的所有内容都无法命中缓存**。实测数据（同一段 512 token 内容）：

|放置方式|缓存命中率|尾窗重算占比|
|-|-|-|
|放历史前部（语义最优）|0.254|74.6%|
|**放尾部（本插件）**|**0.836**|**16.4%**|
|不注入|0.928|7.2%|

**内容完全相同，位置带来的命中率差 58 个百分点。**

本插件的立场是：**接受位置损失，换缓存稳定**。它不是又一个 RAG 封装——它
要做的是证明"记忆注入可以不把缓存打烂"。

为什么这么设计 → [PHILOSOPHY.md](PHILOSOPHY.md)
完整设计规格 → [00-设计/DSH记忆插件-设计-v0.2.md](00-设计/DSH记忆插件-设计-v0.2.md)

\---

## 快速开始

### 前提

* DeepSeek-Harness `0.2.1-rc.3` 或更高
* Node `>= 24`（用到内置的 `node:sqlite`）

### 安装

```bash
# 在 dsh-memory 所在目录执行
dsh plugin install ./packages/dsh-memory
```

或让会话里的 agent 安装（它会调用 `plugin\\\_manager`）：

> 安装 `packages/dsh-memory` 这个 bundle

装完后重启 Harness。首次启动会自动写出配置文件：

```
$DSH\\\_HOME/storages/dsh-memory/
├── config.yaml        ← 全部配置，改完约 1 秒自动生效
├── memory.db          ← 记忆库（sqlite，含 FTS5 索引）
└── audit/
    ├── audit.log.jsonl
    └── chain.json
```

### 验证装好了

在任意会话里问模型：

> 用 memory\\\_stats 看看记忆插件的状态

或直接检查文件是否存在：

```powershell
Test-Path "$env:DSH\\\_HOME\\\\storages\\\\dsh-memory\\\\config.yaml"
```

### 卸载

```bash
dsh plugin remove @level0000x/dsh-memory
```

数据目录不会自动删除。要清干净就手动删 `$DSH\\\_HOME/storages/dsh-memory`。

\---

## 默认档做了什么、没做什么

|能力|默认|依赖|网络|额外 LLM 调用|
|-|-|-|-|-|
|记忆存储（sqlite + FTS5）|✅|Node 内置|0|0|
|中文检索（bigram + BM25）|✅|Node 内置|0|0|
|尾部注入（4 个 prompt 贡献）|✅|无|0|0|
|缓存点观测（Z2 状态机）|✅|无|0|0|
|审计哈希链|✅|无|0|0|
|规则化抽取|✅|无|0|0|
|语义召回（向量）|❌|需配置|可选|视档位|
|LLM 驱动抽取|❌|需配置|可选|每轮 +1|
|R 段批对齐重排|❌|—|0|0|
|P 段钉住|❌|—|0|0|
|自动遗忘|❌|—|0|0|

**默认档运行期不打开任何 socket、不读任何 API key、不下载任何文件。**

\---

## 配置

配置文件是 `$DSH\\\_HOME/storages/dsh-memory/config.yaml`。

**为什么配置不在 Cordis config 里**：Cordis 的 config 在装载时解析一次，
改它需要重载插件；而重载会丢掉缓存点观测的跨轮累积状态——那是缓存估计的
全部依据。所以运行期配置全部放在独立 YAML 里，插件自己监听变更。

### 最常改的几个

```yaml
injection:
  slot:
    maxTokensTotal: 2048        # 注入槽总预算
    maxInjectionsPerTurn: 3     # 每轮最多注入几条
    minValueThreshold: 0.45     # 价值硬门槛：低于它的候选绝不进槽

recall:
  tier: fts                     # fts（默认）| api | local
  k: 8                          # 单次召回条数

observer:
  enabled: true                 # 关掉仍可注入，只是不感知缓存
```

### 完整的配置项

见插件首次启动写出的 `config.yaml` 模板——里面每一项都带注释。

### 热更新

改完保存，约 1 秒自动生效。每次成功重载前会把旧文件备份为 `config.yaml.bak`。

**校验失败不会让插件挂掉**：类型错误的字段降级为默认值，问题在
`memory\\\_stats` 里可见。

\---

## 六项增强

全部默认关闭。开启任一项都是独立决策：**关掉任意一项，其余功能不受影响。**

|名称|作用|开启后需要什么|
|-|-|-|
|`rTakeover`|R 段批对齐重排|无（但只在本来就要变异的轮次生效）|
|`pPin`|P 段钉住（前置 + 排除表）|无|
|`embeddingApi`|外部 API 向量召回|`baseURL` + 环境变量名|
|`embeddingLocal`|本地 onnx 向量召回|`onnxruntime-node` + 模型文件|
|`llmExtraction`|LLM 驱动记忆抽取|复用当前路由，无需额外凭据|
|`decay`|记忆权重衰减（**不删除**）|`rules` 非空|

> ⚠️ \\\*\\\*当前版本（0.1.0）的状态\\\*\\\*：六项增强的\\\*\\\*骨架与三态契约已就位\\\*\\\*，
> 但除 `decay`（无规则时如实报 `degraded`）外，其余五项在开启后会返回
> `unavailable` 并写明"本构建尚未实现"。
>
> 这正是设计的一部分：\\\*\\\*宁可明确说不可用，也不假装在跑。\\\*\\\* 实现进度见
> \\\[ROADMAP](#roadmap)。

### 三态纪律

每一项能力在任何时刻只有四种状态之一：

|状态|含义|
|-|-|
|`disabled`|用户明确关闭（静默）|
|`ok`|完全可用|
|`degraded`|能用但有损失，**必带原因**|
|`unavailable`|不能用，**必带原因**|

`memory\\\_stats` 会逐项如实回显。**绝不把 `unavailable` 显示成 `ok`。**

\---

## 给模型的三个工具

|工具|用途|
|-|-|
|`memory\\\_search`|主动检索：给定查询与可选类型，返回命中条目与 `mem://` 地址|
|`memory\\\_get`|按地址精确读取一条记忆|
|`memory\\\_stats`|**诊断**：缓存观测状态、槽使用量、召回档位、审计链状态、各增强项真实状态|

`memory\\\_stats` 是理解这个插件在做什么的唯一入口。推荐第一次使用时先看它。

\---

## 缓存健康度怎么读

三个指标：

**P 段覆盖率** — 系统提示的稳定部分是否每次都被完整命中。应接近 1.0。
注意 DeepSeek 有 12–30 token 的固定 miss 余量，**永远不存在 100% 命中**。

**尾窗重算占比** — `(prompt\\\_tokens - cached\\\_tokens) / prompt\\\_tokens`。
目标 ≤ 30%。若长期高于 50%，通常意味着槽顺序被破坏或 S0 在频繁重建。

**注入的实际价值** — 保守代理：被注入的条目后续是否被 `memory\\\_get` 按地址
读过。一条被注入 20 次却从未被引用的记忆，占着预算没有贡献。

详细读法见 [PHILOSOPHY.md §6](PHILOSOPHY.md#六怎么知道它真的有用)。

\---

## 架构

```
contracts   类型与契约，零依赖
   ↑
core        纯算法：确定性排序 / I5 槽 / Z2 观测 / 价值模型 / 预算 / 不变式检查
   ↑
backend     存储与接口语义：node:sqlite + FTS5 + 中文 bigram
   ↑
host        装配：config 热更新 / 审计哈希链 / prompt 贡献 / 门面
   ↑
features    六项增强（只依赖 contracts）
   ↑
index.js    宿主绑定（唯一接触 @deepseek-ai/\\\* 的文件）
```

每一道边界由 `test/architecture.spec.js` 强制——违反一次，测试红一次。

\---

## 开发

```bash
cd packages/dsh-memory

# 全部测试（153 项，约 1 秒）
node --test "test/\\\*\\\*/\\\*.spec.js"

# 分组
node --test "test/core/\\\*.spec.js"            # 内核算法
node --test "test/backend/\\\*.spec.js"         # 存储与接口
node --test "test/host/\\\*.spec.js"            # 装配与配置
node --test test/architecture.spec.js        # 依赖方向
node --test test/features-isolation.spec.js  # 增强隔离
```

**没有构建步骤**：源码直接是 ESM，`main` 指向 `lib/index.js`，而 `lib/`
是一个重导出到 `src/` 的薄文件。这样改代码不需要编译。

> 如果你在 Windows 上用系统自带的 `node`（< 24），`node:sqlite` 不可用，
> 测试会失败。用 DSH 自带的 Node 24：
> `C:\\\\Users\\\\<you>\\\\AppData\\\\Local\\\\Programs\\\\DeepSeek-Harness\\\\resources\\\\runtime\\\\primary-runtime\\\\dependencies\\\\node\\\\bin\\\\node.exe`

\---

## 已知限制

* **默认检索是词形匹配，不是语义匹配。** 中文用 bigram（"用户偏好" → "用户
户偏 偏好"），英文按词。搜"怎么处理缓存失效"不会命中"避免前缀被改写"。
* **中文分词是 bigram，会漏多字词。** 三字以上的固定搭配可能召回率下降。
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
|Phase 3|六项增强的实际实现|⬜ 待做|
|Phase 4|真实 DeepSeek 实测标定（块粒度、`fixed\\\_miss`、阈值）|⬜ 待做|

**Phase 4 为什么重要**：v6.0 明确要求未标定的参数是 D 级证据，"不得作为验收
门槛"。当前配置里的 `minValueThreshold: 0.45` 等都是初始值，标定后才可信。

\---

## 参与贡献

改代码前请读：

1. [PHILOSOPHY.md §8](PHILOSOPHY.md#八如果你要改这个项目) — 三条硬规则
2. [docs/缺陷记录.md](packages/dsh-memory/docs/缺陷记录.md) — 12 个曾经踩过的坑，
形态高度可复现

提交前跑全量测试。**测试失败时先判断是实现错了还是测试错了**——本项目里
两种情况都真实发生过。

\---

## 许可

[MIT](LICENSE)

## 致谢

设计依据来自 `缓存感知的记忆注入架构 v6.0`（level0000x）与
`HARNESS-SPEC 06-记忆系统` 的三接口契约。

