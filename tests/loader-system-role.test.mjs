// 在线 qimei36 兜底会真的联网申请：测试里关掉，否则没有本地设备指纹的机器（CI /
// 没装 Marvis 客户端）每个 loader 用例都会多算一次 fetch，断言全红。
process.env.MARVIS_QIMEI36_ONLINE = "0"

// 2026-12-28 回归测试：上游接入网关直接拒收 system / developer 角色消息本身（4100406），
// loader 必须在出网前把所有 system / developer 转成 user（content 原样保留），
// 且不再把 4100406 当成「首句身份指纹」做改首行重发 + 返回触发宿主 7 次重试的 503。

process.env.MARVIS_COOLDOWN_DISABLE = "1"

import test from "node:test"
import assert from "node:assert/strict"

import { loaderHook, convertSystemMessagesToUser } from "../src/hooks/loader.mjs"

const CHAT_URL = "https://yybadaccess.3g.qq.com/v1/chat/completions"
const AUTH = Object.freeze({
  access: "mv_test_offline_only",
  uid: "0123456789abcdef0123456789abcdef",
  metadata: { openid: "fedcba9876543210fedcba9876543210", guid: "0".repeat(32), loginType: "1" },
})

async function loaderOf(options = {}, switches = {}) {
  const input = {
    magpie: {
      option: (_provider, key) => (key in switches ? switches[key] : undefined),
    },
  }
  const describe = await loaderHook(input, options)(async () => AUTH)
  return describe.fetch
}

function stubFetch(handler) {
  const calls = []
  const real = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    calls.push({ url: String(input), init, body: JSON.parse(String(init?.body ?? "{}")) })
    return handler(calls.length, calls.at(-1))
  }
  return { calls, restore: () => { globalThis.fetch = real } }
}

const okJson = () => Response.json({ id: "x", object: "chat.completion", model: "m", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] })

test("纯函数：无 system/developer 时返回原数组引用，不改动输入", () => {
  const input = [{ role: "user", content: "hi" }, { role: "assistant", content: "hello" }]
  const snapshot = structuredClone(input)
  assert.equal(convertSystemMessagesToUser(input), input)
  assert.deepEqual(input, snapshot)
  assert.equal(convertSystemMessagesToUser("string"), "string")
  assert.equal(convertSystemMessagesToUser(null), null)
})

test("纯函数：头部、中间、末尾的 system 与 developer 全部转成 user，字段与 content 原样保留", () => {
  const input = [
    { role: "system", content: "规则A", name: "sys1" },
    { role: "developer", content: [{ type: "text", text: "开发者规则B" }] },
    { role: "user", content: "问题" },
    { role: "assistant", content: null, tool_calls: [{ id: "t1", type: "function", function: { name: "f", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "t1", content: "结果" },
    { role: "system", content: "中途补充提醒C" },
  ]
  const snapshot = structuredClone(input)
  const out = convertSystemMessagesToUser(input)
  assert.notEqual(out, input)
  assert.ok(out.every((m) => m.role !== "system" && m.role !== "developer"))
  assert.deepEqual(out.map((m) => m.role), ["user", "user", "user", "assistant", "tool", "user"])
  assert.deepEqual(out[0].content, "规则A")
  assert.equal(out[0].name, "sys1")
  assert.deepEqual(out[1].content, [{ type: "text", text: "开发者规则B" }])
  assert.deepEqual(out[3], input[3], "assistant tool_calls 不动")
  assert.deepEqual(out[4], input[4], "tool 消息不动")
  assert.deepEqual(input, snapshot, "不修改调用方传入的原数组")
})

test("端到端 chat：多 system + tools + tool_calls 出网时不含任何 system 角色，文本逐字保留", async () => {
  const s = stubFetch(() => okJson())
  try {
    const fetchFn = await loaderOf()
    const messages = [
      { role: "system", content: "You are pi, a coding assistant." },
      { role: "user", content: "开始" },
      { role: "system", content: "中途补充规则（不影响缓存前缀的部分）" },
      { role: "user", content: "继续" },
    ]
    const res = await fetchFn(CHAT_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "deepseek-v4.1-flash-external", stream: true, messages }),
    })
    assert.equal(res.status, 200)
    const sent = s.calls[0].body
    assert.deepEqual(sent.messages, [
      { role: "user", content: "You are pi, a coding assistant." },
      { role: "user", content: "开始" },
      { role: "user", content: "中途补充规则（不影响缓存前缀的部分）" },
      { role: "user", content: "继续" },
    ])
  } finally {
    s.restore()
  }
})

test("/v1/responses 的数组 input 里若含 system 角色也一并转 user", async () => {
  const s = stubFetch(() => okJson())
  try {
    const fetchFn = await loaderOf()
    await fetchFn("https://yybadaccess.3g.qq.com/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "auto",
        input: [
          { role: "system", content: "sys rule" },
          { role: "user", content: "hi" },
        ],
      }),
    })
    assert.deepEqual(s.calls[0].body.input, [
      { role: "user", content: "sys rule" },
      { role: "user", content: "hi" },
    ])
  } finally {
    s.restore()
  }
})

test("上游回两行拼接 JSON（4100404 风控在前、4100406 在后）仍优先判风控，不被 400 掩盖", async () => {
  const s = stubFetch(() => new Response(
    '{"code":4100404,"msg":"客户端通用错误:请求被风控拦截"}\n{"code":4100406,"msg":"非法请求"}\n',
    { status: 403 },
  ))
  try {
    const fetchFn = await loaderOf()
    const res = await fetchFn(CHAT_URL, {
      method: "POST",
      body: JSON.stringify({ model: "auto", stream: false, messages: [{ role: "system", content: "s" }, { role: "user", content: "hi" }] }),
    })
    assert.equal(res.status, 503)
    const out = await res.json()
    assert.equal(out.error.code, "risk_blocked")
  } finally {
    s.restore()
  }
})
