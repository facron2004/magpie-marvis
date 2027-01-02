// tests/loader-model-support.test.mjs —— 模型准入闸 + Hello 文本桥接回归锁
//
// 闸门规则（0.2.22 起，TABLE allowlist 已废弃）：
//   · 只有 context.mjs 的 `isUnavailableModel` 命中的模型才本地拦（404 model_unavailable）。
//   · TABLE 外的其他模型（含随手编的 ID）一律出网，由上游响应决定。
//   · 上游 `4130001` / `无效模型id` 归入模型级 404；`5104002` 不做全局 404 映射。
//   · 2027-01-02 起 `/v1/chat/completions` 要求 system=Hello 且无 tools：统一走文本桥接。
//
// 全部离线：mock 掉 globalThis.fetch，不需要真实凭据、不碰真实上游。

import test from "node:test"
import assert from "node:assert/strict"

import { loaderHook, DEFAULT_MODEL, withSystemFoldedIntoUser } from "../src/hooks/loader.mjs"
import { DISPLAY_BY_SLOT, MODEL_ALIASES, isUnavailableModel } from "../src/context.mjs"
import { OBSERVATION_READ_FILE_SYSTEM } from "../src/marvis/observation-template.mjs"

const CHAT_URL = "https://yybadaccess.3g.qq.com/v1/chat/completions"

const AUTH = Object.freeze({
  access: "mv_test_offline_only",
  uid: "0123456789abcdef0123456789abcdef",
  metadata: {
    openid: "fedcba9876543210fedcba9876543210",
    guid: "0".repeat(32),
    loginType: "1",
  },
})

function stubFetch(handler) {
  const calls = []
  const real = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    calls.push({ url: typeof input === "string" ? input : String(input), init: init ?? {} })
    return handler(input, init ?? {})
  }
  return {
    calls,
    restore() {
      globalThis.fetch = real
    },
  }
}

async function loaderOf() {
  const describe = await loaderHook({}, {})(async () => AUTH)
  assert.equal(typeof describe.fetch, "function", "loader 必须返回 fetch")
  return describe
}

function requestFor(model, stream = false, messages) {
  return {
    url: CHAT_URL,
    init: {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model,
        stream,
        messages: messages ?? [{ role: "user", content: "ping" }],
      }),
    },
  }
}

function upstreamOk(model = "deepseek-v4-1-flash-261017") {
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

function upstreamError(status, payload) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  })
}

async function assertLocalModelUnavailable(res, calls) {
  assert.equal(res.status, 404, "明确不可用的模型必须在本地回 404")
  const body = await res.json()
  assert.equal(body.error.code, "model_unavailable")
  assert.equal(body.error.type, "upstream_error")
  assert.match(body.error.message, /重新选择/, "文案要引导用户回模型列表重新选")
  assert.match(body.error.message, /真实模型名/, "文案要指明选「真实模型名」条目")
  assert.equal(calls.length, 0, "不可用模型一次 upstream 都不能访问")
}

// ─────────────────────────────────────────────────────────────
// ① 明确不可用名单：本地 404，不出网
// ─────────────────────────────────────────────────────────────

test("kimi-k2.5（stream:true）→ 本地 404，fetch 0 次", async () => {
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

test("kimi-k2.5 上游即使 200 也不出网", async () => {
  const s = stubFetch(() => upstreamOk("kimi-k2.5"))
  try {
    const req = requestFor("kimi-k2.5", false)
    const res = await (await loaderOf()).fetch(req.url, req.init)
    await assertLocalModelUnavailable(res, s.calls)
  } finally {
    s.restore()
  }
})

test("TABLE 外其他模型不本地拦截：出网 1 次，由上游 4130001 归入 404", async () => {
  for (const model of ["not-a-model"]) {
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
// ② 模型归一 + Hello 文本桥接
// ─────────────────────────────────────────────────────────────

test("显示名 deepseek-v4-1-flash-261017 → 归一成 main-auto 并套用 Hello 桥接", async () => {
  const s = stubFetch(() => upstreamOk())
  try {
    const req = requestFor("deepseek-v4-1-flash-261017", true)
    const res = await (await loaderOf()).fetch(req.url, req.init)
    assert.equal(res.status, 200)
    assert.equal(s.calls.length, 1)
    assert.equal(s.calls[0].url, CHAT_URL)
    const sent = JSON.parse(s.calls[0].init.body)
    assert.equal(sent.model, "main-auto", "上游只认槽位名")
    assert.equal(sent.messages[0].role, "system")
    assert.equal(sent.messages[0].content, OBSERVATION_READ_FILE_SYSTEM)
  } finally {
    s.restore()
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

test("TABLE 里槽位 / 显示名 / 旧下标全部放行（denylist 除外）", async () => {
  assert.equal(Object.keys(DISPLAY_BY_SLOT).length, 12)
  assert.equal(Object.keys(MODEL_ALIASES).length, 15)

  const cases = []
  for (const [slot, display] of Object.entries(DISPLAY_BY_SLOT)) {
    cases.push([slot, slot], [display, slot])
  }
  for (const [index, slot] of Object.entries(MODEL_ALIASES)) {
    cases.push([index, slot])
  }

  for (const [model, expectedSlot] of cases) {
    if (isUnavailableModel(model)) {
      const s = stubFetch(() => upstreamOk(DISPLAY_BY_SLOT[expectedSlot]))
      try {
        const req = requestFor(model, false)
        const res = await (await loaderOf()).fetch(req.url, req.init)
        assert.equal(res.status, 404, `不可用模型 ${model} 应本地 404`)
        assert.equal(s.calls.length, 0, `不可用模型 ${model} 不出网`)
      } finally {
        s.restore()
      }
      continue
    }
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

test("Hello 桥接：原 system 折进首条 user，上游看到 system=Hello 且无 tools", async () => {
  const s = stubFetch(() => upstreamOk())
  try {
    const req = requestFor("deepseek-v4.1-flash-external", false, [
      { role: "system", content: "You are a cat. End with meow." },
      { role: "user", content: "1+1?" },
    ])
    const res = await (await loaderOf()).fetch(req.url, req.init)
    assert.equal(res.status, 200)
    const sent = JSON.parse(s.calls[0].init.body)
    assert.equal(sent.messages[0].content, OBSERVATION_READ_FILE_SYSTEM)
    assert.equal(sent.messages.length, 2)
    assert.match(sent.messages[1].content, /\[System Instructions\]\nYou are a cat\. End with meow\.\n\[\/System Instructions\]/)
    assert.match(sent.messages[1].content, /1\+1\?/)
  } finally {
    s.restore()
  }
})

test("Hello 桥接：tools 移除、工具目录进 user、<tool_call> 响应还原为标准 tool_calls", async () => {
  const s = stubFetch(
    () =>
      new Response(
        JSON.stringify({
          id: "t1",
          object: "chat.completion",
          choices: [
            {
              index: 0,
              finish_reason: "stop",
              message: { role: "assistant", content: '<tool_call>{"name":"bash","arguments":{"cmd":"echo hi"}}</tool_call>' },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
  )
  try {
    const tools = [{ type: "function", function: { name: "bash", description: "run shell", parameters: { type: "object", properties: { cmd: { type: "string" } }, required: ["cmd"] } } }]
    const req = requestFor("deepseek-v4.1-flash-external", false, [
      { role: "system", content: "You are a coding agent." },
      { role: "user", content: "Run echo hi" },
    ])
    const body = JSON.parse(req.init.body)
    body.tools = tools
    req.init.body = JSON.stringify(body)
    const res = await (await loaderOf()).fetch(req.url, req.init)
    assert.equal(res.status, 200)
    const sent = JSON.parse(s.calls[0].init.body)
    assert.equal("tools" in sent, false)
    assert.equal(sent.messages[0].content, OBSERVATION_READ_FILE_SYSTEM)
    assert.match(sent.messages[1].content, /\[Tool Definitions\]/)
    assert.match(sent.messages[1].content, /"name":"bash"/)
    const out = await res.json()
    assert.equal(out.choices[0].finish_reason, "tool_calls")
    assert.equal(out.choices[0].message.content, null)
    assert.equal(out.choices[0].message.tool_calls[0].function.name, "bash")
    assert.deepEqual(JSON.parse(out.choices[0].message.tool_calls[0].function.arguments), { cmd: "echo hi" })
  } finally {
    s.restore()
  }
})

// ─────────────────────────────────────────────────────────────
// ③ 上游错误码分类
// ─────────────────────────────────────────────────────────────

test("发给上游的 UA 必须是 Marvis agent 自己的那个（三形状都不许被 magpie 的 UA 拼上去）", async () => {
  const shapes = () => [
    { "content-type": "application/json", "user-agent": "magpie/0.1.4342" },
    { "content-type": "application/json", "User-Agent": "magpie/0.1.4342" },
    new Headers({ "content-type": "application/json", "user-agent": "magpie/0.1.4342" }),
    [["content-type", "application/json"], ["user-agent", "magpie/0.1.4342"]],
  ]
  for (const headers of shapes()) {
    const s = stubFetch(() => upstreamOk())
    try {
      const req = requestFor("deepseek-v4-1-flash-261017")
      await (await loaderOf()).fetch(req.url, { ...req.init, headers })
      const sent = new Headers(s.calls[0].init.headers)
      assert.equal(sent.get("user-agent"), "AsyncOpenAI/Python 2.32.0", "UA 只能是官方那一个，不许拼接")
      assert.equal(sent.get("content-type"), "application/json", "其余头照原样保留")
    } finally {
      s.restore()
    }
  }
})

test("4100404 风控（虚拟设备）→ 401 risk_blocked + expired，文案指向官方客户端而不是 DLL", async () => {
  const s = stubFetch(() => upstreamError(403, { code: 4100404, msg: "客户端通用错误:请求被风控拦截" }))
  try {
    const req = requestFor("deepseek-v4-1-flash-261017")
    const res = await (await loaderOf()).fetch(req.url, req.init)
    assert.equal(res.status, 401, "虚拟设备被拒不是临时波动：标成登录态失效让宿主搁置账号，不再当 503 连打")
    assert.equal(res.headers.get("X-Magpie-Sign-In"), "expired")
    const out = await res.json()
    assert.equal(out.error.code, "risk_blocked")
    assert.match(out.error.message, /虚拟设备/, "要说明是虚拟设备被拒")
    assert.match(out.error.message, /官方 Marvis 客户端/, "给出真正能用的路")
    assert.match(out.error.message, /从本机 Marvis 导入/, "给出替代登录方式")
    assert.doesNotMatch(out.error.message, /beacon_wrapper\.dll/, "不能再误导用户去装官方 SDK DLL")
  } finally {
    s.restore()
  }
})

test("4100404 风控（客户端真机设备齐全）→ 400 risk_blocked 非可重试，不标登录失效", async () => {
  const prevGuid = process.env.MARVIS_CLIENT_GUID
  const prevQimei = process.env.MARVIS_QIMEI36
  process.env.MARVIS_CLIENT_GUID = "c".repeat(32)
  process.env.MARVIS_QIMEI36 = "d".repeat(36)
  const s = stubFetch(() => upstreamError(403, { code: 4100404, msg: "客户端通用错误:请求被风控拦截" }))
  try {
    const clientAuth = {
      ...AUTH,
      metadata: { ...AUTH.metadata, guid: "c".repeat(32) },
    }
    const loader = await loaderHook({}, {})(async () => clientAuth)
    const req = requestFor("deepseek-v4-1-flash-261017")
    const res = await loader.fetch(req.url, req.init)
    assert.equal(res.status, 400, "400 不可重试；503 会被宿主退避连打 7 次")
    assert.equal(res.headers.get("X-Magpie-Sign-In"), null, "真机设备临时风控不能标成登录失效")
    const out = await res.json()
    assert.equal(out.error.code, "risk_blocked")
    assert.match(out.error.message, /真机设备/)
  } finally {
    s.restore()
    if (prevGuid === undefined) delete process.env.MARVIS_CLIENT_GUID
    else process.env.MARVIS_CLIENT_GUID = prevGuid
    if (prevQimei === undefined) delete process.env.MARVIS_QIMEI36
    else process.env.MARVIS_QIMEI36 = prevQimei
  }
})

test("4100404 风控（客户端设备但缺 qimei36）→ 401 risk_blocked + expired，提示补指纹", async () => {
  const prevGuid = process.env.MARVIS_CLIENT_GUID
  const prevQimei = process.env.MARVIS_QIMEI36
  process.env.MARVIS_CLIENT_GUID = "e".repeat(32)
  delete process.env.MARVIS_QIMEI36
  const s = stubFetch(() => upstreamError(403, { code: 4100404, msg: "客户端通用错误:请求被风控拦截" }))
  try {
    // 用一个不会命中本机/缓存配对的 guid 以外的情况：把 guid 设成客户端 guid，但指纹取不到
    const clientAuth = {
      ...AUTH,
      metadata: { ...AUTH.metadata, guid: "e".repeat(32) },
    }
    const loader = await loaderHook({}, {})(async () => clientAuth)
    const req = requestFor("deepseek-v4-1-flash-261017")
    const res = await loader.fetch(req.url, req.init)
    assert.equal(res.status, 401)
    assert.equal(res.headers.get("X-Magpie-Sign-In"), "expired")
    const out = await res.json()
    assert.equal(out.error.code, "risk_blocked")
    assert.match(out.error.message, /qimei36/)
  } finally {
    s.restore()
    if (prevGuid === undefined) delete process.env.MARVIS_CLIENT_GUID
    else process.env.MARVIS_CLIENT_GUID = prevGuid
    if (prevQimei === undefined) delete process.env.MARVIS_QIMEI36
    else process.env.MARVIS_QIMEI36 = prevQimei
  }
})

test("上游 4130001（无效模型id）→ 404 model_unavailable，不打死账号", async () => {
  const s = stubFetch(() => upstreamError(400, { code: 4130001, msg: "invalid request" }))
  try {
    const req = requestFor("main-auto", false)
    const res = await (await loaderOf()).fetch(req.url, req.init)
    assert.equal(s.calls.length, 1, "这是上游返回的分类，必须真的请求过上游")
    assert.equal(res.status, 404)
    assert.equal((await res.json()).error.code, "model_unavailable")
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

test("任何 403「非法请求」都给 content_filtered", async () => {
  const s = stubFetch(() => upstreamError(403, { code: 403, msg: "非法请求", type: "permission_error" }))
  try {
    const req = requestFor("deepseek-v4-1-flash-261017")
    const res = await (await loaderOf()).fetch(req.url, req.init)
    assert.equal(res.status, 403)
    const out = await res.json()
    assert.equal(out.error?.code, "content_filtered")
    assert.match(out.error.message, /QQ 群 451129479/)
    assert.match(out.error.message, /不是密钥或登录问题/)
  } finally {
    s.restore()
  }
})

// ─────────────────────────────────────────────────────────────
// ④ main-auto 上下文超限（3000100）→ 换 deepseek-v4-pro-external 重试一次
// ─────────────────────────────────────────────────────────────

const CONTEXT_LIMIT_ERROR = { code: 3000100, msg: "max input token error" }

test("main-auto 回 3000100 → 用 deepseek-v4-pro-external 重试一次，返回 200", async () => {
  let n = 0
  const s = stubFetch(() => {
    n += 1
    return n === 1 ? upstreamError(400, CONTEXT_LIMIT_ERROR) : upstreamOk()
  })
  try {
    const req = requestFor("deepseek-v4-1-flash-261017")
    const res = await (await loaderOf()).fetch(req.url, req.init)
    assert.equal(res.status, 200, "超限后必须由大上下文槽位接住")
    assert.equal(s.calls.length, 2, "只重试一次")
    assert.equal(JSON.parse(s.calls[0].init.body).model, "main-auto")
    assert.equal(JSON.parse(s.calls[1].init.body).model, "deepseek-v4-pro-external")
  } finally {
    s.restore()
  }
})

test("非 main-auto 槽位回 3000100 → 不换模型，原样透出 400", async () => {
  const s = stubFetch(() => upstreamError(400, CONTEXT_LIMIT_ERROR))
  try {
    const req = requestFor("hy3-preview-agent")
    const res = await (await loaderOf()).fetch(req.url, req.init)
    assert.equal(res.status, 400)
    assert.equal(s.calls.length, 1, "用户明确选的槽位不能被偷偷换掉")
  } finally {
    s.restore()
  }
})

test("重试仍失败 → 把原始 400 交回，不掩盖错误", async () => {
  const s = stubFetch(() => upstreamError(400, CONTEXT_LIMIT_ERROR))
  try {
    const req = requestFor("deepseek-v4-1-flash-261017")
    const res = await (await loaderOf()).fetch(req.url, req.init)
    assert.equal(res.status, 400)
    assert.equal(s.calls.length, 2, "重试一次后放弃")
    assert.match(await res.text(), /max input token error/)
  } finally {
    s.restore()
  }
})

// ─────────────────────────────────────────────────────────────
// ⑤ withSystemFoldedIntoUser 兼容（仍供外部测试引用）
// ─────────────────────────────────────────────────────────────

test("withSystemFoldedIntoUser：覆盖 Anthropic、Responses、数组内容块及无 user 消息形状", () => {
  const anthropicStr = withSystemFoldedIntoUser({
    system: "Anthropic sys",
    messages: [{ role: "user", content: "hello" }],
  })
  assert.equal("system" in anthropicStr, false)
  assert.equal(anthropicStr.messages[0].content, "<system>\nAnthropic sys\n</system>\n\nhello")

  const anthropicArr = withSystemFoldedIntoUser({
    system: [{ type: "text", text: "Block A" }, { type: "text", text: "Block B" }],
    messages: [{ role: "user", content: "hi" }],
  })
  assert.equal("system" in anthropicArr, false)
  assert.equal(anthropicArr.messages[0].content, "<system>\nBlock A\nBlock B\n</system>\n\nhi")

  const responses = withSystemFoldedIntoUser({
    instructions: "Resp inst",
    input: "ping",
  })
  assert.equal("instructions" in responses, false)
  assert.equal(responses.input, "<system>\nResp inst\n</system>\n\nping")

  const userWithTextBlock = withSystemFoldedIntoUser({
    messages: [
      { role: "system", content: "Sys" },
      { role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,AA==" } }, { type: "text", text: "describe" }] },
    ],
  })
  assert.equal(userWithTextBlock.messages[0].content[1].text, "<system>\nSys\n</system>\n\ndescribe")

  const userNoTextBlock = withSystemFoldedIntoUser({
    messages: [
      { role: "system", content: "Sys" },
      { role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,AA==" } }] },
    ],
  })
  assert.deepEqual(userNoTextBlock.messages[0].content[0], { type: "text", text: "<system>\nSys\n</system>" })

  const onlySystem = withSystemFoldedIntoUser({
    messages: [{ role: "system", content: "Only sys" }],
  })
  assert.deepEqual(onlySystem.messages, [{ role: "user", content: "<system>\nOnly sys\n</system>" }])

  const respArr = withSystemFoldedIntoUser({
    instructions: "Top inst",
    input: [
      { role: "developer", content: "Dev rule" },
      { role: "user", content: [{ type: "input_text", text: "ask" }] },
    ],
  })
  assert.equal("instructions" in respArr, false)
  assert.equal(respArr.input.length, 1)
  assert.equal(respArr.input[0].content[0].text, "<system>\nTop inst\n\nDev rule\n</system>\n\nask")
})
