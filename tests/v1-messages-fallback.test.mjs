// tests/v1-messages-fallback.test.mjs —— /v1/messages 通道回归锁（2027-01-01 20:10+）
//
// 背景：上游 `/v1/chat/completions` 对本地直连一律 4100406（官方客户端 agent.run 已迁云端长连接），
// 同网关 `/v1/messages` 仍接受 OpenAI 形状请求且原生支持 tools；但除内部槽位外的后端都已下线，
// 稳定回 500 5104002。0.3.12 起模型表只剩 main-auto / qwen-memory-compression-int8 /
// observation-compress-model 三条。全部离线：mock globalThis.fetch，不发真实请求。

import test, { afterEach } from "node:test"
import assert from "node:assert/strict"

import { loaderHook, resetDeadModelCache } from "../src/hooks/loader.mjs"

const CHAT_URL = "https://yybadaccess.3g.qq.com/v1/chat/completions"
const MESSAGES_URL = "https://yybadaccess.3g.qq.com/v1/messages"

const AUTH = Object.freeze({
  access: "mv_test_offline_only",
  uid: "0123456789abcdef0123456789abcdef",
  metadata: {
    openid: "fedcba9876543210fedcba9876543210",
    guid: "0".repeat(32),
    loginType: "1",
  },
})

afterEach(() => resetDeadModelCache())

function stubFetch(handler) {
  const calls = []
  const real = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    calls.push({ url: typeof input === "string" ? input : String(input), init: init ?? {} })
    return handler(input, init ?? {}, calls.length)
  }
  return {
    calls,
    restore: () => {
      globalThis.fetch = real
    },
  }
}

async function loaderOf() {
  return loaderHook()(async () => AUTH)
}

function upstreamOk(contentType = "text/plain; charset=utf-8") {
  return new Response(
    JSON.stringify({
      code: 0,
      id: "cmpl-test",
      model: "default",
      object: "chat.completion",
      choices: [{ index: 0, message: { role: "assistant", content: "pong" }, finish_reason: "stop" }],
    }),
    { status: 200, headers: { "content-type": contentType } },
  )
}

function rpc500() {
  return new Response(JSON.stringify({ code: 5104002, msg: "服务端依赖RPC接口报错:RPC调用报错" }), {
    status: 500,
    headers: { "content-type": "application/json; charset=utf-8" },
  })
}

function post(body) {
  return {
    url: CHAT_URL,
    init: {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    },
  }
}

const SIMPLE = { stream: false, max_tokens: 64, messages: [{ role: "user", content: "ping" }] }

function sentModel(call) {
  return JSON.parse(call.init.body).model
}

test("chat/completions 请求改打 /v1/messages，system / tools 原样保留，非流式 text/plain 归一为 JSON", async () => {
  const s = stubFetch(() => upstreamOk("text/plain; charset=utf-8"))
  try {
    const tools = [
      {
        type: "function",
        function: {
          name: "bash",
          description: "run shell",
          parameters: { type: "object", properties: { cmd: { type: "string" } } },
        },
      },
    ]
    const req = post({
      ...SIMPLE,
      model: "qwen-memory-compression-int8",
      tools,
      messages: [
        { role: "system", content: "You are a coding agent." },
        { role: "user", content: "hi" },
      ],
    })
    const res = await (await loaderOf()).fetch(req.url, req.init)
    assert.equal(res.status, 200)
    assert.equal(s.calls.length, 1)
    assert.equal(s.calls[0].url, MESSAGES_URL)
    const sent = JSON.parse(s.calls[0].init.body)
    assert.equal(sent.model, "qwen-memory-compression-int8")
    assert.equal(sent.tools.length, 1)
    assert.equal(sent.messages[0].role, "system")
    assert.equal(sent.messages[0].content, "You are a coding agent.")
    assert.equal(res.headers.get("content-type"), "application/json; charset=utf-8")
    assert.equal((await res.json()).choices[0].message.content, "pong")
  } finally {
    s.restore()
  }
})

test("5104002 → 换活槽 main-auto 重发，body 与 uskey 都按新模型现签", async () => {
  let n = 0
  const s = stubFetch(() => {
    n += 1
    return n === 1 ? rpc500() : upstreamOk()
  })
  try {
    const req = post({ ...SIMPLE, model: "legacy-dead-slot" })
    const res = await (await loaderOf()).fetch(req.url, req.init)
    assert.equal(res.status, 200)
    assert.equal(s.calls.length, 2)
    assert.equal(s.calls[0].url, MESSAGES_URL)
    assert.equal(s.calls[1].url, MESSAGES_URL)
    assert.equal(sentModel(s.calls[0]), "legacy-dead-slot")
    assert.equal(sentModel(s.calls[1]), "main-auto")
    const ext0 = JSON.parse(s.calls[0].init.headers["Ual-Access-MarvisExt"])
    const ext1 = JSON.parse(s.calls[1].init.headers["Ual-Access-MarvisExt"])
    assert.notEqual(ext0.nonce, ext1.nonce, "重试必须换新 nonce")
    assert.notEqual(ext0.uskey, ext1.uskey, "重试必须现签新 uskey")
  } finally {
    s.restore()
  }
})

test("未知槽位 5104002 后 10 分钟内直接发活槽（不再先试死槽）", async () => {
  const s = stubFetch((_url, init) => (JSON.parse(init.body).model === "legacy-dead-slot" ? rpc500() : upstreamOk()))
  try {
    const loader = await loaderOf()
    const first = await loader.fetch(CHAT_URL, post({ ...SIMPLE, model: "legacy-dead-slot" }).init)
    assert.equal(first.status, 200)
    assert.equal(s.calls.length, 2, "首次：legacy-dead-slot 5104002 → main-auto 200")
    assert.deepEqual([sentModel(s.calls[0]), sentModel(s.calls[1])], ["legacy-dead-slot", "main-auto"])
    const second = await loader.fetch(CHAT_URL, post({ ...SIMPLE, model: "legacy-dead-slot" }).init)
    assert.equal(second.status, 200)
    assert.equal(s.calls.length, 3, "第二次：死槽缓存命中，直接发 main-auto")
    assert.equal(sentModel(s.calls[2]), "main-auto")
  } finally {
    s.restore()
  }
})

test("main-auto 5104002 → 换 qwen-memory-compression-int8 成功；main-auto 按 prompt 路由不缓存", async () => {
  const s = stubFetch((_url, init) => (JSON.parse(init.body).model === "main-auto" ? rpc500() : upstreamOk()))
  try {
    const loader = await loaderOf()
    const res1 = await loader.fetch(CHAT_URL, post({ ...SIMPLE, model: "main-auto" }).init)
    assert.equal(res1.status, 200)
    assert.deepEqual(s.calls.map(sentModel), ["main-auto", "qwen-memory-compression-int8"])
    const res2 = await loader.fetch(CHAT_URL, post({ ...SIMPLE, model: "main-auto" }).init)
    assert.equal(res2.status, 200)
    assert.deepEqual(
      s.calls.slice(2).map(sentModel),
      ["main-auto", "qwen-memory-compression-int8"],
      "main-auto 不缓存：下次仍先试 main-auto",
    )
  } finally {
    s.restore()
  }
})

test("所有活槽都 5104002 → 原样透出 500 / 5104002", async () => {
  const s = stubFetch(() => rpc500())
  try {
    const req = post({ ...SIMPLE, model: "legacy-dead-slot" })
    const res = await (await loaderOf()).fetch(req.url, req.init)
    assert.equal(res.status, 500)
    assert.deepEqual(s.calls.map(sentModel), [
      "legacy-dead-slot",
      "main-auto",
      "qwen-memory-compression-int8",
      "observation-compress-model",
    ])
    assert.equal((await res.json()).code, 5104002)
  } finally {
    s.restore()
  }
})

test("流式响应 text/plain 归一为 text/event-stream，body 原样透传", async () => {
  const sse = 'data: {"choices":[{"delta":{"content":"hi"}}]}\n\n'
  const s = stubFetch(
    () => new Response(sse, { status: 200, headers: { "content-type": "text/plain; charset=utf-8" } }),
  )
  try {
    const req = post({ ...SIMPLE, stream: true, model: "main-auto" })
    const res = await (await loaderOf()).fetch(req.url, req.init)
    assert.equal(res.status, 200)
    assert.equal(res.headers.get("content-type"), "text/event-stream; charset=utf-8")
    assert.equal(await res.text(), sse)
  } finally {
    s.restore()
  }
})

test("developer 角色归一为 system 出网（/v1/messages 对 developer 回 400 3000101）", async () => {
  const s = stubFetch(() => upstreamOk("application/json"))
  try {
    const req = post({
      ...SIMPLE,
      model: "main-auto",
      messages: [
        { role: "developer", content: "Be brief." },
        { role: "user", content: "hi" },
      ],
    })
    const res = await (await loaderOf()).fetch(req.url, req.init)
    assert.equal(res.status, 200)
    const sent = JSON.parse(s.calls[0].init.body)
    assert.equal(sent.messages[0].role, "system")
    assert.equal(sent.messages[0].content, "Be brief.")
  } finally {
    s.restore()
  }
})
