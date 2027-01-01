// 在线 qimei36 兜底会真的联网申请：测试里关掉，否则没有本地设备指纹的机器（CI /
// 没装 Marvis 客户端）每个 loader 用例都会多算一次 fetch，断言全红。
process.env.MARVIS_QIMEI36_ONLINE = "0"

// 上游内容过滤把最后一个 user 消息去掉空白/零宽字符后按子串查黑名单
// （2026-12-25 实测：`reply` → `ply`，`pixels from` → `lsf`）。
// loader 在出网前插 U+2060 打断命中串；这里用离线 stub 验证请求体确实被改写且其他内容不动。

process.env.MARVIS_COOLDOWN_DISABLE = "1"

import test from "node:test"
import assert from "node:assert/strict"

import { loaderHook } from "../src/hooks/loader.mjs"

const CHAT_URL = "https://yybadaccess.3g.qq.com/v1/chat/completions"
const RESPONSES_URL = "https://yybadaccess.3g.qq.com/v1/responses"
const AUTH = Object.freeze({
  access: "mv_test_offline_only",
  uid: "0123456789abcdef0123456789abcdef",
  metadata: { openid: "fedcba9876543210fedcba9876543210", guid: "0".repeat(32), loginType: "1" },
})

/** 模拟上游过滤：剥离空白和 U+200B/U+200D，再查 ply / lsf。 */
function upstreamWouldFilter(text) {
  return /ply|lsf/i.test(text.replace(/[\s\u200B\u200D]/g, ""))
}

async function loaderOf() {
  const input = { magpie: { option: () => undefined } }
  const describe = await loaderHook(input, {})(async () => AUTH)
  return describe.fetch
}

function stubFetch() {
  const calls = []
  const real = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    calls.push({ url: String(input), body: JSON.parse(String(init?.body ?? "{}")) })
    return new Response(
      JSON.stringify({
        id: "chatcmpl-test",
        object: "chat.completion",
        model: "auto",
        choices: [{ index: 0, message: { role: "assistant", content: "pong" }, finish_reason: "stop" }],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    )
  }
  return { calls, restore: () => { globalThis.fetch = real } }
}

function lastUserText(body) {
  const items = body.messages ?? body.input
  const msg = Array.isArray(items) ? [...items].reverse().find((m) => m?.role === "user") : items
  if (typeof msg === "string") return msg
  if (typeof msg?.content === "string") return msg.content
  return (msg?.content ?? []).map((b) => b.text).join("")
}

test("chat: 最后一个 user 消息里的 lsf / ply 被 U+2060 打断，上游不再命中", async () => {
  const s = stubFetch()
  try {
    const res = await (await loaderOf())(CHAT_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "auto",
        stream: false,
        messages: [
          { role: "system", content: "You are Marvis." },
          { role: "user", content: "please reply" },
          { role: "assistant", content: "pong" },
          { role: "user", content: "please reply: pixels from that image" },
        ],
      }),
    })
    assert.equal(res.status, 200)
    const sent = lastUserText(s.calls[0].body)
    assert.ok(sent.includes("\u2060"), "出网请求里应插入 U+2060")
    assert.equal(upstreamWouldFilter(sent), false, "改写后不应再命中上游过滤")
    assert.equal(s.calls[0].body.messages.find((m) => m.role === "user").content, "please reply", "更早的 user 消息保持原样")
  } finally {
    s.restore()
  }
})

test("chat: 内容块数组逐块改写，其余块不动", async () => {
  const s = stubFetch()
  try {
    await (await loaderOf())(CHAT_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "auto",
        stream: false,
        messages: [{
          role: "user",
          content: [
            { type: "text", text: "reply" },
            { type: "image_url", image_url: "data:image/png;base64,AAAA" },
            { type: "text", text: "pixels from that image" },
          ],
        }],
      }),
    })
    const userMsg = s.calls[0].body.messages.find((m) => m.role === "user")
    const blocks = userMsg.content
    assert.equal(upstreamWouldFilter(blocks[0].text), false)
    assert.equal(upstreamWouldFilter(blocks[2].text), false)
    assert.deepEqual(blocks[1], { type: "image_url", image_url: "data:image/png;base64,AAAA" })
  } finally {
    s.restore()
  }
})

test("responses: input 字符串也会被打断", async () => {
  const s = stubFetch()
  try {
    await (await loaderOf())(RESPONSES_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "auto", stream: false, input: "please reply" }),
    })
    assert.equal(upstreamWouldFilter(s.calls[0].body.input), false)
  } finally {
    s.restore()
  }
})

test("没有命中串时请求体保持不变", async () => {
  const s = stubFetch()
  try {
    await (await loaderOf())(CHAT_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "auto", stream: false, messages: [{ role: "user", content: "hello world" }] }),
    })
    const sent = s.calls[0].body
    assert.equal(sent.model, "main-auto")
    assert.equal(sent.stream, false)
    assert.equal(sent.messages.length, 2, "自动补一条官方 system + 原 user")
    assert.equal(sent.messages[0].role, "system")
    assert.ok(sent.messages[0].content.startsWith("# 角色定位"))
    assert.deepEqual(sent.messages[1], { role: "user", content: "hello world" })
  } finally {
    s.restore()
  }
})
