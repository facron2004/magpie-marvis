// 2027-01-01 起上游要求：请求里必须有一条 role 为 system / developer 的消息，
// 且内容以官方 Marvis system 提示词前缀开头（2027-01-01 18:29 起需含「## Windows 环境身份补充」段的 3535 字版本）。
// 普通 system、无 system、system 转 user 一律 4100406 非法请求。
//
// 这里统一做「确保官方前缀」：用户自己的 system 文本保留在官方前缀之后；
// 没有 system 时自动补官方前缀（不再转成 user）。
//
// 三种请求形状都要处理：
//   chat      （/v1/chat/completions）  messages[] 里的 system / developer
//   anthropic （/v1/messages）          顶层 system（字符串或 text 块数组）
//   responses （/v1/responses）         顶层 instructions（字符串）

import { OFFICIAL_SYSTEM_PREFIX, OFFICIAL_SYSTEM_MARKER } from "./official-system.mjs"

/** 文本是否已经以官方前缀标记开头（避免重复注入） */
export function hasOfficialPrefix(text) {
  return typeof text === "string" && text.trimStart().startsWith(OFFICIAL_SYSTEM_MARKER)
}

/** 在文本前补官方前缀；空文本只返回官方前缀 */
function prefixedText(text) {
  if (typeof text !== "string" || !text.trim()) return OFFICIAL_SYSTEM_PREFIX
  return hasOfficialPrefix(text) ? text : `${OFFICIAL_SYSTEM_PREFIX}\n\n${text}`
}

/** 从 content（字符串或内容块数组）里拼出纯文本；跳过非文本块 */
export function textOfContent(content) {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content
    .filter((b) => b && typeof b === "object" && typeof b.text === "string")
    .map((b) => b.text)
    .join("\n\n")
}

/** system / developer 消息的文本是否算「自定义提示词」 */
function isSystemRole(role) {
  return role === "system" || role === "developer"
}

/**
 * chat 形状：把 messages 里所有 system / developer 收拢成最前面一条 system，
 * 并确保它带官方前缀。
 */
function ensureChatSystem(json) {
  const messages = json.messages
  if (!Array.isArray(messages)) return json

  const parts = []
  const kept = []
  for (const m of messages) {
    if (m && typeof m === "object" && isSystemRole(m.role)) {
      const text = textOfContent(m.content)
      if (text.trim()) parts.push(text)
    } else {
      kept.push(m)
    }
  }
  const custom = parts.join("\n\n")
  const systemText = hasOfficialPrefix(custom)
    ? custom
    : `${OFFICIAL_SYSTEM_PREFIX}${custom.trim() ? `\n\n${custom}` : ""}`
  const next = [{ role: "system", content: systemText }, ...kept]

  if (
    messages.length === next.length &&
    messages[0]?.role === "system" &&
    messages[0]?.content === systemText
  ) {
    return json
  }
  return { ...json, messages: next }
}

/**
 * 从 messages（或 responses 的 input）里抽出 system / developer 消息的文本并删掉它们。
 * 返回 { items, parts }。
 */
function takeSystemMessages(items) {
  if (!Array.isArray(items)) return { items, parts: [] }
  const parts = []
  const kept = []
  for (const m of items) {
    if (m && typeof m === "object" && isSystemRole(m.role)) {
      const text = textOfContent(m.content)
      if (text.trim()) parts.push(text)
    } else {
      kept.push(m)
    }
  }
  return { items: kept, parts }
}

function ensureAnthropicSystem(json) {
  let out = json
  let changed = false
  const parts = []
  if (Array.isArray(out.messages)) {
    const taken = takeSystemMessages(out.messages)
    if (taken.parts.length > 0) {
      parts.push(...taken.parts)
      out = { ...out, messages: taken.items }
      changed = true
    }
  }
  const sys = out.system
  if (typeof sys === "string") {
    const next = prefixedText(sys)
    const extra = parts.join("\n\n")
    const withExtra = extra ? (hasOfficialPrefix(extra) ? extra : `${next}\n\n${extra}`) : next
    if (withExtra !== sys) {
      out = { ...out, system: withExtra }
      changed = true
    }
  } else if (Array.isArray(sys)) {
    const idx = sys.findIndex((b) => b && b.type === "text" && typeof b.text === "string")
    const blocks = sys.slice()
    let baseChanged = false
    if (idx < 0) {
      blocks.unshift({ type: "text", text: OFFICIAL_SYSTEM_PREFIX })
      baseChanged = true
    } else {
      const next = prefixedText(blocks[idx].text)
      if (next !== blocks[idx].text) {
        blocks[idx] = { ...blocks[idx], text: next }
        baseChanged = true
      }
    }
    const extra = parts.join("\n\n")
    if (extra) {
      const lastIdx = blocks.map((b) => b && b.type === "text").lastIndexOf(true)
      if (lastIdx >= 0) blocks[lastIdx] = { ...blocks[lastIdx], text: `${blocks[lastIdx].text}\n\n${extra}` }
      else blocks.push({ type: "text", text: extra })
      baseChanged = true
    }
    if (baseChanged) {
      out = { ...out, system: blocks }
      changed = true
    }
  } else if (sys === undefined || sys === null) {
    const extra = parts.join("\n\n")
    out = { ...out, system: extra ? `${OFFICIAL_SYSTEM_PREFIX}\n\n${extra}` : OFFICIAL_SYSTEM_PREFIX }
    changed = true
  } else if (parts.length > 0) {
    out = { ...out, system: parts.join("\n\n") }
    changed = true
  }
  return changed ? out : json
}

function ensureResponsesSystem(json) {
  let out = json
  let changed = false
  const parts = []
  if (Array.isArray(out.input)) {
    const taken = takeSystemMessages(out.input)
    if (taken.parts.length > 0) {
      parts.push(...taken.parts)
      out = { ...out, input: taken.items }
      changed = true
    }
  }
  const extra = parts.join("\n\n")
  const cur = out.instructions
  if (typeof cur === "string") {
    const base = prefixedText(cur)
    const next = extra ? `${base}\n\n${extra}` : base
    if (next !== cur) {
      out = { ...out, instructions: next }
      changed = true
    }
  } else if (cur === undefined || cur === null || cur === "") {
    out = { ...out, instructions: extra ? `${OFFICIAL_SYSTEM_PREFIX}\n\n${extra}` : OFFICIAL_SYSTEM_PREFIX }
    changed = true
  } else if (extra) {
    out = { ...out, instructions: [cur, extra] }
    changed = true
  }
  return changed ? out : json
}

/**
 * 确保请求带官方 Marvis system 前缀。
 * @param {any} json 请求体
 * @param {"chat"|"anthropic"|"responses"} shape
 * @returns {any} 改过的请求体（没改则返回原引用）
 */
export function ensureOfficialSystem(json, shape = "chat") {
  if (!json || typeof json !== "object") return json
  if (shape === "anthropic") return ensureAnthropicSystem(json)
  if (shape === "responses") return ensureResponsesSystem(json)
  return ensureChatSystem(json)
}
