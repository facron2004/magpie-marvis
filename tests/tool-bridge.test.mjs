// tests/tool-bridge.test.mjs —— 2027-01-01 起上游拒绝任何非空 tools；
// loader 把工具定义+协议写进最后一条 user（文本桥接），并把 <tool_call> 还原成 tool_calls。

process.env.MARVIS_QIMEI36_ONLINE = "0"
process.env.MARVIS_COOLDOWN_DISABLE = "1"

import test from "node:test"
import assert from "node:assert/strict"

import { prepareToolsBridge, parseBridgedToolCalls, rebuildBridgedSse, buildToolBridgePrompt } from "../src/marvis/tool-bridge.mjs"
import { loaderHook } from "../src/hooks/loader.mjs"

const TOOL = { type: "function", function: { name: "get_weather", description: "看天气", parameters: { type: "object", properties: { city: { type: "string" } } } } }

test("协议文本包含工具名、描述、参数 schema 与 <tool_call> 格式", () => {
  const prompt = buildToolBridgePrompt([TOOL])
  assert.ok(prompt.includes("get_weather"))
  assert.ok(prompt.includes("看天气"))
  assert.ok(prompt.includes("<tool_call>"))
  assert.ok(prompt.includes("参数"))
})

test("prepareToolsBridge：删 tools 字段，工具协议注入最后一条 user，历史 tool_calls/tool 摊平", () => {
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
  const assistant = json.messages.find((m) => m.role === "assistant")
  assert.ok(assistant.content.includes("<tool_call>"))
  assert.ok(assistant.content.includes("get_weather"))
  assert.equal(assistant.tool_calls, undefined)
  const lastUser = [...json.messages].reverse().find((m) => m.role === "user")
  assert.ok(lastUser.content.includes("【工具调用协议】"))
  assert.ok(lastUser.content.includes("晴 25 度"))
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
  const sse = [
    'data: {"id":"x","model":"main-auto","created":1,"choices":[{"index":0,"delta":{"role":"assistant","content":"<tool_call>{\\"name\\":\\"get_weather\\",\\"arguments\\":{\\"city\\":\\"北京\\"}}</tool_call>"},"finish_reason":"stop"}]}',
    '',
    'data: [DONE]',
    '',
  ].join('\n')
  globalThis.fetch = async () => new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } })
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
