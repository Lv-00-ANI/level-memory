/**
 * 工具 schema 归一化 —— 把"人写的形状"编译成宿主接受的 JSON Schema 子集。
 *
 * ## 为什么需要这一层
 *
 * DSH 的 `ctx.tools.register` 收的是**原始 JSON Schema**，而且只接受一个
 * 封闭子集：
 *
 *   - 根必须是 `type: "object"`
 *   - 允许的关键字只有 `type` / `oneOf` / `properties` / `required` /
 *     `additionalProperties` / `items` / `enum` / `const`（外加 `description`
 *     等纯注解）
 *   - `required` **只能出现在 object 类型上**，且必须是字符串数组
 *
 * 而方便人写的是另一种形状：属性表 + 属性级 `required: true`
 * （DSH 自己的 `defineTool` 吃这种"作者 spec"，再由它编译）。
 *
 * 本模块就是那个编译器。早期版本直接把作者 spec 递给 `register`，于是：
 *
 *   - 属性级 `required: true` → `JsonSchemaError: schema.properties.hits.required
 *     is not supported on type "string"`（B2）
 *   - `parameters` 是属性表、没有 `type: "object"` → 宿主把整个会话请求判为
 *     `INVALID_REQUEST`，**连普通对话都发不出去**（B3）
 *
 * B3 的严重性值得单独讲：一个插件的工具 schema 写错，代价不是"这个工具不可用"，
 * 而是**该会话的每一次模型请求都被拒绝**。所以本模块在注册前**本地校验**，
 * 不合格的工具**不注册**——宁可少一个工具，也不能让整个会话失联。
 *
 * ## 为什么不直接 import defineTool
 *
 * `@deepseek-ai/dsh-tools` 是框架包。用 `link:` 安装时它不在 profile 的
 * `node_modules` 里（框架包都在 `app.asar` 内），硬 import 会让整个插件
 * 加载失败。所以这里自带一份编译器，保持零框架依赖。
 *
 * @module
 */

/** 宿主允许的关键字（与 dsh-tools 的 SCHEMA_KEYWORDS 对齐）。 */
export const ALLOWED_KEYWORDS = Object.freeze([
  'type',
  'oneOf',
  'properties',
  'required',
  'additionalProperties',
  'items',
  'enum',
  'const',
])

/** 纯注解关键字：不参与校验，原样透传。 */
export const ANNOTATION_KEYWORDS = Object.freeze(['description', 'title', 'default', 'examples'])

/** 宿主支持的 JSON 类型闭集。 */
export const SCHEMA_TYPES = Object.freeze([
  'object',
  'array',
  'string',
  'number',
  'integer',
  'boolean',
  'null',
])

/**
 * 判断是否为普通对象（排除数组、null、类实例）。
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isPlainRecord(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  try {
    const proto = Object.getPrototypeOf(value)
    return proto === null || Object.getPrototypeOf(proto) === null
  } catch {
    return false
  }
}

/**
 * 归一化一个 schema 节点。
 *
 * 做三件事：
 *   1. 只保留宿主允许的关键字（多余字段会让宿主报 `unsupported keyword`）
 *   2. 把属性级的 `required: true` **提升**为父对象的 `required: [...]`
 *   3. 递归处理 `properties` / `items` / `oneOf`
 *
 * @param {unknown} node
 * @param {string} path 出错时用于定位（如 `output.schema.properties.hits`）。
 * @returns {Record<string, unknown>}
 */
export function normalizeSchemaNode(node, path = 'schema') {
  if (!isPlainRecord(node)) {
    throw new TypeError(`${path} must be a plain object describing a JSON schema`)
  }

  // 未知关键字**显式拒绝**，不静默丢弃。
  //
  // 这个选择是刻意的：把 `require: true`（少个 d）静默丢掉，工具就会接受
  // 本不该接受的参数——错误从"注册时崩"变成"运行时静默接受错参数"，后者
  // 难查得多。宿主本来也会拒，晚拒不如早拒，而且这里的报错能点名路径。
  /** @type {string[]} */
  const unknown = []
  for (const key of Object.keys(node)) {
    if (ALLOWED_KEYWORDS.includes(key) || ANNOTATION_KEYWORDS.includes(key)) continue
    if (key === 'required' && typeof node.required === 'boolean') continue // 属性级标记，下面会消费
    unknown.push(key)
  }
  if (unknown.length > 0) {
    throw new TypeError(`${path} uses keyword(s) the host does not support: ${unknown.join(', ')}`)
  }

  /** @type {Record<string, unknown>} */
  const out = {}

  // 注解原样透传。
  for (const key of ANNOTATION_KEYWORDS) {
    if (node[key] !== undefined) out[key] = node[key]
  }

  if (node.type !== undefined) {
    if (typeof node.type !== 'string' || !SCHEMA_TYPES.includes(node.type)) {
      throw new TypeError(`${path}.type must be one of ${SCHEMA_TYPES.join(', ')}; got ${JSON.stringify(node.type)}`)
    }
    out.type = node.type
  }

  if (node.enum !== undefined) {
    if (!Array.isArray(node.enum) || node.enum.length === 0) {
      throw new TypeError(`${path}.enum must be a non-empty array`)
    }
    out.enum = [...node.enum]
  }

  if (node.const !== undefined) out.const = node.const

  if (node.additionalProperties !== undefined) {
    if (typeof node.additionalProperties !== 'boolean') {
      throw new TypeError(`${path}.additionalProperties must be a boolean (the host subset rejects nested schema maps)`)
    }
    out.additionalProperties = node.additionalProperties
  }

  if (node.oneOf !== undefined) {
    if (!Array.isArray(node.oneOf) || node.oneOf.length === 0) {
      throw new TypeError(`${path}.oneOf must be a non-empty array`)
    }
    out.oneOf = node.oneOf.map((child, index) => normalizeSchemaNode(child, `${path}.oneOf[${index}]`))
  }

  if (node.items !== undefined) {
    out.items = normalizeSchemaNode(node.items, `${path}.items`)
  }

  if (node.properties !== undefined) {
    if (!isPlainRecord(node.properties)) {
      throw new TypeError(`${path}.properties must be an object of schemas`)
    }
    /** @type {Record<string, unknown>} */
    const properties = {}
    /** @type {string[]} */
    const required = []

    // 显式声明的对象级 required（数组形式）优先保留。
    if (Array.isArray(node.required)) {
      for (const name of node.required) {
        if (typeof name === 'string') required.push(name)
      }
    }

    for (const [name, spec] of Object.entries(node.properties)) {
      if (!isPlainRecord(spec)) {
        throw new TypeError(`${path}.properties.${name} must be a schema object`)
      }
      properties[name] = normalizeSchemaNode(spec, `${path}.properties.${name}`)
      // 属性级 `required: true` → 提升到父对象。**这是 B2 的修法**：
      // `required` 出现在 `type: "string"` 上会被宿主拒绝。
      if (spec.required === true && !required.includes(name)) required.push(name)
    }

    out.properties = properties
    if (required.length > 0) out.required = required
  }

  // `required` 只允许出现在 object 上。属性级的布尔形态已在上面消费掉，
  // 这里若还残留（例如非 object 节点上写了数组 required），直接丢弃而不是
  // 让宿主在注册时抛错。
  if (out.required === undefined && node.required !== undefined && !Array.isArray(node.required) && isPlainRecord(out.properties)) {
    // 理论上走不到：上面已经把布尔形态转成数组。保留分支是为了"不静默"。
    throw new TypeError(`${path}.required must be an array of property names on an object schema`)
  }

  if (out.type === undefined && out.oneOf === undefined && out.properties === undefined && out.enum === undefined && out.const === undefined) {
    throw new TypeError(`${path} declares no type, oneOf, properties, enum or const; the host cannot validate it`)
  }

  return out
}

/**
 * 把"属性表"形状的 parameters 编译成对象根 JSON Schema。
 *
 * 输入是我们源码里写的那种好读的形状：
 *
 * ```js
 * { query: { type: 'string', required: true, description: '...' } }
 * ```
 *
 * 输出是宿主接受的形式：
 *
 * ```js
 * { type: 'object', properties: { query: { type: 'string', description: '...' } }, required: ['query'] }
 * ```
 *
 * @param {unknown} spec
 * @returns {Record<string, unknown>}
 */
export function compileParameters(spec) {
  if (spec === undefined || spec === null) {
    // 无参数工具：显式给一个空对象根，而不是省略（省略时宿主拿到 type=null）。
    return { type: 'object', properties: {}, additionalProperties: false }
  }
  if (!isPlainRecord(spec)) {
    throw new TypeError('tool parameters must be a property map')
  }
  // 已经是对象根形状（有人直接写了 { type:'object', properties }）时，
  // 走通用归一化，避免二次包裹。
  if (spec.type === 'object' && spec.properties !== undefined) {
    return normalizeSchemaNode(spec, 'parameters')
  }
  return normalizeSchemaNode({ type: 'object', properties: spec }, 'parameters')
}

/**
 * 校验一个已归一的 schema 是否落在宿主接受的子集内。
 *
 * 这是**本地**版本，故意重复宿主的规则：注册前自己先判，比等宿主抛错好——
 * 宿主抛错时整个会话可能已经发出去了（B3 就是这么炸的）。
 *
 * @param {unknown} schema
 * @param {string} [path]
 * @returns {string[]} 违规描述；空数组 = 合格。
 */
export function validateSchemaSubset(schema, path = 'schema') {
  /** @type {string[]} */
  const violations = []

  /**
   * @param {unknown} node
   * @param {string} at
   */
  const walk = (node, at) => {
    if (!isPlainRecord(node)) {
      violations.push(`${at} must be an object`)
      return
    }
    for (const key of Object.keys(node)) {
      if (ALLOWED_KEYWORDS.includes(key) || ANNOTATION_KEYWORDS.includes(key)) continue
      violations.push(`${at}.${key} is not in the host's supported keyword set`)
    }
    const type = node.type
    if (type !== undefined) {
      if (typeof type !== 'string' || !SCHEMA_TYPES.includes(type)) {
        violations.push(`${at}.type must be one of ${SCHEMA_TYPES.join(', ')}`)
      }
    }
    // `required` 只能在 object 上，且必须是字符串数组。
    if (node.required !== undefined) {
      if (type !== 'object') {
        violations.push(`${at}.required is not supported on type ${JSON.stringify(type)}`)
      } else if (!Array.isArray(node.required) || node.required.some((name) => typeof name !== 'string')) {
        violations.push(`${at}.required must be an array of property names`)
      }
    }
    if (node.properties !== undefined) {
      if (!isPlainRecord(node.properties)) {
        violations.push(`${at}.properties must be an object of schemas`)
      } else {
        for (const [name, child] of Object.entries(node.properties)) {
          walk(child, `${at}.properties.${name}`)
        }
      }
    }
    if (node.items !== undefined) walk(node.items, `${at}.items`)
    if (node.oneOf !== undefined) {
      if (!Array.isArray(node.oneOf) || node.oneOf.length === 0) {
        violations.push(`${at}.oneOf must be a non-empty array`)
      } else {
        node.oneOf.forEach((child, index) => walk(child, `${at}.oneOf[${index}]`))
      }
    }
  }

  walk(schema, path)
  return violations
}

/**
 * 准备一个可注册的工具定义。
 *
 * 编译 + 本地校验。任一步失败都抛错，由调用方决定"跳过这个工具"。
 *
 * @param {object} definition 源码里写的工具定义。
 * @returns {object} 可直接交给 `ctx.tools.register` 的定义。
 */
export function prepareToolDefinition(definition) {
  if (!isPlainRecord(definition)) throw new TypeError('tool definition must be an object')
  const name = typeof definition.name === 'string' ? definition.name : '(unnamed)'

  const parameters = compileParameters(definition.parameters)
  const parameterViolations = validateSchemaSubset(parameters, `${name}.parameters`)
  if (parameterViolations.length > 0) {
    throw new TypeError(`tool "${name}" has an unsupported parameter schema: ${parameterViolations.join('; ')}`)
  }
  if (parameters.type !== 'object') {
    throw new TypeError(`tool "${name}" parameters must have an object root`)
  }

  /** @type {Record<string, unknown> | null} */
  let outputSchema = null
  if (isPlainRecord(definition.output) && definition.output.schema !== undefined) {
    outputSchema = normalizeSchemaNode(definition.output.schema, `${name}.output.schema`)
    const outputViolations = validateSchemaSubset(outputSchema, `${name}.output.schema`)
    if (outputViolations.length > 0) {
      throw new TypeError(`tool "${name}" has an unsupported output schema: ${outputViolations.join('; ')}`)
    }
    if (outputSchema.type !== 'object') {
      throw new TypeError(`tool "${name}" output schema must have an object root`)
    }
  }

  return {
    ...definition,
    parameters,
    ...(outputSchema === null ? {} : { output: { ...definition.output, schema: outputSchema } }),
  }
}
