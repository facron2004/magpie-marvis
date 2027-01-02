// tests/tool-bridge-retry.test.mjs —— 空回复 / 过早 length 重问回归锁
//
// 2027-01-02 现场：DeepSeek V4.1 Flash 1214 在长会话里偶发只回 reasoning 就 stop，
// 网关判 an empty reply（502），宿主再拿这个 502 去重试，撞上坏账号后 7 次 503，一轮耗 37s。
// 这里锁住桥接层自己重问：保留已下发 reasoning、正文与 tool_calls 取重问结果、
// 只在最后发一次 finish 与 [DONE]；真正用满 max_tokens 的 length 不重问。

import test from "node:test"
import assert from "node:assert/strict"

import { unwrapBridgedResponse, EMPTY_REPLY_RETRIES, PREMATURE_LENGTH_RETRIES } from "../src/marvis/tool-bridge.mjs"
import { loaderHook } from "../src/hooks/loader.mjs"
import { OBSERVATION_READ_FILE_SYSTEM } from "../src/marvis/observation-template.mjs"

const ALLOWED = new Set(["Read", "bash", "pwsh"])
const CHAT_URL = "https://yybadaccess.3g.qq.com/v1/chat/completions"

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

function chunk(delta, finishReason = null, extra = {}) {
  return `data: ${JSON.stringify({
    id: "r1",
    object: "chat.completion.chunk",
    model: "deepseek-v4-flash-official",
    choices: [{ index: 0, delta, finish_reason: finishReason }],
    ...extra,
  })}\n\n`
}

function emptyReplySse(reasoning = "想了一下，但最后什么都没说") {
  return sseResponse([
    chunk({ role: "assistant", reasoning_content: reasoning }),
    chunk({}, "stop"),
    chunk({}, null, { usage: { prompt_tokens: 100, completion_tokens: 80, total_tokens: 180 } }),
    "data: [DONE]\n\n",
  ])
}

function answerSse(content, reasoning = "重新想了一遍") {
  return sseResponse([
    chunk({ role: "assistant", reasoning_content: reasoning }),
    chunk({ content }),
    chunk({}, "stop"),
    chunk({}, null, { usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } }),
    "data: [DONE]\n\n",
  ])
}

function truncatedLengthSse(content, completionTokens) {
  return sseResponse([
    chunk({ role: "assistant", reasoning_content: "想到一半" }),
    chunk({ content }),
    chunk({}, "length"),
    chunk({}, null, { usage: { prompt_tokens: 100, completion_tokens: completionTokens, total_tokens: 100 + completionTokens } }),
    "data: [DONE]\n\n",
  ])
}

function sseDatas(text) {
  return text
    .split("\n")
    .filter((l) => l.startsWith("data: ") && l !== "data: [DONE]")
    .map((l) => JSON.parse(l.slice(6)))
}

// ── 桥接层单测 ────────────────────────────────────────────────────

test("空回复重问一次即成功：保留首次 reasoning，正文取重问结果，只发一次 finish/[DONE]", async () => {
  let attempts = 0
  const out = await unwrapBridgedResponse(emptyReplySse(), ALLOWED, {
    retry: async () => {
      attempts += 1
      return answerSse("重问后的正文")
    },
    retryDelayMs: 0,
  }).text()
  assert.equal(attempts, 1)
  assert.ok(out.includes('"reasoning_content":"想了一下，但最后什么都没说"'), "首次 reasoning 已下发必须保留")
  assert.ok(out.includes('"reasoning_content":"重新想了一遍"'))
  assert.ok(out.includes("重问后的正文"))
  assert.equal((out.match(/data: \[DONE\]/g) ?? []).length, 1, "只能有一个 [DONE]")
  assert.equal((out.match(/"finish_reason":"stop"/g) ?? []).length, 1, "只能发一次 finish")
  assert.equal((out.match(/"role":"assistant"/g) ?? []).length, 1, "role 帧只能发一次")
})

test("空回复重试用尽：默认最多重问 EMPTY_REPLY_RETRIES 次，之后按原样结束不无限重问", async () => {
  let attempts = 0
  const out = await unwrapBridgedResponse(emptyReplySse("一直空"), ALLOWED, {
    retry: async () => {
      attempts += 1
      return emptyReplySse("还是一样")
    },
    retryDelayMs: 0,
  }).text()
  assert.equal(EMPTY_REPLY_RETRIES, 2)
  assert.equal(attempts, EMPTY_REPLY_RETRIES)
  assert.ok(out.includes('"finish_reason":"stop"'))
  assert.equal((out.match(/data: \[DONE\]/g) ?? []).length, 1)
})

test("正常正文回复一次成功，不触发重问", async () => {
  let attempts = 0
  const out = await unwrapBridgedResponse(answerSse("直接回答"), ALLOWED, {
    retry: async () => {
      attempts += 1
      return answerSse("不该用到")
    },
    retryDelayMs: 0,
  }).text()
  assert.equal(attempts, 0)
  assert.ok(out.includes("直接回答"))
  assert.equal(out.includes("不该用到"), false)
})

test("空回复重问：只有 reasoning 里有 tool_call 不算工具调用，仍会重问", async () => {
  let attempts = 0
  const first = sseResponse([
    chunk({ role: "assistant", reasoning_content: '<tool_call name="bash">{"cmd":"ls"}</tool_call>' }),
    chunk({}, "stop"),
    "data: [DONE]\n\n",
  ])
  const out = await unwrapBridgedResponse(first, ALLOWED, {
    retry: async () => {
      attempts += 1
      return answerSse("正式回答")
    },
    retryDelayMs: 0,
  }).text()
  assert.equal(attempts, 1)
  assert.ok(out.includes("正式回答"))
})

test("过早 length 截断：丢弃截断正文并重问，产出重问后的完整正文", async () => {
  let attempts = 0
  const out = await unwrapBridgedResponse(truncatedLengthSse("截断的半句话", 1), ALLOWED, {
    maxTokens: 32000,
    retry: async () => {
      attempts += 1
      return answerSse("完整回答")
    },
    retryDelayMs: 0,
  }).text()
  assert.equal(PREMATURE_LENGTH_RETRIES, 1)
  assert.equal(attempts, 1)
  assert.equal(out.includes("截断的半句话"), false, "被截断的正文必须丢弃")
  assert.ok(out.includes("完整回答"))
  assert.ok(out.includes('"finish_reason":"stop"'))
  assert.equal((out.match(/data: \[DONE\]/g) ?? []).length, 1)
})

test("真正用满 max_tokens 的 length 截断不重问（reasoning 吃光预算不是上游抖动）", async () => {
  let attempts = 0
  const out = await unwrapBridgedResponse(truncatedLengthSse("写到上限", 31990), ALLOWED, {
    maxTokens: 32000,
    retry: async () => {
      attempts += 1
      return answerSse("不该重问")
    },
    retryDelayMs: 0,
  }).text()
  assert.equal(attempts, 0)
  assert.ok(out.includes("写到上限"))
  assert.ok(out.includes('"finish_reason":"length"'))
})

test("未传 maxTokens 时 length 一律不重问（无法判断是否过早截断）", async () => {
  let attempts = 0
  await unwrapBridgedResponse(truncatedLengthSse("只有 1 token", 1), ALLOWED, {
    retry: async () => {
      attempts += 1
      return answerSse("不该重问")
    },
    retryDelayMs: 0,
  }).text()
  assert.equal(attempts, 0)
})

test("重问请求失败（非 2xx / 抛错）时回退到原结果，不把已积累的内容弄丢", async () => {
  let attempts = 0
  const out = await unwrapBridgedResponse(emptyReplySse("原始思考"), ALLOWED, {
    retry: async () => {
      attempts += 1
      if (attempts === 1) return new Response('{"error":"boom"}', { status: 500 })
      throw new Error("network down")
    },
    retryDelayMs: 0,
  }).text()
  assert.equal(attempts, 1, "第一次重问失败后应停止，不再继续打")
  assert.ok(out.includes('"reasoning_content":"原始思考"'))
  assert.ok(out.includes('"finish_reason":"stop"'))
  assert.equal((out.match(/data: \[DONE\]/g) ?? []).length, 1)
})

test("空回复重问：重试响应里带工具调用（命名标签）能正常还原成 tool_calls", async () => {
  const retryResp = sseResponse([
    chunk({ role: "assistant", content: '<tool_call name="bash">{"cmd":"pwd"}</tool_call>' }),
    chunk({}, "stop"),
    "data: [DONE]\n\n",
  ])
  const out = await unwrapBridgedResponse(emptyReplySse(), ALLOWED, {
    retry: async () => retryResp,
    retryDelayMs: 0,
  }).text()
  assert.ok(out.includes('"name":"bash"'))
  assert.ok(out.includes('"finish_reason":"tool_calls"'))
  assert.equal(out.includes("tool_call name"), false)
})

test("无工具（白名单为空）时重问仍生效：空回复重问不依赖 tools 解析器", async () => {
  let attempts = 0
  const out = await unwrapBridgedResponse(emptyReplySse(), new Set(), {
    retry: async () => {
      attempts += 1
      return answerSse("无工具下的重问正文")
    },
    retryDelayMs: 0,
  }).text()
  assert.equal(attempts, 1)
  assert.ok(out.includes("无工具下的重问正文"))
})

test("非流式 JSON 空回复同样重问，并保留 reasoning_content", async () => {
  let attempts = 0
  const emptyJson = new Response(
    JSON.stringify({
      id: "j-empty",
      object: "chat.completion",
      choices: [
        { index: 0, finish_reason: "stop", message: { role: "assistant", content: "", reasoning_content: "只想不说" } },
      ],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  )
  const goodJson = new Response(
    JSON.stringify({
      id: "j-good",
      object: "chat.completion",
      choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "JSON 重问后的回答" } }],
      usage: { prompt_tokens: 10, completion_tokens: 8, total_tokens: 18 },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  )
  const out = JSON.parse(
    await unwrapBridgedResponse(emptyJson, ALLOWED, {
      retry: async () => {
        attempts += 1
        return goodJson
      },
      retryDelayMs: 0,
    }).text(),
  )
  assert.equal(attempts, 1)
  assert.equal(out.choices[0].message.content, "JSON 重问后的回答")
  assert.equal(out.choices[0].finish_reason, "stop")
  assert.equal(out.usage.total_tokens, 18)
})

// ── loader 端到端 ─────────────────────────────────────────────────

const AUTH = Object.freeze({
  access: "mv_test_retry",
  uid: "a".repeat(32),
  metadata: { openid: "a".repeat(32), guid: "0".repeat(32), loginType: "2" },
})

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

function requestBody(extra = {}) {
  return JSON.stringify({
    model: "deepseek-v4-1-flash-261017",
    stream: true,
    max_tokens: 32000,
    messages: [{ role: "user", content: "继续" }],
    tools: [
      { type: "function", function: { name: "pwsh", description: "run", parameters: { type: "object", properties: { command: { type: "string" } } } } },
      { type: "function", function: { name: "read", description: "read", parameters: { type: "object", properties: { file_path: { type: "string" } } } } },
    ],
    ...extra,
  })
}

test("loader 端到端：空回复用同一请求重问，每次重新出网，返回正常正文", async () => {
  const s = stubFetch((_url, init) => {
    const body = JSON.parse(init.body)
    assert.equal(body.messages[0].content, OBSERVATION_READ_FILE_SYSTEM, "重问也要保持桥接后的请求形状")
    return s.calls.length === 1 ? emptyReplySse() : answerSse("端到端重问成功")
  })
  try {
    const loader = await loaderHook({})(async () => AUTH)
    const res = await loader.fetch(CHAT_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: requestBody(),
    })
    assert.equal(res.status, 200)
    const out = await res.text()
    assert.equal(s.calls.length, 2, "空回复应自动重问一次")
    assert.equal(s.calls[0].init.body, s.calls[1].init.body, "重问必须用同一份请求体")
    assert.ok(out.includes("端到端重问成功"))
    assert.equal(out.includes("an empty reply"), false)
    assert.equal((out.match(/data: \[DONE\]/g) ?? []).length, 1)
  } finally {
    s.restore()
  }
})

test("loader 端到端：过早 length 截断自动重问并返回完整正文", async () => {
  const s = stubFetch(() =>
    s.calls.length === 1 ? truncatedLengthSse("半截正文", 1) : answerSse("完整正文"),
  )
  try {
    const loader = await loaderHook({})(async () => AUTH)
    const res = await loader.fetch(CHAT_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: requestBody(),
    })
    assert.equal(res.status, 200)
    const out = await res.text()
    assert.equal(s.calls.length, 2)
    assert.equal(out.includes("半截正文"), false)
    assert.ok(out.includes("完整正文"))
  } finally {
    s.restore()
  }
})

test("loader 端到端：真正用满 max_tokens 的 length 不重问，原样返回 length", async () => {
  const s = stubFetch(() => truncatedLengthSse("确实写满了", 31990))
  try {
    const loader = await loaderHook({})(async () => AUTH)
    const res = await loader.fetch(CHAT_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: requestBody(),
    })
    assert.equal(res.status, 200)
    const out = await res.text()
    assert.equal(s.calls.length, 1)
    assert.ok(out.includes('"finish_reason":"length"'))
    assert.ok(out.includes("确实写满了"))
  } finally {
    s.restore()
  }
})
