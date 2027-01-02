// messages-lane.mjs —— 2027-01-02 21:25「第五波」后上游唯一开放的原生通道（/v1/messages + 内部槽原生 tools）
//
// 实测契约（本机真机账号 2027-01-02 21:55–22:20 逐条探针验证）：
//   · /v1/chat/completions 全形状（Hello / 5 个 Observation 模板 / 无 system）全部 403 4100406；
//   · /v1/messages 要求 **OpenAI 形状** body（Anthropic 顶层 system/input_schema 会 400 `3000101`）：
//       - `qwen-memory-compression-int8`：原生 tools（实测 130 个工具）名称与参数精确、支持多轮
//         assistant.tool_calls + role:"tool" 历史、支持 `image_url` 识图、带 prompt cache、无 reasoning 烧 token，
//         上下文实测 `prompt_tokens >= 256,034`（约 256k）；`max_tokens` 省略或只传 `max_completion_tokens` 均 200；
//       - `observation-compress-model`：原生 tools 并行与参数同样精确，上下文约 128k，带少量 reasoning
//         （`max_tokens` 需留足 >=4096 以免思考吃满预算）。
//   · 两个内部槽共同的参数雷区（本机实测复现）：
//       - `role: "developer"` → 400 `3000101`；
//       - 多条 `role: "system"` 消息 → 400 `3000101`（合并成唯一一条 system 消息即可）；
//       - `tool_choice: "required"` → 死循环重复输出同一调用直到 length 截断（必须归一成 `"auto"`，且出口去重）。
//   · 非流式响应 `content-type` 是 `text/plain`（body 为 OpenAI `chat.completion` JSON，顶层多 `code:0`、`model:"default"`）；
//     流式是标准 SSE `chat.completion.chunk`（usage 帧自带，即使不传 `stream_options`）。

export const NATIVE_MESSAGES_SLOTS = Object.freeze(["qwen-memory-compression-int8", "observation-compress-model"])
export const NATIVE_PRIMARY_SLOT = NATIVE_MESSAGES_SLOTS[0]

const OBSERVATION_MIN_MAX_TOKENS = 4096

function textOfContent(content) {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content
    .map((b) => (typeof b === "string" ? b : b && typeof b.text === "string" ? b.text : ""))
    .filter(Boolean)
    .join("\n")
}

/**
 * 构造发往 /v1/messages 原生 tools 通道的请求体（纯函数，不修改输入 json）。
 * 保留 tools、stream、stream_options、reasoning_effort、temperature、图片 content blocks 与原生 tool 历史。
 */
export function prepareNativeMessagesBody(json, slotModel) {
  const src = json && typeof json === "object" && !Array.isArray(json) ? json : {}
  const out = { ...src, model: slotModel }

  const systemParts = []
  const restMessages = []
  for (const m of Array.isArray(src.messages) ? src.messages : []) {
    if (!m || typeof m !== "object") continue
    if (m.role === "system" || m.role === "developer") {
      const t = textOfContent(m.content).trim()
      if (t) systemParts.push(t)
      continue
    }
    const next = { ...m }
    // 上游 tool 消息只需要 role / tool_call_id / content；assistant 保留 tool_calls
    if (next.role === "tool") {
      if (next.tool_call_id !== undefined) next.tool_call_id = String(next.tool_call_id)
      delete next.name
    }
    restMessages.push(next)
  }
  const mergedSystem = systemParts.join("\n\n").trim()
  out.messages = mergedSystem ? [{ role: "system", content: mergedSystem }, ...restMessages] : restMessages

  // 兼容极少数仍发旧 functions 字段的客户端
  if (!Array.isArray(out.tools) && Array.isArray(src.functions) && src.functions.length > 0) {
    out.tools = src.functions.map((fn) => ({ type: "function", function: fn }))
  }
  if (Array.isArray(out.tools) && out.tools.length === 0) delete out.tools
  delete out.functions
  delete out.function_call
  if ("parallel_tool_calls" in out && out.tool_choice === "none") delete out.parallel_tool_calls

  if (out.tool_choice === "required") {
    // 实测 "required" 在该槽上死循环吐重复工具调用；auto / 对象强制指定单函数 / 缺省均实测正常
    out.tool_choice = "auto"
  } else if (out.tool_choice == null) {
    delete out.tool_choice
  }

  if (slotModel === "observation-compress-model") {
    const mt = Number(out.max_tokens ?? out.max_completion_tokens ?? 0) || 0
    if (mt < OBSERVATION_MIN_MAX_TOKENS) out.max_tokens = OBSERVATION_MIN_MAX_TOKENS
  }

  return out
}

function stableStringify(v) {
  if (v && typeof v === "object") {
    if (Array.isArray(v)) return `[${v.map(stableStringify).join(",")}]`
    return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(v[k])}`).join(",")}}`
  }
  return JSON.stringify(v)
}

/** 对同一条消息里的原生 tool_calls 去重（相同工具名 + 语义相同参数只保留第一个，保序） */
export function dedupeNativeToolCalls(toolCalls) {
  if (!Array.isArray(toolCalls) || toolCalls.length <= 1) return Array.isArray(toolCalls) ? toolCalls : []
  const seen = new Set()
  const out = []
  for (const tc of toolCalls) {
    if (!tc || typeof tc !== "object") continue
    const fn = tc.function && typeof tc.function === "object" ? tc.function : tc
    const name = String(fn?.name ?? "").trim()
    const rawArgs = fn?.arguments ?? tc.arguments ?? {}
    let canonArgs
    try {
      const parsed = typeof rawArgs === "string" ? JSON.parse(rawArgs || "{}") : rawArgs
      canonArgs = stableStringify(parsed ?? {})
    } catch {
      canonArgs = String(rawArgs)
    }
    const key = `${name}\u0000${canonArgs}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(tc)
  }
  return out
}

/** 非流式原生响应归一：去重 tool_calls、空白正文归 null、model 回填为客户端请求的模型名、去掉多余 code:0 */
export function normalizeNativeCompletionObject(parsed, requestedModel) {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return parsed
  const out = { ...parsed }
  if (out.code === 0) delete out.code
  if (typeof requestedModel === "string" && requestedModel) out.model = requestedModel
  if (Array.isArray(out.choices)) {
    out.choices = out.choices.map((ch) => {
      if (!ch || typeof ch !== "object" || !ch.message || typeof ch.message !== "object") return ch
      const msg = { ...ch.message }
      if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
        msg.tool_calls = dedupeNativeToolCalls(msg.tool_calls)
        if (typeof msg.content === "string" && msg.content.trim() === "") msg.content = null
      }
      return { ...ch, message: msg }
    })
  }
  return out
}

/**
 * 流式原生通道透传：逐片立即转发不缓冲（保住原生 ~700ms TTFT），只在流结束时若上游漏了 `[DONE]` 补发一次。
 */
export function ensureSseDoneStream(response, modelOverride) {
  if (!response?.body) return response
  const encoder = new TextEncoder()
  const decoder = new TextDecoder()
  let tail = ""
  let lineBuf = ""
  let sawDone = false
  const modelRepl = typeof modelOverride === "string" && modelOverride ? JSON.stringify(modelOverride) : ""
  const formatLine = (line) => {
    // 上游原生内部槽在 SSE 帧里写 model:"default"；替换成真实槽位名让 Magpie Served 与客户端如实看到实际出力模型
    if (modelRepl && line.startsWith("data:") && line.includes('"model"') && !line.includes("[DONE]")) {
      return line.replace(/"model"\s*:\s*"default"/g, `"model":${modelRepl}`)
    }
    return line
  }
  const stream = response.body.pipeThrough(
    new TransformStream({
      transform(chunk, controller) {
        const s = decoder.decode(chunk, { stream: true })
        const probe = tail + s
        if (probe.includes("[DONE]")) sawDone = true
        tail = probe.slice(-64)
        lineBuf += s
        let nl
        let out = ""
        while ((nl = lineBuf.indexOf("\n")) >= 0) {
          out += formatLine(lineBuf.slice(0, nl + 1))
          lineBuf = lineBuf.slice(nl + 1)
        }
        if (out) controller.enqueue(encoder.encode(out))
      },
      flush(controller) {
        const tailStr = decoder.decode()
        if (tailStr) {
          if ((tail + tailStr).includes("[DONE]")) sawDone = true
          lineBuf += tailStr
        }
        if (lineBuf) controller.enqueue(encoder.encode(formatLine(lineBuf)))
        if (!sawDone) controller.enqueue(encoder.encode("\n\ndata: [DONE]\n\n"))
      },
    }),
  )
  const headers = new Headers(response.headers)
  headers.delete("content-length")
  headers.delete("content-encoding")
  headers.set("content-type", "text/event-stream; charset=utf-8")
  return new Response(stream, { status: response.status, statusText: response.statusText, headers })
}

export function messagesCharCount(messages) {
  try {
    return JSON.stringify(messages ?? []).length
  } catch {
    return 0
  }
}

/**
 * 是否应判为「当前原生通道装不下上下文」（区别于小请求上的参数错误）：
 * 明确的 3000100 / max input token 错误始终算；3000101 invalid parameter 仅在请求体足够大（>=10 万字符）时算。
 */
export function isNativeContextOverflow(status, text, msgChars) {
  if (status !== 400 && status !== 413 && status !== 422) return false
  const s = String(text ?? "")
  if (/3000100|max input token/i.test(s)) return true
  if (/3000101/.test(s) || /invalid parameter/i.test(s)) return msgChars >= 100_000
  return false
}

// ── 原生流式工具参数稳定器（0.3.25 新增） ────────────────────────────────
//
// 实测根因（2027-01-02 22:21–22:36 真机抓包）：
//   qwen-memory-compression-int8 的非流式 tool_calls 完整可靠（6/6 合法且 required 齐全），
//   但 /v1/messages 的流式工具输出器是服务端攒包后一次性喷出（非逐 token），且存在概率性丢块：
//     · 只吐出 justification / sandbox_permissions，整个 input 与闭括号消失；
//     · 只丢最后的 "}"（{"file_path": "..." 未闭合）；
//     · 模型生成 551 output tokens 后 arguments 仍是空串，直接发 finish_reason:"tool_calls"（带 matched_stop:248046）。
//   仅按 index 拼接上游分片无法找回从未到达的字节，因此：
//     1. content / reasoning_content 实时透传，tool_calls 与 finish_reason 先聚合不外发半截；
//     2. 流结束时校验 arguments 为合法 JSON 对象、包含工具 schema 全部 required 键、非 length 截断；
//     3. 合格则一次性下发干净完整的 tool_calls（顺序 index 0..n）+ 单个 finish + 单个 usage + 单个 [DONE]；
//     4. 不合格则调用调用方传入的 recover（内部以 stream:false 非流式重签 uskey 重问）补全参数再下发；
//        全部补发仍失败则发标准 {"error":...} 帧 + [DONE]，绝不把损坏 JSON 交给客户端工具执行器。

let fallbackIdSeq = 0
function makeToolCallId() {
  fallbackIdSeq += 1
  return `call_${Date.now().toString(36)}${fallbackIdSeq.toString(36)}${Math.random().toString(16).slice(2, 8)}`
}

/** 从 OpenAI tools / 旧 functions 列表提取 工具名 -> required 参数键数组 映射 */
export function buildToolRequiredMap(tools) {
  const map = new Map()
  if (!Array.isArray(tools)) return map
  for (const t of tools) {
    if (!t || typeof t !== "object") continue
    const fn = t.function && typeof t.function === "object" ? t.function : t
    const name = String(fn.name ?? t.name ?? "").trim()
    if (!name) continue
    const params = fn.parameters ?? t.parameters
    const req = params && Array.isArray(params.required) ? params.required.filter((k) => typeof k === "string") : []
    map.set(name, [...new Set(req)])
  }
  return map
}

/**
 * 校验并归一化原生 tool_calls 数组（纯函数，不改动输入）。
 * 通过时返回 { ok: true, calls }，每个 call 为 { id, type:"function", function:{ name, arguments: 紧凑合法JSON字符串 } }，已去重。
 */
export function validateNativeToolCalls(toolCalls, requiredMap) {
  const reqMap = requiredMap instanceof Map ? requiredMap : new Map()
  if (!Array.isArray(toolCalls)) return { ok: false, reason: "tool_calls is not an array", calls: [] }
  const out = []
  const seen = new Set()
  for (let i = 0; i < toolCalls.length; i += 1) {
    const tc = toolCalls[i]
    if (!tc || typeof tc !== "object") return { ok: false, reason: `tool_calls[${i}] is not an object`, calls: [] }
    const fn = tc.function && typeof tc.function === "object" ? tc.function : tc
    const name = String(fn.name ?? tc.name ?? "").trim()
    if (!name) return { ok: false, reason: `tool_calls[${i}] missing function name`, calls: [] }

    const rawArgs = fn.arguments !== undefined ? fn.arguments : tc.arguments
    let parsed
    if (typeof rawArgs === "string") {
      const t = rawArgs.trim()
      if (!t) parsed = {}
      else {
        try {
          parsed = JSON.parse(t)
        } catch (err) {
          return { ok: false, reason: `${name} arguments invalid JSON: ${err?.message ?? err}`, calls: [] }
        }
      }
    } else if (rawArgs === undefined || rawArgs === null) {
      parsed = {}
    } else if (typeof rawArgs === "object" && !Array.isArray(rawArgs)) {
      parsed = rawArgs
    } else {
      return { ok: false, reason: `${name} arguments is not a JSON object`, calls: [] }
    }

    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, reason: `${name} arguments JSON is not an object`, calls: [] }
    }

    // 少见 {"arguments": {...}} 套娃兜底（仅当工具自身的 required 里没有名为 arguments 的参数时）
    for (let depth = 0; depth < 2; depth += 1) {
      const req = reqMap.get(name) || []
      if (
        Object.keys(parsed).length === 1 &&
        "arguments" in parsed &&
        !req.includes("arguments") &&
        parsed.arguments &&
        typeof parsed.arguments === "object" &&
        !Array.isArray(parsed.arguments)
      ) {
        parsed = parsed.arguments
      } else break
    }

    const required = reqMap.get(name) || []
    for (const k of required) {
      if (!(k in parsed) || parsed[k] === undefined) {
        return { ok: false, reason: `${name} missing required parameter "${k}"`, calls: [] }
      }
    }

    const dedupeKey = `${name}\u0000${stableStringify(parsed)}`
    if (seen.has(dedupeKey)) continue
    seen.add(dedupeKey)
    out.push({
      id: typeof tc.id === "string" && tc.id ? tc.id : makeToolCallId(),
      type: "function",
      function: { name, arguments: JSON.stringify(parsed) },
    })
  }
  return { ok: true, reason: "", calls: out }
}

/**
 * 原生通道流式稳定器：实时转发 content/reasoning，聚合校验 tool_calls，坏了经 options.recover 非流式补发。
 * options: { model, requiredMap, recover: async ({attempt, currentSlot, reason}) => ({toolCalls, finishReason, usage, slot})|null, maxRecoveries }
 */
export function stabilizeNativeToolStream(response, options = {}) {
  if (!response?.body) return response
  const reader = response.body.getReader()
  const encoder = new TextEncoder()
  const decoder = new TextDecoder()

  const requiredMap = options.requiredMap instanceof Map ? options.requiredMap : new Map()
  const maxRecoveries = Number.isFinite(options.maxRecoveries) ? Math.max(0, options.maxRecoveries) : 2
  let activeModel = typeof options.model === "string" ? options.model : ""

  let buf = ""
  const entries = []
  const entryByKey = new Map()
  let collisionSeq = 0
  let usageObj = null
  let lastFinishReason = null
  let chatId = ""
  let createdSec = 0
  let doneSeen = false
  let finished = false
  let closed = false
  let pulling = false

  const baseFields = (obj) => ({
    id: obj.id || chatId || "chatcmpl-native",
    object: "chat.completion.chunk",
    created: typeof obj.created === "number" ? obj.created : createdSec || Math.floor(Date.now() / 1000),
  })

  const bufferToolCall = (tc) => {
    if (!tc || typeof tc !== "object") return
    const fn = tc.function && typeof tc.function === "object" ? tc.function : {}
    let key = Number.isInteger(tc.index) ? String(tc.index) : "_default"
    let entry = entryByKey.get(key)
    // 防御上游把两个不同工具（不同 tool_call id）复用同一个 index：另开槽位避免拼接出四不像 JSON
    if (entry && tc.id && entry.id && String(tc.id) !== entry.id) {
      key = `${key}#${(collisionSeq += 1)}`
      entry = entryByKey.get(key)
    }
    if (!entry) {
      entry = { id: "", name: "", type: "function", parts: [], sortIndex: Number.isInteger(tc.index) ? tc.index : 1e9, seq: entries.length }
      entryByKey.set(key, entry)
      entries.push(entry)
    }
    if (tc.id && !entry.id) entry.id = String(tc.id)
    if (tc.type) entry.type = String(tc.type)
    // 兼容 name 按片段增量下发、或每帧重复全名两种实现
    if (fn.name && fn.name !== entry.name) entry.name += String(fn.name)
    if (typeof fn.arguments === "string" && fn.arguments) entry.parts.push(fn.arguments)
  }

  const handleObject = (obj, enqueueRaw) => {
    if (!obj || typeof obj !== "object") return
    if (obj.id && !chatId) chatId = String(obj.id)
    if (typeof obj.created === "number" && !createdSec) createdSec = obj.created
    if (obj.usage) usageObj = obj.usage

    const choices = Array.isArray(obj.choices) ? obj.choices : []
    for (const ch of choices) {
      if (!ch || typeof ch !== "object") continue
      const delta = ch.delta && typeof ch.delta === "object" ? ch.delta : {}
      if (ch.finish_reason) lastFinishReason = String(ch.finish_reason)

      const cleanDelta = { ...delta }
      delete cleanDelta.tool_calls
      if (Object.keys(cleanDelta).length > 0) {
        enqueueRaw({
          ...baseFields(obj),
          model: activeModel,
          choices: [{ index: ch.index ?? 0, delta: cleanDelta }],
        })
      }

      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) bufferToolCall(tc)
      }
    }
  }

  const processBuffer = (flushAll, enqueueRaw) => {
    while (true) {
      let sepIdx = buf.indexOf("\n\n")
      let sepLen = 2
      const crlfIdx = buf.indexOf("\r\n\r\n")
      if (sepIdx === -1 || (crlfIdx !== -1 && crlfIdx < sepIdx)) {
        if (crlfIdx !== -1) {
          sepIdx = crlfIdx
          sepLen = 4
        }
      }
      let block = ""
      if (sepIdx !== -1) {
        block = buf.slice(0, sepIdx)
        buf = buf.slice(sepIdx + sepLen)
      } else if (flushAll && buf.trim()) {
        block = buf
        buf = ""
      } else {
        return
      }

      const dataLines = []
      for (const line of block.split(/\r?\n/)) {
        if (!line || line.startsWith(":")) continue
        if (line.startsWith("data:")) dataLines.push(line.slice(5).replace(/^ /, ""))
      }
      if (!dataLines.length) continue
      const data = dataLines.join("\n")
      if (data.trim() === "[DONE]") {
        doneSeen = true
        return
      }
      try {
        handleObject(JSON.parse(data), enqueueRaw)
      } catch {
        // 忽略非 JSON 的残缺 data 行，绝不把无法解析的内容原样塞给客户端
      }
      if (doneSeen) return
    }
  }

  const emitErrorAndClose = (controller, message) => {
    const frame = { error: { message, type: "upstream_error", code: "invalid_tool_arguments" } }
    controller.enqueue(encoder.encode(`data: ${JSON.stringify(frame)}\n\n`))
    controller.enqueue(encoder.encode("data: [DONE]\n\n"))
    controller.close()
    closed = true
  }

  const finalize = async (controller) => {
    if (finished) return
    finished = true

    const orderedEntries = [...entries].sort((a, b) => (a.sortIndex - b.sortIndex) || (a.seq - b.seq))
    let rawCalls = orderedEntries
      .filter((e) => e.name || e.parts.length > 0)
      .map((e) => ({
        id: e.id || makeToolCallId(),
        type: e.type || "function",
        function: { name: e.name, arguments: e.parts.join("") },
      }))

    let validation = validateNativeToolCalls(rawCalls, requiredMap)
    let finishReasonToEmit = lastFinishReason || (rawCalls.length > 0 ? "tool_calls" : "stop")
    let usageToEmit = usageObj

    const needsRecovery = rawCalls.length > 0 && (!validation.ok || lastFinishReason === "length")
    if (needsRecovery) {
      let reason = lastFinishReason === "length" ? "finish_reason=length" : validation.reason
      let recovered = false
      for (let attempt = 1; attempt <= maxRecoveries; attempt += 1) {
        if (typeof options.recover !== "function") break
        let rec = null
        try {
          rec = await options.recover({ attempt, currentSlot: activeModel, reason })
        } catch {
          rec = null
        }
        if (!rec || !Array.isArray(rec.toolCalls)) {
          reason = "non-stream recovery request failed"
          continue
        }
        const rv = validateNativeToolCalls(rec.toolCalls, requiredMap)
        if (rv.ok && rv.calls.length > 0 && rec.finishReason !== "length") {
          validation = rv
          rawCalls = rv.calls
          if (typeof rec.slot === "string" && rec.slot) activeModel = rec.slot
          finishReasonToEmit = rec.finishReason || "tool_calls"
          if (rec.usage) usageToEmit = rec.usage
          recovered = true
          break
        }
        reason = rv.reason || `recovery finish_reason=${rec.finishReason || "empty"}`
      }
      if (!recovered) {
        emitErrorAndClose(
          controller,
          "上游原生流式工具参数丢失/不完整，插件非流式补发仍未成功（未下发损坏参数，非密钥失效，请重试一次）。",
        )
        return
      }
    }

    const emitObj = (obj) => {
      controller.enqueue(encoder.encode(`data: ${JSON.stringify(obj)}\n\n`))
    }
    const nowSec = Math.floor(Date.now() / 1000)
    const cid = chatId || "chatcmpl-native"

    if (rawCalls.length > 0) {
      const calls = validation.ok ? validation.calls : rawCalls
      for (let i = 0; i < calls.length; i += 1) {
        const c = calls[i]
        emitObj({
          id: cid,
          object: "chat.completion.chunk",
          created: createdSec || nowSec,
          model: activeModel,
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: i,
                    id: c.id || makeToolCallId(),
                    type: "function",
                    function: { name: c.function.name, arguments: c.function.arguments },
                  },
                ],
              },
            },
          ],
        })
      }
    }

    emitObj({
      id: cid,
      object: "chat.completion.chunk",
      created: createdSec || nowSec,
      model: activeModel,
      choices: [{ index: 0, delta: {}, finish_reason: finishReasonToEmit }],
    })
    if (usageToEmit) {
      emitObj({
        id: cid,
        object: "chat.completion.chunk",
        created: createdSec || nowSec,
        model: activeModel,
        choices: [],
        usage: usageToEmit,
      })
    }
    controller.enqueue(encoder.encode("data: [DONE]\n\n"))
    controller.close()
    closed = true
  }

  const stream = new ReadableStream({
    async pull(controller) {
      if (closed || finished || pulling) return
      pulling = true
      let enqueued = 0
      const enqueueRaw = (obj) => {
        if (closed) return
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(obj)}\n\n`))
        enqueued += 1
      }
      try {
        while (!finished) {
          const { done, value } = await reader.read()
          if (done) {
            if (!doneSeen) {
              const tailDec = decoder.decode()
              if (tailDec) buf += tailDec
              processBuffer(true, enqueueRaw)
            }
            await finalize(controller)
            try {
              await reader.cancel()
            } catch {
              /* 已结束 */
            }
            break
          }
          if (value && value.byteLength) {
            buf += decoder.decode(value, { stream: true })
            processBuffer(false, enqueueRaw)
          }
          if (doneSeen) {
            await finalize(controller)
            try {
              await reader.cancel()
            } catch {
              /* 已取消 */
            }
            break
          }
          // 每轮 pull 向消费者交付至少一批新内容后即让出，尊重下游背压
          if (enqueued > 0) break
        }
      } catch (err) {
        if (!closed) {
          emitErrorAndClose(controller, `上游原生流读取异常：${err?.message ?? err}`)
        }
      } finally {
        pulling = false
      }
    },
    async cancel() {
      finished = true
      closed = true
      try {
        await reader.cancel()
      } catch {
        /* 忽略 */
      }
    },
  })

  const headers = new Headers(response.headers)
  headers.delete("content-length")
  headers.delete("content-encoding")
  headers.set("content-type", "text/event-stream; charset=utf-8")
  return new Response(stream, { status: response.status, statusText: response.statusText, headers })
}
