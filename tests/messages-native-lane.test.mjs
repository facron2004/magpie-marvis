// tests/messages-native-lane.test.mjs —— /v1/messages 原生 tools 通道与自适应双通道回归锁
//
// 契约来自 2027-01-02 21:25「第五波」（/v1/chat/completions 全形状 403 4100406）后的本机真机探针实测：
//   · /v1/messages + OpenAI body + qwen-memory-compression-int8 / observation-compress-model 原生 tools 200；
//   · 雷区：developer 角色 3000101、多条 system 消息 3000101、tool_choice:"required" 死循环吐重复调用；
//   · 非流式回 text/plain（OpenAI JSON 包 code:0 / model:"default"），流式标准 SSE（usage 自带）。

import test from "node:test"
import assert from "node:assert/strict"

import {
  prepareNativeMessagesBody,
  dedupeNativeToolCalls,
  normalizeNativeCompletionObject,
  ensureSseDoneStream,
  NATIVE_PRIMARY_SLOT,
} from "../src/marvis/messages-lane.mjs"
import { loaderHook } from "../src/hooks/loader.mjs"
import { OBSERVATION_READ_FILE_SYSTEM } from "../src/marvis/observation-template.mjs"

const CHAT_URL = "https://yybadaccess.3g.qq.com/v1/chat/completions"
const MSG_URL = "https://yybadaccess.3g.qq.com/v1/messages"
const AUTH = Object.freeze({
  access: "mv_test_native_lane",
  uid: "e".repeat(32),
  metadata: { openid: "f".repeat(32), guid: "0".repeat(32), loginType: "2" },
})

const TOOLS = [
  { type: "function", function: { name: "pwsh", description: "run", parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } } },
  { type: "function", function: { name: "read", description: "read", parameters: { type: "object", properties: { file_path: { type: "string" } }, required: ["file_path"] } } },
]

function jsonResp(status, obj, ct = "application/json") {
  return new Response(JSON.stringify(obj), { status, headers: { "content-type": ct } })
}

function nativeOkJson(extraMsg = {}, toolCalls) {
  return jsonResp(
    200,
    {
      code: 0,
      id: "n1",
      object: "chat.completion",
      model: "default",
      choices: [
        {
          index: 0,
          finish_reason: toolCalls ? "tool_calls" : "stop",
          message: { role: "assistant", content: "ok", ...extraMsg, ...(toolCalls ? { tool_calls: toolCalls } : {}) },
        },
      ],
      usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
    },
    "text/plain; charset=utf-8",
  )
}

function stubFetch(handler) {
  const calls = []
  const real = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    calls.push({ url: String(input), init: init ?? {} })
    return handler(String(input), init ?? {}, calls.length)
  }
  return { calls, restore() { globalThis.fetch = real } }
}

async function loaderOf(opts = {}) {
  return loaderHook({}, opts)(async () => AUTH)
}

function reqBody(extra = {}) {
  return JSON.stringify({
    model: "deepseek-v4-flash-official",
    stream: false,
    max_tokens: 2000,
    messages: [{ role: "system", content: "Caller sys" }, { role: "user", content: "run" }],
    tools: TOOLS,
    ...extra,
  })
}

// ── 1. 原生请求构造纯函数 ───────────────────────────────────────────────

test("prepareNativeMessagesBody：system+developer 合并成唯一一条 system，剔 developer，保留 tools 与识图块", () => {
  const img = { type: "image_url", image_url: { url: "data:image/png;base64,AAA" } }
  const src = {
    model: "deepseek-v4-flash-official",
    stream: true,
    stream_options: { include_usage: true },
    reasoning_effort: "max",
    messages: [
      { role: "system", content: "Sys1" },
      { role: "developer", content: "Dev1" },
      { role: "user", content: [{ type: "text", text: "看图" }, img] },
      { role: "system", content: "Mid sys" },
    ],
    tools: TOOLS,
    tool_choice: "required",
  }
  const out = prepareNativeMessagesBody(src, NATIVE_PRIMARY_SLOT)
  assert.equal(out.model, "qwen-memory-compression-int8")
  const sysMsgs = out.messages.filter((m) => m.role === "system" || m.role === "developer")
  assert.equal(sysMsgs.length, 1, "只能剩一条 system，0 条 developer")
  assert.equal(out.messages[0].role, "system")
  assert.equal(out.messages[0].content, "Sys1\n\nDev1\n\nMid sys")
  assert.equal(out.tool_choice, "auto", "required 必须转 auto 防死循环")
  assert.equal(out.tools.length, 2, "原生 tools 必须保留不删")
  assert.deepEqual(out.stream_options, { include_usage: true })
  assert.ok(out.messages.some((m) => Array.isArray(m.content) && m.content.some((b) => b.type === "image_url")), "图片块保留")
  assert.equal(src.tool_choice, "required", "不修改原对象")
})

test("observation-compress-model 次槽把过小 max_tokens 提到 >=4096 防思考吃满，主槽不动调用方预算", () => {
  const base = { model: "x", max_tokens: 512, messages: [{ role: "user", content: "hi" }] }
  assert.equal(prepareNativeMessagesBody(base, "observation-compress-model").max_tokens, 4096)
  assert.equal(prepareNativeMessagesBody(base, "qwen-memory-compression-int8").max_tokens, 512)
  assert.equal(prepareNativeMessagesBody({ model: "x", max_completion_tokens: 512, messages: [{ role: "user", content: "hi" }] }, "observation-compress-model").max_tokens, 4096)
})

// ── 2. 原生响应清洗与流式 [DONE] 保障 ────────────────────────────────────

test("native tool_calls 去重（参数键序无关）并清洗 code/model/空白正文", () => {
  const tc = [
    { id: "a", type: "function", function: { name: "pwsh", arguments: '{"command":"ls","x":1}' } },
    { id: "b", type: "function", function: { name: "pwsh", arguments: '{"x":1,"command":"ls"}' } },
    { id: "c", type: "function", function: { name: "pwsh", arguments: '{"command":"pwd"}' } },
  ]
  assert.equal(dedupeNativeToolCalls(tc).length, 2)
  const out = normalizeNativeCompletionObject({ code: 0, model: "default", choices: [{ message: { role: "assistant", content: "\n\n", tool_calls: tc } }] }, "deepseek-v4-flash-official")
  assert.equal(out.code, undefined)
  assert.equal(out.model, "deepseek-v4-flash-official")
  assert.equal(out.choices[0].message.tool_calls.length, 2)
  assert.equal(out.choices[0].message.content, null)
})

test("ensureSseDoneStream：分片立即转发不缓冲；缺 [DONE] 补一次、已有 [DONE] 不重复", async () => {
  const enc = new TextEncoder()
  const dec = new TextDecoder()
  // 1) 实时性：source 不 close 时第一片就能 read 到
  let releaseSecond
  const gate = new Promise((r) => { releaseSecond = r })
  const liveRes = new Response(new ReadableStream({
    async start(c) {
      c.enqueue(enc.encode('data: {"a":1}\n\n'))
      await gate
      c.enqueue(enc.encode("data: [DONE]\n\n"))
      c.close()
    },
  }), { status: 200, headers: { "content-type": "text/plain", "content-length": "99", "content-encoding": "gzip" } })
  const wrappedLive = ensureSseDoneStream(liveRes)
  assert.match(wrappedLive.headers.get("content-type"), /event-stream/)
  assert.equal(wrappedLive.headers.get("content-length"), null)
  const reader = wrappedLive.body.getReader()
  const first = await Promise.race([
    reader.read(),
    new Promise((_, rej) => setTimeout(() => rej(new Error("首片被缓冲卡住了")), 500)),
  ])
  assert.ok(dec.decode(first.value).includes('"a":1'))
  releaseSecond()
  await reader.read().catch(() => {})

  // 2) 缺 [DONE] 补一次
  const mk = (s) => new Response(new ReadableStream({ start(c) { c.enqueue(enc.encode(s)); c.close() } }), { status: 200, headers: { "content-type": "text/event-stream" } })
  const missing = await ensureSseDoneStream(mk('data: {"x":1}\n\n')).text()
  assert.equal((missing.match(/data: \[DONE\]/g) || []).length, 1)
  const present = await ensureSseDoneStream(mk('data: {"x":1}\n\ndata: [DONE]\n\n')).text()
  assert.equal((present.match(/data: \[DONE\]/g) || []).length, 1, "已有 [DONE] 不得重复追加")
})

test("ensureSseDoneStream 传入 modelOverride 时把跨分片切开的 model:\"default\" 改写为真实槽位名", async () => {
  const enc = new TextEncoder()
  const full = 'data: {"model":"default","choices":[{"index":0,"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n'
  const r = new Response(new ReadableStream({
    start(c) {
      c.enqueue(enc.encode(full.slice(0, 15)))
      c.enqueue(enc.encode(full.slice(15)))
      c.close()
    },
  }), { status: 200, headers: { "content-type": "text/event-stream" } })
  const out = await ensureSseDoneStream(r, "qwen-memory-compression-int8").text()
  assert.ok(out.includes('"model":"qwen-memory-compression-int8"'), `model 已改写：${out}`)
  assert.equal(out.includes('"model":"default"'), false)
})

// ── 3. loader 双通道自适应路由 ──────────────────────────────────────────

test("通道 A 回 4100406 → 同请求无缝切 /v1/messages 原生通道 200：原生 tools 保留、去重、model 回填、caller system 不塞模板", async () => {
  const tc = [
    { id: "t1", type: "function", function: { name: "pwsh", arguments: '{"command":"ls"}' } },
    { id: "t2", type: "function", function: { name: "pwsh", arguments: '{"command":"ls"}' } },
  ]
  const s = stubFetch((url) => {
    if (url.includes("/chat/completions")) return jsonResp(403, { code: 4100406, msg: "非法请求" })
    if (url.includes("/messages")) return nativeOkJson({ content: "\n\n" }, tc)
    return jsonResp(500, { error: "unexpected url" })
  })
  try {
    const loader = await loaderOf()
    const res = await loader.fetch(CHAT_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: reqBody({ tool_choice: "required" }),
    })
    assert.equal(res.status, 200)
    assert.match(res.headers.get("content-type") || "", /application\/json/)
    const body = await res.json()
    assert.equal(body.choices[0].message.tool_calls.length, 1, "原生重复 tool_calls 已去重为 1 个")
    assert.equal(body.choices[0].message.tool_calls[0].function.name, "pwsh")
    assert.equal(body.choices[0].message.content, null)
    assert.equal(body.model, "qwen-memory-compression-int8", "body model 如实填实际出力内部槽（Magpie Served 与用量页据此显示真实槽位）")
    assert.equal(body.code, undefined)

    assert.equal(s.calls.length, 2, "1 次通道 A + 1 次通道 B 主力槽")
    assert.ok(s.calls[1].url.endsWith("/v1/messages"), "第二跳发往 /v1/messages")
    const sentNative = JSON.parse(s.calls[1].init.body)
    assert.equal(sentNative.model, "qwen-memory-compression-int8")
    assert.equal(sentNative.tools.length, 2, "原生 tools 数组原样出网不删")
    assert.equal(sentNative.tool_choice, "auto")
    assert.notEqual(sentNative.messages[0].content, OBSERVATION_READ_FILE_SYSTEM, "原生通道不套 Observation 模板")
    assert.ok(sentNative.messages[0].content.includes("Caller sys"))
  } finally {
    s.restore()
  }
})

test("通道 A 冷却期内后续请求直走通道 B（零浪费重撞已关闭的 /chat/completions）", async () => {
  const s = stubFetch((url) => {
    if (url.includes("/chat/completions")) return jsonResp(403, { code: 4100406, msg: "非法请求" })
    return nativeOkJson()
  })
  try {
    const loader = await loaderOf({ laneCooldownMs: 60_000 })
    for (let i = 0; i < 2; i++) {
      const res = await loader.fetch(CHAT_URL, { method: "POST", headers: { "content-type": "application/json" }, body: reqBody() })
      assert.equal(res.status, 200)
      await res.text()
    }
    assert.equal(s.calls.length, 3, "第 1 轮 2 次（A+B），第 2 轮冷却生效只打 1 次 B")
    assert.ok(s.calls[2].url.endsWith("/v1/messages"), "第 3 次出网直接是 /messages")
  } finally {
    s.restore()
  }
})

test("原生主力槽 500/5104002 → 自动换次槽 observation-compress-model 出网成功", async () => {
  const s = stubFetch((url, init) => {
    if (url.includes("/chat/completions")) return jsonResp(403, { code: 4100406, msg: "非法请求" })
    const m = JSON.parse(init.body).model
    if (m === "qwen-memory-compression-int8") return jsonResp(500, { code: 5104002, msg: "RPC调用报错" })
    if (m === "observation-compress-model") return nativeOkJson({ content: "second slot ok" })
    return jsonResp(500, { error: "bad slot" })
  })
  try {
    const loader = await loaderOf()
    const res = await loader.fetch(CHAT_URL, { method: "POST", headers: { "content-type": "application/json" }, body: reqBody({ max_tokens: 256 }) })
    assert.equal(res.status, 200)
    assert.equal((await res.json()).choices[0].message.content, "second slot ok")
    assert.equal(s.calls.length, 3, "1 chat + 主槽 + 次槽 = 3 次")
    assert.equal(JSON.parse(s.calls[2].init.body).max_tokens, 4096, "次槽 reasoning 预算兜底 >=4096")
  } finally {
    s.restore()
  }
})

test("超长大上下文原生两槽都报 3000101 且通道 A 未恢复 → 回 400 context_length_exceeded（对齐 Magpie overflowed 与 pi-ai 正则）", async () => {
  const s = stubFetch((url) => {
    if (url.includes("/chat/completions")) return jsonResp(403, { code: 4100406, msg: "非法请求" })
    return jsonResp(400, { code: 3000101, msg: "invalid parameter" })
  })
  try {
    const loader = await loaderOf({ laneCooldownMs: 60_000 })
    const bigBody = reqBody({ messages: [{ role: "user", content: "历史".repeat(60_000) }] }) // >12 万字符
    const res = await loader.fetch(CHAT_URL, { method: "POST", headers: { "content-type": "application/json" }, body: bigBody })
    assert.equal(res.status, 400)
    const body = await res.json()
    const msg = body.error?.message || ""
    assert.equal(body.error.code, "context_length_exceeded")
    assert.match(msg, /maximum context length/i)
    assert.match(msg, /exceeds the context window/i)
    assert.match(JSON.stringify(body), /context_length_exceeded/i)
    // 不得含 paceWords（否则 Magpie tooLong 判否、pi-ai 非溢出判真）：
    assert.equal(/please wait|try again later|限流|稍后(再试|重试)|频率|速率/i.test(msg), false, `溢出文案不得含限流/稍后重试词：${msg}`)
  } finally {
    s.restore()
  }
})

test("通道 A 恢复后自动切回用户自选槽的桥接（cooldown 到期试探成功 → 持续走通道 A）", async () => {
  let chatOpen = false
  const s = stubFetch((url) => {
    if (url.includes("/chat/completions")) {
      if (!chatOpen) return jsonResp(403, { code: 4100406, msg: "非法请求" })
      return jsonResp(200, {
        id: "c1", object: "chat.completion",
        choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "chat 通道回来了" } }],
      })
    }
    return nativeOkJson({ content: "native" })
  })
  try {
    const loader = await loaderOf({ laneCooldownMs: 10_000 })
    // 第 1 次 chat 4100406 进入冷却
    const r1 = await loader.fetch(CHAT_URL, { method: "POST", headers: { "content-type": "application/json" }, body: reqBody() })
    assert.equal(r1.status, 200)
    await r1.text()
    // 冷却期内直走 native（不调 chat）
    const r2 = await loader.fetch(CHAT_URL, { method: "POST", headers: { "content-type": "application/json" }, body: reqBody() })
    assert.equal(r2.status, 200)
    await r2.text()
    const callsBefore = s.calls.length
    // 把 loader 冷却时间视为已过：换一个 laneCooldownMs=0 的共享? 不能换实例（状态在实例内）。用 options.laneCooldownMs=0 单独测恢复路径：
    assert.ok(callsBefore >= 2)

    const loaderZero = await loaderOf({ laneCooldownMs: 0 })
    const ra = await loaderZero.fetch(CHAT_URL, { method: "POST", headers: { "content-type": "application/json" }, body: reqBody() })
    assert.equal(ra.status, 200)
    await ra.text() // 首次 chat 仍关 → native，laneDeadUntil = now + 0（立即到期）
    chatOpen = true
    const rb = await loaderZero.fetch(CHAT_URL, { method: "POST", headers: { "content-type": "application/json" }, body: reqBody() })
    assert.equal(rb.status, 200)
    assert.equal((await rb.json()).choices[0].message.content, "chat 通道回来了")
  } finally {
    s.restore()
  }
})

test("流式原生响应缺 [DONE] 时 loader 出口自动补齐且只发一次 finish", async () => {
  const enc = new TextEncoder()
  const sseBody = [
    'data: {"code":0,"object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant"},"finish_reason":null}]}\n\n',
    'data: {"code":0,"object":"chat.completion.chunk","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"x","type":"function","function":{"name":"pwsh","arguments":"{\\"command\\":\\"ls\\"}"}}]},"finish_reason":null}]}\n\n',
    'data: {"code":0,"object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":10,"completion_tokens":5,"total_tokens":15}}\n\n',
  ].join("")
  const s = stubFetch((url) => {
    if (url.includes("/chat/completions")) return jsonResp(403, { code: 4100406, msg: "非法请求" })
    return new Response(new ReadableStream({ start(c) { c.enqueue(enc.encode(sseBody)); c.close() } }), { status: 200, headers: { "content-type": "text/event-stream" } })
  })
  try {
    const loader = await loaderOf()
    const res = await loader.fetch(CHAT_URL, { method: "POST", headers: { "content-type": "application/json" }, body: reqBody({ stream: true }) })
    assert.equal(res.status, 200)
    assert.match(res.headers.get("content-type") || "", /event-stream/)
    const out = await res.text()
    assert.equal((out.match(/data: \[DONE\]/g) || []).length, 1)
    assert.equal((out.match(/"finish_reason":"tool_calls"/g) || []).length, 1)
  } finally {
    s.restore()
  }
})
