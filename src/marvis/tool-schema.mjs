// tool schema 兼容 —— Marvis 的严格校验
//
// 实测（DSH 真实请求，57 个工具）：只要有一个 `function.parameters` 缺少顶层
// `type: "object"`，`/v1/chat/completions` 就返回
//   `{"code":3000101,"msg":"invalid parameter"}`
// 而 OpenAI 兼容端通常容忍省略 type。补上 type 后，`additionalProperties:false`、
// 57 个工具、reasoning_effort、流式全部通过（实测 200）。
//
// 第二类 3000101（2026-12-07 实测，BaoCut 133 工具）：工具的 JSON-Schema `pattern`
// 里用了 Unicode 属性转义 `\p{Ll}` / `\P{…}`，`main-auto`（deepseek-v4-1-flash-261017）
// 直接 400 invalid parameter。把 pattern 换成 ASCII 正则或删掉即 200；同一个工具发给
// `-antidowngrade`（deepseek-v4-pro-external）/ `hy3` / workbuddy 也都是 200。
// pattern 只是给模型和客户端的提示，不参与真正校验，删掉比让整轮请求失败划算。
//
// 第三类 3000101（2026-12-12 实测，zcode 约 44 个工具）：清洗只覆盖 `properties`
// 等常见容器，藏在 `$defs` 里的 `\p{…}` pattern 会原样发给上游，同样整轮 400。
// 递归必须覆盖所有能装 schema 的关键字：`$defs` / `definitions` / `dependentSchemas`
// 是「名字 → schema」映射，`contains` / `propertyNames` / `unevaluatedProperties` /
// `unevaluatedItems` 是单个 schema。
//
// 只补缺失的 `type`、只删上游不认的 `pattern`，不动 `properties` / `required` /
// `additionalProperties` 与其余正则。

/** Unicode 属性转义：Marvis 的部分上游（main-auto）不认 */
const UNSUPPORTED_PATTERN = /\\[pP]\{/

/**
 * 递归补齐对象 schema 的 `type: "object"`，并删掉含 `\p{…}` / `\P{…}` 的 `pattern`。
 *
 * @param {any} schema
 * @returns {any} 原对象（没有改动时）或新对象
 */
export function withObjectType(schema) {
  if (!schema || typeof schema !== "object") return schema
  if (Array.isArray(schema)) {
    let changed = false
    const out = schema.map((x) => {
      const y = withObjectType(x)
      if (y !== x) changed = true
      return y
    })
    return changed ? out : schema
  }

  let changed = false
  /** @type {Record<string, any>} */
  const out = { ...schema }
  if (typeof out.pattern === "string" && UNSUPPORTED_PATTERN.test(out.pattern)) {
    delete out.pattern
    changed = true
  }
  if (out.properties && typeof out.properties === "object" && !out.type) {
    out.type = "object"
    changed = true
  }

  // 「名字 → schema」的映射：逐个值递归。`$defs` / `definitions` /
  // `dependentSchemas` 里的对象同样可能缺 `type` 或带 `\p{…}` pattern。
  for (const key of ["properties", "patternProperties", "$defs", "definitions", "dependentSchemas"]) {
    const map = out[key]
    if (!map || typeof map !== "object" || Array.isArray(map)) continue
    /** @type {Record<string, any>} */
    const next = {}
    let mapChanged = false
    for (const [name, child] of Object.entries(map)) {
      const y = withObjectType(child)
      next[name] = y
      if (y !== child) mapChanged = true
    }
    if (mapChanged) {
      out[key] = next
      changed = true
    }
  }

  // 单个 schema 的关键字：`items` 在 draft-04 是数组，交给上面的数组分支。
  for (const key of [
    "items",
    "additionalProperties",
    "not",
    "if",
    "then",
    "else",
    "contains",
    "propertyNames",
    "unevaluatedProperties",
    "unevaluatedItems",
  ]) {
    if (out[key] && typeof out[key] === "object") {
      const y = withObjectType(out[key])
      if (y !== out[key]) {
        out[key] = y
        changed = true
      }
    }
  }

  for (const key of ["anyOf", "oneOf", "allOf", "prefixItems"]) {
    if (Array.isArray(out[key])) {
      const y = withObjectType(out[key])
      if (y !== out[key]) {
        out[key] = y
        changed = true
      }
    }
  }

  return changed ? out : schema
}

/**
 * 按协议补齐 tools 数组里每个工具的 schema：
 *
 *   chat       `{ type:"function", function:{ parameters } }`
 *   responses  `{ type:"function", name, parameters }`（平铺）
 *   anthropic  `{ name, description, input_schema }`
 *
 * magpie 折协议的方式不止一种（issue #62），三处都认。
 * 没有改动时返回原数组，方便调用方判断要不要重写 body。
 *
 * @param {any} tools
 * @returns {any}
 */
export function normalizeTools(tools) {
  if (!Array.isArray(tools)) return tools
  let changed = false
  const out = tools.map((tool) => {
    if (!tool || typeof tool !== "object") return tool

    const fn = tool.function
    if (fn && typeof fn === "object" && fn.parameters) {
      const params = withObjectType(fn.parameters)
      if (params === fn.parameters) return tool
      changed = true
      return { ...tool, function: { ...fn, parameters: params } }
    }

    if (tool.input_schema && typeof tool.input_schema === "object") {
      const schema = withObjectType(tool.input_schema)
      if (schema === tool.input_schema) return tool
      changed = true
      return { ...tool, input_schema: schema }
    }

    if (tool.parameters && typeof tool.parameters === "object") {
      const params = withObjectType(tool.parameters)
      if (params === tool.parameters) return tool
      changed = true
      return { ...tool, parameters: params }
    }

    return tool
  })
  return changed ? out : tools
}
