// tests/native-empty-and-tag-guard.test.mjs —— 原生通道空回复 / 正文 <tool_call> 被 Magpie 吞成空响应 的回归锁
//
// 真机根因（2027-01-02 22:43:49–22:44:17 会话 session-e6efbb89 turn 14 step 18，连续 6 次 EMPTY_RESPONSE）：
//   · 模型在固定缓存前缀（cached_tokens=185,664）下吐出 <tool_call> 标签碎片（4~6 个 completion tokens），
//     上游 /v1/messages 解析器把它当普通 content 返回 content:"<tool_call>" 与 finish_reason:"stop"（matched_stop:248046）。
//   · 插件原样转发 content 后，Magpie 网关 textcalls.go（#823 规则）把「只有标签无合法调用」的文本吞掉，
//     只给 DSH 发空 delta + finish_reason:"stop"，pi-ai 报 "returned a completed response with no content"（EMPTY_RESPONSE）并 5 连败。
//   · 上游受控探针实测：prompt 让模型输出 <tool_call>\n</tool_call>，非流式与流式上游均返回 content:"<tool_call>" + finish_reason:"stop"。

import test from "node:test"
import assert from "node:assert/strict"

import {
  buildToolRequiredMap,
  resolveNativeCompletion,
  stabilizeNativeToolStream,
} from "../src/marvis/messages-lane.mjs"
import { loaderHook } from "../src/hooks/loader.mjs"

const CHAT_URL = "https://yybadaccess.3g.qq.com/v1/chat/completions"
const MSG_URL = "https://yybadaccess.3g.qq.com/v1/messages"
const AUTH = Object.freeze({
  access: "mv_test_empty_tag_guard",
  uid: "e".repeat(32),
  metadata: { openid: "f".repeat(32), guid: "0".repeat(32), loginType: "2" },
})

const TOOLS = [
  { type: "function", function: { name: "edit", description: "edit file", parameters: { type: "object", properties: { file_path: { type: "string" }, old_string: { type: "string" }, new_string: { type: "string" } }, required: ["file_path", "old_string", "new_string"] } } },
  { type: "function", function: { name: "read", description: "read", parameters: { type: "object", properties: { file_path: { type: "string" } }, required: ["file_path"] } } },
]
const REQ_MAP = buildToolRequiredMap(TOOLS)
const ALLOWED = new Set(TOOLS.map((t) => t.function.name))
const CTX = { requiredMap: REQ_MAP, allowedToolNames: ALLOWED, tools: TOOLS }

const enc = new TextEncoder()
const sse = (o) => `data: ${typeof o === "string" ? o : JSON.stringify(o)}\n\n`
const frame = (delta, finish = null, extra = {}) => ({
  id: "g1", model: "default", object: "chat.completion.chunk", created: 1798901670,
  choices: [{ index: 0, delta, ...(finish ? { finish_reason: finish } : {}) }],
  ...extra,
})

function collect(text) {
  const byIdx = new Map()
  let content = "", fin = [], done = 0, errors = 0
  for (const l of text.split(/\r?\n/)) {
    if (!l.startsWith("data:")) continue
    const s = l.slice(5).trim()
    if (s === "[DONE]") { done++; continue }
    const o = JSON.parse(s)
    if (o.error) errors++
    for (const c of o.choices || []) {
      if (typeof c.delta?.content === "string") content += c.delta.content
      if (c.finish_reason) fin.push(c.finish_reason)
      for (const tc of c.delta?.tool_calls || []) {
        const k = tc.index ?? 0
        if (!byIdx.has(k)) byIdx.set(k, { name: "", args: "" })
        const v = byIdx.get(k)
        if (tc.function?.name) v.name += tc.function.name
        if (typeof tc.function?.arguments === "string") v.args += tc.function.arguments
      }
    }
  }
  return { content, calls: [...byIdx.entries()].sort((a, b) => a[0] - b[0]).map(([i, v]) => ({ index: i, ...v })), fin, done, errors }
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

// ── 1. resolveNativeCompletion 纯函数 ─────────────────────────────────

test("resolveNativeCompletion：上游返回 content:'<tool_call>'+stop 判为需重问而非正常文本", () => {
  const r = resolveNativeCompletion({ content: "<tool_call>", toolCalls: [], finishReason: "stop" }, CTX)
  assert.equal(r.kind, "recover")
  assert.match(r.reason, /tag|markup|empty|tool/i)

  assert.equal(resolveNativeCompletion({ content: "", toolCalls: [], finishReason: "stop" }, CTX).kind, "recover")
  assert.equal(resolveNativeCompletion({ content: "  \n\n ", toolCalls: [], finishReason: "stop" }, CTX).kind, "recover")
  assert.equal(resolveNativeCompletion({ content: "<tool_call>\n</tool_call>", toolCalls: [], finishReason: "stop" }, CTX).kind, "recover")
})

test("resolveNativeCompletion：正文里的完整 <tool_call> 直接还原成合法 tool_calls，不留残余标签", () => {
  const raw = '前面说一句\n<tool_call>{"name":"read","arguments":{"file_path":"a.ts"}}</tool_call>'
  const r = resolveNativeCompletion({ content: raw, toolCalls: [], finishReason: "stop" }, CTX)
  assert.equal(r.kind, "tools")
  assert.equal(r.finishReason, "tool_calls")
  assert.equal(r.toolCalls.length, 1)
  assert.equal(r.toolCalls[0].function.name, "read")
  assert.deepEqual(JSON.parse(r.toolCalls[0].function.arguments), { file_path: "a.ts" })
  assert.equal(String(r.content || "").includes("<tool_call>"), false)
})

test("resolveNativeCompletion：正文仅示例提及 <tool_call> 的非标签文本加零宽保护放行，防 Magpie textcalls 吞掉", () => {
  const r = resolveNativeCompletion({ content: "你可以在提示里用 <tool_call> 作为示例格式。", toolCalls: [], finishReason: "stop" }, CTX)
  assert.equal(r.kind, "text")
  assert.ok(r.content.includes("<\u200Btool_call>"), `应插零宽空格保护：${r.content}`)
  assert.equal(r.content.includes("<tool_call>"), false, "不得含 Magpie 可识别的字面 <tool_call>")
})

test("resolveNativeCompletion：content_filter 原样透传不重问；合法原生 tool_calls + 正常前导正文保留", () => {
  assert.equal(resolveNativeCompletion({ content: "", toolCalls: [], finishReason: "content_filter" }, CTX).kind, "passthrough_filter")
  const ok = resolveNativeCompletion({ content: "Now let me edit:\n\n", toolCalls: [{ id: "x", function: { name: "edit", arguments: '{"file_path":"a","old_string":"b","new_string":"c"}' } }], finishReason: "tool_calls" }, CTX)
  assert.equal(ok.kind, "tools")
  assert.equal(ok.content, "Now let me edit:\n\n")
  assert.equal(ok.toolCalls.length, 1)
})

// ── 2. 流式稳定器对 <tool_call> 正文截留与修复 ─────────────────────────

test("流式稳定器：上游 content:'<tool_call>'+stop 原样帧绝不向客户端漏标签，非流式补发合法 tool_calls", async () => {
  // 逐字对齐受控探针上游返回（content:'<tool_call>', finish_reason:'stop', matched_stop:248046, completion_tokens:2）
  const rawUpstream = [
    sse({ code: 0, id: "359086960dd6480b85df20ea4acd0ac8", model: "default", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: "" } }], created: 1798901670 }),
    sse({ code: 0, id: "359086960dd6480b85df20ea4acd0ac8", model: "default", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: "<tool_call>" } }], created: 1798901670 }),
    sse({ code: 0, id: "359086960dd6480b85df20ea4acd0ac8", model: "default", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop", matched_stop: 248046 }], created: 1798901670 }),
    sse({ code: 0, id: "359086960dd6480b85df20ea4acd0ac8", model: "default", object: "chat.completion.chunk", choices: [], usage: { prompt_tokens: 185712, completion_tokens: 4, total_tokens: 185716 }, created: 1798901671 }),
  ].join("")

  let recoverCount = 0
  const out = await stabilizeNativeToolStream(new Response(enc.encode(rawUpstream)), {
    model: "qwen-memory-compression-int8",
    ...CTX,
    recover: async ({ attempt }) => {
      recoverCount += 1
      assert.equal(attempt, 1)
      return {
        slot: "qwen-memory-compression-int8",
        finishReason: "tool_calls",
        usage: { prompt_tokens: 185712, completion_tokens: 90, total_tokens: 185802 },
        toolCalls: [{ id: "fix-edit-1", function: { name: "edit", arguments: '{"file_path":"RunStatusRow.tsx","old_string":"a","new_string":"b"}' } }],
      }
    },
  }).text()

  assert.equal(recoverCount, 1)
  assert.equal(out.includes("<tool_call>"), false, `输出绝不能含字面 <tool_call>（防 Magpie textcalls 吞掉）：${out}`)
  const p = collect(out)
  assert.equal(p.content, "", "不应把残缺标签当正文发给客户端")
  assert.equal(p.calls.length, 1)
  assert.equal(p.calls[0].name, "edit")
  assert.deepEqual(JSON.parse(p.calls[0].args), { file_path: "RunStatusRow.tsx", old_string: "a", new_string: "b" })
  assert.deepEqual(p.fin, ["tool_calls"])
  assert.equal(p.done, 1)
  assert.equal(p.errors, 0)
})

test("流式稳定器：标签被拆成 '<tool' + '_call>' 两片跨 chunk 也不外漏，非流式换槽补发纯文本正文", async () => {
  const raw = [
    sse(frame({ role: "assistant", content: "" })),
    sse(frame({ content: "<tool" })),
    sse(frame({ content: "_call>" })),
    sse(frame({}, "stop", { usage: { prompt_tokens: 100, completion_tokens: 6, total_tokens: 106 } })),
  ].join("")
  const modelsSeen = []
  const out = await stabilizeNativeToolStream(new Response(enc.encode(raw)), {
    model: "qwen-memory-compression-int8",
    ...CTX,
    maxRecoveries: 2,
    recover: async ({ attempt, currentSlot }) => {
      modelsSeen.push(attempt)
      if (attempt === 1) return { slot: currentSlot, finishReason: "stop", content: "<tool_call>" } // 第一次补发仍给裸标签，不接受
      return { slot: "observation-compress-model", finishReason: "stop", content: "我已经完成了文件修改，正在运行类型检查。", usage: { prompt_tokens: 10, completion_tokens: 12, total_tokens: 22 } }
    },
  }).text()
  assert.deepEqual(modelsSeen, [1, 2])
  assert.equal(out.includes("<tool_call>"), false)
  const p = collect(out)
  assert.ok(p.content.includes("我已经完成了文件修改"))
  assert.deepEqual(p.fin, ["stop"])
  assert.equal(p.done, 1)
})

test("流式稳定器：正文流里输出完整合法 <tool_call> 时插件本地还原为 tool_calls，无需额外非流式请求", async () => {
  const tagJson = '<tool_call>{"name":"read","arguments":{"file_path":"E:/a.ts"}}</tool_call>'
  const raw = sse(frame({ content: tagJson.slice(0, 15) })) +
    sse(frame({ content: tagJson.slice(15, 45) })) +
    sse(frame({ content: tagJson.slice(45) })) +
    sse(frame({}, "stop"))
  let recCalls = 0
  const out = await stabilizeNativeToolStream(new Response(enc.encode(raw)), {
    model: "qwen-memory-compression-int8",
    ...CTX,
    recover: async () => { recCalls += 1; return null },
  }).text()
  assert.equal(recCalls, 0, "正文含完整可解析 <tool_call> 时应本地还原而非多打一次请求")
  assert.equal(out.includes("<tool_call>"), false)
  const p = collect(out)
  assert.equal(p.calls.length, 1)
  assert.equal(p.calls[0].name, "read")
  assert.deepEqual(JSON.parse(p.calls[0].args), { file_path: "E:/a.ts" })
  assert.deepEqual(p.fin, ["tool_calls"])
})

test("流式稳定器：纯文本零延迟转发、末尾半个 '<' 跨帧补齐不丢字符、不触发补发", async () => {
  const raw = sse(frame({ role: "assistant", content: "比较 a <" })) +
    sse(frame({ content: " b 与 c" })) +
    sse(frame({}, "stop"))
  let recCalls = 0
  const out = await stabilizeNativeToolStream(new Response(enc.encode(raw)), {
    model: "qwen-memory-compression-int8",
    ...CTX,
    recover: async () => { recCalls += 1; return null },
  }).text()
  assert.equal(recCalls, 0)
  const p = collect(out)
  assert.equal(p.content, "比较 a < b 与 c")
  assert.deepEqual(p.fin, ["stop"])
  assert.equal(p.done, 1)
})

// ── 3. loader 原生通道端到端集成 ─────────────────────────────────────

test("loader 集成：非流式原生返回 content:'<tool_call>'+stop → 第1次补问仍标签、第2次自动换备槽非流式拿回干净正文", async () => {
  const upstreamBodies = []
  const s = stubFetch(async (url, init) => {
    if (url === CHAT_URL) return new Response(JSON.stringify({ code: 4100406 }), { status: 403 })
    assert.equal(url, MSG_URL)
    upstreamBodies.push(JSON.parse(init.body))
    if (upstreamBodies.length === 1) {
      return new Response(JSON.stringify({ code: 0, model: "default", choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "<tool_call>" } }], usage: { prompt_tokens: 50, completion_tokens: 4, total_tokens: 54 } }), { status: 200, headers: { "content-type": "text/plain" } })
    }
    if (upstreamBodies.length === 2) {
      // 第一次补发仍只给标签
      return new Response(JSON.stringify({ model: "default", choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "<tool_call>" } }], usage: { prompt_tokens: 50, completion_tokens: 4, total_tokens: 54 } }), { status: 200, headers: { "content-type": "text/plain" } })
    }
    return new Response(JSON.stringify({ model: "default", choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "已完成检查，文件修改无误。" } }], usage: { prompt_tokens: 60, completion_tokens: 10, total_tokens: 70 } }), { status: 200, headers: { "content-type": "text/plain" } })
  })
  try {
    const loader = await loaderHook({}, {})(async () => AUTH)
    const res = await loader.fetch(CHAT_URL, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "deepseek-v4-flash-official", stream: false, messages: [{ role: "user", content: "检查代码" }], tools: TOOLS }),
    })
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.choices[0].message.content, "已完成检查，文件修改无误。")
    assert.equal(body.choices[0].finish_reason, "stop")
    assert.equal(upstreamBodies.length, 3, "首请求非流式 + 2 次非流式补问 = 3 次原生请求")
    assert.equal(upstreamBodies[1].model, "qwen-memory-compression-int8", "第 1 次补问用原槽")
    assert.equal(upstreamBodies[2].model, "observation-compress-model", "第 2 次补问换 observation 备槽打破退化缓存循环")
    assert.equal(upstreamBodies[2].stream, false)
  } finally {
    s.restore()
  }
})

test("loader 集成：所有补问都空时返回非空明确提示文本，绝不给 DSH 发空 content + stop", async () => {
  const s = stubFetch(async (url) => {
    if (url === CHAT_URL) return new Response(JSON.stringify({ code: 4100406 }), { status: 403 })
    return new Response(enc.encode(sse(frame({ role: "assistant", content: "<tool_call>" })) + sse(frame({}, "stop"))), { status: 200, headers: { "content-type": "text/event-stream" } })
  })
  try {
    const loader = await loaderHook({}, {})(async () => AUTH)
    const res = await loader.fetch(CHAT_URL, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "deepseek-v4-flash-official", stream: true, messages: [{ role: "user", content: "继续" }], tools: TOOLS }),
    })
    assert.equal(res.status, 200)
    const p = collect(await res.text())
    assert.ok(p.content.trim().length > 10, `必须有非空提示正文，实际为：${JSON.stringify(p.content)}`)
    assert.equal(p.calls.length, 0)
    assert.deepEqual(p.fin, ["stop"])
    assert.equal(p.done, 1)
    assert.equal(p.errors, 0)
  } finally {
    s.restore()
  }
})
