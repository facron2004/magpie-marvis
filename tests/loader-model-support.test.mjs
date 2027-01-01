// 在线 qimei36 兜底会真的联网申请：测试里关掉，否则没有本地设备指纹的机器（CI /
// 没装 Marvis 客户端）每个 loader 用例都会多算一次 fetch，断言全红。
process.env.MARVIS_QIMEI36_ONLINE = "0"
// 冷却是防风控的生产特性；单元测试里关掉，避免用例之间互相污染。
process.env.MARVIS_COOLDOWN_DISABLE = "1"
// tests/loader-model-support.test.mjs —— 模型不可用名单闸（只拦明确不可用的模型）
//
// 事故现场：手工配置或陈旧路由里写着 `marvis/kimi-k2.5`（上游稳定 5104002 RPC 500）——
// 这不是 401/403/404，宿主把它当**可重试的上游故障**，同一个请求连打 8 次才放弃，
// 用户看到的是「卡很久然后 500」。
//
// 闸门规则（0.2.22 起，TABLE allowlist 已废弃）：
//   · 只有 context.mjs 的 `isUnavailableModel` 命中的模型（0.2.60：kimi-k2.5 + 0.2.59 那 3 个
//     400 槽位 claude-sonnet-4-6 / claude-opus-4-6 / gpt-5.4 等，见 UNAVAILABLE_MODEL_IDS）才本地拦。
//     TABLE 是**对外展示目录**，不是「上游可用集合」：`app-auto` / `file-auto` /
//     `computer-auto` / `browser-auto` 等旧真实槽位上游仍然 200，必须继续出网。
//   · 命中名单 → **本地** 404 `model_unavailable`，一次 fetch 都不发，绝不静默 fallback 到默认模型。
//   · TABLE 外的其他模型（含随手编的 ID）一律出网，由上游响应决定。
//   · `main-auto` 作为内部上游槽位继续可用（兼容旧路由），但卡片显示名仍是真实模型名。
//   · 上游 `4130001` / `无效模型id` 归入模型级 404；`5104002` **不**做全局 404 映射
//     （那是 RPC 故障，映射成 404 会把能用的模型/账号误标成失效）。
//
// 全部离线：mock 掉 globalThis.fetch，不需要真实凭据、不碰真实上游。

import test from "node:test"
import assert from "node:assert/strict"

import { loaderHook, DEFAULT_MODEL } from "../src/hooks/loader.mjs"
import { DISPLAY_BY_SLOT, MODEL_ALIASES } from "../src/context.mjs"
import { OFFICIAL_SYSTEM_PREFIX, OFFICIAL_SYSTEM_MARKER } from "../src/marvis/official-system.mjs"

const CHAT_URL = "https://yybadaccess.3g.qq.com/v1/chat/completions"

/** 假凭据：只是形状对，值全部是测试用的假串，不会发到任何真实上游 */
const AUTH = Object.freeze({
  access: "mv_test_offline_only",
  uid: "0123456789abcdef0123456789abcdef",
  metadata: {
    openid: "fedcba9876543210fedcba9876543210",
    guid: "0".repeat(32),
    loginType: "1",
  },
})

/** 替换 globalThis.fetch 并记录调用；返回 { calls, restore } */
function stubFetch(handler) {
  const calls = []
  const real = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    calls.push({ url: typeof input === "string" ? input : String(input), init: init ?? {} })
    return handler(input, init ?? {})
  }
  return {
    calls,
    restore: () => {
      globalThis.fetch = real
    },
  }
}

/**
 * 取 loader 描述符（loaderHook 的形状是 getAuth => { fetch, baseURL, apiKey }）
 *
 * @param {object} [options]  插件选项（设置页那份 JSON，例如 { firstLine: { text: "…" } }）
 * @param {object} [switches] provider 卡片上的开关（auth.options 的 key → 布尔）；
 *                            没给 = 插件默认（first_line_fallback 开、first_line_always 关）
 */
async function loaderOf(options, switches) {
  const input = {
    magpie: {
      option: (_provider, key) => (switches && key in switches ? switches[key] : undefined),
    },
  }
  const describe = await loaderHook(input, options)(async () => AUTH)
  assert.equal(typeof describe.fetch, "function", "loader 必须返回 fetch")
  return describe
}

/** 组一个 /v1/chat/completions 请求（OpenAI 形状，stream 由参数决定） */
function requestFor(model, stream = false) {
  return {
    url: CHAT_URL,
    init: {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model,
        stream,
        messages: [{ role: "user", content: "ping" }],
      }),
    },
  }
}

/** 上游正常回包（200，非流式 JSON） */
function upstreamOk(model = "auto") {
  return new Response(
    JSON.stringify({
      id: "chatcmpl-test",
      object: "chat.completion",
      model,
      choices: [{ index: 0, message: { role: "assistant", content: "pong" }, finish_reason: "stop" }],
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  )
}

/** 上游错误回包：status 是 HTTP 状态，body 里带业务码 / 文案 */
function upstreamError(status, payload) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  })
}

/** 断言「本地 404、没有出网」并检查引导文案 */
async function assertLocalModelUnavailable(res, calls) {
  assert.equal(res.status, 404, "未知/失效模型必须在本地回 404")
  const body = await res.json()
  assert.equal(body.error.code, "model_unavailable")
  assert.equal(body.error.type, "upstream_error")
  assert.match(body.error.message, /重新选择/, "文案要引导用户回模型列表重新选")
  assert.match(body.error.message, /真实模型名/, "文案要指明选「真实模型名」条目")
  assert.equal(calls.length, 0, "不支持模型一次 upstream 都不能访问")
}

// ─────────────────────────────────────────────────────────────
// ① 未知 / 已失效模型：本地 404，不出网
// ─────────────────────────────────────────────────────────────

test("kimi-k2.5（stream:true）→ 本地 404，fetch 0 次（旧实现会出网并透出 500）", async () => {
  // 上游对 kimi-k2.5 的真实反应：5104002 RPC 500 —— 宿主会当可重试故障，连打 8 次
  const s = stubFetch(() => upstreamError(500, { code: 5104002, msg: "RPC error" }))
  try {
    const req = requestFor("kimi-k2.5", true)
    const res = await (await loaderOf()).fetch(req.url, req.init)
    await assertLocalModelUnavailable(res, s.calls)
  } finally {
    s.restore()
  }
})

test("kimi-k2.5（stream:false）→ 本地 404，fetch 0 次", async () => {
  const s = stubFetch(() => upstreamError(500, { code: 5104002, msg: "RPC error" }))
  try {
    const req = requestFor("kimi-k2.5", false)
    const res = await (await loaderOf()).fetch(req.url, req.init)
    await assertLocalModelUnavailable(res, s.calls)
  } finally {
    s.restore()
  }
})

test("TABLE 外其他模型不本地拦截：出网 1 次，由上游 4130001 归入 404", async () => {
  // 这些只是「不在展示目录里」，不等于上游失效 —— 必须真的问上游。
  for (const model of ["not-a-model", "totally-made-up-model", "some-other-vendor-model"]) {
    const s = stubFetch(() => upstreamError(400, { code: 4130001, msg: "无效模型id" }))
    try {
      const req = requestFor(model, false)
      const res = await (await loaderOf()).fetch(req.url, req.init)
      assert.equal(s.calls.length, 1, `${model} 不在明确不可用名单里，必须先出网`)
      assert.equal(res.status, 404)
      assert.equal((await res.json()).error.code, "model_unavailable")
    } finally {
      s.restore()
    }
  }
})

// ─────────────────────────────────────────────────────────────
// ② 合法模型仍然按原路径：显示名 / 旧下标 / 槽位名 → 槽位 → 出网
// ─────────────────────────────────────────────────────────────

test("显示名 auto → 归一成 main-auto 后正常出网", async () => {
  const s = stubFetch(() => upstreamOk())
  try {
    const req = requestFor("auto", true)
    const res = await (await loaderOf()).fetch(req.url, req.init)
    assert.equal(res.status, 200)
    assert.equal(s.calls.length, 1, "合法模型必须正常出网")
  assert.equal(JSON.parse(s.calls[0].init.body).model, "main-auto", "上游只认槽位名")
  } finally {
    s.restore()
  }
})

test("旧显示名 deepseek-v4-1-flash-261017 已停用：本地 404，不再归一成 main-auto（0.2.65）", async () => {
  const s = stubFetch(() => upstreamOk())
  try {
    const req = requestFor("deepseek-v4-1-flash-261017", true)
    const res = await (await loaderOf()).fetch(req.url, req.init)
    await assertLocalModelUnavailable(res, s.calls)
  } finally {
    s.restore()
  }
})

test("旧防降级显示名 deepseek-v4-1-flash-261017-antidowngrade 已停用：本地 404（0.2.65）", async () => {
  const s = stubFetch(() => upstreamOk())
  try {
    const req = requestFor("deepseek-v4-1-flash-261017-antidowngrade", true)
    const res = await (await loaderOf()).fetch(req.url, req.init)
    await assertLocalModelUnavailable(res, s.calls)
  } finally {
    s.restore()
  }
})

test("0.2.65：261017 旧名字本地 404、fetch 0 次（用户要求停用，不再归一续命）", async () => {
  // 之前 deepseek-v4-1-flash-261017 归一到 main-auto、-antidowngrade 归一到 external，默默续命；
  // 用户要求删掉这些旧条目 —— 现在进 UNAVAILABLE_MODEL_IDS，本地拦截并提示重选。
  for (const model of ["deepseek-v4-1-flash-261017", "deepseek-v4-1-flash-261017-antidowngrade", "deepseek-v4-1-flash-261017 (防降级)"]) {
    const s = stubFetch(() => upstreamOk())
    try {
      const req = requestFor(model, false)
      const res = await (await loaderOf()).fetch(req.url, req.init)
      await assertLocalModelUnavailable(res, s.calls)
    } finally {
      s.restore()
    }
  }
})

test("旧数字下标 0 → main-auto 正常出网（旧路由不作废）", async () => {
  const s = stubFetch(() => upstreamOk())
  try {
    const req = requestFor("0", false)
    const res = await (await loaderOf()).fetch(req.url, req.init)
    assert.equal(res.status, 200)
    assert.equal(s.calls.length, 1)
    assert.equal(JSON.parse(s.calls[0].init.body).model, "main-auto")
  } finally {
    s.restore()
  }
})

test("内部槽位 main-auto 本身仍被接受（兼容），但显示名不是 main-auto", async () => {
  assert.equal(DEFAULT_MODEL, "main-auto")
  assert.notEqual(DISPLAY_BY_SLOT["main-auto"], "main-auto", "卡片显示名必须是真实模型名")

  const s = stubFetch(() => upstreamOk())
  try {
    const req = requestFor("main-auto", false)
    const res = await (await loaderOf()).fetch(req.url, req.init)
    assert.equal(res.status, 200)
    assert.equal(s.calls.length, 1)
    assert.equal(JSON.parse(s.calls[0].init.body).model, "main-auto")
  } finally {
    s.restore()
  }
})

test("TABLE 里 9 条槽位 / 显示名 / 旧下标全部放行（当前正常的 9 个模型不许被闸掉）", async () => {
  assert.equal(Object.keys(DISPLAY_BY_SLOT).length, 9)
  assert.equal(Object.keys(MODEL_ALIASES).length, 8)

  const cases = []
  for (const [slot, display] of Object.entries(DISPLAY_BY_SLOT)) {
    cases.push([slot, slot], [display, slot])
  }
  for (const [index, slot] of Object.entries(MODEL_ALIASES)) {
    cases.push([index, slot])
  }

  for (const [model, expectedSlot] of cases) {
    const s = stubFetch(() => upstreamOk(DISPLAY_BY_SLOT[expectedSlot]))
    try {
      const req = requestFor(model, false)
      const res = await (await loaderOf()).fetch(req.url, req.init)
      assert.equal(res.status, 200, `模型 ${model} 应放行`)
      assert.equal(s.calls.length, 1, `模型 ${model} 应出网`)
      assert.equal(JSON.parse(s.calls[0].init.body).model, expectedSlot, `模型 ${model} 应归一成 ${expectedSlot}`)
    } finally {
      s.restore()
    }
  }
})

// ─────────────────────────────────────────────────────────────
// ③ 上游错误码分类：4130001 / 无效模型id → 404；5104002 不许全局 404
// ─────────────────────────────────────────────────────────────

test("发给上游的 UA 必须是 Marvis agent 自己的那个（三形状都不许被 magpie 的 UA 拼上去）", async () => {
  // 模型网关只认 AsyncOpenAI/Python 2.32.0；带上 magpie 的 UA 会变成
  // "magpie/0.1.4342, AsyncOpenAI/Python 2.32.0"（Headers 对同名头用逗号连接），既不是官方 UA，
  // 也可能被当成伪造头触发 4100404 风控。
  const shapes = () => [
    { "content-type": "application/json", "user-agent": "magpie/0.1.4342" },
    { "content-type": "application/json", "User-Agent": "magpie/0.1.4342" },
    new Headers({ "content-type": "application/json", "user-agent": "magpie/0.1.4342" }),
    [["content-type", "application/json"], ["user-agent", "magpie/0.1.4342"]],
  ]
  for (const headers of shapes()) {
    const s = stubFetch(() => upstreamOk())
    try {
      const req = requestFor("auto")
      await (await loaderOf()).fetch(req.url, { ...req.init, headers })
      const sent = new Headers(s.calls[0].init.headers)
      assert.equal(sent.get("user-agent"), "AsyncOpenAI/Python 2.32.0", "UA 只能是官方那一个，不许拼接")
      assert.equal(sent.get("content-type"), "application/json", "其余头照原样保留")
    } finally {
      s.restore()
    }
  }
})

test("4100404 风控 → 503 risk_blocked，文案要说清「换账号没用、可能是设备/出口」", async () => {
  const s = stubFetch(() => upstreamError(403, { code: 4100404, msg: "客户端通用错误:请求被风控拦截" }))
  try {
    const req = requestFor("auto")
    const res = await (await loaderOf()).fetch(req.url, req.init)
    assert.equal(res.status, 503, "风控是可重试语义，交给宿主重试")
    const out = await res.json()
    assert.equal(out.error.code, "risk_blocked")
    assert.match(out.error.message, /(本地纯 JS 出票|beacon_wrapper\.dll)/, "要说清当前出票来源，不是出口")
    assert.match(out.error.message, /换账号没用/, "否则用户只会不停地换号")
  } finally {
    s.restore()
  }
})

test("上游 4130001（无效模型id）→ 404 model_unavailable，不打死账号", async () => {
  const s = stubFetch(() => upstreamError(400, { code: 4130001, msg: "invalid request" }))
  try {
    const req = requestFor("main-auto", false)
    const res = await (await loaderOf()).fetch(req.url, req.init)
    assert.equal(s.calls.length, 1, "这是上游返回的分类，必须真的请求过上游")
    assert.equal(res.status, 404)
    const body = await res.json()
    assert.equal(body.error.code, "model_unavailable")
  } finally {
    s.restore()
  }
})

test("上游只说「无效模型id」没有业务码时也归入 404", async () => {
  const s = stubFetch(() => upstreamError(400, { error: { message: "无效模型id: xxx" } }))
  try {
    const req = requestFor("main-auto", false)
    const res = await (await loaderOf()).fetch(req.url, req.init)
    assert.equal(res.status, 404)
    assert.equal((await res.json()).error.code, "model_unavailable")
  } finally {
    s.restore()
  }
})

test("上游 5104002 RPC 500 原样透出（不全局映射成 404）", async () => {
  const s = stubFetch(() => upstreamError(500, { code: 5104002, msg: "RPC error" }))
  try {
    const req = requestFor("main-auto", false)
    const res = await (await loaderOf()).fetch(req.url, req.init)
    assert.equal(s.calls.length, 1)
    assert.equal(res.status, 500, "5104002 是 RPC 故障，不能当模型失效")
    assert.equal((await res.json()).code, 5104002)
  } finally {
    s.restore()
  }
})

// ─────────────────────────────────────────────────────────────
// 2027-01-01 起：官方 system 前缀必须存在、任何非空 tools 都被拒绝
// ─────────────────────────────────────────────────────────────

test("无 system 请求：出网前自动补官方 system 前缀（role: system），user 消息原样保留", async () => {
  const s = stubFetch(() => upstreamOk())
  try {
    const req = requestFor("auto")
    await (await loaderOf()).fetch(req.url, req.init)
    const sent = JSON.parse(s.calls[0].init.body)
    assert.equal(sent.messages.length, 2)
    assert.equal(sent.messages[0].role, "system")
    assert.equal(sent.messages[0].content, OFFICIAL_SYSTEM_PREFIX)
    assert.deepEqual(sent.messages[1], { role: "user", content: "ping" })
  } finally {
    s.restore()
  }
})

test("自定义 system：官方前缀 + 自定义文本，多条 system/developer 合并为一条", async () => {
  const s = stubFetch(() => upstreamOk())
  try {
    const req = requestFor("auto")
    const body = JSON.parse(req.init.body)
    body.messages = [
      { role: "system", content: "自定义规则 A" },
      { role: "developer", content: "自定义规则 B" },
      ...body.messages,
    ]
    req.init.body = JSON.stringify(body)
    await (await loaderOf()).fetch(req.url, req.init)
    const sent = JSON.parse(s.calls[0].init.body)
    assert.equal(sent.messages[0].role, "system")
    assert.ok(sent.messages[0].content.startsWith(OFFICIAL_SYSTEM_PREFIX))
    assert.ok(sent.messages[0].content.includes("自定义规则 A"))
    assert.ok(sent.messages[0].content.includes("自定义规则 B"))
    assert.ok(!sent.messages.some((m) => m.role === "developer" || (m.role === "system" && m !== sent.messages[0])))
    assert.equal(sent.messages.length, 2)
  } finally {
    s.restore()
  }
})

test("已带官方前缀的 system 不重复注入（幂等）", async () => {
  const s = stubFetch(() => upstreamOk())
  try {
    const req = requestFor("auto")
    const body = JSON.parse(req.init.body)
    const system = `${OFFICIAL_SYSTEM_PREFIX}\n\n自定义规则`
    body.messages = [{ role: "system", content: system }, ...body.messages]
    req.init.body = JSON.stringify(body)
    await (await loaderOf()).fetch(req.url, req.init)
    const sent = JSON.parse(s.calls[0].init.body)
    assert.equal(sent.messages[0].content, system)
  } finally {
    s.restore()
  }
})

test("Anthropic /v1/messages：顶层 system 字符串/数组补前缀，缺失时自动补", async () => {
  const cases = [
    { url: "https://yybadaccess.3g.qq.com/v1/messages", body: { model: "auto", stream: false, messages: [{ role: "user", content: "hi" }] }, check: (sent) => assert.equal(sent.system, OFFICIAL_SYSTEM_PREFIX) },
    { url: "https://yybadaccess.3g.qq.com/v1/messages", body: { model: "auto", stream: false, system: "自定义", messages: [{ role: "user", content: "hi" }] }, check: (sent) => { assert.ok(sent.system.startsWith(OFFICIAL_SYSTEM_PREFIX)); assert.ok(sent.system.endsWith("自定义")) } },
    { url: "https://yybadaccess.3g.qq.com/v1/messages", body: { model: "auto", stream: false, system: [{ type: "text", text: "块规则" }], messages: [{ role: "user", content: "hi" }] }, check: (sent) => { assert.equal(sent.system[0].type, "text"); assert.ok(sent.system[0].text.startsWith(OFFICIAL_SYSTEM_PREFIX)); assert.ok(sent.system[0].text.endsWith("块规则")) } },
  ]
  for (const item of cases) {
    const s = stubFetch(() => upstreamOk())
    try {
      const res = await (await loaderOf()).fetch(item.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(item.body) })
      assert.equal(res.status, 200)
      item.check(JSON.parse(s.calls[0].init.body))
    } finally {
      s.restore()
    }
  }
})

test("Responses /v1/responses：instructions 补前缀，缺失时自动补；input 里的 system 收拢", async () => {
  const s = stubFetch(() => upstreamOk())
  try {
    const res = await (await loaderOf()).fetch("https://yybadaccess.3g.qq.com/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "auto", stream: false, input: [{ role: "system", content: "规则" }, { role: "user", content: "hi" }] }),
    })
    assert.equal(res.status, 200)
    const sent = JSON.parse(s.calls[0].init.body)
    assert.ok(sent.instructions.startsWith(OFFICIAL_SYSTEM_PREFIX))
    assert.ok(sent.instructions.includes("规则"))
    assert.deepEqual(sent.input.map((m) => m.role), ["user"])
  } finally {
    s.restore()
  }
})

test("带 tools 请求：出网前删掉 tools 字段，工具定义+协议写进稳定 system 前缀", async () => {
  const s = stubFetch(() => upstreamOk())
  try {
    const req = requestFor("auto")
    const body = JSON.parse(req.init.body)
    body.tools = [{ type: "function", function: { name: "get_weather", description: "看天气", parameters: { type: "object", properties: { city: { type: "string" } } } } }]
    body.tool_choice = "auto"
    body.messages.push({ role: "assistant", content: "先查一下" })
    body.messages.push({ role: "user", content: "北京天气" })
    req.init.body = JSON.stringify(body)
    const res = await (await loaderOf()).fetch(req.url, req.init)
    assert.equal(res.status, 200)
    const sent = JSON.parse(s.calls[0].init.body)
    assert.equal(sent.tools, undefined, "非空 tools 必须删掉")
    assert.equal(sent.tool_choice, undefined)
    const system = sent.messages.find((m) => m.role === "system")
    assert.ok(system, "必须带 system（官方前缀 + 协议）")
    assert.ok(system.content.startsWith(OFFICIAL_SYSTEM_MARKER))
    assert.ok(system.content.includes("<tool_call>"))
    assert.ok(system.content.includes("get_weather"))
    assert.ok(system.content.includes("看天气"))
    const lastUser = [...sent.messages].reverse().find((m) => m.role === "user")
    assert.ok(lastUser.content.includes("北京天气"))
    assert.ok(!lastUser.content.includes("【工具调用协议】"), "协议不能再写入最后一条 user，否则前缀缓存每轮从它这里断开")
  } finally {
    s.restore()
  }
})

test("tools 桥接：上游返回 <tool_call> JSON → 响应还原标准 tool_calls", async () => {
  const s = stubFetch(() => new Response(JSON.stringify({
    id: "chatcmpl-bridge",
    object: "chat.completion",
    model: "auto",
    choices: [{
      index: 0,
      message: { role: "assistant", content: '先查一下\n<tool_call>{"name":"get_weather","arguments":{"city":"北京"}}</tool_call>' },
      finish_reason: "stop",
    }],
  }), { status: 200, headers: { "content-type": "application/json" } }))
  try {
    const req = requestFor("auto")
    const body = JSON.parse(req.init.body)
    body.tools = [{ type: "function", function: { name: "get_weather", description: "看天气", parameters: { type: "object", properties: { city: { type: "string" } } } } }]
    req.init.body = JSON.stringify(body)
    const res = await (await loaderOf()).fetch(req.url, req.init)
    assert.equal(res.status, 200)
    const out = await res.json()
    const msg = out.choices[0].message
    assert.equal(msg.tool_calls.length, 1)
    assert.equal(msg.tool_calls[0].type, "function")
    assert.equal(msg.tool_calls[0].function.name, "get_weather")
    assert.deepEqual(JSON.parse(msg.tool_calls[0].function.arguments), { city: "北京" })
    assert.equal(out.choices[0].finish_reason, "tool_calls")
    assert.ok(!msg.content.includes("<tool_call>"))
  } finally {
    s.restore()
  }
})

test("tools 桥接：assistant.tool_calls 与 role: tool 历史摊平成文本", async () => {
  const s = stubFetch(() => upstreamOk())
  try {
    const req = requestFor("auto")
    const body = JSON.parse(req.init.body)
    body.messages = [
      ...body.messages,
      { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "get_weather", arguments: '{"city":"北京"}' } }] },
      { role: "tool", tool_call_id: "call_1", content: "晴 25 度" },
    ]
    body.tools = [{ type: "function", function: { name: "get_weather", description: "看天气", parameters: { type: "object", properties: {} } } }]
    req.init.body = JSON.stringify(body)
    const res = await (await loaderOf()).fetch(req.url, req.init)
    assert.equal(res.status, 200)
    const sent = JSON.parse(s.calls[0].init.body)
    assert.equal(sent.tools, undefined)
    assert.ok(!sent.messages.some((m) => m.role === "tool"))
    const assistant = sent.messages.find((m) => m.role === "assistant")
    assert.ok(assistant.content.includes("<tool_call>"))
    assert.ok(assistant.content.includes("get_weather"))
    assert.equal(assistant.tool_calls, undefined)
    const lastUser = [...sent.messages].reverse().find((m) => m.role === "user")
    assert.ok(lastUser.content.includes("晴 25 度"))
    const system = sent.messages.find((m) => m.role === "system")
    assert.ok(system.content.includes("【工具调用协议】"))
    assert.ok(!lastUser.content.includes("【工具调用协议】"))
  } finally {
    s.restore()
  }
})

test("上游 403 非法请求（4100406）→ 返回不可重试 400 upstream_request_rejected", async () => {
  const s = stubFetch(() => upstreamError(403, { code: 4100406, msg: "非法请求" }))
  try {
    const req = requestFor("auto")
    const res = await (await loaderOf()).fetch(req.url, req.init)
    assert.equal(s.calls.length, 1, "不再做改首行重发")
    assert.equal(res.status, 400, "参数级拒绝返回不可重试 400，避免宿主按 503 重试 7 次")
    const out = await res.json()
    assert.equal(out.error.code, "upstream_request_rejected")
    assert.equal(out.error.type, "invalid_request_error")
    assert.match(out.error.message, /账号登录和额度均正常/)
    assert.match(out.error.message, /官方 system 模板/)
    assert.doesNotMatch(out.error.message, /QQ|群|451129479|首行|首句|身份|指纹/)
  } finally {
    s.restore()
  }
})

test("历史首行选项/开关一律忽略：system 正文保留并带官方前缀", async () => {
  const s = stubFetch(() => upstreamOk())
  try {
    const req = requestFor("auto")
    const body = JSON.parse(req.init.body)
    const sys = `You are Claude Code, Anthropic's official CLI for Claude.\nSecond line stays.`
    body.messages = [{ role: "system", content: sys }, ...body.messages]
    req.init.body = JSON.stringify(body)
    const res = await (await loaderOf({ firstLine: { text: "x" } }, { first_line_always: true })).fetch(req.url, req.init)
    assert.equal(res.status, 200)
    const sent = JSON.parse(s.calls[0].init.body)
    assert.equal(sent.messages[0].role, "system")
    assert.ok(sent.messages[0].content.startsWith(OFFICIAL_SYSTEM_MARKER))
    assert.ok(sent.messages[0].content.endsWith(sys))
  } finally {
    s.restore()
  }
})
