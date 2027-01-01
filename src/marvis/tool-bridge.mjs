// 2027-01-01 起上游拒绝任何非空 `tools` 字段（1 个工具也 4100406）。
// 这里把工具调用改走文本桥接：
//   · 删除 tools / tool_choice / functions 等原生工具字段
//   · 工具定义 + 调用协议写进最后一条 user 消息
//   · 历史里的 assistant.tool_calls 摊平成 <tool_call> 文本；role: "tool" 变 user
//   · 响应里的 <tool_call> 块还原成标准 OpenAI tool_calls（非流式 + 流式）
//
// shortcut: 走桥接的流式请求会把整条 SSE 读完再重发（不保首字延迟）；若首字延迟成为问题再改增量解析。

import { randomUUID } from "node:crypto"

const PROMPT_START = "【以下是系统追加的工具调用协议，不是工具结果，也不是对话内容】"
const PROMPT_END = "【工具调用协议结束】"
const PROMPT_BLOCK_RE = /【以下是系统追加的工具调用协议，不是工具结果，也不是对话内容】[\s\S]*?【工具调用协议结束】\n*/g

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

/** 构造写进最后一条 user 消息的协议文本 */
export function buildToolBridgePrompt(tools) {
  const lines = [
    PROMPT_START,
    "【工具调用协议】",
    "本次对话没有原生工具接口。需要调用工具时，请在回复的最开头输出一个或多个 <tool_call> 块，每个块内是一个合法 JSON：",
    '<tool_call>{"name": "工具名", "arguments": {参数对象}}</tool_call>',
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
 *   · 把协议注入最后一条 user 消息
 */
function bridgeMessageList(messages, prompt, blockType = "text") {
  if (!Array.isArray(messages)) return messages
  let changed = false
  let out = messages

  const stripped = out.map((m) => {
    if (!m || typeof m !== "object" || m.content === undefined) return m
    const content = stripPromptContent(m.content)
    if (content === m.content) return m
    changed = true
    return { ...m, content }
  })
  out = stripped

  const flattened = out.map((m) => {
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
  out = flattened

  if (prompt) {
    let idx = -1
    for (let i = out.length - 1; i >= 0; i -= 1) {
      if (out[i] && out[i].role === "user") {
        idx = i
        break
      }
    }
    if (idx >= 0) {
      const msg = out[idx]
      const content = appendText(msg.content, prompt, blockType)
      out = out.map((m, i) => (i === idx ? { ...msg, content } : m))
    } else {
      out = [...out, { role: "user", content: prompt }]
    }
    changed = true
  }
  return changed ? out : messages
}

function hasToolHistory(messages) {
  return Array.isArray(messages) && messages.some((m) => m && (Array.isArray(m.tool_calls) || m.function_call || m.role === "tool" || m.role === "function"))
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

  if (tools.length === 0) {
    // 没有声明工具，但历史里可能残留 tool_calls / role: tool —— 上游同样可能拒，顺手摊平
    if (hasToolHistory(list)) {
      const next = bridgeMessageList(list, "", shape === "responses" ? "input_text" : "text")
      if (next !== list) return { json: { ...json, [messagesKey]: next }, tools, bridged: false }
    }
    return { json, tools, bridged: false }
  }

  const prompt = buildToolBridgePrompt(tools)
  let out = json
  if (shape === "responses" && typeof out.input === "string") {
    out = { ...out, input: `${out.input}\n\n${prompt}` }
  } else if (Array.isArray(list)) {
    const next = bridgeMessageList(list, prompt, shape === "responses" ? "input_text" : "text")
    if (next !== list) out = { ...out, [messagesKey]: next }
  } else if (shape === "chat") {
    out = { ...out, messages: [{ role: "user", content: prompt }] }
  } else if (shape === "responses") {
    out = { ...out, input: prompt }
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
  return { json: out, tools, bridged: shape === "chat" }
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

/** 从 openBrace 处的 { 开始找配对的 }，跳过字符串字面量 */
function findJsonObjectEnd(src, openBrace) {
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = openBrace; i < src.length; i += 1) {
    const ch = src[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === "\\") escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') inString = true
    else if (ch === "{") depth += 1
    else if (ch === "}") {
      depth -= 1
      if (depth === 0) return i
    }
  }
  return -1
}

function parseCallPayload(inner) {
  let obj
  try {
    obj = parseJsonLoose(String(inner).trim())
  } catch {
    return null
  }
  if (!obj || typeof obj !== "object") return null
  const fn = obj.function && typeof obj.function === "object" ? obj.function : obj
  const name = String(fn.name ?? "").trim()
  if (!name) return null
  let args = fn.arguments ?? fn.parameters ?? fn.input ?? {}
  if (typeof args === "string") {
    let argsStr = args.trim() || "{}"
    try {
      argsStr = JSON.stringify(parseJsonLoose(argsStr))
    } catch {
      try {
        argsStr = JSON.stringify(JSON.parse(argsStr))
      } catch {
        /* 保留原字符串 */
      }
    }
    return { name, arguments: argsStr }
  }
  try {
    return { name, arguments: JSON.stringify(args ?? {}) }
  } catch {
    return { name, arguments: "{}" }
  }
}

function cleanupContent(text) {
  return String(text)
    .replace(/<\/?tool_call>/gi, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
}

/**
 * 从模型正文里解析 `<tool_call>...</tool_call>` 块。
 * 兼容未闭合的 `<tool_call>{...`（括号配对提取）。
 * @param {unknown} input
 * @returns {{ content: string, calls: { name: string, arguments: string }[] }}
 */
export function parseBridgedToolCalls(input) {
  if (typeof input !== "string" || !/<tool_call>/i.test(input)) {
    return { content: typeof input === "string" ? input : "", calls: [] }
  }
  const calls = []
  let content = input.replace(/<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/gi, (_, inner) => {
    const call = parseCallPayload(inner)
    if (call) calls.push(call)
    return ""
  })

  // 未闭合块：<tool_call>{"name":…（没有 </tool_call>）
  for (;;) {
    const idx = content.search(/<tool_call>/i)
    if (idx < 0) break
    const after = content.slice(idx)
    const openEnd = after.indexOf(">")
    if (openEnd < 0) break
    const rest = after.slice(openEnd + 1)
    const brace = rest.indexOf("{")
    if (brace < 0) break
    const end = findJsonObjectEnd(rest, brace)
    if (end < 0) break
    const call = parseCallPayload(rest.slice(brace, end + 1))
    if (!call) break
    calls.push(call)
    content = content.slice(0, idx) + rest.slice(end + 1)
  }

  return { content: calls.length ? cleanupContent(content) : content, calls }
}

function makeToolCalls(calls) {
  return calls.map((c) => ({
    id: newCallId(),
    type: "function",
    function: { name: c.name, arguments: c.arguments },
  }))
}

/** 把非流式 chat.completion JSON 里的 <tool_call> 块还原成标准 tool_calls（就地改） */
export function applyBridgedToolCalls(json) {
  const choice = json?.choices?.[0]
  const message = choice?.message
  if (!message || typeof message.content !== "string") return false
  const { content, calls } = parseBridgedToolCalls(message.content)
  if (calls.length === 0) return false
  message.content = content || ""
  message.tool_calls = makeToolCalls(calls)
  choice.finish_reason = "tool_calls"
  return true
}

/**
 * 解析 SSE 文本并重打包成标准 OpenAI chat SSE（支持 content / reasoning_content / tool_calls）。
 * @param {string} raw
 * @returns {{ text: string, hasToolCalls: boolean }}
 */
export function rebuildBridgedSse(raw) {
  let content = ""
  let reasoning = ""
  let finish = null
  let usage = null
  let id = null
  let model = null
  let created = null

  for (const line of String(raw).split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue
    const data = line.slice(5).trim()
    if (!data || data === "[DONE]") continue
    let j
    try {
      j = JSON.parse(data)
    } catch {
      continue
    }
    if (j.id) id = id || j.id
    if (j.model) model = model || j.model
    if (typeof j.created === "number") created = created || j.created
    if (j.usage) usage = j.usage
    const ch = j.choices?.[0]
    if (!ch) continue
    if (ch.finish_reason) finish = ch.finish_reason
    const delta = ch.delta || ch.message || {}
    if (typeof delta.content === "string") content += delta.content
    if (typeof delta.reasoning_content === "string") reasoning += delta.reasoning_content
  }

  const { content: cleanContent, calls } = parseBridgedToolCalls(content)
  const chunks = []
  const base = {
    id: id || `chatcmpl-${randomUUID().replace(/-/g, "")}`,
    object: "chat.completion.chunk",
    created: created || Math.floor(Date.now() / 1000),
    model: model || "",
  }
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
  emit({}, calls.length > 0 ? "tool_calls" : finish || "stop", usage ? { usage } : {})
  return {
    text: chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n",
    hasToolCalls: calls.length > 0,
  }
}

/**
 * 消费上游成功响应并做桥接还原。
 * 非流式：按 JSON 改 tool_calls；流式：缓冲整条 SSE 后重发标准 SSE。
 */
export async function transformBridgedResponse(response, isStream) {
  const headers = new Headers(response.headers)
  headers.delete("content-length")
  headers.delete("content-encoding")
  const raw = await response.text()
  const contentType = response.headers.get("content-type") ?? ""

  if (isStream || /event-stream/i.test(contentType)) {
    const rebuilt = /^\s*data:/m.test(raw)
      ? rebuildBridgedSse(raw).text
      : rebuildBridgedSseFromJson(raw)
    headers.set("content-type", "text/event-stream; charset=utf-8")
    return new Response(rebuilt, { status: response.status, headers })
  }

  let json = null
  try {
    json = JSON.parse(raw)
  } catch {
    return new Response(raw, { status: response.status, headers })
  }
  applyBridgedToolCalls(json)
  headers.set("content-type", "application/json; charset=utf-8")
  return new Response(JSON.stringify(json), { status: response.status, headers })
}

function rebuildBridgedSseFromJson(raw) {
  let json = null
  try {
    json = JSON.parse(raw)
  } catch {
    return rebuildBridgedSse(raw)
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
  return rebuildBridgedSse(synthetic).text
}
