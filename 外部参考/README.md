# 外部参考

> **这个目录里的东西几乎全是别人的代码**，只作只读参考，不参与构建、不参与测试、
> 不随仓库分发（整个目录在 `.gitignore` 里被排除）。
>
> 放这里的唯一理由：写这个项目的时候需要"查一眼别人是怎么做的"。
> 需要时重新解包或克隆即可——它们不是本项目的产物。
>
> **唯一的例外是 `设计搜索/`**：那是我们自己写的调研笔记，属于本项目的产物，要入库。

---

## 目录内容

| 目录 | 是什么 | 从哪来 | 体积 | 入库 |
|---|---|---|---|---|
| `dsh-src/` | 解包的 DeepSeek-Harness 0.2.1-rc.3 源码 | 从本机安装的 `resources/app.asar` 解出 | 约 170 MB | ❌ |
| `dsh-src-current/` | 当版本复核时解出的 `dsh-agent-loop/lib/index.js` | 同上，用 `本地脚本/tools/extract-agent-loop.cjs` | 约 0.1 MB | ❌ |
| `ecosystem/` | 生态里的其他 DSH 插件 | 各自的公开仓库克隆 | 约 76 MB | ❌ |
| `设计搜索/` | **我们自己写的**调研笔记：查了哪段外部代码、得出什么结论 | 本项目 | 很小 | ✅ |

### `dsh-src/` —— 为什么要它

本项目的核心判断（"缓存友好"的判据是**段文本逐字节不变**）不是猜的，
是读 DSH 的投影实现得出的：

```
SystemPromptProjection.project   —— 内容变了就 append，没有原地替换通道
RuntimeContextProjection         —— 无条件 append
```

设计文档 §9 引用的行号（`:264` / `:334` / `:1058`）指向的就是这个目录。

### `dsh-src-current/` —— 为什么单独留一份

`dsh-src/` 是 rc.3 的解包副本。而**当前安装的版本可能不同**，
所以复核时又单独解了一份 `dsh-agent-loop`，逐行核对 §9 的结论是否仍然成立。

复核结果记在设计文档 §9.1。

### `ecosystem/` —— 里面是哪些

| 目录 | 包名 | 看它做什么 |
|---|---|---|
| `awesome-deepseek-harness/` | （清单仓库） | 生态全景：有哪些插件、各做什么 |
| `dsh-memento/` | `dsh-memento` | 同类记忆插件的设计取向 |
| `dsh-memory/` | （读取失败） | 同上 |
| `dsh-plugin/` | `@plur-ai/dsh` | 插件开发的样板 |

**这些只是参考，本项目没有复制它们的代码。** 看过之后自己写，
参考点记在设计文档的 ADR 里（如果有影响决策的话）。

---

## 怎么重新获取

### `dsh-src/`

```powershell
# 找到安装目录（注意：目录名含连字符，不要用 -Filter 通配）
$root = (Get-ChildItem -LiteralPath 'C:\Users\xingg\AppData\Local\Programs' -Directory |
         Where-Object { $_.Name -like 'DeepSeek*' }).FullName
# app.asar 就在 $root\resources\app.asar
```

解包脚本见 `本地脚本/tools/extract-agent-loop.cjs`。**注意 asar 头部布局**：

```
offset 0  : uint32 = 4            pickle 头长度
offset 4  : uint32                pickle 第一个字段
offset 8  : uint32                pickle 第二个字段
offset 12 : uint32                header JSON 长度
offset 16 : header JSON 开始      ← 关键：偏移是 16，不是 8
```

按 `[4B 长度][header]` 从偏移 8 读会得到一堆 pickle 内部字段而不是 JSON。
这个坑踩过四次，记在缺陷记录里。

### `ecosystem/`

从各自的公开仓库克隆。仓库地址见各目录下的 `.git/config`（如果还在）。

### `设计搜索/`

**不用重新获取——它是我们自己写的**，跟着仓库走。
它的规矩见 [设计搜索/README.md](设计搜索/README.md) 与 [设计搜索/风格规范.md](设计搜索/风格规范.md)。

---

## 与其它目录的区别

| 目录 | 性质 | 入库 |
|---|---|---|
| `外部参考/`（除 `设计搜索/`） | **别人的代码** | ❌ 整个目录排除 |
| `外部参考/设计搜索/` | **我们自己的调研笔记** | ✅ |
| `本地脚本/` | **我自己写的一次性诊断脚本** | ❌ 排除 |
| `后端设计测试/` | 用户自己放进来的实验材料 | 部分入库（见 `.gitignore`） |
| `00-设计/` | 本项目的设计文档 | ✅ |
| `docs/` | 本项目的用户文档 | ✅ |
| `packages/` | 本项目的代码 | ✅ |

---

## 一句话

**除 `设计搜索/` 之外，这个目录可以随时删掉，删了不影响项目任何功能**——它只是查资料用的。
`设计搜索/` 是自己写的笔记，那是要留的。
