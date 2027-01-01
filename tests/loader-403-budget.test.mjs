// tests/loader-403-budget.test.mjs —— 0.3.8 B3 / B4 / P2-1..3 回归锁：
//   · 30m 粘性窗口按 (endpointPath, canonicalModel) 分桶，互不污染
//   · L4 在 /v1/messages 与 /v1/responses 保留各自官方顶层字段
//   · 内容过滤重试预算只计 403 尝试；401/503/404 不消耗后续账号预算、不伪造成 403
//   · 耗尽所有适用内容过滤级别后后续账号 0 出网短路且不重写证据
//   · 兜底重试命中 RISK_BLOCK / AUTH_EXPIRED / MODEL_ISSUE / 其它上游错误立即中止并透出真实错误
//   · 每次尝试续期 caller 预算桶 TTL
//   · first_line_fallback=false 不再连带关闭 L4 / L5；数组 system content 首行识别；相邻 user 合并
//
// 全部离线：mock globalThis.fetch + 临时目录落盘，不访问真实上游、不读写 ~/.cache/magpie。

import test, { afterEach } from "node:test"
import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { loaderHook, withSystemFoldedIntoUser, resetFoldSystemWindow } from "../src/hooks/loader.mjs"

const CHAT_URL = "https://yybadaccess.3g.qq.com/v1/chat/completions"
const MESSAGES_URL = "https://yybadaccess.3g.qq.com/v1/messages"
const RESPONSES_URL = "https://yybadaccess.3g.qq.com/v1/responses"

function makeAuth(ch) {
  const c = String(ch)[0]
  return Object.freeze({
    access: `mv_test_offline_${c}`,
    uid: c.repeat(32),
    metadata: { openid: c.repeat(32), guid: "0".repeat(32), loginType: "2" },
  })
}

const AUTH_1 = makeAuth("a")
const AUTH_2 = makeAuth("b")

let tempDirs = []
function makeTempEvidencePath() {
  const dir = mkdtempSync(join(tmpdir(), "marvis-b4-test-"))
  tempDirs.push(dir)
  return join(dir, "marvis-403-evidence.json")
}

afterEach(() => {
  resetFoldSystemWindow()
  for (const d of tempDirs) {
    try {
      rmSync(d, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
  tempDirs = []
})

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

async function loaderOf(options = {}, switches = {}, auth = AUTH_1) {
  const input = {
    magpie: { option: (_provider, key) => (switches && key in switches ? switches[key] : undefined) },
  }
  const describe = await loaderHook(input, options)(async () => auth)
  assert.equal(typeof describe.fetch, "function")
  return describe
}

function upstreamOk(model = "deepseek-v4-1-flash-261017") {
  return new Response(
    JSON.stringify({
      id: "chatcmpl-b4",
      object: "chat.completion",
      model,
      choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  )
}

function upstreamJson(status, payload) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  })
}

function upstream403(payload = { code: 4100406, msg: "非法请求" }) {
  return upstreamJson(403, payload)
}

function post(url, bodyObj) {
  return {
    url,
    init: {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: typeof bodyObj === "string" ? bodyObj : JSON.stringify(bodyObj),
    },
  }
}

function simpleSystemPayload(model = "deepseek-v4-1-flash-261017", systemText = "You are Claude Code, Anthropic's CLI for Claude.") {
  return {
    model,
    stream: false,
    max_tokens: 128,
    messages: [
      { role: "system", content: systemText },
      { role: "user", content: "ping" },
    ],
  }
}

// ─────────────────────────────────────────────────────────────
// B3 — 30m 前置窗口按 (endpointPath, canonicalModel) 分桶
// ─────────────────────────────────────────────────────────────

test("B3: foldSystem 前置窗口按模型分桶 —— A 模型触发 L2 不污染 B 模型", async () => {
  const s = stubFetch((_url, init) => {
    const b = JSON.parse(init.body)
    const hasSystem = Array.isArray(b.messages) && b.messages.some((m) => m.role === "system" || m.role === "developer")
    if (hasSystem) return upstream403()
    return upstreamOk()
  })
  try {
    const loader = await loaderOf()
    const reqA = post(CHAT_URL, simpleSystemPayload("b3-model-a", "Sys A"))
    const resA = await loader.fetch(reqA.url, reqA.init)
    assert.equal(resA.status, 200)
    const callsAfterA = s.calls.length
    assert.ok(callsAfterA >= 2, "A 模型应经过 403 → 折叠兜底")

    const reqB = post(CHAT_URL, simpleSystemPayload("b3-model-b", "Sys B"))
    const resB = await loader.fetch(reqB.url, reqB.init)
    assert.equal(resB.status, 200)
    const firstB = JSON.parse(s.calls[callsAfterA].init.body)
    assert.equal(
      Array.isArray(firstB.messages) && firstB.messages.some((m) => m.role === "system"),
      true,
      "B 模型首跳必须保留 system 角色，不得被 A 模型的折叠窗口前置改写",
    )
  } finally {
    s.restore()
  }
})

test("B3: muxTools 前置窗口按模型分桶 —— A 模型触发 L3 不污染 B 模型工具列表", async () => {
  const mkTools = () =>
    ["T1", "T2", "T3"].map((name) => ({
      type: "function",
      function: { name, description: name, parameters: { type: "object", properties: {} } },
    }))
  const s = stubFetch((_url, init) => {
    const b = JSON.parse(init.body)
    if (Array.isArray(b.tools) && b.tools.length >= 3) return upstream403()
    return upstreamOk()
  })
  try {
    const loader = await loaderOf()
    const payloadA = { model: "b3-mux-a", stream: false, messages: [{ role: "user", content: "hi" }], tools: mkTools() }
    const reqA = post(CHAT_URL, payloadA)
    const resA = await loader.fetch(reqA.url, reqA.init)
    assert.equal(resA.status, 200)
    const callsAfterA = s.calls.length

    const payloadB = { model: "b3-mux-b", stream: false, messages: [{ role: "user", content: "hi" }], tools: mkTools() }
    const reqB = post(CHAT_URL, payloadB)
    const resB = await loader.fetch(reqB.url, reqB.init)
    assert.equal(resB.status, 200)
    const firstB = JSON.parse(s.calls[callsAfterA].init.body)
    assert.equal(firstB.tools.length, 3, "B 模型首跳必须保留 3 个工具，不得被 A 模型的 mux 窗口前置折叠")
  } finally {
    s.restore()
  }
})

test("B3: cleanShell 前置窗口按模型与端点分桶 —— 不污染其他模型与 /v1/messages", async () => {
  const s = stubFetch((_url, init) => {
    const raw = init.body
    const b = JSON.parse(raw)
    if ("thinking" in b || "metadata" in b || raw.includes("cache_control")) return upstream403()
    return upstreamOk()
  })
  try {
    const loader = await loaderOf()
    // 1) model-a @ chat：L4 清理 metadata/thinking 成功，开启该 (endpoint, model) 窗口
    const payloadA = {
      model: "b3-clean-a",
      stream: false,
      thinking: { type: "adaptive" },
      metadata: { user_id: "u1" },
      messages: [{ role: "user", content: "hi" }],
    }
    const reqA = post(CHAT_URL, payloadA)
    const resA = await loader.fetch(reqA.url, reqA.init)
    assert.equal(resA.status, 200)
    const callsAfterA = s.calls.length

    // 2) model-b @ chat：不同模型，首跳仍带 metadata（不得前置清理）
    const payloadB = {
      model: "b3-clean-b",
      stream: false,
      metadata: { user_id: "u1" },
      messages: [{ role: "user", content: "hi" }],
    }
    const reqB = post(CHAT_URL, payloadB)
    const resB = await loader.fetch(reqB.url, reqB.init)
    assert.equal(resB.status, 200)
    const firstB = JSON.parse(s.calls[callsAfterA].init.body)
    assert.equal("metadata" in firstB, true, "不同模型首跳不得被其它模型的 cleanShell 窗口前置改写")

    // 3) model-a @ /v1/messages：同模型不同端点，首跳仍带 cache_control
    const callsBeforeMessages = s.calls.length
    const payloadMessages = {
      model: "b3-clean-a",
      max_tokens: 64,
      stream: false,
      messages: [
        { role: "user", content: [{ type: "text", text: "hi", cache_control: { type: "ephemeral" } }] },
      ],
    }
    const reqM = post(MESSAGES_URL, payloadMessages)
    const resM = await loader.fetch(reqM.url, reqM.init)
    assert.equal(resM.status, 200)
    const firstMessages = JSON.parse(s.calls[callsBeforeMessages].init.body)
    assert.equal(
      JSON.stringify(firstMessages).includes("cache_control"),
      true,
      "不同端点首跳不得被 chat 端点的 cleanShell 窗口前置改写",
    )
  } finally {
    s.restore()
  }
})

test("B3: scrubIdentity 前置窗口按模型分桶 —— A 模型触发 L5 不污染 B 模型", async () => {
  const s = stubFetch((_url, init) => {
    const raw = init.body
    if (/Claude\s+Code|Anthropic/.test(raw)) return upstream403()
    return upstreamOk()
  })
  try {
    const loader = await loaderOf()
    const bodyA = simpleSystemPayload("b3-scrub-a", "Heading line\nClaude Code identity note.")
    const reqA = post(CHAT_URL, bodyA)
    const resA = await loader.fetch(reqA.url, reqA.init)
    assert.equal(resA.status, 200)
    const callsAfterA = s.calls.length

    const bodyB = simpleSystemPayload("b3-scrub-b", "Heading line\nClaude Code identity note.")
    const reqB = post(CHAT_URL, bodyB)
    const resB = await loader.fetch(reqB.url, reqB.init)
    assert.equal(resB.status, 200)
    const firstB = JSON.parse(s.calls[callsAfterA].init.body)
    assert.equal(/Claude\s+Code/.test(JSON.stringify(firstB)), true, "B 模型首跳不得被 A 模型的 L5 窗口前置清洗")
  } finally {
    s.restore()
  }
})

test("B3: L4 在 /v1/messages 保留 thinking/output_config/stop_sequences/top_k，在 /v1/responses 保留 reasoning/text", async () => {
  const s = stubFetch((_url, init) => {
    const b = JSON.parse(init.body)
    if ("user_extension" in b) return upstream403()
    return upstreamOk()
  })
  try {
    const loader = await loaderOf()

    const messagesBody = {
      model: "b3-keys",
      max_tokens: 256,
      stream: false,
      messages: [{ role: "user", content: "hi" }],
      thinking: { type: "enabled", budget_tokens: 1024 },
      output_config: { effort: "high", format: { type: "json_schema", schema: { type: "object" } } },
      stop_sequences: ["STOP"],
      top_k: 40,
      user_extension: true,
    }
    const reqM = post(MESSAGES_URL, messagesBody)
    const resM = await loader.fetch(reqM.url, reqM.init)
    assert.equal(resM.status, 200)
    const sentM = JSON.parse(s.calls[s.calls.length - 1].init.body)
    assert.deepEqual(sentM.thinking, messagesBody.thinking)
    assert.deepEqual(sentM.output_config, messagesBody.output_config)
    assert.deepEqual(sentM.stop_sequences, ["STOP"])
    assert.equal(sentM.top_k, 40)
    assert.equal("user_extension" in sentM, false)

    const responsesBody = {
      model: "b3-keys",
      input: "hi",
      stream: false,
      reasoning: { effort: "high" },
      text: { format: { type: "json_schema", name: "out", schema: { type: "object" } } },
      user_extension: true,
    }
    const reqR = post(RESPONSES_URL, responsesBody)
    const resR = await loader.fetch(reqR.url, reqR.init)
    assert.equal(resR.status, 200)
    const sentR = JSON.parse(s.calls[s.calls.length - 1].init.body)
    assert.deepEqual(sentR.reasoning, responsesBody.reasoning)
    assert.deepEqual(sentR.text, responsesBody.text)
    assert.equal("user_extension" in sentR, false)
  } finally {
    s.restore()
  }
})

// ─────────────────────────────────────────────────────────────
// B4 — 预算只计内容过滤 403；真实错误不伪转 403；短路不重写证据；TTL 续期
// ─────────────────────────────────────────────────────────────

test("B4: retryBudget=1 时账号 1 的 401 不消耗内容过滤预算，账号 2 仍真实出网拿到 200 且不写证据", async () => {
  const evidencePath = makeTempEvidencePath()
  const s = stubFetch((_url, _init, n) => {
    if (n === 1) return upstreamJson(401, { code: 4100403, msg: "登录态过期" })
    return upstreamOk()
  })
  try {
    const opts = { retryBudget: 1, forbiddenEvidencePath: evidencePath }
    const rawBody = JSON.stringify(simpleSystemPayload())
    const l1 = await loaderOf(opts, {}, AUTH_1)
    const l2 = await loaderOf(opts, {}, AUTH_2)

    const r1 = await l1.fetch(CHAT_URL, post(CHAT_URL, rawBody).init)
    assert.equal(r1.status, 401)
    assert.equal(r1.headers.get("x-magpie-sign-in"), "expired")
    assert.equal(s.calls.length, 1)

    const r2 = await l2.fetch(CHAT_URL, post(CHAT_URL, rawBody).init)
    assert.equal(r2.status, 200, "账号 2 不得被假 403 content_filtered 短路")
    assert.equal(s.calls.length, 2, "账号 2 必须真实出网一次")
    assert.equal(existsSync(evidencePath), false, "401 不得生成 403 内容过滤证据")
  } finally {
    s.restore()
  }
})

for (const [label, makeResp, expectedStatus] of [
  ["401", () => upstreamJson(401, { code: 4100403, msg: "登录态过期" }), 401],
  ["503", () => upstreamJson(503, { msg: "upstream temporarily unavailable" }), 503],
]) {
  test(`B4: 账号 1 初始 ${label} 不消耗内容过滤重试预算，账号 2 仍拥有完整 retryBudget=3`, async () => {
    const evidencePath = makeTempEvidencePath()
    const s = stubFetch((_url, _init, n) => {
      if (n === 1) return makeResp()
      return upstream403()
    })
    try {
      const opts = { retryBudget: 3, forbiddenEvidencePath: evidencePath }
      const rawBody = JSON.stringify(simpleSystemPayload())
      const l1 = await loaderOf(opts, {}, AUTH_1)
      const l2 = await loaderOf(opts, {}, AUTH_2)

      const r1 = await l1.fetch(CHAT_URL, post(CHAT_URL, rawBody).init)
      assert.equal(r1.status, expectedStatus)
      assert.equal(s.calls.length, 1)

      const r2 = await l2.fetch(CHAT_URL, post(CHAT_URL, rawBody).init)
      assert.equal(r2.status, 403)
      assert.equal(s.calls.length, 4, "账号 2 必须拥有完整 3 次内容过滤尝试（L0/L1/L2），而非被前序账户非 403 消耗")
    } finally {
      s.restore()
    }
  })
}

test("B4: 3 跳 403 载荷账号 1 耗尽适用级别后，账号 2 直接短路 0 出网且不重写证据历史", async () => {
  const evidencePath = makeTempEvidencePath()
  const payload = {
    model: "deepseek-v4-1-flash-261017",
    stream: false,
    max_tokens: 64,
    messages: [
      { role: "system", content: "Plain system instructions." },
      { role: "user", content: "hello there" },
    ],
  }
  const s = stubFetch(() => upstream403())
  try {
    const opts = { forbiddenEvidencePath: evidencePath }
    const rawBody = JSON.stringify(payload)
    const l1 = await loaderOf(opts, {}, AUTH_1)
    const l2 = await loaderOf(opts, {}, AUTH_2)

    const r1 = await l1.fetch(CHAT_URL, post(CHAT_URL, rawBody).init)
    assert.equal(r1.status, 403)
    assert.equal(s.calls.length, 6, "L0 + L1 + L2 + L5b + L5c + L5d 即耗尽所有适用内容过滤级别")

    const r2 = await l2.fetch(CHAT_URL, post(CHAT_URL, rawBody).init)
    assert.equal(r2.status, 403)
    assert.equal(s.calls.length, 6, "账号 2 必须 0 出网短路，不得把 6 跳重放到 12 跳")

    const saved = JSON.parse(readFileSync(evidencePath, "utf8"))
    assert.equal(saved.history.length, 1, "短路账号不得重复写入/覆盖证据历史")
    assert.equal(saved.latest.finalUpstream.status, 403)
    assert.equal(saved.latest.budget.shortCircuitedAccounts, 1)
    assert.equal(saved.latest.budget.accountIndex, 2)
  } finally {
    s.restore()
  }
})

for (const c of [
  {
    name: "RISK_BLOCK（4100404）",
    makeRetryResp: () => upstream403({ code: 4100404, msg: "请求被风控拦截" }),
    expectedStatus: 503,
    expectedCode: "risk_blocked",
  },
  {
    name: "AUTH_EXPIRED（401）",
    makeRetryResp: () => upstreamJson(401, { code: 4100403, msg: "登录态过期" }),
    expectedStatus: 401,
    expectedCode: "sign_in_expired",
  },
  {
    name: "MODEL_ISSUE（4130001 无效模型id）",
    makeRetryResp: () => upstreamJson(400, { code: 4130001, msg: "无效模型id" }),
    expectedStatus: 404,
    expectedCode: "model_unavailable",
  },
  {
    name: "其它上游 500 错误（5104002）",
    makeRetryResp: () => upstreamJson(500, { code: 5104002, msg: "RPC error" }),
    expectedStatus: 500,
    expectedCode: null,
  },
]) {
  test(`B4: 兜底重试命中 ${c.name} 立即中止并透出真实错误（不轰炸 L2–L5、不伪报 403 content_filtered）`, async () => {
    const evidencePath = makeTempEvidencePath()
    const s = stubFetch((_url, _init, n) => {
      if (n === 1) return upstream403()
      return c.makeRetryResp()
    })
    try {
      const loader = await loaderOf({ forbiddenEvidencePath: evidencePath })
      const req = post(CHAT_URL, simpleSystemPayload())
      const res = await loader.fetch(req.url, req.init)

      assert.equal(s.calls.length, 2, "L0 403 后仅应执行 L1 一次即因真实错误中止，不得继续轰炸 L2–L5")
      assert.equal(res.status, c.expectedStatus)
      if (c.expectedCode) {
        const data = await res.json()
        assert.equal(data.error?.code, c.expectedCode)
      } else {
        const text = await res.text()
        assert.match(text, /RPC error/)
      }
      if (c.expectedStatus === 401) {
        assert.equal(res.headers.get("x-magpie-sign-in"), "expired")
      }
      assert.equal(existsSync(evidencePath), false, "真实上游错误不得被记为 403 内容过滤证据")
    } finally {
      s.restore()
    }
  })
}

test("B4: 每次尝试续期 caller 预算桶 TTL —— 慢速多跳后下一账号复用同一预算桶而非重新开桶放大", async () => {
  const evidencePath = makeTempEvidencePath()
  const realNow = Date.now
  let fakeNow = 1_700_000_000_000
  Date.now = () => fakeNow

  const s = stubFetch((_url, _init, n) => {
    if (n === 1) {
      fakeNow += 1000
      return upstream403()
    }
    if (n === 2) {
      // 慢速一跳：单跳超过 15s TTL；新实现会在收到响应后继续续期
      fakeNow += 20000
      return upstreamJson(401, { code: 4100403, msg: "登录态过期" })
    }
    fakeNow += 1000
    return upstream403()
  })
  try {
    const opts = { forbiddenEvidencePath: evidencePath }
    const rawBody = JSON.stringify(simpleSystemPayload())
    const l1 = await loaderOf(opts, {}, AUTH_1)
    const l2 = await loaderOf(opts, {}, AUTH_2)

    const r1 = await l1.fetch(CHAT_URL, post(CHAT_URL, rawBody).init)
    assert.equal(r1.status, 401)
    assert.equal(s.calls.length, 2, "账号 1：L0 403 后 L1 收到 401 立即中止")

    // 此时已过 21s > 15s；若 TTL 未随尝试续期，账号 2 会新开预算桶并拿到 9 跳
    const r2 = await l2.fetch(CHAT_URL, post(CHAT_URL, rawBody).init)
    assert.equal(r2.status, 403)
    assert.equal(s.calls.length, 9, "账号 2 必须复用同一预算桶：已有 2 次内容过滤尝试，最多再打 7 次（总 9，而非 2+9=11）")
  } finally {
    Date.now = realNow
    s.restore()
  }
})

// ─────────────────────────────────────────────────────────────
// P2-1 / P2-2 / P2-3
// ─────────────────────────────────────────────────────────────

test("P2-1: withSystemFoldedIntoUser 在 [user, assistant, system, user] 场景合并相邻 user 轮次", () => {
  const out = withSystemFoldedIntoUser({
    messages: [
      { role: "user", content: "u1" },
      { role: "assistant", content: "a1" },
      { role: "system", content: "mid rule" },
      { role: "user", content: "u2" },
    ],
  })
  assert.deepEqual(
    out.messages.map((m) => m.role),
    ["user", "assistant", "user"],
    "不得产生连续两条 role:user",
  )
  assert.equal(out.messages[2].content, "<system>\nmid rule\n</system>\n\nu2")
})

test("P2-2: 数组形态 system content 已改写首行时 L1 跳过，不白打一次", async () => {
  const evidencePath = makeTempEvidencePath()
  const s = stubFetch(() => upstream403())
  try {
    const loader = await loaderOf({ forbiddenEvidencePath: evidencePath })
    const body = {
      model: "deepseek-v4-1-flash-261017",
      stream: false,
      messages: [
        {
          role: "system",
          content: [{ type: "text", text: "You are Marvis, Tencent's AI assistant.\nSecond line stays." }],
        },
        { role: "user", content: "ping" },
      ],
    }
    const req = post(CHAT_URL, body)
    const res = await loader.fetch(req.url, req.init)
    assert.equal(res.status, 403)
    assert.equal(s.calls.length, 5, "应跳过 L1（首行已是兜底句），仅 L0 + L2 折叠 + L5b 官方信封 + L5c 官方模板 + L5d 原生契约共 5 次")
    const saved = JSON.parse(readFileSync(evidencePath, "utf8"))
    const l1 = saved.latest.attempts.find((a) => a.level === "L1_first_line")
    assert.equal(l1?.skipped, true)
    assert.equal(l1?.skipReason, "already_matching_or_no_system")
  } finally {
    s.restore()
  }
})

test("P2-3: first_line_fallback=false 不再连带关闭 L4 clean_shell_fallback", async () => {
  const s = stubFetch((_url, init) => {
    const b = JSON.parse(init.body)
    if ("thinking" in b || "metadata" in b) return upstream403()
    return upstreamOk()
  })
  try {
    const loader = await loaderOf({}, { first_line_fallback: false })
    const body = {
      model: "deepseek-v4-1-flash-261017",
      stream: false,
      thinking: { type: "enabled" },
      metadata: { user_id: "u1" },
      messages: [{ role: "user", content: "ping" }],
    }
    const req = post(CHAT_URL, body)
    const res = await loader.fetch(req.url, req.init)
    assert.equal(res.status, 200)
    assert.equal(s.calls.length, 2, "L0 403 后 L4 外壳清理仍应生效")
    const sent = JSON.parse(s.calls[1].init.body)
    assert.equal("thinking" in sent, false)
    assert.equal("metadata" in sent, false)
  } finally {
    s.restore()
  }
})

test("P2-3: first_line_fallback=false 不再连带关闭 L5 scrub_identity_fallback", async () => {
  const s = stubFetch((_url, init) => {
    const raw = init.body
    if (/Claude\s+Code|Anthropic/.test(raw)) return upstream403()
    return upstreamOk()
  })
  try {
    const loader = await loaderOf({}, { first_line_fallback: false })
    const body = {
      model: "deepseek-v4-1-flash-261017",
      stream: false,
      system: "You are Claude Code, Anthropic's CLI for Claude.\nSecond line stays.",
      messages: [{ role: "user", content: "ping" }],
    }
    const req = post(CHAT_URL, body)
    const res = await loader.fetch(req.url, req.init)
    assert.equal(res.status, 200)
    assert.equal(s.calls.length, 2, "L0 403 后 L5 身份词清洗仍应生效")
    const sent = JSON.parse(s.calls[1].init.body)
    assert.equal(/Claude\s+Code|Anthropic/.test(JSON.stringify(sent)), false)
  } finally {
    s.restore()
  }
})
