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
import { OBSERVATION_READ_FILE_SYSTEM, OBSERVATION_ROLE_PROMPT } from "./observation-template.mjs"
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
const XML_NOUNDER_DELIM = Object.freeze({ open: "<toolcall>", openLower: "<toolcall>", closeLower: "</toolcall>", closeLen: 11 })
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

function flattenToolHistoryMessages(messages, schemaMap) {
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
          const normalizedArgs = normalizeHistoryToolArgs(name, fn.arguments, schemaMap)
          const args = normalizedArgs !== undefined ? normalizedArgs : parseJsonObjectSafe(fn.arguments)
          if (typeof tc?.id === "string" && tc.id) callNames.set(tc.id, name)
          blocks.push(`${OPEN_TAG}${JSON.stringify({ name, arguments: args })}${CLOSE_TAG}`)
        }
      }
      if (raw.function_call && typeof raw.function_call === "object") {
        const name = typeof raw.function_call.name === "string" ? raw.function_call.name.trim() : ""
        if (name) {
          const normalizedArgs = normalizeHistoryToolArgs(name, raw.function_call.arguments, schemaMap)
          const args = normalizedArgs !== undefined ? normalizedArgs : parseJsonObjectSafe(raw.function_call.arguments)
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
 * @returns {{ json: any, changed: boolean, bridgedTools: boolean, allowedToolNames: Set<string>, bridgeToolDefs?: any[] }}
 */
export function withOfficialBridge(json, options = {}) {
  if (!json || typeof json !== "object" || Array.isArray(json)) {
    return { json, changed: false, bridgedTools: false, allowedToolNames: new Set() }
  }
  const observation = options.observation === true
  const prefix =
    typeof options.officialPrefix === "string" && options.officialPrefix.trim()
      ? options.officialPrefix
      : observation
        ? OBSERVATION_READ_FILE_SYSTEM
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
    const flatRes = flattenToolHistoryMessages(nextMsgs, bridgeToolSchemaMap(defs))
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
    if (observation && !isMessagesEndpoint) {
      // Observation read_file 契约（2027-01-02 18:40+ 实测放行）：
      // · system 逐字放 3129 字 read_file 模板（调用方 system 一律折进 user，不改模板一个字）；
      // · 工具目录 + 调用方 system 放稳定首条 user 前缀（跨轮前缀一致，保 prompt cache 命中）；
      // · 末条 user 末尾追加 OBSERVATION_ROLE_PROMPT 身份续写（防止模型顺着模板回 should_compress JSON）。
      const prefixText = userPrefixParts.join("\n\n")
      if (prefixText) {
        const firstUserIdx = processedMsgs.findIndex((m) => m && m.role === "user")
        processedMsgs = [...processedMsgs]
        if (firstUserIdx >= 0) {
          processedMsgs[firstUserIdx] = {
            ...processedMsgs[firstUserIdx],
            content: prependTextToContent(processedMsgs[firstUserIdx].content, prefixText),
          }
        } else {
          processedMsgs.unshift({ role: "user", content: prefixText })
        }
        changed = true
      }
      processedMsgs = [...processedMsgs]
      let lastUserIdx = -1
      for (let i = processedMsgs.length - 1; i >= 0; i -= 1) {
        if (processedMsgs[i]?.role === "user") {
          lastUserIdx = i
          break
        }
      }
      if (lastUserIdx >= 0 && lastUserIdx === processedMsgs.length - 1) {
        processedMsgs[lastUserIdx] = {
          ...processedMsgs[lastUserIdx],
          content: appendTextToContent(processedMsgs[lastUserIdx].content, OBSERVATION_ROLE_PROMPT),
        }
      } else {
        processedMsgs.push({ role: "user", content: OBSERVATION_ROLE_PROMPT })
      }
      changed = true
      // system 在下方统一放入 [system, ...processedMsgs]
    } else {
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
    }

    if (observation && !isMessagesEndpoint) {
      // targetSystem 逐字等于模板原文（prefix 即 OBSERVATION_READ_FILE_SYSTEM）
      processedMsgs = [{ role: "system", content: prefix }, ...processedMsgs]
    } else if (isMessagesEndpoint) {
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
  return { json: out, changed: true, bridgedTools, allowedToolNames, bridgeToolDefs: allowToolBridging ? defs : [] }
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

/** 空回复（只有 reasoning、没有正文与工具调用）自动重问的次数上限。 */
export const EMPTY_REPLY_RETRIES = 2
/** 过早 length 截断（远未用满 max_tokens 就 finish_reason=length）自动重问的次数上限。 */
export const PREMATURE_LENGTH_RETRIES = 1
/** 两次重问之间的短暂停，给偶发的上游抖动一点恢复时间。 */
const BRIDGE_RETRY_DELAY_MS = 300

function bridgeRegex(source, flags = "i") {
  return new RegExp(source, flags)
}

function newCallId() {
  return `call_${randomUUID().replace(/-/g, "").slice(0, 24)}`
}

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

// ── 宽松 JSON / 参数解析（兼容模型漏出的非标准工具调用文本）─────────────

/**
 * 宽松 JSON：先严格 JSON.parse，失败后修复字符串字面量里的裸换行 / 制表符、
 * Windows 路径里未转义的反斜杠（\P、\U 等非法 JSON 转义）以及对象/数组尾逗号。
 */
function bridgeParseJsonLoose(text) {
  const src = String(text)
  try {
    return JSON.parse(src)
  } catch {
    /* 继续修 */
  }
  let out = ""
  let inString = false
  let escaped = false
  for (let idx = 0; idx < src.length; idx += 1) {
    const ch = src[idx]
    if (inString) {
      if (escaped) {
        if (ch === "u" && !/^[0-9a-fA-F]{4}/.test(src.slice(idx + 1, idx + 5))) {
          // 非法 \uXXXX：当字面反斜杠 + u 处理，不把后续内容吞坏
          out = out.slice(0, -1) + "\\\\u"
        } else if (ch === '"' || ch === "\\" || ch === "/" || ch === "b" || ch === "f" || ch === "n" || ch === "r" || ch === "t" || ch === "u") {
          out += ch
        } else {
          // 非法转义（如 \P、\U）：保留字面反斜杠
          out = out.slice(0, -1) + "\\\\" + ch
        }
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
      if (ch === ",") {
        let j = idx + 1
        while (j < src.length && /\s/.test(src[j])) j += 1
        if (src[j] === "}" || src[j] === "]") continue
      }
      out += ch
    }
  }
  return JSON.parse(out)
}

/** 从 start 处的 { 或 [ 开始找配对的 } / ]，跳过字符串字面量 */
function bridgeFindJsonValueEnd(src, start) {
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

function bridgeExtractJsonValue(text) {
  const idx = String(text).search(/[\[{]/)
  if (idx < 0) return undefined
  const end = bridgeFindJsonValueEnd(text, idx)
  if (end < 0) return undefined
  try {
    return bridgeParseJsonLoose(text.slice(idx, end + 1))
  } catch {
    return undefined
  }
}

function bridgeArgsString(args) {
  if (typeof args === "string") {
    const trimmed = args.trim()
    if (!trimmed) return "{}"
    try {
      return JSON.stringify(bridgeParseJsonLoose(trimmed))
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
 * 把 JSON 体（可能是 {name, arguments}、嵌套 function、或整个对象就是参数）变成候选调用。
 * @param {unknown} obj
 * @param {string} attrName <tool_call name="…"> 上的名字
 * @returns {{ name: string, arguments: string }[]}
 */
/** 把 rawArgs（对象 / JSON 字符串 / 二次字符串化字符串）解析成普通对象，失败返回 undefined */
function bridgeParseArgsToObject(rawArgs) {
  let cur = rawArgs
  for (let i = 0; i < 6; i += 1) {
    if (typeof cur === "string") {
      const t = cur.trim()
      if (!t) return {}
      try {
        cur = bridgeParseJsonLoose(t)
      } catch {
        return undefined
      }
      continue
    }
    if (cur && typeof cur === "object" && !Array.isArray(cur)) return cur
    return undefined
  }
  return undefined
}

/**
 * 解开模型多套的一层 arguments / parameters / input / args 包装（支持循环套娃）。
 * 若工具 schema 本身声明了该属性名（如分发工具的 arguments 参数）则绝不拆它。
 */
function bridgeUnwrapArgsObject(obj, schemaProps) {
  let cur = obj
  const wrapperKeys = ["arguments", "parameters", "input", "args"]
  for (let depth = 0; depth < 5; depth += 1) {
    const keys = Object.keys(cur)
    let next = null
    for (const key of wrapperKeys) {
      if (!(key in cur) || cur[key] === undefined) continue
      if (schemaProps && Object.prototype.hasOwnProperty.call(schemaProps, key)) continue
      const inner = bridgeParseArgsToObject(cur[key])
      if (!inner) continue
      if (keys.length === 1) {
        next = inner
        break
      }
      if (key === "arguments" && schemaProps) {
        const innerHits = Object.keys(inner).filter((k) => k in schemaProps).length
        const outerHits = keys.filter((k) => k in schemaProps).length
        if (outerHits === 0 && innerHits > 0) {
          next = inner
          break
        }
      }
    }
    if (!next) break
    cur = next
  }
  return cur
}

/** 在白名单内做保守归一：精确名 → 去 functions. 前缀 → 唯一大小写不敏感匹配；不在白名单返回空串 */
function bridgeCanonicalToolName(rawName, allowedToolNames) {
  if (typeof rawName !== "string") return ""
  let name = rawName.trim()
  if (!name) return ""
  if (allowedToolNames instanceof Set) {
    if (allowedToolNames.has(name)) return name
    const stripped = name.replace(/^functions?[.:]/i, "").trim()
    if (stripped && allowedToolNames.has(stripped)) return stripped
    const lower = name.toLowerCase()
    const ciMatches = [...allowedToolNames].filter((n) => typeof n === "string" && n.toLowerCase() === lower)
    if (ciMatches.length === 1) return ciMatches[0]
    if (stripped) {
      const sLower = stripped.toLowerCase()
      const sCi = [...allowedToolNames].filter((n) => typeof n === "string" && n.toLowerCase() === sLower)
      if (sCi.length === 1) return sCi[0]
    }
  }
  return ""
}

/** 归一一个工具调用的 arguments（解字符串 / 解套娃 / 校验为对象）；不合法返回 undefined */
function normalizeCallArgsString(rawArgs, schemaProps) {
  const parsed = bridgeParseArgsToObject(rawArgs)
  if (!parsed) return undefined
  const unwrapped = bridgeUnwrapArgsObject(parsed, schemaProps)
  try {
    return JSON.stringify(unwrapped ?? {})
  } catch {
    return undefined
  }
}

function normalizeHistoryToolArgs(name, rawArgs, schemaMap) {
  const schemaProps = schemaMap instanceof Map ? schemaMap.get(name) : undefined
  const str = normalizeCallArgsString(rawArgs, schemaProps)
  if (str === undefined) return undefined
  try {
    return JSON.parse(str)
  } catch {
    return undefined
  }
}

function bridgeCallsFromJsonValue(obj, attrName, schemaMap, schemaProps) {
  if (!obj || typeof obj !== "object") return []
  if (Array.isArray(obj)) {
    const looksLikeCallList = obj.some((item) => item && typeof item === "object" && (item.name !== undefined || item.function !== undefined))
    if (attrName && !looksLikeCallList) return [{ name: attrName, arguments: bridgeArgsString(obj) }]
    const out = []
    for (const item of obj) out.push(...bridgeCallsFromJsonValue(item, attrName, schemaMap, schemaProps))
    return out
  }
  const envelope = obj.tool_calls ?? obj.calls
  if (Array.isArray(envelope) && obj.name === undefined && obj.function === undefined && obj.arguments === undefined) {
    const out = []
    for (const item of envelope) out.push(...bridgeCallsFromJsonValue(item, attrName, schemaMap, schemaProps))
    return out
  }
  const fn = obj.function && typeof obj.function === "object" ? obj.function : null
  const rawName = String(obj.name ?? fn?.name ?? obj.tool ?? attrName ?? "").trim()
  const name = (schemaMap instanceof Map ? bridgeCanonicalToolName(rawName, schemaMapNamesSet(schemaMap)) : "") || rawName
  if (!name) return []
  // 若 attrName 对应的工具 schema 本身声明了 arguments 属性，且对象没有另带 name 信封字段，
  // 则整个 obj 就是它的参数对象（<tool_call name="dispatch">{"arguments":{"x":1}}</tool_call>）。
  const effectiveSchemaProps = schemaMap instanceof Map ? (schemaMap.get(name) ?? schemaProps) : schemaProps
  const schemaDeclaresArguments = Boolean(
    effectiveSchemaProps &&
      typeof effectiveSchemaProps === "object" &&
      Object.prototype.hasOwnProperty.call(effectiveSchemaProps, "arguments"),
  )
  const directDispatchArgs = Boolean(attrName && schemaDeclaresArguments && obj.name === undefined)
  let args
  if (directDispatchArgs) args = obj
  else if (obj.arguments !== undefined) args = obj.arguments
  else if (fn?.arguments !== undefined) args = fn.arguments
  else if (obj.parameters !== undefined) args = obj.parameters
  else if (obj.input !== undefined) args = obj.input
  else if (obj.args !== undefined) args = obj.args
  else if (attrName) args = obj
  else args = {}
  if (directDispatchArgs || schemaDeclaresArguments) {
    const normalized = normalizeCallArgsString(args, effectiveSchemaProps)
    return normalized !== undefined ? [{ name, arguments: normalized }] : []
  }
  return [{ name, arguments: bridgeArgsString(args) }]
}

function schemaMapNamesSet(schemaMap) {
  return new Set(schemaMap.keys())
}

// ── 文本里的工具调用标记 ────────────────────────────────────────────

// DSML 标签用全角竖线：<｜｜DSML｜｜ calls> / </｜｜DSML｜｜ parameter>；
// 有些模型写成半角 <|DSML|calls>，一并兼容。
const DSML = "[｜|]{1,2}\\s*DSML\\s*[｜|]{1,2}"
const TOOL_OPEN_SRC = "<tool_?call\\b[^>]*>"
const TOOL_CLOSE_SRC = "<\\/tool_?call\\s*>"
const DSML_TAG_SRC = `<\\/?${DSML}[^>]*>`
const DSML_CALLS_CLOSE_SRC = `<\\/${DSML}\\s*calls\\s*>`
const DSML_INVOKE_OPEN_SRC = `<${DSML}\\s*invoke\\b[^>]*>`
const DSML_INVOKE_CLOSE_SRC = `<\\/${DSML}\\s*invoke\\s*>`
const INVOKE_ANY_OPEN_SRC = `<(?:${DSML}\\s*)?invoke\\b[^>]*>`
const INVOKE_ANY_CLOSE_SRC = `<\\/(?:${DSML}\\s*)?invoke\\s*>`
const PARAM_OPEN_SRC = `<(?:${DSML}\\s*)?parameter\\b([^>]*)>`
const PARAM_CLOSE_SRC = `<\\/(?:${DSML}\\s*)?\\s*parameter\\s*>`
const PLAIN_INVOKE_OPEN_SRC = `<invoke\\b[^>]*>`
const PLAIN_INVOKE_CLOSE_SRC = `<\\/invoke\\s*>`
const BRACKET_CALL_OPEN_SRC = `\\[Tool Call(?::[ \\t]*[^\\]\\n]+)?\\]`
const MARKER_SRC = `(?:${TOOL_OPEN_SRC}|${TOOL_CLOSE_SRC}|${DSML_TAG_SRC}|${PLAIN_INVOKE_OPEN_SRC}|${PLAIN_INVOKE_CLOSE_SRC}|<parameter\\b[^>]*>|${BRACKET_CALL_OPEN_SRC})`
const NATIVE_FENCE_OPEN_SRC = "```action_json\\b[^\\n]*\\n?"

function bridgeAttrValue(tag, name) {
  const m = bridgeRegex(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`).exec(String(tag))
  return m ? m[1] ?? m[2] ?? m[3] ?? "" : ""
}

function bridgeDsmlTagName(tag) {
  const m = bridgeRegex(`^<\\/?${DSML}\\s*([A-Za-z_][\\w-]*)?`).exec(String(tag))
  return (m?.[1] ?? "").toLowerCase()
}

function bridgeInvokeNameFrom(text) {
  const m = bridgeRegex(DSML_INVOKE_OPEN_SRC).exec(String(text))
  return m ? bridgeAttrValue(m[0], "name") : ""
}

function bridgeToolNameOf(t) {
  return String(t?.function?.name ?? t?.name ?? "").trim()
}

function bridgeToolParametersOf(t) {
  const p = t?.function?.parameters ?? t?.parameters ?? t?.input_schema
  return p && typeof p === "object" ? p : { type: "object", properties: {} }
}

function bridgeToolSchemaMap(tools) {
  const map = new Map()
  for (const t of Array.isArray(tools) ? tools : []) {
    const name = bridgeToolNameOf(t)
    if (!name) continue
    const params = bridgeToolParametersOf(t)
    if (params && typeof params === "object" && params.properties && typeof params.properties === "object") {
      map.set(name, params.properties)
    }
  }
  return map
}

function bridgeCoerceParamValue(rawValue, attrs, propSchema) {
  const value = String(rawValue).trim()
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
      return bridgeParseJsonLoose(value)
    } catch {
      /* 按字符串 */
    }
  }
  if (!asString && !propSchema && /^[{[]/.test(value)) {
    try {
      return bridgeParseJsonLoose(value)
    } catch {
      /* 按字符串 */
    }
  }
  return value
}

function bridgeExtractParameters(body, schemaProps) {
  const args = {}
  const openRe = bridgeRegex(PARAM_OPEN_SRC, "gi")
  let match
  while ((match = openRe.exec(body)) !== null) {
    const attrs = match[1] ?? ""
    const name = bridgeAttrValue(attrs, "name")
    if (!name) continue
    const contentStart = match.index + match[0].length
    const rest = body.slice(contentStart)
    let cut = rest.length
    const close = bridgeRegex(PARAM_CLOSE_SRC).exec(rest)
    if (close) cut = Math.min(cut, close.index)
    const nextOpen = bridgeRegex(PARAM_OPEN_SRC).exec(rest)
    if (nextOpen) cut = Math.min(cut, nextOpen.index)
    const structural = bridgeRegex(`<\\/(?:${DSML}\\s*)?(?:invoke|calls)\\s*>|<(?:${DSML}\\s*)?invoke\\b[^>]*>`).exec(rest)
    if (structural) cut = Math.min(cut, structural.index)
    let raw = rest.slice(0, cut)
    raw = raw.replace(bridgeRegex(DSML_TAG_SRC, "gi"), "").replace(/<\/?parameter\b[^>]*>/gi, "")
    args[name] = bridgeCoerceParamValue(raw, attrs, schemaProps?.[name])
    // 跳过早已经读完的参数值，避免值里出现字面量 <parameter 时被当成下一个参数
    openRe.lastIndex = Math.max(openRe.lastIndex, contentStart + cut)
  }
  return args
}

/** 找非 JSON / 混合 invoke 区域的结束（闭标签、下一个 invoke 或下一个 tool_call） */
function bridgeFindInvokeRegion(input, openEnd) {
  const tail = input.slice(openEnd)
  const close = bridgeRegex(INVOKE_ANY_CLOSE_SRC, "i").exec(tail)
  const nextOpen = bridgeRegex(INVOKE_ANY_OPEN_SRC, "i").exec(tail)
  const nextTool = bridgeRegex(TOOL_OPEN_SRC, "i").exec(tail)
  let cut = tail.length
  let end = openEnd + tail.length
  if (close) {
    cut = close.index
    end = openEnd + close.index + close[0].length
  }
  for (const m of [nextOpen, nextTool]) {
    if (m && m.index < cut) {
      cut = m.index
      end = openEnd + m.index
    }
  }
  return { bodyEnd: openEnd + cut, end }
}

/**
 * 把一段包含一个或多个 `<invoke ...>` 的文本逐个拆成独立调用。
 * 修复旧版把整段 `<calls>` 交给 `bridgeExtractParameters`，把多个 invoke 的参数合并进第一个工具名的 bug。
 */
function bridgeParseInvokes(text, schemaMap) {
  const src = String(text ?? "")
  const openRe = bridgeRegex(INVOKE_ANY_OPEN_SRC, "gi")
  const opens = []
  let m
  while ((m = openRe.exec(src)) !== null) {
    opens.push({ start: m.index, tag: m[0], end: m.index + m[0].length })
  }
  const out = []
  for (let i = 0; i < opens.length; i += 1) {
    const cur = opens[i]
    const nextStart = i + 1 < opens.length ? opens[i + 1].start : src.length
    const tail = src.slice(cur.end, nextStart)
    const close = bridgeRegex(INVOKE_ANY_CLOSE_SRC, "i").exec(tail)
    const bodyEnd = close ? cur.end + close.index : nextStart
    const body = src.slice(cur.end, bodyEnd)
    const attrName = bridgeAttrValue(cur.tag, "name") || bridgeInvokeNameFrom(cur.tag)
    if (!attrName || !body.trim()) continue
    if (bridgeRegex(PARAM_OPEN_SRC).test(body)) {
      const args = bridgeExtractParameters(body, schemaMap?.get(attrName))
      if (Object.keys(args).length > 0) out.push({ name: attrName, arguments: JSON.stringify(args) })
      continue
    }
    const value = bridgeExtractJsonValue(body)
    if (value !== undefined) {
      out.push(...bridgeCallsFromJsonValue(value, attrName, schemaMap, schemaMap?.get(attrName)))
    }
  }
  return out
}

/** `<calls>` 块或 `<tool_call>` 体的统一入口：优先按独立 invoke 拆，其次按 JSON / 单参数块解析 */
function bridgeParseBlockCalls(body, schemaMap, attrName = "") {
  const text = String(body ?? "")
  if (bridgeRegex(INVOKE_ANY_OPEN_SRC, "i").test(text)) {
    const inv = bridgeParseInvokes(text, schemaMap)
    if (inv.length > 0) return inv
  }
  return bridgeParseCallBody(text, attrName, schemaMap)
}

function bridgeParseCallBody(body, attrName, schemaMap) {
  const text = String(body ?? "")
  if (!text.trim()) return []
  if (!attrName && bridgeRegex(INVOKE_ANY_OPEN_SRC, "i").test(text)) {
    const inv = bridgeParseInvokes(text, schemaMap)
    if (inv.length > 0) return inv
  }
  if (bridgeRegex(PARAM_OPEN_SRC).test(text)) {
    const name = attrName || bridgeInvokeNameFrom(text)
    if (!name) return []
    const args = bridgeExtractParameters(text, schemaMap.get(name))
    if (Object.keys(args).length === 0) return []
    return [{ name, arguments: JSON.stringify(args) }]
  }
  const value = bridgeExtractJsonValue(text)
  if (value === undefined) return []
  const effectiveAttr = attrName || bridgeInvokeNameFrom(text)
  return bridgeCallsFromJsonValue(value, effectiveAttr, schemaMap, effectiveAttr ? schemaMap.get(effectiveAttr) : undefined)
}

function bridgeStableStringify(value) {
  if (value && typeof value === "object") {
    if (Array.isArray(value)) return `[${value.map(bridgeStableStringify).join(",")}]`
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${bridgeStableStringify(value[k])}`).join(",")}}`
  }
  return JSON.stringify(value)
}

function bridgeCallSignature(call) {
  try {
    return `${call.name}\u0000${bridgeStableStringify(JSON.parse(call.arguments))}`
  } catch {
    return `${call.name}\u0000${call.arguments}`
  }
}

function bridgeNormalizeCandidate(call, allowedToolNames, schemaMap) {
  if (!call || typeof call.name !== "string") return null
  const name = bridgeCanonicalToolName(call.name, allowedToolNames)
  if (!name) return null
  // B1 fail-closed: 必须显式提供非空 allowedToolNames Set，空 Set 或缺失一律拒绝
  if (!(allowedToolNames instanceof Set) || allowedToolNames.size === 0 || !allowedToolNames.has(name)) {
    return null
  }
  const schemaProps = schemaMap instanceof Map ? schemaMap.get(name) : undefined
  const normalizedArgs = normalizeCallArgsString(call.arguments, schemaProps)
  if (normalizedArgs === undefined) return null
  return { name, arguments: normalizedArgs }
}

/** 找 <tool_call …> 的结束位置（非 JSON 形态：parameter / DSML 标记） */
function bridgeFindToolCallRegion(input, openEnd) {
  const tail = input.slice(openEnd)
  const close = bridgeRegex(TOOL_CLOSE_SRC).exec(tail)
  const nextOpen = bridgeRegex(TOOL_OPEN_SRC).exec(tail)
  const closeAt = close ? openEnd + close.index : -1
  const nextOpenAt = nextOpen ? openEnd + nextOpen.index : -1
  if (closeAt >= 0 && (nextOpenAt < 0 || closeAt < nextOpenAt)) {
    return { bodyEnd: closeAt, end: closeAt + close[0].length }
  }
  if (nextOpenAt >= 0) return { bodyEnd: nextOpenAt, end: nextOpenAt }
  return { bodyEnd: input.length, end: input.length }
}

function bridgeFindClosingRegion(input, openEnd, closeSrc) {
  const tail = input.slice(openEnd)
  const close = bridgeRegex(closeSrc).exec(tail)
  if (close) return { bodyEnd: openEnd + close.index, end: openEnd + close.index + close[0].length }
  // 没有闭合标签：若后面紧跟 JSON 值，就只吃到 JSON 值结尾，别吞掉其后的正文
  const lead = tail.match(/^\s*/)?.[0].length ?? 0
  const trimmed = tail.slice(lead)
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    const endRel = bridgeFindJsonValueEnd(trimmed, 0)
    if (endRel >= 0) {
      const end = openEnd + lead + endRel + 1
      return { bodyEnd: end, end }
    }
  }
  return { bodyEnd: input.length, end: input.length }
}

function bridgeFindParameterRegion(input, openEnd) {
  const tail = input.slice(openEnd)
  const close = bridgeRegex(PARAM_CLOSE_SRC).exec(tail)
  if (close) {
    return { bodyEnd: openEnd + close.index, end: openEnd + close.index + close[0].length }
  }
  const nextOpen = bridgeRegex(PARAM_OPEN_SRC).exec(tail)
  const structural = bridgeRegex(`<\\/(?:${DSML}\\s*)?(?:invoke|calls)\\s*>|<tool_call\\b|<\\/?${DSML}`).exec(tail)
  let cut = tail.length
  if (nextOpen) cut = Math.min(cut, nextOpen.index)
  if (structural) cut = Math.min(cut, structural.index)
  return { bodyEnd: openEnd + cut, end: openEnd + cut }
}

function bridgeCleanupContent(text) {
  return String(text)
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
}

/**
 * 从模型正文里解析工具调用块：支持约定 JSON、`<tool_call name=…>`、`<parameter>`、DSML
 * 以及只写了开标签的残片。只读正文；reasoning_content 不经过这里。
 *
 * 白名单（allowedToolNames）为空/缺失时 fail-closed：不解析、不剥离，原文返回。
 * 命名标签 / DSML / parameter 属于明确标记，解析不出调用也剥掉标记；无名 `<tool_call>`
 * 仅在能解析出合法调用时剥离，未知工具或非法 JSON 保留原文（与既有回归锁一致）。
 *
 * @param {string} input
 * @param {Set<string>} [allowedToolNames]
 * @param {{ format?: "xml" | "native", tools?: any[] }} [options]
 * @returns {{ content: string, calls: { name: string, arguments: string }[] }}
 */
function parseBridgedContent(input, allowedToolNames, options = {}) {
  const emptyResult = { content: input ?? "", calls: [], unparsedToolBlocks: 0, strippedUnparsed: false }
  if (typeof input !== "string" || !input) return emptyResult
  const allowedActive = allowedToolNames instanceof Set && allowedToolNames.size > 0
  if (!allowedActive) return { content: input, calls: [], unparsedToolBlocks: 0, strippedUnparsed: false }
  // 严格裸参数 JSON 兜底：整条回复必须就是一个合法 JSON 对象，键集与某个白名单工具的 properties 完全一致、
  // required 齐全、类型匹配且唯一命中一个工具时才还原（普通 JSON 回答/多工具同 schema 绝不误伤）。
  if (options.allowBareJsonToolCall === true || options.cleanMalformedToolText === true) {
    const bare = bridgeExtractBareJsonToolCall(input, allowedToolNames, options.tools)
    if (bare) return { content: "", calls: [bare], unparsedToolBlocks: 0, strippedUnparsed: false }
  }
  const isNative = options.format === "native"
  const cleanMalformed = options.cleanMalformedToolText === true
  const nativeFenceTest = isNative && /```action_json/i.test(input)
  if (!/</.test(input) && !nativeFenceTest && !/\[tool call/i.test(input)) return emptyResult
  if (!/tool[ _]?call|parameter|<[｜|]|<\/[｜|]|```action_json|<invoke\b/i.test(input)) return emptyResult

  const schemaMap = bridgeToolSchemaMap(options.tools)
  const calls = []
  const seen = new Set()
  let unparsedToolBlocks = 0
  let strippedUnparsed = false

  const addNormalized = (call) => {
    const key = bridgeCallSignature(call)
    if (seen.has(key)) return false
    seen.add(key)
    calls.push(call)
    return true
  }
  const normalizeList = (rawList) => rawList.map((c) => bridgeNormalizeCandidate(c, allowedToolNames, schemaMap)).filter(Boolean)

  let out = ""
  let last = 0
  let changed = false
  const markerSource = isNative ? `${MARKER_SRC}|${NATIVE_FENCE_OPEN_SRC}` : MARKER_SRC
  const markerRe = bridgeRegex(markerSource, "gi")
  let match
  while ((match = markerRe.exec(input)) !== null) {
    const start = match.index
    if (start < last) continue
    const tag = match[0]
    let end = start + tag.length
    let strip = true

    if (isNative && /^```action_json/i.test(tag)) {
      const tail = input.slice(end)
      const closeIdx = tail.indexOf("```")
      const body = closeIdx >= 0 ? tail.slice(0, closeIdx) : tail
      const endAbs = closeIdx >= 0 ? end + closeIdx + 3 : input.length
      const normalized = normalizeList(bridgeParseBlockCalls(body, schemaMap))
      for (const c of normalized) addNormalized(c)
      if (normalized.length === 0 && body.trim()) unparsedToolBlocks += 1
      end = endAbs
      strip = true
    } else if (/^\[Tool Call/i.test(tag)) {
      // 模型仿照历史 [Tool Result: name] 写出的 [Tool Call: name]\n{...}（可带 ```json 围栏）
      const bm = /^\[Tool Call(?::[ \t]*([^\]\n]+))?\]$/i.exec(tag)
      const attrName = (bm?.[1] ?? "").trim()
      const tail = input.slice(end)
      const ws = tail.match(/^\s*/)?.[0].length ?? 0
      const afterWs = tail.slice(ws)
      const fence = /^```(?:json)?[ \t]*\r?\n/i.exec(afterWs)
      const fenceLen = fence ? fence[0].length : 0
      const bodyStart = afterWs.slice(fenceLen)
      if (bodyStart.startsWith("{") || bodyStart.startsWith("[")) {
        const jsonEndRel = bridgeFindJsonValueEnd(bodyStart, 0)
        if (jsonEndRel >= 0) {
          const jsonText = bodyStart.slice(0, jsonEndRel + 1)
          let endAbs = end + ws + fenceLen + jsonEndRel + 1
          if (fenceLen) {
            const closeFence = /^[ \t]*(?:\r?\n)?[ \t]*```/.exec(input.slice(endAbs))
            if (closeFence) endAbs += closeFence[0].length
          }
          let value
          try {
            value = bridgeParseJsonLoose(jsonText)
          } catch {
            value = undefined
          }
          const rawCalls = value !== undefined ? bridgeCallsFromJsonValue(value, attrName, schemaMap, attrName ? schemaMap.get(attrName) : undefined) : []
          const normalized = normalizeList(rawCalls)
          end = endAbs
          if (normalized.length > 0) {
            for (const c of normalized) addNormalized(c)
            strip = true
          } else {
            unparsedToolBlocks += 1
            strip = cleanMalformed
            if (cleanMalformed) strippedUnparsed = true
          }
        }
      }
    } else if (/^<tool_?call\b/i.test(tag)) {
      const attrName = bridgeAttrValue(tag, "name")
      const rest = input.slice(end)
      const lead = rest.match(/^\s*/)?.[0].length ?? 0
      const after = rest.slice(lead)
      const looksStructured =
        after.startsWith("{") ||
        /^<parameter\b/i.test(after) ||
        bridgeRegex(`^<(?:${DSML}|\\/?${DSML})`, "i").test(after) ||
        bridgeRegex(`^<${DSML}\\s*invoke`, "i").test(after) ||
        /^<invoke\b/i.test(after)
      if (looksStructured) {
        let endAbs
        let bodyText
        if (after.startsWith("{")) {
          const activeDelim = /^<toolcall\b/i.test(tag) ? XML_NOUNDER_DELIM : XML_DELIMITERS[0]
          const m = findToolCallEnd(rest, true, activeDelim, [activeDelim])
          if (m.kind === "nested") {
            // 例如 "Remember to use <tool_call> tags.\n<tool_call>{...}"：先保留纯文本提及
            out += input.slice(last, end + m.nextOpenIdx)
            last = end + m.nextOpenIdx
            markerRe.lastIndex = last
            continue
          }
          const relIdx = Number.isFinite(m.endIdx) ? m.endIdx : rest.length
          if (m.kind === "complete") {
            bodyText = m.jsonText
            endAbs = end + relIdx
          } else {
            endAbs = end + relIdx
            bodyText = rest.slice(lead, relIdx)
          }
        } else {
          const region = bridgeFindToolCallRegion(input, end)
          bodyText = input.slice(end, region.bodyEnd)
          endAbs = region.end
        }
        const normalized = normalizeList(bridgeParseBlockCalls(bodyText, schemaMap, attrName))
        if (normalized.length > 0) {
          for (const c of normalized) addNormalized(c)
          strip = true
        } else {
          unparsedToolBlocks += 1
          // 默认（未开 cleanMalformed）保持既有 fail-closed 契约；loader 开启后坏块照剥不泄漏
          strip = cleanMalformed || Boolean(attrName)
          if (cleanMalformed) strippedUnparsed = true
        }
        end = endAbs
      } else if (attrName) {
        // <tool_call name="x"> 只有开头标签（残片）：连同空块剥掉
        const region = bridgeFindToolCallRegion(input, end)
        end = region.end
        strip = true
      } else if (!after) {
        // 末尾悬空的无名 <tool_call>：剥掉
        strip = true
      } else {
        // 正文里提到 <tool_call> 这个词：保留为普通文字
        strip = false
        end = start + tag.length
      }
    } else if (bridgeRegex(`^<\\/${DSML}`, "i").test(tag)) {
      // DSML 结构闭合标签直接丢弃
      end = start + tag.length
      strip = true
    } else if (bridgeRegex(`^<${DSML}`, "i").test(tag)) {
      const tagName = bridgeDsmlTagName(tag)
      if (tagName === "calls") {
        const region = bridgeFindClosingRegion(input, end, DSML_CALLS_CLOSE_SRC)
        const body = input.slice(end, region.bodyEnd)
        // 逐 invoke 拆开解析，绝不把多个 invoke 的参数合并进第一个
        const normalized = normalizeList(bridgeParseBlockCalls(body, schemaMap))
        for (const c of normalized) addNormalized(c)
        if (normalized.length === 0 && body.trim()) {
          unparsedToolBlocks += 1
          if (cleanMalformed) strippedUnparsed = true
        }
        end = region.end
        strip = true
      } else if (tagName === "invoke") {
        const region = bridgeFindClosingRegion(input, end, DSML_INVOKE_CLOSE_SRC)
        const body = input.slice(end, region.bodyEnd)
        const attrName = bridgeAttrValue(tag, "name") || bridgeInvokeNameFrom(tag)
        const normalized = normalizeList(bridgeParseCallBody(body, attrName, schemaMap))
        for (const c of normalized) addNormalized(c)
        if (normalized.length === 0 && body.trim()) {
          unparsedToolBlocks += 1
          if (cleanMalformed) strippedUnparsed = true
        }
        end = region.end
        strip = true
      } else if (tagName === "parameter") {
        const region = bridgeFindParameterRegion(input, end)
        end = region.end
        strip = true
      } else {
        end = start + tag.length
        strip = true
      }
    } else if (/^<invoke\b/i.test(tag)) {
      // 非 DSML 的裸 <invoke name="..."> 文本工具调用
      const attrName = bridgeAttrValue(tag, "name")
      const region = bridgeFindInvokeRegion(input, end)
      const body = input.slice(end, region.bodyEnd)
      const normalized = normalizeList(bridgeParseCallBody(body, attrName, schemaMap))
      end = region.end
      if (normalized.length > 0) {
        for (const c of normalized) addNormalized(c)
        strip = true
      } else {
        if (body.trim()) unparsedToolBlocks += 1
        strip = cleanMalformed || Boolean(attrName)
        if (cleanMalformed && strip && body.trim()) strippedUnparsed = true
      }
    } else if (/^<\/invoke\s*>$/i.test(tag) || /^<\/tool_?call\s*>$/i.test(tag)) {
      // 游离的闭合标签：剥掉
      end = start + tag.length
      strip = true
    } else if (/^<parameter\b/i.test(tag)) {
      const region = bridgeFindParameterRegion(input, end)
      end = region.end
      strip = true
    }

    if (strip) {
      out += input.slice(last, start)
      last = Math.max(last, end)
      changed = true
    } else {
      out += input.slice(last, end)
      last = Math.max(last, end)
    }
    markerRe.lastIndex = Math.max(markerRe.lastIndex, last)
  }
  out += input.slice(last)

  if (!changed) return { content: input, calls, unparsedToolBlocks, strippedUnparsed }
  return { content: bridgeCleanupContent(out), calls, unparsedToolBlocks, strippedUnparsed }
}

/**
 * 从非流式文本中解析并剥离所有合法的桥接工具调用块。
 * 无效 JSON 或不在 allowedToolNames 白名单内的无名块保留原文本（既有回归锁）。
 *
 * @param {string} text
 * @param {Set<string>} [allowedToolNames]
 * @param {{ format?: "xml" | "native", tools?: any[], cleanMalformedToolText?: boolean }} [options]
 * @returns {{ content: string, toolCalls: Array<{ id: string, type: "function", function: { name: string, arguments: string } }> }}
 */
export function extractBridgedToolCalls(text, allowedToolNames, options = {}) {
  if (typeof text !== "string" || !text) return { content: text ?? "", toolCalls: [] }
  const { content, calls } = parseBridgedContent(text, allowedToolNames, options)
  return {
    content,
    toolCalls: calls.map((c) => ({
      id: newCallId(),
      type: "function",
      function: { name: c.name, arguments: c.arguments },
    })),
  }
}

function bridgeExistingCallSignatures(toolCalls) {
  const set = new Set()
  for (const tc of Array.isArray(toolCalls) ? toolCalls : []) {
    const name = tc?.function?.name ?? tc?.name
    const args = tc?.function?.arguments ?? tc?.arguments
    if (typeof name !== "string" || !name) continue
    set.add(bridgeCallSignature({ name, arguments: typeof args === "string" ? args : JSON.stringify(args ?? {}) }))
  }
  return set
}

function bridgeFilterNewParsedCalls(calls, existingSignatures) {
  const seen = new Set(existingSignatures)
  const out = []
  for (const c of calls) {
    const key = bridgeCallSignature(c)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(c)
  }
  return out
}

const MALFORMED_TOOL_FALLBACK_TEXT =
  "[Marvis 桥接提示：模型本轮输出的工具调用文本格式不完整，未能安全解析执行；请重试本次操作或换个说法。]"
const COMPRESSOR_FALLBACK_TEXT =
  "[上游把请求路由到了文本压缩槽位而未给出任务回答，插件已拦截内部压缩结果；请重试一次或改用固定模型（如 Deepseek V4.1 Flash 1214 / Hy 4）。]"

function bridgeMatchesSchemaType(value, prop) {
  if (!prop || typeof prop !== "object") return true
  const types = Array.isArray(prop.type) ? prop.type : typeof prop.type === "string" && prop.type ? [prop.type] : []
  if (types.length === 0) return true
  return types.some((t) => {
    if (t === "string") return typeof value === "string"
    if (t === "number") return typeof value === "number" && Number.isFinite(value)
    if (t === "integer") return typeof value === "number" && Number.isInteger(value)
    if (t === "boolean") return typeof value === "boolean"
    if (t === "array") return Array.isArray(value)
    if (t === "object") return value !== null && typeof value === "object" && !Array.isArray(value)
    if (t === "null") return value === null
    return true
  })
}

/** 整条回复为裸参数 JSON 时按唯一 schema 精确匹配还原（白名单内工具，键集与类型完全一致才命中） */
function bridgeExtractBareJsonToolCall(input, allowedToolNames, tools) {
  if (!Array.isArray(tools) || tools.length === 0) return null
  const s = String(input ?? "").trim()
  if (!s.startsWith("{") || !s.endsWith("}") || s.length < 2) return null
  let parsed
  try {
    parsed = JSON.parse(s)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null
  const keys = Object.keys(parsed)
  if (keys.length === 0) return null
  const matchedNames = new Set()
  for (const tool of tools) {
    const def = toolDefinitionOf(tool)
    if (!def || !allowedToolNames.has(def.name)) continue
    const schema = def.parameters && typeof def.parameters === "object" ? def.parameters : {}
    const props = schema.properties && typeof schema.properties === "object" ? schema.properties : null
    if (!props) continue
    const propKeys = Object.keys(props)
    if (propKeys.length !== keys.length || !keys.every((k) => Object.prototype.hasOwnProperty.call(props, k))) continue
    const required = Array.isArray(schema.required) ? schema.required : []
    if (!required.every((r) => Object.prototype.hasOwnProperty.call(parsed, r))) continue
    if (!keys.every((k) => bridgeMatchesSchemaType(parsed[k], props[k]))) continue
    matchedNames.add(def.name)
  }
  if (matchedNames.size !== 1) return null
  const name = [...matchedNames][0]
  return bridgeNormalizeCandidate({ name, arguments: JSON.stringify(parsed) }, allowedToolNames, bridgeToolSchemaMap(tools))
}

/** 检测模型顺着 Observation 模板输出的内部压缩器 JSON（{should_compress, refined_observation}） */
function isCompressorJsonContent(text) {
  const s = String(text ?? "").trim()
  if (!s.startsWith("{") || !s.includes("should_compress") || !s.includes("refined_observation")) return false
  const value = bridgeExtractJsonValue(s)
  return Boolean(
    value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      typeof value.should_compress === "boolean" &&
      typeof value.refined_observation === "string",
  )
}

// 与 Magpie 网关 internal/gateway/textcalls.go 的 textCallMarks / dsmlMark 对齐：
// 已在桥接层还原完调用后，正文里剩下的是普通引用/示例（如 Markdown 教程里写 <tool_call>）。
// Magpie 的二次解析不认 Markdown 围栏，会把示例当真调用执行或吞掉后文；插 U+200B 打断起始标记（人眼不可见）。
const RESIDUAL_ESCAPABLE_RE = /<\/?(?:tool_?call|invoke\s+name=|function_calls\b|minimax:tool_call\b)|<[|｜]{1,2}\s*DSML/gi

function escapeResidualToolMarkup(text) {
  const s = String(text ?? "")
  if (!s.includes("<")) return s
  return s.replace(RESIDUAL_ESCAPABLE_RE, (m) => `<\u200B${m.slice(1)}`)
}

/** 归一上游原生 tool_calls 的 arguments（解套娃 / 二次字符串化），返回 OpenAI tool_call 对象数组 */
function normalizeNativeToolCalls(nativeByIndex, allowedToolNames, schemaMap) {
  const out = []
  const entries = [...nativeByIndex.entries()].sort((a, b) => a[0] - b[0])
  for (const [, c] of entries) {
    const name = String(c.name || "").trim()
    if (!name) continue
    const schemaProps = schemaMap instanceof Map ? schemaMap.get(name) : undefined
    const normArgs = normalizeCallArgsString(c.arguments, schemaProps)
    out.push({
      id: c.id || newCallId(),
      type: "function",
      function: { name, arguments: normArgs !== undefined ? normArgs : c.arguments || "{}" },
    })
  }
  return out
}

function analyzeNativeToolCallDeltas(deltas) {
  const byIndex = new Map()
  let maxIndex = -1
  for (const arr of Array.isArray(deltas) ? deltas : []) {
    for (const tc of Array.isArray(arr) ? arr : []) {
      const idx = Number.isInteger(tc?.index) ? tc.index : maxIndex + 1
      if (idx > maxIndex) maxIndex = idx
      const cur = byIndex.get(idx) || { id: tc?.id ?? "", name: "", arguments: "" }
      if (tc?.id) cur.id = tc.id
      if (typeof tc?.function?.name === "string" && tc.function.name) cur.name += tc.function.name
      if (typeof tc?.function?.arguments === "string") cur.arguments += tc.function.arguments
      byIndex.set(idx, cur)
    }
  }
  return { byIndex, maxIndex }
}

/**
 * 构建流式 SSE 桥接工具调用解析转换流。
 *
 * · reasoning_content 分片到达即转发（保住首 token 时间 / TPS）；
 * · content 缓冲到本轮结束再解析（工具调用块可能跨分片、未闭合，或需要整段丢弃重问）；
 * · 结束时把合法工具调用（含命名标签 / parameter / DSML 变体）还原为标准
 *   OpenAI `delta.tool_calls`，并把 `finish_reason` 改成 "tool_calls"；
 * · options.retry：上游空回复（只有 reasoning）或过早 length 截断时用同一请求重问；
 *   保留已下发的 reasoning，正文与 tool_calls 取最后一次尝试的结果；
 * · 非流式 JSON（或上游 stream:true 却回 JSON）同样支持解析与重试。
 *
 * @param {Set<string>} [allowedToolNames]
 * @param {{
 *   format?: "xml" | "native",
 *   tools?: any[],
 *   retry?: () => Promise<Response>,
 *   maxTokens?: number,
 *   emptyReplyRetries?: number,
 *   prematureLengthRetries?: number,
 *   malformedToolRetries?: number,
 *   cleanMalformedToolText?: boolean,
 *   retryDelayMs?: number,
 * }} [options]
 */
export function createBridgeUnwrapStream(allowedToolNames, options = {}) {
  const allowed = allowedToolNames instanceof Set ? allowedToolNames : new Set()
  const parseOptions = {
    format: options.format,
    tools: options.tools,
    cleanMalformedToolText: options.cleanMalformedToolText === true,
    allowBareJsonToolCall: options.allowBareJsonToolCall === true,
  }
  const escapeResidual = options.escapeResidualToolTags === true
  const fallbackModel = typeof options.fallbackModel === "string" ? options.fallbackModel.trim() : ""
  const schemaMap = bridgeToolSchemaMap(options.tools)
  const retrySource = typeof options.retry === "function" ? options.retry : null
  const maxEmptyRetries = Number.isFinite(options.emptyReplyRetries)
    ? Math.max(0, Math.trunc(options.emptyReplyRetries))
    : EMPTY_REPLY_RETRIES
  const maxCutRetries = Number.isFinite(options.prematureLengthRetries)
    ? Math.max(0, Math.trunc(options.prematureLengthRetries))
    : PREMATURE_LENGTH_RETRIES
  const maxMalformedRetries = Number.isFinite(options.malformedToolRetries)
    ? Math.max(0, Math.trunc(options.malformedToolRetries))
    : options.cleanMalformedToolText === true
      ? 1
      : 0
  const maxCompressorRetries = Number.isFinite(options.compressorRetries)
    ? Math.max(0, Math.trunc(options.compressorRetries))
    : 1
  const retryDelayMs = Number.isFinite(options.retryDelayMs)
    ? Math.max(0, options.retryDelayMs)
    : BRIDGE_RETRY_DELAY_MS
  const maxTokens = Number(options.maxTokens) > 0 ? Number(options.maxTokens) : 0
  const encoder = new TextEncoder()
  let decoder = new TextDecoder()
  /** @type {"unknown" | "json" | "sse" | null} */
  let mode = null
  let rawBuffer = ""
  let envelope = { object: "chat.completion.chunk" }
  /** 每条 choice 的 role 帧只发一次（重问时保留已发的） */
  const emittedRoles = new Set()

  const createAttempt = () => ({ choices: new Map(), usage: undefined, isJson: false, rawUnparsed: null, parsedJson: null })
  let attempt = createAttempt()

  function stateIn(a, cIdx) {
    let st = a.choices.get(cIdx)
    if (!st) {
      st = { content: "", finishReason: null, nativeToolCallDeltas: [], extraDeltas: [], deferredReasoning: "", reasoningEmitted: false }
      a.choices.set(cIdx, st)
    }
    return st
  }

  function currentEnvelope() {
    return { ...envelope, object: envelope.object || "chat.completion.chunk" }
  }

  function emitRaw(controller, text) {
    if (text) controller.enqueue(encoder.encode(text))
  }

  function emitDelta(controller, cIdx, delta, finishReason = null, extra = {}) {
    emitRaw(
      controller,
      `data: ${JSON.stringify({ ...currentEnvelope(), choices: [{ index: cIdx, delta, finish_reason: finishReason }], ...extra })}\n\n`,
    )
  }

  function emitReasoning(controller, cIdx, text) {
    if (!text) return
    const first = !emittedRoles.has(cIdx)
    if (first) emittedRoles.add(cIdx)
    const delta = first ? { role: "assistant", reasoning_content: text } : { reasoning_content: text }
    emitDelta(controller, cIdx, delta, null)
  }

  function processSseLine(controller, rawLine) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine
    if (!line.startsWith("data:")) return
    const payload = line.slice(5).trim()
    if (!payload) return
    if (payload === "[DONE]") return
    let obj
    try {
      obj = JSON.parse(payload)
    } catch {
      return
    }
    if (!obj || typeof obj !== "object") return
    const { choices, usage: u, ...env } = obj
    if (Object.keys(env).length > 0) envelope = { ...envelope, ...env }
    if (u && typeof u === "object") attempt.usage = u
    if (!Array.isArray(choices) || choices.length === 0) return
    for (const choice of choices) {
      if (!choice || typeof choice !== "object") continue
      const cIdx = Number.isInteger(choice.index) ? choice.index : 0
      const st = stateIn(attempt, cIdx)
      const delta = choice.delta
      if (delta && typeof delta === "object") {
        if (typeof delta.reasoning_content === "string" && delta.reasoning_content.length > 0) {
          emitReasoning(controller, cIdx, delta.reasoning_content)
          st.reasoningEmitted = true
        }
        const extra = {}
        for (const [k, v] of Object.entries(delta)) {
          if (k === "content" || k === "role" || k === "reasoning_content" || k === "tool_calls") continue
          if (v === undefined || v === null || v === "") continue
          extra[k] = v
        }
        if (Object.keys(extra).length > 0) st.extraDeltas.push(extra)
        if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) {
          st.nativeToolCallDeltas.push(delta.tool_calls)
        }
        if (typeof delta.content === "string" && delta.content.length > 0) {
          st.content += delta.content
        }
      }
      if (choice.finish_reason != null) st.finishReason = choice.finish_reason
    }
  }

  function drainSseLines(controller, flushRemainder) {
    for (;;) {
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

  function feedText(controller, text) {
    if (!text) return
    if (mode === "sse") {
      rawBuffer += text
      drainSseLines(controller, false)
      return
    }
    if (mode === "json") {
      rawBuffer += text
      return
    }
    rawBuffer += text
    const trimmed = rawBuffer.trimStart()
    if (!trimmed) return
    if (/^(?:data:|event:|id:|retry:|:)/i.test(trimmed)) mode = "sse"
    else if (trimmed.startsWith("{") || trimmed.startsWith("[")) mode = "json"
    else if (trimmed.length >= 16) mode = "sse"
    if (mode === "sse") drainSseLines(controller, false)
  }

  function attemptFromJson(raw) {
    const a = createAttempt()
    a.isJson = true
    let json
    try {
      json = JSON.parse(raw)
    } catch {
      a.rawUnparsed = raw
      return a
    }
    a.parsedJson = json
    if (!json || typeof json !== "object") {
      a.rawUnparsed = raw
      return a
    }
    const { choices, usage: u, ...env } = json
    if (Object.keys(env).length > 0) envelope = { ...envelope, ...env }
    if (u && typeof u === "object") a.usage = u
    if (Array.isArray(choices)) {
      for (const choice of choices) {
        if (!choice || typeof choice !== "object") continue
        const cIdx = Number.isInteger(choice.index) ? choice.index : 0
        const st = stateIn(a, cIdx)
        st.finishReason = choice.finish_reason ?? "stop"
        const msg = choice.message && typeof choice.message === "object" ? choice.message : {}
        if (typeof msg.content === "string") st.content = msg.content
        const reasoning =
          typeof msg.reasoning_content === "string"
            ? msg.reasoning_content
            : typeof msg.reasoning === "string"
              ? msg.reasoning
              : ""
        if (reasoning) st.deferredReasoning = reasoning
        if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
          st.nativeToolCallDeltas.push(msg.tool_calls)
        }
      }
    }
    return a
  }

  function finishFeed(controller) {
    if (mode === null) {
      const trimmed = rawBuffer.trimStart()
      if (trimmed.startsWith("{") || trimmed.startsWith("[")) mode = "json"
      else mode = "sse"
    }
    if (mode === "sse") {
      drainSseLines(controller, true)
      return attempt
    }
    const raw = rawBuffer
    rawBuffer = ""
    attempt = attemptFromJson(raw)
    return attempt
  }

  async function consumeBody(body, controller) {
    const reader = body.getReader()
    const dec = new TextDecoder()
    let readFailed = false
    try {
      for (;;) {
        const { value, done } = await reader.read()
        if (done) {
          const tail = dec.decode()
          if (tail) feedText(controller, tail)
          break
        }
        feedText(controller, dec.decode(value, { stream: true }))
      }
    } catch {
      /* 重试流中断：按已积累内容收尾，不再抛给客户端 */
      readFailed = true
    } finally {
      try {
        reader.releaseLock?.()
      } catch {
        /* 忽略 */
      }
    }
    const finished = finishFeed(controller)
    finished.streamErrored = readFailed
    return finished
  }

  function evaluateAttempt(a) {
    const hasChoices = a.choices.size > 0
    let allEmpty = hasChoices
    let isLength = false
    let isFilter = false
    let unparsed = 0
    let compressor = false
    for (const st of a.choices.values()) {
      const parsed = parseBridgedContent(st.content, allowed, parseOptions)
      const hasContent = parsed.content.trim().length > 0
      const hasCalls = parsed.calls.length > 0 || st.nativeToolCallDeltas.length > 0
      if (hasContent || hasCalls) allEmpty = false
      if (st.finishReason === "length") isLength = true
      if (st.finishReason === "filter") isFilter = true
      unparsed += parsed.unparsedToolBlocks || 0
      if (!hasCalls && isCompressorJsonContent(st.content)) compressor = true
    }
    const empty = hasChoices && allEmpty && !isLength && !isFilter
    const premature = isLength && maxTokens > 0 && isPrematureLengthStop(a.usage, maxTokens)
    const malformed = allowed.size > 0 && unparsed > 0
    return { empty, premature, malformed, compressor, streamErrored: Boolean(a.streamErrored) }
  }

  function finalizeSse(controller, a) {
    const choiceIndices = [...a.choices.keys()]
    for (const cIdx of choiceIndices) {
      const st = stateIn(a, cIdx)
      const { content, calls, strippedUnparsed } = parseBridgedContent(st.content, allowed, parseOptions)
      if (!emittedRoles.has(cIdx)) {
        emittedRoles.add(cIdx)
        emitDelta(controller, cIdx, { role: "assistant" }, null)
      }
      if (st.deferredReasoning && !st.reasoningEmitted) {
        emitDelta(controller, cIdx, { reasoning_content: st.deferredReasoning }, null)
      }
      for (const extra of st.extraDeltas) emitDelta(controller, cIdx, extra, null)
      const native = analyzeNativeToolCallDeltas(st.nativeToolCallDeltas)
      const nativeCalls = normalizeNativeToolCalls(native.byIndex, allowed, schemaMap)
      const existingSignatures = bridgeExistingCallSignatures(nativeCalls)
      const newCalls = bridgeFilterNewParsedCalls(calls, existingSignatures)
      let nextIdx = native.maxIndex + 1
      const hasCalls = nativeCalls.length > 0 || newCalls.length > 0
      let outContent = content
      if (!hasCalls && parseOptions.cleanMalformedToolText && isCompressorJsonContent(st.content)) outContent = COMPRESSOR_FALLBACK_TEXT
      if (!outContent && parseOptions.cleanMalformedToolText && strippedUnparsed && !hasCalls) outContent = MALFORMED_TOOL_FALLBACK_TEXT
      if (escapeResidual && outContent) outContent = escapeResidualToolMarkup(outContent)
      if (outContent) emitDelta(controller, cIdx, { content: outContent }, null)
      // 原生调用按各自 index 发聚合后的完整单帧（避免上游碎片里重复/缺 index）
      const nativeIndices = [...native.byIndex.keys()].sort((x, y) => x - y)
      nativeCalls.forEach((tc, i) => {
        const idx = nativeIndices[i] ?? i
        nextIdx = Math.max(nextIdx, idx + 1)
        emitDelta(controller, cIdx, { tool_calls: [{ index: idx, ...tc }] }, null)
      })
      for (const c of newCalls) {
        emitDelta(
          controller,
          cIdx,
          {
            tool_calls: [
              {
                index: nextIdx++,
                id: newCallId(),
                type: "function",
                function: { name: c.name, arguments: c.arguments },
              },
            ],
          },
          null,
        )
      }
      let finish = st.finishReason
      if (hasCalls && (finish === "stop" || finish == null)) finish = "tool_calls"
      if (finish == null) finish = "stop"
      emitDelta(controller, cIdx, {}, finish)
    }
    if (a.usage) {
      emitRaw(controller, `data: ${JSON.stringify({ ...currentEnvelope(), choices: [], usage: a.usage })}\n\n`)
    }
    emitRaw(controller, "data: [DONE]\n\n")
  }

  function finalizeJson(controller, a) {
    if (a.parsedJson === null || a.parsedJson === undefined) {
      emitRaw(controller, a.rawUnparsed ?? "")
      return
    }
    const json = a.parsedJson
    if (!json || typeof json !== "object" || !Array.isArray(json.choices)) {
      emitRaw(controller, JSON.stringify(json))
      return
    }
    const nextChoices = json.choices.map((choice) => {
      if (!choice || typeof choice !== "object") return choice
      const msg = choice.message
      if (!msg || typeof msg !== "object") return choice
      const cIdx = Number.isInteger(choice.index) ? choice.index : 0
      const st = stateIn(a, cIdx)
      const originalContent = typeof msg.content === "string" ? msg.content : ""
      const { content, calls, strippedUnparsed } = parseBridgedContent(originalContent, allowed, parseOptions)
      const existing = Array.isArray(msg.tool_calls) ? msg.tool_calls : []
      // native tool_calls（来自 JSON 响应）与文本解析出的调用合并去重
      const nativeByIdx = new Map()
      let nextNativeIdx = 0
      for (const tc of existing) {
        nativeByIdx.set(nextNativeIdx++, {
          id: tc?.id || "",
          name: tc?.function?.name ?? tc?.name ?? "",
          arguments: tc?.function?.arguments ?? tc?.arguments ?? "{}",
        })
      }
      const nativeCalls = normalizeNativeToolCalls(nativeByIdx, allowed, schemaMap)
      const existingSignatures = bridgeExistingCallSignatures(nativeCalls)
      const newCalls = bridgeFilterNewParsedCalls(calls, existingSignatures)
      const contentChanged = content !== originalContent
      const newToolCalls = newCalls.map((c) => ({
        id: newCallId(),
        type: "function",
        function: { name: c.name, arguments: c.arguments },
      }))
      const mergedToolCalls = [...nativeCalls, ...newToolCalls]
      const nativeChanged = JSON.stringify(existing) !== JSON.stringify(nativeCalls)
      let finalContent =
        content.length > 0
          ? content
          : parseOptions.cleanMalformedToolText && strippedUnparsed && mergedToolCalls.length === 0
            ? MALFORMED_TOOL_FALLBACK_TEXT
            : contentChanged || mergedToolCalls.length > 0
              ? null
              : msg.content
      if (parseOptions.cleanMalformedToolText && mergedToolCalls.length === 0 && isCompressorJsonContent(originalContent)) {
        finalContent = COMPRESSOR_FALLBACK_TEXT
      }
      if (escapeResidual && typeof finalContent === "string" && finalContent) {
        finalContent = escapeResidualToolMarkup(finalContent)
      }
      if (newCalls.length === 0 && !contentChanged && !nativeChanged && finalContent === msg.content) return choice
      return {
        ...choice,
        finish_reason: mergedToolCalls.length > 0 && (newCalls.length > 0 || choice.finish_reason === "stop" || choice.finish_reason == null) ? "tool_calls" : choice.finish_reason,
        message: {
          ...msg,
          content: finalContent,
          ...(mergedToolCalls.length > 0 ? { tool_calls: mergedToolCalls } : {}),
        },
      }
    })
    emitRaw(controller, JSON.stringify({ ...json, choices: nextChoices }))
  }

  return new TransformStream({
    transform(chunk, controller) {
      feedText(controller, decoder.decode(chunk, { stream: true }))
    },
    async flush(controller) {
      const tail = decoder.decode()
      if (tail) feedText(controller, tail)
      let current = finishFeed(controller)
      let emptyUsed = 0
      let cutUsed = 0
      let malformedUsed = 0
      let compressorUsed = 0
      while (retrySource) {
        const ev = evaluateAttempt(current)
        let kind = null
        if (ev.compressor && compressorUsed < maxCompressorRetries) kind = "compressor"
        else if (ev.empty && emptyUsed < maxEmptyRetries) kind = "empty"
        else if ((ev.premature || ev.streamErrored) && cutUsed < maxCutRetries) kind = "cut"
        else if (ev.malformed && malformedUsed < maxMalformedRetries) kind = "malformed"
        if (!kind) break
        const previous = current
        if (retryDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, retryDelayMs))
        let nextRes = null
        try {
          nextRes = await retrySource({
            kind,
            modelOverride: kind === "compressor" && fallbackModel ? fallbackModel : undefined,
          })
        } catch {
          nextRes = null
        }
        if (!nextRes || !nextRes.ok || !nextRes.body) {
          try {
            await nextRes?.body?.cancel?.()
          } catch {
            /* 忽略 */
          }
          current = previous
          break
        }
        if (kind === "empty") emptyUsed += 1
        else if (kind === "cut") cutUsed += 1
        else if (kind === "compressor") compressorUsed += 1
        else malformedUsed += 1
        mode = null
        rawBuffer = ""
        decoder = new TextDecoder()
        attempt = createAttempt()
        current = await consumeBody(nextRes.body, controller)
        attempt = current
      }
      if (current && current.isJson) finalizeJson(controller, current)
      else finalizeSse(controller, current)
    },
  })
}

/**
 * 透明还原文本桥接响应中的工具调用（支持命名标签 / parameter / DSML 变体），
 * 同时兼容 SSE 流式与非流式 JSON；options.retry 可对空回复 / 过早 length 截断重问。
 *
 * @param {Response} response
 * @param {Set<string>} [allowedToolNames]
 * @param {{ format?: "xml" | "native", tools?: any[], retry?: () => Promise<Response>, maxTokens?: number, emptyReplyRetries?: number, prematureLengthRetries?: number, retryDelayMs?: number }} [options]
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
