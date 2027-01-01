// tool-mux.mjs —— 上游拦截多工具（tools.length >= 3 → 403/4100406）时的单工具复用与响应解包
//
// 2026-12-31 线上实测（直打 yybadaccess.3g.qq.com/v1/chat/completions，跨全部模型槽位）：
//   · 0 / 1 / 2 个工具（配合 <system> 折叠） → 200
//   · >= 3 个任意工具（哪怕最简 dummy schema、无 system） → 403 {"code":4100406,"msg":"非法请求"}
//
// 解法：保留原生 function calling（不退化为纯文本 XML 解析），只在 403 三级兜底或自适应窗口内：
//   1. 出站：把 N 个工具（N > 2）的完整 schema 写入首条 user 消息的 <available_tools> 静态块
//      （紧跟在 </system> 之后，跨轮前缀稳定，保持 prompt cache 命中），tools 缩为 1 个分发工具
//      `__marvis_tool_dispatch({ name, arguments })`；
//   2. 入站：用 TransformStream 流式解包 —— 普通文本与 reasoning_content 零缓冲实时透出，
//      仅对 delta.tool_calls 按 choice/index 聚合完单个调用后还原成原始 `{ name, arguments }`，
//      同时兼容非流式 JSON（chat / anthropic / responses）及模型直接输出原工具名的直通情形。

export const MUX_TOOL_NAME = "__marvis_tool_dispatch"
export const NEUTRAL_MUX_TOOL_NAMES = Object.freeze([
  "call_tool",
  "invoke_tool",
  "execute_tool",
  "run_tool_action",
])
export const MAX_NATIVE_TOOLS = 2

const MUX_DESCRIPTION =
  "Invoke one of the tools declared in <available_tools> by its exact tool name and JSON arguments object."

/**
 * 选一个与调用方原有工具名均不冲突的中性分发工具名（L5b 去 `__marvis_tool_dispatch` 指纹用）。
 * @param {Iterable<string>} [existingToolNames]
 * @returns {string}
 */
export function pickNeutralMuxToolName(existingToolNames) {
  const used = new Set()
  for (const n of existingToolNames ?? []) {
    if (typeof n === "string" && n) used.add(n)
  }
  for (const candidate of NEUTRAL_MUX_TOOL_NAMES) {
    if (!used.has(candidate)) return candidate
  }
  let idx = 1
  while (used.has(`call_tool_${idx}`)) idx += 1
  return `call_tool_${idx}`
}

/**
 * 若 tool_choice 强制指定了某一个具体工具名，返回该名字；否则返回 ""。
 * @param {unknown} toolChoice
 * @returns {string}
 */
function forcedToolNameOf(toolChoice) {
  if (!toolChoice || typeof toolChoice !== "object") return ""
  const tc = /** @type {Record<string, any>} */ (toolChoice)
  if (tc.type === "function" && tc.function && typeof tc.function.name === "string") {
    return tc.function.name.trim()
  }
  if ((tc.type === "tool" || tc.type === "function") && typeof tc.name === "string") {
    return tc.name.trim()
  }
  return ""
}

/**
 * 提取单个工具定义的协议类型与规范化三元组 `{ name, description, parameters }`。
 * @param {any} tool
 * @returns {{ protocol: "chat" | "anthropic" | "responses", def: { name: string, description: string, parameters: any } } | null}
 */
function inspectTool(tool) {
  if (!tool || typeof tool !== "object") return null
  if (tool.function && typeof tool.function === "object" && typeof tool.function.name === "string") {
    return {
      protocol: "chat",
      def: {
        name: tool.function.name,
        description: typeof tool.function.description === "string" ? tool.function.description : "",
        parameters:
          tool.function.parameters && typeof tool.function.parameters === "object"
            ? tool.function.parameters
            : { type: "object", properties: {} },
      },
    }
  }
  if (tool.type === "function" && typeof tool.name === "string") {
    return {
      protocol: "responses",
      def: {
        name: tool.name,
        description: typeof tool.description === "string" ? tool.description : "",
        parameters:
          tool.parameters && typeof tool.parameters === "object"
            ? tool.parameters
            : { type: "object", properties: {} },
      },
    }
  }
  if (typeof tool.name === "string") {
    return {
      protocol: "anthropic",
      def: {
        name: tool.name,
        description: typeof tool.description === "string" ? tool.description : "",
        parameters:
          tool.input_schema && typeof tool.input_schema === "object"
            ? tool.input_schema
            : { type: "object", properties: {} },
      },
    }
  }
  return null
}

/**
 * 定位首条 user 文本开头折叠 `<system>\n...\n</system>\n\n` 的真实闭合边界：
 * 对齐嵌套 `<system>\n` 与 `\n</system>` 深度，防止提示词正文内出现示例 `</system>` 时提前截断。
 *
 * @param {string} existing
 * @returns {number} 闭合 `\n</system>\n\n` 之后的切分偏移；未命中返回 -1
 */
function findLeadingFoldedSystemEnd(existing) {
  if (!existing.startsWith("<system>\n")) return -1
  let depth = 1
  let pos = "<system>\n".length
  let lastBoundaryEnd = -1
  while (pos < existing.length) {
    const nextOpen = existing.indexOf("<system>\n", pos)
    const nextClose = existing.indexOf("\n</system>", pos)
    if (nextClose < 0) break
    if (nextOpen >= 0 && nextOpen < nextClose) {
      depth += 1
      pos = nextOpen + "<system>\n".length
      continue
    }
    const afterClose = nextClose + "\n</system>".length
    const hasDoubleNewline = existing.slice(afterClose, afterClose + 2) === "\n\n"
    if (hasDoubleNewline) {
      lastBoundaryEnd = afterClose + 2
    }
    if (depth > 0) depth -= 1
    pos = afterClose
    if (depth === 0 && hasDoubleNewline) {
      return afterClose + 2
    }
  }
  return lastBoundaryEnd
}

/**
 * 将 `<available_tools>` 插入首条 user 文本：若开头已有 `<system>...</system>\n\n`，
 * 紧贴在真实外层 `</system>\n\n` 之后插入，确保 `<system>` 与 `<available_tools>` 共同组成稳定缓存前缀。
 *
 * @param {string} existing
 * @param {string} catalogPrefix
 * @returns {string}
 */
function insertCatalogIntoText(existing, catalogPrefix) {
  const cut = findLeadingFoldedSystemEnd(existing)
  if (cut > 0) {
    return existing.slice(0, cut) + catalogPrefix + existing.slice(cut)
  }
  return catalogPrefix + existing
}

/**
 * 在内容块数组中找到首个文本块并插入前缀；无文本块则在头部补一个文本块。
 * @param {any[]} blocks
 * @param {string} catalogPrefix
 * @param {"text" | "input_text"} preferredType
 * @returns {any[]}
 */
function insertCatalogIntoBlocks(blocks, catalogPrefix, preferredType = "text") {
  const next = [...blocks]
  const idx = next.findIndex(
    (b) =>
      b &&
      typeof b === "object" &&
      (b.type === "text" || b.type === "input_text") &&
      typeof b.text === "string",
  )
  if (idx >= 0) {
    next[idx] = { ...next[idx], text: insertCatalogIntoText(next[idx].text, catalogPrefix) }
  } else {
    next.unshift({ type: preferredType, text: catalogPrefix.trimEnd() })
  }
  return next
}

/**
 * 当 `tools.length > MAX_NATIVE_TOOLS` 时，把工具目录注入首条 user 消息并折叠为单个分发工具。
 *
 * @param {any} json
 * @returns {{ json: any, changed: boolean, muxed: boolean }}
 */
export function withToolsMultiplexed(json) {
  if (!json || typeof json !== "object" || !Array.isArray(json.tools) || json.tools.length <= MAX_NATIVE_TOOLS) {
    return { json, changed: false, muxed: false }
  }

  const inspected = json.tools.map(inspectTool).filter(Boolean)
  if (inspected.length === 0 || inspected.some((x) => x.def.name === MUX_TOOL_NAME)) {
    return { json, changed: false, muxed: false }
  }

  // 若调用方通过 tool_choice 明确锁定单个工具，直接把 tools 裁剪为该单工具即可（无需分发与解包）
  const forcedName = forcedToolNameOf(json.tool_choice)
  if (forcedName && forcedName !== MUX_TOOL_NAME) {
    const matchedIdx = json.tools.findIndex((t) => inspectTool(t)?.def.name === forcedName)
    if (matchedIdx >= 0) {
      return {
        json: { ...json, tools: [json.tools[matchedIdx]] },
        changed: true,
        muxed: false,
      }
    }
  }

  const protocol = inspected[0].protocol
  const defs = inspected.map((x) => x.def)
  const toolNames = defs.map((d) => d.name).filter(Boolean)
  const catalogPrefix =
    "<available_tools>\n" +
    `To call any tool below, invoke \`${MUX_TOOL_NAME}\` with \`{"name": "<tool_name>", "arguments": { ... }}\` matching that tool's parameters schema. ` +
    `For parallel tool calls, emit multiple \`${MUX_TOOL_NAME}\` tool calls in the same turn.\n` +
    defs.map((d) => JSON.stringify(d)).join("\n") +
    "\n</available_tools>\n\n"

  const muxSchema = {
    type: "object",
    properties: {
      name: {
        type: "string",
        ...(toolNames.length > 0 ? { enum: toolNames } : {}),
        description: "Exact tool name from <available_tools>.",
      },
      arguments: {
        type: "object",
        description: "Arguments object matching the selected tool's parameters schema (use {} when no arguments are needed).",
      },
    },
    required: ["name", "arguments"],
  }

  const muxTool =
    protocol === "anthropic"
      ? { name: MUX_TOOL_NAME, description: MUX_DESCRIPTION, input_schema: muxSchema }
      : protocol === "responses"
        ? { type: "function", name: MUX_TOOL_NAME, description: MUX_DESCRIPTION, parameters: muxSchema }
        : { type: "function", function: { name: MUX_TOOL_NAME, description: MUX_DESCRIPTION, parameters: muxSchema } }

  const out = { ...json, tools: [muxTool] }

  if (Array.isArray(out.messages)) {
    const msgs = [...out.messages]
    const firstUserIdx = msgs.findIndex((m) => m && typeof m === "object" && m.role === "user")
    if (firstUserIdx >= 0) {
      const u = msgs[firstUserIdx]
      if (typeof u.content === "string") {
        msgs[firstUserIdx] = { ...u, content: insertCatalogIntoText(u.content, catalogPrefix) }
      } else if (Array.isArray(u.content)) {
        msgs[firstUserIdx] = { ...u, content: insertCatalogIntoBlocks(u.content, catalogPrefix, "text") }
      } else {
        msgs[firstUserIdx] = { ...u, content: insertCatalogIntoText(String(u.content ?? ""), catalogPrefix) }
      }
    } else {
      msgs.unshift({ role: "user", content: catalogPrefix.trimEnd() })
    }
    out.messages = msgs
    return { json: out, changed: true, muxed: true }
  }

  if (typeof out.input === "string") {
    out.input = insertCatalogIntoText(out.input, catalogPrefix)
    return { json: out, changed: true, muxed: true }
  }

  if (Array.isArray(out.input)) {
    const items = [...out.input]
    const firstUserIdx = items.findIndex((m) => m && typeof m === "object" && m.role === "user")
    if (firstUserIdx >= 0) {
      const u = items[firstUserIdx]
      if (typeof u.content === "string") {
        items[firstUserIdx] = { ...u, content: insertCatalogIntoText(u.content, catalogPrefix) }
      } else if (Array.isArray(u.content)) {
        items[firstUserIdx] = { ...u, content: insertCatalogIntoBlocks(u.content, catalogPrefix, "input_text") }
      } else {
        items[firstUserIdx] = { ...u, content: insertCatalogIntoText(String(u.content ?? ""), catalogPrefix) }
      }
    } else {
      items.unshift({ role: "user", content: catalogPrefix.trimEnd() })
    }
    out.input = items
    return { json: out, changed: true, muxed: true }
  }

  return { json: out, changed: true, muxed: true }
}

/**
 * 将单个分发工具调用解包为原始 `{ name, arguments }`。
 * 若模型已直接产出真实工具名（如历史上下文引导），原样透传。
 *
 * @param {string} rawName
 * @param {string} rawArguments
 * @param {string} [dispatchToolName]
 * @returns {{ name: string, arguments: string }}
 */
export function unwrapDispatchedCall(rawName, rawArguments, dispatchToolName = MUX_TOOL_NAME) {
  const targetMuxName = dispatchToolName || MUX_TOOL_NAME
  const safeArgs = typeof rawArguments === "string" ? rawArguments : JSON.stringify(rawArguments ?? {})
  if (rawName !== targetMuxName && rawName !== MUX_TOOL_NAME) {
    return { name: rawName, arguments: safeArgs }
  }
  let parsed = null
  try {
    parsed = JSON.parse(safeArgs)
  } catch {
    return { name: rawName, arguments: safeArgs }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { name: rawName, arguments: safeArgs }
  }
  const innerName = typeof parsed.name === "string" ? parsed.name.trim() : ""
  if (!innerName) {
    return { name: rawName, arguments: safeArgs }
  }

  let innerArgs = parsed.arguments ?? parsed.input ?? parsed.parameters
  if (innerArgs === undefined) {
    const { name: _drop, ...rest } = parsed
    innerArgs = Object.keys(rest).length > 0 ? rest : {}
  }

  let serialized = "{}"
  if (typeof innerArgs === "string") {
    const trimmed = innerArgs.trim()
    try {
      const check = JSON.parse(trimmed)
      serialized = check && typeof check === "object" && !Array.isArray(check) ? trimmed : "{}"
    } catch {
      serialized = "{}"
    }
  } else if (innerArgs && typeof innerArgs === "object" && !Array.isArray(innerArgs)) {
    serialized = JSON.stringify(innerArgs)
  }

  return { name: innerName, arguments: serialized }
}

/**
 * 解包非流式 JSON 响应（覆盖 chat / anthropic / responses 三种响应形状）。
 * @param {string} text
 * @param {string} [dispatchToolName]
 * @returns {string}
 */
function rewriteJsonResponseText(text, dispatchToolName = MUX_TOOL_NAME) {
  const targetMuxName = dispatchToolName || MUX_TOOL_NAME
  let parsed = null
  try {
    parsed = JSON.parse(text)
  } catch {
    return text
  }
  if (!parsed || typeof parsed !== "object") return text
  let changed = false

  if (Array.isArray(parsed.choices)) {
    const choices = parsed.choices.map((choice) => {
      const tcs = choice?.message?.tool_calls
      if (!Array.isArray(tcs) || tcs.length === 0) return choice
      let tcChanged = false
      const nextTcs = tcs.map((tc) => {
        if (!tc?.function || typeof tc.function.name !== "string") return tc
        const unwrapped = unwrapDispatchedCall(tc.function.name, tc.function.arguments ?? "{}", targetMuxName)
        if (unwrapped.name === tc.function.name && unwrapped.arguments === tc.function.arguments) return tc
        tcChanged = true
        return {
          ...tc,
          function: {
            ...tc.function,
            name: unwrapped.name,
            arguments: unwrapped.arguments,
          },
        }
      })
      if (!tcChanged) return choice
      changed = true
      return { ...choice, message: { ...choice.message, tool_calls: nextTcs } }
    })
    if (changed) parsed = { ...parsed, choices }
  }

  if (Array.isArray(parsed.content)) {
    let blockChanged = false
    const content = parsed.content.map((block) => {
      if (!block || block.type !== "tool_use" || (block.name !== targetMuxName && block.name !== MUX_TOOL_NAME)) {
        return block
      }
      const unwrapped = unwrapDispatchedCall(block.name, JSON.stringify(block.input ?? {}), targetMuxName)
      if (unwrapped.name === block.name) return block
      blockChanged = true
      let inputObj = {}
      try {
        inputObj = JSON.parse(unwrapped.arguments)
      } catch {}
      return { ...block, name: unwrapped.name, input: inputObj }
    })
    if (blockChanged) {
      changed = true
      parsed = { ...parsed, content }
    }
  }

  if (Array.isArray(parsed.output)) {
    let outChanged = false
    const output = parsed.output.map((item) => {
      if (!item || item.type !== "function_call" || (item.name !== targetMuxName && item.name !== MUX_TOOL_NAME)) {
        return item
      }
      const unwrapped = unwrapDispatchedCall(item.name, item.arguments ?? "{}", targetMuxName)
      if (unwrapped.name === item.name && unwrapped.arguments === item.arguments) return item
      outChanged = true
      return { ...item, name: unwrapped.name, arguments: unwrapped.arguments }
    })
    if (outChanged) {
      changed = true
      parsed = { ...parsed, output }
    }
  }

  return changed ? JSON.stringify(parsed) : text
}

/**
 * 构造流式/非流式自适应解包 TransformStream：
 *   · 首字符为 `{` / `[` → 按非流式 JSON 在 flush 阶段整体解包；
 *   · 其余（`data:` / `:` / `event:`）→ 按 SSE 逐行实时流式处理，文本与思考 token 零延迟直出，
 *     仅聚合 delta.tool_calls 并在 finish_reason / [DONE] / 流结束前还原为真实工具名与参数。
 *
 * @param {string} [dispatchToolName]
 */
function createMuxUnwrapStream(dispatchToolName = MUX_TOOL_NAME) {
  const targetMuxName = dispatchToolName || MUX_TOOL_NAME
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()

  /** @type {"unknown" | "json" | "sse"} */
  let mode = "unknown"
  let rawBuffer = ""
  let suppressedBlankAfterData = false
  /** @type {Record<string, any>} */
  let lastEnvelope = { object: "chat.completion.chunk" }
  /** @type {Map<number, Map<number, { id: string, type: string, name: string, arguments: string }>>} */
  const pendingByChoice = new Map()
  /** @type {Set<number>} */
  const emittedRoleChoices = new Set()

  const emitText = (controller, str) => {
    if (str) controller.enqueue(encoder.encode(str))
  }

  const flushChoiceToolCalls = (controller, cIdx) => {
    const toolMap = pendingByChoice.get(cIdx)
    if (!toolMap || toolMap.size === 0) return
    pendingByChoice.delete(cIdx)
    const sorted = [...toolMap.entries()].sort((a, b) => a[0] - b[0])
    for (const [tIdx, entry] of sorted) {
      const unwrapped = unwrapDispatchedCall(entry.name, entry.arguments, targetMuxName)
      const startChunk = {
        ...lastEnvelope,
        choices: [
          {
            index: cIdx,
            delta: {
              tool_calls: [
                {
                  index: tIdx,
                  ...(entry.id ? { id: entry.id } : {}),
                  type: entry.type || "function",
                  function: { name: unwrapped.name, arguments: "" },
                },
              ],
            },
            finish_reason: null,
          },
        ],
      }
      emitText(controller, `data: ${JSON.stringify(startChunk)}\n\n`)
      if (unwrapped.arguments.length > 0) {
        const argChunk = {
          ...lastEnvelope,
          choices: [
            {
              index: cIdx,
              delta: {
                tool_calls: [
                  {
                    index: tIdx,
                    type: entry.type || "function",
                    function: { arguments: unwrapped.arguments },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        }
        emitText(controller, `data: ${JSON.stringify(argChunk)}\n\n`)
      }
    }
  }

  const flushAllToolCalls = (controller) => {
    const indices = [...pendingByChoice.keys()].sort((a, b) => a - b)
    for (const cIdx of indices) flushChoiceToolCalls(controller, cIdx)
  }

  const processSseLine = (controller, rawLine) => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine
    if (line === "") {
      if (suppressedBlankAfterData) {
        suppressedBlankAfterData = false
        return
      }
      emitText(controller, "\n")
      return
    }
    if (!line.startsWith("data:")) {
      suppressedBlankAfterData = false
      emitText(controller, `${line}\n`)
      return
    }

    const payload = line.slice(5).trim()
    if (payload === "[DONE]") {
      flushAllToolCalls(controller)
      suppressedBlankAfterData = false
      emitText(controller, `${line}\n`)
      return
    }

    let parsed = null
    try {
      parsed = JSON.parse(payload)
    } catch {
      suppressedBlankAfterData = false
      emitText(controller, `${line}\n`)
      return
    }

    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.choices)) {
      suppressedBlankAfterData = false
      emitText(controller, `${line}\n`)
      return
    }

    const { choices, usage, ...restEnvelope } = parsed
    if (restEnvelope.id || restEnvelope.model) {
      lastEnvelope = { ...restEnvelope, object: restEnvelope.object || "chat.completion.chunk" }
    }

    let sawToolDelta = false
    const nextChoices = []
    for (const choice of choices) {
      if (!choice || typeof choice !== "object") {
        nextChoices.push(choice)
        continue
      }
      const cIdx = typeof choice.index === "number" ? choice.index : 0
      const delta = choice.delta && typeof choice.delta === "object" ? choice.delta : null

      if (delta && Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) {
        sawToolDelta = true
        let toolMap = pendingByChoice.get(cIdx)
        if (!toolMap) {
          toolMap = new Map()
          pendingByChoice.set(cIdx, toolMap)
        }
        for (const tc of delta.tool_calls) {
          if (!tc || typeof tc !== "object") continue
          const tIdx = typeof tc.index === "number" ? tc.index : 0
          let entry = toolMap.get(tIdx)
          if (!entry) {
            entry = { id: "", type: "function", name: "", arguments: "" }
            toolMap.set(tIdx, entry)
          }
          if (typeof tc.id === "string" && tc.id) entry.id = tc.id
          if (typeof tc.type === "string" && tc.type) entry.type = tc.type
          if (tc.function && typeof tc.function === "object") {
            if (typeof tc.function.name === "string") entry.name += tc.function.name
            if (typeof tc.function.arguments === "string") entry.arguments += tc.function.arguments
          }
        }

        const { tool_calls: _omit, ...restDelta } = delta
        const hasContent = typeof restDelta.content === "string" && restDelta.content.length > 0
        const hasReasoning = typeof restDelta.reasoning_content === "string" && restDelta.reasoning_content.length > 0
        const needsInitialRole = Boolean(restDelta.role) && !emittedRoleChoices.has(cIdx)
        if (restDelta.role) emittedRoleChoices.add(cIdx)

        if (choice.finish_reason != null) {
          flushChoiceToolCalls(controller, cIdx)
          nextChoices.push({ ...choice, delta: restDelta })
        } else if (hasContent || hasReasoning || needsInitialRole) {
          nextChoices.push({ ...choice, delta: restDelta })
        }
        continue
      }

      if (delta?.role) emittedRoleChoices.add(cIdx)
      if (choice.finish_reason != null && pendingByChoice.has(cIdx)) {
        flushChoiceToolCalls(controller, cIdx)
      }
      nextChoices.push(choice)
    }

    if (sawToolDelta && nextChoices.length === 0 && usage === undefined) {
      suppressedBlankAfterData = true
      return
    }

    suppressedBlankAfterData = false
    const outFrame = sawToolDelta ? { ...parsed, choices: nextChoices } : parsed
    emitText(controller, `data: ${JSON.stringify(outFrame)}\n`)
  }

  const drainSseLines = (controller, flushRemainder = false) => {
    let nl = rawBuffer.indexOf("\n")
    while (nl >= 0) {
      const line = rawBuffer.slice(0, nl)
      rawBuffer = rawBuffer.slice(nl + 1)
      processSseLine(controller, line)
      nl = rawBuffer.indexOf("\n")
    }
    if (flushRemainder && rawBuffer.length > 0) {
      const rem = rawBuffer
      rawBuffer = ""
      processSseLine(controller, rem)
    }
  }

  return new TransformStream({
    transform(chunk, controller) {
      rawBuffer += decoder.decode(chunk, { stream: true })
      if (mode === "unknown") {
        const trimmed = rawBuffer.trimStart()
        if (!trimmed) return
        mode = trimmed[0] === "{" || trimmed[0] === "[" ? "json" : "sse"
      }
      if (mode === "sse") {
        drainSseLines(controller, false)
      }
    },
    flush(controller) {
      rawBuffer += decoder.decode()
      if (mode === "unknown") {
        const trimmed = rawBuffer.trimStart()
        mode = trimmed[0] === "{" || trimmed[0] === "[" ? "json" : "sse"
      }
      if (mode === "json") {
        emitText(controller, rewriteJsonResponseText(rawBuffer, targetMuxName))
        rawBuffer = ""
        return
      }
      drainSseLines(controller, true)
      flushAllToolCalls(controller)
    },
  })
}

/**
 * 包装已应用单工具复用的上游成功 Response，透明还原流式或非流式 `tool_calls`。
 * 不在 `fetch` 内消费完整流（立即返回管道化后的 `Response`）。
 *
 * @param {Response} response
 * @param {string} [dispatchToolName]
 * @returns {Response}
 */
export function unwrapMultiplexedResponse(response, dispatchToolName = MUX_TOOL_NAME) {
  if (!response?.body) return response
  const headers = new Headers(response.headers)
  headers.delete("content-length")
  return new Response(response.body.pipeThrough(createMuxUnwrapStream(dispatchToolName)), {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}
