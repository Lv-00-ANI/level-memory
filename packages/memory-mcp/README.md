# @level0000x/memory-mcp

把 [level-memory 统一后端](#)暴露成**独立 MCP 服务**：任何支持 Model Context Protocol 的客户端（DSH、Claude Code、Cursor…）都能用它读写同一批记忆。

## 它和原生插件的关系

| | `@level0000x/dsh-level-memory`（原生插件） | `@level0000x/memory-mcp`（本包） |
|---|---|---|
| 形态 | Cordis 插件，进程内 | MCP 服务，stdio |
| 写 prompt 段 | ✅ P / S0 / S1 / SLOT | ❌ 只有 `initialize.instructions` |
| 看见 usage（缓存观测） | ✅ | ❌ |
| hook 注入 | ✅（框架无此通道，走 prompt 段） | ❌ |
| 自动抽取记忆 | ✅ | ❌ 只能显式 `memory_write` |
| 工具调用 | ✅ | ✅ |
| 数据目录 | 同一个 | 同一个 |

两者**读写同一批记忆**：在 DSH 里说过的"构建用 pnpm"，通过 MCP 连到别的客户端也能查到。

差异集中在 MCP 通道给不了的能力（prompt 段、usage、自动抽取）。这些在 `memory_stats` 与 `memory_context` 的返回里会**如实报告为降级**，不会假装做到了。

## 快速开始

```bash
# 直接跑（stdio MCP 服务）
node bin/server.js

# 看看它会装到哪里
node bin/cli.js adapt dsh --profile web

# 真正写入
node bin/cli.js adapt dsh --profile web --apply

# 自检
node bin/cli.js doctor dsh --profile web

# 卸载（只移除自己的托管块）
node bin/cli.js uninstall dsh --profile web --apply
```

`adapt` 默认是 dry-run，不加 `--apply` 不写任何文件。

## 数据目录

按优先级：

1. `--home <path>`
2. `MEMORY_HOME` 环境变量
3. `$DSH_HOME/storages/dsh-level-memory`
4. `~/.dsh-level-memory`

若旧目录 `storages/dsh-memory` 存在而新目录不存在，会继续用旧目录——避免"记忆消失"。

## 工具（10 个）

| 工具 | 作用 |
|---|---|
| `memory_write` | 写入（需要 `kind`；`facets` 可省略 = 要素） |
| `memory_read` | 按 id 读 |
| `memory_search` | 关键词 + 概念双通道检索 |
| `memory_context` | 按预算编译注入块 |
| `memory_update` | 更新（产生新版本，旧版本文件保留） |
| `memory_forget` | 遗忘（移出检索，**文件与历史保留**） |
| `memory_lattice` | 查看概念格与属性词表 |
| `memory_audit` | 读审计：注入记录、闸门决定 |
| `memory_stats` | 运行状态（诚实报告降级） |
| `memory_session` | 绑定/查看会话 |

资源（只读）：`memory://stats`、`memory://lattice`、`memory://vocabulary`。

## 三条协议约束

1. **stdout 只走协议消息**，诊断一律 stderr。stdout 上多一行非 JSON，客户端解析失败、整个连接报废。
2. **业务错误是 `isError: true` 的工具结果**，不是 JSON-RPC 错误——前者模型能读到原因。
3. **工具表构造后冻结**：动态增删会让 prompt 前缀从第一个变化的 schema token 起失效。

## doctor 九项

| 项 | 查什么 |
|---|---|
| `profile` | profile 合法 |
| `target` | 目标文件含托管块 |
| `entry-file` | **入口脚本真实存在** |
| `manifest` | 清单与产物一致 |
| `degraded` | 做不到的能力被列出 |
| `server-contract` | **对照宿主契约**：`serverName` 合法、instructions 不超字节上限、没有虚报能力 |
| `mcp-handshake` | 进程内握手 + 工具清单非空 |
| `file-parse` | 产物能被真实 YAML 解析（需外部解析器） |
| `dump-config` | 宿主组合树里有它（需外部 CLI） |

`SKIP` 表示"没条件测"，**不等于通过**。

## 开发

```bash
npm test      # 115 项
npm run smoke # 端到端：起服务、真实 JSON-RPC 往返
npm run cli   # 维护 CLI
```

## 许可证

MIT
