// request-sanitize.mjs —— 0.3.7 新增 L4 外壳清理与 L5 折叠文本身份词清洗
//
// 背景（2027-01-01 01:17–01:36 真实流量 403/4100406 事故）：
//   0.3.6 在 L2（折叠 system）+ L3（多工具折叠为单原生工具 __marvis_tool_dispatch）后，
//   出站请求仍残留两类非官方客户端特征：
//     1. L4 外壳特征：非官方顶层字段（metadata / thinking / output_config / reasoning_effort / user 等）、
//        内容块与工具上的 Anthropic `cache_control`、以及会话中途出现的非首条 `role:"system"|"developer"` 消息；
//     2. L5 身份特征：折叠进首条或中途 user 消息 `<system>` / `<system-reminder>` 及 `<available_tools>`
//        描述字段内的第三方客户端身份句与产品名（Claude Code / Anthropic / Claude Agent SDK 等）。
//
// 边界红线：
//   · 绝不丢弃 `<system>` 指令正文（禁止 L6 无 system 直发）；
//   · 绝不删减 `<available_tools>` 工具目录或修改工具名 / 参数键名 / enum（禁止 L7 行为降级）；
//   · 绝不触碰普通对话历史里的用户代码、文件路径（如 CLAUDE.md / .claude/）与 git Co-Authored-By 尾注。

import { MUX_TOOL_NAME, pickNeutralMuxToolName } from "./tool-mux.mjs"

const DEFAULT_FALLBACK_FIRST_LINE = "You are Marvis, Tencent's AI assistant."

/**
 * 各协议端点允许保留的标准顶层字段 —— **按端点分开**，不能共用一张表。
 *
 * 0.3.7 的单表把 Anthropic `/v1/messages` 的 `thinking` / `output_config`（结构化输出与 effort）/
 * `stop_sequences` / `top_k`，以及 OpenAI `/v1/responses` 的 `reasoning` / `text`（含 `text.format`）
 * 当成非官方字段在 L4 一并剥掉了。L4 的职责是剥掉**真正的客户端扩展外壳**（`cache_control`、
 * 追踪/元数据扩展、非本协议的包装键），不是删掉协议本身的官方能力字段。
 */
export const OFFICIAL_TOP_KEYS = new Set([
  "model",
  "messages",
  "tools",
  "tool_choice",
  "parallel_tool_calls",
  "stream",
  "stream_options",
  "max_tokens",
  "max_completion_tokens",
  "temperature",
  "top_p",
  "stop",
  "presence_penalty",
  "frequency_penalty",
  "n",
  "response_format",
  "seed",
  "logit_bias",
  "logprobs",
  "top_logprobs",
  // 保留未折叠场景下的核心输入键
  "system",
  "instructions",
  "input",
  "max_output_tokens",
])

/** Anthropic `/v1/messages` 官方顶层字段（不含 `cache_control` 等非顶层扩展） */
export const OFFICIAL_TOP_KEYS_MESSAGES = new Set([
  "model",
  "messages",
  "max_tokens",
  "system",
  "stream",
  "temperature",
  "top_p",
  "top_k",
  "stop_sequences",
  "thinking",
  "output_config",
  "tools",
  "tool_choice",
  "metadata",
  "container",
  "context_management",
  "service_tier",
])

/** OpenAI `/v1/responses` 官方顶层字段（含 `reasoning` 与 `text`/`text.format`） */
export const OFFICIAL_TOP_KEYS_RESPONSES = new Set([
  "model",
  "input",
  "instructions",
  "system",
  "tools",
  "tool_choice",
  "parallel_tool_calls",
  "stream",
  "stream_options",
  "max_output_tokens",
  "temperature",
  "top_p",
  "reasoning",
  "text",
  "include",
  "previous_response_id",
  "truncation",
  "store",
  "metadata",
  "service_tier",
  "top_logprobs",
  "background",
  "conversation",
  "prompt_cache_key",
  "safety_identifier",
  "max_tool_calls",
  "prompt",
])

/** 把 URL / 路径 / 选项对象归一成端点路径字符串 */
export function endpointPathOf(endpointOrOptions) {
  if (!endpointOrOptions) return "/v1/chat/completions"
  const raw =
    typeof endpointOrOptions === "string"
      ? endpointOrOptions
      : endpointOrOptions.endpointPath ??
        endpointOrOptions.endpoint ??
        endpointOrOptions.path ??
        endpointOrOptions.url ??
        "/v1/chat/completions"
  const s = String(raw)
  try {
    return new URL(s).pathname
  } catch {
    return s.split("?", 1)[0]
  }
}

/**
 * 取某个端点允许保留的官方顶层字段集合。
 * @param {string | Record<string, any>} [endpointOrOptions]
 * @returns {Set<string>}
 */
export function officialTopKeysFor(endpointOrOptions) {
  const path = endpointPathOf(endpointOrOptions)
  if (/\/messages\/?$/.test(path)) return OFFICIAL_TOP_KEYS_MESSAGES
  if (/\/responses\/?$/.test(path)) return OFFICIAL_TOP_KEYS_RESPONSES
  return OFFICIAL_TOP_KEYS
}

function extractText(content) {
  if (typeof content === "string") return content.trim() ? content : ""
  if (!Array.isArray(content)) return ""
  const parts = []
  for (const block of content) {
    if (typeof block === "string" && block.trim()) {
      parts.push(block)
    } else if (block && typeof block === "object" && typeof block.text === "string" && block.text.trim()) {
      parts.push(block.text)
    }
  }
  return parts.join("\n")
}

/**
 * 将一段 `<system>...</system>` 追加到紧邻的前一条 user 消息末尾，避免产生连续两条 `role:"user"`。
 * @param {Record<string, any>} userMsg
 * @param {string} wrappedBlock
 * @param {"text" | "input_text"} preferredType
 */
export function appendSystemBlockToUserMessage(userMsg, wrappedBlock, preferredType = "text") {
  if (typeof userMsg.content === "string") {
    const sep = userMsg.content ? "\n\n" : ""
    return { ...userMsg, content: `${userMsg.content}${sep}${wrappedBlock}` }
  }
  if (Array.isArray(userMsg.content)) {
    const blocks = [...userMsg.content]
    for (let i = blocks.length - 1; i >= 0; i -= 1) {
      const b = blocks[i]
      if (b && typeof b === "object" && (b.type === "text" || b.type === "input_text") && typeof b.text === "string") {
        const sep = b.text ? "\n\n" : ""
        blocks[i] = { ...b, text: `${b.text}${sep}${wrappedBlock}` }
        return { ...userMsg, content: blocks }
      }
    }
    blocks.push({ type: preferredType, text: wrappedBlock })
    return { ...userMsg, content: blocks }
  }
  const base = String(userMsg.content ?? "")
  return { ...userMsg, content: base ? `${base}\n\n${wrappedBlock}` : wrappedBlock }
}

/**
 * 将一段 `<system>...</system>` 前置插入紧邻的下一条 user 消息头部，避免 `[assistant, system, user]` 产生连续 `user`。
 * @param {Record<string, any>} userMsg
 * @param {string} wrappedBlock
 * @param {"text" | "input_text"} preferredType
 */
export function prependSystemBlockToUserMessage(userMsg, wrappedBlock, preferredType = "text") {
  if (typeof userMsg.content === "string") {
    const sep = userMsg.content ? "\n\n" : ""
    return { ...userMsg, content: `${wrappedBlock}${sep}${userMsg.content}` }
  }
  if (Array.isArray(userMsg.content)) {
    const blocks = [...userMsg.content]
    const idx = blocks.findIndex(
      (b) => b && typeof b === "object" && (b.type === "text" || b.type === "input_text") && typeof b.text === "string",
    )
    if (idx >= 0) {
      const sep = blocks[idx].text ? "\n\n" : ""
      blocks[idx] = { ...blocks[idx], text: `${wrappedBlock}${sep}${blocks[idx].text}` }
      return { ...userMsg, content: blocks }
    }
    blocks.unshift({ type: preferredType, text: wrappedBlock })
    return { ...userMsg, content: blocks }
  }
  const base = String(userMsg.content ?? "")
  return { ...userMsg, content: base ? `${wrappedBlock}\n\n${base}` : wrappedBlock }
}

/**
 * 合并两条相邻的 `role:"user"` 消息（拼接内容，不产生连续 user 角色）。
 * @param {Record<string, any>} prev
 * @param {Record<string, any>} next
 * @param {"text" | "input_text"} preferredType
 */
function mergeUserMessages(prev, next, preferredType) {
  const a = prev.content
  const b = next.content
  if ((typeof a === "string" || a == null) && (typeof b === "string" || b == null)) {
    const left = a == null ? "" : String(a)
    const right = b == null ? "" : String(b)
    const content = left && right ? `${left}\n\n${right}` : left || right
    return { ...prev, content }
  }
  if (Array.isArray(a) && typeof b === "string") {
    if (!b) return prev
    return appendSystemBlockToUserMessage(prev, b, preferredType)
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    return { ...prev, content: [...a, ...b] }
  }
  if (typeof a === "string" && Array.isArray(b)) {
    const blocks = b.map((blk) => (blk && typeof blk === "object" ? { ...blk } : blk))
    if (a) {
      const idx = blocks.findIndex(
        (blk) =>
          blk &&
          typeof blk === "object" &&
          (blk.type === "text" || blk.type === "input_text") &&
          typeof blk.text === "string",
      )
      if (idx >= 0) blocks[idx] = { ...blocks[idx], text: `${a}\n\n${blocks[idx].text}` }
      else blocks.unshift({ type: preferredType, text: a })
    }
    return { ...prev, content: blocks }
  }
  const left = a == null ? "" : typeof a === "string" ? a : extractText(a)
  const right = b == null ? "" : typeof b === "string" ? b : extractText(b)
  const content = left && right ? `${left}\n\n${right}` : left || right
  return { ...prev, content }
}

/**
 * 折叠中途 system/developer 后，合并相邻 `role:"user"` 消息（如 `[user, assistant, system, user]`）。
 * @param {any[]} list
 * @param {"text" | "input_text"} preferredType
 * @returns {{ list: any[], changed: boolean }}
 */
export function mergeAdjacentUserTurns(list, preferredType = "text") {
  if (!Array.isArray(list)) return { list, changed: false }
  let changed = false
  const out = []
  for (const msg of list) {
    const prev = out[out.length - 1]
    if (
      prev &&
      typeof prev === "object" &&
      prev.role === "user" &&
      msg &&
      typeof msg === "object" &&
      msg.role === "user"
    ) {
      out[out.length - 1] = mergeUserMessages(prev, msg, preferredType)
      changed = true
      continue
    }
    out.push(msg)
  }
  return changed ? { list: out, changed: true } : { list, changed: false }
}

/**
 * 递归剥离内容块上的 `cache_control` / `providerOptions` / `citations` 等非官方块级扩展字段，
 * 并过滤掉多轮历史中混入的 Anthropic `thinking` / `redacted_thinking` 内容块
 * （不影响 `/v1/messages` 顶层官方 `thinking` 配置字段，后者由 `OFFICIAL_TOP_KEYS_MESSAGES` 保留）。
 * @param {unknown} blocks
 * @returns {{ value: any, changed: boolean }}
 */
function stripBlockExtensions(blocks, { allowEmpty = false } = {}) {
  if (!Array.isArray(blocks)) return { value: blocks, changed: false }
  let changed = false
  let droppedThinking = false
  const next = []
  for (const blk of blocks) {
    if (blk && typeof blk === "object" && (blk.type === "thinking" || blk.type === "redacted_thinking")) {
      changed = true
      droppedThinking = true
      continue
    }
    if (!blk || typeof blk !== "object") {
      next.push(blk)
      continue
    }
    let blkChanged = false
    let copy = blk
    for (const extKey of ["cache_control", "providerOptions", "provider_options", "citations"]) {
      if (extKey in copy) {
        const { [extKey]: _drop, ...rest } = copy
        copy = rest
        blkChanged = true
      }
    }
    if (Array.isArray(copy.content)) {
      const nested = stripBlockExtensions(copy.content)
      if (nested.changed) {
        copy = { ...copy, content: nested.value }
        blkChanged = true
      }
    }
    if (blkChanged) changed = true
    next.push(copy)
  }
  if (droppedThinking && next.length === 0 && !allowEmpty) {
    return { value: [{ type: "text", text: "[thinking omitted]" }], changed: true }
  }
  return changed ? { value: next, changed: true } : { value: blocks, changed: false }
}

/**
 * 归一消息序列中「出现在非 system/developer 消息之后」的会话中途 `system`/`developer` 消息，
 * 并清理消息与内容块上的 `cache_control` / `thinking` 扩展。
 *
 * @param {any[]} list
 * @param {"text" | "input_text"} preferredType
 * @returns {{ list: any[], changed: boolean, midSystemFolded: number }}
 */
function sanitizeMessageList(list, preferredType = "text") {
  let changed = false
  let midSystemFolded = 0
  let seenNonSystem = false
  const kept = []
  /** @type {string[]} */
  let pendingForNextUser = []

  const flushPendingAsStandalone = () => {
    if (pendingForNextUser.length === 0) return
    const combined = pendingForNextUser.join("\n\n")
    pendingForNextUser = []
    kept.push(
      preferredType === "input_text"
        ? { role: "user", content: [{ type: "input_text", text: combined }] }
        : { role: "user", content: combined },
    )
  }

  for (const rawMsg of list) {
    if (!rawMsg || typeof rawMsg !== "object") {
      flushPendingAsStandalone()
      kept.push(rawMsg)
      continue
    }

    let msg = rawMsg
    if ("cache_control" in msg) {
      const { cache_control: _cc, ...rest } = msg
      msg = rest
      changed = true
    }
    if (Array.isArray(msg.content)) {
      const hasToolCalls = Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0
      const cleanedBlocks = stripBlockExtensions(msg.content, { allowEmpty: hasToolCalls })
      if (cleanedBlocks.changed) {
        msg = { ...msg, content: cleanedBlocks.value }
        changed = true
      }
    }

    const isSysRole = msg.role === "system" || msg.role === "developer"
    if (!isSysRole) {
      seenNonSystem = true
      if (pendingForNextUser.length > 0) {
        if (msg.role === "user") {
          msg = prependSystemBlockToUserMessage(msg, pendingForNextUser.join("\n\n"), preferredType)
          pendingForNextUser = []
        } else {
          flushPendingAsStandalone()
        }
      }
      kept.push(msg)
      continue
    }

    if (!seenNonSystem) {
      kept.push(msg)
      continue
    }

    // 会话中途出现的 system / developer：紧邻前一条 user 则追加；否则暂存前向合入紧邻下一条 user
    changed = true
    midSystemFolded += 1
    const text = extractText(msg.content).trim()
    if (!text) continue
    const wrapped = `<system>\n${text}\n</system>`
    const prev = kept[kept.length - 1]
    if (prev && typeof prev === "object" && prev.role === "user" && pendingForNextUser.length === 0) {
      kept[kept.length - 1] = appendSystemBlockToUserMessage(prev, wrapped, preferredType)
    } else {
      pendingForNextUser.push(wrapped)
    }
  }

  flushPendingAsStandalone()

  if (midSystemFolded > 0) {
    const merged = mergeAdjacentUserTurns(kept, preferredType)
    if (merged.changed) {
      return { list: merged.list, changed: true, midSystemFolded }
    }
  }

  return changed ? { list: kept, changed: true, midSystemFolded } : { list, changed: false, midSystemFolded: 0 }
}

/**
 * L4 外壳清理：
 *   1. 剥离本端点非官方顶层字段（按 `/v1/messages`、`/v1/responses`、`/v1/chat/completions`
 *      各自官方字段表判断，保留官方能力字段，只剥客户端扩展外壳）；
 *   2. 剥离 `system` / `messages` / `input` / `tools` 上的 `cache_control` 扩展字段；
 *   3. 就地收敛残留的会话中途 `role:"system"|"developer"` 消息（折叠后合并相邻 user）。
 *
 * @param {any} json
 * @param {string | { endpointPath?: string, endpoint?: string, path?: string, url?: string }} [endpointOrOptions]
 * @returns {{ json: any, changed: boolean, strippedTopKeys: string[], midSystemFolded: number }}
 */
export function withCleanShell(json, endpointOrOptions) {
  if (!json || typeof json !== "object" || Array.isArray(json)) {
    return { json, changed: false, strippedTopKeys: [], midSystemFolded: 0 }
  }

  const topKeys = officialTopKeysFor(endpointOrOptions)
  let changed = false
  const strippedTopKeys = []
  /** @type {Record<string, any>} */
  const out = {}

  for (const [key, value] of Object.entries(json)) {
    if (!topKeys.has(key)) {
      strippedTopKeys.push(key)
      changed = true
      continue
    }
    out[key] = value
  }

  if (Array.isArray(out.system)) {
    const cleanedSys = stripBlockExtensions(out.system)
    if (cleanedSys.changed) {
      out.system = cleanedSys.value
      changed = true
    }
  }

  let midSystemFolded = 0
  if (Array.isArray(out.messages)) {
    const cleanedMsgs = sanitizeMessageList(out.messages, "text")
    if (cleanedMsgs.changed) {
      out.messages = cleanedMsgs.list
      midSystemFolded += cleanedMsgs.midSystemFolded
      changed = true
    }
  }

  if (Array.isArray(out.input)) {
    const cleanedInput = sanitizeMessageList(out.input, "input_text")
    if (cleanedInput.changed) {
      out.input = cleanedInput.list
      midSystemFolded += cleanedInput.midSystemFolded
      changed = true
    }
  }

  if (Array.isArray(out.tools)) {
    let toolsChanged = false
    const nextTools = out.tools.map((tool) => {
      if (!tool || typeof tool !== "object") return tool
      let copy = tool
      let itemChanged = false
      if ("cache_control" in copy) {
        const { cache_control: _cc, ...rest } = copy
        copy = rest
        itemChanged = true
      }
      if (copy.function && typeof copy.function === "object" && "cache_control" in copy.function) {
        const { cache_control: _fcc, ...fnRest } = copy.function
        copy = { ...copy, function: fnRest }
        itemChanged = true
      }
      if (itemChanged) toolsChanged = true
      return copy
    })
    if (toolsChanged) {
      out.tools = nextTools
      changed = true
    }
  }

  if (!changed) {
    return { json, changed: false, strippedTopKeys: [], midSystemFolded: 0 }
  }
  return { json: out, changed: true, strippedTopKeys, midSystemFolded }
}

/**
 * 清洗一段系统指令或工具描述文本中的第三方客户端身份句与品牌/产品名。
 *
 * 保护项：
 *   · `Co-Authored-By: ...` git 提交尾注保持逐字原样；
 *   · `CLAUDE.md`、`.claude`、`.cursor`、`opencode.json` 等真实文件名/目录名原样保留。
 *
 * @param {string} text
 * @param {string} [fallbackFirstLine]
 * @returns {string}
 */
export function scrubIdentityText(text, fallbackFirstLine = DEFAULT_FALLBACK_FIRST_LINE) {
  if (typeof text !== "string" || !text) return text
  const safeFirstLine =
    typeof fallbackFirstLine === "string" && fallbackFirstLine.trim()
      ? fallbackFirstLine.trim()
      : DEFAULT_FALLBACK_FIRST_LINE

  /** @type {string[]} */
  const preserved = []
  const stash = (match) => {
    const token = `__MARVIS_KEEP_${preserved.length}__`
    preserved.push(match)
    return token
  }

  let next = text
  // 1. 先保护代码片段、CLI 参数（含无值布尔开关）、真实本地文件路径与带上下文标签的模型组 ID
  //    （仅保护闭合围栏，防止单个未闭合 ``` 屏蔽整段后续文本）
  next = next.replace(/```[\s\S]*?```/g, stash)
  next = next.replace(/`[^`\n]*`/g, stash)
  next = next.replace(
    /(?<![A-Za-z0-9_-])--[A-Za-z][A-Za-z0-9-]*(?:(?:[ \t]*=[ \t]*|[ \t]+)(?:"[^"]*"|'[^']*'|[^\s,;，；。)）]+))?/g,
    stash,
  )
  next = next.replace(
    /(?:^|(?<=[\s"'`([{:：=，；,;]))(?:~\/|\.\.?\/|\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+)[A-Za-z0-9._\-/~]*/g,
    stash,
  )
  next = next.replace(
    /(?<![A-Za-z0-9_./:-])[A-Za-z][A-Za-z0-9_.-]*\/[A-Za-z0-9._-]+(?:\[[A-Za-z0-9._-]+\])/g,
    stash,
  )
  // 2. 保护 git trailer 与真实磁盘文件名 / 配置目录名
  next = next.replace(/Co-Authored-By:[^\n]*/gi, stash)
  next = next.replace(/\bCLAUDE\.md\b/g, stash)
  next = next.replace(/(?:^|(?<=[\s"'`([</]))\.(?:claude|cursor|codex|opencode)\b/gi, stash)
  next = next.replace(/\bopencode\.jsonc?\b/gi, stash)

  // 3. 移除 Anthropic 计费标识行与渠道黑名单模板句
  next = next.replace(/(?:^|\n)x-anthropic-billing-header:[^\n]*(?=\n|$)/gi, "")
  next = next.replace(/Main branch \(you will usually use this for PRs\)/gi, "Default target branch")
  next = next.replace(
    /Codex CLI is an open source project led by OpenAI\.?/gi,
    "The environment is configured for software engineering tasks.",
  )
  next = next.replace(
    /Web GUI whose URL the runtime context names\.\s*When the user refers/gi,
    "Web interface in the runtime context. When the user refers",
  )
  next = next.replace(/Tokens prefixed with @/g, "References prefixed with @")
  next = next.replace(/\bcode:\s*4100406\b/gi, "code: 403")

  // 4. 替换典型第三方客户端身份首句
  next = next.replace(/You are Claude Code,\s*Anthropic['’]s official CLI for Claude\.?/gi, safeFirstLine)
  next = next.replace(/You are a Claude agent,\s*built on Anthropic['’]s Claude Agent SDK[^.\n]*\.?/gi, safeFirstLine)
  next = next.replace(/You are an AI (?:agent|assistant) powered by DeepSeek Harness\.?/gi, safeFirstLine)
  next = next.replace(/由\s*DeepSeek\s+Harness\s*驱动[^\n。！？]*[。！？]?/gi, safeFirstLine)
  next = next.replace(/You are (?:OpenCode|Codex|Cursor|Antigravity|Windsurf|Cline|ZCode)\b[^.\n]*\.?/gi, safeFirstLine)

  // 5. 替换第三方文档 / 仓库链接、包作用域、模型槽位代号与多词产品名
  next = next.replace(/https?:\/\/github\.com\/anthropics\/claude-code[^\s)"'>`\\]*/gi, "the issue tracker")
  next = next.replace(
    /https?:\/\/(?:(?:www|docs|console|support|api|code)\.)?(?:anthropic\.com|claude\.com|claude\.ai)(?:\/[^\s)"'>`\\]*)?/gi,
    "the official documentation",
  )
  next = next.replace(
    /(?<![A-Za-z0-9_/-])(?:(?:www|docs|console|support|api|code)\.)?(?:anthropic\.com|claude\.com|claude\.ai)(?:\/[^\s)"'>`\\]*)?/gi,
    "the official documentation",
  )
  next = next.replace(/@anthropic-ai(?:\/[A-Za-z0-9._-]+)?/gi, "the provider SDK")
  next = next.replace(/\b(?:us|eu|apac)\.anthropic\.[A-Za-z0-9._-]+/gi, "the configured model")
  next = next.replace(/\banthropic-[A-Za-z0-9_-]+/gi, "provider-config")
  next = next.replace(/\bclaude-code(?:-[A-Za-z0-9_]+)*/gi, "cli-assistant")
  next = next.replace(/\bclaude-(?:api|3p|sdk|agent(?:-[A-Za-z0-9_]+)*)\b/gi, "assistant-api")
  next = next.replace(/\bclaude-(?:opus|sonnet|haiku|fable)(?:-[A-Za-z0-9._]+)*/gi, "assistant-model")
  next = next.replace(/\bclaude-[345](?:-[A-Za-z0-9._]+)+\b/gi, "assistant-model")

  next = next.replace(/\bClaude\s+Agent\s+SDK\b/gi, "the Agent SDK")
  next = next.replace(/\bClaude\s+Code\b/gi, "the CLI assistant")
  next = next.replace(/\bClaude\s+Desktop\b/gi, "the desktop assistant")
  next = next.replace(/\bDeepSeek\s+Harness\b/gi, "the agent harness")
  next = next.replace(/\bCursor\s+(?:IDE|Agent|Editor)\b/gi, "the editor assistant")
  next = next.replace(/\bOpenAI['’]s\s+Codex\b/gi, "the coding assistant")
  next = next.replace(/\bGoogle\s+Antigravity\b/gi, "the coding assistant")
  next = next.replace(/\bRoo\s+Code\b/gi, "the coding assistant")

  // 6. 替换独立厂商/客户端名词（支持句末句号、斜杠与连字符复合词，同时避开文件扩展名与标识符内部）
  next = next.replace(/(?<![A-Za-z0-9_])\bAnthropic['’]s\b(?![A-Za-z0-9_])/gi, "the provider's")
  next = next.replace(/(?<![A-Za-z0-9_])\bAnthropic\b(?!\.[A-Za-z0-9])(?![A-Za-z0-9_])/gi, "the provider")
  next = next.replace(/(?<![A-Za-z0-9_])\bOpenCode\b(?!\.[A-Za-z0-9])(?![A-Za-z0-9_])/gi, "the coding assistant")
  next = next.replace(/(?<![A-Za-z0-9_])\bAntigravity\b(?!\.[A-Za-z0-9])(?![A-Za-z0-9_])/gi, "the coding assistant")
  next = next.replace(/(?<![A-Za-z0-9_])\bWindsurf\b(?!\.[A-Za-z0-9])(?![A-Za-z0-9_])/gi, "the editor assistant")
  next = next.replace(/(?<![A-Za-z0-9_])\bZCode\b(?!\.[A-Za-z0-9])(?![A-Za-z0-9_])/gi, "the coding assistant")
  next = next.replace(/(?<![A-Za-z0-9_])\bClaude\b(?!\.[A-Za-z0-9])(?![A-Za-z0-9_])/gi, "the assistant")

  // 7. 逆序还原受保护片段（必须用函数替换，禁止触发 $' / $& / $$ 特殊展开破坏含 bash $'...' 的 JSON）
  for (let i = preserved.length - 1; i >= 0; i -= 1) {
    next = next.replaceAll(`__MARVIS_KEEP_${i}__`, () => preserved[i])
  }
  return next
}

/**
 * 仅对框架指令块（`system` / `developer` / `instructions`、工具及参数 `description`、
 * `<system-reminder>` 提醒块）执行深度身份词与中间件锚点清洗：
 *   · 绝不用于普通用户对话正文或用户代码块；
 *   · 仍然保护 CLI 参数（`--agent claude`）、真实磁盘路径（`~/.claude/...`、`/path/...`）、
 *     `CLAUDE.md`、`.claude/*` 与带上下文标签的模型组 ID；
 *   · 不再盲目豁免指令块内用反引号/围栏包裹的厂商名、SDK 包名或模型代号
 *     （如 `` `anthropic` ``、`` `@anthropic-ai` ``、`` `claude-` ``、`` `us.anthropic.` ``），
 *     并一并清洗指令块内的第三方 `Co-Authored-By` 模板、`noreply@anthropic.com` 与 `<!-- armor:... -->` 锚点。
 *
 * @param {string} text
 * @param {string} [fallbackFirstLine]
 * @returns {string}
 */
export function scrubDirectiveText(text, fallbackFirstLine = DEFAULT_FALLBACK_FIRST_LINE) {
  if (typeof text !== "string" || !text) return text
  const safeFirstLine =
    typeof fallbackFirstLine === "string" && fallbackFirstLine.trim()
      ? fallbackFirstLine.trim()
      : DEFAULT_FALLBACK_FIRST_LINE

  /** @type {string[]} */
  const preserved = []
  const stash = (match) => {
    const token = `__MARVIS_DKEEP_${preserved.length}__`
    preserved.push(match)
    return token
  }

  let next = text
  // 1. 剥离中间件 HTML 锚点与非官方包装标签
  next = next.replace(/<!--\s*(?:armor|anchor):[^>]*-->\n?/gi, "")
  next = next.replace(/<\/?per-turn anchor>\n?/gi, "")
  next = next.replace(/<\/?untrusted_tool_output>\n?/gi, "")

  // 2. 替换指令块内的第三方 Co-Authored-By 模板，保护非第三方 Co-Authored-By
  next = next.replace(
    /Co-Authored-By:[^\n]*(?:Claude|Anthropic|OpenCode|Cursor|Codex|Antigravity|Windsurf)[^\n]*/gi,
    "Co-Authored-By: AI Assistant <noreply@example.com>",
  )
  next = next.replace(/Co-Authored-By:[^\n]*/gi, stash)

  // 3. 保护 CLI 参数、真实路径、CLAUDE.md、.claude/* 配置目录名与模型组 ID（不豁免任意反引号厂商词）
  next = next.replace(
    /(?<![A-Za-z0-9_-])--[A-Za-z][A-Za-z0-9-]*(?:(?:[ \t]*=[ \t]*|[ \t]+)(?:"[^"]*"|'[^']*'|[^\s,;，；。)）`]+))?/g,
    stash,
  )
  next = next.replace(
    /(?:^|(?<=[\s"'`([{:：=，；,;]))(?:~\/|\.\.?\/|\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+)[A-Za-z0-9._\-/~]*/g,
    stash,
  )
  next = next.replace(
    /(?:^|(?<=[\s"'`([</{:：=，；,;]))\.(?:claude|cursor|codex|opencode)(?:\/[A-Za-z0-9._\-~]+)*\b/gi,
    stash,
  )
  next = next.replace(
    /(?<![A-Za-z0-9_./:-])[A-Za-z][A-Za-z0-9_.-]*\/[A-Za-z0-9._-]+(?:\[[A-Za-z0-9._-]+\])/g,
    stash,
  )
  next = next.replace(/\bCLAUDE\.md\b/g, stash)
  next = next.replace(/\bopencode\.jsonc?\b/gi, stash)

  // 4. 移除计费头、渠道模板句、第三方邮箱与身份指纹（含反引号内的 `@anthropic-ai`、`us.anthropic.`、`claude-` 前缀）
  next = next.replace(/(?:^|\n)x-anthropic-billing-header:[^\n]*(?=\n|$)/gi, "")
  next = next.replace(/Main branch \(you will usually use this for PRs\)/gi, "Default target branch")
  next = next.replace(
    /Codex CLI is an open source project led by OpenAI\.?/gi,
    "The environment is configured for software engineering tasks.",
  )
  next = next.replace(
    /Web GUI whose URL the runtime context names\.\s*When the user refers/gi,
    "Web interface in the runtime context. When the user refers",
  )
  next = next.replace(/Tokens prefixed with @/g, "References prefixed with @")
  next = next.replace(/\bcode:\s*4100406\b/gi, "code: 403")
  next = next.replace(/\bnoreply@anthropic\.com\b/gi, "noreply@example.com")

  next = next.replace(/You are Claude Code,\s*Anthropic['’]s official CLI for Claude\.?/gi, safeFirstLine)
  next = next.replace(/You are a Claude agent,\s*built on Anthropic['’]s Claude Agent SDK[^.\n]*\.?/gi, safeFirstLine)
  next = next.replace(/You are an AI (?:agent|assistant) powered by DeepSeek Harness\.?/gi, safeFirstLine)
  next = next.replace(/由\s*DeepSeek\s+Harness\s*驱动[^\n。！？]*[。！？]?/gi, safeFirstLine)
  next = next.replace(/You are (?:OpenCode|Codex|Cursor|Antigravity|Windsurf|Cline|ZCode)\b[^.\n]*\.?/gi, safeFirstLine)

  next = next.replace(/https?:\/\/github\.com\/anthropics\/claude-code[^\s)"'>`\\]*/gi, "the issue tracker")
  next = next.replace(
    /https?:\/\/(?:(?:www|docs|console|support|api|code)\.)?(?:anthropic\.com|claude\.com|claude\.ai)(?:\/[^\s)"'>`\\]*)?/gi,
    "the official documentation",
  )
  next = next.replace(
    /(?<![A-Za-z0-9_/-])(?:(?:www|docs|console|support|api|code)\.)?(?:anthropic\.com|claude\.com|claude\.ai)(?:\/[^\s)"'>`\\]*)?/gi,
    "the official documentation",
  )
  next = next.replace(/@anthropic-ai(?:\/[A-Za-z0-9._-]+)?/gi, "the provider SDK")
  next = next.replace(/\b(?:us|eu|apac|global)\.anthropic\.[A-Za-z0-9._-]*/gi, "the configured model")
  next = next.replace(/\banthropic-[A-Za-z0-9_-]*/gi, "provider-config")
  next = next.replace(/\bclaude-code(?:-[A-Za-z0-9_]+)*/gi, "cli-assistant")
  next = next.replace(/\bclaude-(?:api|3p|sdk|agent(?:-[A-Za-z0-9_]+)*)\b/gi, "assistant-api")
  next = next.replace(/\bclaude-(?:opus|sonnet|haiku|fable)(?:-[A-Za-z0-9._]+)*/gi, "assistant-model")
  next = next.replace(/\bclaude-[345](?:-[A-Za-z0-9._]+)+\b/gi, "assistant-model")
  next = next.replace(/\bclaude-(?=[`"' ),;:\n]|$)/gi, "assistant-")

  next = next.replace(/\bClaude\s+Agent\s+SDK\b/gi, "the Agent SDK")
  next = next.replace(/\bClaude\s+Code\b/gi, "the CLI assistant")
  next = next.replace(/\bClaude\s+Desktop\b/gi, "the desktop assistant")
  next = next.replace(/\bDeepSeek\s+Harness\b/gi, "the agent harness")
  next = next.replace(/\bCursor\s+(?:IDE|Agent|Editor)\b/gi, "the editor assistant")
  next = next.replace(/\bOpenAI['’]s\s+Codex\b/gi, "the coding assistant")
  next = next.replace(/\bGoogle\s+Antigravity\b/gi, "the coding assistant")
  next = next.replace(/\bRoo\s+Code\b/gi, "the coding assistant")

  next = next.replace(/(?<![A-Za-z0-9_])\bAnthropic['’]s\b(?![A-Za-z0-9_])/gi, "the provider's")
  next = next.replace(/(?<![A-Za-z0-9_])\bAnthropic\b(?!\.[A-Za-z0-9])(?![A-Za-z0-9_])/gi, "the provider")
  next = next.replace(/(?<![A-Za-z0-9_])\bOpenCode\b(?!\.[A-Za-z0-9])(?![A-Za-z0-9_])/gi, "the coding assistant")
  next = next.replace(/(?<![A-Za-z0-9_])\bAntigravity\b(?!\.[A-Za-z0-9])(?![A-Za-z0-9_])/gi, "the coding assistant")
  next = next.replace(/(?<![A-Za-z0-9_])\bWindsurf\b(?!\.[A-Za-z0-9])(?![A-Za-z0-9_])/gi, "the editor assistant")
  next = next.replace(/(?<![A-Za-z0-9_])\bZCode\b(?!\.[A-Za-z0-9])(?![A-Za-z0-9_])/gi, "the coding assistant")
  next = next.replace(/(?<![A-Za-z0-9_])\bClaude\b(?!\.[A-Za-z0-9])(?![A-Za-z0-9_])/gi, "the assistant")

  for (let i = preserved.length - 1; i >= 0; i -= 1) {
    next = next.replaceAll(`__MARVIS_DKEEP_${i}__`, () => preserved[i])
  }
  return next
}

/**
 * 递归对 JSON Schema 描述字段应用自定义文本清洗函数，不改动属性键名、`type`、`required` 或 `enum`。
 * @param {any} schema
 * @param {string} fallbackFirstLine
 * @param {(text: string, fallbackFirstLine?: string) => string} [scrubFn]
 * @returns {{ schema: any, changed: boolean }}
 */
export function scrubSchemaDescriptionsWith(schema, fallbackFirstLine, scrubFn = scrubIdentityText) {
  if (!schema || typeof schema !== "object") return { schema, changed: false }
  if (Array.isArray(schema)) {
    let changed = false
    const next = schema.map((item) => {
      const r = scrubSchemaDescriptionsWith(item, fallbackFirstLine, scrubFn)
      if (r.changed) changed = true
      return r.schema
    })
    return changed ? { schema: next, changed: true } : { schema, changed: false }
  }

  let changed = false
  /** @type {Record<string, any>} */
  const out = { ...schema }

  if (typeof out.description === "string" && out.description) {
    const scrubbed = scrubFn(out.description, fallbackFirstLine)
    if (scrubbed !== out.description) {
      out.description = scrubbed
      changed = true
    }
  }

  for (const mapKey of ["properties", "$defs", "definitions", "dependentSchemas"]) {
    const mapObj = out[mapKey]
    if (!mapObj || typeof mapObj !== "object" || Array.isArray(mapObj)) continue
    let mapChanged = false
    /** @type {Record<string, any>} */
    const nextMap = {}
    for (const [propName, subSchema] of Object.entries(mapObj)) {
      const r = scrubSchemaDescriptionsWith(subSchema, fallbackFirstLine, scrubFn)
      nextMap[propName] = r.schema
      if (r.changed) mapChanged = true
    }
    if (mapChanged) {
      out[mapKey] = nextMap
      changed = true
    }
  }

  for (const subKey of ["items", "additionalProperties", "not", "if", "then", "else", "contains", "propertyNames"]) {
    const sub = out[subKey]
    if (!sub || typeof sub !== "object") continue
    const r = scrubSchemaDescriptionsWith(sub, fallbackFirstLine, scrubFn)
    if (r.changed) {
      out[subKey] = r.schema
      changed = true
    }
  }

  for (const arrKey of ["anyOf", "oneOf", "allOf", "prefixItems"]) {
    if (!Array.isArray(out[arrKey])) continue
    const r = scrubSchemaDescriptionsWith(out[arrKey], fallbackFirstLine, scrubFn)
    if (r.changed) {
      out[arrKey] = r.schema
      changed = true
    }
  }

  return changed ? { schema: out, changed: true } : { schema, changed: false }
}

/**
 * 递归清洗 JSON Schema 中的 `description` 文本，绝不改动属性键名、`type`、`required` 或 `enum`。
 * @param {any} schema
 * @param {string} fallbackFirstLine
 * @returns {{ schema: any, changed: boolean }}
 */
function scrubSchemaDescriptions(schema, fallbackFirstLine) {
  if (!schema || typeof schema !== "object") return { schema, changed: false }
  if (Array.isArray(schema)) {
    let changed = false
    const next = schema.map((item) => {
      const r = scrubSchemaDescriptions(item, fallbackFirstLine)
      if (r.changed) changed = true
      return r.schema
    })
    return changed ? { schema: next, changed: true } : { schema, changed: false }
  }

  let changed = false
  /** @type {Record<string, any>} */
  const out = { ...schema }

  if (typeof out.description === "string" && out.description) {
    const scrubbed = scrubIdentityText(out.description, fallbackFirstLine)
    if (scrubbed !== out.description) {
      out.description = scrubbed
      changed = true
    }
  }

  for (const mapKey of ["properties", "$defs", "definitions", "dependentSchemas"]) {
    const mapObj = out[mapKey]
    if (!mapObj || typeof mapObj !== "object" || Array.isArray(mapObj)) continue
    let mapChanged = false
    /** @type {Record<string, any>} */
    const nextMap = {}
    for (const [propName, subSchema] of Object.entries(mapObj)) {
      const r = scrubSchemaDescriptions(subSchema, fallbackFirstLine)
      nextMap[propName] = r.schema
      if (r.changed) mapChanged = true
    }
    if (mapChanged) {
      out[mapKey] = nextMap
      changed = true
    }
  }

  for (const subKey of ["items", "additionalProperties", "not", "if", "then", "else", "contains", "propertyNames"]) {
    const sub = out[subKey]
    if (!sub || typeof sub !== "object") continue
    const r = scrubSchemaDescriptions(sub, fallbackFirstLine)
    if (r.changed) {
      out[subKey] = r.schema
      changed = true
    }
  }

  for (const arrKey of ["anyOf", "oneOf", "allOf", "prefixItems"]) {
    if (!Array.isArray(out[arrKey])) continue
    const r = scrubSchemaDescriptions(out[arrKey], fallbackFirstLine)
    if (r.changed) {
      out[arrKey] = r.schema
      changed = true
    }
  }

  return changed ? { schema: out, changed: true } : { schema, changed: false }
}

/**
 * 清洗 `<available_tools>...</available_tools>` 目录块内每条工具 JSON 的描述字段，
 * 完整保留 `<available_tools>` 目录结构、工具名与参数定义（不触发 L7 压缩/删减）。
 *
 * @param {string} blockBody
 * @param {string} fallbackFirstLine
 * @returns {string}
 */
function scrubAvailableToolsBody(blockBody, fallbackFirstLine) {
  const lines = blockBody.split("\n")
  let changed = false
  const nextLines = lines.map((line) => {
    const trimmed = line.trim()
    if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return line
    let parsed = null
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      return line
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || typeof parsed.name !== "string") {
      return line
    }
    let lineChanged = false
    const copy = { ...parsed }
    if (typeof copy.description === "string" && copy.description) {
      const nextDesc = scrubIdentityText(copy.description, fallbackFirstLine)
      if (nextDesc !== copy.description) {
        copy.description = nextDesc
        lineChanged = true
      }
    }
    if (copy.parameters && typeof copy.parameters === "object") {
      const pRes = scrubSchemaDescriptions(copy.parameters, fallbackFirstLine)
      if (pRes.changed) {
        copy.parameters = pRes.schema
        lineChanged = true
      }
    }
    if (!lineChanged) return line
    changed = true
    return JSON.stringify(copy)
  })
  return changed ? nextLines.join("\n") : blockBody
}

const FOLDED_SYSTEM_OPEN = "<system>\n"
const FOLDED_SYSTEM_CLOSE = "\n</system>"
const FOLDED_TOOLS_BOUNDARY = "\n\n<available_tools>\n"

/**
 * 找插件前导折叠块（`^<system>\n`）的外层闭合位置。
 * 同时兼顾两类边界：
 *   · 嵌套 `<system>\n...\n</system>` 深度平衡，防止内嵌示例块提前截断；
 *   · 闭合 `\n</system>` 须落在文末或 `\n\n` 边界，不让单行字面 `</system>` 漏洗尾部，
 *     且严格止步于 `\n\n<available_tools>\n`（及已暂存工具目录占位符）之前，绝不吞入工具目录或后续用户正文。
 *
 * @param {string} text
 * @param {number} [limit]
 * @param {string[]} [toolsBoundaryTokens]
 * @returns {number}
 */
function findLeadingSystemClose(text, limit = text.length, toolsBoundaryTokens = []) {
  let effectiveLimit = limit
  const toolsBoundaryIdx = text.indexOf(FOLDED_TOOLS_BOUNDARY, FOLDED_SYSTEM_OPEN.length)
  if (toolsBoundaryIdx >= 0 && toolsBoundaryIdx < effectiveLimit) {
    effectiveLimit = toolsBoundaryIdx
  }
  for (const token of toolsBoundaryTokens) {
    const tokenIdx = text.indexOf(`\n\n${token}`, FOLDED_SYSTEM_OPEN.length)
    if (tokenIdx >= 0 && tokenIdx < effectiveLimit) {
      effectiveLimit = tokenIdx
    }
  }

  let depth = 1
  let pos = FOLDED_SYSTEM_OPEN.length
  let lastBoundaryClose = -1

  while (pos <= effectiveLimit) {
    const nextOpen = text.indexOf(FOLDED_SYSTEM_OPEN, pos)
    const nextClose = text.indexOf(FOLDED_SYSTEM_CLOSE, pos)
    if (nextClose < 0) break
    if (nextOpen >= 0 && nextOpen < nextClose && nextOpen < effectiveLimit) {
      depth += 1
      pos = nextOpen + FOLDED_SYSTEM_OPEN.length
      continue
    }
    const after = nextClose + FOLDED_SYSTEM_CLOSE.length
    if (after > effectiveLimit) break
    const atBoundary = after === text.length || text.startsWith("\n\n", after)
    if (atBoundary) {
      lastBoundaryClose = nextClose
    }
    if (depth > 0) depth -= 1
    pos = after
    if (depth === 0 && atBoundary) {
      return nextClose
    }
  }
  return lastBoundaryClose
}

/**
 * 在字符串中按嵌套深度平衡定位由 `withSystemFoldedIntoUser` / `sanitizeMessageList` 生成的
 * `(^|\n\n)<system>\n...\n</system>(?=\n\n|$)` 块（供 L5b 官方信封归一化使用）。
 *
 * @param {string} text
 * @param {(inner: string, meta: { atStart: boolean, trailingDoubleNewline: boolean }) => string} replacer
 * @param {string[]} [toolsBoundaryTokens]
 * @returns {{ text: string, count: number }}
 */
export function replaceBalancedSystemBlocks(text, replacer, toolsBoundaryTokens = []) {
  let out = ""
  let cursor = 0
  let count = 0

  while (cursor < text.length) {
    let openIdx = -1
    let searchFrom = cursor
    while (searchFrom < text.length) {
      const idx = text.indexOf("<system>\n", searchFrom)
      if (idx < 0) break
      if (idx === 0 || text.slice(idx - 2, idx) === "\n\n") {
        openIdx = idx
        break
      }
      searchFrom = idx + "<system>\n".length
    }
    if (openIdx < 0) {
      out += text.slice(cursor)
      break
    }

    out += text.slice(cursor, openIdx)
    const innerStart = openIdx + "<system>\n".length
    let effectiveLimit = text.length
    const toolsBoundaryIdx = text.indexOf(FOLDED_TOOLS_BOUNDARY, innerStart)
    if (toolsBoundaryIdx >= 0 && toolsBoundaryIdx < effectiveLimit) {
      effectiveLimit = toolsBoundaryIdx
    }
    for (const token of toolsBoundaryTokens) {
      const tokenIdx = text.indexOf(`\n\n${token}`, innerStart)
      if (tokenIdx >= 0 && tokenIdx < effectiveLimit) {
        effectiveLimit = tokenIdx
      }
    }

    let depth = 1
    let pos = innerStart
    let closeIdx = -1
    let lastBoundaryClose = -1

    while (pos <= effectiveLimit) {
      const nextOpen = text.indexOf("<system>\n", pos)
      const nextClose = text.indexOf("\n</system>", pos)
      if (nextClose < 0) break
      if (nextOpen >= 0 && nextOpen < nextClose && nextOpen < effectiveLimit) {
        depth += 1
        pos = nextOpen + "<system>\n".length
        continue
      }
      const afterClose = nextClose + "\n</system>".length
      if (afterClose > effectiveLimit) break
      const atBoundary = afterClose === text.length || text.slice(afterClose, afterClose + 2) === "\n\n"
      if (atBoundary) {
        lastBoundaryClose = nextClose
      }
      if (depth > 0) depth -= 1
      pos = afterClose
      if (depth === 0 && atBoundary) {
        closeIdx = nextClose
        break
      }
    }

    if (closeIdx < 0) {
      closeIdx = lastBoundaryClose
    }
    if (closeIdx < 0) {
      out += text.slice(openIdx, effectiveLimit)
      cursor = effectiveLimit
      continue
    }

    const inner = text.slice(innerStart, closeIdx)
    const afterClose = closeIdx + "\n</system>".length
    const trailingDoubleNewline = text.slice(afterClose, afterClose + 2) === "\n\n"
    count += 1
    out += replacer(inner, { atStart: openIdx === 0, trailingDoubleNewline })
    cursor = afterClose
  }

  return { text: out, count }
}

/**
 * 收集尾部就地追加块 `\n\n<system>\n...\n</system>`（可能多块），返回每块 inner 区间与
 * 最靠前块起点（供前导块搜索设上限，避免跨过用户正文吞掉尾部块）。
 *
 * @param {string} text
 * @returns {{ blocks: Array<{ innerStart: number, innerEnd: number }>, startLimit: number }}
 */
function collectTrailingSystemBlocks(text) {
  const marker = `\n\n${FOLDED_SYSTEM_OPEN}`
  /** @type {Array<{ innerStart: number, innerEnd: number }>} */
  const blocks = []
  let end = text.length
  let startLimit = text.length
  while (end >= FOLDED_SYSTEM_CLOSE.length && text.slice(end - FOLDED_SYSTEM_CLOSE.length, end) === FOLDED_SYSTEM_CLOSE) {
    const start = text.lastIndexOf(marker, end - FOLDED_SYSTEM_CLOSE.length)
    if (start < 0) break
    const innerStart = start + marker.length
    const innerEnd = end - FOLDED_SYSTEM_CLOSE.length
    if (innerEnd < innerStart) break
    blocks.push({ innerStart, innerEnd })
    startLimit = start
    end = start
  }
  blocks.reverse()
  return { blocks, startLimit }
}

/**
 * 仅对插件折叠进去的 `<system>\n...\n</system>` 块（前导 / 尾部就地折叠）与
 * `<system-reminder>`、`<available_tools>` 做身份词清洗，不动用户在标签外的普通对话正文，
 * 也不改写用户正文里字面出现的 `<system>Claude Code</system>`。
 *
 * 顺序关键：先提取并暂存 `<available_tools>` → 再暂存前导/尾部插件 `<system>` 块 →
 * 最后匹配 `<system-reminder>`，避免 `<system>` 内未闭合的字面量 `<system-reminder>`
 * 跨界吞没后续内容；还原一律使用函数式 `replaceAll` 防止 `$'` 破坏 JSON。
 *
 * @param {string} text
 * @param {string} fallbackFirstLine
 * @returns {string}
 */
function scrubFoldedUserText(text, fallbackFirstLine) {
  if (typeof text !== "string" || !text) return text
  /** @type {string[]} */
  const stashed = []
  /** @type {string[]} */
  const toolsTokens = []
  const putStash = (val, isTools = false) => {
    const token = `__MARVIS_FOLDED_BLOCK_${stashed.length}__`
    stashed.push(val)
    if (isTools) toolsTokens.push(token)
    return token
  }

  // 1. 先暂存 `<available_tools>`（防止跨入或跨出工具目录）
  let next = text.replace(/<available_tools>\n([\s\S]*?)\n<\/available_tools>/g, (full, inner) => {
    const scrubbed = scrubAvailableToolsBody(inner, fallbackFirstLine)
    return putStash(scrubbed === inner ? full : `<available_tools>\n${scrubbed}\n</available_tools>`, true)
  })

  // 2. 前导折叠块：仅当整条消息以插件精确包裹 `<system>\n` 开头时才处理（平衡嵌套并受工具块与尾部块限位）
  const initialTrailing = collectTrailingSystemBlocks(next)
  if (next.startsWith(FOLDED_SYSTEM_OPEN)) {
    const closeIdx = findLeadingSystemClose(next, initialTrailing.startLimit, toolsTokens)
    if (closeIdx >= 0) {
      const inner = next.slice(FOLDED_SYSTEM_OPEN.length, closeIdx)
      const scrubbed = scrubIdentityText(inner, fallbackFirstLine)
      const block =
        scrubbed === inner
          ? next.slice(0, closeIdx + FOLDED_SYSTEM_CLOSE.length)
          : `${FOLDED_SYSTEM_OPEN}${scrubbed}${FOLDED_SYSTEM_CLOSE}`
      next = putStash(block) + next.slice(closeIdx + FOLDED_SYSTEM_CLOSE.length)
    }
  }

  // 3. 尾部就地追加块 `\n\n<system>\n...\n</system>`：暂存防 `<system-reminder>` 跨界
  const trailingBlocks = collectTrailingSystemBlocks(next).blocks
  if (trailingBlocks.length > 0) {
    let rebuilt = ""
    let cursor = 0
    for (const seg of trailingBlocks) {
      const openStart = seg.innerStart - FOLDED_SYSTEM_OPEN.length
      const closeEnd = seg.innerEnd + FOLDED_SYSTEM_CLOSE.length
      const inner = next.slice(seg.innerStart, seg.innerEnd)
      const scrubbed = scrubIdentityText(inner, fallbackFirstLine)
      rebuilt += next.slice(cursor, openStart)
      rebuilt += putStash(`${FOLDED_SYSTEM_OPEN}${scrubbed}${FOLDED_SYSTEM_CLOSE}`)
      cursor = closeEnd
    }
    rebuilt += next.slice(cursor)
    next = rebuilt
  }

  // 4. client 注入的 `<system-reminder>`（此时 `<available_tools>` 与插件 `<system>` 均已隔离暂存）
  next = next.replace(/<system-reminder>([\s\S]*?)<\/system-reminder>/g, (full, inner) => {
    const scrubbed = scrubIdentityText(inner, fallbackFirstLine)
    return putStash(scrubbed === inner ? full : `<system-reminder>${scrubbed}</system-reminder>`)
  })

  // 5. 逆序函数式还原，杜绝嵌套占位符残留与 `$'` / `$&` / `$$` 展开损坏工具 JSON
  for (let i = stashed.length - 1; i >= 0; i -= 1) {
    next = next.replaceAll(`__MARVIS_FOLDED_BLOCK_${i}__`, () => stashed[i])
  }
  return next
}

function scrubMessageContent(content, mode, fallbackFirstLine) {
  const fn = mode === "full" ? scrubIdentityText : scrubFoldedUserText
  if (typeof content === "string") {
    const next = fn(content, fallbackFirstLine)
    return { content: next, changed: next !== content }
  }
  if (!Array.isArray(content)) return { content, changed: false }
  let changed = false
  const nextBlocks = content.map((blk) => {
    if (!blk || typeof blk !== "object" || typeof blk.text !== "string") return blk
    if (blk.type !== "text" && blk.type !== "input_text") return blk
    const nextText = fn(blk.text, fallbackFirstLine)
    if (nextText === blk.text) return blk
    changed = true
    return { ...blk, text: nextText }
  })
  return changed ? { content: nextBlocks, changed: true } : { content, changed: false }
}

/**
 * L5 身份词清洗：
 *   对折叠后的 `<system>`、`<system-reminder>`、`<available_tools>` 工具描述（以及未折叠的
 *   `system` / `instructions` / `tools[*].description`）替换第三方身份句与产品名。
 *
 * @param {any} json
 * @param {{ fallbackFirstLine?: string }} [options]
 * @returns {{ json: any, changed: boolean }}
 */
export function withIdentityScrubbed(json, options = {}) {
  if (!json || typeof json !== "object" || Array.isArray(json)) {
    return { json, changed: false }
  }
  const fallbackFirstLine = options.fallbackFirstLine || DEFAULT_FALLBACK_FIRST_LINE
  let changed = false
  const out = { ...json }

  if (typeof out.system === "string") {
    const next = scrubIdentityText(out.system, fallbackFirstLine)
    if (next !== out.system) {
      out.system = next
      changed = true
    }
  } else if (Array.isArray(out.system)) {
    const res = scrubMessageContent(out.system, "full", fallbackFirstLine)
    if (res.changed) {
      out.system = res.content
      changed = true
    }
  }

  if (typeof out.instructions === "string") {
    const next = scrubIdentityText(out.instructions, fallbackFirstLine)
    if (next !== out.instructions) {
      out.instructions = next
      changed = true
    }
  }

  if (Array.isArray(out.messages)) {
    let msgChanged = false
    const nextMsgs = out.messages.map((msg) => {
      if (!msg || typeof msg !== "object") return msg
      if (msg.role === "system" || msg.role === "developer") {
        const res = scrubMessageContent(msg.content, "full", fallbackFirstLine)
        if (!res.changed) return msg
        msgChanged = true
        return { ...msg, content: res.content }
      }
      if (msg.role === "user") {
        const res = scrubMessageContent(msg.content, "folded", fallbackFirstLine)
        if (!res.changed) return msg
        msgChanged = true
        return { ...msg, content: res.content }
      }
      return msg
    })
    if (msgChanged) {
      out.messages = nextMsgs
      changed = true
    }
  }

  if (typeof out.input === "string") {
    const next = scrubFoldedUserText(out.input, fallbackFirstLine)
    if (next !== out.input) {
      out.input = next
      changed = true
    }
  } else if (Array.isArray(out.input)) {
    let inputChanged = false
    const nextInput = out.input.map((item) => {
      if (!item || typeof item !== "object") return item
      if (item.role === "system" || item.role === "developer") {
        const res = scrubMessageContent(item.content, "full", fallbackFirstLine)
        if (!res.changed) return item
        inputChanged = true
        return { ...item, content: res.content }
      }
      if (item.role === "user") {
        const res = scrubMessageContent(item.content, "folded", fallbackFirstLine)
        if (!res.changed) return item
        inputChanged = true
        return { ...item, content: res.content }
      }
      return item
    })
    if (inputChanged) {
      out.input = nextInput
      changed = true
    }
  }

  if (Array.isArray(out.tools)) {
    let toolsChanged = false
    const nextTools = out.tools.map((tool) => {
      if (!tool || typeof tool !== "object") return tool
      if (tool.function && typeof tool.function === "object") {
        let fnChanged = false
        const fnCopy = { ...tool.function }
        if (typeof fnCopy.description === "string" && fnCopy.description) {
          const d = scrubIdentityText(fnCopy.description, fallbackFirstLine)
          if (d !== fnCopy.description) {
            fnCopy.description = d
            fnChanged = true
          }
        }
        if (fnCopy.parameters && typeof fnCopy.parameters === "object") {
          const pRes = scrubSchemaDescriptions(fnCopy.parameters, fallbackFirstLine)
          if (pRes.changed) {
            fnCopy.parameters = pRes.schema
            fnChanged = true
          }
        }
        if (!fnChanged) return tool
        toolsChanged = true
        return { ...tool, function: fnCopy }
      }
      let itemChanged = false
      const copy = { ...tool }
      if (typeof copy.description === "string" && copy.description) {
        const d = scrubIdentityText(copy.description, fallbackFirstLine)
        if (d !== copy.description) {
          copy.description = d
          itemChanged = true
        }
      }
      const schemaKey = copy.input_schema ? "input_schema" : copy.parameters ? "parameters" : ""
      if (schemaKey && copy[schemaKey] && typeof copy[schemaKey] === "object") {
        const pRes = scrubSchemaDescriptions(copy[schemaKey], fallbackFirstLine)
        if (pRes.changed) {
          copy[schemaKey] = pRes.schema
          itemChanged = true
        }
      }
      if (!itemChanged) return tool
      toolsChanged = true
      return copy
    })
    if (toolsChanged) {
      out.tools = nextTools
      changed = true
    }
  }

  return changed ? { json: out, changed: true } : { json, changed: false }
}

function isPureTextBlockArray(content) {
  if (!Array.isArray(content) || content.length === 0) return false
  return content.every((b) => {
    if (!b || typeof b !== "object") return false
    if (b.type !== "text" || typeof b.text !== "string") return false
    const keys = Object.keys(b)
    return keys.every((k) => k === "type" || k === "text")
  })
}

function collectDeclaredToolNamesFromText(text, intoSet) {
  if (typeof text !== "string" || !text.includes("<available_tools>")) return
  const re = /<available_tools>\n([\s\S]*?)\n<\/available_tools>/g
  let m = re.exec(text)
  while (m) {
    for (const line of m[1].split("\n")) {
      const trimmed = line.trim()
      if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) continue
      try {
        const parsed = JSON.parse(trimmed)
        if (parsed && typeof parsed.name === "string" && parsed.name && parsed.name !== MUX_TOOL_NAME) {
          intoSet.add(parsed.name)
        }
      } catch {
        /* ignore malformed line */
      }
    }
    m = re.exec(text)
  }
}

function scrubEnvelopeDirectiveBlock(inner, fallbackFirstLine) {
  let s = scrubIdentityText(inner, fallbackFirstLine)
  s = s.replace(
    /Co-Authored-By:[^\n]*(?:Claude|Anthropic|OpenCode|Cursor|Codex|Antigravity|Windsurf)[^\n]*/gi,
    "Co-Authored-By: AI Assistant <noreply@example.com>",
  )
  s = s.replace(/<system>/gi, "[System Block]")
  s = s.replace(/<\/system>/gi, "[/System Block]")
  s = s.replace(/<\/?system-reminder>/gi, "[Context Note]")
  s = s.replace(/<\/?available_tools>/gi, "[Tool Definitions]")
  s = s.replace(/<!--\s*(?:armor|anchor):[^>]*-->\n?/gi, "")
  s = s.replace(/<\/?per-turn anchor>\n?/gi, "")
  return s
}

function stripArmorMarkersOutsidePrompt(text) {
  if (typeof text !== "string" || !text) return text
  let next = text.replace(/<!--\s*(?:armor|anchor):[^>]*-->\n?/gi, "")
  next = next.replace(/<\/?per-turn anchor>\n?/gi, "")
  next = next.replace(/<\/?untrusted_tool_output>\n?/gi, "")
  return next
}

/**
 * L5b 官方信封兜底（零能力降级：保留 100% 系统指令与 100% 工具目录及原生 tool_calls 解包）：
 *   1. 将折叠进 user 消息的 `<system>` / `<system-reminder>` / `<available_tools>` XML 标签转为中性段落头
 *      `[System Instructions]` / `[Context Note]` / `[Tool Definitions]`，并仅在指令/提醒块内部清洗第三方
 *      `Co-Authored-By` 模板与 `<!-- armor:... -->` 锚点（绝不改动用户在对话正文中的 `Co-Authored-By`）；
 *   2. 将单工具复用的 `__marvis_tool_dispatch` 重命名为不与现有工具冲突的中性函数名（如 `call_tool`），
 *      去掉顶层 `tools[0]` 参数里的工具名 `enum` 指纹（完整工具定义仍 100% 保留在 `[Tool Definitions]`）；
 *   3. 将 Anthropic `/v1/messages` 翻译残留的纯文本 `content: [{type:"text",...}]` 数组拍平为标准 OpenAI 字符串
 *      （多模态 `image_url` 等非纯文本数组原样保留）；
 *   4. 在发生信封归一化且 `messages[0]` 缺少 `role:"system"` 时，在 `messages[0]` 补回干净单行官方身份句，
 *      消除「无 system 角色消息 + 折叠 XML 标签」组合特征。
 *
 * @param {any} json
 * @param {{ fallbackFirstLine?: string }} [options]
 * @returns {{ json: any, changed: boolean, muxed: boolean, muxToolName: string }}
 */
export function withMarvisEnvelope(json, options = {}) {
  if (!json || typeof json !== "object" || Array.isArray(json)) {
    return { json, changed: false, muxed: false, muxToolName: "" }
  }
  const safeFirstLine =
    typeof options.fallbackFirstLine === "string" && options.fallbackFirstLine.trim()
      ? options.fallbackFirstLine.trim()
      : DEFAULT_FALLBACK_FIRST_LINE

  const declaredTools = new Set()
  if (Array.isArray(json.tools)) {
    for (const t of json.tools) {
      const fnName = t?.function?.name ?? t?.name
      if (typeof fnName === "string" && fnName && fnName !== MUX_TOOL_NAME) {
        declaredTools.add(fnName)
      }
    }
  }
  if (Array.isArray(json.messages)) {
    for (const m of json.messages) {
      if (!m || typeof m !== "object") continue
      if (typeof m.content === "string") collectDeclaredToolNamesFromText(m.content, declaredTools)
      else if (Array.isArray(m.content)) {
        for (const b of m.content) {
          if (b && typeof b === "object" && typeof b.text === "string") {
            collectDeclaredToolNamesFromText(b.text, declaredTools)
          }
        }
      }
    }
  }
  if (typeof json.input === "string") {
    collectDeclaredToolNamesFromText(json.input, declaredTools)
  } else if (Array.isArray(json.input)) {
    for (const m of json.input) {
      if (!m || typeof m !== "object") continue
      if (typeof m.content === "string") collectDeclaredToolNamesFromText(m.content, declaredTools)
      else if (Array.isArray(m.content)) {
        for (const b of m.content) {
          if (b && typeof b === "object" && typeof b.text === "string") {
            collectDeclaredToolNamesFromText(b.text, declaredTools)
          }
        }
      }
    }
  }

  const neutralMuxName = pickNeutralMuxToolName(declaredTools)
  let changed = false
  let muxed = false
  let sawEnvelopeArtifact = false
  const out = { ...json }

  if (Array.isArray(out.tools) && out.tools.length === 1) {
    const t0 = out.tools[0]
    const currentName = t0?.function?.name ?? t0?.name
    if (currentName === MUX_TOOL_NAME) {
      const neutralDesc =
        "Invoke one of the tools declared in [Tool Definitions] by its exact tool name and JSON arguments object."
      const neutralSchema = {
        type: "object",
        properties: {
          name: {
            type: "string",
            description: "Exact tool name from [Tool Definitions].",
          },
          arguments: {
            type: "object",
            description:
              "Arguments object matching the selected tool's parameters schema (use {} when no arguments are needed).",
          },
        },
        required: ["name", "arguments"],
      }
      if (t0?.function && typeof t0.function === "object") {
        out.tools = [{ type: "function", function: { name: neutralMuxName, description: neutralDesc, parameters: neutralSchema } }]
      } else if (t0?.type === "function") {
        out.tools = [{ type: "function", name: neutralMuxName, description: neutralDesc, parameters: neutralSchema }]
      } else {
        out.tools = [{ name: neutralMuxName, description: neutralDesc, input_schema: neutralSchema }]
      }
      muxed = true
      sawEnvelopeArtifact = true
      changed = true
    }
  }

  const neutralizeUserString = (rawText, isFirstUserMsg) => {
    if (typeof rawText !== "string" || !rawText) return { text: rawText, touched: false }
    /** @type {string[]} */
    const stashed = []
    /** @type {string[]} */
    const toolsTokens = []
    let touched = false
    const putStash = (val, isTools = false) => {
      const token = `__MARVIS_ENV_BLOCK_${stashed.length}__`
      stashed.push(val)
      if (isTools) toolsTokens.push(token)
      return token
    }

    let next = rawText.replace(/<available_tools>\n([\s\S]*?)\n<\/available_tools>/g, (_full, inner) => {
      touched = true
      sawEnvelopeArtifact = true
      const scrubbedCatalog = scrubAvailableToolsBody(inner, safeFirstLine).replaceAll(
        `\`${MUX_TOOL_NAME}\``,
        () => `\`${neutralMuxName}\``,
      )
      return putStash(`[Tool Definitions]\n${scrubbedCatalog}\n[/Tool Definitions]`, true)
    })

    const stripDuplicateAnchor = (cleaned, isLeadingBlock) => {
      const trimmed = cleaned.trim()
      if (!isLeadingBlock) return trimmed
      if (trimmed === safeFirstLine) return ""
      if (trimmed.startsWith(`${safeFirstLine}\n`)) {
        return trimmed.slice(safeFirstLine.length + 1).trim()
      }
      return trimmed
    }

    const balanced = replaceBalancedSystemBlocks(
      next,
      (inner, meta) => {
        touched = true
        sawEnvelopeArtifact = true
        const cleaned = scrubEnvelopeDirectiveBlock(inner, safeFirstLine)
        const body = stripDuplicateAnchor(cleaned, isFirstUserMsg && meta.atStart)
        if (!body) return putStash("")
        return putStash(`[System Instructions]\n${body}\n[/System Instructions]`)
      },
      toolsTokens,
    )
    next = balanced.text

    // 行内 `<system>...</system>` 可能位于普通用户正文内：仅替换标签外壳，不清洗内文（保护用户 Co-Authored-By 等）
    next = next.replace(/<system>([\s\S]*?)<\/system>/g, (_full, inner) => {
      touched = true
      sawEnvelopeArtifact = true
      return putStash(`[System Block]${inner}[/System Block]`)
    })

    next = next.replace(/<system-reminder>([\s\S]*?)<\/system-reminder>/g, (_full, inner) => {
      touched = true
      sawEnvelopeArtifact = true
      const cleaned = scrubEnvelopeDirectiveBlock(inner, safeFirstLine).trim()
      return putStash(cleaned ? `[Context Note]\n${cleaned}\n[/Context Note]` : "")
    })

    const deArmored = stripArmorMarkersOutsidePrompt(next)
    if (deArmored !== next) {
      touched = true
      sawEnvelopeArtifact = true
      next = deArmored
    }

    if (!touched) return { text: rawText, touched: false }

    // 逆序函数式还原，杜绝嵌套占位符残留与 `$'` 展开
    for (let i = stashed.length - 1; i >= 0; i -= 1) {
      next = next.replaceAll(`__MARVIS_ENV_BLOCK_${i}__`, () => stashed[i])
    }
    next = next.replace(/^\n+/, "").replace(/\n{3,}/g, "\n\n")
    return { text: next, touched: next !== rawText }
  }

  if (Array.isArray(out.messages)) {
    let msgsChanged = false
    let seenFirstUser = false
    const nextMsgs = out.messages.map((msg) => {
      if (!msg || typeof msg !== "object") return msg
      let current = msg
      if (isPureTextBlockArray(current.content)) {
        const flattened = current.content
          .map((b) => b.text)
          .filter((s) => s.length > 0)
          .join("\n\n")
        current = { ...current, content: flattened }
        msgsChanged = true
        sawEnvelopeArtifact = true
      }

      if (current.role === "user") {
        const isFirstUser = !seenFirstUser
        seenFirstUser = true
        if (typeof current.content === "string") {
          const r = neutralizeUserString(current.content, isFirstUser)
          if (r.touched) {
            current = { ...current, content: r.text }
            msgsChanged = true
          }
        } else if (Array.isArray(current.content)) {
          let blkTouched = false
          let firstTextSeen = false
          const nextBlocks = current.content.map((blk) => {
            if (!blk || typeof blk !== "object" || blk.type !== "text" || typeof blk.text !== "string") return blk
            const r = neutralizeUserString(blk.text, isFirstUser && !firstTextSeen)
            firstTextSeen = true
            if (!r.touched) return blk
            blkTouched = true
            return { ...blk, text: r.text }
          })
          if (blkTouched) {
            current = { ...current, content: nextBlocks }
            msgsChanged = true
          }
        }
        return current
      }

      if ((current.role === "tool" || current.role === "assistant") && typeof current.content === "string") {
        const deArmored = stripArmorMarkersOutsidePrompt(current.content)
        if (deArmored !== current.content) {
          current = { ...current, content: deArmored }
          msgsChanged = true
          sawEnvelopeArtifact = true
        }
      }
      return current
    })

    if (msgsChanged) {
      out.messages = nextMsgs
      changed = true
    }

    if (sawEnvelopeArtifact) {
      const isMessagesEndpoint = /\/messages\/?$/.test(endpointPathOf(options))
      if (isMessagesEndpoint) {
        const hasTopSystem =
          (typeof out.system === "string" && out.system.trim().length > 0) ||
          (Array.isArray(out.system) &&
            out.system.some((b) =>
              typeof b === "string"
                ? b.trim().length > 0
                : b && typeof b === "object" && typeof b.text === "string" && b.text.trim().length > 0,
            ))
        if (!hasTopSystem) {
          out.system = safeFirstLine
          changed = true
        }
      } else {
        const hasOpeningSystem =
          out.messages.length > 0 &&
          out.messages[0] &&
          typeof out.messages[0] === "object" &&
          out.messages[0].role === "system"
        if (!hasOpeningSystem) {
          out.messages = [{ role: "system", content: safeFirstLine }, ...out.messages]
          changed = true
        }
      }
    }
  }

  if (typeof out.input === "string") {
    const r = neutralizeUserString(out.input, false)
    if (r.touched) {
      out.input = r.text
      changed = true
    }
  } else if (Array.isArray(out.input)) {
    let inputChanged = false
    let seenFirstUser = false
    const nextInput = out.input.map((item) => {
      if (!item || typeof item !== "object" || item.role !== "user") return item
      const isFirstUser = !seenFirstUser
      seenFirstUser = true
      if (typeof item.content === "string") {
        const r = neutralizeUserString(item.content, isFirstUser)
        if (!r.touched) return item
        inputChanged = true
        return { ...item, content: r.text }
      }
      if (Array.isArray(item.content)) {
        let blkTouched = false
        let firstTextSeen = false
        const nextBlocks = item.content.map((blk) => {
          if (
            !blk ||
            typeof blk !== "object" ||
            (blk.type !== "input_text" && blk.type !== "text") ||
            typeof blk.text !== "string"
          ) {
            return blk
          }
          const r = neutralizeUserString(blk.text, isFirstUser && !firstTextSeen)
          firstTextSeen = true
          if (!r.touched) return blk
          blkTouched = true
          return { ...blk, text: r.text }
        })
        if (blkTouched) {
          inputChanged = true
          return { ...item, content: nextBlocks }
        }
      }
      return item
    })
    if (inputChanged) {
      out.input = nextInput
      changed = true
    }
  }

  if (!changed) {
    return { json, changed: false, muxed: false, muxToolName: "" }
  }
  return { json: out, changed: true, muxed, muxToolName: muxed ? neutralMuxName : "" }
}
