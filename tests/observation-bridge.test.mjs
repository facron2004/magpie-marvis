// tests/observation-bridge.test.mjs —— Observation(read_file) 模板桥接与防二次解析回归锁
//
// 背景：2027-01-02 18:40 起上游灰度收紧（20:00 全量，社区 issue zhuweiyou#62 三个账号同时复现），
// system="Hello" / 旧官方全量前缀全部 403/4100406，仅逐字 3129 字的官方 Observation read_file 模板放行；
// 末条 user 末尾需带「下游 Agent 任务执行者」身份续写，否则弱槽可能回 {should_compress, refined_observation}。

import test from "node:test"
import assert from "node:assert/strict"

import {
  withOfficialBridge,
  extractBridgedToolCalls,
  unwrapBridgedResponse,
} from "../src/marvis/tool-bridge.mjs"
import { OBSERVATION_READ_FILE_SYSTEM, OBSERVATION_ROLE_PROMPT } from "../src/marvis/observation-template.mjs"
import { loaderHook } from "../src/hooks/loader.mjs"

const CHAT_URL = "https://yybadaccess.3g.qq.com/v1/chat/completions"
const AUTH = Object.freeze({
  access: "mv_test_obs",
  uid: "c".repeat(32),
  metadata: { openid: "d".repeat(32), guid: "0".repeat(32), loginType: "2" },
})

const TOOLS = [
  { type: "function", function: { name: "run_cmd", description: "run", parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } } },
  { type: "function", function: { name: "read_doc", description: "read", parameters: { type: "object", properties: { file_path: { type: "string" }, limit: { type: "integer" } }, required: ["file_path"] } } },
]
const ALLOWED = new Set(["run_cmd", "read_doc"])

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
    id: "o1",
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
    sseChunk({}, null, { usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } }),
    "data: [DONE]\n\n",
  ])
}

function sseDatas(text) {
  return text
    .split("\n")
    .filter((l) => l.startsWith("data: ") && l !== "data: [DONE]")
    .map((l) => JSON.parse(l.slice(6)))
}

function collectSse(text) {
  let content = "", finish = null, doneCount = (text.match(/data: \[DONE\]/g) || []).length, finishCount = 0
  const calls = []
  for (const d of sseDatas(text)) {
    const ch = d.choices?.[0]
    if (!ch) continue
    if (ch.delta?.content) content += ch.delta.content
    if (ch.finish_reason) {
      finish = ch.finish_reason
      finishCount += 1
    }
    for (const tc of ch.delta?.tool_calls || []) {
      if (tc.function?.name) calls.push({ name: tc.function.name, args: tc.function.arguments || "" })
      else if (calls.length) calls[calls.length - 1].args += tc.function?.arguments || ""
    }
  }
  return { content, finish, doneCount, finishCount, calls }
}

// ── 1. 请求侧 Observation 布局 ────────────────────────────────────────────

test("模板原文精确 3129 字；Observation 布局：模板逐字进 system、目录与调用方 system 进稳定首条 user、续写进末条 user 末尾", () => {
  assert.equal(OBSERVATION_READ_FILE_SYSTEM.length, 3129)
  const r = withOfficialBridge(
    {
      model: "deepseek-v4-flash-official",
      stream: true,
      stream_options: { include_usage: true },
      messages: [
        { role: "system", content: "Caller system rule" },
        { role: "user", content: "First ask" },
        { role: "assistant", content: "Reply" },
        { role: "user", content: "Latest ask" },
      ],
      tools: TOOLS,
    },
    { observation: true },
  )
  assert.equal(r.bridgedTools, true)
  const msgs = r.json.messages
  assert.equal(msgs[0].role, "system")
  assert.equal(msgs[0].content, OBSERVATION_READ_FILE_SYSTEM, "system 必须逐字等于 3129 字模板，不混入任何调用方文本")
  assert.equal("tools" in r.json, false)
  assert.deepEqual(r.json.stream_options, { include_usage: true })
  assert.match(msgs[1].content, /\[System Instructions\]\nCaller system rule\n\[\/System Instructions\]/)
  assert.match(msgs[1].content, /\[Tool Definitions\]/)
  assert.ok(msgs[1].content.includes("run_cmd") && msgs[1].content.includes("read_doc"))
  assert.ok(msgs[msgs.length - 1].content.endsWith(OBSERVATION_ROLE_PROMPT), "身份续写必须在最后一条 user 末尾")
  assert.equal(msgs[msgs.length - 1].content.startsWith("Latest ask"), true)
})

test("无工具轮次同样追加身份续写（防止纯聊天被当成压缩器任务），但不注入工具目录", () => {
  const r = withOfficialBridge(
    { model: "main-auto", messages: [{ role: "user", content: "1+1=?" }] },
    { observation: true },
  )
  assert.equal(r.bridgedTools, false)
  assert.equal(r.json.messages.length, 2)
  assert.equal(r.json.messages[0].content, OBSERVATION_READ_FILE_SYSTEM)
  assert.ok(r.json.messages[1].content.startsWith("1+1=?"))
  assert.ok(r.json.messages[1].content.endsWith(OBSERVATION_ROLE_PROMPT))
  assert.equal(r.json.messages[1].content.includes("[Tool Definitions]"), false)
})

// ── 2. 解析增强：<toolcall>、严格裸参数 JSON ─────────────────────────────

test("<toolcall>（少下划线变体）与 </toolcall> 闭标签能还原且不残留", async () => {
  const r = extractBridgedToolCalls('<toolcall>{"name":"run_cmd","arguments":{"command":"ls"}}</toolcall>', ALLOWED, { tools: TOOLS })
  assert.equal(r.toolCalls.length, 1)
  assert.equal(r.toolCalls[0].function.name, "run_cmd")
  assert.deepEqual(JSON.parse(r.toolCalls[0].function.arguments), { command: "ls" })
  assert.equal(r.content, "")
})

test("严格裸参数 JSON：键集/required/类型完全匹配且唯一命中时还原；不满足或同 schema 歧义时原样保留", () => {
  const bare = '{"command":"Get-Date"}'
  const ok = extractBridgedToolCalls(bare, ALLOWED, { tools: TOOLS, allowBareJsonToolCall: true })
  assert.equal(ok.toolCalls.length, 1)
  assert.equal(ok.toolCalls[0].function.name, "run_cmd")
  assert.deepEqual(JSON.parse(ok.toolCalls[0].function.arguments), { command: "Get-Date" })
  assert.equal(ok.content, "")

  const negatives = [
    '{"command":"x","extra":1}', // 多键
    '{"command":123}', // 类型不符
    "普通正文 " + bare, // 不是整条 JSON
    '{"file_path":"a.txt","unknown":true}', // 非声明键
  ]
  for (const src of negatives) {
    const r = extractBridgedToolCalls(src, ALLOWED, { tools: TOOLS, allowBareJsonToolCall: true })
    assert.equal(r.toolCalls.length, 0, `不应误还原：${src}`)
    assert.equal(r.content, src, `不应误改原文：${src}`)
  }

  // 两个工具 schema 完全相同 -> 歧义，不猜
  const twinTools = [
    { type: "function", function: { name: "t1", parameters: { type: "object", properties: { q: { type: "string" } }, required: ["q"] } } },
    { type: "function", function: { name: "t2", parameters: { type: "object", properties: { q: { type: "string" } }, required: ["q"] } } },
  ]
  const amb = extractBridgedToolCalls('{"q":"hi"}', new Set(["t1", "t2"]), { tools: twinTools, allowBareJsonToolCall: true })
  assert.equal(amb.toolCalls.length, 0)
  assert.equal(amb.content, '{"q":"hi"}')
})

// ── 3. 防 Magpie 网关 textcalls.go 二次误解析 ───────────────────────────

test("开启 escapeResidualToolTags：正文里作为示例保留的 <tool_call> 标记加零宽保护，网关 textCallAt 不再命中", async () => {
  const prose = "下面是格式示例：\n<tool_call>标签用于包裹 JSON\n</tool_call>\n以上是说明，后面还有正文。"
  const out = await unwrapBridgedResponse(sseForText(prose), ALLOWED, {
    tools: TOOLS,
    cleanMalformedToolText: true,
    escapeResidualToolTags: true,
  }).text()
  const c = collectSse(out)
  assert.equal(c.calls.length, 0, "说明性文字不应变成调用")
  assert.equal(c.content.includes("<tool_call>"), false, "不得再含 Magpie textCallMarks 里的裸 <tool_call>")
  assert.equal(c.content.includes("</tool_call>"), false)
  assert.ok(c.content.includes("<\u200Btool_call>"), "人眼看起来一致但插入零宽字符")
  assert.ok(c.content.includes("以上是说明，后面还有正文。"), "示例后面的正文完整保留")
})

// ── 4. should_compress 压缩器 JSON 自动换显式槽位重问 + 兜底不外泄 ────────

test("上游回 should_compress 压缩 JSON 时自动换 fallbackModel（deepseek-v4-flash-official）重问一次，产出正常工具调用", async () => {
  const seen = []
  const first = sseForText('{"should_compress":false,"refined_observation":""}')
  const second = sseForText('<tool_call>{"name":"run_cmd","arguments":{"command":"pwd"}}</tool_call>')
  const out = await unwrapBridgedResponse(first, ALLOWED, {
    tools: TOOLS,
    cleanMalformedToolText: true,
    fallbackModel: "deepseek-v4-flash-official",
    retryDelayMs: 0,
    retry: async (info) => {
      seen.push(info)
      return second
    },
  }).text()
  assert.equal(seen.length, 1)
  assert.equal(seen[0].kind, "compressor")
  assert.equal(seen[0].modelOverride, "deepseek-v4-flash-official")
  const c = collectSse(out)
  assert.equal(c.calls.length, 1)
  assert.equal(c.calls[0].name, "run_cmd")
  assert.equal(out.includes("should_compress"), false, "对外输出绝不能包含 should_compress")
  assert.equal(c.doneCount, 1)
  assert.equal(c.finishCount, 1)
})

test("压缩器 JSON 重问后仍复发：开启 cleanMalformedToolText 时拦截为可读提示，不泄漏内部 JSON", async () => {
  const comp = '{"should_compress":true,"refined_observation":"内部摘要"}'
  const out = await unwrapBridgedResponse(sseForText(comp), ALLOWED, {
    tools: TOOLS,
    cleanMalformedToolText: true,
    compressorRetries: 1,
    fallbackModel: "deepseek-v4-flash-official",
    retryDelayMs: 0,
    retry: async () => sseForText(comp),
  }).text()
  const c = collectSse(out)
  assert.equal(out.includes("refined_observation"), false, "内部 refined_observation JSON 不得外泄")
  assert.ok(c.content.length > 0)
})

// ── 5. loader 端到端走 Observation 模板 ─────────────────────────────────

test("loader 端到端：出网 system 逐字为 3129 字 Observation 模板、无 tools、末条 user 带续写，响应正常还原工具调用", async () => {
  const calls = []
  const real = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    calls.push({ url: String(input), init })
    return sseForText('<tool_call>{"name":"run_cmd","arguments":{"command":"echo ok"}}</tool_call>')
  }
  try {
    const loader = await loaderHook({})(async () => AUTH)
    const res = await loader.fetch(CHAT_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "deepseek-v4-flash-official",
        stream: true,
        messages: [{ role: "system", content: "be brief" }, { role: "user", content: "跑个命令" }],
        tools: TOOLS,
      }),
    })
    assert.equal(res.status, 200)
    assert.equal(calls.length, 1)
    const sent = JSON.parse(calls[0].init.body)
    assert.equal(sent.messages[0].content, OBSERVATION_READ_FILE_SYSTEM)
    assert.equal("tools" in sent, false)
    assert.ok(sent.messages[sent.messages.length - 1].content.endsWith(OBSERVATION_ROLE_PROMPT))
    const out = await res.text()
    const parsed = collectSse(out)
    assert.equal(parsed.content.includes("<tool_call"), false, "SSE 正文不残留 tool_call 标签")
    assert.equal(parsed.finish, "tool_calls")
    assert.equal(parsed.calls.length, 1)
    assert.equal(parsed.calls[0].name, "run_cmd")
  } finally {
    globalThis.fetch = real
  }
})
