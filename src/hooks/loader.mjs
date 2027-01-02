// ④ auth.loader —— 接管所有出站请求
//
// 2027-01-02 上游 `/v1/chat/completions` 实测规则：
//   · `system` 只接受上游白名单内的官方模板（18:40 起 `Hello` 已全量失效 4100406，当前仅官方 Observation `read_file`
//     模板原文 3129 字放行；web_fetch 等其余 4 个 Observation 模板同样 4100406），非空 `tools` 字段一律 403 / 4100406
//   · 任何非空 `tools` 字段 → 403 / 4100406
//   · 其余 OpenAI 字段（stream / stream_options / reasoning_effort / temperature / metadata …）放行
//
// 因此每个 chat 请求出网前统一走文本桥接：
//   · `system` 逐字放官方 Observation `read_file` 模板；调用方 system / developer 文本与完整工具目录折进稳定首条 user 前缀；
//   · 末条 user 末尾追加「下游 Agent（任务执行者）」身份续写，避免模型顺着模板输出 should_compress JSON；
//   · 历史 assistant.tool_calls 与 role:tool 摊平成文本；tools / tool_choice 等字段移除；
//   · 响应侧把工具调用文本还原成标准 OpenAI tool_calls（含参数解包、多 invoke 拆分、裸 JSON 严格兜底与去重防泄漏）。
//
// 鉴权头每请求现签 uskey；成功响应不在 fetch 里读流（读了就是「只有第一段就结束」）。

import { BASE_V1, DEFAULT_MODEL, DISPLAY_BY_SLOT, canonicalModelId, isUnavailableModel, upstreamSettings } from "../context.mjs"
import { llmHeaders } from "../marvis/protocol.mjs"
import { describeDevice } from "../marvis/fingerprint.mjs"
import { normalizeTools } from "../marvis/tool-schema.mjs"
import { withOfficialBridge, unwrapBridgedResponse } from "../marvis/tool-bridge.mjs"
import { OBSERVATION_READ_FILE_SYSTEM } from "../marvis/observation-template.mjs"
import {
  appendSystemBlockToUserMessage,
  mergeAdjacentUserTurns,
  prependSystemBlockToUserMessage,
} from "../marvis/request-sanitize.mjs"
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

/** 上下文超限：`3000100` / `max input token error` */
const CONTEXT_LIMIT = /3000100|max input token/i

/** 403 内容过滤的响应指纹（「非法请求」/ permission_error） */
const CONTENT_FILTER_TEXT = /非法请求|permission_error/i

/**
 * 请求形状已按官方模板桥接后仍返回 4100406：上游按请求形状白名单/上下文风控拒收。
 * 默认不在插件内叠睡眠重试：上游 0.15s 秒拒，重试同一被拒形状没有意义，只会拖慢首错时间并持续撞风控。
 * 交给 Magpie 的 policyRefusal 路由语义（failRefused、不冷却账号，分组直接切下一成员）。确需插件内重试可用 options.rateLimitRetryDelaysMs 显式开启。
 */
const RATE_4100406_DEFAULT_DELAYS_MS = Object.freeze([])
/**
 * 建连阶段 socket 被重置（ECONNRESET 等、尚未收到任何响应字节）只做 1 次快重试：
 * 单次断连 400ms 后换 uskey 重发通常即恢复；持续故障交给 Magpie 外层重试，避免内外层叠乘出 9 次空打。
 */
const NETWORK_RETRY_DEFAULT_DELAYS_MS = Object.freeze([400])

const UPSTREAM_4100406_HINT =
  "腾讯 Marvis 上游拒绝了本次请求（上游码 4100406，非密钥/登录失效）：插件已按当前实测规则改写" +
  "（system 逐字使用官方 Observation read_file 模板、末条 user 追加身份续写、不带原生 tools），仍被拒说明上游白名单可能再次调整，" +
  "或本次上下文触发了上游内容/风控校验。账号未被冷却；在路由组中 Magpie 会自动切换其他成员，单独使用该模型时请稍后重试、精简上下文或换其他模型槽位。"

function isUpstream4100406(text) {
  const s = String(text ?? "")
  if (/"code"\s*:\s*"?4100406"?/.test(s) || /\b4100406\b/.test(s)) return true
  return /非法请求/.test(s) && !/permission_error/i.test(s)
}

function isTransientNetworkError(err) {
  if (err instanceof HeaderUnavailable) return false
  const parts = [
    err?.message,
    err?.code,
    err?.cause?.message,
    err?.cause?.code,
  ].filter(Boolean).map(String)
  return /ECONNRESET|EPIPE|UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT|ECONNREFUSED|ETIMEDOUT|socket connection was closed|fetch failed/i.test(parts.join(" "))
}

/**
 * 主槽位吃不下时的第二落点：`deepseek-v4-pro-external`（卡片上的 `-antidowngrade`）。
 * 只换模型槽位重发一次，不改调用方给的其他任何参数。
 */
const LARGE_CONTEXT_MODEL = "deepseek-v4-pro-external"

/** 剥离宿主/调用方 SDK 可能透传进来的第三方客户端请求头，保留 Marvis 自身 `llmHeaders` */
const THIRD_PARTY_CLIENT_HEADER =
  /^(?:anthropic-|openai-|x-stainless-|x-api-key$|x-app$|x-client-|http-referer$|referer$|x-title$|x-claude-|x-opencode-|x-cursor-|x-codex-)/i

/**
 * 上游拒绝请求时的统一提示（本插件自己的 403 文案，不发给上游）。
 * 请求已按当前实测规则改写（system 固定官方 Observation read_file 模板、tools 折成文本）。
 */
const CONTENT_FILTER_HINT =
  "上游拒绝了本次请求（403 / 4100406 非法请求，不是密钥或登录问题）。" +
  "插件已按当前规则改写（官方 Observation read_file 模板、工具定义折成文本）；仍被拒可能是上游模板白名单又变了，或本次上下文触发了内容拦截。" +
  "还是失败可把 system 首行与工具数量带到 QQ 群 451129479 反馈。"

/** 请求头构造失败（uskey 现签）—— 与「连不上上游」不是一类故障，别混成同一个 503 */
class HeaderUnavailable extends Error {}

function errorResponse(status, code, message, headers = {}, type = "upstream_error") {
  return new Response(JSON.stringify({ error: { type, code, message } }), {
    status,
    headers: { "content-type": "application/json", ...headers },
  })
}

function riskBlockedResponse(text, creds) {
  const device = describeDevice({ guid: creds?.guid ?? "", openid: creds?.openid ?? "" })
  const raw = `原始返回：${text.slice(0, 300)}`
  if (!device.isClientDevice) {
    // 插件虚拟设备：当前上游实测只接受官方客户端真机设备（guid + 客户端 qimei36 成对）。
    // 这不是临时风控，继续重试/换网络都没用 —— 标成登录态失效（401 + expired）让宿主搁置该账号，
    // 不再把它当 503 可重试故障连打多次。
    const kind = device.hasRegisteredPairing ? "插件虚拟设备（已注册 qimei36 配对）" : "插件虚拟设备（未注册 qimei36 配对）"
    return errorResponse(
      401,
      "risk_blocked",
      `上游拒绝了该账号的设备身份（403 / 4100404 风控拦截）。该账号绑定的是${kind}，` +
        "当前上游只接受本机官方 Marvis 客户端真机设备，继续重试或换网络都没用。" +
        "请删除该账号后重新登录（本机装有并登录过 Marvis 客户端时会自动改用客户端真机设备），" +
        "或改用「从本机 Marvis 导入」重新添加。" +
        raw,
      { "X-Magpie-Sign-In": "expired" },
    )
  }
  if (!device.hasQimei) {
    return errorResponse(
      401,
      "risk_blocked",
      "上游拒绝了该账号的设备身份（403 / 4100404 风控拦截）：账号绑定的是本机官方客户端设备，" +
        "但读不到这台设备的 qimei36，无法现签 uskey。" +
        "请打开并登录 Marvis 客户端（或设置 MARVIS_QIMEI36 / 放置 native/qimei36.txt）后重试，" +
        "或改用「从本机 Marvis 导入」重新添加。" +
        raw,
      { "X-Magpie-Sign-In": "expired" },
    )
  }
  // 客户端真机 + qimei 齐全：按临时风控处理。回 400 而不是 503 —— 宿主会把 503 当可重试故障
  // 退避连打（实测 7 次、前后 37s），400 非可重试，直接让调用方看到说明并稍后重试。
  return errorResponse(
    400,
    "risk_blocked",
    "腾讯 Marvis 临时风控拦截（403 / 4100404）：当前账号使用官方客户端真机设备，设备身份齐全，但这次请求被上游风控拒绝。" +
      "这不是登录失效；请稍后重试，若持续出现请在 Marvis 客户端确认登录状态后改用「从本机 Marvis 导入」。" +
      raw,
  )
}

/** 请求体里到底有没有指定模型（空 / null 的交回上游判） */
function hasModelId(value) {
  return value != null && String(value) !== ""
}

/**
 * 明确不可用的模型：**本地** 404，不出网、不 fallback。
 *
 * 只对 `isUnavailableModel` 命中名单的模型生效（当前只有 `kimi-k2.5` 等）。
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
 * 把前导 / 会话中途的 system / developer / instructions 折入 user 消息（`<system>` 块）。
 * 保留给模块测试与外部调用方使用。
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
 * 自定义上游只替换 base，保留补全端点的后缀与查询串。
 * 例如 base=http://127.0.0.1:18080/v1、target=.../v1/chat/completions
 * → http://127.0.0.1:18080/v1/chat/completions。
 */
function upstreamRequestUrl(baseURL, target) {
  try {
    const parsed = new URL(target)
    const match = parsed.pathname.match(/\/(chat\/completions|messages|responses)\b(?!\/)/)
    if (!match) return target
    return `${baseURL.replace(/\/+$/, "")}/${match[1]}${parsed.search}`
  } catch {
    return target
  }
}

/** 只在显式配置 MARVIS_UPSTREAM_MODEL 时改写请求体里的 model。 */
function overrideRequestModel(payload, model) {
  if (!model) return payload
  const text =
    typeof payload === "string" ? payload : Buffer.isBuffer(payload) ? payload.toString("utf8") : ""
  if (!text) return payload
  try {
    const parsed = JSON.parse(text)
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return payload
    parsed.model = model
    return JSON.stringify(parsed)
  } catch {
    return payload
  }
}

/** 只在显式配置 MARVIS_UPSTREAM_ACCOUNT_FIELD 时把 openid 写进 JSON 请求体。 */
function injectRequestField(payload, field, value) {
  if (!field) return payload
  const text =
    typeof payload === "string" ? payload : Buffer.isBuffer(payload) ? payload.toString("utf8") : ""
  if (!text) return payload
  try {
    const parsed = JSON.parse(text)
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return payload
    parsed[field] = value
    return JSON.stringify(parsed)
  } catch {
    return payload
  }
}

/** 自定义上游不是 Marvis 官方网关，绝不转发 Marvis 专用鉴权 / 设备头。 */
function isMarvisOnlyHeader(name) {
  const key = String(name).toLowerCase()
  return key.startsWith("ual-access-") || key.startsWith("marvis-") || key === "x-device-guid"
}

export function loaderHook(input, options = {}) {
  return async (getAuth) => {
    const auth = await getAuth()
    const creds = credsOf(auth)
    if (!creds.accessToken || !creds.openid) {
      return {}
    }
    const upstream = upstreamSettings()
    const sleepFn = typeof options.sleep === "function" ? options.sleep : (ms) => new Promise((resolve) => setTimeout(resolve, ms))
    const networkRetryDelays = Array.isArray(options.networkRetryDelaysMs)
      ? options.networkRetryDelaysMs
      : NETWORK_RETRY_DEFAULT_DELAYS_MS
    const rateLimitRetryDelays = Array.isArray(options.rateLimitRetryDelaysMs)
      ? options.rateLimitRetryDelaysMs
      : RATE_4100406_DEFAULT_DELAYS_MS

    return {
      baseURL: upstream.baseURL,
      apiKey: "placeholder",
      fetch: async (target, init) => {
        const url = typeof target === "string" ? target : target instanceof URL ? target.href : target.url

        // 非补全请求（/models 之类）原样放行 —— 上游没有这个端点，交给上层兜底。
        if (!/\/(?:chat\/completions|messages|responses)\b(?!\/)/.test(url)) {
          return fetch(target, init)
        }

        let endpointPath = "/v1/chat/completions"
        try {
          endpointPath = new URL(url).pathname
        } catch {
          endpointPath = String(url).split("?", 1)[0].slice(0, 80)
        }

        let wantsStream = false
        let bridgedUpfront = false
        /** @type {Set<string> | undefined} */
        let upfrontBridgeToolNames
        /** @type {any[] | undefined} */
        let upfrontBridgeTools

        /**
         * 发一次上游请求。**每次都重新签 uskey** —— 它是一次性的：
         * 403 兜底重试若复用上一次的 uskey，会直接撞风控（`risk_blocked`），
         * 看起来像另一个故障，排查时会被带偏。
         */
        const callUpstreamOnce = async (payload) => {
          let headers
          let requestBody = payload
          const modelOverride = upstream.enabled ? upstream.model : ""
          if (modelOverride) {
            const overridden = overrideRequestModel(payload, modelOverride)
            if (overridden !== payload) requestBody = overridden
          }
          if (upstream.enabled && upstream.accountField) {
            const injected = injectRequestField(requestBody, upstream.accountField, creds.openid)
            if (injected !== requestBody) requestBody = injected
          }
          try {
            if (upstream.enabled) {
              headers = { "Content-Type": "application/json" }
              if (upstream.apiKey) headers.Authorization = `Bearer ${upstream.apiKey}`
              if (upstream.accountHeader) headers[upstream.accountHeader] = creds.openid
            } else {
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
              })
            }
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
            if (upstream.enabled) return !oursLower.has(lower) && !isMarvisOnlyHeader(lower)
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
          if (requestBody !== init?.body) {
            // body 变了，长度 / 压缩头必须去掉，让 fetch 重新算
            delete merged["content-length"]
            delete merged["Content-Length"]
            delete merged["content-encoding"]
            delete merged["Content-Encoding"]
          }
          const requestUrl = upstream.enabled ? upstreamRequestUrl(upstream.baseURL, url) : url
          return fetch(requestUrl, { ...init, body: requestBody, headers: merged })
        }

        /**
         * 带建连阶段网络重试的出网：ECONNRESET / socket 被关闭发生在收到响应头之前，
         * 重新签 uskey 重发不会重复执行已下发的流；超过次数仍失败才抛给上层回 503。
         */
        const callUpstream = async (payload) => {
          for (let attemptNo = 0; ; attemptNo += 1) {
            try {
              return await callUpstreamOnce(payload)
            } catch (err) {
              if (attemptNo >= networkRetryDelays.length || !isTransientNetworkError(err)) throw err
              const delay = Number(networkRetryDelays[attemptNo]) || 0
              if (delay > 0) await sleepFn(delay)
            }
          }
        }

        /** 上游非流式回 text/plain（JSON）、流式回 text/event-stream —— 按请求 stream 标志归一 content-type */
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

        // ⚠ 旧路由里模型 ID 是数组下标 `"0"…"7"`，上游只认槽位名。
        //   在这里做一次归一，旧路由不改配置也能继续用。
        let body = init?.body
        /** 请求里的输出上限（用于判断 length 是否过早截断、是否值得重问） */
        let askedMaxTokens = 0
        /** @type {string | null} 命中「明确不可用」名单的模型 ID */
        let unavailableModel = null
        /** 调用方请求体进入插件时的原始 model 字符串（槽位归一前，便于与 canonical 槽位对照） */
        let requestedModel = ""
        if (typeof body === "string") {
          let json = null
          try {
            json = JSON.parse(body)
          } catch {
            /* 不是 JSON 就原样转发 */
          }
          if (json && typeof json === "object") {
            requestedModel = typeof json.model === "string" ? json.model : String(json.model ?? "")
            wantsStream = json.stream === true
            askedMaxTokens =
              Number(json.max_tokens ?? json.max_completion_tokens ?? json.max_output_tokens ?? 0) || 0
            let changed = false
            const canonical = canonicalModelId(json.model)
            if (canonical !== json.model) {
              json.model = canonical
              changed = true
            }
            if (hasModelId(json.model) && isUnavailableModel(json.model)) {
              // 明确不可用名单（当前只有 kimi-k2.5）：本地挡掉，不出网、不 fallback。
              unavailableModel = String(json.model)
            }
            if (unavailableModel === null) {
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
              } catch (err) {
                if (err instanceof InvalidImageError) {
                  return errorResponse(400, "invalid_image", `图片输入无效：${err.message}`)
                }
                throw err
              }

              // 2027-01-02 18:40 起上游：/v1/chat/completions 拒绝任何非空 tools，Hello 也失效 4100406；
              // 当前仅官方 Observation read_file 模板原文（3129 字）放行。
              // 统一走 Observation 文本桥接：system 逐字放 read_file 模板，原 system + 工具目录放稳定首条 user 前缀，
              // 末条 user 末尾加身份续写；历史 tool_calls / tool 结果摊平成文本；响应侧再还原标准 tool_calls。
              // 自定义上游按 OpenAI 兼容惯例原样转发（保留原生 system / tools），只有官方直连网关才套模板文本桥接。
              if (!upstream.enabled) {
                const bridgeRes = withOfficialBridge(json, {
                  endpointPath,
                  officialPrefix: OBSERVATION_READ_FILE_SYSTEM,
                  observation: true,
                })
                if (bridgeRes.changed) {
                  json = bridgeRes.json
                  changed = true
                  if (bridgeRes.bridgedTools) {
                    bridgedUpfront = true
                    upfrontBridgeToolNames = bridgeRes.allowedToolNames
                    upfrontBridgeTools = bridgeRes.bridgeToolDefs
                  }
                }
              }
            }
            if (changed) body = JSON.stringify(json)
          }
        }

        // 明确不可用模型：本地 404，一次 fetch 都不发
        if (unavailableModel !== null) {
          return modelUnavailableResponse(unavailableModel)
        }

        /**
         * 桥接响应时的重问选项：空回复（只有 reasoning）与过早 length 截断时，
         * 用**同一请求**重新出网（每次重新签 uskey）。
         */
        const bridgeOptionsFor = (payload) => {
          let maxTokens = askedMaxTokens
          if (!maxTokens && typeof payload === "string") {
            try {
              const j = JSON.parse(payload)
              maxTokens = Number(j?.max_tokens ?? j?.max_completion_tokens ?? j?.max_output_tokens ?? 0) || 0
            } catch {
              /* 非 JSON 用 0 */
            }
          }
          return {
            format: "xml",
            tools: upfrontBridgeTools,
            maxTokens,
            cleanMalformedToolText: true,
            escapeResidualToolTags: true,
            fallbackModel: "deepseek-v4-flash-official",
            retry: (info) => {
              let nextPayload = payload
              if (info?.modelOverride && typeof payload === "string") {
                try {
                  nextPayload = JSON.stringify({ ...JSON.parse(payload), model: info.modelOverride })
                } catch {
                  nextPayload = payload
                }
              }
              return callUpstream(nextPayload)
            },
          }
        }
        const respondOk = (okRes) => {
          const streamed = normalizeStreaming(okRes)
          if (bridgedUpfront) {
            return unwrapBridgedResponse(streamed, upfrontBridgeToolNames, bridgeOptionsFor(body))
          }
          return streamed
        }

        /**
         * 上下文超限兜底：把 `main-auto` 换成 `deepseek-v4-pro-external` **重试一次**。
         *
         * 只在这两个条件同时成立时走：上游回 3000100、请求模型归一后就是 `main-auto`。
         * 其他模型不动（用户明确选的槽位不该被偷偷换掉），重试失败也把原始 400 交回去。
         */
        const retryWithLargerContext = async () => {
          if (typeof body !== "string") return null
          let json
          try {
            json = JSON.parse(body)
          } catch {
            return null
          }
          if (canonicalModelId(json?.model) !== DEFAULT_MODEL) return null
          try {
            const retryPayload = JSON.stringify({ ...json, model: LARGE_CONTEXT_MODEL })
            const retry = await callUpstream(retryPayload)
            if (!retry.ok) return null
            const streamed = normalizeStreaming(retry)
            if (bridgedUpfront) {
              return unwrapBridgedResponse(streamed, upfrontBridgeToolNames, bridgeOptionsFor(retryPayload))
            }
            return streamed
          } catch {
            return null
          }
        }

        let response
        try {
          response = await callUpstream(body)
        } catch (err) {
          if (err instanceof HeaderUnavailable) {
            return errorResponse(503, "header_unavailable", `请求头构造失败：${err.message}`)
          }
          return errorResponse(503, "upstream_unreachable", `连不上 Marvis 网关：${err?.message ?? err}`)
        }

        if (response.ok) return respondOk(response)

        // —— 错误分流：只读 **错误** 的 body（成功响应绝不读，见文件头 ⚠）——
        let text = ""
        try {
          text = await response.clone().text()
        } catch {
          /* 读不出来就按状态码判 */
        }

        // 真实终态错误：401 / 风控 / 模型级错误（先于 400 上下文与 403 内容过滤判定）
        if (AUTH_EXPIRED.test(text) || response.status === 401) {
          return errorResponse(401, "sign_in_expired", "Marvis 登录态已过期，请重新登录。", {
            "X-Magpie-Sign-In": "expired",
          })
        }
        if (!upstream.enabled && RISK_BLOCK.test(text)) {
          return riskBlockedResponse(text, creds)
        }
        // 4100406「非法请求」在官方模板 + 无 tools 桥接形状下仍出现 = 上游模板白名单再次调整或上下文被拒。
        // 走 Magpie policyRefusal（400 + type:"content_filter" + code:"upstream_policy" 匹配 ^[a-z]+_policy$）：
        // failRefused、By:"off"、Rest:nil（不冷却账号、不计失败），路由组只问本插件 1 次即切下一成员，单模型快速返回不空转。
        // 插件内默认不叠睡眠重试；仅当显式传了 options.rateLimitRetryDelaysMs 才先退避重试。
        if (!upstream.enabled && response.status === 403 && isUpstream4100406(text)) {
          for (const rawDelay of rateLimitRetryDelays) {
            const delay = Number(rawDelay) || 0
            if (delay > 0) await sleepFn(delay)
            let nextRes = null
            try {
              nextRes = await callUpstream(body)
            } catch {
              nextRes = null
            }
            if (!nextRes) continue
            if (nextRes.ok) return respondOk(nextRes)
            let nextText = ""
            try {
              nextText = await nextRes.clone().text()
            } catch {
              nextText = ""
            }
            response = nextRes
            text = nextText
            if (AUTH_EXPIRED.test(text) || response.status === 401) {
              return errorResponse(401, "sign_in_expired", "Marvis 登录态已过期，请重新登录。", {
                "X-Magpie-Sign-In": "expired",
              })
            }
            if (RISK_BLOCK.test(text)) {
              return riskBlockedResponse(text, creds)
            }
            if (!(response.status === 403 && isUpstream4100406(text))) break
          }
          if (response.status === 403 && isUpstream4100406(text)) {
            return errorResponse(400, "upstream_policy", UPSTREAM_4100406_HINT, {}, "content_filter")
          }
        }
        // 主槽位上下文不够（工具场景 ≈128k）：换 antidowngrade 槽位重发一次。
        // 必须在 MODEL_ISSUE / 通用透传之前 —— 后面两者都会把 400 直接交给调用方。
        if (response.status === 400 && CONTEXT_LIMIT.test(text)) {
          const retried = await retryWithLargerContext()
          if (retried) return retried
        }
        if (MODEL_ISSUE.test(text) || response.status === 404) {
          // 模型级错误 → 404，只搁置这个模型，不打死账号（AGENTS 坑 6）
          return errorResponse(404, "model_unavailable", `该模型在当前账号不可用：${text.slice(0, 300)}`)
        }
        if (!upstream.enabled && response.status === 403 && CONTENT_FILTER_TEXT.test(text)) {
          return errorResponse(403, "content_filtered", CONTENT_FILTER_HINT)
        }
        // 其余原样透出
        return new Response(text || null, {
          status: response.status,
          headers: response.headers,
        })
      },
    }
  }
}

export { DEFAULT_MODEL, credsOf, withSystemFoldedIntoUser }
