// tests/tool-bridge-stability.test.mjs —— 0.3.19 工具桥接与上游稳定性回归锁
//
// 夹具全部来自 2027-01-02 0.3.18 上线后的真实 DSH 会话与真实上游录制：
//   · 567 次工具调用中 209 次（37%）arguments 变成 {"arguments":...} 导致 invalid arguments；
//   · 种子是 DSML <parameter name="arguments" string="false">{...}</parameter>；
//   · DSML <calls> 内多个 <invoke> 被坍缩成 1 个调用、参数跨工具串台；
//   · 正文漏出模型仿造 [Tool Result: x] 写的 [Tool Call: x]\n{...}；
//   · 账号级临时限流时连 "hi" 都返回 403 {"code":4100406,"msg":"非法请求"}，被误报为 content_filtered。

import test from "node:test"
import assert from "node:assert/strict"

import {
  withOfficialBridge,
  extractBridgedToolCalls,
  unwrapBridgedResponse,
} from "../src/marvis/tool-bridge.mjs"
import { loaderHook } from "../src/hooks/loader.mjs"

const CHAT_URL = "https://yybadaccess.3g.qq.com/v1/chat/completions"
const AUTH = Object.freeze({
  access: "mv_test_stability",
  uid: "a".repeat(32),
  metadata: { openid: "b".repeat(32), guid: "0".repeat(32), loginType: "2" },
})

const TOOLS = [
  { type: "function", function: { name: "pwsh", description: "run", parameters: { type: "object", properties: { command: { type: "string" }, description: { type: "string" } }, required: ["command"] } } },
  { type: "function", function: { name: "read", description: "read", parameters: { type: "object", properties: { file_path: { type: "string" }, offset: { type: "integer" }, limit: { type: "integer" } }, required: ["file_path"] } } },
  { type: "function", function: { name: "grep", description: "grep", parameters: { type: "object", properties: { pattern: { type: "string" }, path: { type: "string" }, include: { type: "string" } }, required: ["pattern"] } } },
  { type: "function", function: { name: "edit", description: "edit", parameters: { type: "object", properties: { file_path: { type: "string" }, old_string: { type: "string" }, new_string: { type: "string" } }, required: ["file_path", "old_string", "new_string"] } } },
]
const ALLOWED = new Set(TOOLS.map((t) => t.function.name))

function sseResponse(lines) {
  const encoder = new TextEncoder()
  const stream = new ReadableStream({
    start(controller) {
      for (const line of lines) controller.enqueue(encoder.encode(line))
      controller.close()
    },
  })
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8" } })
}

function sseChunk(delta, finishReason = null, extra = {}) {
  return `data: ${JSON.stringify({
    id: "s1",
    object: "chat.completion.chunk",
    model: "deepseek-v4-flash-official",
    choices: [{ index: 0, delta, finish_reason: finishReason }],
    ...extra,
  })}\n\n`
}

function sseForText(text) {
  return sseResponse([
    sseChunk({ role: "assistant" }),
    sseChunk({ content: text }),
    sseChunk({}, "stop"),
    sseChunk({}, null, { usage: { prompt_tokens: 100, completion_tokens: 40, total_tokens: 140 } }),
    "data: [DONE]\n\n",
  ])
}

function sseDatas(text) {
  return text
    .split("\n")
    .filter((l) => l.startsWith("data: ") && l !== "data: [DONE]")
    .map((l) => JSON.parse(l.slice(6)))
}

function collectSseCalls(text) {
  const byIndex = new Map()
  for (const d of sseDatas(text)) {
    for (const tc of d.choices?.[0]?.delta?.tool_calls ?? []) {
      const idx = tc.index ?? 0
      const cur = byIndex.get(idx) || { name: "", arguments: "" }
      if (tc.function?.name) cur.name += tc.function.name
      if (tc.function?.arguments) cur.arguments += tc.function.arguments
      byIndex.set(idx, cur)
    }
  }
  return [...byIndex.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v)
}

function collectSseContent(text) {
  return sseDatas(text).map((d) => d.choices?.[0]?.delta?.content ?? "").join("")
}

function stubFetch(handler) {
  const calls = []
  const real = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    calls.push({ url: String(input), init: init ?? {} })
    return handler(input, init ?? {}, calls.length)
  }
  return {
    calls,
    restore() {
      globalThis.fetch = real
    },
  }
}

// ── 1. DSML 多 invoke 不得坍缩、参数不得串台（真实回放原文） ─────────────

test("真实样本：DSML calls 内 read + pwsh 两个 invoke 还原为两个独立调用，参数不合并", async () => {
  const raw = [
    "",
    "<｜｜DSML｜｜ calls>",
    '<｜｜DSML｜｜ invoke name="read">',
    '<｜｜DSML｜｜ parameter name="file_path" string="true">E:\\tools\\magpie-marvis\\src\\marvis\\tool-bridge.mjs</｜｜DSML｜｜ parameter>',
    '<｜｜DSML｜｜ parameter name="offset" string="false">1270</｜｜DSML｜｜ parameter>',
    '<｜｜DSML｜｜ parameter name="limit" string="false">31</｜｜DSML｜｜ parameter>',
    "</｜｜DSML｜｜ invoke>",
    '<｜｜DSML｜｜ invoke name="pwsh">',
    '<｜｜DSML｜｜ parameter name="command" string="true">cd E:\\tools\\magpie-marvis; Get-ChildItem</｜｜DSML｜｜ parameter>',
    '<｜｜DSML｜｜ parameter name="description" string="true">Locate files</｜｜DSML｜｜ parameter>',
    "</｜｜DSML｜｜ invoke>",
    "</｜｜DSML｜｜ calls>",
  ].join("\n")
  const out = await unwrapBridgedResponse(sseForText(raw), ALLOWED, { tools: TOOLS }).text()
  const calls = collectSseCalls(out)
  assert.equal(calls.length, 2, `必须还原 2 个调用，实际 ${calls.length}：${JSON.stringify(calls)}`)
  assert.deepEqual(calls.map((c) => c.name), ["read", "pwsh"])
  assert.deepEqual(JSON.parse(calls[0].arguments), {
    file_path: "E:\\tools\\magpie-marvis\\src\\marvis\\tool-bridge.mjs",
    offset: 1270,
    limit: 31,
  })
  assert.deepEqual(JSON.parse(calls[1].arguments), {
    command: "cd E:\\tools\\magpie-marvis; Get-ChildItem",
    description: "Locate files",
  })
  assert.equal(collectSseContent(out), "")
})

test("真实样本 5：4 个混合 invoke（read/read/grep/read）全部按原顺序独立还原", () => {
  const raw = [
    "<｜｜DSML｜｜ calls>",
    '<｜｜DSML｜｜ invoke name="read"><｜｜DSML｜｜ parameter name="file_path" string="true">a.ts</｜｜DSML｜｜ parameter></｜｜DSML｜｜ invoke>',
    '<｜｜DSML｜｜ invoke name="read"><｜｜DSML｜｜ parameter name="file_path" string="true">b.css</｜｜DSML｜｜ parameter></｜｜DSML｜｜ invoke>',
    '<｜｜DSML｜｜ invoke name="grep"><｜｜DSML｜｜ parameter name="pattern" string="true">--z-</｜｜DSML｜｜ parameter><｜｜DSML｜｜ parameter name="path" string="true">styles</｜｜DSML｜｜ parameter><｜｜DSML｜｜ parameter name="include" string="true">*.css</｜｜DSML｜｜ parameter></｜｜DSML｜｜ invoke>',
    '<｜｜DSML｜｜ invoke name="read"><｜｜DSML｜｜ parameter name="file_path" string="true">c.test.ts</｜｜DSML｜｜ parameter><｜｜DSML｜｜ parameter name="offset" string="false">200</｜｜DSML｜｜ parameter></｜｜DSML｜｜ invoke>',
    "</｜｜DSML｜｜ calls>",
  ].join("\n")
  const r = extractBridgedToolCalls(raw, ALLOWED, { tools: TOOLS })
  assert.equal(r.content, "")
  assert.deepEqual(r.toolCalls.map((c) => c.function.name), ["read", "read", "grep", "read"])
  assert.deepEqual(JSON.parse(r.toolCalls[0].function.arguments), { file_path: "a.ts" })
  assert.deepEqual(JSON.parse(r.toolCalls[2].function.arguments), { pattern: "--z-", path: "styles", include: "*.css" })
  assert.deepEqual(JSON.parse(r.toolCalls[3].function.arguments), { file_path: "c.test.ts", offset: 200 })
})

// ── 2. <parameter name="arguments"> 包装解包（37% invalid arguments 的根因） ──

test("真实样本 6：DSML <parameter name=\"arguments\" string=\"false\"> 与字符串形态都解成平铺参数", () => {
  const objWrap = '<｜｜DSML｜｜ invoke name="pwsh"><｜｜DSML｜｜ parameter name="arguments" string="false">{"description":"Read PR chip tests","command":"Get-Content tests/a.ts"}</｜｜DSML｜｜ parameter></｜｜DSML｜｜ invoke>'
  const strWrap = '<｜｜DSML｜｜ invoke name="pwsh"><｜｜DSML｜｜ parameter name="arguments" string="true">{"command":"Get-ChildItem"}</｜｜DSML｜｜ parameter></｜｜DSML｜｜ invoke>'
  for (const raw of [objWrap, strWrap]) {
    const r = extractBridgedToolCalls(raw, ALLOWED, { tools: TOOLS })
    assert.equal(r.toolCalls.length, 1)
    assert.equal(r.toolCalls[0].function.name, "pwsh")
    const args = JSON.parse(r.toolCalls[0].function.arguments)
    assert.equal(typeof args.command, "string")
    assert.equal(args.arguments, undefined)
  }
})

test("JSON tool_call 里 arguments 多套了一层（对象或二次字符串化）也解平", () => {
  const raw =
    '<tool_call>{"name":"pwsh","arguments":{"arguments":{"command":"echo hi"}}}</tool_call>' +
    '<tool_call>{"name":"edit","arguments":"{\\"arguments\\":\\"{\\\\\\"file_path\\\\\\":\\\\\\"a.txt\\\\\\"}\\"}"}</tool_call>'
  const r = extractBridgedToolCalls(raw, ALLOWED, { tools: TOOLS })
  assert.equal(r.toolCalls.length, 2)
  assert.deepEqual(JSON.parse(r.toolCalls[0].function.arguments), { command: "echo hi" })
  assert.deepEqual(JSON.parse(r.toolCalls[1].function.arguments), { file_path: "a.txt" })
})

test("工具 schema 真正声明了 arguments 参数时不错误解包它", () => {
  const dispatchTools = [
    { type: "function", function: { name: "dispatch", parameters: { type: "object", properties: { arguments: { type: "object" } }, required: ["arguments"] } } },
  ]
  const r = extractBridgedToolCalls('<tool_call name="dispatch">{"arguments":{"x":1}}</tool_call>', new Set(["dispatch"]), { tools: dispatchTools })
  assert.equal(r.toolCalls.length, 1)
  assert.deepEqual(JSON.parse(r.toolCalls[0].function.arguments), { arguments: { x: 1 } })
})

// ── 3. [Tool Call: name] 与原生 tool_calls 合并去重（16:48:25 真实消息） ──────

test("真实 16:48:25 消息：[Tool Call: edit] 正文与原生重复调用合并去重、参数解包、正文零泄漏", async () => {
  const flat = {
    file_path: "E:\\Program\\Pi Desktop\\src\\renderer\\src\\lib\\open-link.ts",
    old_string: "export function openResolvedUrl(value: string): void {}",
    new_string: "export function openUrlInApp(value: string): void {}\n\nexport function openResolvedUrl(value: string): void {}",
  }
  const text = `[Tool Call: edit]\n${JSON.stringify(flat)}`
  const nativeArgs = JSON.stringify({ arguments: flat })
  const sse =
    sseChunk({ role: "assistant" }) +
    sseChunk({ content: text }) +
    sseChunk({ tool_calls: [{ index: 0, id: "call_04bd", type: "function", function: { name: "edit", arguments: nativeArgs } }] }) +
    sseChunk({}, "tool_calls") +
    "data: [DONE]\n\n"
  const out = await unwrapBridgedResponse(sseResponse([sse]), ALLOWED, { tools: TOOLS }).text()
  const calls = collectSseCalls(out)
  assert.equal(calls.length, 1, `同一 edit 调用不得重复发出：${JSON.stringify(calls)}`)
  assert.equal(calls[0].name, "edit")
  assert.deepEqual(JSON.parse(calls[0].arguments), flat)
  assert.equal(collectSseContent(out), "")
  assert.ok(sseDatas(out).some((d) => d.choices?.[0]?.finish_reason === "tool_calls"))
})

test("正文单独出现 [Tool Call: pwsh] + JSON（或 ```json 围栏）也还原为 tool_calls", () => {
  const r1 = extractBridgedToolCalls('我先跑一下测试。\n[Tool Call: pwsh]\n{"command":"npm test","description":"Run tests"}', ALLOWED, { tools: TOOLS })
  assert.equal(r1.toolCalls.length, 1)
  assert.deepEqual(JSON.parse(r1.toolCalls[0].function.arguments), { command: "npm test", description: "Run tests" })
  assert.equal(r1.content, "我先跑一下测试。")

  const r2 = extractBridgedToolCalls('[tool call: read]\n```json\n{"file_path":"a.txt"}\n```', ALLOWED, { tools: TOOLS })
  assert.equal(r2.toolCalls.length, 1)
  assert.deepEqual(JSON.parse(r2.toolCalls[0].function.arguments), { file_path: "a.txt" })
  assert.equal(r2.content, "")
})

test("原生 tool_calls 自身的 arguments 参数也被解包/去字符串化（上游直出原生调用时同样安全）", async () => {
  const sse =
    sseChunk({ role: "assistant" }) +
    sseChunk({ tool_calls: [{ index: 0, id: "n1", type: "function", function: { name: "pwsh", arguments: '{"arguments":"{\\"command\\":\\"pwd\\"}"}' } }] }) +
    sseChunk({}, "tool_calls") +
    "data: [DONE]\n\n"
  const out = await unwrapBridgedResponse(sseResponse([sse]), ALLOWED, { tools: TOOLS }).text()
  const calls = collectSseCalls(out)
  assert.equal(calls.length, 1)
  assert.deepEqual(JSON.parse(calls[0].arguments), { command: "pwd" })
})

// ── 4. 工具名前缀/大小写、Windows 反斜杠与坏 JSON 修复 ──────────────────

test("工具名 functions.pwsh 前缀与大小写偏差（Pwsh）在白名单内唯一命中时归一到声明名", () => {
  const r = extractBridgedToolCalls(
    '<tool_call>{"name":"functions.pwsh","arguments":{"command":"ls"}}</tool_call><tool_call name="Pwsh">{"command":"pwd"}</tool_call>',
    ALLOWED,
    { tools: TOOLS },
  )
  assert.equal(r.toolCalls.length, 2)
  assert.deepEqual(r.toolCalls.map((c) => c.function.name), ["pwsh", "pwsh"])
})

test("Windows 路径未转义反斜杠（\\P、\\U）+ 尾逗号导致的非法 JSON 自动修复还原", () => {
  const raw = '<tool_call>{"name":"read","arguments":{"file_path":"E:\\Program Files\\Users\\a.txt",}}</tool_call>'
  const r = extractBridgedToolCalls(raw, ALLOWED, { tools: TOOLS })
  assert.equal(r.toolCalls.length, 1)
  assert.equal(JSON.parse(r.toolCalls[0].function.arguments).file_path, "E:\\Program Files\\Users\\a.txt")
  assert.equal(r.content, "")
})

// ── 5. 未解析工具块重问与兜底清理（loader 启用 cleanMalformedToolText） ─────

test("正文残留无法解析的结构化工具块时自动重问一次，避免把坏块传给用户", async () => {
  let attempts = 0
  const first = sseForText('我来执行。\n<tool_call>{"name":"pwsh","arguments":{"command":')
  const second = sseForText('<tool_call>{"name":"pwsh","arguments":{"command":"Get-Date"}}</tool_call>')
  const out = await unwrapBridgedResponse(first, ALLOWED, {
    tools: TOOLS,
    cleanMalformedToolText: true,
    retryDelayMs: 0,
    retry: async () => {
      attempts += 1
      return second
    },
  }).text()
  assert.equal(attempts, 1, "应触发一次坏块重问")
  const calls = collectSseCalls(out)
  assert.equal(calls.length, 1)
  assert.deepEqual(JSON.parse(calls[0].arguments), { command: "Get-Date" })
  assert.equal(collectSseContent(out).includes("<tool_call"), false)
  assert.equal((out.match(/data: \[DONE\]/g) ?? []).length, 1)
})

test("重问后仍是坏工具块且开启 cleanMalformedToolText：绝不把 <tool_call> 原文吐给用户", async () => {
  const bad = '<tool_call>{"name":"pwsh","arguments":{"command":"unclosed}}'
  const out = await unwrapBridgedResponse(sseForText(bad), ALLOWED, {
    tools: TOOLS,
    cleanMalformedToolText: true,
    malformedToolRetries: 0,
  }).text()
  const content = collectSseContent(out)
  assert.equal(/<\/?tool_call/i.test(content), false, `正文不得残留 tool_call 标签：${content}`)
  assert.equal(/<\/?tool_call/i.test(out), false, "整个 SSE 输出（除协议名外）不残留原始标签正文")
  assert.ok(content.trim().length > 0, "兜底应有可读提示而不是空回复触发宿主 empty reply 连锁重试")
})

// ── 6. 出站历史去污染：已落盘的坏参数不再继续教坏模型 ─────────────────────

test("withOfficialBridge 摊平历史 tool_calls 时清理旧会话里已存在的 arguments 套娃", () => {
  const r = withOfficialBridge(
    {
      model: "deepseek-v4-flash-official",
      messages: [
        { role: "user", content: "run ls" },
        {
          role: "assistant",
          content: "",
          tool_calls: [
            { id: "t1", type: "function", function: { name: "pwsh", arguments: '{"arguments":{"command":"ls"}}' } },
            { id: "t2", type: "function", function: { name: "pwsh", arguments: '{"arguments":"{\\"command\\":\\"pwd\\"}"}' } },
          ],
        },
        { role: "tool", tool_call_id: "t1", content: "ok" },
        { role: "tool", tool_call_id: "t2", content: "ok" },
        { role: "user", content: "再来一次" },
      ],
      tools: TOOLS,
    },
    { officialPrefix: "Hello" },
  )
  const allText = r.json.messages.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content))).join("\n")
  assert.equal(allText.includes('"arguments":{"arguments":'), false, "历史 prompt 不得再包含 arguments 套娃")
  assert.match(allText, /<tool_call>\{"name":"pwsh","arguments":\{"command":"ls"\}\}<\/tool_call>/)
  assert.match(allText, /<tool_call>\{"name":"pwsh","arguments":\{"command":"pwd"\}\}<\/tool_call>/)
})

test("loader 把工具 schema 传给响应桥接并开启正文防泄漏清理（端到端 DSML 多 invoke）", async () => {
  const dsml =
    '<｜｜DSML｜｜ calls>' +
    '<｜｜DSML｜｜ invoke name="pwsh"><｜｜DSML｜｜ parameter name="arguments" string="false">{"command":"echo 1"}</｜｜DSML｜｜ parameter></｜｜DSML｜｜ invoke>' +
    '<｜｜DSML｜｜ invoke name="read"><｜｜DSML｜｜ parameter name="file_path" string="true">a.txt</｜｜DSML｜｜ parameter><｜｜DSML｜｜ parameter name="limit" string="false">10</｜｜DSML｜｜ parameter></｜｜DSML｜｜ invoke>' +
    "</｜｜DSML｜｜ calls>"
  const s = stubFetch(() => sseForText(dsml))
  try {
    const loader = await loaderHook({})(async () => AUTH)
    const res = await loader.fetch(CHAT_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "deepseek-v4-flash-official", stream: true, messages: [{ role: "user", content: "做两件事" }], tools: TOOLS }),
    })
    assert.equal(res.status, 200)
    const out = await res.text()
    const calls = collectSseCalls(out)
    assert.equal(calls.length, 2, `loader 端到端应返回 2 个调用：${JSON.stringify(calls)}`)
    assert.deepEqual(JSON.parse(calls[0].arguments), { command: "echo 1" })
    assert.deepEqual(JSON.parse(calls[1].arguments), { file_path: "a.txt", limit: 10 })
    assert.equal(collectSseContent(out), "")
  } finally {
    s.restore()
  }
})

// ── 7. loader 反代稳定性：4100406 限流退避 + 429 映射 + 网络重试 ─────────────

const fastLoaderOptions = { sleep: async () => {} }

function jsonResp(status, obj) {
  return new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } })
}

function noStreamBody(text = "pong") {
  return jsonResp(200, {
    id: "ok1",
    object: "chat.completion",
    choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
  })
}

test("4100406 默认立即回 429 + Retry-After:5（插件内只出网 1 次，不与 Magpie rateRetries 叠乘成 62s/9 次）", async () => {
  const s = stubFetch(() => jsonResp(403, { code: 4100406, msg: "非法请求" }))
  try {
    const loader = await loaderHook({}, fastLoaderOptions)(async () => AUTH)
    const res = await loader.fetch(CHAT_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "deepseek-v4-flash-official", stream: false, messages: [{ role: "user", content: "hi" }] }),
    })
    assert.equal(res.status, 429)
    assert.equal(res.headers.get("retry-after"), "5")
    assert.equal(s.calls.length, 1, "默认插件内不睡眠重试，交给 Magpie 按 Retry-After 间隔重试/换号")
    assert.equal((await res.json()).error.code, "rate_limit_exceeded")
  } finally {
    s.restore()
  }
})

test("显式配置 rateLimitRetryDelaysMs 时插件内退避重试一次即恢复 200", async () => {
  const s = stubFetch((_u, _init, n) => (n < 2 ? jsonResp(403, { code: 4100406, msg: "非法请求" }) : noStreamBody("恢复成功")))
  try {
    const loader = await loaderHook({}, { ...fastLoaderOptions, rateLimitRetryDelaysMs: [10] })(async () => AUTH)
    const res = await loader.fetch(CHAT_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "deepseek-v4-flash-official", stream: false, messages: [{ role: "user", content: "hi" }] }),
    })
    assert.equal(res.status, 200)
    assert.equal(s.calls.length, 2)
    assert.equal(JSON.parse(s.calls[0].init.body).messages[0].content, "Hello")
  } finally {
    s.restore()
  }
})

test("持续 4100406（账号级限流冷却）：返回 429 rate_limit_error + Retry-After，不误判额度耗尽或内容审查", async () => {
  const s = stubFetch(() => jsonResp(403, { code: 4100406, msg: "非法请求" }))
  try {
    const loader = await loaderHook({}, fastLoaderOptions)(async () => AUTH)
    const res = await loader.fetch(CHAT_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "deepseek-v4-flash-official", stream: true, messages: [{ role: "user", content: "hi" }] }),
    })
    assert.equal(res.status, 429)
    assert.ok(Number(res.headers.get("retry-after")) >= 1, "必须带 Retry-After 秒数")
    const body = await res.json()
    assert.equal(body.error.type, "rate_limit_error")
    assert.equal(body.error.code, "rate_limit_exceeded")
    const raw = JSON.stringify(body)
    assert.equal(/content_filtered|内容拦截|quota|额度|用量|上限/i.test(raw), false, `429 文案不得触发 Magpie failQuota/content_filtered：${raw}`)
    assert.match(body.error.message, /rate limit|频率|限流/i)
  } finally {
    s.restore()
  }
})

test("真 permission_error 403 仍走 403 content_filtered 且不在 4100406 重试里放大", async () => {
  const s = stubFetch(() => jsonResp(403, { code: 403, msg: "非法请求", type: "permission_error" }))
  try {
    const loader = await loaderHook({}, fastLoaderOptions)(async () => AUTH)
    const res = await loader.fetch(CHAT_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "deepseek-v4-flash-official", stream: false, messages: [{ role: "user", content: "hi" }] }),
    })
    assert.equal(res.status, 403)
    assert.equal(s.calls.length, 1, "permission_error 不做 4100406 退避重试")
    assert.equal((await res.json()).error.code, "content_filtered")
  } finally {
    s.restore()
  }
})

test("ECONNRESET 连接被重置：出网层自动换新 uskey 重试一次即恢复 200", async () => {
  const s = stubFetch((_u, _init, n) => {
    if (n === 1) {
      const err = new TypeError("fetch failed")
      err.cause = Object.assign(new Error("The socket connection was closed unexpectedly"), { code: "UND_ERR_SOCKET" })
      throw err
    }
    return noStreamBody("重连成功")
  })
  try {
    const loader = await loaderHook({}, fastLoaderOptions)(async () => AUTH)
    const res = await loader.fetch(CHAT_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "deepseek-v4-flash-official", stream: false, messages: [{ role: "user", content: "hi" }] }),
    })
    assert.equal(res.status, 200)
    assert.equal(s.calls.length, 2)
  } finally {
    s.restore()
  }
})

test("ECONNRESET 持续发生时只做 1 次快重试（共 2 次出网）后回 503，不与外层叠乘", async () => {
  const s = stubFetch(() => {
    throw new Error("ECONNRESET: The socket connection was closed unexpectedly")
  })
  try {
    const loader = await loaderHook({}, fastLoaderOptions)(async () => AUTH)
    const res = await loader.fetch(CHAT_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "deepseek-v4-flash-official", stream: false, messages: [{ role: "user", content: "hi" }] }),
    })
    assert.equal(res.status, 503)
    assert.equal(s.calls.length, 2, `默认 1 次原始 + 1 次快重试 = 2 次出网，实际 ${s.calls.length} 次`)
    assert.equal((await res.json()).error.code, "upstream_unreachable")
  } finally {
    s.restore()
  }
})
