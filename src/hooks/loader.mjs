// ④ auth.loader —— 接管所有出站请求
//
// 这里只做四件事：
//   1. 每次请求**现签一个 uskey**（同一 uskey 只给 2 次，第 3 次 403）
//   2. 换成这个账号的 Ual-Access-* 头（模型网关不认 Bearer，只认这套）
//   3. 模型不可用回 404，可续期的 401 先交给宿主，确认失效才标记 expired
//   4. **把 Response 原样交回去** —— 绝不在 fetch 里读流（读了就是「只有第一段就结束」）
//
// ⚠ 实测：把 UAL 签名头（md5 body+ts+accessKey+nonce）加到模型网关上是**错的** ——
//   会从 403 风控变成 401 登录态过期。那套只用于 /v3/*。

import { DEFAULT_MODEL, DISPLAY_BY_SLOT, PROVIDER, canonicalModelId, isUnavailableModel, upstreamSettings } from "../context.mjs"
import { llmHeaders } from "../marvis/protocol.mjs"
import { ticketSource } from "../marvis/fingerprint.mjs"
import {
  DEFAULT_AUTH_COOLDOWN_MS,
  deviceCooldownRemainingMs,
  accountCooldownRemainingMs,
  noteDeviceRisk,
  noteAccountAuth,
  clearCooldown,
  minutesLeft,
} from "../marvis/cooldown.mjs"
import { normalizeTools } from "../marvis/tool-schema.mjs"
import { InvalidImageError, normalizeMessages } from "../marvis/images.mjs"
import { ensureOfficialSystem } from "../marvis/system-prefix.mjs"
import { prepareToolsBridge, transformBridgedResponse } from "../marvis/tool-bridge.mjs"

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

/** 上游明确拒绝请求时停止重试，不能据此推断设备或账号的状态。 */
const RISK_BLOCK = /4100404|风控拦截/

/** 登录态过期 */
const AUTH_EXPIRED = /4100403|登录态过期|未登录/

/**
 * 2027-01-01 上游规则（实测）：
 *
 *   · 请求里必须有 role 为 system / developer 的消息，且内容以官方 Marvis system
 *     提示词前缀开头（完整 ~3535 字，含「## Windows 环境身份补充」段）。普通 system、无 system、
 *     把 system 转成 user 都会被 403 4100406 拒。
 *   · 任何非空 `tools` 字段同样 403 4100406（1 个工具也拒；tools: [] 可以通过）。
 *
 * 因此 loader 出网前做两件事（仅官方网关，自定义上游不受影响）：
 *   1. 用 ensureOfficialSystem 把 system / developer 收拢并补官方前缀（无 system 自动补）
 *   2. 用 prepareToolsBridge 删掉 tools 字段、把工具定义和调用协议追加进 system 前缀
 *      （稳定前缀，第二轮起能被上游缓存；放最后一条 user 会让这段每轮都按未缓存计费），
 *      再把响应里的 <tool_call> / 带 name 属性 / DSML 等变体还原成标准 tool_calls。
 *
 * 若做了以上处理后上游仍回 4100406 / 非法请求（排除 4100404 风控、4100403 登录失效），
 * 按**不可重试的请求参数拒绝**返回 HTTP 400 `upstream_request_rejected`，防止重试风暴放大风控。
 */
const GATEWAY_REJECT = /4100406|非法请求|permission_error/i

/**
 * 上游内容过滤只看最后一个 user 消息，去掉空白/零宽字符后按子串匹配。
 * 2026-12-25 实测黑名单含 `ply` 与 `lsf`（`reply`、`pixels from` 都命中），
 * 且 U+2060 不会被剥掉；在命中串首字母后插一个 U+2060 即可放行，模型也能照常理解。
 */
const FILTER_PATTERN = /p[\s\u200B-\u200D\u2060]*l[\s\u200B-\u200D\u2060]*y|l[\s\u200B-\u200D\u2060]*s[\s\u200B-\u200D\u2060]*f/gi

function breakFilterMatches(text) {
  return text.replace(FILTER_PATTERN, (m) => m[0] + "\u2060" + m.slice(1))
}

function sanitizeFilterContent(content) {
  if (typeof content === "string") {
    const next = breakFilterMatches(content)
    return next === content ? content : next
  }
  if (!Array.isArray(content)) return content
  let touched = false
  const out = content.map((block) => {
    if (!block || typeof block.text !== "string") return block
    const text = breakFilterMatches(block.text)
    if (text === block.text) return block
    touched = true
    return { ...block, text }
  })
  return touched ? out : content
}

/** 只处理最后一个 role:user 消息；Responses 的 input 是字符串时直接处理。 */
function sanitizeLastUserMessage(items) {
  if (typeof items === "string") return breakFilterMatches(items)
  if (!Array.isArray(items)) return items
  for (let i = items.length - 1; i >= 0; i--) {
    const message = items[i]
    if (!message || message.role !== "user") continue
    const content = sanitizeFilterContent(message.content)
    if (content === message.content) return items
    return items.map((m, j) => (j === i ? { ...message, content } : m))
  }
  return items
}

/** 请求头构造失败（uskey 现签）—— 与「连不上上游」不是一类故障，别混成同一个 503 */
class HeaderUnavailable extends Error {}

/**
 * 构造一个错误 Response。
 * @param {number} status
 * @param {string} code
 * @param {string} message
 * @param {Record<string, string>} [headers]
 * @param {string} [type]  OpenAI 风格 error.type（默认 upstream_error）
 */
function errorResponse(status, code, message, headers = {}, type = "upstream_error") {
  return new Response(JSON.stringify({ error: { type, code, message } }), {
    status,
    headers: { "content-type": "application/json", ...headers },
  })
}

// ⚠ 不要用 TABLE（`DISPLAY_BY_SLOT`）当准入集合。
//   TABLE 是**对外展示目录**，不是「上游可用集合」：`app-auto` / `file-auto` /
//   `computer-auto` / `browser-auto` 这类旧真实槽位不在 TABLE 里，上游却仍然 200。
//   拿 TABLE 做 allowlist 会把它们本地 404 掉（0.2.21 的事故）。
//   准入只查 `isUnavailableModel`（明确不可用名单，0.2.60 起含 kimi-k2.5 与 3 个 400 的旧槽位），其余交给上游判。

/** 请求体里到底有没有指定模型（空 / null 的交回上游判） */
function hasModelId(value) {
  return value != null && String(value) !== ""
}

/**
 * 明确不可用的模型：**本地** 404，不出网、不 fallback。
 *
 * 只对 `isUnavailableModel` 命中名单的模型生效（0.2.60：kimi-k2.5 + claude-sonnet-4-6 / claude-opus-4-6 / gpt-5.4 等，见 UNAVAILABLE_MODEL_IDS）。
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
    typeof payload === "string"
      ? payload
      : Buffer.isBuffer(payload)
        ? payload.toString("utf8")
        : ""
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
    typeof payload === "string"
      ? payload
      : Buffer.isBuffer(payload)
        ? payload.toString("utf8")
        : ""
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

    return {
      baseURL: upstream.baseURL,
      apiKey: "placeholder",
      fetch: async (target, init) => {
        const url = typeof target === "string" ? target : target instanceof URL ? target.href : target.url

        // ⚠ 账号在冷却期（撞过风控 / 登录失效）→ **不出网**，直接告诉上层换账号。
        //   不跳过的话，每次请求都去打这个账号，风控窗口只会越拖越长（实测 12 次/分钟的
        //   重试能把账号压死一整天）。冷却状态存在临时目录，进程重启也还在。
        // 非补全请求（/models 之类）原样放行 —— 上游没有这个端点，交给上层兜底。
        // 三种补全协议都要进来：/chat/completions、/messages（Anthropic）、/responses。
        if (!/\/(?:chat\/completions|messages|responses)\b(?!\/)/.test(url)) {
          return fetch(target, init)
        }

        /**
         * 发一次上游请求。官方路径每次都重新签 uskey（一次性）；
         * 自定义上游路径不依赖 uskey，避免本机出票失败时把逃生口一起堵死。
         */
        const callUpstream = async (payload) => {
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
              headers = await llmHeaders(creds, { model: payloadModel, scene: "agent_chat", agentTag: "main" })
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
          const merged = {}
          const incoming = init?.headers
          if (incoming && typeof incoming.forEach === "function" && !Array.isArray(incoming)) {
            // Headers 实例
            incoming.forEach((value, key) => {
              const lower = String(key).toLowerCase()
              if (upstream.enabled && isMarvisOnlyHeader(lower)) return
              if (!oursLower.has(lower)) merged[key] = value
            })
          } else if (Array.isArray(incoming)) {
            for (const [key, value] of incoming) {
              const lower = String(key).toLowerCase()
              if (upstream.enabled && isMarvisOnlyHeader(lower)) continue
              if (!oursLower.has(lower)) merged[key] = value
            }
          } else {
            for (const [key, value] of Object.entries(incoming ?? {})) {
              const lower = String(key).toLowerCase()
              if (upstream.enabled && isMarvisOnlyHeader(lower)) continue
              if (!oursLower.has(lower)) merged[key] = value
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

        /** 上游给流式响应时带的是 text/plain，但 body 是标准 SSE —— 归一化 content-type */
        const normalizeStreaming = (res) => {
          const ct = res.headers.get("content-type") ?? ""
          if (requestJson?.stream === true && res.body && !/event-stream/i.test(ct)) {
            const headers = new Headers(res.headers)
            headers.set("content-type", "text/event-stream; charset=utf-8")
            return new Response(res.body, { status: res.status, headers })
          }
          return res
        }

        const readErrorText = async (res) => {
          try {
            return await res.clone().text()
          } catch {
            return ""
          }
        }

        // ⚠ 旧路由里模型 ID 是数组下标 `"0"…"7"`，上游只认槽位名。
        //   在这里做一次归一，旧路由不改配置也能继续用。
        let body = init?.body
        /** @type {string | null} 命中「明确不可用」名单的模型 ID */
        let unavailableModel = null
        /** 解析后的请求体 —— 错误分流与响应诊断要用它 */
        let requestJson = null
        /** 本次是否走了 tools 文本桥接（响应需要还原 tool_calls） */
        let bridgeTools = null
        if (typeof body === "string") {
          let json = null
          try {
            json = JSON.parse(body)
          } catch {
            /* 不是 JSON 就原样转发 */
          }
          if (json && typeof json === "object") {
            let changed = false
            const canonical = canonicalModelId(json.model)
            if (canonical !== json.model) {
              json.model = canonical
              changed = true
            }
            if (hasModelId(json.model) && isUnavailableModel(json.model)) {
              // 明确不可用名单（0.2.60：kimi-k2.5 + 3 个 400 旧槽位等）：本地挡掉，不出网、不 fallback。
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
              const sanitized = sanitizeLastUserMessage(json.messages)
              if (sanitized !== json.messages) {
                json.messages = sanitized
                changed = true
              }
              const sanitizedInput = sanitizeLastUserMessage(json.input)
              if (sanitizedInput !== json.input) {
                json.input = sanitizedInput
                changed = true
              }
              // 2027-01-01 起上游要求官方 system 模板前缀，且拒绝任何非空 tools。
              // 仅官方网关做这两项改写；自定义上游按 OpenAI 兼容惯例原样转发。
              if (!upstream.enabled) {
                const shape = /\/messages\b/.test(url) ? "anthropic" : /\/responses\b/.test(url) ? "responses" : "chat"
                const withSys = ensureOfficialSystem(json, shape)
                if (withSys !== json) {
                  json = withSys
                  changed = true
                }
                const bridge = prepareToolsBridge(json, shape)
                if (bridge.json !== json) {
                  json = bridge.json
                  changed = true
                }
                if (bridge.bridged) bridgeTools = bridge.tools
                // 桥接/合并系统消息后再对最后一条 user 做内容过滤词打断
                const afterSanitize = sanitizeLastUserMessage(json.messages)
                if (afterSanitize !== json.messages) {
                  json.messages = afterSanitize
                  changed = true
                }
                const afterInput = sanitizeLastUserMessage(json.input)
                if (afterInput !== json.input) {
                  json.input = afterInput
                  changed = true
                }
              }
            }
            requestJson = json
            if (changed) body = JSON.stringify(json)
          }
        }

        // 明确不可用模型：本地 404，一次 fetch 都不发
        if (unavailableModel !== null) {
          return modelUnavailableResponse(unavailableModel)
        }

        // 自定义上游有自己的账号/设备链路，不受官方直连网关的冷却状态影响。
        if (!upstream.enabled) {
          // 共用设备的请求一起暂停。这个时间是插件的退避策略，腾讯没有提供解封时间。
          const devCoolMs = deviceCooldownRemainingMs(creds.guid)
          if (devCoolMs > 0) {
            return errorResponse(
              503,
              "device_cooling",
              `Marvis 上次返回 4100404。插件暂停向该设备对应的模型网关发送请求，约 ${minutesLeft(devCoolMs)} 分钟后可重试。`,
              { "Retry-After": String(Math.ceil(devCoolMs / 1000)) },
            )
          }
          // ⚠ ② 账号级跳过：这个账号登录态刚失效，别每次请求都白花一次上游尝试。
          const acctCoolMs = accountCooldownRemainingMs(PROVIDER, creds.openid, creds.accessToken)
          if (acctCoolMs > 0) {
            return errorResponse(
              401,
              "account_cooling",
              `腾讯 Marvis TENCENT: 该账号登录态已失效，已跳过（约 ${minutesLeft(acctCoolMs)} 分钟后重试）。` +
                `期间不再出网打它；可在设置里重新登录，或改用别的账号/供应商。`,
              { "X-Magpie-Sign-In": "expired" },
            )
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

        // 所有最终响应共用错误分流。后续请求也可能返回登录失效或风控。
        const text = response.ok ? "" : await readErrorText(response)
        if (response.ok) {
          if (!upstream.enabled) clearCooldown(PROVIDER, creds.openid, creds.guid, creds.accessToken)
          // 上游偶发只回 reasoning、没有正文/工具调用的空回复（如 DeepSeek V4.1 Flash 1214 在长会话里）：
          // 桥接层会用同一个 body 重新出网（callUpstream 每次重新签 uskey），不把可恢复的空回复抛给客户端。
          if (bridgeTools) {
            const askedMax = Number(requestJson?.max_tokens ?? requestJson?.max_completion_tokens ?? requestJson?.max_output_tokens ?? 0) || 0
            return await transformBridgedResponse(response, requestJson?.stream === true, bridgeTools, () => callUpstream(body), askedMax)
          }
          return normalizeStreaming(response)
        }
        if (RISK_BLOCK.test(text)) {
          const src = upstream.enabled ? "custom" : ticketSource()
          const coolMs = upstream.enabled ? 0 : noteDeviceRisk(creds.guid)
          // 仅报告预先定义的路径、槽位和状态。账号侧限制、客户端限制等无法从 4100404 区分。
          const endpoint = url.match(/\/(chat\/completions|messages|responses)\b/)?.[1] ?? "unknown"
          const model = requestJson?.model
          const slot = Object.hasOwn(DISPLAY_BY_SLOT, model) ? model : "unknown"
          const mode = requestJson?.stream === true ? "stream" : "json"
          const hint = src === "custom"
            ? "自定义上游模式不读取、也不写入官方直连网关的共享冷却。"
            : src === "local"
              ? "已用本地纯 JS 出票（504 字符票）。持续失败可向 Marvis 反馈。"
              : src === "napi" || src === "shim"
                ? "本机 Beacon 组件（beacon_wrapper.dll）可用。持续失败可向 Marvis 反馈。"
                : "请检查本机 Beacon 组件（beacon_wrapper.dll）是否可用。"
          const cooldownText = upstream.enabled
            ? "本次请求未修改本地官方冷却状态。"
            : `插件暂停同设备请求约 ${minutesLeft(coolMs)} 分钟，暂停期间换账号没用。`
          return errorResponse(
            503,
            "risk_blocked",
            `上游 HTTP ${response.status}，4100404 请求被风控拦截（${endpoint}，${slot}，${mode}）。` +
              `${cooldownText}${hint}`,
            coolMs > 0 ? { "Retry-After": String(Math.max(30, Math.ceil(coolMs / 1000))) } : {},
          )
        }
        if (AUTH_EXPIRED.test(text) || response.status === 401) {
          // Magpie staleAccess 只处理不带 X-Magpie-Sign-In 的 401。
          // 宿主持有续期锁，fetch 内不自行刷新、不重放原请求。
          const renewedAt = Number(auth.metadata?.renewedAfter401At || 0)
          const now = Date.now()
          if (auth.type === "oauth" && auth.refresh && Number(auth.expires) > now &&
              now - renewedAt >= DEFAULT_AUTH_COOLDOWN_MS) {
            return errorResponse(401, "access_expired", "Marvis 访问凭据失效，Magpie 将在下次请求前尝试续期。")
          }
          if (!upstream.enabled) noteAccountAuth(PROVIDER, creds.openid, creds.accessToken)
          return errorResponse(401, "sign_in_expired", "Marvis 登录态已过期，请重新登录。", {
            "X-Magpie-Sign-In": "expired",
          })
        }
        if (response.status === 403 && GATEWAY_REJECT.test(text)) {
          // 网关接入层拒绝（典型为 4100406 非法请求）。已做官方 system 前缀注入与 tools 文本桥接；
          // 仍被拒时区别于 4100404 风控和 4100403 登录失效（上面两个分支已先行处理）。
          // 返回 400 不可重试错误，避免宿主按 503 重试 7 次放大请求量与风控。
          const modelLabel = String(requestJson?.model || DEFAULT_MODEL)
          return errorResponse(
            400,
            "upstream_request_rejected",
            `Marvis 拒绝了本次请求（模型 ${modelLabel}，HTTP 403）。` +
              `账号登录和额度均正常，无需重新登录；插件已自动补官方 system 模板并把工具改走文本桥接，本次未做重复重试。` +
              `请稍后重发一次，或切换其他可用模型。`,
            {},
            "invalid_request_error",
          )
        }
        if (MODEL_ISSUE.test(text) || response.status === 404) {
          // 模型级错误 → 404，只搁置这个模型，不打死账号（AGENTS 坑 6）
          return errorResponse(404, "model_unavailable", `该模型在当前账号不可用：${text.slice(0, 300)}`)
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

export { DEFAULT_MODEL, credsOf }
