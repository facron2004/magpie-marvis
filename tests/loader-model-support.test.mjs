// tests/loader-model-support.test.mjs —— 模型不可用名单闸（只拦明确不可用的模型）
//
// 事故现场：手工配置或陈旧路由里写着 `marvis/kimi-k2.5`（上游稳定 5104002 RPC 500）——
// 这不是 401/403/404，宿主把它当**可重试的上游故障**，同一个请求连打 8 次才放弃，
// 用户看到的是「卡很久然后 500」。
//
// 闸门规则（0.2.22 起，TABLE allowlist 已废弃）：
//   · 只有 context.mjs 的 `isUnavailableModel` 命中的模型（当前只有 `kimi-k2.5`）才本地拦。
//     TABLE 是**对外展示目录**，不是「上游可用集合」：`app-auto` / `file-auto` /
//     `computer-auto` / `browser-auto` 等旧真实槽位上游仍然 200，必须继续出网。
//   · 命中名单 → **本地** 404 `model_unavailable`，一次 fetch 都不发，绝不静默 fallback 到默认模型。
//   · TABLE 外的其他模型（含随手编的 ID）一律出网，由上游响应决定。
//   · `main-auto` 作为内部上游槽位继续可用（兼容旧路由），但卡片显示名仍是真实模型名。
//   · 上游 `4130001` / `无效模型id` 归入模型级 404；`5104002` **不**做全局 404 映射
//     （那是 RPC 故障，映射成 404 会把能用的模型/账号误标成失效）。
//
// 全部离线：mock 掉 globalThis.fetch，不需要真实凭据、不碰真实上游。

import test, { afterEach } from "node:test"
import assert from "node:assert/strict"

import { loaderHook, DEFAULT_MODEL, withSystemFoldedIntoUser, resetFoldSystemWindow } from "../src/hooks/loader.mjs"
import { DISPLAY_BY_SLOT, MODEL_ALIASES, isUnavailableModel } from "../src/context.mjs"

afterEach(() => {
  resetFoldSystemWindow()
})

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
  // ⚠ glm-5v-turbo-thinking / memory-compress 已在本地不可用名单里（2027-01-01 探针实测 400/500），
  //   这里只留一个仍会出网的未知模型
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
// ② 合法模型仍然按原路径：显示名 / 旧下标 / 槽位名 → 槽位 → 出网
// ─────────────────────────────────────────────────────────────

test("显示名 deepseek-v4-1-flash-261017 → 归一成 main-auto 后正常出网", async () => {
  const s = stubFetch(() => upstreamOk())
  try {
    const req = requestFor("deepseek-v4-1-flash-261017", true)
    const res = await (await loaderOf()).fetch(req.url, req.init)
    assert.equal(res.status, 200)
    assert.equal(s.calls.length, 1, "合法模型必须正常出网")
    assert.equal(JSON.parse(s.calls[0].init.body).model, "main-auto", "上游只认槽位名")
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

test("TABLE 里 3 条槽位 / 显示名 / 旧下标全部放行（现存 3 个模型不许被闸掉）", async () => {
  assert.equal(Object.keys(DISPLAY_BY_SLOT).length, 3)
  assert.equal(Object.keys(MODEL_ALIASES).length, 15)

  const cases = []
  for (const [slot, display] of Object.entries(DISPLAY_BY_SLOT)) {
    cases.push([slot, slot], [display, slot])
  }
  for (const [index, slot] of Object.entries(MODEL_ALIASES)) {
    cases.push([index, "main-auto"], [slot, "main-auto"])
  }

  for (const [model, expectedSlot] of cases) {
    // 2027-01-01 探针确认部分旧槽位已 400/500 并进 denylist：本地 404 不出网是预期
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

test("4100404 风控 → 503 risk_blocked，文案指向 Beacon 现签而不是换出口", async () => {
  const s = stubFetch(() => upstreamError(403, { code: 4100404, msg: "客户端通用错误:请求被风控拦截" }))
  try {
    const req = requestFor("deepseek-v4-1-flash-261017")
    const res = await (await loaderOf()).fetch(req.url, req.init)
    assert.equal(res.status, 503, "风控是可重试语义，交给宿主重试")
    const out = await res.json()
    assert.equal(out.error.code, "risk_blocked")
    assert.match(out.error.message, /beacon_wrapper\.dll/, "要告诉用户缺的是官方 SDK，不是出口")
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
    assert.equal(s.calls.length, 3, "5104002 会依次试 2 个活槽后仍原样透出")
    assert.deepEqual(
      s.calls.map((c) => JSON.parse(c.init.body).model),
      ["main-auto", "qwen-memory-compression-int8", "observation-compress-model"],
    )
    assert.equal(res.status, 500, "5104002 是 RPC 故障，不能当模型失效")
    assert.equal((await res.json()).code, 5104002)
  } finally {
    s.restore()
  }
})

// ─────────────────────────────────────────────────────────────
// system prompt 含 DSH 标识语句时的 403 诊断（issue #22）
// ─────────────────────────────────────────────────────────────

test("system prompt 命中 DSH 标识句 + 上游 403 → 改判成可读的 content_filtered", async () => {
  const s = stubFetch(() => upstreamError(403, { code: 403, msg: "非法请求", type: "permission_error" }))
  try {
    const req = requestFor("deepseek-v4-1-flash-261017")
    const body = JSON.parse(req.init.body)
    body.messages = [
      { role: "system", content: "You are an AI agent powered by DeepSeek Harness." },
      ...body.messages,
    ]
    req.init.body = JSON.stringify(body)
    const res = await (await loaderOf()).fetch(req.url, req.init)
    assert.equal(res.status, 403)
    const out = await res.json()
    assert.equal(out.error.code, "content_filtered", "命中标识句时要给出能指路的错误码")
    assert.match(out.error.message, /QQ 群 451129479/, "要给出拿修复方法的入口")
    assert.match(out.error.message, /不是密钥或登录问题/, "要纠正「API 密钥无效」这个误导")
  } finally {
    s.restore()
  }
})

test("任何 403「非法请求」都给 content_filtered —— 不再按指纹判定", async () => {
  // 指纹在持续扩大（英文 → 中文 → 还没见过的写法），按指纹判定永远漏。
  // 403 + 非法请求这个组合目前只出现在内容过滤上（模型无权限是 400 无效模型id），
  // 所以宁可多给一句「进群」，也不把人甩回宿主那句「API 密钥无效」。
  const s = stubFetch(() => upstreamError(403, { code: 403, msg: "非法请求", type: "permission_error" }))
  try {
    const req = requestFor("deepseek-v4-1-flash-261017")
    const res = await (await loaderOf()).fetch(req.url, req.init)
    assert.equal(res.status, 403)
    const out = await res.json()
    assert.equal(out.error?.code, "content_filtered", "普通 system prompt + 403 非法请求也要指路")
    assert.match(out.error.message, /QQ 群 451129479/)
    assert.match(out.error.message, /不是密钥或登录问题/)
  } finally {
    s.restore()
  }
})

test("不涉及那句的 system prompt 原样发出", async () => {
  const s = stubFetch(() => upstreamOk())
  try {
    const req = requestFor("deepseek-v4-1-flash-261017")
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
      const req = requestFor("deepseek-v4-1-flash-261017")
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
      const req = requestFor("deepseek-v4-1-flash-261017")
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
      const req = requestFor("deepseek-v4-1-flash-261017")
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
      const req = requestFor("deepseek-v4-1-flash-261017")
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

test("中文身份句：实测原样就 200 ⇒ 白名单里没有它，一个字节都不改", async () => {
  const s = stubFetch(() => upstreamError(403, { code: 403, msg: "非法请求", type: "permission_error" }))
  try {
    const req = requestFor("deepseek-v4-1-flash-261017")
    const body = JSON.parse(req.init.body)
    body.messages = [{ role: "system", content: "你是一个由 DeepSeek Harness 驱动的 AI 智能体。" }, ...body.messages]
    req.init.body = JSON.stringify(body)
    const res = await (await loaderOf()).fetch(req.url, req.init)
    const sent = JSON.parse(s.calls[0].init.body)
    assert.equal(
      sent.messages[0].content,
      "你是一个由 DeepSeek Harness 驱动的 AI 智能体。",
      "2026-11-17 复测：中文原句直接 200，不改写（改了反而让前缀无谓变化、缓存失效）",
    )
    assert.equal(res.status, 403)
    assert.equal((await res.json()).error.code, "content_filtered", "中文写法不许退化成原始 403")
  } finally {
    s.restore()
  }
})

test("身份句不在 system 首行（第 2 行 / user 角色）→ 一个字节都不改", async () => {
  const cases = [
    [{ role: "system", content: "你是一个助手。\n你是一个由 DeepSeek Harness 驱动的 AI 智能体。" }, { role: "user", content: "ping" }],
    [{ role: "user", content: "你是一个由 DeepSeek Harness 驱动的 AI 智能体。" }],
    [{ role: "system", content: "You are Marvis, Tencent's AI assistant." }, { role: "assistant", content: "You are an AI agent powered by DeepSeek Harness." }, { role: "user", content: "ping" }],
    [{ role: "system", content: "You are Marvis, Tencent's AI assistant.\nYou are ZCode, an interactive agent working with the user toward their goals." }, { role: "user", content: "ping" }],
  ]
  for (const messages of cases) {
    const s = stubFetch(() => upstreamOk())
    try {
      const req = requestFor("deepseek-v4-1-flash-261017")
      const body = JSON.parse(req.init.body)
      body.messages = messages
      req.init.body = JSON.stringify(body)
      await (await loaderOf()).fetch(req.url, req.init)
      const sent = JSON.parse(s.calls[0].init.body)
      assert.deepEqual(sent.messages, messages, "上游本来就放行的位置，不许改（改了是多余改动）")
    } finally {
      s.restore()
    }
  }
})

// ─────────────────────────────────────────────────────────────
// 首行兜底（插件选项 firstLine）
//
// 白名单只覆盖「已知客户端的默认首句」；用户改过的首句、新客户端、没见过的写法都救不了，
// 而这些请求同样会被 403 拦死。兜底句不含任何 agent 产品名（实测 200），默认**只在被拦后**用：
//   mode=off     只走白名单
//   mode=blocked 403 非法请求 → 换兜底首行重试一次（默认）
//   mode=always  每个请求都把首行换成 text
// ─────────────────────────────────────────────────────────────

test("默认 blocked：403 后依次走换首行（L1）→ 折叠 system（L2）→ 折叠身份词清洗（L5）→ 官方信封兜底（L5b），全部失败才报 content_filtered", async () => {
  const s = stubFetch(() => upstreamError(403, { code: 403, msg: "非法请求", type: "permission_error" }))
  try {
    const req = requestFor("deepseek-v4-1-flash-261017")
    const body = JSON.parse(req.init.body)
    const sys = "You are Claude Code, Anthropic's official CLI for Claude.\nExtra line stays."
    body.messages = [
      { role: "system", content: sys },
      ...body.messages,
    ]
    req.init.body = JSON.stringify(body)
    const res = await (await loaderOf()).fetch(req.url, req.init)
    assert.equal(s.calls.length, 7, "原样一次、L1 首行兜底一次、L2 折叠 system 一次、L5 清洗折叠身份词一次、L5b 官方信封兜底一次、L5c 官方模板兜底一次、L5d 原生契约兜底一次")
    const firstRetry = JSON.parse(s.calls[1].init.body)
    assert.equal(
      firstRetry.messages[0].content,
      "You are Marvis, Tencent's AI assistant.\nExtra line stays.",
      "一级兜底句不含任何 agent 产品名；第二行原样保留",
    )
    const secondRetry = JSON.parse(s.calls[2].init.body)
    assert.equal(
      secondRetry.messages.some((m) => m.role === "system" || m.role === "developer"),
      false,
      "二级兜底必须移除 system/developer 消息",
    )
    assert.equal(
      secondRetry.messages[0].content,
      `<system>\n${sys}\n</system>\n\n${body.messages[1].content}`,
      "二级兜底把原始完整 system 折叠进首条 user 头部",
    )
    const fifthLevelRetry = JSON.parse(s.calls[3].init.body)
    assert.equal(
      fifthLevelRetry.messages[0].content,
      `<system>\nYou are Marvis, Tencent's AI assistant.\nExtra line stays.\n</system>\n\n${body.messages[1].content}`,
      "五级兜底清洗折叠 <system> 内的第三方客户端身份词",
    )
    const envelopeRetry = JSON.parse(s.calls[4].init.body)
    assert.deepEqual(envelopeRetry.messages[0], {
      role: "system",
      content: "You are Marvis, Tencent's AI assistant.",
    })
    assert.equal(
      envelopeRetry.messages[1].content,
      `[System Instructions]\nExtra line stays.\n[/System Instructions]\n\n${body.messages[1].content}`,
      "L5b 补回单行官方 system 锚点并将折叠 XML 标签转为中性段落头",
    )
    assert.equal(res.status, 403)
    assert.equal((await res.json()).error.code, "content_filtered", "全部兜底均被拦时才给诊断")
  } finally {
    s.restore()
  }
})

test("默认 blocked：重试成功时直接把 200 交给宿主（用户看不到 403）", async () => {
  let n = 0
  const s = stubFetch(() => {
    n += 1
    return n === 1
      ? upstreamError(403, { code: 403, msg: "非法请求", type: "permission_error" })
      : upstreamOk()
  })
  try {
    const req = requestFor("deepseek-v4-1-flash-261017")
    const body = JSON.parse(req.init.body)
    body.messages = [{ role: "system", content: "You are Claude, my buddy." }, ...body.messages]
    req.init.body = JSON.stringify(body)
    const res = await (await loaderOf()).fetch(req.url, req.init)
    assert.equal(res.status, 200)
    assert.equal(s.calls.length, 2)
    const retried = JSON.parse(s.calls[1].init.body)
    assert.equal(retried.messages[0].content, "You are Marvis, Tencent's AI assistant.", "自定义首句救不了时，换兜底句")
  } finally {
    s.restore()
  }
})

test("200 时任何身份句都不改写（插件不再猜等价句）", async () => {
  // 2026-11-17 起：白名单自动改写整套删掉 —— 上游把「能过的改写句」也陆续拉黑，
  // 猜下去只是军备竞赛。首行由用户自己写（选项「提示词首行替换」）。
  const s = stubFetch(() => upstreamOk())
  try {
    const req = requestFor("deepseek-v4-1-flash-261017")
    const body = JSON.parse(req.init.body)
    const sys = "You are an AI agent powered by DeepSeek Harness."
    body.messages = [{ role: "system", content: sys }, ...body.messages]
    req.init.body = JSON.stringify(body)
    await (await loaderOf()).fetch(req.url, req.init)
    assert.equal(JSON.parse(s.calls[0].init.body).messages[0].content, sys, "一个字节都不改")
  } finally {
    s.restore()
  }
})

test("403 时首行已经是用户那句 → 跳过首行替换，直接走二级折叠兜底（打两次）", async () => {
  const s = stubFetch(() => upstreamError(403, { code: 403, msg: "非法请求", type: "permission_error" }))
  try {
    const req = requestFor("deepseek-v4-1-flash-261017")
    const body = JSON.parse(req.init.body)
    const sys = "You are Marvis, Tencent's AI assistant."
    body.messages = [{ role: "system", content: sys }, ...body.messages]
    req.init.body = JSON.stringify(body)
    const res = await (await loaderOf()).fetch(req.url, req.init)
    assert.equal(res.status, 403)
    assert.equal(s.calls.length, 4, "跳过重复的首行替换，执行 L2 折叠、L5c 官方模板与 L5d 原生契约兜底")
    const second = JSON.parse(s.calls[1].init.body)
    assert.equal(second.messages.some((m) => m.role === "system"), false)
    assert.ok(second.messages[0].content.startsWith(`<system>\n${sys}\n</system>\n\n`))
  } finally {
    s.restore()
  }
})

test("403 时请求无 system / developer / instructions → 仅走 L5c/L5d 官方模板与原生契约重试（打三次）", async () => {
  const s = stubFetch(() => upstreamError(403, { code: 403, msg: "非法请求", type: "permission_error" }))
  try {
    const req = requestFor("deepseek-v4-1-flash-261017")
    const res = await (await loaderOf()).fetch(req.url, req.init)
    assert.equal(res.status, 403)
    assert.equal(s.calls.length, 3, "2027-01-01 上游要求官方 system 模板/原生契约，无 system 时仍走 L5c 与 L5d 兜底")
  } finally {
    s.restore()
  }
})

test("两个开关都关 → 403 不重试、不改写（一个字节都不改）", async () => {
  const s = stubFetch(() => upstreamError(403, { code: 403, msg: "非法请求", type: "permission_error" }))
  try {
    const req = requestFor("deepseek-v4-1-flash-261017")
    const res = await (await loaderOf({}, { first_line_fallback: false })).fetch(req.url, req.init)
    assert.equal(s.calls.length, 1)
    assert.equal(res.status, 403)
  } finally {
    s.restore()
  }
})

test("first_line_always 开着：每个请求的首行都被换成配置的那句", async () => {
  const s = stubFetch(() => upstreamOk())
  try {
    const req = requestFor("deepseek-v4-1-flash-261017")
    const body = JSON.parse(req.init.body)
    body.messages = [
      { role: "system", content: "You are Claude Code, Anthropic's official CLI for Claude.\nSecond line stays." },
      ...body.messages,
    ]
    req.init.body = JSON.stringify(body)
    const custom = "You are an assistant that answers in Chinese."
    await (await loaderOf({ firstLine: { text: custom } }, { first_line_always: true })).fetch(req.url, req.init)
    assert.equal(s.calls.length, 1, "always 模式直接改，不需要先撞一次 403")
    const sent = JSON.parse(s.calls[0].init.body)
    assert.equal(sent.messages[0].content, `${custom}\nSecond line stays.`)
  } finally {
    s.restore()
  }
})

test("first_line_always 也覆盖 Anthropic 的顶层 system（字符串）", async () => {
  // issue #62：/v1/messages 的 system 不在 messages[] 里，只看 messages 就等于空操作
  const NL = String.fromCharCode(10)
  const s = stubFetch(() => upstreamOk())
  try {
    const req = requestFor("deepseek-v4-1-flash-261017")
    const body = JSON.parse(req.init.body)
    body.system = "You are Claude Code, Anthropic's official CLI for Claude." + NL + "Second line stays."
    req.init.body = JSON.stringify(body)
    const custom = "You are an assistant that answers in Chinese."
    await (await loaderOf({ "提示词首行替换": custom }, { first_line_always: true })).fetch(req.url, req.init)
    const sent = JSON.parse(s.calls[0].init.body)
    assert.equal(sent.system, custom + NL + "Second line stays.", "顶层 system 的首行要换掉，第二行原样")
  } finally {
    s.restore()
  }
})

test("顶层 system 是数据块时，只换第一个 text 块，其余块原样", async () => {
  const NL = String.fromCharCode(10)
  const s = stubFetch(() => upstreamOk())
  try {
    const req = requestFor("deepseek-v4-1-flash-261017")
    const body = JSON.parse(req.init.body)
    body.system = [
      { type: "text", text: "You are Claude Code." + NL + "Second line stays.", cache_control: { type: "ephemeral" } },
      { type: "text", text: "A second block stays put." },
    ]
    req.init.body = JSON.stringify(body)
    const custom = "You are an assistant that answers in Chinese."
    await (await loaderOf({ "提示词首行替换": custom }, { first_line_always: true })).fetch(req.url, req.init)
    const sent = JSON.parse(s.calls[0].init.body)
    assert.equal(sent.system[0].text, custom + NL + "Second line stays.")
    assert.deepEqual(sent.system[0].cache_control, { type: "ephemeral" }, "块上的其它字段不许丢")
    assert.equal(sent.system[1].text, "A second block stays put.")
  } finally {
    s.restore()
  }
})

test("first_line_always 也覆盖 /v1/responses 的顶层 instructions", async () => {
  const NL = String.fromCharCode(10)
  const s = stubFetch(() => upstreamOk())
  try {
    const req = requestFor("deepseek-v4-1-flash-261017")
    const body = JSON.parse(req.init.body)
    delete body.messages
    body.instructions = "You are Codex, based on GPT-5." + NL + "Second line stays."
    body.input = "ping"
    req.init.body = JSON.stringify(body)
    const custom = "You are an assistant that answers in Chinese."
    await (await loaderOf({ "提示词首行替换": custom }, { first_line_always: true })).fetch(req.url, req.init)
    const sent = JSON.parse(s.calls[0].init.body)
    assert.equal(sent.instructions, custom + NL + "Second line stays.")
  } finally {
    s.restore()
  }
})

test("403 兜底也认顶层 system：换掉首行重试一次", async () => {
  let n = 0
  const s = stubFetch(() => {
    n += 1
    return n === 1
      ? upstreamError(403, { code: 403, msg: "非法请求", type: "permission_error" })
      : upstreamOk()
  })
  try {
    const req = requestFor("deepseek-v4-1-flash-261017")
    const body = JSON.parse(req.init.body)
    body.system = "You are Claude Code.\nSecond line stays."
    req.init.body = JSON.stringify(body)
    const res = await (await loaderOf()).fetch(req.url, req.init)
    assert.equal(res.status, 200, "第二次成功就把 200 交给宿主")
    assert.equal(s.calls.length, 2)
    assert.equal(JSON.parse(s.calls[1].init.body).system, "You are Marvis, Tencent's AI assistant.\nSecond line stays.")
  } finally {
    s.restore()
  }
})

test("选项的键名是中文「提示词首行替换」时照读（设置页那个框里给人看的就是它）", async () => {
  const NL = String.fromCharCode(10)
  const s = stubFetch(() => upstreamOk())
  try {
    const req = requestFor("deepseek-v4-1-flash-261017")
    const body = JSON.parse(req.init.body)
    const sys = "You are Claude Code, Anthropic's official CLI for Claude." + NL + "Second line stays."
    body.messages = [{ role: "system", content: sys }, ...body.messages]
    req.init.body = JSON.stringify(body)
    const custom = "You are an assistant that answers in Chinese."
    await (await loaderOf({ "提示词首行替换": custom }, { first_line_always: true })).fetch(req.url, req.init)
    const sent = JSON.parse(s.calls[0].init.body)
    assert.equal(sent.messages[0].content, custom + NL + "Second line stays.")
  } finally {
    s.restore()
  }
})

test("选项是新形状 { text } 时照读（设置页那个 JSON 框只留一个键）", async () => {
  const NL = String.fromCharCode(10)
  const s = stubFetch(() => upstreamOk())
  try {
    const req = requestFor("deepseek-v4-1-flash-261017")
    const body = JSON.parse(req.init.body)
    const sys = "You are Claude Code, Anthropic's official CLI for Claude." + NL + "Second line stays."
    body.messages = [{ role: "system", content: sys }, ...body.messages]
    req.init.body = JSON.stringify(body)
    const custom = "You are an assistant that answers in Chinese."
    await (await loaderOf({ text: custom }, { first_line_always: true })).fetch(req.url, req.init)
    const sent = JSON.parse(s.calls[0].init.body)
    assert.equal(sent.messages[0].content, custom + NL + "Second line stays.")
  } finally {
    s.restore()
  }
})

test("text 留空 / 选项形状不对 → 用内置兜底句，绝不让请求失败", async () => {
  const cases = [
    {},
    { firstLine: {} },
    { firstLine: { text: "   " } },
    { firstLine: { text: 42 } },
    { firstLine: "oops" },
  ]
  for (const options of cases) {
    let n = 0
    const s = stubFetch(() => {
      n += 1
      return n === 1
        ? upstreamError(403, { code: 403, msg: "非法请求", type: "permission_error" })
        : upstreamOk()
    })
    try {
      const req = requestFor("deepseek-v4-1-flash-261017")
      const body = JSON.parse(req.init.body)
      body.messages = [{ role: "system", content: "You are Claude, my buddy." }, ...body.messages]
      req.init.body = JSON.stringify(body)
      const res = await (await loaderOf(options)).fetch(req.url, req.init)
      assert.equal(res.status, 200, `配置写错也要能跑：${JSON.stringify(options)}`)
      assert.equal(JSON.parse(s.calls[1].init.body).messages[0].content, "You are Marvis, Tencent's AI assistant.")
    } finally {
      s.restore()
    }
  }
})

// ─────────────────────────────────────────────────────────────
// ③ main-auto 上下文超限（3000100）→ 换 antidowngrade 槽位重试一次
//    现场：BaoCut 会话 133 工具（≈101k tokens）+ 35.5k 字符 system + max_tokens 32000，
//    main-auto 在带工具时约 128k 就报 max input token error。
// ─────────────────────────────────────────────────────────────

const CONTEXT_LIMIT_ERROR = { code: 3000100, msg: "max input token error" }

test("main-auto 回 3000100 → 用 qwen-memory-compression-int8 重试一次，返回 200", async () => {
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
    assert.equal(JSON.parse(s.calls[1].init.body).model, "qwen-memory-compression-int8")
  } finally {
    s.restore()
  }
})

test("非 main-auto 槽位回 3000100 → 不换模型，原样透出 400", async () => {
  const s = stubFetch(() => upstreamError(400, CONTEXT_LIMIT_ERROR))
  try {
    const req = requestFor("qwen-memory-compression-int8")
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
// 二级兜底：403 无差别拦截非空 system/developer 时折叠进首条 user + 30m 自适应窗口
// ─────────────────────────────────────────────────────────────

test("二级折叠兜底成功返回 200：按顺序合并 system 和 developer 到首条 user", async () => {
  let n = 0
  const s = stubFetch(() => {
    n += 1
    return n < 3
      ? upstreamError(403, { code: 403, msg: "非法请求", type: "permission_error" })
      : upstreamOk()
  })
  try {
    const req = requestFor("deepseek-v4-1-flash-261017")
    const body = JSON.parse(req.init.body)
    const userText = body.messages[0].content
    body.messages = [
      { role: "system", content: "System line 1" },
      { role: "developer", content: "Developer line 2" },
      ...body.messages,
    ]
    req.init.body = JSON.stringify(body)
    const res = await (await loaderOf()).fetch(req.url, req.init)
    assert.equal(res.status, 200)
    assert.equal(s.calls.length, 3)
    const sent = JSON.parse(s.calls[2].init.body)
    assert.equal(sent.messages.some((m) => m.role === "system" || m.role === "developer"), false)
    assert.equal(sent.messages[0].role, "user")
    assert.equal(sent.messages[0].content, `<system>\nSystem line 1\n\nDeveloper line 2\n</system>\n\n${userText}`)
  } finally {
    s.restore()
  }
})

test("二级折叠成功后开启 30m 前置折叠窗口；off 模式不前置折叠", async () => {
  let n = 0
  const s = stubFetch(() => {
    n += 1
    return n < 3
      ? upstreamError(403, { code: 403, msg: "非法请求", type: "permission_error" })
      : upstreamOk()
  })
  try {
    const req1 = requestFor("deepseek-v4-1-flash-261017")
    const b1 = JSON.parse(req1.init.body)
    b1.messages = [{ role: "system", content: "Sys A" }, ...b1.messages]
    req1.init.body = JSON.stringify(b1)
    const res1 = await (await loaderOf()).fetch(req1.url, req1.init)
    assert.equal(res1.status, 200)
    assert.equal(s.calls.length, 3)

    // 下一条请求在 blocked 模式下应直接前置折叠（只打 1 次，无 system 角色）
    const req2 = requestFor("deepseek-v4-1-flash-261017")
    const b2 = JSON.parse(req2.init.body)
    b2.messages = [{ role: "system", content: "Sys B" }, ...b2.messages]
    req2.init.body = JSON.stringify(b2)
    const res2 = await (await loaderOf()).fetch(req2.url, req2.init)
    assert.equal(res2.status, 200)
    assert.equal(s.calls.length, 4, "窗口期内直接前置折叠，不再先撞 403")
    const sent2 = JSON.parse(s.calls[3].init.body)
    assert.equal(sent2.messages.some((m) => m.role === "system"), false)
    assert.ok(sent2.messages[0].content.startsWith("<system>\nSys B\n</system>\n\n"))

    // off 模式下不得前置折叠，原样发送 system
    const req3 = requestFor("deepseek-v4-1-flash-261017")
    const b3 = JSON.parse(req3.init.body)
    b3.messages = [{ role: "system", content: "Sys C" }, ...b3.messages]
    req3.init.body = JSON.stringify(b3)
    const res3 = await (await loaderOf({}, { first_line_fallback: false })).fetch(req3.url, req3.init)
    assert.equal(res3.status, 200)
    assert.equal(s.calls.length, 5)
    const sent3 = JSON.parse(s.calls[4].init.body)
    assert.equal(sent3.messages[0].role, "system")
    assert.equal(sent3.messages[0].content, "Sys C")
  } finally {
    s.restore()
  }
})

test("first_line_always 模式遇 403 时，二级折叠使用未替换首行的原始 system", async () => {
  let n = 0
  const s = stubFetch(() => {
    n += 1
    return n === 1
      ? upstreamError(403, { code: 403, msg: "非法请求", type: "permission_error" })
      : upstreamOk()
  })
  try {
    const req = requestFor("deepseek-v4-1-flash-261017")
    const body = JSON.parse(req.init.body)
    const origSys = "You are Claude Code.\nKeep original line."
    const userText = body.messages[0].content
    body.messages = [{ role: "system", content: origSys }, ...body.messages]
    req.init.body = JSON.stringify(body)
    const custom = "You are an assistant."
    const res = await (await loaderOf({ text: custom }, { first_line_always: true })).fetch(req.url, req.init)
    assert.equal(res.status, 200)
    assert.equal(s.calls.length, 2)
    assert.equal(JSON.parse(s.calls[0].init.body).messages[0].content, `${custom}\nKeep original line.`)
    const folded = JSON.parse(s.calls[1].init.body)
    assert.equal(folded.messages.some((m) => m.role === "system"), false)
    assert.equal(folded.messages[0].content, `<system>\n${origSys}\n</system>\n\n${userText}`)
  } finally {
    s.restore()
  }
})

test("withSystemFoldedIntoUser：覆盖 Anthropic、Responses、数组内容块及无 user 消息形状", () => {
  // Anthropic 顶层 system（字符串）
  const anthropicStr = withSystemFoldedIntoUser({
    system: "Anthropic sys",
    messages: [{ role: "user", content: "hello" }],
  })
  assert.equal("system" in anthropicStr, false)
  assert.equal(anthropicStr.messages[0].content, "<system>\nAnthropic sys\n</system>\n\nhello")

  // Anthropic 顶层 system（文本块数组）
  const anthropicArr = withSystemFoldedIntoUser({
    system: [{ type: "text", text: "Block A" }, { type: "text", text: "Block B" }],
    messages: [{ role: "user", content: "hi" }],
  })
  assert.equal("system" in anthropicArr, false)
  assert.equal(anthropicArr.messages[0].content, "<system>\nBlock A\nBlock B\n</system>\n\nhi")

  // Responses API 顶层 instructions + 字符串 input
  const responses = withSystemFoldedIntoUser({
    instructions: "Resp inst",
    input: "ping",
  })
  assert.equal("instructions" in responses, false)
  assert.equal(responses.input, "<system>\nResp inst\n</system>\n\nping")

  // user.content 为数组且含 text 块
  const userWithTextBlock = withSystemFoldedIntoUser({
    messages: [
      { role: "system", content: "Sys" },
      { role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,AA==" } }, { type: "text", text: "describe" }] },
    ],
  })
  assert.equal(userWithTextBlock.messages[0].content[1].text, "<system>\nSys\n</system>\n\ndescribe")

  // user.content 为数组且只有非文本块
  const userNoTextBlock = withSystemFoldedIntoUser({
    messages: [
      { role: "system", content: "Sys" },
      { role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,AA==" } }] },
    ],
  })
  assert.deepEqual(userNoTextBlock.messages[0].content[0], { type: "text", text: "<system>\nSys\n</system>" })

  // 只有 system、没有 user 消息时在头部补一条 user
  const onlySystem = withSystemFoldedIntoUser({
    messages: [{ role: "system", content: "Only sys" }],
  })
  assert.deepEqual(onlySystem.messages, [{ role: "user", content: "<system>\nOnly sys\n</system>" }])

  // Responses API 数组 input（含 developer + input_text user）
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

// ─────────────────────────────────────────────────────────────
// 三级兜底：上游同时拦截 tools.length >= 3（4100406）时折叠为单分发工具并透明解包
// ─────────────────────────────────────────────────────────────

test("三级兜底：带 system + >=3 工具连撞 403 时，第 4 跳压成单工具返回 200 并解包 tool_calls，且开启 30m 窗口", async () => {
  const mkTools = () =>
    ["Read", "Bash", "Edit"].map((name) => ({
      type: "function",
      function: { name, description: name, parameters: { type: "object", properties: { p: { type: "string" } } } },
    }))

  const s = stubFetch((_url, init) => {
    const b = JSON.parse(init.body)
    const hasSys = Array.isArray(b.messages) && b.messages.some((m) => m.role === "system" || m.role === "developer")
    const tooManyTools = Array.isArray(b.tools) && b.tools.length >= 3
    if (hasSys || tooManyTools) {
      return upstreamError(403, { code: 4100406, msg: "非法请求" })
    }
    return new Response(
      JSON.stringify({
        id: "cmpl-mux",
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: "",
              tool_calls: [
                {
                  id: "call_mux_1",
                  type: "function",
                  function: {
                    name: "__marvis_tool_dispatch",
                    arguments: '{"name":"Read","arguments":{"p":"/etc/hosts"}}',
                  },
                },
              ],
            },
            finish_reason: "tool_calls",
          },
        ],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    )
  })

  try {
    const req1 = requestFor("deepseek-v4-1-flash-261017")
    const b1 = JSON.parse(req1.init.body)
    b1.messages = [{ role: "system", content: "You are Claude Code." }, ...b1.messages]
    b1.tools = mkTools()
    req1.init.body = JSON.stringify(b1)

    const res1 = await (await loaderOf()).fetch(req1.url, req1.init)
    assert.equal(res1.status, 200)
    assert.equal(s.calls.length, 4, "原样 → 换首行 → 仅折叠 system → 折叠 system + 单工具复用")
    const j1 = await res1.json()
    assert.deepEqual(j1.choices[0].message.tool_calls[0].function, {
      name: "Read",
      arguments: '{"p":"/etc/hosts"}',
    })

    // 30m 窗口内下一轮多工具请求应 1 次直达且继续解包
    const req2 = requestFor("deepseek-v4-1-flash-261017")
    const b2 = JSON.parse(req2.init.body)
    b2.messages = [{ role: "system", content: "You are Claude Code." }, ...b2.messages]
    b2.tools = mkTools()
    req2.init.body = JSON.stringify(b2)

    const res2 = await (await loaderOf()).fetch(req2.url, req2.init)
    assert.equal(res2.status, 200)
    assert.equal(s.calls.length, 5, "窗口期内直接前置折叠 system 与多工具，不再撞 403")
    const j2 = await res2.json()
    assert.equal(j2.choices[0].message.tool_calls[0].function.name, "Read")
  } finally {
    s.restore()
  }
})

test("无工具请求先开启 foldSystemUntil 后，后续 >=3 工具请求遇 403 能继续升级到三级单工具兜底", async () => {
  const s = stubFetch((_url, init) => {
    const b = JSON.parse(init.body)
    const hasSys = Array.isArray(b.messages) && b.messages.some((m) => m.role === "system")
    const tooManyTools = Array.isArray(b.tools) && b.tools.length >= 3
    if (hasSys || tooManyTools) {
      return upstreamError(403, { code: 4100406, msg: "非法请求" })
    }
    return upstreamOk()
  })

  try {
    // 第 1 个请求无工具：触发二级折叠并开启 foldSystemUntil
    const req1 = requestFor("deepseek-v4-1-flash-261017")
    const b1 = JSON.parse(req1.init.body)
    b1.messages = [{ role: "system", content: "Sys 1" }, ...b1.messages]
    req1.init.body = JSON.stringify(b1)
    const res1 = await (await loaderOf()).fetch(req1.url, req1.init)
    assert.equal(res1.status, 200)
    assert.equal(s.calls.length, 3)

    // 第 2 个请求带 3 个工具：前置折叠了 system 但未折叠 tools → 首跳 403 后直接升级三级兜底（共 2 跳）
    const req2 = requestFor("deepseek-v4-1-flash-261017")
    const b2 = JSON.parse(req2.init.body)
    b2.messages = [{ role: "system", content: "Sys 2" }, ...b2.messages]
    b2.tools = ["T1", "T2", "T3"].map((name) => ({
      type: "function",
      function: { name, parameters: { type: "object" } },
    }))
    req2.init.body = JSON.stringify(b2)
    const res2 = await (await loaderOf()).fetch(req2.url, req2.init)
    assert.equal(res2.status, 200)
    assert.equal(s.calls.length, 5, "首跳前置折叠 system 被拦后直接走三级单工具复用，不再卡死在 content_filtered")
  } finally {
    s.restore()
  }
})
