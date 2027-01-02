// tests/native-tool-arg-guard.test.mjs —— 原生 /v1/messages 流式工具参数丢失/截断兜底回归锁
//
// 现场与实测依据（2027-01-02 22:21–22:36 真实 DSH 会话日志 + 网关/上游原始 SSE 抓包）：
//   · qwen-memory-compression-int8 非流式 6/6 参数完整合法；
//   · 但其流式输出器攒包后一次性喷出，存在概率性丢块：有时只发前两个字段（justification / sandbox_permissions）
//     丢掉整个 input，有时只丢最后的 "}"，有时 551 output tokens 生成后 arguments 完全是空串就直接 finish_reason="tool_calls"（matched_stop:248046）。
//   · 因此插件在原生流式层聚合 tool_calls、校验 JSON 与 required 键，不合格时用非流式透明补发再下发干净 tool_calls。

import test from "node:test"
import assert from "node:assert/strict"

import {
  buildToolRequiredMap,
  validateNativeToolCalls,
  stabilizeNativeToolStream,
} from "../src/marvis/messages-lane.mjs"
import { loaderHook } from "../src/hooks/loader.mjs"

const CHAT_URL = "https://yybadaccess.3g.qq.com/v1/chat/completions"
const AUTH = Object.freeze({
  access: "mv_test_native_guard",
  uid: "e".repeat(32),
  metadata: { openid: "f".repeat(32), guid: "0".repeat(32), loginType: "2" },
})

const APPLY_TOOL = {
  type: "function",
  function: {
    name: "apply_patch",
    description: "Apply patch",
    parameters: {
      type: "object",
      properties: {
        input: { type: "string" },
        justification: { type: "string" },
        sandbox_permissions: { type: "string" },
      },
      required: ["input"],
    },
  },
}
const TOOLS = [
  APPLY_TOOL,
  { type: "function", function: { name: "read", description: "read", parameters: { type: "object", properties: { file_path: { type: "string" } }, required: ["file_path"] } } },
  { type: "function", function: { name: "now", description: "now", parameters: { type: "object", properties: {} } } },
]
const REQ_MAP = buildToolRequiredMap(TOOLS)

const enc = new TextEncoder()
const sse = (obj) => `data: ${typeof obj === "string" ? obj : JSON.stringify(obj)}\n\n`
const tcFrame = (tcs, extraDelta = {}) => ({
  id: "chat-g1",
  model: "default",
  object: "chat.completion.chunk",
  created: 1798900110,
  choices: [{ index: 0, delta: { ...extraDelta, tool_calls: tcs } }],
})

function sseResponse(text, streamOpts) {
  if (!streamOpts) {
    return new Response(enc.encode(text), { status: 200, headers: { "content-type": "text/event-stream" } })
  }
  return new Response(streamOpts(text), { status: 200, headers: { "content-type": "text/event-stream" } })
}

function parseOutSse(text) {
  const callsByIdx = new Map()
  const contents = []
  const finishReasons = []
  const usages = []
  const errors = []
  let doneCount = 0
  let frames = 0
  const models = new Set()
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue
    const s = line.slice(5).trim()
    if (!s) continue
    if (s === "[DONE]") { doneCount += 1; continue }
    const o = JSON.parse(s)
    frames += 1
    if (o.model) models.add(o.model)
    if (o.error) errors.push(o.error)
    if (o.usage) usages.push(o.usage)
    for (const ch of o.choices || []) {
      if (ch.delta?.content) contents.push(ch.delta.content)
      if (ch.finish_reason) finishReasons.push(ch.finish_reason)
      for (const tc of ch.delta?.tool_calls || []) {
        const k = tc.index ?? 0
        if (!callsByIdx.has(k)) callsByIdx.set(k, { name: "", id: "", args: "" })
        const cur = callsByIdx.get(k)
        if (tc.id && !cur.id) cur.id = tc.id
        if (tc.function?.name) cur.name += tc.function.name
        if (typeof tc.function?.arguments === "string") cur.args += tc.function.arguments
      }
    }
  }
  return { calls: [...callsByIdx.entries()].sort((a, b) => a[0] - b[0]).map(([k, v]) => ({ index: k, ...v })), contents, finishReasons, usages, errors, doneCount, frames, models: [...models] }
}

// ── 1. 纯函数：required 映射与参数校验 ──────────────────────────────────

test("buildToolRequiredMap + validateNativeToolCalls：捕获缺 input、半截 JSON、空参数，放行无参工具与嵌套解套", () => {
  assert.deepEqual(REQ_MAP.get("apply_patch"), ["input"])
  assert.deepEqual(REQ_MAP.get("read"), ["file_path"])
  assert.deepEqual(REQ_MAP.get("now"), [])

  // 合法 + 紧凑化 + 保留 id
  const ok = validateNativeToolCalls([{ id: "c1", type: "function", function: { name: "apply_patch", arguments: '{ "input" : "abc" }' } }], REQ_MAP)
  assert.equal(ok.ok, true)
  assert.equal(ok.calls[0].id, "c1")
  assert.equal(ok.calls[0].function.arguments, '{"input":"abc"}')

  // 用户原样报错字符串：只有 justification 与 sandbox_permissions，缺 input 且未闭合
  const userBroken = '{"justification": "修改渲染层组件：把 formatDuration 语言参数接入 RunStatusRow 的 CwdWaitDetail 与 Elapsed 组件，替换 Elapsed 的硬编码 m/s", "sandbox_permissions": "workspace-write"'
  assert.equal(validateNativeToolCalls([{ id: "c2", function: { name: "apply_patch", arguments: userBroken } }], REQ_MAP).ok, false)

  // JSON 闭合了但缺 required input 也不能放行
  const closedMissing = validateNativeToolCalls([{ id: "c3", function: { name: "apply_patch", arguments: '{"justification":"x"}' } }], REQ_MAP)
  assert.equal(closedMissing.ok, false)
  assert.match(closedMissing.reason, /input/)

  // read 缺最后的 }
  assert.equal(validateNativeToolCalls([{ id: "c4", function: { name: "read", arguments: '{"file_path":"E:/a.tsx"' } }], REQ_MAP).ok, false)

  // 无参工具 arguments 为 "" 合法并补成 "{}"
  const emptyOk = validateNativeToolCalls([{ id: "c5", function: { name: "now", arguments: "" } }], REQ_MAP)
  assert.equal(emptyOk.ok, true)
  assert.equal(emptyOk.calls[0].function.arguments, "{}")

  // 无参 required 工具 arguments 为 "" 不合法
  assert.equal(validateNativeToolCalls([{ id: "c6", function: { name: "read", arguments: "" } }], REQ_MAP).ok, false)

  // 套一层 {"arguments": {...}} 时当 required 不含 arguments 键则解套
  const nested = validateNativeToolCalls([{ id: "c7", function: { name: "apply_patch", arguments: '{"arguments":{"input":"xyz"}}' } }], REQ_MAP)
  assert.equal(nested.ok, true)
  assert.equal(nested.calls[0].function.arguments, '{"input":"xyz"}')

  // 完全重复调用去重
  const dedup = validateNativeToolCalls([
    { id: "a", function: { name: "read", arguments: '{"file_path":"x"}' } },
    { id: "b", function: { name: "read", arguments: '{"file_path":"x"}' } },
  ], REQ_MAP)
  assert.equal(dedup.ok, true)
  assert.equal(dedup.calls.length, 1)
})

// ── 2. 流式稳定器纯函数 ────────────────────────────────────────────────

test("stabilizeNativeToolStream：上游整段丢 arguments（551 tokens 空 arguments 原样帧）→ 非流式补发完整 input", async () => {
  // 逐字来自 2027-01-02 抓包 forced-applypatch-upstream-streamtrue.txt（仅改前缀 data: 拼接）
  const rawUpstream = [
    'data: {"code":0,"id":"b0f8158dbd6a4a21ba49b8cca5100cc1","model":"default","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":""}}],"created":1798900108}',
    'data: {"code":0,"id":"b0f8158dbd6a4a21ba49b8cca5100cc1","model":"default","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"tool_calls":[{"id":"call_d8c5129dc54742cc81b339a2","type":"function","index":0,"function":{"name":"apply_patch","arguments":""}}]}}],"created":1798900108}',
    'data: {"code":0,"id":"b0f8158dbd6a4a21ba49b8cca5100cc1","model":"default","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls","matched_stop":248046}],"created":1798900110}',
    'data: {"code":0,"id":"b0f8158dbd6a4a21ba49b8cca5100cc1","model":"default","object":"chat.completion.chunk","choices":[],"usage":{"prompt_tokens":474,"completion_tokens":551,"total_tokens":1025,"prompt_tokens_details":{"cached_tokens":448}},"created":1798900110}',
  ].join("\n\n") + "\n\n"

  const patchText = "*** Begin Patch\n" + "x".repeat(4000) + "\n*** End Patch"
  const recoverCalls = []
  const out = await stabilizeNativeToolStream(sseResponse(rawUpstream), {
    model: "qwen-memory-compression-int8",
    requiredMap: REQ_MAP,
    recover: async (info) => {
      recoverCalls.push(info)
      return {
        slot: "qwen-memory-compression-int8",
        finishReason: "tool_calls",
        usage: { prompt_tokens: 474, completion_tokens: 1200, total_tokens: 1674 },
        toolCalls: [{ id: "call_recovered_1", type: "function", function: { name: "apply_patch", arguments: JSON.stringify({ input: patchText, justification: "j", sandbox_permissions: "workspace-write" }) } }],
      }
    },
  }).text()

  assert.equal(recoverCalls.length, 1, "上游丢空 arguments 必须触发 1 次非流式补发")
  const parsed = parseOutSse(out)
  assert.deepEqual(parsed.finishReasons, ["tool_calls"])
  assert.equal(parsed.doneCount, 1, "必须恰好一个 [DONE]")
  assert.equal(parsed.usages.length, 1, "usage 不得重复发")
  assert.equal(parsed.usages[0].completion_tokens, 1200, "补发后 usage 采用补发响应的真实用量而非上游丢失时的 551")
  assert.equal(parsed.errors.length, 0)
  assert.equal(parsed.calls.length, 1)
  assert.equal(parsed.calls[0].name, "apply_patch")
  const argsObj = JSON.parse(parsed.calls[0].args)
  assert.equal(argsObj.input, patchText)
  assert.ok(parsed.models.every((m) => m === "qwen-memory-compression-int8"), `SSE model 统一为槽位名：${parsed.models}`)
})

test("stabilizeNativeToolStream：第一次补发仍坏 → 自动第二次补发成功才下发", async () => {
  const raw = [
    sse(tcFrame([{ index: 0, id: "c1", type: "function", function: { name: "apply_patch", arguments: '{"justification":"x"' } }])),
    sse({ id: "chat-g1", model: "default", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }),
  ].join("")
  let n = 0
  const out = await stabilizeNativeToolStream(sseResponse(raw), {
    model: "qwen-memory-compression-int8",
    requiredMap: REQ_MAP,
    maxRecoveries: 2,
    recover: async ({ attempt, currentSlot }) => {
      n += 1
      if (attempt === 1) {
        // 第一次补发仍返回缺 input 的参数 → 不能下发
        return { slot: currentSlot, finishReason: "tool_calls", toolCalls: [{ id: "bad", function: { name: "apply_patch", arguments: '{"justification":"still bad"}' } }] }
      }
      return {
        slot: "observation-compress-model",
        finishReason: "tool_calls",
        usage: { prompt_tokens: 10, completion_tokens: 50, total_tokens: 60 },
        toolCalls: [{ id: "good2", function: { name: "apply_patch", arguments: '{"input":"*** Begin Patch\\nok\\n*** End Patch"}' } }],
      }
    },
  }).text()
  assert.equal(n, 2)
  const p = parseOutSse(out)
  assert.equal(JSON.parse(p.calls[0].args).input, "*** Begin Patch\nok\n*** End Patch")
  assert.equal(p.calls[0].id, "good2")
  assert.equal(p.doneCount, 1)
})

test("stabilizeNativeToolStream：JSON 闭合但缺 required input → 同样识别为不完整并补发", async () => {
  const raw = sse(tcFrame([{ index: 0, id: "c1", type: "function", function: { name: "apply_patch", arguments: '{"justification":"只写了说明"}' } }])) +
    sse({ id: "chat-g1", model: "default", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })
  const out = await stabilizeNativeToolStream(sseResponse(raw), {
    model: "qwen-memory-compression-int8",
    requiredMap: REQ_MAP,
    recover: async () => ({ toolCalls: [{ id: "r", function: { name: "apply_patch", arguments: '{"input":"patch"}' } }], finishReason: "tool_calls" }),
  }).text()
  const p = parseOutSse(out)
  assert.equal(JSON.parse(p.calls[0].args).input, "patch")
  assert.equal(p.calls.length, 1)
})

test("stabilizeNativeToolStream：健康多工具乱序分片不触发补发、index 归一，content 实时下发不等流结束", async () => {
  let push = null
  let closeUpstream = null
  const rs = new ReadableStream({
    start(c) {
      push = (s) => c.enqueue(enc.encode(s))
      closeUpstream = () => c.close()
    },
  })
  const resp = new Response(rs, { status: 200, headers: { "content-type": "text/event-stream" } })
  let recovered = 0
  const wrapped = stabilizeNativeToolStream(resp, {
    model: "qwen-memory-compression-int8",
    requiredMap: REQ_MAP,
    recover: async () => { recovered += 1; return null },
  })

  // 先只推 content（不推 finish、不关流），客户端应当立即读到，不等上游 EOF
  push(sse({ id: "id1", model: "default", created: 1, choices: [{ index: 0, delta: { role: "assistant", content: "先说一下" } }] }))
  const reader = wrapped.body.getReader()
  const first = await Promise.race([
    reader.read(),
    new Promise((_, rej) => setTimeout(() => rej(new Error("content 未实时下发（被工具聚合阻塞）")), 300)),
  ])
  assert.ok(!first.done)
  const firstTxt = new TextDecoder().decode(first.value)
  assert.ok(firstTxt.includes("先说一下"), `实时 content 已下发：${firstTxt}`)
  assert.ok(firstTxt.includes('"model":"qwen-memory-compression-int8"'))

  // 交错推送 index=1 与 index=0 的 arguments 分片（上游乱序 index 也安全）
  push(sse(tcFrame([{ index: 1, id: "cB", type: "function", function: { name: "read", arguments: '{"file_' } }])) +
    sse(tcFrame([{ index: 0, id: "cA", type: "function", function: { name: "apply_patch", arguments: '{"input":"pa' } }])) +
    sse(tcFrame([{ index: 1, type: "function", function: { arguments: 'path":"a.ts"}' } }])) +
    sse(tcFrame([{ index: 0, type: "function", function: { arguments: 'tch"}' } }])))

  // 上游漏发 [DONE] 直接 EOF
  push(sse({ id: "id1", model: "default", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 9, completion_tokens: 20, total_tokens: 29 } }))
  closeUpstream()

  let rest = ""
  const dec = new TextDecoder()
  while (true) {
    const r = await reader.read()
    if (r.done) break
    rest += dec.decode(r.value, { stream: true })
  }
  const p = parseOutSse(firstTxt + rest)
  assert.equal(recovered, 0, "健康参数绝不能多打一次非流式补发")
  assert.equal(p.calls.length, 2)
  assert.deepEqual(p.calls.map((c) => c.index), [0, 1], "下发 index 从 0 连续递增")
  assert.equal(p.calls[0].name, "apply_patch")
  assert.equal(p.calls[0].args, '{"input":"patch"}')
  assert.equal(p.calls[1].name, "read")
  assert.equal(p.calls[1].args, '{"file_path":"a.ts"}')
  assert.equal(p.contents.join(""), "先说一下")
  assert.deepEqual(p.finishReasons, ["tool_calls"])
  assert.equal(p.usages.length, 1)
  assert.equal(p.doneCount, 1)
})

test("stabilizeNativeToolStream：补发全部失败 → 发非空明确提示文本 + 单次 stop/[DONE]，绝不发半截 tool_calls 或空响应", async () => {
  const raw = sse(tcFrame([{ index: 0, id: "c1", type: "function", function: { name: "apply_patch", arguments: '{"justification":"半截"' } }])) +
    sse({ id: "chat-g1", model: "default", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })
  const out = await stabilizeNativeToolStream(sseResponse(raw), {
    model: "qwen-memory-compression-int8",
    requiredMap: REQ_MAP,
    maxRecoveries: 2,
    recover: async () => null,
  }).text()
  const p = parseOutSse(out)
  assert.equal(p.calls.length, 0, "补发失败绝不向客户端下发损坏的 tool_calls")
  assert.ok(p.contents.join("").trim().length > 10, "补发全败时应给非空明确提示文本，避免 DSH EMPTY_RESPONSE 5 连败")
  assert.deepEqual(p.finishReasons, ["stop"])
  assert.equal(p.errors.length, 0)
  assert.equal(p.doneCount, 1)
})

test("stabilizeNativeToolStream：上游发完 [DONE] 后不关闭连接 → 立即收尾并取消上游读取", async () => {
  let cancelled = false
  const rs = new ReadableStream({
    start(c) {
      c.enqueue(enc.encode(
        sse({ id: "t", model: "default", choices: [{ index: 0, delta: { content: "你好" } }] }) +
          sse({ id: "t", model: "default", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }) +
          sse("[DONE]"),
      ))
      // 故意不 close，模拟上游发完 [DONE] 后挂住连接
    },
    cancel() { cancelled = true },
  })
  const wrapped = stabilizeNativeToolStream(new Response(rs), { model: "qwen-memory-compression-int8", requiredMap: REQ_MAP })
  const out = await Promise.race([
    wrapped.text(),
    new Promise((_, rej) => setTimeout(() => rej(new Error("收到 [DONE] 后未及时收尾")), 500)),
  ])
  assert.ok(cancelled, "收到 [DONE] 应取消上游 reader")
  const p = parseOutSse(out)
  assert.equal(p.contents.join(""), "你好")
  assert.deepEqual(p.finishReasons, ["stop"])
  assert.equal(p.doneCount, 1)
})

// ── 3. loader 集成：原生双通道流式自动非流式补发 ────────────────────────

function nonStreamCompletion(toolCalls, finishReason = "tool_calls") {
  return new Response(JSON.stringify({
    code: 0,
    id: "ns1",
    model: "default",
    object: "chat.completion",
    choices: [{ index: 0, finish_reason: finishReason, message: { role: "assistant", content: null, tool_calls: toolCalls } }],
    usage: { prompt_tokens: 120, completion_tokens: 50, total_tokens: 170 },
  }), { status: 200, headers: { "content-type": "text/plain; charset=utf-8" } })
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

test("loader 原生流式：chat 4100406 → qwen 流式丢光 arguments → 同槽非流式补发完整 tool_calls 给客户端", async () => {
  const fullArgs = JSON.stringify({ input: "*** Begin Patch\n*** Update File: a.ts\n" + "k".repeat(2000) + "\n*** End Patch", justification: "修改渲染层组件", sandbox_permissions: "workspace-write" })
  const brokenSse = sse(tcFrame([{ index: 0, id: "orig-call", type: "function", function: { name: "apply_patch", arguments: "" } }])) +
    sse({ id: "b1", model: "default", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls", matched_stop: 248046 }], usage: { prompt_tokens: 50, completion_tokens: 551, total_tokens: 601 } })

  const s = stubFetch(async (url, init) => {
    if (url === CHAT_URL) return new Response(JSON.stringify({ code: 4100406, msg: "非法请求" }), { status: 403 })
    assert.equal(url, "https://yybadaccess.3g.qq.com/v1/messages")
    const body = JSON.parse(init.body)
    if (body.stream === true) {
      return new Response(enc.encode(brokenSse), { status: 200, headers: { "content-type": "text/event-stream" } })
    }
    // 非流式补发：校验 model 为 qwen 且不带 stream_options，给出完整 tool_calls
    assert.equal(body.model, "qwen-memory-compression-int8")
    assert.equal(body.stream_options, undefined)
    return nonStreamCompletion([{ id: "ns-call-1", type: "function", function: { name: "apply_patch", arguments: fullArgs } }])
  })
  try {
    const loader = await loaderHook({}, {})(async () => AUTH)
    const res = await loader.fetch(CHAT_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "deepseek-v4-flash-official", stream: true, max_tokens: 2000, messages: [{ role: "user", content: "打补丁" }], tools: TOOLS }),
    })
    assert.equal(res.status, 200)
    const text = await res.text()
    const p = parseOutSse(text)
    assert.equal(p.calls.length, 1)
    assert.equal(p.calls[0].name, "apply_patch")
    const args = JSON.parse(p.calls[0].args)
    assert.equal(args.input.length, 2000 + "*** Begin Patch\n*** Update File: a.ts\n\n*** End Patch".length)
    assert.deepEqual(p.finishReasons, ["tool_calls"])
    assert.equal(p.doneCount, 1)
    const msgCalls = s.calls.filter((c) => c.url.endsWith("/v1/messages"))
    assert.equal(msgCalls.length, 2, "原生流式 1 次 + 非流式补发 1 次 = 2 次 /v1/messages 请求")
  } finally {
    s.restore()
  }
})

test("loader 原生流式：首次参数只丢最后的 } 时也能经非流式补发修复为合法 JSON", async () => {
  const broken = sse(tcFrame([{ index: 0, id: "r1", type: "function", function: { name: "read", arguments: "" } }])) +
    sse(tcFrame([{ index: 0, type: "function", function: { arguments: '{"file_path": "E:/a.tsx"' } }])) +
    sse({ id: "b1", model: "default", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })
  const s = stubFetch(async (url, init) => {
    if (url === CHAT_URL) return new Response(JSON.stringify({ code: 4100406 }), { status: 403 })
    const body = JSON.parse(init.body)
    if (body.stream === true) return new Response(enc.encode(broken), { status: 200, headers: { "content-type": "text/event-stream" } })
    return nonStreamCompletion([{ id: "r-fixed", type: "function", function: { name: "read", arguments: '{"file_path":"E:/a.tsx"}' } }])
  })
  try {
    const loader = await loaderHook({}, {})(async () => AUTH)
    const res = await loader.fetch(CHAT_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "deepseek-v4-flash-official", stream: true, messages: [{ role: "user", content: "读文件" }], tools: TOOLS }),
    })
    assert.equal(res.status, 200)
    const p = parseOutSse(await res.text())
    assert.deepEqual(JSON.parse(p.calls[0].args), { file_path: "E:/a.tsx" })
    assert.equal(p.doneCount, 1)
  } finally {
    s.restore()
  }
})

test("loader 原生非流式：首响应 tool_calls JSON 坏 → 自动非流式重问换合法参数后返回 200 JSON", async () => {
  let nativeCalls = 0
  const s = stubFetch(async (url) => {
    if (url === CHAT_URL) return new Response(JSON.stringify({ code: 4100406 }), { status: 403 })
    nativeCalls += 1
    if (nativeCalls === 1) {
      return nonStreamCompletion([{ id: "bad-ns", type: "function", function: { name: "apply_patch", arguments: '{"justification":"缺input"' } }])
    }
    return nonStreamCompletion([{ id: "good-ns", type: "function", function: { name: "apply_patch", arguments: '{"input":"*** Begin Patch\\n*** End Patch"}' } }])
  })
  try {
    const loader = await loaderHook({}, {})(async () => AUTH)
    const res = await loader.fetch(CHAT_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "deepseek-v4-flash-official", stream: false, messages: [{ role: "user", content: "打补丁" }], tools: TOOLS }),
    })
    assert.equal(res.status, 200)
    const obj = await res.json()
    assert.equal(nativeCalls, 2)
    assert.equal(obj.choices[0].message.tool_calls[0].id, "good-ns")
    assert.ok(JSON.parse(obj.choices[0].message.tool_calls[0].function.arguments).input.includes("Begin Patch"))
  } finally {
    s.restore()
  }
})
