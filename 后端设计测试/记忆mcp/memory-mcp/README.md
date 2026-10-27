# memory-mcp

一个**记忆 MCP 服务**：
- **后端**：纯文本内容 + 每会话 Git 日志 + SQLite 索引 + FCA 分类（时态性层级）+ 缓存感知注入。
- **前端**：声明式 harness profile → 编译器 → 各 harness 的安装产物。首个目标 DSH（T2：MCP 工具 + `UserPromptSubmit` 钩子）。

零运行时依赖：只用 Node 内置模块（`node:sqlite`、`node:crypto`、`node:child_process`…）与 Git CLI。

---

## 快速开始

```powershell
# Node >= 24，Git 在 PATH
node src/cli/index.ts init
node src/cli/index.ts remember "K8s Pod CrashLoopBackOff 先看 kubectl logs --previous" --facets domain:k8s,task:debug,artifact:pod
node src/cli/index.ts recall "crashloop"
node src/cli/index.ts status
```

作为 MCP 服务（stdio）：

```powershell
node src/cli/index.ts serve --stdio
```

默认工作区 `~/.memory-mcp`，可用 `--home` 或 `MEMORY_HOME` 覆盖。

## 接入 DeepSeek Harness

```powershell
node src/cli/index.ts adapt dsh --profile-name web --scope profile --with-hooks
node src/cli/index.ts doctor dsh --profile-name web
```

- `adapt` 生成 `cordis.patch.yml`（+ JSON 权威副本）、`hooks.json`、`instructions.md`、`manifest.json`，写到 `$MEMORY_HOME/harness/dsh/`，并把它合并进 `$DSH_HOME/profiles/<name>/cordis.patch.yml`（先备份；`dsh` 可用时会校验并失败自动回滚）。
- `doctor` 七项检查：profile、落点、manifest 哈希、降级一致性、MCP 握手、钩子冒烟、`dsh --dump-config`。
- 不想动配置：加 `--dry-run`，只打印将写入的内容。

## 工具（11 个）

| 工具 | 作用 |
|---|---|
| `memory_write` | 写入；有 `facets` → 概念，无 → 要素（未分类，合法状态） |
| `memory_read` / `memory_update` / `memory_forget` | 读 / 改（乐观并发）/ 遗忘（保留文件与历史） |
| `memory_gaze` | `up` 归类 / `none` 悬置（退出格，数据不动） |
| `memory_search` | 分类路由 + FTS + 向量 + 精确四通道，RRF 融合 |
| `memory_context` | 按预算编译 S0/S1/槽；带 `cursor` 只取增量；落审计 |
| `memory_lattice` | 概念格导航 / 属性词汇表 |
| `memory_audit` | 注入审计（按 id / since_seq / 最近） |
| `memory_stats` / `memory_session` | 运行时计数 / 会话绑定 |

资源：`memory://stats`、`memory://lattice`、`memory://entry/{id}[@version]`。

## 设计文档

| 文档 | 内容 |
|---|---|
| [`docs/README.md`](docs/README.md) | 入口：文档地图、决策台账、未决问题、术语 |
| [`docs/架构设计.md`](docs/架构设计.md) | 总体架构与数据流 |
| [`docs/FCA分类攻关.md`](docs/FCA分类攻关.md) | 时态性层级 ↔ FCA、`obs` 契约、增量格、验收 A1–A10 |
| [`docs/设计变更对照.md`](docs/设计变更对照.md) | 相对源设计的逐条差异 |
| [`docs/实施状态.md`](docs/实施状态.md) | 代码去留、任务分解、禁止事项 |
| [`docs/实现约定.md`](docs/实现约定.md) | MCP 分帧、Git 布局、安装合并/回滚、指令骨架 |

## 测试

```powershell
node --test --test-isolation=none "tests/**/*.test.ts"
node scripts/typecheck.mjs
```

`--test-isolation=none` 是必要的：默认的进程隔离会 spawn 子进程，在受限沙箱下不可用。

## 边界（本版明确不做）

- 无 HTTP transport（只 stdio）。
- 无历史改写（T3 原生插件才可能），自动注入是**追加**语义。
- 无缓存命中率反推；只保证前缀不漂移。
- 默认向量是本地 feature-hashing（不是语义模型），语义能力来自分类与全文。
