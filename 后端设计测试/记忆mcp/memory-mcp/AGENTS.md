# AGENTS.md — memory-mcp

> 给后续会话/协作者：先读 `docs/README.md`（文档地图 + 决策台账 + 未决问题）。
> 本文件只放「开工前必须知道的最小事实」。

## 项目定位

一个记忆 MCP 服务：
- **后端**：纯文本内容 + 每会话 Git 日志 + SQLite 索引 + FCA 分类（时态性层级）+ 缓存感知注入。
- **前端**：声明式 harness profile → 编译器 → 各 harness 的安装产物。首个目标 DSH（T2：工具 + `UserPromptSubmit` 钩子）。

## 只读边界（禁止修改）

- `../设计-不修改/`：用户的两份原始设计。
- `../FCA-副本-v3/`：Lean 4 形式化工程副本。只读引用，**不改一行**；需要实验就在本项目里写运行时实现。

## 环境事实（换机器必须重查）

- Node ≥ 24（`node:sqlite` + FTS5 已验证）；Git 2.x。
- **零运行时依赖**（本机 npm registry 不可直连）。不要引入 MCP SDK / yaml / zod / better-sqlite3。
- TypeScript 源码直接被 Node 运行（无构建步骤）；类型检查用本机 `tsc`，不要往 `tsconfig.json` 写机器相关绝对路径。

## 当前阶段

**P0 已完成**（40 个源码文件 / 82 测试全绿 / `typecheck: ok`）。状态见 `docs/实施状态.md`，模块地图见 `docs/代码地图.md`。
下一步是 P1（词汇归一/增长告警/DG 基）与 P2（T3 原生插件、Z2 缓存观测、HTTP transport），不要重新实现已完成部分。

## 硬约束（违反即返工）

1. **`facets` 是唯一自由输入**（对应 `AlphaData.obs`）。不要恢复 `node`/`fca_node` 作为写入输入。
2. **概念 id = `hash(sorted facets)`**（实例内涵天然闭包，等价于 `hash(closure(facets))`），身份是内涵，不是名字。
3. **目录不是概念格**：格是多父 DAG，存在 `fca_lattice.json` + `concept_index/concept_edge`。
4. **要素是合法状态**：无 facets / `gaze=none` 的记忆不入格、不注入，但不删数据。
5. **不静默降级**：降级必须显式标记 + 落审计。
6. **前端零业务逻辑**：检索/分类/注入决策只在后端。
7. **依赖方向**：`core` 不得 import `store/server/harness/classification`（用测试守护）。

## 文档

| 文件 | 作用 |
|---|---|
| `docs/README.md` | 入口：地图、决策台账、未决问题、术语 |
| `docs/架构设计.md` | 总体架构（后端 / 前端适配层 / DSH / 数据流 / 测试） |
| `docs/FCA分类攻关.md` | 分类器专题：`obs` 契约、有限载体、增量格、命名、A1–A10 验收 |
| `docs/设计变更对照.md` | 相对源设计的逐条差异与理由 |
| `docs/实施状态.md` | 代码清单、测试矩阵、验收对照、未做项 |
| `docs/代码地图.md` | 模块职责、依赖方向、四条数据流 |
| `docs/验收记录.md` | 测试/基准/DSH 全链路实测输出 |
| `docs/实现约定.md` | MCP 分帧、Git 布局、安装合并/回滚、指令骨架、锁与命名 |

改完任何模块，**同步更新对应文档与决策台账**；新增决策用新编号，不改旧编号。

## 常用命令

```powershell
node --test --test-isolation=none "tests/*.test.ts"   # 82 用例（必须 --test-isolation=none）
node scripts/typecheck.mjs                             # 借用本机 tsc/@types/node
node src/cli/index.ts init
node src/cli/index.ts adapt dsh --profile-name web --scope profile --with-hooks --dry-run
node src/cli/index.ts doctor dsh --profile-name web
```

## 不受欢迎的做法

- 先写实现再补设计（本项目已因此返工两次）。
- 用「看起来能用」代替验收判据。
- 把「工程类比」写成「实现了某定理」（例如 `ShouldStop`）。
- 在文档里声称未核验的事实。
