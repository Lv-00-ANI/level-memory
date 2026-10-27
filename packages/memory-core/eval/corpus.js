/**
 * 召回评测题集 —— `recall-zh-24-v0`。
 *
 * ## 为什么要有这个
 *
 * P1 的验收判据是"召回不低于 75%"。**没有可复跑的基线，这个数字无法验证**，
 * 而没有验证的"不低于"只是句口号。
 *
 * 这套题对应实测报告里 `mnemon-recall-zh-24-v0` 的形态：
 * 24 条记忆 / 4 个场景（context / decision / preference / fact）/ 24 道题，
 * 判分标准 = **目标记忆是否排第 1**。
 *
 * ## 设计这套题的三条纪律
 *
 * 1. **题目不能与记忆逐字相同**。词面完全一致时任何关键词系统都会对，
 *    测不出东西。每题都做了改写（同义替换、语序调整、指代）。
 * 2. **每题只有一个正确答案**。多答案会让"排第 1"这个判据失去意义。
 * 3. **覆盖三种词面距离**，并在报告里分组统计：
 *    - `exact`：共享实词（"pnpm" 仍在题里）；
 *    - `paraphrase`：换说法，实词不同但语义相近；
 *    - `mixed`：一半共享。
 *
 * 这样能看出"词面越准越高、越靠语义越低"的实际梯度，而不是一个笼统的均分。
 *
 * ## 与基线的对照
 *
 * 报告里同时跑一个 **2-gram 基线**（同一份 bigram 分词 + 纯 TF 打分、不做
 * BM25 与 RRF）。理由：如果新通道只比 2-gram 高几个百分点，那在 24 题上
 * 不构成显著，应当诚实说出来。
 *
 * @module eval/corpus
 */

/**
 * 评测记忆。
 *
 * @typedef {object} EvalMemory
 * @property {string} id 语料内 id。
 * @property {string} kind 生命周期轴。
 * @property {string} body 正文。
 * @property {string[]} facets 检索分类轴。
 * @property {string} scenario 场景。
 */

/** 24 条记忆，覆盖 4 个场景。 */
export const EVAL_MEMORIES = Object.freeze([
  // ── context：项目背景 / 技术栈 ──
  { id: 'c1', kind: 'fact', facets: ['domain:build', 'tool:pnpm'], scenario: 'context', body: '这个仓库的构建一律使用 pnpm，不要用 npm。' },
  { id: 'c2', kind: 'fact', facets: ['domain:test', 'tool:vitest'], scenario: 'context', body: '单元测试框架是 vitest，配置文件在 vitest.config.ts。' },
  { id: 'c3', kind: 'fact', facets: ['domain:monorepo'], scenario: 'context', body: '这是一个 pnpm workspace 的 monorepo，包放在 packages 目录下。' },
  { id: 'c4', kind: 'fact', facets: ['domain:runtime', 'tool:node'], scenario: 'context', body: '运行时要求 Node 24 以上，因为用到了内置的 node:sqlite。' },
  { id: 'c5', kind: 'fact', facets: ['domain:language'], scenario: 'context', body: '代码是纯 ESM 的 JavaScript，不使用 TypeScript 编译步骤。' },
  { id: 'c6', kind: 'fact', facets: ['domain:ui', 'tool:electron'], scenario: 'context', body: '桌面端外壳是 Electron，主进程代码在 app 目录。' },
  // ── decision：做过的决定 ──
  { id: 'd1', kind: 'decision', facets: ['domain:storage'], scenario: 'decision', body: '决定把 markdown 文件作为存储的真相来源，索引随时可以从文件重建。' },
  { id: 'd2', kind: 'decision', facets: ['domain:index', 'tool:sqlite'], scenario: 'decision', body: '索引层选用 SQLite 的 FTS5 全文检索，不用外部搜索引擎。' },
  { id: 'd3', kind: 'decision', facets: ['domain:cache'], scenario: 'decision', body: '注入内容只追加到上下文尾部，绝不改写已经发出的前缀。' },
  { id: 'd4', kind: 'decision', facets: ['domain:api'], scenario: 'decision', body: '对外只暴露只读接口，写入统一走后端的闸门。' },
  { id: 'd5', kind: 'decision', facets: ['domain:deps'], scenario: 'decision', body: '坚持零运行时第三方依赖，所有工具用 Node 内置模块实现。' },
  { id: 'd6', kind: 'decision', facets: ['domain:i18n'], scenario: 'decision', body: '中文检索采用二元组切分，不使用词典分词。' },
  // ── preference：偏好 ──
  { id: 'p1', kind: 'preference', facets: ['domain:style'], scenario: 'preference', body: '提交信息用中文写，一句话说清改了什么。' },
  { id: 'p2', kind: 'preference', facets: ['domain:style'], scenario: 'preference', body: '注释要写"为什么这么做"，而不是复述代码在做什么。' },
  { id: 'p3', kind: 'preference', facets: ['domain:process'], scenario: 'preference', body: '改动宁可分多次小提交，也不要一次提交一大堆文件。' },
  { id: 'p4', kind: 'preference', facets: ['domain:log'], scenario: 'preference', body: '日志里不要打印用户的完整路径和令牌。' },
  { id: 'p5', kind: 'preference', facets: ['domain:test'], scenario: 'preference', body: '测试失败时先看断言的实际值和期望值，不要直接改断言。' },
  { id: 'p6', kind: 'preference', facets: ['domain:review'], scenario: 'preference', body: '代码评审只看差异，不要顺手重构无关文件。' },
  // ── fact：领域事实 / 坑 ──
  { id: 'f1', kind: 'pitfall', facets: ['domain:git'], scenario: 'fact', body: '在 Windows 上用 execFile 直接调 git 会报找不到文件，因为它是 cmd 包装脚本。' },
  { id: 'f2', kind: 'pitfall', facets: ['domain:cache'], scenario: 'fact', body: '运行时上下文是追加语义，内容变一次就多一条消息，不会替换旧的。' },
  { id: 'f3', kind: 'fact', facets: ['domain:sqlite'], scenario: 'fact', body: '空树的 SHA-1 只是众所周知的值，新仓库里并没有那个对象，要用 mktree 真正写出来。' },
  { id: 'f4', kind: 'pitfall', facets: ['domain:i18n'], scenario: 'fact', body: '正则里的词边界对中文不生效，会导致疑问句判断永远失败。' },
  { id: 'f5', kind: 'fact', facets: ['domain:config'], scenario: 'fact', body: '配置文件热重载大约一秒生效，不需要重启插件。' },
  { id: 'f6', kind: 'pitfall', facets: ['domain:sqlite'], scenario: 'fact', body: 'SQLite 的 ALTER TABLE 不幂等，重复执行会报列已存在，要先检查列是否存在。' },
])

/**
 * 24 道题。
 *
 * 每题注明 `distance`（词面距离）用于分组统计。
 *
 * @typedef {object} EvalQuery
 * @property {string} q 查询文本。
 * @property {string} expect 期望排第 1 的记忆 id。
 * @property {string} scenario 场景。
 * @property {'exact' | 'paraphrase' | 'mixed'} distance 与目标记忆的词面距离。
 */

/** @type {readonly EvalQuery[]} */
export const EVAL_QUERIES = Object.freeze([
  // ── context ──
  { q: '这个项目装依赖要用哪个包管理器？', expect: 'c1', scenario: 'context', distance: 'paraphrase' },
  { q: 'pnpm 和 npm 用哪个', expect: 'c1', scenario: 'context', distance: 'exact' },
  { q: '测试框架是什么', expect: 'c2', scenario: 'context', distance: 'exact' },
  { q: 'vitest 的配置放在哪里', expect: 'c2', scenario: 'context', distance: 'exact' },
  { q: '仓库是 monorepo 吗，包放在哪个目录', expect: 'c3', scenario: 'context', distance: 'mixed' },
  { q: 'Node 版本有什么要求', expect: 'c4', scenario: 'context', distance: 'mixed' },

  // ── decision ──
  { q: '存储的真正数据源是什么', expect: 'd1', scenario: 'decision', distance: 'paraphrase' },
  { q: '为什么选 markdown 存内容', expect: 'd1', scenario: 'decision', distance: 'mixed' },
  { q: '全文检索用的什么方案', expect: 'd2', scenario: 'decision', distance: 'paraphrase' },
  { q: 'FTS5 是怎么定的', expect: 'd2', scenario: 'decision', distance: 'exact' },
  { q: '注入能不能改动已经发出去的内容', expect: 'd3', scenario: 'decision', distance: 'paraphrase' },
  { q: '对外接口是只读还是可写', expect: 'd4', scenario: 'decision', distance: 'mixed' },

  // ── preference ──
  { q: '提交说明应该用什么语言写', expect: 'p1', scenario: 'preference', distance: 'paraphrase' },
  { q: '注释应该怎么写', expect: 'p2', scenario: 'preference', distance: 'paraphrase' },
  { q: '一次提交应该包含多少改动', expect: 'p3', scenario: 'preference', distance: 'paraphrase' },
  { q: '日志里能不能出现密钥', expect: 'p4', scenario: 'preference', distance: 'mixed' },
  { q: '测试挂了先做什么', expect: 'p5', scenario: 'preference', distance: 'mixed' },
  { q: '评审的时候要不要顺手改别的文件', expect: 'p6', scenario: 'preference', distance: 'paraphrase' },

  // ── fact ──
  { q: 'Windows 上调用 git 报错找不到文件怎么办', expect: 'f1', scenario: 'fact', distance: 'mixed' },
  { q: '为什么上下文会越来越多', expect: 'f2', scenario: 'fact', distance: 'paraphrase' },
  { q: '空树对象是不是一定存在', expect: 'f3', scenario: 'fact', distance: 'paraphrase' },
  { q: '中文的正则词边界有什么问题', expect: 'f4', scenario: 'fact', distance: 'mixed' },
  { q: '改完配置要重启插件吗', expect: 'f5', scenario: 'fact', distance: 'paraphrase' },
  { q: 'ALTER TABLE 报列已存在怎么处理', expect: 'f6', scenario: 'fact', distance: 'exact' },
])

/** 题集版本 —— 改了题目就要升，否则历史读数不可比。 */
export const CORPUS_VERSION = 'recall-zh-24-v0'

/** 场景清单。 */
export const SCENARIOS = Object.freeze(['context', 'decision', 'preference', 'fact'])

/** 词面距离清单。 */
export const DISTANCES = Object.freeze(['exact', 'mixed', 'paraphrase'])
