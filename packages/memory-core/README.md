# @level0000x/memory-core

统一记忆后端。零运行时依赖，纯 ESM JavaScript，Node ≥ 24。

**两个前端共用它**：DSH 原生插件（进程内 import）与独立 MCP 服务（对外暴露 MCP 协议）。检索、分类、注入决策全在这里，前端只负责"搬通道"。

## 分层

```
contract   纯类型 / 常量 / 纯函数（不 import 任何东西）
   ▲
content    markdown 真相：frontmatter 严格解析 + 原子写 + 版本并存
log        每会话 bare Git 仓库（事件是 commit）
index      node:sqlite 派生索引（FTS5 + 中文 bigram，可丢弃重建）
classify   FCA：原子 → 闭包 → 概念 → 格 → 文本路由
gate       写入四态闸门（ACCEPT / MERGE / DEFER / DROP）
inject     段装配 + 预算 + 降级矩阵 + RRF 融合
service    唯一编排层
migrate    旧库 → 统一模型
```

依赖方向单向，由 `test/architecture.spec.js` 守护。

## 五条核心设计

**1. 存储真相是 markdown + Git，索引可丢弃。**
删掉 `index.sqlite` 之后 `rebuild()` 能一条不少地恢复——这是有测试的承诺，不是说法。

**2. `kind` 与 `facets` 正交。**
`kind` 决定生命周期（衰减、取代策略），`facets` 决定检索（FCA 概念定位）。合并成一套必丢一样。

**3. 缓存友好的判据是"段文本逐字节不变"。**
DSH 上没有原地替换通道——`SystemPromptProjection` 与 `RuntimeContextProjection` 在内容变化时都是**追加**。所以优化目标不是"找好的替换点"，而是"让文本尽量少变"。

**4. 只有内容层是硬失败。**
写入六步：闸门 → 分配 → 写 markdown → 写索引 → 写事件 → 写审计。
**只有写 markdown 失败是真失败**；索引与日志坏了降级并留痕，不让用户丢记忆。

**5. 不静默降级。**
每条降级记录都有 `requested` / `applied` / `reason`。`memory_stats` 报告 `unavailable` 时不会写成 `ok`。

## 召回读数

`npm run eval` 跑 `recall-zh-24-v0`（24 条记忆 / 4 场景 / 24 题）：

| 指标 | 本后端 | 2-gram 基线 |
|---|---|---|
| top1 | **91.7%（22/24）** | 87.5% |
| MRR | **0.958** | 0.927 |

分场景：context 6/6、decision 6/6、fact 5/6、preference 5/6。

> 诚实标注：别名表（`DEFAULT_ALIASES`）是提高召回的手段，**不是**语义召回。那条路要向量通道。

## 写入闸门

| 决定 | 什么时候 | 后果 |
|---|---|---|
| `accept` | 有信号、够独特、无重复 | 建新行 |
| `merge` | 与既有行实质相同 | 强化既有行（`reinforce_count`+1） |
| `defer` | 置信度不足 | 进观察期，复现则转正 |
| `drop` | 没信号 / 样板话 / 纯凭据 / 问句 | 不落行，只留审计 |

两处刻意的顺序：**`merge` 在长度检查之前**（短小的重复强调是最强信号）；**样板话在长度之前**（"好的"只有 2 字符，真正原因是样板话，不是太短）。

闸门**没有配置项**——它不是策略，是底线。

## 迁移

```bash
node scripts/migrate-legacy.mjs            # dry-run（默认）
node scripts/migrate-legacy.mjs --apply    # 真正迁移
```

五条防丢数据的设计：源库只读打开、dry-run 默认、幂等、对账、单条失败不中断。

`facets` 迁移时**留空**（= 要素，合法状态）：自动推导会造出错误分类，而错误分类比没有分类更糟——它会污染概念格的偏序。

## 开发

```bash
npm test           # 339 项
npm run eval       # 召回评测（≥75% 退出 0）
npm run eval:sweep # 权重扫描
```

## 许可证

MIT
