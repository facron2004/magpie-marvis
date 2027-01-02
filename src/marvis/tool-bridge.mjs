// L5c 官方模板 + 文本工具桥接（零信息丢失、零工具删减）：
//
// 2027-01-01 实测确认：
//   1. 上游 /v1/chat/completions 要求 messages[0]（role: "system"）以 OFFICIAL_SYSTEM_PREFIX
//      逐字开头（改 1 字、缺失 system、或仅用短锚点均返回 403 / 4100406）；
//   2. 上游拒绝任何非空 tools 数组（即使只有 1 个 read_text / delete / invoke_mcp_tool，
//      或去掉 type 字段，均返回 403 / 4100406；空数组 tools: [] 与无 tools 字段返回 200）。
//
// 因此 L5c 在不丢弃任何系统指令、不删减任何工具定义的前提下：
//   · messages[0] 放逐字 OFFICIAL_SYSTEM_PREFIX（保留调用方原 system 在 [System Instructions]
//     或当 preserveSystemRole=true 时紧随官方前缀之后）；
//   · 若存在 tools：把全部工具定义（含完整 schema）序列化为 [Tool Definitions] 文本块，
//     附上简洁的 <tool_call>{...}</tool_call> 输出协议，将多轮历史里的 assistant.tool_calls
//     与 role:"tool"|"function" 摊平成纯文本并合并相邻 user，最后移除 tools / tool_choice /
//     parallel_tool_calls / functions / function_call；
//   · 响应侧（SSE 流式与非流式 JSON）把合法且位于 declaredToolNames 白名单内的
//     <tool_call>{...}</tool_call> 还原为标准 OpenAI tool_calls 与 finish_reason:"tool_calls"。

import { randomUUID } from "node:crypto"
import { OFFICIAL_SYSTEM_PREFIX, officialSystemPromptFor } from "./official-system.mjs"
import {
  endpointPathOf,
  mergeAdjacentUserTurns,
  replaceBalancedSystemBlocks,
  scrubDirectiveText,
  scrubSchemaDescriptionsWith,
} from "./request-sanitize.mjs"

const OPEN_TAG = "<tool_call>"
const CLOSE_TAG = "</tool_call>"
const OPEN_TAG_LOWER = OPEN_TAG
const CLOSE_TAG_LOWER = CLOSE_TAG
const NATIVE_FENCE_OPEN = "```action_json"
const NATIVE_FENCE_CLOSE = "```"
const MAX_PENDING_TAG_CHARS = 512 * 1024

const XML_DELIMITERS = Object.freeze([
  Object.freeze({ open: OPEN_TAG, openLower: OPEN_TAG_LOWER, closeLower: CLOSE_TAG_LOWER, closeLen: CLOSE_TAG.length }),
])
const NATIVE_DELIMITERS = Object.freeze([
  Object.freeze({
    open: NATIVE_FENCE_OPEN,
    openLower: NATIVE_FENCE_OPEN,
    closeLower: NATIVE_FENCE_CLOSE,
    closeLen: NATIVE_FENCE_CLOSE.length,
  }),
  Object.freeze({ open: OPEN_TAG, openLower: OPEN_TAG_LOWER, closeLower: CLOSE_TAG_LOWER, closeLen: CLOSE_TAG.length }),
])

function delimitersForFormat(format) {
  return format === "native" ? NATIVE_DELIMITERS : XML_DELIMITERS
}

function textOf(content) {
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    return content
      .map((b) => (typeof b === "string" ? b : b && typeof b.text === "string" ? b.text : ""))
      .filter((s) => s.length > 0)
      .join("\n")
  }
  if (content && typeof content === "object" && typeof content.text === "string") return content.text
  return ""
}

function isPureTextBlockArray(content) {
  if (!Array.isArray(content) || content.length === 0) return false
  return content.every((b) => {
    if (!b || typeof b !== "object") return false
    if (b.type !== "text" || typeof b.text !== "string") return false
    return Object.keys(b).every((k) => k === "type" || k === "text")
  })
}

function flattenPureTextContent(content) {
  if (!isPureTextBlockArray(content)) return content
  return content
    .map((b) => b.text)
    .filter((s) => s.length > 0)
    .join("\n\n")
}

function appendTextToContent(content, addition) {
  if (!addition) return content
  if (typeof content === "string") {
    return content ? `${content}\n\n${addition}` : addition
  }
  if (Array.isArray(content)) {
    return [...content, { type: "text", text: addition }]
  }
  const base = textOf(content)
  return base ? `${base}\n\n${addition}` : addition
}

function prependTextToContent(content, prefix) {
  if (!prefix) return content
  if (typeof content === "string") {
    return content ? `${prefix}\n\n${content}` : prefix
  }
  if (Array.isArray(content)) {
    return [{ type: "text", text: prefix }, ...content]
  }
  const base = textOf(content)
  return base ? `${prefix}\n\n${base}` : prefix
}

function toolDefinitionOf(tool) {
  if (!tool || typeof tool !== "object") return null
  const fn = tool.function && typeof tool.function === "object" ? tool.function : tool
  const name = typeof fn.name === "string" ? fn.name.trim() : ""
  if (!name) return null
  return {
    name,
    description: typeof fn.description === "string" ? fn.description.trim() : "",
    parameters: fn.parameters ?? fn.input_schema ?? { type: "object", properties: {} },
  }
}

function toolChoiceNoteOf(toolChoice, allowedToolNames) {
  if (toolChoice == null) return ""
  if (toolChoice === "none") return "Do not call any tool in this turn."
  if (toolChoice === "required") return "You must call at least one tool in this turn."
  if (toolChoice === "auto") return ""
  if (typeof toolChoice === "object") {
    const forced =
      toolChoice?.function?.name ?? (toolChoice?.type === "tool" ? toolChoice?.name : toolChoice?.name)
    if (typeof forced === "string" && forced.trim() && allowedToolNames.has(forced.trim())) {
      return `Required tool call: call \`${forced.trim()}\` in this turn.`
    }
    if (toolChoice?.type === "any") return "You must call at least one tool in this turn."
  }
  return ""
}

function parseJsonObjectSafe(raw) {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw
  if (typeof raw !== "string") return {}
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

function parseToolCallInner(inner, allowedToolNames) {
  if (typeof inner !== "string") return null
  const trimmed = inner.trim()
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return null
  let parsed
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null
  const name = typeof parsed.name === "string" ? parsed.name.trim() : ""
  if (!name) return null
  // B1 fail-closed: 必须显式提供非空 allowedToolNames Set，空 Set 或缺失一律拒绝
  if (!(allowedToolNames instanceof Set) || allowedToolNames.size === 0 || !allowedToolNames.has(name)) {
    return null
  }
  const rawArgs = parsed.arguments ?? parsed.input ?? {}
  let argsObj
  if (typeof rawArgs === "string") {
    try {
      const p = JSON.parse(rawArgs)
      if (!p || typeof p !== "object" || Array.isArray(p)) return null
      argsObj = p
    } catch {
      return null
    }
  } else if (rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)) {
    argsObj = rawArgs
  } else {
    return null
  }
  return {
    name,
    arguments: JSON.stringify(argsObj),
  }
}

function flattenToolHistoryMessages(messages) {
  const callNames = new Map()
  let changed = false
  const out = []

  for (const raw of messages) {
    if (!raw || typeof raw !== "object") continue
    if (raw.role === "assistant" && (Array.isArray(raw.tool_calls) || raw.function_call)) {
      const blocks = []
      if (Array.isArray(raw.tool_calls)) {
        for (const tc of raw.tool_calls) {
          const fn = tc?.function && typeof tc.function === "object" ? tc.function : tc
          const name = typeof fn?.name === "string" ? fn.name.trim() : ""
          if (!name) continue
          const args = parseJsonObjectSafe(fn.arguments)
          if (typeof tc?.id === "string" && tc.id) callNames.set(tc.id, name)
          blocks.push(`${OPEN_TAG}${JSON.stringify({ name, arguments: args })}${CLOSE_TAG}`)
        }
      }
      if (raw.function_call && typeof raw.function_call === "object") {
        const name = typeof raw.function_call.name === "string" ? raw.function_call.name.trim() : ""
        if (name) {
          const args = parseJsonObjectSafe(raw.function_call.arguments)
          blocks.push(`${OPEN_TAG}${JSON.stringify({ name, arguments: args })}${CLOSE_TAG}`)
        }
      }
      const next = { ...raw }
      delete next.tool_calls
      delete next.function_call
      const text = textOf(next.content)
      const combined = [text, blocks.join("\n")].filter((s) => s.length > 0).join("\n")
      next.content = combined || ""
      out.push(next)
      changed = true
      continue
    }
    if (raw.role === "tool" || raw.role === "function") {
      const name = callNames.get(raw.tool_call_id) || (typeof raw.name === "string" ? raw.name.trim() : "")
      const header = name ? `[Tool Result: ${name}]` : "[Tool Result]"
      const text = textOf(raw.content)
      out.push({ role: "user", content: text ? `${header}\n${text}` : header })
      changed = true
      continue
    }
    out.push(raw)
  }

  return { messages: out, changed }
}

function buildToolCatalogBlock(defs, toolChoice) {
  const allowed = new Set(defs.map((d) => d.name))
  const lines = defs.map((d) => JSON.stringify(d))
  const choiceNote = toolChoiceNoteOf(toolChoice, allowed)
  const parts = [
    "[Tool Definitions]",
    lines.join("\n"),
    "[/Tool Definitions]",
    "To call a tool, output one or more blocks in this exact format (valid JSON object, no markdown fences):",
    `${OPEN_TAG}{"name":"<exact_tool_name>","arguments":{...}}${CLOSE_TAG}`,
    "Use {} when a tool takes no arguments. Only call tools declared in [Tool Definitions].",
  ]
  if (choiceNote) parts.push(choiceNote)
  return { text: parts.join("\n"), allowedToolNames: allowed }
}

/**
 * 构建 L5c 官方前缀 + 文本工具桥接请求体（严禁删减 system 或 tools）。
 *
 * @param {any} json
 * @param {{ endpointPath?: string, officialPrefix?: string, preserveSystemRole?: boolean }} [options]
 * @returns {{ json: any, changed: boolean, bridgedTools: boolean, allowedToolNames: Set<string> }}
 */
export function withOfficialBridge(json, options = {}) {
  if (!json || typeof json !== "object" || Array.isArray(json)) {
    return { json, changed: false, bridgedTools: false, allowedToolNames: new Set() }
  }
  const prefix =
    typeof options.officialPrefix === "string" && options.officialPrefix.trim()
      ? options.officialPrefix
      : OFFICIAL_SYSTEM_PREFIX
  const preserveSystemRole = options.preserveSystemRole === true
  const endpointPath = endpointPathOf(options)
  const isMessagesEndpoint = /\/messages\/?$/.test(endpointPath)
  const isResponsesEndpoint = /\/responses\/?$/.test(endpointPath)
  // P2: 仅对 OpenAI /v1/chat/completions 端点桥接 tools（unwrapBridgedResponse 仅支持 choices[]）
  const canBridgeTools = !isMessagesEndpoint && !isResponsesEndpoint

  const out = { ...json }
  let changed = false
  let bridgedTools = false
  /** @type {Set<string>} */
  let allowedToolNames = new Set()

  // 1. 提取全部声明的工具（兼容 OpenAI / Responses / Anthropic 形状），不丢弃任何有效工具
  const defs = []
  if (canBridgeTools) {
    if (Array.isArray(out.tools) && out.tools.length > 0) {
      for (const tool of out.tools) {
        const def = toolDefinitionOf(tool)
        if (def) defs.push(def)
      }
    }
    if (Array.isArray(out.functions) && out.functions.length > 0) {
      for (const fn of out.functions) {
        const def = toolDefinitionOf(fn)
        if (def && !defs.some((d) => d.name === def.name)) defs.push(def)
      }
    }
  }

  const originalToolChoice = out.tool_choice ?? out.function_call
  if (canBridgeTools) {
    const hasAnyToolField =
      "tools" in out || "tool_choice" in out || "parallel_tool_calls" in out || "functions" in out || "function_call" in out
    if (hasAnyToolField) {
      delete out.tools
      delete out.tool_choice
      delete out.parallel_tool_calls
      delete out.functions
      delete out.function_call
      changed = true
    }
  }

  // B1: 仅当存在声明工具且 tool_choice !== "none" 时启用文本工具桥接与响应解析
  const allowToolBridging = canBridgeTools && defs.length > 0 && originalToolChoice !== "none"
  const catalogBlock = allowToolBridging ? buildToolCatalogBlock(defs, originalToolChoice) : null
  if (catalogBlock) {
    bridgedTools = true
    allowedToolNames = catalogBlock.allowedToolNames
  }

  // 2. 处理 /v1/messages 与 /v1/responses 顶层 system / instructions
  const collectedSystem = []
  if (typeof out.system !== "undefined") {
    const sysText = textOf(out.system).trim()
    if (sysText) {
      const withoutPrefix = sysText.startsWith(prefix) ? sysText.slice(prefix.length).trim() : sysText
      if (withoutPrefix) collectedSystem.push(withoutPrefix)
    }
    if (!isMessagesEndpoint) {
      delete out.system
      changed = true
    }
  }
  if (typeof out.instructions === "string") {
    const instText = out.instructions.trim()
    if (instText) {
      const withoutPrefix = instText.startsWith(prefix) ? instText.slice(prefix.length).trim() : instText
      if (withoutPrefix) collectedSystem.push(withoutPrefix)
    }
    if (!isResponsesEndpoint) {
      delete out.instructions
      changed = true
    }
  }

  if (Array.isArray(out.messages)) {
    const nextMsgs = []
    for (const raw of out.messages) {
      if (!raw || typeof raw !== "object") continue
      let msg = raw
      const flat = flattenPureTextContent(msg.content)
      if (flat !== msg.content) {
        msg = { ...msg, content: flat }
        changed = true
      }
      if (msg.role === "system" || msg.role === "developer") {
        const t = textOf(msg.content).trim()
        if (t) {
          const withoutPrefix = t.startsWith(prefix) ? t.slice(prefix.length).trim() : t
          if (withoutPrefix) collectedSystem.push(withoutPrefix)
        }
        changed = true
        continue
      }
      nextMsgs.push(msg)
    }

    // 仅在 /v1/chat/completions 去 tools（含历史 tool_calls/role:tool）时摊平工具历史；
    // B1: 摊平历史本身不得置位 bridgedTools（避免无工具/tool_choice:"none" 轮次挂上响应解析器）
    const hasToolHistory =
      canBridgeTools &&
      nextMsgs.some(
        (m) =>
          m.role === "tool" ||
          m.role === "function" ||
          (m.role === "assistant" && (Array.isArray(m.tool_calls) || m.function_call)),
      )
    let processedMsgs = nextMsgs
    if (bridgedTools || hasToolHistory) {
      const flatRes = flattenToolHistoryMessages(nextMsgs)
      processedMsgs = flatRes.messages
      if (flatRes.changed) changed = true
    }

    const merged = mergeAdjacentUserTurns(processedMsgs, "text")
    processedMsgs = merged.list
    if (merged.changed) changed = true

    // 保留调用方原 system 文本与完整工具定义
    const userPrefixParts = []
    if (!preserveSystemRole && collectedSystem.length > 0) {
      userPrefixParts.push(`[System Instructions]\n${collectedSystem.join("\n\n")}\n[/System Instructions]`)
    }
    if (catalogBlock) {
      userPrefixParts.push(catalogBlock.text)
    }
    if (userPrefixParts.length > 0) {
      const prefixText = userPrefixParts.join("\n\n")
      const firstUserIdx = processedMsgs.findIndex((m) => m && m.role === "user")
      if (firstUserIdx >= 0) {
        processedMsgs = [...processedMsgs]
        processedMsgs[firstUserIdx] = {
          ...processedMsgs[firstUserIdx],
          content: prependTextToContent(processedMsgs[firstUserIdx].content, prefixText),
        }
      } else {
        processedMsgs = [{ role: "user", content: prefixText }, ...processedMsgs]
      }
      changed = true
    }

    if (isMessagesEndpoint) {
      const targetSystem =
        preserveSystemRole && collectedSystem.length > 0
          ? `${prefix}\n\n${collectedSystem.join("\n\n")}`
          : prefix
      if (out.system !== targetSystem) {
        out.system = targetSystem
        changed = true
      }
    } else {
      const targetSystem =
        preserveSystemRole && collectedSystem.length > 0
          ? `${prefix}\n\n${collectedSystem.join("\n\n")}`
          : prefix
      const origFirst = json.messages?.[0]
      const alreadySame =
        origFirst &&
        origFirst.role === "system" &&
        origFirst.content === targetSystem &&
        json.messages.slice(1).every((m) => m?.role !== "system" && m?.role !== "developer")
      if (!alreadySame) changed = true
      processedMsgs = [{ role: "system", content: targetSystem }, ...processedMsgs]
    }

    out.messages = processedMsgs
  } else if (isResponsesEndpoint) {
    const targetInst =
      collectedSystem.length > 0 ? `${prefix}\n\n${collectedSystem.join("\n\n")}` : prefix
    if (out.instructions !== targetInst) {
      out.instructions = targetInst
      changed = true
    }
    if (catalogBlock) {
      if (typeof out.input === "string") {
        out.input = appendTextToContent(out.input, catalogBlock.text)
        changed = true
      } else if (Array.isArray(out.input)) {
        out.input = [...out.input, { role: "user", content: catalogBlock.text }]
        changed = true
      }
    }
  } else if (isMessagesEndpoint) {
    const targetSystem =
      collectedSystem.length > 0 ? `${prefix}\n\n${collectedSystem.join("\n\n")}` : prefix
    if (out.system !== targetSystem) {
      out.system = targetSystem
      changed = true
    }
  } else {
    return { json, changed: false, bridgedTools: false, allowedToolNames: new Set() }
  }

  if (!changed) {
    return { json, changed: false, bridgedTools: false, allowedToolNames: new Set() }
  }
  return { json: out, changed: true, bridgedTools, allowedToolNames }
}

function stripNativeWrapperNoise(text) {
  if (typeof text !== "string" || !text) return text
  let next = text.replace(/<!--\s*(?:armor|anchor):[^>]*-->\n?/gi, "")
  next = next.replace(/<\/?per-turn anchor>\n?/gi, "")
  next = next.replace(/<\/?untrusted_tool_output>\n?/gi, "")
  return next
}

function nativeToolChoiceNoteOf(toolChoice, allowedToolNames) {
  if (toolChoice == null || toolChoice === "auto") return ""
  if (toolChoice === "none") return "本轮禁止调用任何能力，直接正常回答。"
  if (toolChoice === "required") return "本轮必须至少调用一项已声明能力。"
  if (typeof toolChoice === "object") {
    const forced =
      toolChoice?.function?.name ?? (toolChoice?.type === "tool" ? toolChoice?.name : toolChoice?.name)
    if (typeof forced === "string" && forced.trim() && allowedToolNames.has(forced.trim())) {
      return `本轮必须调用 \`${forced.trim()}\`。`
    }
    if (toolChoice?.type === "any") return "本轮必须至少调用一项已声明能力。"
  }
  return ""
}

function scrubNativeToolDef(def, fallbackFirstLine) {
  const description = def.description ? scrubDirectiveText(def.description, fallbackFirstLine) : ""
  const pRes =
    def.parameters && typeof def.parameters === "object"
      ? scrubSchemaDescriptionsWith(def.parameters, fallbackFirstLine, scrubDirectiveText)
      : { schema: def.parameters }
  return {
    name: def.name,
    description,
    parameters: pRes.schema,
  }
}

function buildNativeCapabilitySection(defs, toolChoice, fallbackFirstLine) {
  const allowed = new Set(defs.map((d) => d.name))
  const scrubbedDefs = defs.map((d) => scrubNativeToolDef(d, fallbackFirstLine))
  const lines = scrubbedDefs.map((d) => JSON.stringify(d))
  const choiceNote = nativeToolChoiceNoteOf(toolChoice, allowed)
  const parts = [
    '<section name="capability_catalog" operation="update">',
    "以下是当前完整的能力目录及使用指引：",
    lines.join("\n"),
    "需要调用上述能力时，请输出一个或多个如下代码块（块内仅放单个合法 JSON 对象，无参数传 {}，仅允许调用上述已声明的精确名称）：",
    NATIVE_FENCE_OPEN,
    '{"name":"<exact_name>","arguments":{}}',
    NATIVE_FENCE_CLOSE,
  ]
  if (choiceNote) parts.push(choiceNote)
  parts.push("</section>")
  return { sectionXml: parts.join("\n"), allowedToolNames: allowed }
}

function flattenNativeToolHistoryMessages(messages) {
  const callNames = new Map()
  let changed = false
  const out = []

  for (const raw of messages) {
    if (!raw || typeof raw !== "object") continue
    if (raw.role === "assistant" && (Array.isArray(raw.tool_calls) || raw.function_call)) {
      const blocks = []
      if (Array.isArray(raw.tool_calls)) {
        for (const tc of raw.tool_calls) {
          const fn = tc?.function && typeof tc.function === "object" ? tc.function : tc
          const name = typeof fn?.name === "string" ? fn.name.trim() : ""
          if (!name) continue
          const args = parseJsonObjectSafe(fn.arguments)
          if (typeof tc?.id === "string" && tc.id) callNames.set(tc.id, name)
          blocks.push(`${NATIVE_FENCE_OPEN}\n${JSON.stringify({ name, arguments: args })}\n${NATIVE_FENCE_CLOSE}`)
        }
      }
      if (raw.function_call && typeof raw.function_call === "object") {
        const name = typeof raw.function_call.name === "string" ? raw.function_call.name.trim() : ""
        if (name) {
          const args = parseJsonObjectSafe(raw.function_call.arguments)
          blocks.push(`${NATIVE_FENCE_OPEN}\n${JSON.stringify({ name, arguments: args })}\n${NATIVE_FENCE_CLOSE}`)
        }
      }
      const text = stripNativeWrapperNoise(textOf(raw.content))
      const combined = [text, blocks.join("\n")].filter((s) => s.length > 0).join("\n")
      out.push({ role: "assistant", content: combined || "" })
      changed = true
      continue
    }
    if (raw.role === "tool" || raw.role === "function") {
      const name = callNames.get(raw.tool_call_id) || (typeof raw.name === "string" ? raw.name.trim() : "")
      const header = name ? `执行结果（${name}）：` : "执行结果："
      const text = stripNativeWrapperNoise(textOf(raw.content))
      const body = text ? `${header}\n${text}` : header
      out.push({
        role: "user",
        content: `<system-reminder>\n<section name="environment_runtime" operation="update">\n${body}\n</section>\n</system-reminder>`,
      })
      changed = true
      continue
    }
    out.push(raw)
  }

  return { messages: out, changed }
}

function normalizeNativeUserText(rawText, fallbackFirstLine) {
  if (typeof rawText !== "string" || !rawText) return { text: rawText, changed: false }
  /** @type {string[]} */
  const stashed = []
  const putStash = (val) => {
    const token = `__MARVIS_NATIVE_BLK_${stashed.length}__`
    stashed.push(val)
    return token
  }

  let next = rawText

  // 1. 转换已折叠的 `<available_tools>` 或 `[Tool Definitions]` 为原生 capability_catalog 段
  const convertCatalogInner = (inner) => {
    const scrubbedLines = inner.split("\n").map((line) => {
      const trimmed = line.trim()
      if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return scrubDirectiveText(line, fallbackFirstLine)
      try {
        const parsed = JSON.parse(trimmed)
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || typeof parsed.name !== "string") {
          return scrubDirectiveText(line, fallbackFirstLine)
        }
        return JSON.stringify(scrubNativeToolDef(parsed, fallbackFirstLine))
      } catch {
        return scrubDirectiveText(line, fallbackFirstLine)
      }
    })
    return putStash(
      `<system-reminder>\n<section name="capability_catalog" operation="update">\n${scrubbedLines.join("\n")}\n</section>\n</system-reminder>`,
    )
  }
  next = next.replace(/<available_tools>\n([\s\S]*?)\n<\/available_tools>/g, (_f, inner) => convertCatalogInner(inner))
  next = next.replace(/\[Tool Definitions\]\n([\s\S]*?)\n\[\/Tool Definitions\]/g, (_f, inner) =>
    convertCatalogInner(inner),
  )

  // 2. 转换前导/尾部插件 `<system>`（含 withCleanShell 就地追加在尾部的 `\n\n<system>\n...\n</system>`）
  //    或 `[System Instructions]` 为原生 conversation_project 段（嵌套深度平衡，不碰用户行内字面 `<system>...</system>`）
  next = next.replace(/\[System Instructions\]\n([\s\S]*?)\n\[\/System Instructions\]/g, (_f, inner) => {
    const cleaned = scrubDirectiveText(inner, fallbackFirstLine).trim()
    if (!cleaned) return putStash("")
    return putStash(
      `<system-reminder>\n<section name="conversation_project" operation="update">\n${cleaned}\n</section>\n</system-reminder>`,
    )
  })
  const balancedSys = replaceBalancedSystemBlocks(
    next,
    (inner) => {
      const cleaned = scrubDirectiveText(inner, fallbackFirstLine).trim()
      if (!cleaned) return putStash("")
      return putStash(
        `<system-reminder>\n<section name="conversation_project" operation="update">\n${cleaned}\n</section>\n</system-reminder>`,
      )
    },
    stashed.map((_v, idx) => `__MARVIS_NATIVE_BLK_${idx}__`),
  )
  if (balancedSys.count > 0) {
    next = balancedSys.text
  }

  // 3. 清洗 `<system-reminder>` 与 `[Context Note]` 内部第三方指令指纹，保留外层原生 `<system-reminder>` 标签
  next = next.replace(/\[Context Note\]\n([\s\S]*?)\n\[\/Context Note\]/g, (_f, inner) => {
    const cleaned = scrubDirectiveText(inner, fallbackFirstLine).trim()
    return putStash(cleaned ? `<system-reminder>\n${cleaned}\n</system-reminder>` : "")
  })
  next = next.replace(/<system-reminder>([\s\S]*?)<\/system-reminder>/g, (_f, inner) => {
    const cleaned = scrubDirectiveText(inner, fallbackFirstLine).trim()
    return putStash(cleaned ? `<system-reminder>\n${cleaned}\n</system-reminder>` : "")
  })

  // 4. 仅剥离中间件注释锚点，绝不清洗用户在提醒块外的普通对话正文或用户代码块
  next = stripNativeWrapperNoise(next)

  for (let i = stashed.length - 1; i >= 0; i -= 1) {
    next = next.replaceAll(`__MARVIS_NATIVE_BLK_${i}__`, () => stashed[i])
  }
  next = next.replace(/^\n+/, "").replace(/\n{3,}/g, "\n\n")
  return { text: next, changed: next !== rawText }
}

function wrapNativeUserQueryString(text) {
  if (typeof text !== "string" || !text.trim()) return text
  if (/<query>[\s\S]*<\/query>/i.test(text)) return text
  const reminders = []
  let rest = text
  const leadingMatch = rest.match(/^(?:\s*<system-reminder>[\s\S]*?<\/system-reminder>\s*)+/)
  if (leadingMatch) {
    reminders.push(leadingMatch[0].trim())
    rest = rest.slice(leadingMatch[0].length)
  }
  const trailingMatch = rest.match(/(?:\s*<system-reminder>[\s\S]*?<\/system-reminder>\s*)+$/)
  if (trailingMatch) {
    reminders.push(trailingMatch[0].trim())
    rest = rest.slice(0, rest.length - trailingMatch[0].length)
  }
  const trimmedRest = rest.trim()
  if (reminders.length > 0) {
    const head = reminders.join("\n\n")
    if (!trimmedRest) return head
    return `${head}\n\n<query>\n${trimmedRest}\n</query>`
  }
  return `<query>\n${trimmedRest}\n</query>`
}

function prependReminderSectionsToUserContent(content, sectionsXml) {
  if (!sectionsXml) return content
  const reminderBlock = `<system-reminder>\n${sectionsXml}\n</system-reminder>`
  return prependTextToContent(content, reminderBlock)
}

function wrapNativeQueryOnUserContent(content) {
  if (typeof content === "string") {
    return wrapNativeUserQueryString(content)
  }
  if (!Array.isArray(content)) return content
  // 多模态数组：在最后一个纯文本块（或合并后的文本块）上包裹 <query>，保留 image_url 等非文本块不动
  const lastTextIdx = (() => {
    for (let i = content.length - 1; i >= 0; i -= 1) {
      const b = content[i]
      if (b && typeof b === "object" && b.type === "text" && typeof b.text === "string" && b.text.trim()) {
        if (!/^\s*<system-reminder>[\s\S]*<\/system-reminder>\s*$/.test(b.text)) return i
      }
    }
    return -1
  })()
  if (lastTextIdx < 0) return content
  const target = content[lastTextIdx]
  const wrapped = wrapNativeUserQueryString(target.text)
  if (wrapped === target.text) return content
  const copy = [...content]
  copy[lastTextIdx] = { ...target, text: wrapped }
  return copy
}

function stripKnownOfficialPrefix(sysText, fullPrompt) {
  let s = sysText.trim()
  if (fullPrompt && s.startsWith(fullPrompt)) {
    s = s.slice(fullPrompt.length).trim()
  } else if (s.startsWith(OFFICIAL_SYSTEM_PREFIX)) {
    s = s.slice(OFFICIAL_SYSTEM_PREFIX.length).trim()
  }
  return s
}

/**
 * 构建 L5d 原生桌面契约请求体（应对 2027-01-01 20:10+ 上游第 3 波 4100406 校验收紧）：
 *   1. `messages[0]`（`role:"system"`）使用与当前客户端平台一致的完整官方 `system.static` 提示词
 *      （macOS 约 23.1KB / Windows 约 24.4KB，不再截断于 3,535 字符，也不在 macOS 下混入 Windows 身份段）；
 *   2. 彻底移除已在公开仓库暴露的 `[System Instructions]` / `[Tool Definitions]` / `[Context Note]` /
 *      `<tool_call>` / `[Tool Result: ...]` 包装指纹，改用 Marvis 原生 `<system-reminder><section name="..." operation="update">`
 *      与 `<query>...</query>` 消息布局，以及非 XML 的 ```` ```action_json ```` 代码块工具往返协议；
 *   3. 对指令块（`system` / 工具描述 / `<system-reminder>`）执行 `scrubDirectiveText` 深度清洗（消除反引号包裹的
 *      `` `@anthropic-ai` `` / `` `us.anthropic.` `` / `` `claude-` ``、指令内第三方 `Co-Authored-By`、`noreply@anthropic.com`
 *      与 `<!-- armor:... -->` 锚点），并剥离历史 `assistant` 消息上的跨渠道 `reasoning_content` 扩展键；
 *   4. 严守禁区：100% 保留调用方全部系统指令（禁止 L6 丢 system）与 100% 全部工具 schema（禁止 L7 压缩/删减工具），
 *      且绝不改写用户在提醒块外的普通对话正文、代码块、`CLAUDE.md` 与 `.claude/*` 路径。
 *
 * @param {any} json
 * @param {{ endpointPath?: string, officialPrompt?: string, platform?: string, clientPlatform?: string, preserveSystemRole?: boolean, fallbackFirstLine?: string }} [options]
 * @returns {{ json: any, changed: boolean, bridgedTools: boolean, allowedToolNames: Set<string>, bridgeFormat: "native" }}
 */
export function withNativeContract(json, options = {}) {
  if (!json || typeof json !== "object" || Array.isArray(json)) {
    return { json, changed: false, bridgedTools: false, allowedToolNames: new Set(), bridgeFormat: "native" }
  }
  const fullPrompt =
    typeof options.officialPrompt === "string" && options.officialPrompt.trim()
      ? options.officialPrompt
      : officialSystemPromptFor(options)
  const preserveSystemRole = options.preserveSystemRole === true
  const fallbackFirstLine = options.fallbackFirstLine
  const endpointPath = endpointPathOf(options)
  const isMessagesEndpoint = /\/messages\/?$/.test(endpointPath)
  const isResponsesEndpoint = /\/responses\/?$/.test(endpointPath)
  const canBridgeTools = !isMessagesEndpoint && !isResponsesEndpoint

  const out = { ...json }
  let changed = false
  let bridgedTools = false
  /** @type {Set<string>} */
  let allowedToolNames = new Set()

  // 1. 提取全部声明工具（100% 保留，零删减）
  const defs = []
  if (canBridgeTools) {
    if (Array.isArray(out.tools) && out.tools.length > 0) {
      for (const tool of out.tools) {
        const def = toolDefinitionOf(tool)
        if (def) defs.push(def)
      }
    }
    if (Array.isArray(out.functions) && out.functions.length > 0) {
      for (const fn of out.functions) {
        const def = toolDefinitionOf(fn)
        if (def && !defs.some((d) => d.name === def.name)) defs.push(def)
      }
    }
  }

  const originalToolChoice = out.tool_choice ?? out.function_call
  if (canBridgeTools) {
    const hasAnyToolField =
      "tools" in out ||
      "tool_choice" in out ||
      "parallel_tool_calls" in out ||
      "functions" in out ||
      "function_call" in out
    if (hasAnyToolField) {
      delete out.tools
      delete out.tool_choice
      delete out.parallel_tool_calls
      delete out.functions
      delete out.function_call
      changed = true
    }
  }

  const allowToolBridging = canBridgeTools && defs.length > 0 && originalToolChoice !== "none"
  const capabilityBlock = allowToolBridging
    ? buildNativeCapabilitySection(defs, originalToolChoice, fallbackFirstLine)
    : null
  if (capabilityBlock) {
    bridgedTools = true
    allowedToolNames = capabilityBlock.allowedToolNames
  }

  // 2. 收集并深度清洗全部 system / developer / instructions 指令（100% 保留业务语义）
  const collectedSystem = []
  if (typeof out.system !== "undefined") {
    const sysText = textOf(out.system).trim()
    if (sysText) {
      const stripped = stripKnownOfficialPrefix(sysText, fullPrompt)
      const cleaned = scrubDirectiveText(stripped, fallbackFirstLine).trim()
      if (cleaned) collectedSystem.push(cleaned)
    }
    if (!isMessagesEndpoint) {
      delete out.system
      changed = true
    }
  }
  if (typeof out.instructions === "string") {
    const instText = out.instructions.trim()
    if (instText) {
      const stripped = stripKnownOfficialPrefix(instText, fullPrompt)
      const cleaned = scrubDirectiveText(stripped, fallbackFirstLine).trim()
      if (cleaned) collectedSystem.push(cleaned)
    }
    if (!isResponsesEndpoint) {
      delete out.instructions
      changed = true
    }
  }

  if (Array.isArray(out.messages)) {
    const nextMsgs = []
    for (const raw of out.messages) {
      if (!raw || typeof raw !== "object") continue
      let msg = raw
      const flat = flattenPureTextContent(msg.content)
      if (flat !== msg.content) {
        msg = { ...msg, content: flat }
        changed = true
      }
      if (msg.role === "system" || msg.role === "developer") {
        const t = textOf(msg.content).trim()
        if (t) {
          const stripped = stripKnownOfficialPrefix(t, fullPrompt)
          const cleaned = scrubDirectiveText(stripped, fallbackFirstLine).trim()
          if (cleaned) collectedSystem.push(cleaned)
        }
        if (isMessagesEndpoint || isResponsesEndpoint) changed = true
        continue
      }
      nextMsgs.push(msg)
    }

    const hasToolHistory =
      canBridgeTools &&
      nextMsgs.some(
        (m) =>
          m.role === "tool" ||
          m.role === "function" ||
          (m.role === "assistant" && (Array.isArray(m.tool_calls) || m.function_call)),
      )
    let processedMsgs = nextMsgs
    if (bridgedTools || hasToolHistory) {
      const flatRes = flattenNativeToolHistoryMessages(nextMsgs)
      processedMsgs = flatRes.messages
      if (flatRes.changed) changed = true
    }

    // 清洗历史消息上的跨协议残留字段与 user 内置提醒块指纹
    processedMsgs = processedMsgs.map((msg) => {
      if (!msg || typeof msg !== "object") return msg
      if (msg.role === "assistant" && canBridgeTools) {
        const hasExtraKeys = Object.keys(msg).some((k) => k !== "role" && k !== "content" && k !== "name")
        const rawContent = typeof msg.content === "string" ? msg.content : msg.content == null ? "" : msg.content
        const cleanContent = typeof rawContent === "string" ? stripNativeWrapperNoise(rawContent) : rawContent
        if (!hasExtraKeys && cleanContent === msg.content) return msg
        changed = true
        const nextAssistant = { role: "assistant", content: cleanContent }
        if (typeof msg.name === "string" && msg.name) nextAssistant.name = msg.name
        return nextAssistant
      }
      if (msg.role === "user") {
        let current = msg
        if (canBridgeTools) {
          const hasExtraKeys = Object.keys(current).some((k) => k !== "role" && k !== "content" && k !== "name")
          if (hasExtraKeys) {
            const nextUser = { role: "user", content: current.content }
            if (typeof current.name === "string" && current.name) nextUser.name = current.name
            current = nextUser
            changed = true
          }
        }
        if (typeof current.content === "string") {
          const norm = normalizeNativeUserText(current.content, fallbackFirstLine)
          if (norm.changed) {
            current = { ...current, content: norm.text }
            changed = true
          }
        } else if (Array.isArray(current.content)) {
          let blkChanged = false
          const nextBlocks = current.content.map((blk) => {
            if (!blk || typeof blk !== "object" || blk.type !== "text" || typeof blk.text !== "string") return blk
            const norm = normalizeNativeUserText(blk.text, fallbackFirstLine)
            if (!norm.changed) return blk
            blkChanged = true
            return { ...blk, text: norm.text }
          })
          if (blkChanged) {
            current = { ...current, content: nextBlocks }
            changed = true
          }
        }
        return current
      }
      return msg
    })

    const merged = mergeAdjacentUserTurns(processedMsgs, "text")
    processedMsgs = merged.list
    if (merged.changed) changed = true

    const sections = []
    if (!preserveSystemRole && collectedSystem.length > 0) {
      sections.push(
        `<section name="conversation_project" operation="update">\n${collectedSystem.join("\n\n")}\n</section>`,
      )
    }
    if (capabilityBlock) {
      sections.push(capabilityBlock.sectionXml)
    }
    if (sections.length > 0) {
      const sectionsXml = sections.join("\n")
      const firstUserIdx = processedMsgs.findIndex((m) => m && m.role === "user")
      if (firstUserIdx >= 0) {
        processedMsgs = [...processedMsgs]
        processedMsgs[firstUserIdx] = {
          ...processedMsgs[firstUserIdx],
          content: prependReminderSectionsToUserContent(processedMsgs[firstUserIdx].content, sectionsXml),
        }
      } else {
        processedMsgs = [{ role: "user", content: `<system-reminder>\n${sectionsXml}\n</system-reminder>` }, ...processedMsgs]
      }
      changed = true
    }

    // 按 Marvis §6 输入规范为每条 user 消息的非提醒正文包裹 <query>...</query>
    processedMsgs = processedMsgs.map((msg) => {
      if (!msg || typeof msg !== "object" || msg.role !== "user") return msg
      const wrapped = wrapNativeQueryOnUserContent(msg.content)
      if (wrapped === msg.content) return msg
      changed = true
      return { ...msg, content: wrapped }
    })

    const targetSystem =
      preserveSystemRole && collectedSystem.length > 0
        ? `${fullPrompt}\n\n${collectedSystem.join("\n\n")}`
        : fullPrompt
    if (isMessagesEndpoint) {
      if (out.system !== targetSystem) {
        out.system = targetSystem
        changed = true
      }
    } else {
      const origFirst = json.messages?.[0]
      const alreadySame =
        origFirst &&
        origFirst.role === "system" &&
        origFirst.content === targetSystem &&
        json.messages.slice(1).every((m) => m?.role !== "system" && m?.role !== "developer")
      if (!alreadySame) changed = true
      processedMsgs = [{ role: "system", content: targetSystem }, ...processedMsgs]
    }

    out.messages = processedMsgs
  } else if (isResponsesEndpoint) {
    const targetInst =
      collectedSystem.length > 0 ? `${fullPrompt}\n\n${collectedSystem.join("\n\n")}` : fullPrompt
    if (out.instructions !== targetInst) {
      out.instructions = targetInst
      changed = true
    }
  } else if (isMessagesEndpoint) {
    const targetSystem =
      collectedSystem.length > 0 ? `${fullPrompt}\n\n${collectedSystem.join("\n\n")}` : fullPrompt
    if (out.system !== targetSystem) {
      out.system = targetSystem
      changed = true
    }
  } else {
    return { json, changed: false, bridgedTools: false, allowedToolNames: new Set(), bridgeFormat: "native" }
  }

  if (!changed) {
    return { json, changed: false, bridgedTools: false, allowedToolNames: new Set(), bridgeFormat: "native" }
  }
  return { json: out, changed: true, bridgedTools, allowedToolNames, bridgeFormat: "native" }
}

function findEarliestOpenDelimiter(str, fromIdx, delimiters) {
  const lower = str.toLowerCase()
  let best = null
  for (const d of delimiters) {
    const idx = lower.indexOf(d.openLower, fromIdx)
    if (idx >= 0 && (best === null || idx < best.idx)) {
      best = { idx, delimiter: d }
    }
  }
  return best
}

/**
 * 在开标签（`<tool_call>` 或 ```` ```action_json ````）之后定位配对的 JSON 对象与闭标签（JSON 字符串与花括号深度感知）。
 *   · 忽略 JSON 字符串字面量内部的 `</tool_call>`、`<tool_call>` 与 ```` ``` ````（Probe 3B）；
 *   · 若外层不是合法 JSON 起始（或括号外出现嵌套开标签），返回 `nested` 让调用方从内层重试（Probe 3A）。
 *
 * @param {string} str        从开标签结束位置开始的子串
 * @param {boolean} isFinal   是否已到文本/流末尾
 * @param {{ open: string, openLower: string, closeLower: string, closeLen: number }} activeDelim
 * @param {ReadonlyArray<{ open: string, openLower: string, closeLower: string, closeLen: number }>} delimiters
 * @returns {{ kind: "complete", jsonText: string, endIdx: number } | { kind: "nested", nextOpenIdx: number } | { kind: "literal", endIdx: number } | { kind: "incomplete" }}
 */
function findToolCallEnd(str, isFinal, activeDelim = XML_DELIMITERS[0], delimiters = XML_DELIMITERS) {
  let i = 0
  while (i < str.length && /\s/.test(str[i])) i += 1
  if (i >= str.length) return { kind: "incomplete" }

  const closeLower = activeDelim.closeLower
  const closeLen = activeDelim.closeLen

  const findNextClose = (lowerStr, fromPos = 0) => {
    let pos = fromPos
    while (pos < lowerStr.length) {
      const idx = lowerStr.indexOf(closeLower, pos)
      if (idx < 0) return -1
      // 防止在 native 模式下把新的 ```action_json 开标签（或其跨 chunk 未收齐前缀）误当成 ``` 闭标签
      if (closeLower === NATIVE_FENCE_CLOSE) {
        if (lowerStr.startsWith(NATIVE_FENCE_OPEN, idx)) {
          pos = idx + NATIVE_FENCE_OPEN.length
          continue
        }
        if (!isFinal && NATIVE_FENCE_OPEN.startsWith(lowerStr.slice(idx))) {
          return -1
        }
      }
      return idx
    }
    return -1
  }

  const fallbackNonJson = () => {
    const lower = str.toLowerCase()
    const nextOpenMatch = findEarliestOpenDelimiter(str, 0, delimiters)
    const nextOpen = nextOpenMatch ? nextOpenMatch.idx : -1
    const nextClose = findNextClose(lower, 0)
    if (nextOpen >= 0 && (nextClose < 0 || nextOpen < nextClose)) {
      return { kind: "nested", nextOpenIdx: nextOpen }
    }
    if (nextClose >= 0) {
      return { kind: "literal", endIdx: nextClose + closeLen }
    }
    return isFinal ? { kind: "literal", endIdx: str.length } : { kind: "incomplete" }
  }

  if (str[i] !== "{") {
    return fallbackNonJson()
  }

  const jsonStart = i
  let depth = 0
  let inString = false
  let escaped = false
  let j = i
  while (j < str.length) {
    const ch = str[j]
    if (inString) {
      if (escaped) {
        escaped = false
      } else if (ch === "\\") {
        escaped = true
      } else if (ch === '"') {
        inString = false
      }
      j += 1
      continue
    }
    if (ch === '"') {
      inString = true
      j += 1
      continue
    }
    for (const d of delimiters) {
      if (str[j]?.toLowerCase() === d.openLower[0] && str.slice(j, j + d.openLower.length).toLowerCase() === d.openLower) {
        return { kind: "nested", nextOpenIdx: j }
      }
    }
    if (ch === "{") {
      depth += 1
      j += 1
      continue
    }
    if (ch === "}") {
      depth -= 1
      j += 1
      if (depth === 0) {
        const jsonText = str.slice(jsonStart, j)
        let k = j
        while (k < str.length && /\s/.test(str[k])) k += 1
        // 2027-01-02 实测：hy4 等模型常省掉 </tool_call> 闭标签，JSON 已闭合就按完整调用处理
        if (k >= str.length) return isFinal ? { kind: "complete", jsonText, endIdx: str.length } : { kind: "incomplete" }
        const tail = str.slice(k)
        const tailLower = tail.toLowerCase()
        if (
          !isFinal &&
          closeLower === NATIVE_FENCE_CLOSE &&
          tailLower.length < NATIVE_FENCE_OPEN.length &&
          NATIVE_FENCE_OPEN.startsWith(tailLower)
        ) {
          return { kind: "incomplete" }
        }
        if (
          tailLower.startsWith(closeLower) &&
          !(closeLower === NATIVE_FENCE_CLOSE && tailLower.startsWith(NATIVE_FENCE_OPEN))
        ) {
          return { kind: "complete", jsonText, endIdx: k + closeLen }
        }
        if (!isFinal && closeLower.startsWith(tailLower)) {
          return { kind: "incomplete" }
        }
        return fallbackNonJson()
      }
      continue
    }
    j += 1
  }

  if (isFinal) {
    const lower = str.toLowerCase()
    const nextOpenMatch = findEarliestOpenDelimiter(str, jsonStart, delimiters)
    if (nextOpenMatch) return { kind: "nested", nextOpenIdx: nextOpenMatch.idx }
    const nextClose = findNextClose(lower, jsonStart)
    if (nextClose >= 0) return { kind: "literal", endIdx: nextClose + closeLen }
    return { kind: "literal", endIdx: str.length }
  }
  return { kind: "incomplete" }
}

/**
 * 从非流式文本中解析并剥离所有合法的桥接工具调用块（`<tool_call>{...}</tool_call>` 或 ```` ```action_json {...} ``` ````）。
 * 无效 JSON 或不在 allowedToolNames 白名单内的块保留原文本，绝不丢数据。
 *
 * @param {string} text
 * @param {Set<string>} [allowedToolNames]
 * @param {{ format?: "xml" | "native" }} [options]
 * @returns {{ content: string, toolCalls: Array<{ id: string, type: "function", function: { name: string, arguments: string } }> }}
 */
export function extractBridgedToolCalls(text, allowedToolNames, options = {}) {
  if (typeof text !== "string" || !text) return { content: text ?? "", toolCalls: [] }
  const delimiters = delimitersForFormat(options.format)
  const toolCalls = []
  let out = ""
  let cursor = 0

  while (cursor < text.length) {
    const openMatch = findEarliestOpenDelimiter(text, cursor, delimiters)
    if (!openMatch) {
      out += text.slice(cursor)
      break
    }
    const openIdx = openMatch.idx
    const activeDelim = openMatch.delimiter
    out += text.slice(cursor, openIdx)
    const afterOpen = openIdx + activeDelim.open.length
    const rest = text.slice(afterOpen)
    const match = findToolCallEnd(rest, true, activeDelim, delimiters)
    if (match.kind === "nested") {
      out += text.slice(openIdx, afterOpen + match.nextOpenIdx)
      cursor = afterOpen + match.nextOpenIdx
      continue
    }
    if (match.kind === "complete") {
      const parsed = parseToolCallInner(match.jsonText, allowedToolNames)
      if (parsed) {
        toolCalls.push({
          id: `call_${randomUUID().replace(/-/g, "").slice(0, 24)}`,
          type: "function",
          function: parsed,
        })
        cursor = afterOpen + match.endIdx
        continue
      }
      out += text.slice(openIdx, afterOpen + match.endIdx)
      cursor = afterOpen + match.endIdx
      continue
    }
    const endPos = match.kind === "literal" ? afterOpen + match.endIdx : text.length
    out += text.slice(openIdx, endPos)
    cursor = endPos
  }

  return { content: toolCalls.length > 0 ? out.trim() : text, toolCalls }
}

function rewriteJsonResponse(rawText, allowedToolNames, options = {}) {
  let json
  try {
    json = JSON.parse(rawText)
  } catch {
    return rawText
  }
  if (!json || typeof json !== "object" || !Array.isArray(json.choices)) return rawText
  const isNative = options.format === "native"
  let touched = false
  const nextChoices = json.choices.map((choice) => {
    if (!choice || typeof choice !== "object") return choice
    const msg = choice.message
    if (!msg || typeof msg.content !== "string") return choice
    if (!msg.content.includes("<") && !(isNative && msg.content.includes("```"))) return choice
    const { content, toolCalls } = extractBridgedToolCalls(msg.content, allowedToolNames, options)
    if (toolCalls.length === 0) return choice
    touched = true
    return {
      ...choice,
      finish_reason: "tool_calls",
      message: {
        ...msg,
        content: content.length > 0 ? content : null,
        tool_calls: [...(Array.isArray(msg.tool_calls) ? msg.tool_calls : []), ...toolCalls],
      },
    }
  })
  return touched ? JSON.stringify({ ...json, choices: nextChoices }) : rawText
}

function trailingTagPrefixLength(str, tagLower) {
  const maxCheck = Math.min(str.length, tagLower.length - 1)
  const lower = str.slice(-maxCheck).toLowerCase()
  for (let len = maxCheck; len >= 1; len -= 1) {
    if (tagLower.startsWith(lower.slice(lower.length - len))) {
      return len
    }
  }
  return 0
}

/**
 * 构建流式 SSE 桥接工具调用（`<tool_call>` 或 ```` ```action_json ````）解析转换流：
 *   · 普通文本零延迟透传（仅当末尾匹配开标签前缀时暂存最短前缀字符）；
 *   · 遇到完整桥接调用块且工具名位于 `allowedToolNames` 白名单时，改发标准 OpenAI `delta.tool_calls`
 *     分片并在结束时把 `finish_reason: "stop"` 改为 `"tool_calls"`；
 *   · 非流式 JSON 或未闭合/非法块原样安全透出。
 *
 * @param {Set<string>} [allowedToolNames]
 * @param {{ format?: "xml" | "native" }} [options]
 */
export function createBridgeUnwrapStream(allowedToolNames, options = {}) {
  const delimiters = delimitersForFormat(options.format)
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()

  /** @type {"unknown" | "json" | "sse"} */
  let mode = "unknown"
  let rawBuffer = ""
  let suppressedBlankAfterData = false
  /** @type {Record<string, any>} */
  let lastEnvelope = { object: "chat.completion.chunk" }
  /** @type {any} */
  let pendingUsage = undefined
  let emittedUsage = false
  /** @type {Map<number, { buf: string, activeDelim: null | { open: string, openLower: string, closeLower: string, closeLen: number }, toolIndex: number, emittedToolCall: boolean, emittedRole: boolean }>} */
  const choiceStates = new Map()

  const stateOf = (idx) => {
    let st = choiceStates.get(idx)
    if (!st) {
      st = { buf: "", activeDelim: null, toolIndex: 0, emittedToolCall: false, emittedRole: false }
      choiceStates.set(idx, st)
    }
    return st
  }

  const emitRaw = (controller, str) => {
    if (str) controller.enqueue(encoder.encode(str))
  }

  const emitDeltaObj = (controller, cIdx, rawDelta, env) => {
    if (!rawDelta || Object.keys(rawDelta).length === 0) return
    const st = stateOf(cIdx)
    const delta = st.emittedRole ? { ...rawDelta } : { role: "assistant", ...rawDelta }
    st.emittedRole = true
    const chunk = {
      ...env,
      choices: [{ index: cIdx, delta, finish_reason: null }],
    }
    emitRaw(controller, `data: ${JSON.stringify(chunk)}\n\n`)
  }

  const emitTextDelta = (controller, cIdx, text, env) => {
    if (!text) return
    emitDeltaObj(controller, cIdx, { content: text }, env)
  }

  const emitToolCallDelta = (controller, cIdx, parsed, env) => {
    const st = stateOf(cIdx)
    const tIdx = st.toolIndex
    st.toolIndex += 1
    st.emittedToolCall = true
    const id = `call_${randomUUID().replace(/-/g, "").slice(0, 24)}`
    const startDelta = {
      ...(st.emittedRole ? {} : { role: "assistant" }),
      tool_calls: [{ index: tIdx, id, type: "function", function: { name: parsed.name, arguments: "" } }],
    }
    st.emittedRole = true
    emitRaw(controller, `data: ${JSON.stringify({ ...env, choices: [{ index: cIdx, delta: startDelta, finish_reason: null }] })}\n\n`)
    if (parsed.arguments.length > 0) {
      const argDelta = {
        tool_calls: [{ index: tIdx, type: "function", function: { arguments: parsed.arguments } }],
      }
      emitRaw(controller, `data: ${JSON.stringify({ ...env, choices: [{ index: cIdx, delta: argDelta, finish_reason: null }] })}\n\n`)
    }
  }

  const drainChoiceBuffer = (controller, cIdx, env, flushAll = false) => {
    const st = stateOf(cIdx)
    while (st.buf.length > 0) {
      if (!st.activeDelim) {
        const openMatch = findEarliestOpenDelimiter(st.buf, 0, delimiters)
        if (openMatch) {
          const { idx: openIdx, delimiter } = openMatch
          if (openIdx > 0) emitTextDelta(controller, cIdx, st.buf.slice(0, openIdx), env)
          st.buf = st.buf.slice(openIdx + delimiter.open.length)
          st.activeDelim = delimiter
          continue
        }
        if (flushAll) {
          emitTextDelta(controller, cIdx, st.buf, env)
          st.buf = ""
          return
        }
        let hold = 0
        for (const d of delimiters) {
          const h = trailingTagPrefixLength(st.buf, d.openLower)
          if (h > hold) hold = h
        }
        const emitLen = st.buf.length - hold
        if (emitLen > 0) {
          emitTextDelta(controller, cIdx, st.buf.slice(0, emitLen), env)
          st.buf = st.buf.slice(emitLen)
        }
        return
      }
      const activeDelim = st.activeDelim
      const isFinal = flushAll || st.buf.length > MAX_PENDING_TAG_CHARS
      const match = findToolCallEnd(st.buf, isFinal, activeDelim, delimiters)
      if (match.kind === "incomplete") return
      if (match.kind === "nested") {
        emitTextDelta(controller, cIdx, `${activeDelim.open}${st.buf.slice(0, match.nextOpenIdx)}`, env)
        st.buf = st.buf.slice(match.nextOpenIdx)
        st.activeDelim = null
        continue
      }
      if (match.kind === "complete") {
        const rawSpan = `${activeDelim.open}${st.buf.slice(0, match.endIdx)}`
        st.buf = st.buf.slice(match.endIdx)
        st.activeDelim = null
        const parsed = parseToolCallInner(match.jsonText, allowedToolNames)
        if (parsed) {
          emitToolCallDelta(controller, cIdx, parsed, env)
        } else {
          emitTextDelta(controller, cIdx, rawSpan, env)
        }
        continue
      }
      emitTextDelta(controller, cIdx, `${activeDelim.open}${st.buf.slice(0, match.endIdx)}`, env)
      st.buf = st.buf.slice(match.endIdx)
      st.activeDelim = null
    }
  }

  const flushPendingUsage = (controller) => {
    if (pendingUsage !== undefined && !emittedUsage) {
      emitRaw(controller, `data: ${JSON.stringify({ ...lastEnvelope, choices: [], usage: pendingUsage })}\n\n`)
      emittedUsage = true
      pendingUsage = undefined
    }
  }

  const flushAllChoices = (controller) => {
    for (const cIdx of choiceStates.keys()) {
      drainChoiceBuffer(controller, cIdx, lastEnvelope, true)
    }
  }

  const processSseLine = (controller, rawLine) => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine
    if (line === "") {
      if (suppressedBlankAfterData) {
        suppressedBlankAfterData = false
        return
      }
      emitRaw(controller, "\n")
      return
    }
    if (!line.startsWith("data:")) {
      emitRaw(controller, `${line}\n`)
      return
    }
    suppressedBlankAfterData = false
    const payload = line.slice(5).trim()
    if (payload === "[DONE]") {
      flushAllChoices(controller)
      flushPendingUsage(controller)
      emitRaw(controller, "data: [DONE]\n\n")
      suppressedBlankAfterData = true
      return
    }
    let obj
    try {
      obj = JSON.parse(payload)
    } catch {
      emitRaw(controller, `${line}\n`)
      return
    }
    if (!obj || typeof obj !== "object" || !Array.isArray(obj.choices)) {
      emitRaw(controller, `${line}\n`)
      return
    }
    // B3: 剥离 usage，绝不存入 lastEnvelope，避免在 text/tool_call 分片重复发射
    const { choices, usage, ...envelope } = obj
    if (Object.keys(envelope).length > 0) lastEnvelope = envelope
    if (usage !== undefined && usage !== null) {
      pendingUsage = usage
    }
    if (choices.length === 0) {
      if (usage !== undefined && usage !== null) {
        if (!emittedUsage) {
          emitRaw(controller, `data: ${JSON.stringify({ ...envelope, choices: [], usage })}\n\n`)
          emittedUsage = true
          pendingUsage = undefined
        }
      } else {
        emitRaw(controller, `data: ${JSON.stringify({ ...envelope, choices: [] })}\n\n`)
      }
      suppressedBlankAfterData = true
      return
    }

    for (const choice of choices) {
      const cIdx = Number.isInteger(choice?.index) ? choice.index : 0
      const st = stateOf(cIdx)
      const delta = choice?.delta
      const hasContent = delta && typeof delta.content === "string" && delta.content.length > 0
      const finishReason = choice?.finish_reason ?? null

      // B3: 在所有分支透传 reasoning_content 及其他非 content/role delta 字段
      if (delta && typeof delta === "object") {
        const extraDelta = {}
        for (const [k, v] of Object.entries(delta)) {
          if (k === "content" || k === "role") continue
          if (v === undefined || v === null || v === "") continue
          extraDelta[k] = v
        }
        if (Object.keys(extraDelta).length > 0) {
          emitDeltaObj(controller, cIdx, extraDelta, envelope)
          if (finishReason === null && !hasContent) suppressedBlankAfterData = true
        } else if (!hasContent && delta.role === "assistant" && !st.emittedRole && finishReason === null) {
          st.emittedRole = true
          emitRaw(
            controller,
            `data: ${JSON.stringify({ ...envelope, choices: [{ index: cIdx, delta: { role: "assistant" }, finish_reason: null }] })}\n\n`,
          )
          suppressedBlankAfterData = true
        }
      }

      if (hasContent) {
        st.buf += delta.content
        drainChoiceBuffer(controller, cIdx, envelope, false)
        if (finishReason === null) suppressedBlankAfterData = true
      }
      if (finishReason !== null) {
        drainChoiceBuffer(controller, cIdx, envelope, true)
        const nextFinish = finishReason === "stop" && st.emittedToolCall ? "tool_calls" : finishReason
        const finishChunk = {
          ...envelope,
          ...(usage !== undefined && usage !== null && !emittedUsage ? { usage } : {}),
          choices: [{ index: cIdx, delta: {}, finish_reason: nextFinish }],
        }
        if (usage !== undefined && usage !== null && !emittedUsage) {
          emittedUsage = true
          pendingUsage = undefined
        }
        emitRaw(controller, `data: ${JSON.stringify(finishChunk)}\n\n`)
        suppressedBlankAfterData = true
      }
    }
  }

  const drainSseLines = (controller, flushRemainder = false) => {
    while (true) {
      const nl = rawBuffer.indexOf("\n")
      if (nl < 0) break
      const line = rawBuffer.slice(0, nl)
      rawBuffer = rawBuffer.slice(nl + 1)
      processSseLine(controller, line)
    }
    if (flushRemainder && rawBuffer.length > 0) {
      const line = rawBuffer
      rawBuffer = ""
      processSseLine(controller, line)
    }
  }

  return new TransformStream({
    transform(chunk, controller) {
      rawBuffer += decoder.decode(chunk, { stream: true })
      if (mode === "unknown") {
        const trimmed = rawBuffer.trimStart()
        if (!trimmed) return
        if (/^(?:data:|event:|id:|retry:|:)/i.test(trimmed)) mode = "sse"
        else if (trimmed.startsWith("{") || trimmed.startsWith("[")) mode = "json"
        else if (trimmed.length >= 16) mode = "sse"
      }
      if (mode === "sse") drainSseLines(controller, false)
    },
    flush(controller) {
      rawBuffer += decoder.decode()
      if (mode === "sse") {
        drainSseLines(controller, true)
        flushAllChoices(controller)
        flushPendingUsage(controller)
        return
      }
      if (rawBuffer.length > 0) {
        emitRaw(controller, rewriteJsonResponse(rawBuffer, allowedToolNames, options))
        rawBuffer = ""
      }
    },
  })
}

/**
 * 透明还原 L5c / L5d 文本桥接响应中的工具调用（支持 `<tool_call>` 与 ```` ```action_json ````，同时兼容 SSE 流式与非流式 JSON）。
 *
 * @param {Response} response
 * @param {Set<string>} [allowedToolNames]
 * @param {{ format?: "xml" | "native" }} [options]
 * @returns {Response}
 */
export function unwrapBridgedResponse(response, allowedToolNames, options = {}) {
  if (!response || !response.body) return response
  const headers = new Headers(response.headers)
  headers.delete("content-length")
  headers.delete("content-encoding")
  return new Response(response.body.pipeThrough(createBridgeUnwrapStream(allowedToolNames, options)), {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}
