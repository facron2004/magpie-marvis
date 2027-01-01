// 2027-01-01 起上游拒绝任何非空 `tools` 字段（1 个工具也 4100406）。
// 这里把工具调用改走文本桥接：
//   · 删除 tools / tool_choice / functions 等原生工具字段
//   · 工具定义 + 调用协议写进**稳定的 system 前缀**（随官方 system 模板一起被上游前缀缓存）
//   · 历史里的 assistant.tool_calls 摊平成 <tool_call> 文本；role: "tool" 变 user
//   · 响应里的工具调用文本还原成标准 OpenAI tool_calls（非流式 + 流式）
//
// 为什么不把协议写进最后一条 user：这段工具定义约 20k~30k token。写进最后一条 user 后，
// 每一轮它都被剥掉再追加到新的末尾，缓存前缀正好从它之前断开 —— 这段每轮都按未缓存输入计费，
// 长会话的缓存命中被压在 ~75%。放进 system 后它整段固定，第二轮起就走 cache_read。
//
// 模型实际漏出的不只是约定的 `<tool_call>{JSON}</tool_call>`，还有：
//   <tool_call name="read">{"arguments": {…}}
//   <tool_call name="grep"><parameter name="pattern">…</parameter>…</tool_call>
//   <｜｜DSML｜｜ calls>{"name":"pwsh","arguments":{…}}</｜｜DSML｜｜ parameter>…
//   <tool_call name="read"><｜｜DSML｜｜ calls><｜｜DSML｜｜ parameter name="offset" string="false">120</…>
// 以及只有开头标签的残片（`<tool_call name="read">`）。解析器全部兼容：能还原的调用照常执行，
// 只有标签没有参数的残片从正文剥离，正文里不再出现工具调用标记。
//
// 流式：上游的 reasoning_content 分片立即转发 —— DSH 用“首 token 时间 → 消息完成时间”算 TPS，
// 整条 SSE 读完再重发会让所有分片的时间戳挤在结尾，TPS 变成百万级；逐片转发后首 token 时间
// 与上游首字延迟一致，TPS 回到真实值。content 整段缓冲到 finish 再解析（工具调用块可能跨分片、
// 可能没有闭合标签），解析完再把干净正文和 tool_calls 作为尾部增量发出。
//
// 空回复：上游偶尔只回 reasoning_content 就以 stop 结束（实测 DeepSeek V4.1 Flash 1214 via
// Marvis 在长会话里每几十次会出现一次，output tokens == reasoning tokens，没有正文也没有
// tool_calls）。网关会把这种回复判成 “an empty reply (the model answered nothing; try again)”，
// Pi/DSH 收到后整轮直接失败。这里在桥接层自动把同一请求再发几次，把能靠重试恢复的偶发空回复
// 挡在客户端之前 —— 每次重试前已下发的 reasoning 保留，重试的增量接在后面（与网关自己对空回复
// 的原位重试一致），最多 EMPTY_REPLY_RETRIES 次，仍为空才按原样交出。
//
// 过早 length 截断：上游也会在远未用满 max_tokens 时直接以 finish_reason "length" 结束
// （实测 DeepSeek V4.1 Flash 1214 在 35 万上下文下 max_tokens=32000，一次只出 3199，下一次
// 只出 1 个 reasoning token）。这不是真正的输出上限，重发同一请求通常就能恢复；否则 DSH/Pi
// 会显示“已达到输出 token 上限”并把截断当最终回答。completion_tokens 明显小于请求的
// max_tokens 时按过早截断重问一次；真正用满上限（reasoning 吃光预算）仍原样交出。

import { randomUUID } from "node:crypto"

const PROMPT_START = "【以下是系统追加的工具调用协议，不是工具结果，也不是对话内容】"
const PROMPT_END = "【工具调用协议结束】"
const PROMPT_BLOCK_RE = /【以下是系统追加的工具调用协议，不是工具结果，也不是对话内容】[\s\S]*?【工具调用协议结束】\n*/g

/** 空回复（只有 reasoning、没有正文与工具调用）自动重问的次数上限。 */
export const EMPTY_REPLY_RETRIES = 2
/** 过早 length 截断（远未用满 max_tokens 就 finish_reason=length）自动重问的次数上限。 */
export const PREMATURE_LENGTH_RETRIES = 1
/** 两次重问之间的短暂停，给偶发的上游抖动一点恢复时间。 */
const EMPTY_REPLY_RETRY_DELAY_MS = 300

function completionTokensOf(usage) {
  if (!usage || typeof usage !== "object") return undefined
  const n = Number(usage.completion_tokens ?? usage.output_tokens)
  return Number.isFinite(n) ? n : undefined
}

/** 是否远未用满请求的 max_tokens 却以 length 截断（上游抖动，不是真的输出上限）。 */
function isPrematureLengthStop(usage, maxTokens) {
  if (!(maxTokens > 0)) return false
  const completion = completionTokensOf(usage)
  if (completion === undefined) return false
  // 真正撞上限时 completion_tokens 应贴近 max_tokens；留 10%（至少 1024）余量避免误判
  const margin = Math.max(1024, Math.floor(maxTokens * 0.1))
  return completion < maxTokens - margin
}

function newCallId() {
  return `call_${randomUUID().replace(/-/g, "").slice(0, 24)}`
}

function toolName(t) {
  return String(t?.function?.name ?? t?.name ?? "").trim()
}

function toolDescription(t) {
  return String(t?.function?.description ?? t?.description ?? "")
}

function toolParameters(t) {
  const p = t?.function?.parameters ?? t?.parameters ?? t?.input_schema
  return p && typeof p === "object" ? p : { type: "object", properties: {} }
}

/** 构造写进稳定 system 前缀的协议文本 */
export function buildToolBridgePrompt(tools) {
  const lines = [
    PROMPT_START,
    "【工具调用协议】",
    "本次对话没有原生工具接口。需要调用工具时，请在回复中输出一个或多个 <tool_call> 块，每个块内是一个合法 JSON：",
    '<tool_call>{"name": "工具名", "arguments": {参数对象}}</tool_call>',
    "只能使用 <tool_call>{JSON}</tool_call> 这一种格式；不要输出 <tool_call name=...>、<parameter>、DSML 等其它格式，也不要在块外重复工具调用标记；每个调用块都必须用 </tool_call> 闭合。",
    "可用工具（每行一个 JSON）：",
  ]
  for (const t of tools) {
    const def = { name: toolName(t), description: toolDescription(t), parameters: toolParameters(t) }
    if (def.name) lines.push(JSON.stringify(def))
  }
  lines.push(
    "要求：name 必须是上面列出的工具名；arguments 必须是符合对应 parameters 的 JSON 对象；arguments 字符串值里的换行 / 引号 / 反斜杠必须转义成 \\n / \\\" / \\\\；不需要调用工具时直接正常回答，不要输出 <tool_call>；不要自己编造工具结果。",
    PROMPT_END,
  )
  return lines.join("\n")
}

function stripPromptText(text) {
  return typeof text === "string" ? text.replace(PROMPT_BLOCK_RE, "") : text
}

function stripPromptContent(content) {
  if (typeof content === "string") return stripPromptText(content)
  if (!Array.isArray(content)) return content
  let touched = false
  const out = content.map((block) => {
    if (!block || typeof block.text !== "string") return block
    const text = stripPromptText(block.text)
    if (text === block.text) return block
    touched = true
    return { ...block, text }
  })
  return touched ? out : content
}

/** 把一段文本追加到消息 content（字符串或内容块数组） */
function appendText(content, text, blockType = "text") {
  if (typeof content === "string") return content ? `${content}\n\n${text}` : text
  if (Array.isArray(content)) return [...content, { type: blockType, text }]
  if (content == null) return text
  return text
}

function flattenCall(call) {
  const name = toolName(call)
  if (!name) return ""
  let args = call?.function?.arguments ?? call?.arguments ?? {}
  if (typeof args === "string") {
    try {
      args = JSON.parse(args)
    } catch {
      /* 非 JSON 原样保留成字符串 */
    }
  }
  return `<tool_call>${JSON.stringify({ name, arguments: args })}</tool_call>`
}

function flattenAssistantToolCalls(message) {
  const calls = []
  if (Array.isArray(message.tool_calls)) {
    for (const c of message.tool_calls) {
      const block = flattenCall(c)
      if (block) calls.push(block)
    }
  }
  if (message.function_call && typeof message.function_call === "object") {
    const block = flattenCall({ name: message.function_call.name, arguments: message.function_call.arguments })
    if (block) calls.push(block)
  }
  if (calls.length === 0) return message
  const { tool_calls: _tc, function_call: _fc, ...rest } = message
  return { ...rest, content: appendText(rest.content, calls.join("\n")) }
}

function flattenToolMessage(message) {
  const { tool_call_id: _id, ...rest } = message
  let content = rest.content
  if (typeof content === "string") content = `【工具执行结果】\n${content}`
  else if (Array.isArray(content)) content = [{ type: "text", text: "【工具执行结果】" }, ...content]
  else if (content == null) content = "【工具执行结果】"
  return { ...rest, role: "user", content }
}

/**
 * 处理 chat / responses 的 messages 数组：
 *   · 剥掉上一轮可能残留的桥接协议
 *   · 摊平 assistant.tool_calls 与 role: tool 消息
 */
function bridgeMessageList(messages) {
  if (!Array.isArray(messages)) return messages
  let changed = false

  let out = messages.map((m) => {
    if (!m || typeof m !== "object" || m.content === undefined) return m
    const content = stripPromptContent(m.content)
    if (content === m.content) return m
    changed = true
    return { ...m, content }
  })

  out = out.map((m) => {
    if (!m || typeof m !== "object") return m
    if (m.role === "assistant" && (Array.isArray(m.tool_calls) || m.function_call)) {
      changed = true
      return flattenAssistantToolCalls(m)
    }
    if (m.role === "tool" || m.role === "function") {
      changed = true
      return flattenToolMessage(m)
    }
    return m
  })
  return changed ? out : messages
}

function hasToolHistory(messages) {
  return Array.isArray(messages) && messages.some((m) => m && (Array.isArray(m.tool_calls) || m.function_call || m.role === "tool" || m.role === "function"))
}

function systemContentWithPrompt(content, prompt) {
  const strippedRaw = stripPromptContent(content)
  // 剥掉协议时会把追加前的 \n\n 留在尾部；不清理掉的话，幂等重放会每轮多出空行，
  // system 前缀就不再逐字节一致（缓存又会失效）。
  const stripped = typeof strippedRaw === "string"
    ? strippedRaw.replace(/[\s\n]+$/, "")
    : Array.isArray(strippedRaw)
      ? strippedRaw.filter((block) => !(block && block.type === "text" && typeof block.text === "string" && block.text.trim() === ""))
      : strippedRaw
  if (typeof stripped === "string") return stripped ? `${stripped}\n\n${prompt}` : prompt
  if (Array.isArray(stripped)) return [...stripped, { type: "text", text: prompt }]
  if (stripped == null) return prompt
  return `${String(stripped)}\n\n${prompt}`
}

/** chat：协议追加到最前面的 system / developer（没有就补一条），不碰最后一条 user */
function injectChatSystemPrompt(json, prompt) {
  const list = Array.isArray(json.messages) ? json.messages.slice() : []
  const idx = list.findIndex((m) => m && typeof m === "object" && (m.role === "system" || m.role === "developer"))
  if (idx < 0) return { ...json, messages: [{ role: "system", content: prompt }, ...list] }
  const msg = list[idx]
  list[idx] = { ...msg, content: systemContentWithPrompt(msg.content, prompt) }
  return { ...json, messages: list }
}

/** anthropic：协议追加到顶层 system（字符串或 text 块数组） */
function injectAnthropicSystemPrompt(json, prompt) {
  const sys = json.system
  if (typeof sys === "string") return { ...json, system: systemContentWithPrompt(sys, prompt) }
  if (Array.isArray(sys)) return { ...json, system: systemContentWithPrompt(sys, prompt) }
  if (sys == null) return { ...json, system: prompt }
  return { ...json, system: systemContentWithPrompt(String(sys), prompt) }
}

/** responses：协议追加到顶层 instructions */
function injectResponsesPrompt(json, prompt) {
  const cur = json.instructions
  if (typeof cur === "string") return { ...json, instructions: systemContentWithPrompt(cur, prompt) }
  if (Array.isArray(cur)) return { ...json, instructions: [...cur, prompt] }
  if (cur == null) return { ...json, instructions: prompt }
  return { ...json, instructions: systemContentWithPrompt(String(cur), prompt) }
}

/**
 * 把当前请求改成文本桥接形态。
 *
 * @param {any} json 请求体（已做 system 前缀注入）
 * @param {"chat"|"anthropic"|"responses"} shape
 * @returns {{ json: any, tools: any[], bridged: boolean }}
 */
export function prepareToolsBridge(json, shape = "chat") {
  if (!json || typeof json !== "object") return { json, tools: [], bridged: false }
  const tools = Array.isArray(json.tools) ? json.tools.filter(Boolean) : []
  const messagesKey = shape === "responses" ? "input" : "messages"
  const list = json[messagesKey]

  if (tools.length === 0 && !hasToolHistory(list)) {
    return { json, tools, bridged: false }
  }

  // 去残留协议 + 摊平历史工具调用；不在这里追加协议
  const messages = bridgeMessageList(list)
  let out = json
  if (messages !== list) out = { ...out, [messagesKey]: messages }

  if (tools.length > 0) {
    const prompt = buildToolBridgePrompt(tools)
    if (shape === "anthropic") out = injectAnthropicSystemPrompt(out, prompt)
    else if (shape === "responses") out = injectResponsesPrompt(out, prompt)
    else out = injectChatSystemPrompt(out, prompt)
  }

  // 删除原生工具字段（上游 2027-01-01 起任何非空 tools 都拒）
  const {
    tools: _tools,
    tool_choice: _choice,
    parallel_tool_calls: _parallel,
    functions: _functions,
    function_call: _functionCall,
    ...rest
  } = out
  out = rest
  return { json: out, tools, bridged: shape === "chat" && tools.length > 0 }
}

// ── 响应解析 ──────────────────────────────────────────────────────

/** 宽松 JSON：转义字符串字面量里的裸换行 / 制表符 */
function parseJsonLoose(text) {
  try {
    return JSON.parse(text)
  } catch {
    /* 继续修 */
  }
  let out = ""
  let inString = false
  let escaped = false
  for (const ch of String(text)) {
    if (inString) {
      if (escaped) {
        out += ch === "\n" ? "n" : ch === "\r" ? "r" : ch === "\t" ? "t" : ch
        escaped = false
      } else if (ch === "\\") {
        out += ch
        escaped = true
      } else if (ch === '"') {
        out += ch
        inString = false
      } else if (ch === "\n") {
        out += "\\n"
      } else if (ch === "\r") {
        out += "\\r"
      } else if (ch === "\t") {
        out += "\\t"
      } else {
        out += ch
      }
    } else {
      if (ch === '"') inString = true
      out += ch
    }
  }
  return JSON.parse(out)
}

/** 从 start 处的 { 或 [ 开始找配对的 } / ]，跳过字符串字面量 */
function findJsonValueEnd(src, start) {
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = start; i < src.length; i += 1) {
    const ch = src[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === "\\") escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') inString = true
    else if (ch === "{" || ch === "[") depth += 1
    else if (ch === "}" || ch === "]") {
      depth -= 1
      if (depth === 0) return i
    }
  }
  return -1
}

function extractJsonValue(text) {
  const idx = String(text).search(/[\[{]/)
  if (idx < 0) return undefined
  const end = findJsonValueEnd(text, idx)
  if (end < 0) return undefined
  try {
    return parseJsonLoose(text.slice(idx, end + 1))
  } catch {
    return undefined
  }
}

function argsString(args) {
  if (typeof args === "string") {
    const trimmed = args.trim()
    if (!trimmed) return "{}"
    try {
      return JSON.stringify(parseJsonLoose(trimmed))
    } catch {
      return args
    }
  }
  try {
    return JSON.stringify(args ?? {})
  } catch {
    return "{}"
  }
}

/**
 * 把 JSON 体（可能带 name 属性、可能是 {name, arguments}、也可能整个对象就是参数）变成标准调用。
 * @param {unknown} obj - 解析出来的 JSON 值
 * @param {string} attrName - <tool_call name="…"> 上的名字
 * @returns {{ name: string, arguments: string }[]}
 */
function callsFromJsonValue(obj, attrName) {
  if (!obj || typeof obj !== "object") return []
  if (Array.isArray(obj)) {
    const looksLikeCallList = obj.some((item) => item && typeof item === "object" && (item.name !== undefined || item.function !== undefined))
    if (attrName && !looksLikeCallList) return [{ name: attrName, arguments: argsString(obj) }]
    const out = []
    for (const item of obj) out.push(...callsFromJsonValue(item, attrName))
    return out
  }
  const envelope = obj.tool_calls ?? obj.calls
  if (Array.isArray(envelope) && obj.name === undefined && obj.function === undefined && obj.arguments === undefined) {
    const out = []
    for (const item of envelope) out.push(...callsFromJsonValue(item, attrName))
    return out
  }
  const fn = obj.function && typeof obj.function === "object" ? obj.function : null
  const name = String(obj.name ?? fn?.name ?? obj.tool ?? attrName ?? "").trim()
  if (!name) return []
  let args
  if (obj.arguments !== undefined) args = obj.arguments
  else if (fn?.arguments !== undefined) args = fn.arguments
  else if (obj.parameters !== undefined) args = obj.parameters
  else if (obj.input !== undefined) args = obj.input
  else if (obj.args !== undefined) args = obj.args
  else if (attrName) args = obj
  else args = {}
  return [{ name, arguments: argsString(args) }]
}

// ── 文本里的工具调用标记 ────────────────────────────────────────────

// DSML 标签用全角竖线：<｜｜DSML｜｜ calls> / </｜｜DSML｜｜ parameter>；
// 有些模型写成半角 <|DSML|calls>，一并兼容。
const DSML = "[｜|]{1,2}\\s*DSML\\s*[｜|]{1,2}"
const TOOL_OPEN_SRC = "<tool_call\\b[^>]*>"
const TOOL_CLOSE_SRC = "<\\/tool_call\\s*>"
const DSML_TAG_SRC = `<\\/?${DSML}[^>]*>`
const DSML_CALLS_CLOSE_SRC = `<\\/${DSML}\\s*calls\\s*>`
const DSML_INVOKE_OPEN_SRC = `<${DSML}\\s*invoke\\b[^>]*>`
const DSML_INVOKE_CLOSE_SRC = `<\\/${DSML}\\s*invoke\\s*>`
const PARAM_OPEN_SRC = `<(?:${DSML}\\s*)?parameter\\b([^>]*)>`
const PARAM_CLOSE_SRC = `<\\/(?:${DSML}\\s*)?\\s*parameter\\s*>`
const MARKER_SRC = `(?:${TOOL_OPEN_SRC}|${DSML_TAG_SRC}|<parameter\\b[^>]*>)`

function regex(source, flags = "i") {
  return new RegExp(source, flags)
}

function attrValue(tag, name) {
  const m = regex(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`).exec(String(tag))
  return m ? m[1] ?? m[2] ?? m[3] ?? "" : ""
}

function dsmlTagName(tag) {
  const m = regex(`^<\\/?${DSML}\\s*([A-Za-z_][\\w-]*)?`).exec(String(tag))
  return (m?.[1] ?? "").toLowerCase()
}

function invokeNameFrom(text) {
  const m = regex(DSML_INVOKE_OPEN_SRC).exec(String(text))
  return m ? attrValue(m[0], "name") : ""
}

function toolParamSchemas(tools) {
  const map = new Map()
  for (const t of Array.isArray(tools) ? tools : []) {
    const name = toolName(t)
    if (!name) continue
    const params = toolParameters(t)
    if (params && typeof params === "object" && params.properties && typeof params.properties === "object") {
      map.set(name, params.properties)
    }
  }
  return map
}

function coerceParamValue(rawValue, attrs, propSchema) {
  let value = String(rawValue).trim()
  if (value === "") return ""
  const propType = Array.isArray(propSchema?.type) ? propSchema.type[0] : propSchema?.type
  const asString = propSchema?.type === "string" || /\bstring\s*=\s*["']?true\b/i.test(attrs)
  if (!asString && /\bstring\s*=\s*["']?false\b/i.test(attrs)) {
    try {
      return JSON.parse(value)
    } catch {
      /* 不是合法 JSON 就按字符串 */
    }
  }
  if (propType === "number" || propType === "integer") {
    if (/^-?\d+(?:\.\d+)?$/.test(value)) return Number(value)
  }
  if (propType === "boolean") {
    if (value === "true" || value === "false") return value === "true"
  }
  if ((propType === "array" || propType === "object") && !asString) {
    try {
      return parseJsonLoose(value)
    } catch {
      /* 按字符串 */
    }
  }
  if (!asString && !propSchema && /^[{[]/.test(value)) {
    try {
      return parseJsonLoose(value)
    } catch {
      /* 按字符串 */
    }
  }
  return value
}

function extractParameters(body, schemaProps) {
  const args = {}
  const openRe = regex(PARAM_OPEN_SRC, "gi")
  let match
  while ((match = openRe.exec(body)) !== null) {
    const attrs = match[1] ?? ""
    const name = attrValue(attrs, "name")
    if (!name) continue
    const contentStart = match.index + match[0].length
    const rest = body.slice(contentStart)
    let cut = rest.length
    const close = regex(PARAM_CLOSE_SRC).exec(rest)
    if (close) cut = Math.min(cut, close.index)
    const nextOpen = regex(PARAM_OPEN_SRC).exec(rest)
    if (nextOpen) cut = Math.min(cut, nextOpen.index)
    const structural = regex(`<\\/(?:${DSML}\\s*)?(?:invoke|calls)\\s*>|<(?:${DSML}\\s*)?invoke\\b[^>]*>`).exec(rest)
    if (structural) cut = Math.min(cut, structural.index)
    let raw = rest.slice(0, cut)
    raw = raw.replace(regex(DSML_TAG_SRC, "gi"), "").replace(/<\/?parameter\b[^>]*>/gi, "")
    args[name] = coerceParamValue(raw, attrs, schemaProps?.[name])
    // 跳过早已经读完的参数值，避免值里出现字面量 <parameter 时被当成下一个参数
    openRe.lastIndex = Math.max(openRe.lastIndex, contentStart + cut)
  }
  return args
}

function parseCallBody(body, attrName, tools) {
  const text = String(body ?? "")
  if (!text.trim()) return []
  const schemas = toolParamSchemas(tools)
  if (regex(PARAM_OPEN_SRC).test(text)) {
    const name = attrName || invokeNameFrom(text)
    if (!name) return []
    const args = extractParameters(text, schemas.get(name))
    if (Object.keys(args).length === 0) return []
    return [{ name, arguments: JSON.stringify(args) }]
  }
  const value = extractJsonValue(text)
  if (value === undefined) return []
  return callsFromJsonValue(value, attrName || invokeNameFrom(text))
}

function stableStringify(value) {
  if (value && typeof value === "object") {
    if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(",")}}`
  }
  return JSON.stringify(value)
}

function callSignature(call) {
  try {
    return `${call.name}\u0000${stableStringify(JSON.parse(call.arguments))}`
  } catch {
    return `${call.name}\u0000${call.arguments}`
  }
}

/** 找 <tool_call …> 的结束位置：优先本块的 </tool_call>，否则到下一个 <tool_call> 或正文结束 */
function findToolCallRegion(input, openEnd) {
  const tail = input.slice(openEnd)
  const close = regex(TOOL_CLOSE_SRC).exec(tail)
  const nextOpen = regex(TOOL_OPEN_SRC).exec(tail)
  const closeAt = close ? openEnd + close.index : -1
  const nextOpenAt = nextOpen ? openEnd + nextOpen.index : -1
  if (closeAt >= 0 && (nextOpenAt < 0 || closeAt < nextOpenAt)) {
    return { bodyEnd: closeAt, end: closeAt + close[0].length }
  }
  if (nextOpenAt >= 0) return { bodyEnd: nextOpenAt, end: nextOpenAt }
  return { bodyEnd: input.length, end: input.length }
}

function findClosingRegion(input, openEnd, closeSrc) {
  const tail = input.slice(openEnd)
  const close = regex(closeSrc).exec(tail)
  const closeAt = close ? openEnd + close.index : -1
  if (closeAt >= 0) {
    return { bodyEnd: closeAt, end: closeAt + close[0].length }
  }
  return { bodyEnd: input.length, end: input.length }
}

function findParameterRegion(input, openEnd) {
  const tail = input.slice(openEnd)
  const close = regex(PARAM_CLOSE_SRC).exec(tail)
  if (close) {
    return {
      bodyEnd: openEnd + close.index,
      end: openEnd + close.index + close[0].length,
    }
  }
  const nextOpen = regex(PARAM_OPEN_SRC).exec(tail)
  const structural = regex(`<\\/(?:${DSML}\\s*)?(?:invoke|calls)\\s*>|<tool_call\\b|<\\/?${DSML}`).exec(tail)
  let cut = tail.length
  if (nextOpen) cut = Math.min(cut, nextOpen.index)
  if (structural) cut = Math.min(cut, structural.index)
  return { bodyEnd: openEnd + cut, end: openEnd + cut }
}

function cleanupContent(text) {
  return String(text)
    .replace(regex(TOOL_CLOSE_SRC, "gi"), "")
    .replace(regex(TOOL_OPEN_SRC, "gi"), "")
    .replace(regex(DSML_TAG_SRC, "gi"), "")
    .replace(regex(PARAM_CLOSE_SRC, "gi"), "")
    .replace(/<\/?parameter\b[^>]*>/gi, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
}

/**
 * 从模型正文里解析工具调用块（约定 JSON / 带 name 属性 / XML parameter / DSML 各种变体）。
 * 只读正文；reasoning_content 不经过这里。
 * @param {unknown} input
 * @param {any[]} [tools] 工具定义，用来按 schema 把 parameter 文本转成数字 / 布尔 / 对象
 * @returns {{ content: string, calls: { name: string, arguments: string }[] }}
 */
export function parseBridgedToolCalls(input, tools = []) {
  if (typeof input !== "string") return { content: typeof input === "string" ? input : "", calls: [] }
  if (!/<tool_call|<\/?parameter|<[｜|]|<\/[｜|]/i.test(input)) return { content: input, calls: [] }

  const calls = []
  const seen = new Set()
  const addCall = (call) => {
    if (!call || !call.name) return
    const key = callSignature(call)
    if (seen.has(key)) return
    seen.add(key)
    calls.push(call)
  }

  let out = ""
  let last = 0
  const markerRe = regex(MARKER_SRC, "gi")
  let match
  while ((match = markerRe.exec(input)) !== null) {
    const start = match.index
    const tag = match[0]
    if (start < last) continue

    let end = start + tag.length
    if (/^<tool_call\b/i.test(tag)) {
      const attrName = attrValue(tag, "name")
      const region = findToolCallRegion(input, end)
      const body = input.slice(end, region.bodyEnd)
      for (const call of parseCallBody(body, attrName, tools)) addCall(call)
      end = region.end
    } else if (/^<\//.test(tag) && regex(`^<\\/${DSML}`, "i").test(tag)) {
      // 结构性的闭合标签（</…DSML…parameter> / invoke / calls）直接丢弃
      end = start + tag.length
    } else if (regex(`^<${DSML}`, "i").test(tag)) {
      const tagName = dsmlTagName(tag)
      if (tagName === "calls") {
        const region = findClosingRegion(input, end, DSML_CALLS_CLOSE_SRC)
        const body = input.slice(end, region.bodyEnd)
        for (const call of parseCallBody(body, "", tools)) addCall(call)
        end = region.end
      } else if (tagName === "invoke") {
        const attrName = attrValue(tag, "name")
        const region = findClosingRegion(input, end, DSML_INVOKE_CLOSE_SRC)
        const body = input.slice(end, region.bodyEnd)
        for (const call of parseCallBody(body, attrName, tools)) addCall(call)
        end = region.end
      } else if (tagName === "parameter") {
        const region = findParameterRegion(input, end)
        end = region.end
      }
      // 其它 DSML 标签按 markup 丢弃
    } else if (/^<parameter\b/i.test(tag)) {
      const region = findParameterRegion(input, end)
      end = region.end
    }

    out += input.slice(last, start)
    last = Math.max(last, end)
    markerRe.lastIndex = last
  }
  out += input.slice(last)

  const content = out === input ? input : cleanupContent(out)
  return { content, calls }
}

function makeToolCalls(calls) {
  return calls.map((c) => ({
    id: newCallId(),
    type: "function",
    function: { name: c.name, arguments: c.arguments },
  }))
}

/** 把非流式 chat.completion JSON 里的工具调用块还原成标准 tool_calls（就地改） */
export function applyBridgedToolCalls(json, tools = []) {
  const choice = json?.choices?.[0]
  const message = choice?.message
  if (!message || typeof message.content !== "string") return false
  const { content, calls } = parseBridgedToolCalls(message.content, tools)
  if (calls.length === 0) return false
  message.content = content || ""
  message.tool_calls = makeToolCalls(calls)
  choice.finish_reason = "tool_calls"
  return true
}

// ── SSE ────────────────────────────────────────────────────────────

function parseSseFrame(frame) {
  const datas = []
  for (const line of String(frame).split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue
    let value = line.slice(5)
    if (value.startsWith(" ")) value = value.slice(1)
    datas.push(value)
  }
  if (datas.length === 0) return []
  if (datas.length === 1) {
    const value = datas[0].trim()
    if (!value) return []
    if (value === "[DONE]") return ["[DONE]"]
    try {
      return [JSON.parse(value)]
    } catch {
      return []
    }
  }
  const joined = datas.join("\n").trim()
  if (joined === "[DONE]") return ["[DONE]"]
  try {
    return [JSON.parse(joined)]
  } catch {
    const out = []
    for (const raw of datas) {
      const value = raw.trim()
      if (!value) continue
      if (value === "[DONE]") {
        out.push("[DONE]")
        continue
      }
      try {
        out.push(JSON.parse(value))
      } catch {
        /* 丢弃解析不了的帧 */
      }
    }
    return out
  }
}

function sseBase(meta) {
  if (!meta.fallbackId) meta.fallbackId = `chatcmpl-${randomUUID().replace(/-/g, "")}`
  return {
    id: meta.id || meta.fallbackId,
    object: "chat.completion.chunk",
    created: meta.created || Math.floor(Date.now() / 1000),
    model: meta.model || "",
  }
}

function absorbUpstreamChunk(meta, value) {
  if (!value || value === "[DONE]" || typeof value !== "object") return
  if (value.id && !meta.id) meta.id = value.id
  if (value.model && !meta.model) meta.model = value.model
  if (typeof value.created === "number" && !meta.created) meta.created = value.created
  if (value.usage) meta.usage = value.usage
  const choice = Array.isArray(value.choices) ? value.choices[0] : null
  if (!choice) return
  if (choice.finish_reason) meta.finish = choice.finish_reason
  const delta = choice.delta || choice.message || {}
  if (typeof delta.content === "string") meta.content += delta.content
  if (typeof delta.reasoning_content === "string") meta.reasoning.push(delta.reasoning_content)
}

/**
 * 解析 SSE 文本并重打包成标准 OpenAI chat SSE（支持 content / reasoning_content / tool_calls）。
 * @param {string} raw
 * @param {any[]} [tools]
 * @returns {{ text: string, hasToolCalls: boolean }}
 */
export function rebuildBridgedSse(raw, tools = []) {
  const meta = { id: null, model: null, created: null, content: "", reasoning: [], finish: null, usage: null }
  for (const frame of String(raw).split(/\r?\n\r?\n/)) {
    for (const value of parseSseFrame(frame)) absorbUpstreamChunk(meta, value)
  }
  const reasoning = meta.reasoning.join("")
  const { content: cleanContent, calls } = parseBridgedToolCalls(meta.content, tools)
  const chunks = []
  const base = sseBase(meta)
  const emit = (delta, finishReason = null, extra = {}) => {
    chunks.push({ ...base, choices: [{ index: 0, delta, finish_reason: finishReason }], ...extra })
  }

  emit({ role: "assistant" })
  if (reasoning) emit({ reasoning_content: reasoning })
  if (cleanContent) emit({ content: cleanContent })
  if (calls.length > 0) {
    emit({
      tool_calls: calls.map((c, index) => ({
        index,
        id: newCallId(),
        type: "function",
        function: { name: c.name, arguments: c.arguments },
      })),
    })
  }
  emit({}, calls.length > 0 ? "tool_calls" : meta.finish || "stop", meta.usage ? { usage: meta.usage } : {})
  return {
    text: chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n",
    hasToolCalls: calls.length > 0,
  }
}

function rebuildBridgedSseFromJson(raw, tools = []) {
  let json = null
  try {
    json = JSON.parse(raw)
  } catch {
    return rebuildBridgedSse(raw, tools).text
  }
  const choice = json?.choices?.[0]
  const msg = choice?.message ?? {}
  const content = typeof msg.content === "string" ? msg.content : ""
  const reasoning = typeof msg.reasoning_content === "string" ? msg.reasoning_content : ""
  // 复用 SSE 解析：把 JSON 模拟成一条 SSE 事件再交给 rebuildBridgedSse
  const synthetic = `data: ${JSON.stringify({
    id: json?.id,
    model: json?.model,
    created: json?.created,
    usage: json?.usage,
    choices: [{ index: 0, finish_reason: choice?.finish_reason ?? "stop", delta: { content, reasoning_content: reasoning } }],
  })}\n\n`
  return rebuildBridgedSse(synthetic, tools).text
}

/**
 * 流式桥接：reasoning_content 逐片转发（保住首 token 时间），content 缓冲到结束时解析
 * 工具调用标记，再把干净正文 + tool_calls + usage 作为尾部增量发出。
 * @param {ReadableStream<Uint8Array>} body
 * @param {any[]} tools
 * @param {(() => Promise<Response>) | null} [retrySource] 上游空回复时重发同一请求；没有它就不重试
 * @returns {ReadableStream<Uint8Array>}
 */
function createBridgedSseStream(body, tools = [], retrySource = null, maxTokens = 0) {
  let reader = body.getReader()
  let decoder = new TextDecoder()
  const encoder = new TextEncoder()
  let mode = null // "sse" | "json"
  let buffer = ""
  let rest = ""
  let sourceDone = false
  let upstreamDone = false
  let cancelled = false
  let attempts = 0
  let cutRetries = 0
  let pendingRetry = false
  const outbox = []
  const meta = { id: null, model: null, created: null, content: "", finish: null, usage: null, roleEmitted: false, ended: false }

  const emit = (obj) => outbox.push(`data: ${JSON.stringify(obj)}\n\n`)
  const emitDelta = (delta, finishReason = null, extra = {}) => {
    emit({ ...sseBase(meta), choices: [{ index: 0, delta, finish_reason: finishReason }], ...extra })
  }
  const ensureRole = () => {
    if (meta.roleEmitted) return
    meta.roleEmitted = true
    emitDelta({ role: "assistant" })
  }

  const finish = (forceFinal = false) => {
    if (meta.ended || pendingRetry) return
    const { content, calls } = parseBridgedToolCalls(meta.content, tools)
    // 空回复：既没有正文也没有工具调用，且不是被长度 / 过滤结束。若还有重试机会就先不结束，
    // 由 pull() 重发同一请求；空回复判定与网关 emptyReplyFailed 对齐。
    const emptyReply = !content && calls.length === 0 && meta.finish !== "length" && meta.finish !== "filter"
    const prematureLength = meta.finish === "length" && isPrematureLengthStop(meta.usage, maxTokens)
    const retryEmpty = emptyReply && attempts < EMPTY_REPLY_RETRIES
    const retryCut = prematureLength && cutRetries < PREMATURE_LENGTH_RETRIES && attempts < EMPTY_REPLY_RETRIES
    if (!forceFinal && retrySource && (retryEmpty || retryCut)) {
      if (retryCut) cutRetries += 1
      pendingRetry = true
      return
    }
    meta.ended = true
    ensureRole()
    if (content) emitDelta({ content })
    if (calls.length > 0) {
      emitDelta({
        tool_calls: calls.map((c, index) => ({
          index,
          id: newCallId(),
          type: "function",
          function: { name: c.name, arguments: c.arguments },
        })),
      })
    }
    emitDelta({}, calls.length > 0 ? "tool_calls" : meta.finish || "stop", meta.usage ? { usage: meta.usage } : {})
    outbox.push("data: [DONE]\n\n")
  }

  const handleEvent = (value) => {
    if (meta.ended || pendingRetry) return
    if (value === "[DONE]") {
      upstreamDone = true
      finish()
      return
    }
    if (!value || typeof value !== "object") return
    if (value.id && !meta.id) meta.id = value.id
    if (value.model && !meta.model) meta.model = value.model
    if (typeof value.created === "number" && !meta.created) meta.created = value.created
    if (value.usage) meta.usage = value.usage
    const choice = Array.isArray(value.choices) ? value.choices[0] : null
    if (!choice) return
    if (choice.finish_reason) meta.finish = choice.finish_reason
    const delta = choice.delta || choice.message || {}
    if (typeof delta.reasoning_content === "string" && delta.reasoning_content.length > 0) {
      ensureRole()
      emitDelta({ reasoning_content: delta.reasoning_content })
    }
    if (typeof delta.content === "string") meta.content += delta.content
  }

  const feedSse = (text) => {
    rest += text
    for (;;) {
      const sep = /\r?\n\r?\n/.exec(rest)
      if (!sep) break
      const frame = rest.slice(0, sep.index)
      rest = rest.slice(sep.index + sep[0].length)
      for (const value of parseSseFrame(frame)) handleEvent(value)
    }
  }

  const consume = (text) => {
    if (!text) return
    if (mode === "sse") {
      feedSse(text)
      return
    }
    if (mode === "json") {
      buffer += text
      return
    }
    buffer += text
    const trimmed = buffer.trimStart()
    if (!trimmed) return
    if (trimmed.startsWith("{")) {
      mode = "json"
      return
    }
    if (/^(?:data|event|id|:)/.test(trimmed) || /\n\s*data:/.test(trimmed) || /\r\n\s*data:/.test(trimmed)) {
      mode = "sse"
      const pending = buffer
      buffer = ""
      feedSse(pending)
    }
  }

  const handleEof = () => {
    if (sourceDone) return
    sourceDone = true
    if (mode === null) {
      mode = /(?:^|\n)\s*data:/.test(buffer) ? "sse" : "json"
    }
    if (mode === "json") {
      const raw = buffer
      buffer = ""
      const text = rebuildBridgedSseFromJson(raw, tools)
      outbox.push(text)
      meta.ended = true
      return
    }
    if (buffer) {
      const pending = buffer
      buffer = ""
      feedSse(pending)
    }
    if (rest.trim()) {
      for (const value of parseSseFrame(rest)) handleEvent(value)
      rest = ""
    }
    finish()
  }

  const openRetry = async () => {
    if (cancelled) return false
    attempts += 1
    try {
      reader.cancel().catch(() => {})
      if (EMPTY_REPLY_RETRY_DELAY_MS > 0) {
        await new Promise((resolve) => setTimeout(resolve, EMPTY_REPLY_RETRY_DELAY_MS))
      }
      if (cancelled) return false
      const next = await retrySource()
      if (!next || !next.ok || !next.body) return false
      reader = next.body.getReader()
      decoder = new TextDecoder()
      mode = null
      buffer = ""
      rest = ""
      sourceDone = false
      upstreamDone = false
      meta.content = ""
      meta.finish = null
      meta.usage = null
      return true
    } catch {
      return false
    }
  }

  return new ReadableStream({
    async pull(controller) {
      try {
        for (;;) {
          while (outbox.length === 0 && !sourceDone && !upstreamDone) {
            const { value, done } = await reader.read()
            if (done) {
              const tail = decoder.decode()
              if (tail) consume(tail)
              handleEof()
              break
            }
            consume(decoder.decode(value, { stream: true }))
          }
          if (outbox.length > 0) {
            controller.enqueue(encoder.encode(outbox.splice(0).join("")))
            return
          }
          if (!sourceDone && !upstreamDone) continue
          if (pendingRetry) {
            pendingRetry = false
            if (await openRetry()) continue
            finish(true)
            if (outbox.length > 0) continue
          }
          if (!sourceDone) {
            sourceDone = true
            reader.cancel().catch(() => {})
          }
          controller.close()
          return
        }
      } catch (error) {
        if (!cancelled) controller.error(error)
      }
    },
    async cancel(reason) {
      cancelled = true
      try {
        await reader.cancel(reason)
      } catch {
        /* 已经关闭 */
      }
    },
  })
}

/**
 * 消费上游成功响应并做桥接还原。
 * 非流式：按 JSON 改 tool_calls；流式：逐片转发 reasoning，结束时还原 tool_calls。
 * @param {Response} response
 * @param {boolean} isStream
 * @param {any[]} [tools]
 * @param {(() => Promise<Response>) | null} [retrySource]
 * @param {number} [maxTokens] 请求里的输出上限，用于判断 length 是否过早截断
 */
export async function transformBridgedResponse(response, isStream, tools = [], retrySource = null, maxTokens = 0) {
  const headers = new Headers(response.headers)
  headers.delete("content-length")
  headers.delete("content-encoding")
  const contentType = response.headers.get("content-type") ?? ""

  if (isStream || /event-stream/i.test(contentType)) {
    headers.set("content-type", "text/event-stream; charset=utf-8")
    if (!response.body) {
      const raw = await response.text()
      return new Response(rebuildBridgedSse(raw, tools).text, { status: response.status, headers })
    }
    return new Response(createBridgedSseStream(response.body, tools, retrySource, maxTokens), { status: response.status, headers })
  }

  const raw = await response.text()
  let json = null
  try {
    json = JSON.parse(raw)
  } catch {
    return new Response(raw, { status: response.status, headers })
  }
  applyBridgedToolCalls(json, tools)
  headers.set("content-type", "application/json; charset=utf-8")
  return new Response(JSON.stringify(json), { status: response.status, headers })
}
