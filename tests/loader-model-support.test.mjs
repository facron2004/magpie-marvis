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

test("旧显示名 deepseek-v4-1-flash-261017 仍归一成 main-auto（旧路由不被打断）", async () => {
  const s = stubFetch(() => upstreamOk())
  try {
    const req = requestFor("deepseek-v4-1-flash-261017", true)
    const res = await (await loaderOf()).fetch(req.url, req.init)
    assert.equal(res.status, 200)
    assert.equal(s.calls.length, 1, "旧显示名必须仍然出网")
    assert.equal(JSON.parse(s.calls[0].init.body).model, "main-auto")
  } finally {
    s.restore()
  }
})

test("旧防降级显示名 deepseek-v4-1-flash-261017-antidowngrade → deepseek-v4.1-flash-external", async () => {
  const s = stubFetch(() => upstreamOk())
  try {
    const req = requestFor("deepseek-v4-1-flash-261017-antidowngrade", true)
    const res = await (await loaderOf()).fetch(req.url, req.init)
    assert.equal(res.status, 200)
    assert.equal(s.calls.length, 1)
    assert.equal(JSON.parse(s.calls[0].init.body).model, "deepseek-v4.1-flash-external")
  } finally {
    s.restore()
  }
})

test("已下架的 deepseek-v4.1-flash-external 槽位仍放行出网（下架 ≠ 本地拦截）", async () => {
  // 0.2.64 把老模型 external 移出目录，但槽位上游仍 200（2026-12-30 探针复测）：
  // 不在 UNAVAILABLE_MODEL_IDS 里，绝不能本地 404 —— 那才是打断已有路由。
  const s = stubFetch(() => upstreamOk())
  try {
    const req = requestFor("deepseek-v4.1-flash-external", false)
    const res = await (await loaderOf()).fetch(req.url, req.init)
    assert.equal(res.status, 200)
    assert.equal(s.calls.length, 1, "下架槽位必须照常出网")
    assert.equal(JSON.parse(s.calls[0].init.body).model, "deepseek-v4.1-flash-external")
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

test("TABLE 里 6 条槽位 / 显示名 / 旧下标全部放行（当前正常的 6 个模型不许被闸掉）", async () => {
  assert.equal(Object.keys(DISPLAY_BY_SLOT).length, 6)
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
// system prompt 含 DSH 标识语句时的 403 诊断（issue #22）
// ─────────────────────────────────────────────────────────────

test("上游 403 非法请求（4100406）→ 返回不可重试 400 upstream_request_rejected，不甩锅首行或 QQ 群", async () => {
  const s = stubFetch(() => upstreamError(403, { code: 4100406, msg: "非法请求" }))
  try {
    const req = requestFor("auto")
    const body = JSON.parse(req.init.body)
    body.messages = [
      { role: "system", content: "You are an AI agent powered by DeepSeek Harness." },
      ...body.messages,
    ]
    req.init.body = JSON.stringify(body)
    const res = await (await loaderOf()).fetch(req.url, req.init)
    assert.equal(s.calls.length, 1, "不再做 3 次改首行重发")
    const sent = JSON.parse(s.calls[0].init.body)
    assert.equal(sent.messages[0].role, "user", "system 角色转成 user")
    assert.equal(sent.messages[0].content, "You are an AI agent powered by DeepSeek Harness.", "内容原样保留")
    assert.equal(res.status, 400, "参数级拒绝返回不可重试 400，避免宿主按 503 重试 7 次")
    const out = await res.json()
    assert.equal(out.error.code, "upstream_request_rejected")
    assert.equal(out.error.type, "invalid_request_error")
    assert.doesNotMatch(out.error.message, /QQ 群|提示词首行替换|首行请自己写/)
  } finally {
    s.restore()
  }
})

test("转换后仍遇到普通 403「非法请求」→ 同样只打一次，返回 400 准确说明", async () => {
  const s = stubFetch(() => upstreamError(403, { code: 403, msg: "非法请求", type: "permission_error" }))
  try {
    const req = requestFor("auto")
    const res = await (await loaderOf()).fetch(req.url, req.init)
    assert.equal(s.calls.length, 1)
    assert.equal(res.status, 400)
    const out = await res.json()
    assert.equal(out.error?.code, "upstream_request_rejected")
    assert.match(out.error.message, /账号登录和额度均正常/)
    assert.match(out.error.message, /无需重新登录或修改提示词/)
    assert.doesNotMatch(out.error.message, /QQ|群|451129479|首行|首句|身份|指纹/)
  } finally {
    s.restore()
  }
})

test("不涉及那句的 system prompt 原样发出", async () => {
  const s = stubFetch(() => upstreamOk())
  try {
    const req = requestFor("auto")
    const body = JSON.parse(req.init.body)
    body.messages = [{ role: "system", content: "You are Marvis, Tencent's AI assistant." }, ...body.messages]
    req.init.body = JSON.stringify(body)
    await (await loaderOf()).fetch(req.url, req.init)
    const sent = JSON.parse(s.calls[0].init.body)
    assert.equal(sent.messages[0].content, "You are Marvis, Tencent's AI assistant.")
  } finally {
    s.restore()
  }
})

test("用户已经在 DSH 侧修好（连字符 / 破折号 / 关掉整句）→ 插件一个字节都不改", async () => {
  // 这是「门禁」而不是「无差别替换」的关键：只认会被拦的原始形态，用户的修复必须原样保留
  const alreadyFixed = [
    "You are an AI agent powered by DeepSeek-Harness. Your working directory is /repo.",
    "You are an AI agent powered by DeepSeek — Harness. Your working directory is /repo.",
    "You are a coding agent powered by the deepseek model.",
  ]
  for (const text of alreadyFixed) {
    const s = stubFetch(() => upstreamOk())
    try {
      const req = requestFor("auto")
      const body = JSON.parse(req.init.body)
      body.messages = [{ role: "system", content: text }, ...body.messages]
      req.init.body = JSON.stringify(body)
      await (await loaderOf()).fetch(req.url, req.init)
      const sent = JSON.parse(s.calls[0].init.body)
      assert.equal(
        sent.messages[0].content,
        text,
        `已经修过的形态不许再动：${text.slice(0, 42)}…`,
      )
    } finally {
      s.restore()
    }
  }
})
// ─────────────────────────────────────────────────────────────
// Claude Code 身份句的 403 诊断（issue #26，错误码 4100406）
// ─────────────────────────────────────────────────────────────

// ─────────────────────────────────────────────────────────────
// 同一类内容过滤：Codex Desktop / Claude Desktop 的身份句
//
// 2026-11-15 直打上游实测（只换 system prompt 第一句，其余完全一样）：
//   Codex 原句 → 403；`Codex-CLI` → 200
//   Claude 原句 → 403；`Claude-Code` → 200
//
// ⚠ 2026-11-17 **复测：连字符形态失效了**（`Codex-CLI` / `Claude-Code` 都是 403，
//   见 issue #36 的表）。上游认的是**第一句的形状** —— `You are <产品名>` 当主语就拦，
//   插什么字符都不管用；**拆主语**才放行：
//     `You are a coding agent, running in the Codex CLI, …` → 200
//     `You are an agent, Claude Code, …` → 200（`Claude-Code` / 裸 `You are Claude.` 同样 200）
//   所以改写改成「插一个逗号 + 泛指名词」，名字一个字符都不删。
// ─────────────────────────────────────────────────────────────

test("已经改成「拆主语」形态的请求 → 一个字节都不改（幂等）", async () => {
  const alreadyFixed = [
    "You are a coding agent, running in the Codex CLI, a terminal-based coding assistant.",
    "You are a coding agent, running in the Codex-CLI, a terminal-based coding assistant.",
    "You are an agent, Claude Code, Anthropic's official CLI for Claude, running within the Claude Agent SDK.",
    "You are an agent, Claude-Code, Anthropic's official CLI for Claude.",
    "You are Z-Code, an interactive agent working with the user toward their goals.",
  ]
  for (const text of alreadyFixed) {
    const s = stubFetch(() => upstreamOk())
    try {
      const req = requestFor("auto")
      const body = JSON.parse(req.init.body)
      body.messages = [{ role: "system", content: text }, ...body.messages]
      req.init.body = JSON.stringify(body)
      await (await loaderOf()).fetch(req.url, req.init)
      const sent = JSON.parse(s.calls[0].init.body)
      assert.equal(sent.messages[0].content, text, `已经修过的形态不许再动：${text.slice(0, 42)}…`)
    } finally {
      s.restore()
    }
  }
})
test("用户自己改过的首句（不在白名单里）→ 一个字节都不动", async () => {
  // 用户可能已经按群里/旧建议手改过首句，或客户端自己换了措辞。
  // 这类请求改了也不一定对，还可能和他的改动打架、让前缀缓存反复失效 ⇒ 只诊断，不改写。
  const custom = [
    "You are Claude, my pair-programming buddy. Be concise.",
    "You are Claude Code, Anthropic's official CLI for Claude — but with our house rules.",
    "You are a coding agent running in the Codex CLI, a terminal-based coding assistant, for Acme Corp.",
    "You are ZCode, a helpful coding assistant for our monorepo.",
  ]
  for (const text of custom) {
    const s = stubFetch(() => upstreamOk())
    try {
      const req = requestFor("auto")
      const body = JSON.parse(req.init.body)
      body.messages = [{ role: "system", content: text }, ...body.messages]
      req.init.body = JSON.stringify(body)
      await (await loaderOf()).fetch(req.url, req.init)
      const sent = JSON.parse(s.calls[0].init.body)
      assert.equal(sent.messages[0].content, text, `改过的首句不许动：${text.slice(0, 40)}…`)
    } finally {
      s.restore()
    }
  }
})

// ─────────────────────────────────────────────────────────────
// ZCode 身份句（issue #38，2026-11-17 直打上游实测）
//   `You are ZCode, an interactive agent working with the user toward their goals.` → 403
//   `You are ZCode.`                                                              → 403
//   `You are Z-Code, an interactive agent working with the user toward their goals.` → 200
//   `You are Zed, …` / `You are Marvis, Tencent's AI assistant.`                              → 200
// ⇒ 判据仍是**字面量 `ZCode`**（连字符形态在有空格可换的这条上照样有效），
//   与 0.2.38 那条「连字符失效、改成换句式」的 DSH 结论不是一回事，别把两条混成一条。
// ⚠ ZCode 的系统提示词不可配置（issue #38 原话），用户侧没有可行修法 ——
//   不改写就等于这个客户端在插件里彻底不能用。
// ─────────────────────────────────────────────────────────────

test("无关的首句（Zed / helpful assistant）不许被 ZCode 那条规则误伤", async () => {
  const unrelated = [
    "You are Zed, an interactive agent working with the user toward their goals.",
    "You are Marvis, Tencent's AI assistant.",
  ]
  for (const text of unrelated) {
    const s = stubFetch(() => upstreamOk())
    try {
      const req = requestFor("auto")
      const body = JSON.parse(req.init.body)
      body.messages = [{ role: "system", content: text }, ...body.messages]
      req.init.body = JSON.stringify(body)
      await (await loaderOf()).fetch(req.url, req.init)
      const sent = JSON.parse(s.calls[0].init.body)
      assert.equal(sent.messages[0].content, text, `上游本来就放行，改了是多余改动：${text.slice(0, 32)}…`)
    } finally {
      s.restore()
    }
  }
})

// ─────────────────────────────────────────────────────────────
// 中文 / 本地化身份句（2026-11-16 复测）
//
// 判据是「**system 首行 + 词对 + 单个空格**」，不是「三句英文模板」：
//   system 第 1 行 `你是一个由 DeepSeek Harness 驱动的 AI 智能体。`   → 403 非法请求
//   system 第 1 行 全小写 / 句末加 !                               → 403
//   system 第 2 行 / user 角色里的同一句                            → 200
// ⇒ 旧版只认英文整句，中文写法既不改写也不诊断，用户看到的是原始 403
//   （宿主再翻成「API 密钥无效」）—— 这就是本条用例要锁住的回归。
// ─────────────────────────────────────────────────────────────

test("中文 system 内容转 user 角色原样发出；若上游仍回 403 非法请求则只打一次返回 400", async () => {
  const s = stubFetch(() => upstreamError(403, { code: 4100406, msg: "非法请求" }))
  try {
    const req = requestFor("auto")
    const body = JSON.parse(req.init.body)
    body.messages = [{ role: "system", content: "你是一个由 DeepSeek Harness 驱动的 AI 智能体。" }, ...body.messages]
    req.init.body = JSON.stringify(body)
    const res = await (await loaderOf()).fetch(req.url, req.init)
    const sent = JSON.parse(s.calls[0].init.body)
    assert.equal(sent.messages[0].role, "user")
    assert.equal(
      sent.messages[0].content,
      "你是一个由 DeepSeek Harness 驱动的 AI 智能体。",
      "中文原句内容不改写，只转换角色",
    )
    assert.equal(s.calls.length, 1)
    assert.equal(res.status, 400)
    assert.equal((await res.json()).error.code, "upstream_request_rejected")
  } finally {
    s.restore()
  }
})

test("身份句在第 2 行 / user / assistant 角色 → 文本内容不动（system 角色统一转 user）", async () => {
  const cases = [
    [{ role: "system", content: "你是一个助手。\n你是一个由 DeepSeek Harness 驱动的 AI 智能体。" }, { role: "user", content: "ping" }],
    [{ role: "user", content: "你是一个由 DeepSeek Harness 驱动的 AI 智能体。" }],
    [{ role: "system", content: "You are Marvis, Tencent's AI assistant." }, { role: "assistant", content: "You are an AI agent powered by DeepSeek Harness." }, { role: "user", content: "ping" }],
    [{ role: "system", content: "You are Marvis, Tencent's AI assistant.\nYou are ZCode, an interactive agent working with the user toward their goals." }, { role: "user", content: "ping" }],
  ]
  for (const messages of cases) {
    const s = stubFetch(() => upstreamOk())
    try {
      const req = requestFor("auto")
      const body = JSON.parse(req.init.body)
      body.messages = messages
      req.init.body = JSON.stringify(body)
      await (await loaderOf()).fetch(req.url, req.init)
      const sent = JSON.parse(s.calls[0].init.body)
      const expected = messages.map((m) => (m.role === "system" ? { ...m, role: "user" } : m))
      assert.deepEqual(sent.messages, expected)
      assert.ok(sent.messages.every((m) => m.role !== "system"), "出网请求不能再含 system 角色")
    } finally {
      s.restore()
    }
  }
})

// ─────────────────────────────────────────────────────────────
// system → user 角色转换与不可重试拒绝分类（2026-12-28）
// ─────────────────────────────────────────────────────────────

test("默认只转换 system 角色为 user，不改首行内容、不重发", async () => {
  const s = stubFetch(() => upstreamError(403, { code: 4100406, msg: "非法请求" }))
  try {
    const req = requestFor("auto")
    const body = JSON.parse(req.init.body)
    body.messages = [
      { role: "system", content: "You are Claude Code, Anthropic's official CLI for Claude.\nExtra line stays." },
      ...body.messages,
    ]
    req.init.body = JSON.stringify(body)
    const res = await (await loaderOf()).fetch(req.url, req.init)
    assert.equal(s.calls.length, 1, "转换后仍被上游拒绝时不在插件内重发")
    const sent = JSON.parse(s.calls[0].init.body)
    assert.equal(sent.messages[0].role, "user")
    assert.equal(sent.messages[0].content, "You are Claude Code, Anthropic's official CLI for Claude.\nExtra line stays.")
    assert.equal(res.status, 400)
    assert.equal((await res.json()).error.code, "upstream_request_rejected")
  } finally {
    s.restore()
  }
})

test("上游非参数类故障（如 RPC 500）原样透出，不做首行重发", async () => {
  const s = stubFetch(() => new Response('{"code":5104002,"msg":"rpc error"}', { status: 500 }))
  try {
    const req = requestFor("auto")
    const body = JSON.parse(req.init.body)
    body.messages = [{ role: "system", content: "You are Claude, my buddy." }, ...body.messages]
    req.init.body = JSON.stringify(body)
    const res = await (await loaderOf()).fetch(req.url, req.init)
    assert.equal(res.status, 500)
    assert.equal(s.calls.length, 1)
  } finally {
    s.restore()
  }
})

test("200 时 system 只转换角色为 user，身份句文本一个字节都不改", async () => {
  const s = stubFetch(() => upstreamOk())
  try {
    const req = requestFor("auto")
    const body = JSON.parse(req.init.body)
    const sys = "You are an AI agent powered by DeepSeek Harness."
    body.messages = [{ role: "system", content: sys }, ...body.messages]
    req.init.body = JSON.stringify(body)
    await (await loaderOf()).fetch(req.url, req.init)
    assert.equal(JSON.parse(s.calls[0].init.body).messages[0].role, "user")
    assert.equal(JSON.parse(s.calls[0].init.body).messages[0].content, sys, "内容一个字节都不改")
  } finally {
    s.restore()
  }
})

test("首行本身是兜底句且上游仍 403 非法请求 → 只打一次返回 400", async () => {
  const s = stubFetch(() => upstreamError(403, { code: 4100406, msg: "非法请求" }))
  try {
    const req = requestFor("auto")
    const body = JSON.parse(req.init.body)
    body.messages = [{ role: "system", content: "You are Marvis, Tencent's AI assistant." }, ...body.messages]
    req.init.body = JSON.stringify(body)
    const res = await (await loaderOf()).fetch(req.url, req.init)
    assert.equal(res.status, 400)
    assert.equal(s.calls.length, 1)
  } finally {
    s.restore()
  }
})

test("历史开关 first_line_fallback 残留不影响 4100406：只打一次返回 400，文案干净无群号无首行甩锅", async () => {
  const s = stubFetch(() => upstreamError(403, { code: 4100406, msg: '非法请求' }))
  try {
    const req = requestFor("auto")
    const res = await (await loaderOf({}, { first_line_fallback: false })).fetch(req.url, req.init)
    assert.equal(s.calls.length, 1)
    assert.equal(res.status, 400)
    const out = await res.json()
    assert.equal(out.error.code, "upstream_request_rejected")
    assert.equal(out.error.type, "invalid_request_error")
    assert.match(out.error.message, /无需重新登录或修改提示词/)
    assert.doesNotMatch(out.error.message, /QQ|群|451129479|首行|首句|身份|指纹/)
  } finally {
    s.restore()
  }
})

test("历史首行选项/开关一律忽略：messages 的 system 原样保留正文，只把角色转成 user", async () => {
  const NL = String.fromCharCode(10)
  const sys = 'You are Claude Code, Anthropic\'s official CLI for Claude.' + NL + 'Second line stays.'
  const custom = 'You are an assistant that answers in Chinese.'
  const legacyCombos = [
    [{ firstLine: { text: custom } }, { first_line_always: true }],
    [{ "提示词首行替换": custom }, { first_line_always: true }],
    [{ text: custom }, { first_line_always: true }],
    [{}, { first_line_fallback: true, first_line_always: true }],
  ]
  for (const [opts, switches] of legacyCombos) {
    const s = stubFetch(() => upstreamOk())
    try {
      const req = requestFor("auto")
      const body = JSON.parse(req.init.body)
      body.messages = [{ role: 'system', content: sys }, ...body.messages]
      req.init.body = JSON.stringify(body)
      const res = await (await loaderOf(opts, switches)).fetch(req.url, req.init)
      assert.equal(res.status, 200)
      assert.equal(s.calls.length, 1)
      const sent = JSON.parse(s.calls[0].init.body)
      assert.equal(sent.messages[0].role, "user")
      assert.equal(sent.messages[0].content, sys, "首行一个字都不改，与旧选项配置无关")
    } finally {
      s.restore()
    }
  }
})

test("历史首行选项不改 Anthropic 顶层 system 与 /responses instructions 文本", async () => {
  const NL = String.fromCharCode(10)
  const custom = "You are an assistant that answers in Chinese."
  // Anthropic /messages
  {
    const s = stubFetch(() => upstreamOk())
    try {
      const req = requestFor("auto")
      const body = JSON.parse(req.init.body)
      body.system = 'You are Claude Code.' + NL + 'Second line stays.'
      req.init.body = JSON.stringify(body)
      await (await loaderOf({ "提示词首行替换": custom }, { first_line_always: true })).fetch(req.url, req.init)
      const sent = JSON.parse(s.calls[0].init.body)
      assert.equal(sent.system, body.system)
    } finally {
      s.restore()
    }
  }
  // Responses /responses
  {
    const s = stubFetch(() => upstreamOk())
    try {
      const req = requestFor("auto")
      const body = JSON.parse(req.init.body)
      delete body.messages
      body.instructions = 'You are Codex, based on GPT-5.' + NL + 'Second line stays.'
      body.input = [{ role: 'system', content: 'Rules stay.' }, { role: 'user', content: 'ping' }]
      req.init.body = JSON.stringify(body)
      await (await loaderOf({ text: custom }, { first_line_always: true })).fetch(req.url, req.init)
      const sent = JSON.parse(s.calls[0].init.body)
      assert.equal(sent.instructions, body.instructions)
      assert.deepEqual(sent.input.map((m) => m.role), ["user", "user"])
      assert.equal(sent.input[0].content, "Rules stay.")
    } finally {
      s.restore()
    }
  }
})

test("loader 源码与 package.json 中不再残留 QQ 群号或首行兜底文案", async () => {
  const { readFileSync } = await import("node:fs")
  const { fileURLToPath } = await import("node:url")
  const loaderSrc = readFileSync(new URL('../src/hooks/loader.mjs', import.meta.url), 'utf8')
  assert.ok(!loaderSrc.includes('451129479'), 'loader.mjs 不得出现 QQ 群号')
  assert.ok(!/QQ\s*群/.test(loaderSrc), 'loader.mjs 不得引导用户去 QQ 群')
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.deepEqual(pkg.magpie?.options ?? {}, {})
})
