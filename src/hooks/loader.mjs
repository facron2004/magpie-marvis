// ④ auth.loader —— 接管所有出站请求
//
// 这里只做四件事：
//   1. 每次请求**现签一个 uskey**（同一 uskey 只给 2 次，第 3 次 403）
//   2. 换成这个账号的 Ual-Access-* 头（模型网关不认 Bearer，只认这套）
//   3. 把「模型不可用」翻成 404、「登录失效」翻成 401 + X-Magpie-Sign-In: expired
//   4. **把 Response 原样交回去** —— 绝不在 fetch 里读流（读了就是「只有第一段就结束」）
//
// ⚠ 实测：把 UAL 签名头（md5 body+ts+accessKey+nonce）加到模型网关上是**错的** ——
//   会从 403 风控变成 401 登录态过期。那套只用于 /v3/*。

import { createHash } from "node:crypto"
import { BASE_V1, DEFAULT_MODEL, DISPLAY_BY_SLOT, PROVIDER, PLUGIN_VERSION, canonicalModelId, isUnavailableModel, FIRST_LINE_OPTION_KEY } from "../context.mjs"
import { llmHeaders } from "../marvis/protocol.mjs"
import { normalizeTools } from "../marvis/tool-schema.mjs"
import { withToolsMultiplexed, unwrapMultiplexedResponse } from "../marvis/tool-mux.mjs"
import { withOfficialBridge, withNativeContract, unwrapBridgedResponse } from "../marvis/tool-bridge.mjs"
import {
  appendSystemBlockToUserMessage,
  endpointPathOf,
  mergeAdjacentUserTurns,
  prependSystemBlockToUserMessage,
  withCleanShell,
  withIdentityScrubbed,
  withMarvisEnvelope,
} from "../marvis/request-sanitize.mjs"
import { parseAndSanitizeUpstreamError, recordForbiddenEvidence, summarizeRequestShape } from "../marvis/forbidden-evidence.mjs"
import { InvalidImageError, normalizeMessages } from "../marvis/images.mjs"

/**
 * 上游说「模型不行」的信号 —— 只收**模型级**的，映射成 404（搁置这个模型，不打死账号）。
 *
 * ⚠ `4130001` = `无效模型id`（请求体里的 model 不是注册表里的槽位）。
 * ⚠ `5104002` 是 **RPC 500**，这个业务码本身不等于模型失效 —— 不能加进来：
 *   把 5104002 全局映射成 404 会把正常模型的上游抖动误判成「模型不可用」，
 *   能用的模型和账号都会被标成失效。
 */
const MODEL_ISSUE =
  /model.*not (found|exist|allowed|available)|no such model|不支持.*模型|模型.*(不存在|未开通|不可用)|无效模型\s*id|4130001|4100402/i

/** 风控（uskey 配额用完 / 缺 MarvisExt）—— 可重试，但要换新 uskey */
const RISK_BLOCK = /4100404|风控拦截/

/** 登录态过期 */
const AUTH_EXPIRED = /4100403|登录态过期|未登录/

/**
 * 上下文超限：`3000100` / `max input token error`。
 *
 * 实测（2026-12-08，Claude Code SDK）：`main-auto` 在**带工具**时，prompt + max_tokens
 * 超过约 128k 就报这个；同一请求（133 工具 ≈ 101k tokens + 35.5k 字符 system + 32k
 * max_tokens）换 `deepseek-v4-pro-external` 槽位直接 200。不带工具时 main-auto 能吃到
 * 190k tokens，所以这是工具场景下的槽位限制，不是账号或插件参数问题。
 */
const CONTEXT_LIMIT = /3000100|max input token/i

/** 403 内容过滤的响应指纹（「非法请求」/ permission_error） */
const CONTENT_FILTER_TEXT = /非法请求|permission_error/i

/**
 * 主槽位吃不下时的第二落点：`deepseek-v4-pro-external`（卡片上的 `-antidowngrade`）。
 * 只换模型槽位重发一次，不改调用方给的其他任何参数。
 */
const LARGE_CONTEXT_MODEL = "qwen-memory-compression-int8"

/**
 * 2027-01-01 20:10+ 起上游 `/v1/chat/completions` 对本地直连一律 4100406（官方客户端 agent.run
 * 已迁云端长连接）；同网关 `/v1/messages` 仍接受 OpenAI 形状请求且原生支持 tools。
 */
const CHAT_COMPLETIONS_PATH_RX = /\/chat\/completions\b/

/**
 * `/v1/messages` 上还活着的内部槽位（5104002 时按顺序换一个重发）：
 * 其余 DeepSeek / 混元槽位「模型在册、后端没了」，稳定回 500 5104002。
 */
const ALIVE_FALLBACK_MODELS = ["main-auto", "qwen-memory-compression-int8", "observation-compress-model"]
const DEAD_MODEL_TTL_MS = 10 * 60 * 1000
/** @type {Map<string, number>} 5104002 槽位 → 到期时间；main-auto 按 prompt 路由不缓存 */
const deadModelUntil = new Map()

function isDeadModel(model) {
  const until = deadModelUntil.get(String(model ?? ""))
  return Boolean(until && Date.now() < until)
}

function markDeadModel(model) {
  const id = String(model ?? "")
  if (!id || ALIVE_FALLBACK_MODELS.includes(id)) return
  deadModelUntil.set(id, Date.now() + DEAD_MODEL_TTL_MS)
}

/** 测试用：清空 5104002 死槽缓存 */
export function resetDeadModelCache() {
  deadModelUntil.clear()
}

/** `/v1/messages` 拒收 role:"developer"（400 3000101），统一并成 system */
function normalizeDeveloperRoles(messages) {
  if (!Array.isArray(messages)) return messages
  let changed = false
  const out = messages.map((m) => {
    if (m && typeof m === "object" && m.role === "developer") {
      changed = true
      return { ...m, role: "system" }
    }
    return m
  })
  return changed ? out : messages
}

/**
 * Marvis 的内容过滤拦的是「**system 首行 + 词对 + 单个空格**」（issue #22 / #26）。
 *
 * 2026-11-15 首次定位 + 2026-11-16 复测（直打上游，只换 system prompt 第一句）：
 *
 *   `You are an AI agent powered by DeepSeek Harness.`      → 403 非法请求
 *   中文写法（由 DeepSeek Harness 驱动…）                    → 403 非法请求
 *   全小写同一句                                             → 403（大小写不敏感）
 *   句末加 ! 或 ,                                            → 403（句末符号无效）
 *   同一句放第 2 行 / 行内带前缀 / user 或 assistant 角色     → 200
 *   `DeepSeek-Harness` / `DeepSeek — Harness`               → 200（词间插字符放行）
 *
 * ⇒ 判据是「首行里的词对」，不是「整句模板」。只认英文整句会漏掉中文与本地化写法 ——
 *   它们照样 403，而且因为不命中模板，连 content_filtered 诊断都不会触发，
 *   用户看到的仍是宿主那句「API 密钥无效」。
 */
/**
 * 上游内容过滤拦截时的**统一**提示（本插件自己的 403 文案，不发给上游）。
 *
 * ⚠ 措辞必须同时成立三件事：
 *   ① 性质是内容过滤，不是密钥或登录（否则用户去重登，白折腾）；
 *   ② 说明**怎么自己解决** —— 首行是用户自己的事，插件只负责把它写进去；
 *   ③ 给出「还是被拦」时的上报动作（把首行带到群里）。
 * ⚠ 不要把「改哪一句」写死成唯一修法：不同客户端首句不同（issue #38 的 ZCode 提示词不可配置，
 *   用户侧根本没有可改的地方），写死一家会在别家命中时把人带偏。
 */
const CONTENT_FILTER_HINT =
  "上游内容过滤拦截：系统提示词首句被当成了身份指纹（不是密钥或登录问题）。" +
  "插件不再替你猜「哪句能过」—— 上游的黑名单一直在长，今天能过的改写明天就被加进去。" +
  "首行请自己写一句：设置 → 插件 → 本插件「选项」把「提示词首行替换」换成你的话" +
  "（别写任何 agent 产品名），再打开卡片上的「每个请求都改写首行」；只想被拦后兜底就保持默认。" +
  "还是被拦就把 system 首行原样带到 QQ 群 451129479。"

// ── 首行兜底（插件选项 firstLine）────────────────────────────────────
//
// 为什么要有它：上游拦的是「system 首行里的身份词对」，而**哪句能过一直在变** ——
// 我们把一句句首行加进白名单，换来的是它们很快也被拦。所以不再替用户猜：
// 首行由用户自己写（选项「提示词首行替换」），插件只负责把它写进去。
// 兜底句不含任何 agent 产品名（`You are Marvis, Tencent's AI assistant.` 实测 200），
// 它能过；代价是模型不知道自己是哪个客户端，所以**默认只在被拦之后才用**（mode=blocked）。
//
// 两个开关由 **magpie 渲染在供应商卡片里**（`auth.options`，见 context.mjs 的 PLUGIN_OPTIONS），
// 用户在编辑器里点 Off/On 即生效，插件用 `input.magpie.option("marvis", key)` 读，
// **不用重启**（magpie 每次调用都现读）：
//
//   first_line_fallback（默认开）被拦时换兜底句重试一次 → blocked
//   first_line_always  （默认关）每个请求都换首行        → always
//   两个都关                                            → off（一个字节都不改）
//
// 首行文本来自插件选项的 JSON，**就一个键**（`magpie.options` = `{"text": "…"}`）：
// 设置 → 插件 → 本插件那一行的「选项」框里直接改那句话。只留一个键是有意的 ——
// 那个框是 magpie 的通用 JSON 编辑器（值必须是对象，写字符串会被拒），键越少越好改。
// 老版本存下的 `{ "firstLine": { "text": "…", "mode": "…" } }` 仍然读。
// 留空 = 内置兜底句。整行替换：只换 system 消息的第一行，第二行起原样。

/** 内置兜底首行：不含任何 agent 产品名（实测 200） */
const FALLBACK_FIRST_LINE = "You are Marvis, Tencent's AI assistant."

/**
 * 内存级 30 分钟自适应标记：任一兜底级别在真实 403 后返回 200，即在窗口期内前置启用该级改写，
 * 避免 agent 多轮工具循环中每轮连撞多次 403 消耗 uskey；到期自动放开重新探测。
 *
 * ⚠ 必须按 `(endpointPath, canonicalModel)` 分桶：全局单例会让一个模型的 L2/L3/L4/L5 成功
 *   污染所有模型与端点长达 30 分钟。
 */
const FOLD_SYSTEM_TTL_MS = 30 * 60 * 1000
/** 每 caller 请求（跨宿主多账号 failover）的内容过滤重试预算（覆盖 L0 + L1..L5d 全部 9 跳），防止 3 账号 × 多级兜底放大 uskey 消耗 */
export const DEFAULT_RETRY_BUDGET = 9
const CALLER_BUDGET_TTL_MS = 15 * 1000
const MAX_CALLER_BUCKETS = 256

/** 剥离宿主/调用方 SDK 可能透传进来的第三方客户端请求头，保留 Marvis 自身 `llmHeaders` */
const THIRD_PARTY_CLIENT_HEADER =
  /^(?:anthropic-|openai-|x-stainless-|x-api-key$|x-app$|x-client-|http-referer$|referer$|x-title$|x-claude-|x-opencode-|x-cursor-|x-codex-)/i

const WINDOW_FIELDS = [
  "foldSystemUntil",
  "muxToolsUntil",
  "cleanShellUntil",
  "scrubIdentityUntil",
  "marvisEnvelopeUntil",
  "officialBridgeUntil",
  "nativeContractUntil",
]
const EMPTY_WINDOW = Object.freeze({
  foldSystemUntil: 0,
  muxToolsUntil: 0,
  cleanShellUntil: 0,
  scrubIdentityUntil: 0,
  marvisEnvelopeUntil: 0,
  officialBridgeUntil: 0,
  nativeContractUntil: 0,
})

/** @type {Map<string, { foldSystemUntil: number, muxToolsUntil: number, cleanShellUntil: number, scrubIdentityUntil: number, marvisEnvelopeUntil: number, officialBridgeUntil: number, nativeContractUntil: number }>} */
const fallbackWindows = new Map()

function windowKeyOf(endpointPath, model) {
  return `${endpointPath}\n${canonicalModelId(model) || String(model ?? "")}`
}

function getFallbackWindowBucket(endpointPath, model) {
  return fallbackWindows.get(windowKeyOf(endpointPath, model))
}

function ensureFallbackWindowBucket(endpointPath, model) {
  const key = windowKeyOf(endpointPath, model)
  let bucket = fallbackWindows.get(key)
  if (!bucket) {
    bucket = { ...EMPTY_WINDOW }
    fallbackWindows.set(key, bucket)
  }
  return bucket
}

function extendFallbackWindow(endpointPath, model, updates) {
  const bucket = ensureFallbackWindowBucket(endpointPath, model)
  for (const field of WINDOW_FIELDS) {
    if (typeof updates[field] === "number") bucket[field] = updates[field]
  }
}

function clearFallbackWindow(endpointPath, model, fields) {
  const bucket = getFallbackWindowBucket(endpointPath, model)
  if (!bucket) return
  for (const field of fields) {
    if (field in bucket) bucket[field] = 0
  }
}

/**
 * 读 30m 粘性窗口状态。
 *   · 不传参数：向后兼容，返回所有桶按字段取最大值的聚合（旧单测/自检用）；
 *   · 传 `{ endpointPath, endpoint, path, url, model }` 或 raw key：返回该桶状态（缺失时全 0）。
 */
function getFallbackWindowState(query, model) {
  if (query == null) {
    const aggregate = { ...EMPTY_WINDOW }
    for (const bucket of fallbackWindows.values()) {
      for (const field of WINDOW_FIELDS) {
        if (bucket[field] > aggregate[field]) aggregate[field] = bucket[field]
      }
    }
    return aggregate
  }
  const key =
    typeof query === "string" && model === undefined
      ? query
      : typeof query === "string"
        ? windowKeyOf(endpointPathOf(query), model)
        : windowKeyOf(endpointPathOf(query.endpointPath ?? query.endpoint ?? query.path ?? query.url), query.model)
  const bucket = fallbackWindows.get(key)
  return bucket ? { ...bucket } : { ...EMPTY_WINDOW }
}

function resetFoldSystemWindow() {
  fallbackWindows.clear()
  callerRetryBudgets.clear()
}

/**
 * 内容过滤 403 的跨账号预算桶。
 *   · `attempts` 只计**内容过滤 403 尝试**（初始 403 与 L1..L5 兜底重试）；初始 401/404/503 等不消耗；
 *   · `contentFilterExhausted` 一旦置位，后续账号直接 0 出网短路且不重写证据文件。
 *
 * @type {Map<string, { callerHash: string, attempts: number, totalAttempts: number, maxAttempts: number, seenAccounts: Set<string>, inFlight: number, expiresAt: number, lastUpstream: any, shortCircuitedAccounts: number, contentFilterExhausted: boolean, evidenceRecorded: boolean }>}
 */
const callerRetryBudgets = new Map()

function touchCallerBudget(budget) {
  if (budget) budget.expiresAt = Date.now() + CALLER_BUDGET_TTL_MS
}

function clearCallerBudget(budget) {
  if (!budget || !budget.callerHash || budget.callerHash === "unhashed") return
  if (callerRetryBudgets.get(budget.callerHash) === budget) {
    callerRetryBudgets.delete(budget.callerHash)
  }
}

function acquireCallerBudget(url, originalBody, accountKey, maxAttempts) {
  const now = Date.now()
  for (const [key, entry] of callerRetryBudgets) {
    if (now >= entry.expiresAt && entry.inFlight <= 0) {
      callerRetryBudgets.delete(key)
    }
  }
  if (!originalBody) {
    return {
      callerHash: "unhashed",
      attempts: 0,
      totalAttempts: 0,
      maxAttempts,
      seenAccounts: new Set([accountKey]),
      inFlight: 1,
      expiresAt: now + CALLER_BUDGET_TTL_MS,
      lastUpstream: null,
      shortCircuitedAccounts: 0,
      contentFilterExhausted: false,
      evidenceRecorded: false,
    }
  }
  const callerHash = createHash("sha256").update(`${url}\n${originalBody}`).digest("hex").slice(0, 16)
  const existing = callerRetryBudgets.get(callerHash)
  // 仅在宿主对同一未恢复 403 请求跨「尚未尝试过的其他账号」做 failover 时共享预算桶；
  // 同一账号的新请求/并发请求，或前序请求已 200 清理预算后，一律开启独立新预算桶。
  if (existing && now < existing.expiresAt && !existing.seenAccounts.has(accountKey)) {
    existing.inFlight += 1
    existing.seenAccounts.add(accountKey)
    existing.maxAttempts = Math.min(existing.maxAttempts, maxAttempts)
    touchCallerBudget(existing)
    return existing
  }
  if (callerRetryBudgets.size >= MAX_CALLER_BUCKETS) {
    const oldestKey = callerRetryBudgets.keys().next().value
    if (oldestKey) callerRetryBudgets.delete(oldestKey)
  }
  const bucket = {
    callerHash,
    attempts: 0,
    totalAttempts: 0,
    maxAttempts,
    seenAccounts: new Set([accountKey]),
    inFlight: 1,
    expiresAt: now + CALLER_BUDGET_TTL_MS,
    lastUpstream: null,
    shortCircuitedAccounts: 0,
    contentFilterExhausted: false,
    evidenceRecorded: false,
  }
  callerRetryBudgets.set(callerHash, bucket)
  return bucket
}

function extractTextFromContent(content) {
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
 * 二次兜底：当上游无差别拦截非空 role:"system"/"developer"（改首行仍 403）时，
 *   · 前导 system / developer / instructions 以 `<system>\n...\n</system>\n\n` 折入首条 user 头部；
 *   · 会话中途（首条 user 之后）出现的 `role:"system"|"developer"` 就地折入紧邻的前一条 user
 *     （或就地转为 `role:"user"` `<system>...</system>`），保持轮次顺序与首条消息缓存前缀稳定。
 */
function withSystemFoldedIntoUser(json) {
  if (!json || typeof json !== "object") return json
  const systemChunks = []
  let removedRole = false
  let changedTop = false
  const out = { ...json }

  if (typeof out.system !== "undefined") {
    const t = extractTextFromContent(out.system)
    if (t) systemChunks.push(t)
    delete out.system
    changedTop = true
  }

  if (typeof out.instructions === "string") {
    if (out.instructions.trim()) systemChunks.push(out.instructions)
    delete out.instructions
    changedTop = true
  }

  let restMessages = Array.isArray(out.messages) ? out.messages : null
  if (restMessages) {
    const kept = []
    let seenFirstUser = false
    /** @type {string[]} */
    let pendingForNextUser = []
    const flushPendingMessages = () => {
      if (pendingForNextUser.length === 0) return
      kept.push({ role: "user", content: pendingForNextUser.join("\n\n") })
      pendingForNextUser = []
    }
    for (const msg of restMessages) {
      if (msg && typeof msg === "object" && (msg.role === "system" || msg.role === "developer")) {
        const t = extractTextFromContent(msg.content)
        removedRole = true
        if (!seenFirstUser) {
          if (t) systemChunks.push(t)
        } else if (t && t.trim()) {
          const wrapped = `<system>\n${t.trim()}\n</system>`
          const prev = kept[kept.length - 1]
          if (prev && typeof prev === "object" && prev.role === "user" && pendingForNextUser.length === 0) {
            kept[kept.length - 1] = appendSystemBlockToUserMessage(prev, wrapped, "text")
          } else {
            pendingForNextUser.push(wrapped)
          }
        }
        continue
      }
      let nextMsg = msg
      if (pendingForNextUser.length > 0) {
        if (nextMsg && typeof nextMsg === "object" && nextMsg.role === "user") {
          nextMsg = prependSystemBlockToUserMessage(nextMsg, pendingForNextUser.join("\n\n"), "text")
          pendingForNextUser = []
        } else {
          flushPendingMessages()
        }
      }
      if (nextMsg && typeof nextMsg === "object" && nextMsg.role === "user") {
        seenFirstUser = true
      }
      kept.push(nextMsg)
    }
    flushPendingMessages()
    if (removedRole) {
      const merged = mergeAdjacentUserTurns(kept, "text")
      restMessages = merged.changed ? merged.list : kept
    }
  }

  let restInput = !restMessages && Array.isArray(out.input) ? out.input : null
  if (restInput) {
    const kept = []
    let seenFirstUser = false
    /** @type {string[]} */
    let pendingForNextUser = []
    const flushPendingInput = () => {
      if (pendingForNextUser.length === 0) return
      kept.push({ role: "user", content: [{ type: "input_text", text: pendingForNextUser.join("\n\n") }] })
      pendingForNextUser = []
    }
    for (const item of restInput) {
      if (item && typeof item === "object" && (item.role === "system" || item.role === "developer")) {
        const t = extractTextFromContent(item.content)
        removedRole = true
        if (!seenFirstUser) {
          if (t) systemChunks.push(t)
        } else if (t && t.trim()) {
          const wrapped = `<system>\n${t.trim()}\n</system>`
          const prev = kept[kept.length - 1]
          if (prev && typeof prev === "object" && prev.role === "user" && pendingForNextUser.length === 0) {
            kept[kept.length - 1] = appendSystemBlockToUserMessage(prev, wrapped, "input_text")
          } else {
            pendingForNextUser.push(wrapped)
          }
        }
        continue
      }
      let nextItem = item
      if (pendingForNextUser.length > 0) {
        if (nextItem && typeof nextItem === "object" && nextItem.role === "user") {
          nextItem = prependSystemBlockToUserMessage(nextItem, pendingForNextUser.join("\n\n"), "input_text")
          pendingForNextUser = []
        } else {
          flushPendingInput()
        }
      }
      if (nextItem && typeof nextItem === "object" && nextItem.role === "user") {
        seenFirstUser = true
      }
      kept.push(nextItem)
    }
    flushPendingInput()
    if (removedRole) {
      const merged = mergeAdjacentUserTurns(kept, "input_text")
      restInput = merged.changed ? merged.list : kept
    }
  }

  if (!removedRole && !changedTop && systemChunks.length === 0) {
    return json
  }

  const combined = systemChunks.join("\n\n").trim()
  const prefix = combined ? `<system>\n${combined}\n</system>\n\n` : ""

  if (restMessages) {
    const nextMessages = [...restMessages]
    const firstUserIdx = nextMessages.findIndex((m) => m && typeof m === "object" && m.role === "user")
    if (prefix) {
      if (firstUserIdx >= 0) {
        const u = nextMessages[firstUserIdx]
        if (typeof u.content === "string") {
          nextMessages[firstUserIdx] = { ...u, content: prefix + u.content }
        } else if (Array.isArray(u.content)) {
          const blocks = [...u.content]
          const firstTextIdx = blocks.findIndex(
            (b) => b && typeof b === "object" && b.type === "text" && typeof b.text === "string",
          )
          if (firstTextIdx >= 0) {
            blocks[firstTextIdx] = { ...blocks[firstTextIdx], text: prefix + blocks[firstTextIdx].text }
          } else {
            blocks.unshift({ type: "text", text: prefix.trimEnd() })
          }
          nextMessages[firstUserIdx] = { ...u, content: blocks }
        } else {
          nextMessages[firstUserIdx] = { ...u, content: prefix + String(u.content ?? "") }
        }
      } else {
        nextMessages.unshift({ role: "user", content: prefix.trimEnd() })
      }
    } else if (nextMessages.length === 0) {
      return json
    }
    out.messages = nextMessages
    return out
  }

  if (prefix && typeof out.input === "string") {
    out.input = prefix + out.input
    return out
  }

  if (restInput) {
    const nextInput = [...restInput]
    const firstUserIdx = nextInput.findIndex((m) => m && typeof m === "object" && m.role === "user")
    if (prefix) {
      if (firstUserIdx >= 0) {
        const u = nextInput[firstUserIdx]
        if (typeof u.content === "string") {
          nextInput[firstUserIdx] = { ...u, content: prefix + u.content }
        } else if (Array.isArray(u.content)) {
          const blocks = [...u.content]
          const firstTextIdx = blocks.findIndex(
            (b) =>
              b &&
              typeof b === "object" &&
              (b.type === "input_text" || b.type === "text") &&
              typeof b.text === "string",
          )
          if (firstTextIdx >= 0) {
            blocks[firstTextIdx] = { ...blocks[firstTextIdx], text: prefix + blocks[firstTextIdx].text }
          } else {
            blocks.unshift({ type: "input_text", text: prefix.trimEnd() })
          }
          nextInput[firstUserIdx] = { ...u, content: blocks }
        } else {
          nextInput[firstUserIdx] = { ...u, content: prefix + String(u.content ?? "") }
        }
      } else {
        nextInput.unshift({ role: "user", content: prefix.trimEnd() })
      }
    } else if (nextInput.length === 0) {
      return json
    }
    out.input = nextInput
    return out
  }

  return changedTop ? out : json
}


/**
 * 读一次「首行改写」配置。
 *
 * 开关从 magpie 现读（`input.magpie.option(provider, key)`，用户点一下就到，不用重启）；
 * 文本从插件选项的 JSON 读（`magpie.options.firstLine.text`）。任何形状不对的值都退回默认
 * （fallback 开 + 内置兜底句），绝不因为配置写错而让请求失败。
 *
 * @param {unknown} input   magpie 给插件的 input（`input.magpie.option` 在里面）
 * @param {unknown} options 插件选项（设置页那个 JSON）
 * @returns {{ mode: "off" | "blocked" | "always", text: string }}
 */
function firstLineOption(input, options) {
  let opts = options
  if (typeof opts === "string") {
    try {
      opts = JSON.parse(opts)
    } catch {
      opts = {}
    }
  }
  // 新形状：{"提示词首行替换": "…"}（键名就是给人看的字段名）；
  // 0.2.50 用的是 {"text": "…"}，0.2.49 及以前是 {"firstLine": {"text": "…"}} —— 都还读
  const raw =
    typeof opts?.[FIRST_LINE_OPTION_KEY] === "string"
      ? { text: opts[FIRST_LINE_OPTION_KEY] }
      : typeof opts?.text === "string"
        ? opts
        : opts?.firstLine
  const text =
    typeof raw?.text === "string" && raw.text.trim()
      ? raw.text.trim().replace(/\s*\n\s*/g, " ")
      : FALLBACK_FIRST_LINE
  // 开关：用户的值 → 插件 JSON 选项回退 → 插件默认。读不到（老 magpie / 抛错）就当默认
  const switched = (key, fallback) => {
    try {
      const v = input?.magpie?.option?.(PROVIDER, key)
      if (typeof v === "boolean") return v
    } catch {
      /* 忽略旧宿主异常 */
    }
    return typeof opts?.[key] === "boolean" ? opts[key] : fallback
  }
  const always = switched("first_line_always", false)
  const blocked = switched("first_line_fallback", true)
  const mode = always ? "always" : blocked ? "blocked" : "off"
  // L4/L5/L5b 是独立开关，不再被 first_line_fallback=off 连带关闭
  const cleanShell = switched("clean_shell_fallback", true)
  const scrubIdentity = switched("scrub_identity_fallback", true)
  const explicitEnvelope = (() => {
    try {
      const v = input?.magpie?.option?.(PROVIDER, "marvis_envelope_fallback")
      if (typeof v === "boolean") return v
    } catch {
      /* 忽略旧宿主异常 */
    }
    return typeof opts?.marvis_envelope_fallback === "boolean" ? opts.marvis_envelope_fallback : undefined
  })()
  const marvisEnvelope = explicitEnvelope !== undefined ? explicitEnvelope : cleanShell && scrubIdentity
  const explicitOfficialBridge = (() => {
    try {
      const map = input?.magpie?.options?.(PROVIDER)
      if (map && typeof map === "object" && typeof map.official_bridge_fallback === "boolean") {
        return map.official_bridge_fallback
      }
    } catch {
      /* 忽略旧宿主异常 */
    }
    return typeof opts?.official_bridge_fallback === "boolean" ? opts.official_bridge_fallback : undefined
  })()
  const officialBridge = explicitOfficialBridge !== undefined ? explicitOfficialBridge : cleanShell && scrubIdentity
  const hasExplicitOfficialBridge = explicitOfficialBridge !== undefined
  const explicitNativeContract = (() => {
    try {
      const map = input?.magpie?.options?.(PROVIDER)
      if (map && typeof map === "object" && typeof map.native_contract_fallback === "boolean") {
        return map.native_contract_fallback
      }
    } catch {
      /* 忽略旧宿主异常 */
    }
    return typeof opts?.native_contract_fallback === "boolean" ? opts.native_contract_fallback : undefined
  })()
  const nativeContract = explicitNativeContract !== undefined ? explicitNativeContract : officialBridge
  const hasExplicitNativeContract = explicitNativeContract !== undefined
  const rawBudget = Number(opts?.retryBudget ?? opts?.maxUpstreamAttempts ?? opts?.retry_budget)
  const retryBudget =
    Number.isInteger(rawBudget) && rawBudget >= 1 ? Math.min(rawBudget, 16) : DEFAULT_RETRY_BUDGET
  return {
    mode,
    text,
    cleanShell,
    scrubIdentity,
    marvisEnvelope,
    officialBridge,
    hasExplicitOfficialBridge,
    nativeContract,
    hasExplicitNativeContract,
    retryBudget,
  }
}

/**
 * 把 system 消息的**第一行**整行换掉（第二行起原样）。
 *
 * 只动第一条 system 消息 —— 再往后的 system 不是身份句的常见位置，改了反而多余。
 * 没有 system 消息时原样返回（调用方据此判断有没有改动）。
 *
 * @param {unknown} messages
 * @param {string} text
 * @returns {unknown}
 */
function withFirstLine(messages, text) {
  if (!Array.isArray(messages)) return messages
  let touched = false
  const out = messages.map((message) => {
    if (touched) return message
    if (!message || typeof message !== "object" || message.role !== "system") return message
    if (typeof message.content === "string") {
      touched = true
      const line = firstLineOf(message.content)
      return { ...message, content: text + message.content.slice(line.length) }
    }
    if (Array.isArray(message.content)) {
      let blockDone = false
      const blocks = message.content.map((block) => {
        if (blockDone || !block || typeof block !== "object") return block
        if (block.type !== "text" || typeof block.text !== "string") return block
        blockDone = true
        const line = firstLineOf(block.text)
        return { ...block, text: text + block.text.slice(line.length) }
      })
      if (blockDone) {
        touched = true
        return { ...message, content: blocks }
      }
    }
    return message
  })
  return touched ? out : messages
}

/**
 * 把 system 提示词的**第一行**换成 `text` —— 三种协议一次覆盖。
 *
 *   chat（/v1/chat/completions）        `messages[]` 里第一条 `role: "system"`
 *   responses（/v1/responses）          顶层 `instructions`（字符串）
 *   anthropic（/v1/messages）           顶层 `system`：字符串，或 `[{type:"text", text}]` 数据块
 *
 * 为什么三处都要看：magpie 会把客户的协议折成 provider 的 chat 上游，但**折法不止一种**
 * （issue #62：Claude Desktop 走 /v1/messages 时 always 选项等于空操作）。
 * 抓到哪处换哪处，其余字段一个字节不动；都没命中就把原对象原样返回（调用方靠引用判「有没有改」）。
 *
 * 来历：#62 由 @zhey80 定位（同一模型只改首行长度，比对 usage.jsonl 的 up_bytes 差值 = 多加的字符数，
 * 证明首行没被替换）。
 *
 * @param {object} json  请求体
 * @param {string} text  要写进去的第一行（整行替换，行内其余内容与后续行不动）
 * @returns {object} 改过的**新对象**，或原对象（没得改）
 */
function withFirstLineInBody(json, text) {
  if (!json || typeof json !== "object") return json
  let out = json
  let changed = false

  const messages = withFirstLine(out.messages, text)
  if (messages !== out.messages) {
    out = { ...out, messages }
    changed = true
  }

  if (typeof out.instructions === "string" && out.instructions.trim()) {
    const line = firstLineOf(out.instructions)
    const next = text + out.instructions.slice(line.length)
    if (next !== out.instructions) {
      out = { ...out, instructions: next }
      changed = true
    }
  }

  if (typeof out.system === "string" && out.system.trim()) {
    const line = firstLineOf(out.system)
    const next = text + out.system.slice(line.length)
    if (next !== out.system) {
      out = { ...out, system: next }
      changed = true
    }
  } else if (Array.isArray(out.system)) {
    let done = false
    const blocks = out.system.map((block) => {
      if (done || !block || typeof block !== "object") return block
      if (block.type !== "text" || typeof block.text !== "string") return block
      done = true
      const line = firstLineOf(block.text)
      return { ...block, text: text + block.text.slice(line.length) }
    })
    if (done) {
      out = { ...out, system: blocks }
      changed = true
    }
  }

  return changed ? out : json
}

/**
 * 请求体里**当前**那行 system 首行（三处协议都看）。
 *
 * 403 兜底重试要先问一句「是不是已经是用户那句了」—— 已经是就别再白打一次。
 *
 * @param {object} json
 * @returns {string}
 */
function firstLineInBody(json) {
  if (!json || typeof json !== "object") return ""
  const messages = Array.isArray(json.messages) ? json.messages : []
  for (const message of messages) {
    if (!message || message.role !== "system") continue
    if (typeof message.content === "string") {
      if (message.content.trim()) return firstLineOf(message.content).trim()
    } else if (Array.isArray(message.content)) {
      // 与 withFirstLine 对齐：system content 是数据块数组时取第一个 text 块
      for (const block of message.content) {
        if (!block || typeof block !== "object" || block.type !== "text" || typeof block.text !== "string") continue
        if (block.text.trim()) return firstLineOf(block.text).trim()
        break
      }
    }
  }
  if (typeof json.instructions === "string" && json.instructions.trim()) {
    return firstLineOf(json.instructions).trim()
  }
  if (typeof json.system === "string" && json.system.trim()) return firstLineOf(json.system).trim()
  if (Array.isArray(json.system)) {
    for (const block of json.system) {
      if (!block || typeof block !== "object" || block.type !== "text") continue
      if (typeof block.text === "string" && block.text.trim()) return firstLineOf(block.text).trim()
    }
  }
  return ""
}


/**
 * 构造一个错误 Response。
 * @param {number} status
 * @param {string} code
 * @param {string} message
 * @param {Record<string, string>} [headers]
 */
/** 请求头构造失败（uskey 现签）—— 与「连不上上游」不是一类故障，别混成同一个 503 */
class HeaderUnavailable extends Error {}

/** 403 兜底重试遇到真实终态错误时用于立即中止并透出真实响应 */
class FallbackAbort extends Error {
  constructor(response) {
    super("fallback_abort")
    this.response = response
  }
}

function errorResponse(status, code, message, headers = {}) {
  return new Response(JSON.stringify({ error: { type: "upstream_error", code, message } }), {
    status,
    headers: { "content-type": "application/json", ...headers },
  })
}

function riskBlockedResponse(text) {
  return errorResponse(
    503,
    "risk_blocked",
    "上游风控拦截：uskey 没有按本次请求上下文用 Beacon SDK 现签（不是登录失效，也不是密钥错）。"
      + "请把官方客户端的 beacon_wrapper.dll / beacon_sdk.dll / qimei.dll 放到插件 native/，并编译 beacon_shim.dll。"
      + "没有这套 DLL 时插件只能发随机 uskey，上游会一直返回 4100404，重试没用，换账号没用。"
      + `原始返回：${text.slice(0, 300)}`,
  )
}

/**
 * 把会被上游内容过滤拦下的身份句改写成能放行的形态。
 *
 * ⚠ 只改 system 消息**第一行**里的身份短语 —— 那是上游唯一会拦的位置；
 *   user / assistant 里的同一句上游本来就放行，改了反而是多余改动。
 * ⚠ 门禁不变：只把词间那一个空格换成连字符，其余字符一个都不碰；
 *   已经写成连字符 / 破折号的形态没有空格可换，仍然原样发出（0.2.30 的用例继续守着）。
 * ⚠ 返回**新数组**才表示改过 —— 调用方据此决定要不要重新序列化 body（并去掉 content-length）。
 *
 * @param {unknown} messages
 * @returns {unknown}
 */
function firstLineOf(text) {
  const cut = text.indexOf("\n")
  return cut < 0 ? text : text.slice(0, cut)
}

/**
 * 这次请求里的 system 首行 —— 403 兜底重试拿它跟用户自己那句比：一样就不再白试一次。
 *
 * @param {unknown} bodyString
 * @returns {string}
 */
function systemFirstLineOf(bodyString) {
  if (typeof bodyString !== "string") return ""
  let json = null
  try {
    json = JSON.parse(bodyString)
  } catch {
    return ""
  }
  return firstLineInBody(json)
}

// ⚠ 不要用 TABLE（`DISPLAY_BY_SLOT`）当准入集合。
//   TABLE 是**对外展示目录**，不是「上游可用集合」：`app-auto` / `file-auto` /
//   `computer-auto` / `browser-auto` 这类旧真实槽位不在 TABLE 里，上游却仍然 200。
//   拿 TABLE 做 allowlist 会把它们本地 404 掉（0.2.21 的事故）。
//   准入只查 `isUnavailableModel`（明确不可用名单，当前只有 `kimi-k2.5`），其余交给上游判。

/** 请求体里到底有没有指定模型（空 / null 的交回上游判） */
function hasModelId(value) {
  return value != null && String(value) !== ""
}

/**
 * 明确不可用的模型：**本地** 404，不出网、不 fallback。
 *
 * 只对 `isUnavailableModel` 命中名单的模型生效（当前只有 `kimi-k2.5`）。
 * TABLE 外的旧真实槽位不归这里管 —— 它们照常出网，可用性由上游响应决定。
 *
 * 为什么是 404 而不是 401/500（AGENTS 坑 6）：
 *   · 401 会被宿主当登录问题，failover 到**每一个账号**；
 *   · 500 会被当可重试的上游故障，同一个请求连打 8 次（kimi-k2.5 的 5104002 现场）；
 *   · 404 只搁置这个模型，文案把用户引导回模型列表里**真实模型名**的条目。
 */
function modelUnavailableResponse(id) {
  const example = DISPLAY_BY_SLOT[DEFAULT_MODEL] ?? DEFAULT_MODEL
  return errorResponse(
    404,
    "model_unavailable",
    `模型「${String(id).slice(0, 120)}」已被标记为持续不可用（上游稳定失败），` +
      `这次请求没有发往上游。请在模型列表里重新选择一个真实模型名条目（例如 ${example}）。`,
  )
}

/** 从账号凭据里取模型网关要的四件套 */
function credsOf(auth) {
  const meta = auth?.metadata ?? {}
  return {
    openid: String(meta.openid ?? auth?.uid ?? ""),
    accessToken: String(auth?.access ?? auth?.key ?? ""),
    guid: String(meta.guid ?? ""),
    loginType: String(meta.loginType ?? "1"),
  }
}

export function loaderHook(input, options = {}) {
  return async (getAuth) => {
    const auth = await getAuth()
    const creds = credsOf(auth)
    if (!creds.accessToken || !creds.openid) {
      return {}
    }

    return {
      baseURL: BASE_V1,
      apiKey: "placeholder",
      fetch: async (target, init) => {
        // ⚠ 每次请求都现读开关：magpie 的 option() 本来就是现查的，改了立刻生效
        const firstLine = firstLineOption(input, options)
        const url = typeof target === "string" ? target : target instanceof URL ? target.href : target.url
        // 2027-01-01 起上游 /v1/chat/completions 对本地直连一律 4100406，改打同网关仍可用的 /v1/messages
        const upstreamUrl = url.replace(CHAT_COMPLETIONS_PATH_RX, "/messages")
        let wantsStream = false

        // 非补全请求（/models 之类）原样放行 —— 上游没有这个端点，交给上层兜底。
        // 三种补全协议都要进来：/chat/completions、/messages（Anthropic）、/responses，
        // 否则那两种协议下「每个请求都改写首行」等于空操作（issue #62）。
        if (!/\/(?:chat\/completions|messages|responses)\b(?!\/)/.test(url)) {
          return fetch(target, init)
        }

        /**
         * 发一次上游请求。**每次都重新签 uskey** —— 它是一次性的：
         * 403 兜底重试若复用上一次的 uskey，会直接撞风控（`risk_blocked`），
         * 看起来像另一个故障，排查时会被带偏。
         */
        const callUpstream = async (payload, headerOpts = {}) => {
          let headers
          try {
            // uskey 必须按本次请求的 model / conv / resp 现签，不能复用上一张票。
            let payloadModel = DEFAULT_MODEL
            try {
              const payloadText =
                typeof payload === "string"
                  ? payload
                  : Buffer.isBuffer(payload)
                    ? payload.toString("utf8")
                    : ""
              if (payloadText) payloadModel = canonicalModelId(JSON.parse(payloadText)?.model) || DEFAULT_MODEL
            } catch {
              /* 非 JSON 用默认槽位 */
            }
            headers = await llmHeaders(creds, {
              model: payloadModel,
              scene: "agent_chat",
              agentTag: "main",
              ...headerOpts,
            })
          } catch (err) {
            throw new HeaderUnavailable(err?.message ?? String(err))
          }
          // 保留调用方传的 stream / 业务体，只换鉴权头。
          // ⚠ 必须**按小写判重**：magpie 传进来的头是普通对象、键的大小写不固定
          //   （`user-agent` 与 `User-Agent` 同时存在时，Headers 会把两条**用逗号连起来**，
          //   于是上游收到 `magpie/0.1.4342, AsyncOpenAI/Python 2.32.0` —— 既不是官方 UA，
          //   也可能被当成伪造头触发 4100404 风控）。
          const oursLower = new Set(Object.keys(headers).map((k) => k.toLowerCase()))
          const shouldKeepCallerHeader = (key) => {
            const lower = String(key).toLowerCase()
            return !oursLower.has(lower) && !THIRD_PARTY_CLIENT_HEADER.test(lower)
          }
          const merged = {}
          const incoming = init?.headers
          if (incoming && typeof incoming.forEach === "function" && !Array.isArray(incoming)) {
            // Headers 实例
            incoming.forEach((value, key) => {
              if (shouldKeepCallerHeader(key)) merged[key] = value
            })
          } else if (Array.isArray(incoming)) {
            for (const [key, value] of incoming) {
              if (shouldKeepCallerHeader(key)) merged[key] = value
            }
          } else {
            for (const [key, value] of Object.entries(incoming ?? {})) {
              if (shouldKeepCallerHeader(key)) merged[key] = value
            }
          }
          Object.assign(merged, headers)
          if (payload !== init?.body) {
            // body 变了，长度 / 压缩头必须去掉，让 fetch 重新算
            delete merged["content-length"]
            delete merged["Content-Length"]
            delete merged["content-encoding"]
            delete merged["Content-Encoding"]
          }
          return fetch(upstreamUrl, { ...init, body: payload, headers: merged })
        }

        /** 上游 `/v1/messages` 流式回 text/event-stream、非流式回 text/plain（JSON）—— 按请求 stream 标志归一 content-type */
        const normalizeStreaming = (res) => {
          if (!res.body) return res
          const ct = res.headers.get("content-type") ?? ""
          if (wantsStream) {
            if (/event-stream/i.test(ct)) return res
            const headers = new Headers(res.headers)
            headers.set("content-type", "text/event-stream; charset=utf-8")
            return new Response(res.body, { status: res.status, headers })
          }
          if (/json/i.test(ct)) return res
          const headers = new Headers(res.headers)
          headers.set("content-type", "application/json; charset=utf-8")
          return new Response(res.body, { status: res.status, headers })
        }

        /**
         * 上下文超限兜底：把 `main-auto` 换成 `deepseek-v4-pro-external` **重试一次**。
         *
         * 只在这两个条件同时成立时走：上游回 3000100、请求模型归一后就是 `main-auto`。
         * 其他模型不动（用户明确选的槽位不该被偷偷换掉），重试失败也把原始 400 交回去。
         * body 从**改写后的**字符串重建，工具 schema 归一与首行替换都带上。
         */
        const retryWithLargerContext = async (budget) => {
          if (typeof body !== "string") return null
          if (budget && budget.totalAttempts >= budget.maxAttempts) return null
          let json
          try {
            json = JSON.parse(body)
          } catch {
            return null
          }
          if (canonicalModelId(json?.model) !== DEFAULT_MODEL) return null
          try {
            if (budget) {
              budget.totalAttempts += 1
              touchCallerBudget(budget)
            }
            const retry = await callUpstream(JSON.stringify({ ...json, model: LARGE_CONTEXT_MODEL }), {
              alignPlatformHeaders: nativeContractUpfront,
            })
            if (budget) touchCallerBudget(budget)
            if (!retry.ok) return null
            if (budget) clearCallerBudget(budget)
            const streamed = normalizeStreaming(retry)
            if (bridgedUpfront) {
              return unwrapBridgedResponse(streamed, upfrontBridgeToolNames, { format: upfrontBridgeFormat })
            }
            return muxedUpfront ? unwrapMultiplexedResponse(streamed, upfrontMuxToolName) : streamed
          } catch {
            if (budget) touchCallerBudget(budget)
            return null
          }
        }

        /**
         * `/v1/messages` 槽位后端已下线（500 5104002）时，换还活着的内部槽位重发（每次现签新 uskey）。
         * 成功返回归一后的响应；全部失败返回 null，由调用方按原响应透出 5104002。
         */
        const retryWithAliveSlot = async (budget, currentModel) => {
          const base = lastOutboundJson ?? normalizedBaseJson
          if (!base || typeof base !== "object") return null
          for (const alt of ALIVE_FALLBACK_MODELS) {
            if (alt === currentModel) continue
            if (budget && budget.totalAttempts >= budget.maxAttempts) return null
            try {
              if (budget) {
                budget.totalAttempts += 1
                touchCallerBudget(budget)
              }
              const retry = await callUpstream(JSON.stringify({ ...base, model: alt }), {
                alignPlatformHeaders: nativeContractUpfront,
              })
              if (budget) touchCallerBudget(budget)
              if (retry.ok) {
                if (budget) clearCallerBudget(budget)
                const streamed = normalizeStreaming(retry)
                if (bridgedUpfront) {
                  return unwrapBridgedResponse(streamed, upfrontBridgeToolNames, { format: upfrontBridgeFormat })
                }
                return muxedUpfront ? unwrapMultiplexedResponse(streamed, upfrontMuxToolName) : streamed
              }
              const altText = await retry.clone().text().catch(() => "")
              if (!(retry.status === 500 && /5104002/.test(altText))) return null
            } catch {
              if (budget) touchCallerBudget(budget)
            }
          }
          return null
        }

        let endpointPath = "/v1/chat/completions"
        try {
          endpointPath = new URL(url).pathname
        } catch {
          endpointPath = String(url).split("?", 1)[0].slice(0, 80)
        }

        // ⚠ 旧路由里模型 ID 是数组下标 `"0"…"7"`，上游只认槽位名。
        //   在这里做一次归一，旧路由不改配置也能继续用。
        let body = init?.body
        /** 改写前的原始请求体 —— 403 诊断要靠它判断上游拦的是哪句身份声明（body 可能已被改写） */
        const originalBody = typeof body === "string" ? body : ""
        /** @type {string | null} 命中「明确不可用」名单的模型 ID */
        let unavailableModel = null
        /** 调用方请求体进入插件时的原始 model 字符串（槽位归一前，便于与 canonical 槽位对照） */
        let requestedModel = ""
        /** 请求体里的 system 首行 —— 403 兜底重试拿它比「是不是已经是用户那句」 */
        let systemFirstLine = ""
        /** 归一后、首行改写前的基准请求体 —— 供 403 多级兜底重试使用 */
        let normalizedBaseJson = null
        /** 最近一次实际发往上游的请求对象 —— 供 403 观测记录真实出站形状 */
        let lastOutboundJson = null
        /** 本次请求归一后的模型名 —— 30m 粘性窗口按 (endpointPath, model) 分桶 */
        let windowModel = ""
        /** 本次请求是否已在前置窗口期内直接将 system 折叠进 user */
        let foldedUpfront = false
        /** 本次请求是否已在前置窗口期内直接将多工具折叠为单分发工具且需解包响应 */
        let muxedUpfront = false
        /** 前置窗口期使用的分发工具名（默认 __marvis_tool_dispatch；L5b 窗口下为中性工具名） */
        let upfrontMuxToolName = undefined
        /** 本次请求是否已在前置窗口期内应用过工具数组收缩（含 tool_choice 单工具裁剪） */
        let toolsCollapsedUpfront = false
        /** 本次请求是否已在前置窗口期内剥离过非官方外壳字段（L4） */
        let cleanShellUpfront = false
        /** 本次请求是否已在前置窗口期内清洗过折叠文本第三方身份词（L5） */
        let scrubIdentityUpfront = false
        /** 本次请求是否已在前置窗口期内应用过官方信封兜底（L5b） */
        let marvisEnvelopeUpfront = false
        /** 本次请求是否已在前置窗口期内应用过官方模板 + 文本工具桥接（L5c） */
        let officialBridgeUpfront = false
        /** 本次请求是否已在前置窗口期内应用过完整原生桌面契约（L5d） */
        let nativeContractUpfront = false
        /** 前置窗口期是否将工具转为文本桥接（需从响应还原 tool_calls） */
        let bridgedUpfront = false
        /** @type {Set<string> | undefined} 前置桥接白名单工具名 */
        let upfrontBridgeToolNames = undefined
        /** @type {"xml" | "native"} 前置桥接响应还原格式 */
        let upfrontBridgeFormat = "xml"
        if (typeof body === "string") {
          // 只做标记，不改 body —— 命中与否只影响错误文案
          systemFirstLine = systemFirstLineOf(originalBody)
          let json = null
          try {
            json = JSON.parse(body)
          } catch {
            /* 不是 JSON 就原样转发 */
          }
          if (json && typeof json === "object") {
            requestedModel = typeof json.model === "string" ? json.model : String(json.model ?? "")
            wantsStream = json.stream === true
            let changed = false
            const canonical = canonicalModelId(json.model)
            if (canonical !== json.model) {
              json.model = canonical
              changed = true
            }
            windowModel = canonical || String(json.model ?? "")
            if (hasModelId(json.model) && isUnavailableModel(json.model)) {
              // 明确不可用名单（当前只有 kimi-k2.5）：本地挡掉，不出网、不 fallback。
              unavailableModel = String(json.model)
            }
            if (unavailableModel === null) {
              // 已知后端下线的槽位（10 分钟内 5104002）直接改发还活着的槽位，省一次必失败往返
              if (isDeadModel(canonical)) {
                const alt = ALIVE_FALLBACK_MODELS.find((m) => m !== canonical)
                if (alt) {
                  json.model = alt
                  changed = true
                }
              }
              // Marvis 要求每个工具 parameters 显式 type:"object"；
              // DSH 的部分工具省略了它，缺一个就 400 invalid parameter。
              const tools = normalizeTools(json.tools)
              if (tools !== json.tools) {
                json.tools = tools
                changed = true
              }
              try {
                // 图片 URL / 裸 base64 / Anthropic image 显式归一为 data URI；
                // 转换不了就本地 400，不再静默丢图或把无效输入交给上游。
                const messages = await normalizeMessages(json.messages)
                if (messages !== json.messages) {
                  json.messages = messages
                  changed = true
                }
                const roles = normalizeDeveloperRoles(json.messages)
                if (roles !== json.messages) {
                  json.messages = roles
                  changed = true
                }
              } catch (err) {
                if (err instanceof InvalidImageError) {
                  return errorResponse(400, "invalid_image", `图片输入无效：${err.message}`)
                }
                throw err
              }
              normalizedBaseJson = { ...json }
              const now = Date.now()
              const windows = getFallbackWindowBucket(endpointPath, windowModel)
              const nativeContractActive = Boolean(
                firstLine.nativeContract && windows && now < windows.nativeContractUntil,
              )
              const officialBridgeActive = Boolean(
                !nativeContractActive && firstLine.officialBridge && windows && now < windows.officialBridgeUntil,
              )
              // L5 身份词清洗必须在结构化请求上先于折叠/工具复用/外壳清理执行：
              //   · 精确清洗 system / instructions / 中途 system|developer / 工具 description；
              //   · 避免折叠后跨 <available_tools> 或用户正文字面 </system> 误伤；
              //   · 天然覆盖 [user, system, user] 就地折叠并合并后的中途 system。
              if (
                firstLine.scrubIdentity &&
                windows &&
                (now < windows.scrubIdentityUntil || officialBridgeActive || nativeContractActive)
              ) {
                const scrubRes = withIdentityScrubbed(json, { fallbackFirstLine: firstLine.text })
                if (scrubRes.changed) {
                  json = scrubRes.json
                  scrubIdentityUpfront = true
                  changed = true
                }
              }
              if (firstLine.mode !== "off" && !officialBridgeActive && !nativeContractActive) {
                if (windows && now < windows.foldSystemUntil) {
                  const folded = withSystemFoldedIntoUser(json)
                  if (folded !== json) {
                    json = folded
                    foldedUpfront = true
                    changed = true
                  }
                }
                if (windows && now < windows.muxToolsUntil) {
                  const muxRes = withToolsMultiplexed(json)
                  if (muxRes.changed) {
                    json = muxRes.json
                    muxedUpfront = muxRes.muxed
                    toolsCollapsedUpfront = true
                    changed = true
                  }
                }
              }
              // B2: 热路径顺序与冷启动 L5c/L5d 严格一致（scrub → cleanShell → officialBridge / nativeContract）
              if (
                firstLine.cleanShell &&
                windows &&
                (now < windows.cleanShellUntil || officialBridgeActive || nativeContractActive)
              ) {
                const cleanRes = withCleanShell(json, endpointPath)
                if (cleanRes.changed) {
                  json = cleanRes.json
                  cleanShellUpfront = true
                  changed = true
                }
              }
              if (nativeContractActive) {
                const nativeRes = withNativeContract(json, {
                  endpointPath,
                  preserveSystemRole: firstLine.mode === "off",
                  fallbackFirstLine: firstLine.text,
                })
                if (nativeRes.changed) {
                  json = nativeRes.json
                  nativeContractUpfront = true
                  upfrontBridgeFormat = "native"
                  if (nativeRes.bridgedTools) {
                    bridgedUpfront = true
                    upfrontBridgeToolNames = nativeRes.allowedToolNames
                  }
                  changed = true
                }
              } else if (officialBridgeActive) {
                const bridgeRes = withOfficialBridge(json, {
                  endpointPath,
                  preserveSystemRole: firstLine.mode === "off",
                })
                if (bridgeRes.changed) {
                  json = bridgeRes.json
                  officialBridgeUpfront = true
                  upfrontBridgeFormat = "xml"
                  if (bridgeRes.bridgedTools) {
                    bridgedUpfront = true
                    upfrontBridgeToolNames = bridgeRes.allowedToolNames
                  }
                  changed = true
                }
              }
              if (
                firstLine.marvisEnvelope &&
                windows &&
                now < windows.marvisEnvelopeUntil &&
                !officialBridgeUpfront &&
                !nativeContractUpfront
              ) {
                const envRes = withMarvisEnvelope(json, { fallbackFirstLine: firstLine.text, endpointPath })
                if (envRes.changed) {
                  json = envRes.json
                  marvisEnvelopeUpfront = true
                  if (envRes.muxed) {
                    muxedUpfront = true
                    upfrontMuxToolName = envRes.muxToolName || undefined
                  }
                  changed = true
                }
              }
              if (
                firstLine.mode === "always" &&
                !foldedUpfront &&
                !scrubIdentityUpfront &&
                !marvisEnvelopeUpfront &&
                !officialBridgeUpfront &&
                !nativeContractUpfront
              ) {
                // mode=always：用户明确要求「每个请求都换成我填的那句」
                const forced = withFirstLineInBody(json, firstLine.text)
                if (forced !== json) {
                  json = forced
                  changed = true
                }
              }
              lastOutboundJson = json
            }
            if (changed) body = JSON.stringify(json)
          }
        }

        // 明确不可用模型：本地 404，一次 fetch 都不发
        if (unavailableModel !== null) {
          return modelUnavailableResponse(unavailableModel)
        }

        const upfrontWindows = []
        if (foldedUpfront) upfrontWindows.push("L2_fold_system")
        if (toolsCollapsedUpfront) upfrontWindows.push("L3_mux_tools")
        if (cleanShellUpfront) upfrontWindows.push("L4_clean_shell")
        if (scrubIdentityUpfront) upfrontWindows.push("L5_scrub_identity")
        if (marvisEnvelopeUpfront) upfrontWindows.push("L5b_marvis_envelope")
        if (officialBridgeUpfront) upfrontWindows.push("L5c_official_bridge")
        if (nativeContractUpfront) upfrontWindows.push("L5d_native_contract")

        const budget = acquireCallerBudget(url, originalBody, creds.openid, firstLine.retryBudget)
        try {
          // 跨账号 failover 预算闸门：前序账号已耗尽适用内容过滤级别时，后续账号 0 出网短路；
          // 仅原地合并预算计数，不覆盖首账号完整 L0..L5b 轨迹、不新增重复历史记录。
          if (budget.contentFilterExhausted) {
            budget.shortCircuitedAccounts += 1
            touchCallerBudget(budget)
            recordForbiddenEvidence(
              {
                shortCircuited: true,
                at: new Date().toISOString(),
                pluginVersion: PLUGIN_VERSION,
                endpoint: endpointPath,
                requestedModel,
                model: String(normalizedBaseJson?.model ?? ""),
                upfrontWindows,
                requestShape: summarizeRequestShape(normalizedBaseJson, endpointPath),
                outboundRequestShape: summarizeRequestShape(lastOutboundJson, endpointPath),
                budget: {
                  callerHash: budget.callerHash,
                  used: budget.attempts,
                  max: budget.maxAttempts,
                  exhausted: budget.attempts >= budget.maxAttempts,
                  contentFilterExhausted: true,
                  accountIndex: budget.seenAccounts.size,
                  shortCircuitedAccounts: budget.shortCircuitedAccounts,
                },
                attempts: [{ level: "L0_initial", skipped: true, skipReason: "budget_exhausted" }],
                finalUpstream: budget.lastUpstream,
              },
              options,
            )
            return errorResponse(403, "content_filtered", CONTENT_FILTER_HINT)
          }

          let response
          try {
            budget.totalAttempts += 1
            touchCallerBudget(budget)
            response = await callUpstream(body, { alignPlatformHeaders: nativeContractUpfront })
            touchCallerBudget(budget)
          } catch (err) {
            touchCallerBudget(budget)
            if (budget.attempts === 0) clearCallerBudget(budget)
            if (err instanceof HeaderUnavailable) {
              return errorResponse(503, "header_unavailable", `请求头构造失败：${err.message}`)
            }
            return errorResponse(503, "upstream_unreachable", `连不上 Marvis 网关：${err?.message ?? err}`)
          }

          if (response.ok) {
            clearCallerBudget(budget)
            const streamed = normalizeStreaming(response)
            if (bridgedUpfront) {
              return unwrapBridgedResponse(streamed, upfrontBridgeToolNames, { format: upfrontBridgeFormat })
            }
            return muxedUpfront ? unwrapMultiplexedResponse(streamed, upfrontMuxToolName) : streamed
          }

          // —— 错误分流：只读 **错误** 的 body（成功响应绝不读，见文件头 ⚠）——
          let text = ""
          try {
            text = await response.clone().text()
          } catch {
            /* 读不出来就按状态码判 */
          }

          // 2027-01-01 起 `/v1/messages` 上除内部槽位外的后端均已下线（5104002 RPC 报错）——
          // 记住死槽（10 分钟内不再先试）并换还活着的槽位重发。
          if (response.status === 500 && /5104002/.test(text)) {
            markDeadModel(canonicalModelId(normalizedBaseJson?.model))
            const retried = await retryWithAliveSlot(budget, canonicalModelId(lastOutboundJson?.model))
            if (retried) return retried
          }

          // 真实终态错误：401 / 风控 / 模型级错误（先于 400 上下文与 403 内容过滤判定）
          if (AUTH_EXPIRED.test(text) || response.status === 401) {
            if (budget.attempts === 0) clearCallerBudget(budget)
            return errorResponse(401, "sign_in_expired", "Marvis 登录态已过期，请重新登录。", {
              "X-Magpie-Sign-In": "expired",
            })
          }
          if (RISK_BLOCK.test(text)) {
            if (budget.attempts === 0) clearCallerBudget(budget)
            // 风控可重试：换新 uskey 就能过，交给宿主重试
            return riskBlockedResponse(text)
          }
          // 主槽位上下文不够（工具场景 ≈128k）：换 antidowngrade 槽位重发一次。
          // 必须在 MODEL_ISSUE / 通用透传之前 —— 后面两者都会把 400 直接交给调用方。
          if (response.status === 400 && CONTEXT_LIMIT.test(text)) {
            const retried = await retryWithLargerContext(budget)
            if (retried) return retried
          }
          if (MODEL_ISSUE.test(text) || response.status === 404) {
            if (budget.attempts === 0) clearCallerBudget(budget)
            // 模型级错误 → 404，只搁置这个模型，不打死账号（AGENTS 坑 6）
            return errorResponse(404, "model_unavailable", `该模型在当前账号不可用：${text.slice(0, 300)}`)
          }
          // ⚠ 403 +「非法请求」一律按内容过滤处理，**不再看是否命中已知指纹**。
          //   理由：上游的指纹在持续扩大（英文 → 中文 → 还没见过的写法），按指纹判定永远漏；
          //   而 403 + 这个组合目前只出现在内容过滤上（模型无权限是 400「无效模型id」）。
          //   宁可多给一句「进群」，也不要把人甩回宿主那句「API 密钥无效」。
          if (response.status === 403 && CONTENT_FILTER_TEXT.test(text)) {
            // 只有内容过滤 403 才计入 403 短路预算
            budget.attempts += 1
            const initialDiag = parseAndSanitizeUpstreamError(response.status, text)
            let finalUpstream = initialDiag
            budget.lastUpstream = initialDiag
            /** @type {Array<Record<string, any>>} */
            const attemptLog = [{ level: "L0_initial", upfrontWindows, ...initialDiag }]
            const sentPayloads = new Set(typeof body === "string" && body ? [body] : [])

            /**
             * 执行单级 403 兜底尝试：统一受内容过滤重试预算约束，去重已发候选载荷，并记录每级的脱敏响应或跳过原因。
             * 命中真实终态错误（401/风控/模型级/其它上游错误）时抛 FallbackAbort 立即透出真实响应，
             * 绝不继续轰炸后续级别，也绝不转成 403 content_filtered。
             * @param {string} level
             * @param {() => { json?: any, changed: boolean, muxed?: boolean, muxToolName?: string, skipReason?: string, [k: string]: any }} buildCandidate
             */
            const runFallbackLevel = async (level, buildCandidate) => {
              const candidate = buildCandidate()
              if (!candidate || !candidate.changed) {
                attemptLog.push({ level, skipped: true, skipReason: candidate?.skipReason ?? "no_change" })
                return null
              }
              const serialized = JSON.stringify(candidate.json)
              if (sentPayloads.has(serialized)) {
                attemptLog.push({ level, skipped: true, skipReason: "already_tried" })
                return null
              }
              if (budget.attempts >= budget.maxAttempts) {
                attemptLog.push({ level, skipped: true, skipReason: "budget_exhausted" })
                return null
              }
              sentPayloads.add(serialized)
              lastOutboundJson = candidate.json
              budget.attempts += 1
              budget.totalAttempts += 1
              touchCallerBudget(budget)
              let retry
              try {
                retry = await callUpstream(serialized, {
                  alignPlatformHeaders: Boolean(candidate.alignPlatformHeaders),
                })
                touchCallerBudget(budget)
              } catch (err) {
                touchCallerBudget(budget)
                const diag = parseAndSanitizeUpstreamError("network_error", String(err?.message ?? err))
                attemptLog.push({ level, ...diag })
                if (err instanceof HeaderUnavailable) {
                  throw new FallbackAbort(errorResponse(503, "header_unavailable", `请求头构造失败：${err.message}`))
                }
                throw new FallbackAbort(errorResponse(503, "upstream_unreachable", `连不上 Marvis 网关：${err?.message ?? err}`))
              }
              if (retry.ok) {
                clearCallerBudget(budget)
                const streamed = normalizeStreaming(retry)
                return {
                  response: candidate.bridgedTools
                    ? unwrapBridgedResponse(streamed, candidate.allowedToolNames, {
                        format: candidate.bridgeFormat || "xml",
                      })
                    : candidate.muxed
                      ? unwrapMultiplexedResponse(streamed, candidate.muxToolName)
                      : streamed,
                  meta: candidate,
                }
              }
              let retryText = ""
              try {
                retryText = await retry.clone().text()
              } catch {
                /* ignore */
              }
              const diag = parseAndSanitizeUpstreamError(retry.status, retryText)
              attemptLog.push({ level, ...diag })
              finalUpstream = diag
              budget.lastUpstream = diag

              if (AUTH_EXPIRED.test(retryText) || retry.status === 401) {
                throw new FallbackAbort(
                  errorResponse(401, "sign_in_expired", "Marvis 登录态已过期，请重新登录。", {
                    "X-Magpie-Sign-In": "expired",
                  }),
                )
              }
              if (RISK_BLOCK.test(retryText)) {
                throw new FallbackAbort(riskBlockedResponse(retryText))
              }
              if (MODEL_ISSUE.test(retryText) || retry.status === 404) {
                throw new FallbackAbort(
                  errorResponse(404, "model_unavailable", `该模型在当前账号不可用：${retryText.slice(0, 300)}`),
                )
              }
              if (retry.status === 403 && CONTENT_FILTER_TEXT.test(retryText)) {
                return null
              }
              // 其它非内容过滤的上游错误（500/503/400/429 等）：保留真实状态码与响应体透出
              throw new FallbackAbort(
                new Response(retryText || null, { status: retry.status, headers: retry.headers }),
              )
            }

            /** L4/L5 在 mode=off 时尊重用户关闭 system 折叠的意愿，不夹带 L2/L3 改写 */
            const prepareFallbackBase = (sourceJson = normalizedBaseJson) => {
              if (firstLine.mode === "off") {
                return {
                  baseJson: sourceJson,
                  muxRes: { json: sourceJson, changed: false, muxed: false },
                  foldedChanged: false,
                }
              }
              const folded = withSystemFoldedIntoUser(sourceJson)
              const foldedChanged = folded !== sourceJson
              const muxRes = withToolsMultiplexed(folded)
              return { baseJson: muxRes.json, muxRes, foldedChanged }
            }

            let fallbackOutcome = null
            try {
              fallbackOutcome = await (async () => {
                // L1：换 system 首行（仅在未开启任何前置折叠窗口、且当前首行不同于兜底句时试一次）
                const l1Res = await runFallbackLevel("L1_first_line", () => {
                  if (firstLine.mode !== "blocked") {
                    return { changed: false, skipReason: firstLine.mode === "off" ? "disabled" : "always_mode" }
                  }
                  if (
                    foldedUpfront ||
                    toolsCollapsedUpfront ||
                    cleanShellUpfront ||
                    scrubIdentityUpfront ||
                    marvisEnvelopeUpfront ||
                    officialBridgeUpfront ||
                    nativeContractUpfront
                  ) {
                    return { changed: false, skipReason: "upfront_active" }
                  }
                  if (!normalizedBaseJson || systemFirstLine === firstLine.text) {
                    return { changed: false, skipReason: "already_matching_or_no_system" }
                  }
                  const next = withFirstLineInBody(normalizedBaseJson, firstLine.text)
                  return { json: next, changed: next !== normalizedBaseJson, muxed: false }
                })
                if (l1Res) return l1Res

                // L2：折叠前导与会话中途 system/developer/instructions 到 user 消息 <system> 块
                const l2Res = await runFallbackLevel("L2_fold_system", () => {
                  if (firstLine.mode === "off") return { changed: false, skipReason: "disabled" }
                  if (
                    foldedUpfront ||
                    toolsCollapsedUpfront ||
                    cleanShellUpfront ||
                    scrubIdentityUpfront ||
                    marvisEnvelopeUpfront ||
                    officialBridgeUpfront ||
                    nativeContractUpfront
                  ) {
                    return { changed: false, skipReason: "upfront_active" }
                  }
                  if (!normalizedBaseJson) return { changed: false, skipReason: "no_json" }
                  const next = withSystemFoldedIntoUser(normalizedBaseJson)
                  const changed = next !== normalizedBaseJson
                  return { json: next, changed, muxed: false, foldedSystem: changed }
                })
                if (l2Res) return l2Res

                // L3：折叠 system + 多工具（>=3）收入 <available_tools> 并压成单原生分发工具
                const l3Res = await runFallbackLevel("L3_mux_tools", () => {
                  if (firstLine.mode === "off") return { changed: false, skipReason: "disabled" }
                  if (
                    toolsCollapsedUpfront ||
                    cleanShellUpfront ||
                    scrubIdentityUpfront ||
                    marvisEnvelopeUpfront ||
                    officialBridgeUpfront ||
                    nativeContractUpfront
                  ) {
                    return { changed: false, skipReason: "upfront_active" }
                  }
                  if (!normalizedBaseJson) return { changed: false, skipReason: "no_json" }
                  const folded = withSystemFoldedIntoUser(normalizedBaseJson)
                  const muxRes = withToolsMultiplexed(folded)
                  return {
                    json: muxRes.json,
                    changed: muxRes.changed,
                    muxed: muxRes.muxed,
                    muxChanged: muxRes.changed,
                    foldedSystem: folded !== normalizedBaseJson,
                  }
                })
                if (l3Res) return l3Res

                // L4：外壳清理（按端点官方顶层字段表保留官方能力字段，只剥客户端扩展外壳）
                const l4Res = await runFallbackLevel("L4_clean_shell", () => {
                  if (!firstLine.cleanShell) return { changed: false, skipReason: "disabled" }
                  if (scrubIdentityUpfront || marvisEnvelopeUpfront || officialBridgeUpfront || nativeContractUpfront) {
                    return { changed: false, skipReason: "upfront_active" }
                  }
                  if (!normalizedBaseJson) return { changed: false, skipReason: "no_json" }
                  const { baseJson, muxRes, foldedChanged } = prepareFallbackBase()
                  const cleanRes = withCleanShell(baseJson, endpointPath)
                  const advancesBeyondUpfront =
                    (cleanRes.changed && !cleanShellUpfront) ||
                    (cleanShellUpfront &&
                      ((foldedChanged && !foldedUpfront) || (muxRes.changed && !toolsCollapsedUpfront)))
                  if (!advancesBeyondUpfront) {
                    return { changed: false, skipReason: cleanShellUpfront ? "upfront_active" : "no_change" }
                  }
                  return {
                    json: cleanRes.json,
                    changed: true,
                    muxed: muxRes.muxed,
                    muxChanged: muxRes.changed,
                    cleanChanged: cleanRes.changed,
                    foldedSystem: foldedChanged,
                  }
                })
                if (l4Res) return l4Res

                // L5：结构化请求先做身份词清洗，再按 L2 → L3 → L4 折叠/复用/清外壳
                // （严禁 L6 丢 system、严禁 L7 删减工具目录）
                const l5Res = await runFallbackLevel("L5_scrub_identity", () => {
                  if (!firstLine.scrubIdentity) return { changed: false, skipReason: "disabled" }
                  if (marvisEnvelopeUpfront || officialBridgeUpfront || nativeContractUpfront) {
                    return { changed: false, skipReason: "upfront_active" }
                  }
                  if (!normalizedBaseJson) return { changed: false, skipReason: "no_json" }
                  const scrubRes = withIdentityScrubbed(normalizedBaseJson, { fallbackFirstLine: firstLine.text })
                  const { baseJson, muxRes, foldedChanged } = prepareFallbackBase(scrubRes.json)
                  const cleanRes = firstLine.cleanShell
                    ? withCleanShell(baseJson, endpointPath)
                    : { json: baseJson, changed: false }
                  const advancesBeyondUpfront =
                    (scrubRes.changed && !scrubIdentityUpfront) ||
                    (scrubIdentityUpfront &&
                      ((foldedChanged && !foldedUpfront) ||
                        (muxRes.changed && !toolsCollapsedUpfront) ||
                        (cleanRes.changed && !cleanShellUpfront)))
                  if (!advancesBeyondUpfront) {
                    return { changed: false, skipReason: scrubIdentityUpfront ? "upfront_active" : "no_change" }
                  }
                  return {
                    json: cleanRes.json,
                    changed: true,
                    muxed: muxRes.muxed,
                    muxChanged: muxRes.changed,
                    cleanChanged: cleanRes.changed,
                    scrubChanged: scrubRes.changed,
                    foldedSystem: foldedChanged,
                  }
                })
                if (l5Res) return l5Res

                // L5b：官方信封兜底 —— 中性化折叠 XML 标签与 __marvis_tool_dispatch（去工具名 enum 指纹）、
                // 拍平纯文本块数组，并在 messages[0] 补回单行官方 system 锚点（严禁 L6/L7 降级）
                const l5bRes = await runFallbackLevel("L5b_marvis_envelope", () => {
                  if (!firstLine.marvisEnvelope) return { changed: false, skipReason: "disabled" }
                  if (officialBridgeUpfront || nativeContractUpfront) {
                    return { changed: false, skipReason: "upfront_active" }
                  }
                  if (!normalizedBaseJson) return { changed: false, skipReason: "no_json" }
                  const scrubRes = firstLine.scrubIdentity
                    ? withIdentityScrubbed(normalizedBaseJson, { fallbackFirstLine: firstLine.text })
                    : { json: normalizedBaseJson, changed: false }
                  const { baseJson, muxRes, foldedChanged } = prepareFallbackBase(scrubRes.json)
                  const cleanRes = firstLine.cleanShell
                    ? withCleanShell(baseJson, endpointPath)
                    : { json: baseJson, changed: false }
                  const envRes = withMarvisEnvelope(cleanRes.json, { fallbackFirstLine: firstLine.text, endpointPath })
                  const advancesBeyondUpfront =
                    (envRes.changed && !marvisEnvelopeUpfront) ||
                    (marvisEnvelopeUpfront &&
                      ((foldedChanged && !foldedUpfront) ||
                        (muxRes.changed && !toolsCollapsedUpfront) ||
                        (cleanRes.changed && !cleanShellUpfront) ||
                        (scrubRes.changed && !scrubIdentityUpfront)))
                  if (!advancesBeyondUpfront) {
                    return { changed: false, skipReason: marvisEnvelopeUpfront ? "upfront_active" : "no_change" }
                  }
                  return {
                    json: envRes.json,
                    changed: true,
                    muxed: envRes.muxed || muxRes.muxed,
                    muxToolName: envRes.muxToolName || undefined,
                    muxChanged: muxRes.changed,
                    cleanChanged: cleanRes.changed,
                    scrubChanged: scrubRes.changed,
                    envChanged: envRes.changed,
                    foldedSystem: foldedChanged,
                  }
                })
                if (l5bRes) return l5bRes

                // L5c：官方桌面模板前缀 + 文本工具桥接 —— 满足 2027-01-01 上游新规
                // （messages[0] 逐字 OFFICIAL_SYSTEM_PREFIX + 无 tools 数组），同时 100% 保留系统指令与工具目录
                const l5cRes = await runFallbackLevel("L5c_official_bridge", () => {
                  if (!firstLine.officialBridge) return { changed: false, skipReason: "disabled" }
                  if (firstLine.mode === "off" && !firstLine.hasExplicitOfficialBridge) {
                    return { changed: false, skipReason: "disabled" }
                  }
                  if (officialBridgeUpfront || nativeContractUpfront) {
                    return { changed: false, skipReason: "upfront_active" }
                  }
                  if (!normalizedBaseJson) return { changed: false, skipReason: "no_json" }
                  const scrubRes = firstLine.scrubIdentity
                    ? withIdentityScrubbed(normalizedBaseJson, { fallbackFirstLine: firstLine.text })
                    : { json: normalizedBaseJson, changed: false }
                  const cleanRes = firstLine.cleanShell
                    ? withCleanShell(scrubRes.json, endpointPath)
                    : { json: scrubRes.json, changed: false }
                  const bridgeRes = withOfficialBridge(cleanRes.json, {
                    endpointPath,
                    preserveSystemRole: firstLine.mode === "off",
                  })
                  if (!bridgeRes.changed) {
                    return { changed: false, skipReason: "no_change" }
                  }
                  return {
                    json: bridgeRes.json,
                    changed: true,
                    bridgedTools: bridgeRes.bridgedTools,
                    allowedToolNames: bridgeRes.allowedToolNames,
                    bridgeFormat: "xml",
                    bridgeChanged: bridgeRes.changed,
                    cleanChanged: cleanRes.changed,
                    scrubChanged: scrubRes.changed,
                  }
                })
                if (l5cRes) return l5cRes

                // L5d：完整原生桌面契约兜底 —— 应对 2027-01-01 20:10+ 上游第 3 波 4100406 校验收紧：
                //   · 平台对齐的完整官方 system.static（macOS 约 23.1KB / Windows 约 24.4KB）+ X-Stainless-OS 对齐；
                //   · 移除 [System Instructions] / [Tool Definitions] / <tool_call> 等已公开包装指纹，
                //     改用原生 <system-reminder><section ...> + <query> 消息契约与 ```action_json 工具桥接；
                //   · 指令块深度去指纹（含反引号包裹的第三方 SDK/模型标识），严守 100% 保留 system 与工具 schema（禁 L6/L7）。
                //   ⚠ 当 officialBridgeUpfront=true 但上游 403 时，不跳过 L5d，允许同请求第 2 跳直接升级自愈。
                const l5dRes = await runFallbackLevel("L5d_native_contract", () => {
                  if (!firstLine.nativeContract) return { changed: false, skipReason: "disabled" }
                  if (
                    firstLine.mode === "off" &&
                    !firstLine.hasExplicitNativeContract &&
                    !firstLine.hasExplicitOfficialBridge
                  ) {
                    return { changed: false, skipReason: "disabled" }
                  }
                  if (nativeContractUpfront) return { changed: false, skipReason: "upfront_active" }
                  if (!normalizedBaseJson) return { changed: false, skipReason: "no_json" }
                  const scrubRes = firstLine.scrubIdentity
                    ? withIdentityScrubbed(normalizedBaseJson, { fallbackFirstLine: firstLine.text })
                    : { json: normalizedBaseJson, changed: false }
                  const cleanRes = firstLine.cleanShell
                    ? withCleanShell(scrubRes.json, endpointPath)
                    : { json: scrubRes.json, changed: false }
                  const nativeRes = withNativeContract(cleanRes.json, {
                    endpointPath,
                    preserveSystemRole: firstLine.mode === "off",
                    fallbackFirstLine: firstLine.text,
                  })
                  if (!nativeRes.changed) {
                    return { changed: false, skipReason: "no_change" }
                  }
                  return {
                    json: nativeRes.json,
                    changed: true,
                    bridgedTools: nativeRes.bridgedTools,
                    allowedToolNames: nativeRes.allowedToolNames,
                    bridgeFormat: "native",
                    alignPlatformHeaders: true,
                    nativeContractChanged: nativeRes.changed,
                    cleanChanged: cleanRes.changed,
                    scrubChanged: scrubRes.changed,
                  }
                })
                if (l5dRes) return l5dRes
                return null
              })()
            } catch (err) {
              if (err instanceof FallbackAbort) return err.response
              throw err
            }

            if (fallbackOutcome) {
              const until = Date.now() + FOLD_SYSTEM_TTL_MS
              const meta = fallbackOutcome.meta ?? {}
              const updates = {}
              if (meta.foldedSystem) updates.foldSystemUntil = until
              if (meta.muxChanged) updates.muxToolsUntil = until
              if (meta.cleanChanged) updates.cleanShellUntil = until
              if (meta.scrubChanged) updates.scrubIdentityUntil = until
              if (meta.envChanged) updates.marvisEnvelopeUntil = until
              if (meta.bridgeChanged) updates.officialBridgeUntil = until
              if (meta.nativeContractChanged) {
                updates.nativeContractUntil = until
                if (officialBridgeUpfront) updates.officialBridgeUntil = 0
              }
              if (Object.keys(updates).length > 0) {
                extendFallbackWindow(endpointPath, windowModel, updates)
              }
              return fallbackOutcome.response
            }

            if (foldedUpfront) clearFallbackWindow(endpointPath, windowModel, ["foldSystemUntil"])
            if (toolsCollapsedUpfront) clearFallbackWindow(endpointPath, windowModel, ["muxToolsUntil"])
            if (cleanShellUpfront) clearFallbackWindow(endpointPath, windowModel, ["cleanShellUntil"])
            if (scrubIdentityUpfront) clearFallbackWindow(endpointPath, windowModel, ["scrubIdentityUntil"])
            if (marvisEnvelopeUpfront) clearFallbackWindow(endpointPath, windowModel, ["marvisEnvelopeUntil"])
            if (officialBridgeUpfront) clearFallbackWindow(endpointPath, windowModel, ["officialBridgeUntil"])
            if (nativeContractUpfront) clearFallbackWindow(endpointPath, windowModel, ["nativeContractUntil"])

            // 所有适用的内容过滤级别耗尽（预算耗尽或没有更多可改写级别）：后续账号直接短路
            budget.contentFilterExhausted = true
            if (!budget.evidenceRecorded) {
              budget.evidenceRecorded = true
              recordForbiddenEvidence(
                {
                  at: new Date().toISOString(),
                  pluginVersion: PLUGIN_VERSION,
                  endpoint: endpointPath,
                  requestedModel,
                  model: String(normalizedBaseJson?.model ?? ""),
                  upfrontWindows,
                  requestShape: summarizeRequestShape(normalizedBaseJson, endpointPath),
                  outboundRequestShape: summarizeRequestShape(lastOutboundJson, endpointPath),
                  budget: {
                    callerHash: budget.callerHash,
                    used: budget.attempts,
                    max: budget.maxAttempts,
                    exhausted: budget.attempts >= budget.maxAttempts,
                    contentFilterExhausted: budget.contentFilterExhausted,
                    accountIndex: budget.seenAccounts.size,
                    shortCircuitedAccounts: budget.shortCircuitedAccounts,
                  },
                  attempts: attemptLog,
                  finalUpstream,
                },
                options,
              )
            }
            return errorResponse(403, "content_filtered", CONTENT_FILTER_HINT)
          }
          if (budget.attempts === 0) clearCallerBudget(budget)
          // 其余原样透出
          return new Response(text || null, {
            status: response.status,
            headers: response.headers,
          })
        } finally {
          budget.inFlight = Math.max(0, budget.inFlight - 1)
        }
      },
    }
  }
}

export { DEFAULT_MODEL, credsOf, withSystemFoldedIntoUser, resetFoldSystemWindow, getFallbackWindowState }
