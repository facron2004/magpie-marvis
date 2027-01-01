// tests/tool-bridge.test.mjs —— 2027-01-01 起上游拒绝任何非空 tools；
// loader 把工具定义+协议写进稳定 system 前缀（文本桥接），并把各种漏出的工具调用文本还原成 tool_calls。

process.env.MARVIS_QIMEI36_ONLINE = "0"
process.env.MARVIS_COOLDOWN_DISABLE = "1"

import test from "node:test"
import assert from "node:assert/strict"

import {
  prepareToolsBridge,
  parseBridgedToolCalls,
  rebuildBridgedSse,
  buildToolBridgePrompt,
  transformBridgedResponse,
  EMPTY_REPLY_RETRIES,
  PREMATURE_LENGTH_RETRIES,
} from "../src/marvis/tool-bridge.mjs"
import { loaderHook } from "../src/hooks/loader.mjs"

const TOOL = { type: "function", function: { name: "get_weather", description: "看天气", parameters: { type: "object", properties: { city: { type: "string" } } } } }
const READ = {
  type: "function",
  function: {
    name: "read",
    parameters: {
      type: "object",
      properties: { file_path: { type: "string" }, offset: { type: "integer" }, limit: { type: "integer" } },
    },
  },
}
const GREP = {
  type: "function",
  function: {
    name: "grep",
    parameters: { type: "object", properties: { pattern: { type: "string" }, path: { type: "string" } } },
  },
}
const PWSH = {
  type: "function",
  function: {
    name: "pwsh",
    parameters: { type: "object", properties: { command: { type: "string" }, description: { type: "string" } } },
  },
}
const TOOLS = [READ, GREP, PWSH]

const sse = (obj) => `data: ${JSON.stringify(obj)}\n\n`

/** 把桥接输出的 SSE 文本解析回 JSON 事件，方便断言 tool_calls 的参数对象 */
function sseValues(text) {
  const out = []
  for (const frame of String(text).split(/\r?\n\r?\n/)) {
    for (const line of frame.split(/\r?\n/)) {
      if (!line.startsWith("data:")) continue
      const value = line.slice(5).trim()
      if (!value || value === "[DONE]") continue
      out.push(JSON.parse(value))
    }
  }
  return out
}

test("协议文本包含工具名、描述、参数 schema 与 <tool_call> 格式，并明确禁止其它格式", () => {
  const prompt = buildToolBridgePrompt([TOOL])
  assert.ok(prompt.includes("get_weather"))
  assert.ok(prompt.includes("看天气"))
  assert.ok(prompt.includes("<tool_call>"))
  assert.ok(prompt.includes("参数"))
  assert.ok(prompt.includes("只能使用 <tool_call>{JSON}</tool_call>"))
  assert.ok(prompt.includes("不要输出 <tool_call name=...>"))
})

test("prepareToolsBridge：删 tools 字段，协议进稳定 system 前缀（不再塞最后一条 user），历史 tool_calls/tool 摊平", () => {
  const input = {
    model: "main-auto",
    tools: [TOOL],
    tool_choice: "auto",
    messages: [
      { role: "system", content: "规则" },
      { role: "user", content: "开始" },
      { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "get_weather", arguments: '{"city":"北京"}' } }] },
      { role: "tool", tool_call_id: "c1", content: "晴 25 度" },
    ],
  }
  const { json, bridged } = prepareToolsBridge(input, "chat")
  assert.equal(bridged, true)
  assert.equal(json.tools, undefined)
  assert.equal(json.tool_choice, undefined)
  assert.ok(!json.messages.some((m) => m.role === "tool"))
  assert.equal(json.messages[0].role, "system")
  assert.ok(json.messages[0].content.includes("规则"), "原 system 正文保留")
  assert.ok(json.messages[0].content.includes("【工具调用协议】"), "协议在 system 前缀")
  assert.ok(json.messages[0].content.includes("get_weather"))
  assert.ok(!json.messages.slice(1).some((m) => String(m.content).includes("【工具调用协议】")), "协议不得再写进最后一条 user")
  const assistant = json.messages.find((m) => m.role === "assistant")
  assert.ok(assistant.content.includes("<tool_call>"))
  assert.ok(assistant.content.includes("get_weather"))
  assert.equal(assistant.tool_calls, undefined)
  const lastUser = [...json.messages].reverse().find((m) => m.role === "user")
  assert.ok(lastUser.content.includes("晴 25 度"))
  assert.ok(!lastUser.content.includes("【工具调用协议】"))
})

test("prepareToolsBridge：多轮请求的 system 前缀逐字节一致，协议不重复（缓存前缀稳定）", () => {
  const first = prepareToolsBridge(
    { model: "main-auto", tools: [TOOL], messages: [{ role: "system", content: "规则" }, { role: "user", content: "开始" }] },
    "chat",
  ).json
  const secondInput = {
    model: "main-auto",
    tools: [TOOL],
    messages: [
      ...first.messages,
      { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "get_weather", arguments: '{"city":"北京"}' } }] },
      { role: "tool", tool_call_id: "c1", content: "晴 25 度" },
    ],
  }
  const second = prepareToolsBridge(secondInput, "chat").json
  assert.equal(second.messages[0].content, first.messages[0].content, "system 前缀必须稳定，否则缓存每轮都失效")
  assert.equal(second.messages[0].content.split("【工具调用协议】").length - 1, 1, "重复调用不得叠加协议")
  assert.ok(!second.messages.slice(1).some((m) => String(m.content).includes("【工具调用协议】")))
})

test("parseBridgedToolCalls：闭合块 / 未闭合块 / 多行参数都能还原", () => {
  const a = parseBridgedToolCalls('前言\n<tool_call>{"name":"get_weather","arguments":{"city":"北京"}}</tool_call>\n后记')
  assert.equal(a.calls.length, 1)
  assert.deepEqual(JSON.parse(a.calls[0].arguments), { city: "北京" })
  assert.equal(a.content, "前言\n\n后记")

  const b = parseBridgedToolCalls('<tool_call>{"name":"run","arguments":{"cmd":"echo hi\\necho bye"}}')
  assert.equal(b.calls.length, 1)
  assert.deepEqual(JSON.parse(b.calls[0].arguments), { cmd: "echo hi\necho bye" })

  const c = parseBridgedToolCalls('<tool_call>{"name":"run","arguments":{"cmd":"line1\nline2"}}</tool_call>')
  assert.equal(c.calls.length, 1)
  assert.deepEqual(JSON.parse(c.calls[0].arguments), { cmd: "line1\nline2" })
})

test("parseBridgedToolCalls：模型漏出的 <tool_call name=…> + JSON / <parameter> 变体", () => {
  const jsonBody = parseBridgedToolCalls(
    '已确认。\n\n<tool_call name="pwsh">{"arguments": {"command": "git diff", "description": "查看差异"}}',
    TOOLS,
  )
  assert.equal(jsonBody.calls.length, 1)
  assert.equal(jsonBody.calls[0].name, "pwsh")
  assert.deepEqual(JSON.parse(jsonBody.calls[0].arguments), { command: "git diff", description: "查看差异" })
  assert.equal(jsonBody.content, "已确认。")

  const params = parseBridgedToolCalls(
    '已确认问题根源。\n\n<tool_call name="grep">\n<parameter name="pattern">desktop-refresh-models</parameter>\n<parameter name="path">E:\\Program\\Pi Desktop</parameter>',
    TOOLS,
  )
  assert.equal(params.calls.length, 1)
  assert.equal(params.calls[0].name, "grep")
  assert.deepEqual(JSON.parse(params.calls[0].arguments), { pattern: "desktop-refresh-models", path: "E:\\Program\\Pi Desktop" })
  assert.equal(params.content, "已确认问题根源。")
})

test("parseBridgedToolCalls：DSML 变体（calls JSON / parameter / string=false 数字）", () => {
  const dsmlCalls = parseBridgedToolCalls(
    '已确认。\n\n<｜｜DSML｜｜ calls>{"name":"pwsh","arguments":{"command":"git diff","description":"查看差异"}}</｜｜DSML｜｜ parameter>\n</｜｜DSML｜｜ invoke>\n</｜｜DSML｜｜ calls>',
    TOOLS,
  )
  assert.equal(dsmlCalls.calls.length, 1)
  assert.equal(dsmlCalls.calls[0].name, "pwsh")
  assert.deepEqual(JSON.parse(dsmlCalls.calls[0].arguments), { command: "git diff", description: "查看差异" })
  assert.equal(dsmlCalls.content, "已确认。")

  const dsmlParams = parseBridgedToolCalls(
    '<tool_call name="read">\n<｜｜DSML｜｜ calls>\n<｜｜DSML｜｜ parameter name="file_path">E:\\Program\\Pi Desktop\\src\\TopBar.tsx</｜｜DSML｜｜ parameter>\n<｜｜DSML｜｜ parameter name="offset" string="false">120</｜｜DSML｜｜ parameter>\n<｜｜DSML｜｜ parameter name="limit" string="false">130</｜｜DSML｜｜ parameter>\n</｜｜DSML｜｜ invoke>',
    TOOLS,
  )
  assert.equal(dsmlParams.calls.length, 1)
  const args = JSON.parse(dsmlParams.calls[0].arguments)
  assert.equal(args.file_path, "E:\\Program\\Pi Desktop\\src\\TopBar.tsx")
  assert.equal(args.offset, 120)
  assert.equal(args.limit, 130)
  assert.equal(typeof args.offset, "number")
  assert.equal(dsmlParams.content, "")
})

test("parseBridgedToolCalls：混合格式、只有开头标签的残片与重复调用", () => {
  const mixed = parseBridgedToolCalls(
    '已锁定问题根源。\n\n<tool_call name="read">\n\n<tool_call name="grep">\n<parameter name="path">E:\\Program\\Pi Desktop</｜｜DSML｜｜ parameter>\n<parameter name="pattern">invalidateModelThinkingLevels|modelsFilePromise</｜｜DSML｜｜ parameter>',
    TOOLS,
  )
  assert.equal(mixed.calls.length, 1, "空的 <tool_call name=read> 不产生调用，后面的 grep 要还原")
  assert.equal(mixed.calls[0].name, "grep")
  assert.deepEqual(JSON.parse(mixed.calls[0].arguments), {
    path: "E:\\Program\\Pi Desktop",
    pattern: "invalidateModelThinkingLevels|modelsFilePromise",
  })
  assert.equal(mixed.content, "已锁定问题根源。")

  const dangling = parseBridgedToolCalls('已确认关键事实。\n\n<tool_call name="read">', TOOLS)
  assert.equal(dangling.calls.length, 0, "只有开头标签的残片不能变成一次工具调用")
  assert.equal(dangling.content, "已确认关键事实。", "残片标签必须从正文剥离")

  const duplicate = parseBridgedToolCalls(
    '<tool_call>{"name":"read","arguments":{"file_path":"a.ts"}}</tool_call>\n<tool_call name="read">{"file_path":"a.ts"}</tool_call>',
    TOOLS,
  )
  assert.equal(duplicate.calls.length, 1, "同一条调用重复出现时只执行一次")
  assert.equal(duplicate.content, "")
})

test("parseBridgedToolCalls：约定 JSON 调用之后漏出的调用也能还原并保持顺序", () => {
  const out = parseBridgedToolCalls(
    '<tool_call>{"name":"read","arguments":{"file_path":"a.ts"}}</tool_call>\n正文\n\n<tool_call name="grep">\n<parameter name="pattern">x</parameter>\n<parameter name="path">.</parameter>',
    TOOLS,
  )
  assert.deepEqual(out.calls.map((c) => c.name), ["read", "grep"])
  assert.equal(out.content, "正文")
})

test("rebuildBridgedSse：把流里拼出的 <tool_call> 还原成 tool_calls 增量", () => {
  const raw = [
    'data: {"id":"x","model":"main-auto","created":1,"choices":[{"index":0,"delta":{"content":"先查 "},"finish_reason":null}]}',
    '',
    'data: {"id":"x","model":"main-auto","created":1,"choices":[{"index":0,"delta":{"content":"<tool_call>{\\"name\\":\\"get_weather\\",\\"arguments\\":{\\"city\\":\\"北京\\"}}</tool_call>"},"finish_reason":"stop"}]}',
    '',
    'data: [DONE]',
    '',
  ].join('\n')
  const { text, hasToolCalls } = rebuildBridgedSse(raw)
  assert.equal(hasToolCalls, true)
  assert.ok(text.includes('"tool_calls"'))
  assert.ok(text.includes('get_weather'))
  assert.ok(text.includes('"finish_reason":"tool_calls"'))
  assert.ok(text.includes('data: [DONE]'))
  assert.ok(!text.includes('<tool_call>'), "正文里不应再残留工具调用块")
})

test("loader 流式桥接：上游 SSE 里的 <tool_call> 还原成标准 tool_calls 流", async () => {
  const real = globalThis.fetch
  const sseText = [
    'data: {"id":"x","model":"main-auto","created":1,"choices":[{"index":0,"delta":{"role":"assistant","content":"<tool_call>{\\"name\\":\\"get_weather\\",\\"arguments\\":{\\"city\\":\\"北京\\"}}</tool_call>"},"finish_reason":"stop"}]}',
    '',
    'data: [DONE]',
    '',
  ].join('\n')
  globalThis.fetch = async () => new Response(sseText, { status: 200, headers: { "content-type": "text/event-stream" } })
  try {
    const loader = await loaderHook({}, {})(async () => ({
      access: "mv_test_offline_only",
      uid: "0123456789abcdef0123456789abcdef",
      metadata: { openid: "fedcba9876543210fedcba9876543210", guid: "0".repeat(32), loginType: "1" },
    }))
    const res = await loader.fetch("https://yybadaccess.3g.qq.com/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "auto", stream: true, tools: [TOOL], messages: [{ role: "user", content: "北京天气" }] }),
    })
    assert.equal(res.status, 200)
    const text = await res.text()
    assert.ok(text.includes("tool_calls"))
    assert.ok(text.includes("get_weather"))
    assert.ok(text.includes('"finish_reason":"tool_calls"'))
  } finally {
    globalThis.fetch = real
  }
})

test("transformBridgedResponse：reasoning 立即下发（保住 TPS 的首 token 时间），结束时才发 tool_calls 与 usage", { timeout: 5000 }, async () => {
  const enc = new TextEncoder()
  const dec = new TextDecoder()
  let release
  let released = false
  const gate = new Promise((resolve) => { release = resolve })
  const releaseOnce = () => {
    if (released) return
    released = true
    release()
  }
  const safety = setTimeout(releaseOnce, 1500)
  const content = '已确认。\n\n<tool_call name="grep">\n<parameter name="pattern">desktop-refresh-models</parameter>\n<parameter name="path">.</parameter>'
  const source = new ReadableStream({
    async start(controller) {
      controller.enqueue(enc.encode(sse({ id: "x", model: "main-auto", created: 1, choices: [{ index: 0, delta: { role: "assistant", reasoning_content: "先想" }, finish_reason: null }] })))
      await gate
      controller.enqueue(enc.encode(sse({ id: "x", model: "main-auto", created: 1, choices: [{ index: 0, delta: { content }, finish_reason: null }] })))
      controller.enqueue(enc.encode(sse({
        id: "x",
        model: "main-auto",
        created: 1,
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 100, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 80 } },
      })))
      controller.enqueue(enc.encode("data: [DONE]\n\n"))
      controller.close()
    },
  })
  try {
    const res = await transformBridgedResponse(new Response(source, { status: 200, headers: { "content-type": "text/event-stream" } }), true, TOOLS)
    assert.equal(res.status, 200)
    assert.match(res.headers.get("content-type") ?? "", /event-stream/)
    const reader = res.body.getReader()
    const first = await reader.read()
    const firstText = dec.decode(first.value)
    assert.match(firstText, /"reasoning_content":"先想"/, "首个 reasoning 分片必须在上游结束前到达")
    assert.ok(!firstText.includes("tool_calls"), "tool_calls 要等正文完整后再发")
    assert.ok(!firstText.includes('"content"'), "正文也会等工具调用标记解析完再发")
    releaseOnce()
    clearTimeout(safety)
    let rest = ""
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      rest += dec.decode(value, { stream: true })
    }
    rest += dec.decode()
    const values = sseValues(rest)
    const toolChunk = values.find((v) => Array.isArray(v.choices?.[0]?.delta?.tool_calls))
    assert.ok(toolChunk, "必须发出 tool_calls 增量")
    const toolCall = toolChunk.choices[0].delta.tool_calls[0]
    assert.equal(toolCall.function.name, "grep")
    assert.deepEqual(JSON.parse(toolCall.function.arguments), { pattern: "desktop-refresh-models", path: "." })
    const contentChunk = values.find((v) => typeof v.choices?.[0]?.delta?.content === "string")
    assert.equal(contentChunk.choices[0].delta.content, "已确认。")
    const finalChunk = values.find((v) => v.choices?.[0]?.finish_reason)
    assert.equal(finalChunk.choices[0].finish_reason, "tool_calls")
    assert.deepEqual(finalChunk.usage, { prompt_tokens: 100, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 80 } })
    assert.match(rest, /"content":"已确认。"/)
    assert.ok(!rest.includes("<tool_call"), "正文里不能漏出工具调用标记")
    assert.ok(rest.includes("data: [DONE]"))
  } finally {
    clearTimeout(safety)
    releaseOnce()
  }
})

test("transformBridgedResponse：SSE 帧跨网络 chunk 时仍能逐片解析", async () => {
  const enc = new TextEncoder()
  const dec = new TextDecoder()
  const raw = [
    sse({ id: "x", model: "m", created: 1, choices: [{ index: 0, delta: { reasoning_content: "想" }, finish_reason: null }] }),
    sse({ id: "x", model: "m", created: 1, choices: [{ index: 0, delta: { content: '答\n<tool_call>{"name":"get_weather","arguments":{"city":"北京"}}</tool_call>' }, finish_reason: "stop" }] }),
    "data: [DONE]\n\n",
  ].join("")
  const source = new ReadableStream({
    start(controller) {
      controller.enqueue(enc.encode(raw.slice(0, 11)))
      controller.enqueue(enc.encode(raw.slice(11, 57)))
      controller.enqueue(enc.encode(raw.slice(57)))
      controller.close()
    },
  })
  const res = await transformBridgedResponse(new Response(source, { status: 200, headers: { "content-type": "text/plain" } }), true, [TOOL])
  let text = ""
  const reader = res.body.getReader()
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    text += dec.decode(value, { stream: true })
  }
  text += dec.decode()
  const values = sseValues(text)
  const toolChunk = values.find((v) => Array.isArray(v.choices?.[0]?.delta?.tool_calls))
  assert.ok(toolChunk)
  const toolCall = toolChunk.choices[0].delta.tool_calls[0]
  assert.equal(toolCall.function.name, "get_weather")
  assert.deepEqual(JSON.parse(toolCall.function.arguments), { city: "北京" })
  assert.match(text, /"reasoning_content":"想"/)
  assert.match(text, /"content":"答"/)
  assert.ok(!text.includes("<tool_call"))
  assert.ok(text.includes("data: [DONE]"))
})

test("transformBridgedResponse：stream=true 但上游回 JSON 时也能还原", async () => {
  const json = {
    id: "x",
    model: "m",
    choices: [{
      index: 0,
      message: { role: "assistant", content: '已确认。\n\n<tool_call name="grep">\n<parameter name="pattern">x</parameter>\n<parameter name="path">.</parameter>' },
      finish_reason: "stop",
    }],
  }
  const res = await transformBridgedResponse(
    new Response(JSON.stringify(json), { status: 200, headers: { "content-type": "application/json" } }),
    true,
    TOOLS,
  )
  const text = await res.text()
  assert.match(text, /"tool_calls"/)
  assert.match(text, /"name":"grep"/)
  assert.match(text, /"content":"已确认。"/)
  assert.ok(!text.includes("<tool_call"))
  assert.ok(text.includes("data: [DONE]"))
})

const emptyReplySse = (reasoning = "先想一下") => [
  sse({ id: "x", model: "m", created: 1, choices: [{ index: 0, delta: { role: "assistant", reasoning_content: reasoning }, finish_reason: null }] }),
  sse({
    id: "x",
    model: "m",
    created: 1,
    choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    usage: { prompt_tokens: 100, completion_tokens: 20, reasoning_tokens: 20 },
  }),
  "data: [DONE]\n\n",
].join("")

const prematureLengthSse = ({ content = "", reasoning = "The", completion = 1 } = {}) => [
  sse({ id: "x", model: "m", created: 1, choices: [{ index: 0, delta: { role: "assistant", reasoning_content: reasoning }, finish_reason: null }] }),
  ...(content
    ? [sse({ id: "x", model: "m", created: 1, choices: [{ index: 0, delta: { content }, finish_reason: null }] })]
    : []),
  sse({
    id: "x",
    model: "m",
    created: 1,
    choices: [{ index: 0, delta: {}, finish_reason: "length" }],
    usage: { prompt_tokens: 350000, completion_tokens: completion, completion_tokens_details: { reasoning_tokens: completion } },
  }),
  "data: [DONE]\n\n",
].join("")

const answerSse = (content = "完成了") => [
  sse({ id: "x", model: "m", created: 1, choices: [{ index: 0, delta: { role: "assistant", reasoning_content: "再想一下" }, finish_reason: null }] }),
  sse({ id: "x", model: "m", created: 1, choices: [{ index: 0, delta: { content }, finish_reason: null }] }),
  sse({
    id: "x",
    model: "m",
    created: 1,
    choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    usage: { prompt_tokens: 100, completion_tokens: 7 },
  }),
  "data: [DONE]\n\n",
].join("")

function sseBody(raw) {
  const enc = new TextEncoder()
  return new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(enc.encode(raw))
      controller.close()
    },
  }), { status: 200, headers: { "content-type": "text/event-stream" } })
}

test("空回复重试：只有 reasoning、没有正文/工具调用时自动重发，并产出第二次的正文", async () => {
  let retries = 0
  const res = await transformBridgedResponse(
    sseBody(emptyReplySse()),
    true,
    TOOLS,
    async () => {
      retries += 1
      return sseBody(answerSse())
    },
  )
  const text = await res.text()
  const values = sseValues(text)
  assert.equal(retries, 1, "空回复应触发一次重问")
  assert.match(text, /"reasoning_content":"先想一下"/, "第一次的 reasoning 保留")
  assert.match(text, /"reasoning_content":"再想一下"/, "重问的 reasoning 接在后面")
  const contentChunk = values.find((v) => typeof v.choices?.[0]?.delta?.content === "string")
  assert.equal(contentChunk.choices[0].delta.content, "完成了")
  const finals = values.filter((v) => v.choices?.[0]?.finish_reason)
  assert.equal(finals.length, 1, "空回复那一次不能提前发 finish_reason")
  assert.equal(finals[0].choices[0].finish_reason, "stop")
  assert.equal((text.match(/data: \[DONE\]/g) ?? []).length, 1, "空回复那一次不能提前发 [DONE]")
})

test("空回复重试：重试用尽仍是空回复时按原样结束，不无限重问", async () => {
  let retries = 0
  const res = await transformBridgedResponse(
    sseBody(emptyReplySse()),
    true,
    TOOLS,
    async () => {
      retries += 1
      return sseBody(emptyReplySse(`重想${retries}`))
    },
  )
  const text = await res.text()
  const values = sseValues(text)
  assert.equal(retries, EMPTY_REPLY_RETRIES, "最多重问 EMPTY_REPLY_RETRIES 次")
  const finals = values.filter((v) => v.choices?.[0]?.finish_reason)
  assert.equal(finals.length, 1)
  assert.equal((text.match(/data: \[DONE\]/g) ?? []).length, 1)
})

test("空回复重试：正常正文回复一次成功，不触发重问", async () => {
  let retries = 0
  const res = await transformBridgedResponse(
    sseBody(answerSse("直接回答")),
    true,
    TOOLS,
    async () => {
      retries += 1
      return sseBody(answerSse("不该出现"))
    },
  )
  const text = await res.text()
  assert.equal(retries, 0)
  assert.match(text, /"content":"直接回答"/)
})

test("loader 端到端：上游回 reasoning-only 空回复时用同一请求重问并返回正常正文", async () => {
  const real = globalThis.fetch
  let fetchCalls = 0
  globalThis.fetch = async () => {
    fetchCalls += 1
    return sseBody(fetchCalls === 1 ? emptyReplySse() : answerSse("重试成功"))
  }
  try {
    const loader = await loaderHook({}, {})(async () => ({
      access: "mv_test_offline_only",
      uid: "0123456789abcdef0123456789abcdef",
      metadata: { openid: "fedcba9876543210fedcba9876543210", guid: "0".repeat(32), loginType: "1" },
    }))
    const res = await loader.fetch("https://yybadaccess.3g.qq.com/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "auto", stream: true, tools: [TOOL], messages: [{ role: "user", content: "你好" }] }),
    })
    assert.equal(res.status, 200)
    const text = await res.text()
    assert.equal(fetchCalls, 2, "一次空回复 + 一次重问")
    assert.match(text, /"content":"重试成功"/)
    assert.equal((text.match(/data: \[DONE\]/g) ?? []).length, 1)
  } finally {
    globalThis.fetch = real
  }
})


test("过早 length 截断重试：只出 1 个 reasoning token 就以 length 结束，自动重问并返回正文", async () => {
  let retries = 0
  const res = await transformBridgedResponse(
    sseBody(prematureLengthSse({ completion: 1 })),
    true,
    TOOLS,
    async () => {
      retries += 1
      return sseBody(answerSse())
    },
    32000,
  )
  const text = await res.text()
  const values = sseValues(text)
  assert.equal(retries, 1, "过早 length 应触发一次重问")
  assert.match(text, /"reasoning_content":"The"/, "第一次的 reasoning 保留")
  const contentChunk = values.find((v) => typeof v.choices?.[0]?.delta?.content === "string")
  assert.equal(contentChunk.choices[0].delta.content, "完成了")
  const finals = values.filter((v) => v.choices?.[0]?.finish_reason)
  assert.equal(finals.length, 1, "过早 length 那次不能提前发 finish_reason")
  assert.equal(finals[0].choices[0].finish_reason, "stop")
  assert.equal((text.match(/data: \[DONE\]/g) ?? []).length, 1)
})

test("过早 length 截断重试：有正文但 completion 远小于 max_tokens 时丢弃截断正文并重问", async () => {
  let retries = 0
  const res = await transformBridgedResponse(
    sseBody(prematureLengthSse({ content: "我先跑一下", reasoning: "思考", completion: 3199 })),
    true,
    TOOLS,
    async () => {
      retries += 1
      return sseBody(answerSse("完整回答"))
    },
    32000,
  )
  const text = await res.text()
  const values = sseValues(text)
  assert.equal(retries, PREMATURE_LENGTH_RETRIES)
  const contentChunk = values.find((v) => typeof v.choices?.[0]?.delta?.content === "string")
  assert.equal(contentChunk.choices[0].delta.content, "完整回答")
  assert.ok(!text.includes("我先跑一下"), "截断那次的正文不应下发给客户端")
  const finals = values.filter((v) => v.choices?.[0]?.finish_reason)
  assert.equal(finals.length, 1)
  assert.equal(finals[0].choices[0].finish_reason, "stop")
})

test("真正用满 max_tokens 的 length 截断不重问", async () => {
  let retries = 0
  const res = await transformBridgedResponse(
    sseBody(prematureLengthSse({ reasoning: "想了很久", completion: 32000 })),
    true,
    TOOLS,
    async () => {
      retries += 1
      return sseBody(answerSse("不该出现"))
    },
    32000,
  )
  const text = await res.text()
  const values = sseValues(text)
  assert.equal(retries, 0, "completion 贴近 max_tokens 时是真正的输出上限，不重问")
  const finals = values.filter((v) => v.choices?.[0]?.finish_reason)
  assert.equal(finals.length, 1)
  assert.equal(finals[0].choices[0].finish_reason, "length")
  assert.equal((text.match(/data: \[DONE\]/g) ?? []).length, 1)
})

test("loader 端到端：上游过早 length 截断时用同一请求重问并返回正常正文", async () => {
  const real = globalThis.fetch
  let fetchCalls = 0
  globalThis.fetch = async () => {
    fetchCalls += 1
    return sseBody(fetchCalls === 1 ? prematureLengthSse({ completion: 1 }) : answerSse("重试成功"))
  }
  try {
    const loader = await loaderHook({}, {})(async () => ({
      access: "mv_test_offline_only",
      uid: "0123456789abcdef0123456789abcdef",
      metadata: { openid: "fedcba9876543210fedcba9876543210", guid: "0".repeat(32), loginType: "1" },
    }))
    const res = await loader.fetch("https://yybadaccess.3g.qq.com/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "auto", stream: true, max_completion_tokens: 32000, tools: [TOOL], messages: [{ role: "user", content: "你好" }] }),
    })
    assert.equal(res.status, 200)
    const text = await res.text()
    assert.equal(fetchCalls, 2, "一次过早 length + 一次重问")
    assert.match(text, /"content":"重试成功"/)
    assert.equal((text.match(/data: \[DONE\]/g) ?? []).length, 1)
  } finally {
    globalThis.fetch = real
  }
})
