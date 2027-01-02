// tests/loader-403-l4-l5.test.mjs —— 0.3.7 新型 403（4100406）L4/L5 兜底、中途 system 就地折叠、跨账号重试预算与脱敏观测单测
//
// 全部离线：mock globalThis.fetch + 临时目录落盘，不访问真实上游、不读写 ~/.cache/magpie。

import test, { afterEach } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  loaderHook,
  withSystemFoldedIntoUser,
  resetFoldSystemWindow,
  getFallbackWindowState,
  DEFAULT_RETRY_BUDGET,
} from "../src/hooks/loader.mjs"
import { withCleanShell, withIdentityScrubbed, scrubIdentityText } from "../src/marvis/request-sanitize.mjs"
import { parseAndSanitizeUpstreamError } from "../src/marvis/forbidden-evidence.mjs"

const CHAT_URL = "https://yybadaccess.3g.qq.com/v1/chat/completions"

function makeAuth(openidHexChar) {
  const ch = String(openidHexChar)[0]
  return Object.freeze({
    access: `mv_test_offline_${ch}`,
    uid: ch.repeat(32),
    metadata: {
      openid: ch.repeat(32),
      guid: "0".repeat(32),
      loginType: "2",
    },
  })
}

const AUTH_1 = makeAuth("a")
const AUTH_2 = makeAuth("b")
const AUTH_3 = makeAuth("c")

let tempDirs = []

function makeTempEvidencePath() {
  const dir = mkdtempSync(join(tmpdir(), "marvis-403-test-"))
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
    magpie: {
      option: (_provider, key) => (switches && key in switches ? switches[key] : undefined),
    },
  }
  const describe = await loaderHook(input, options)(async () => auth)
  assert.equal(typeof describe.fetch, "function")
  return describe
}

function upstreamOk(model = "deepseek-v4-1-flash-261017") {
  return new Response(
    JSON.stringify({
      id: "chatcmpl-037",
      object: "chat.completion",
      model,
      choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  )
}

function upstreamMuxToolOk(toolName = "Read", argsObj = { path: "CLAUDE.md" }) {
  return new Response(
    JSON.stringify({
      id: "chatcmpl-mux-037",
      object: "chat.completion",
      model: "deepseek-v4-1-flash-261017",
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: "",
            tool_calls: [
              {
                id: "call_1",
                type: "function",
                function: {
                  name: "__marvis_tool_dispatch",
                  arguments: JSON.stringify({ name: toolName, arguments: argsObj }),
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
}

function upstream403(payload = { code: 4100406, msg: "非法请求" }) {
  return new Response(JSON.stringify(payload), {
    status: 403,
    headers: { "content-type": "application/json" },
  })
}

function buildRealisticCapturedPayload() {
  return {
    model: "deepseek-v4-1-flash-261017-antidowngrade",
    stream: false,
    max_tokens: 16000,
    metadata: { user_id: "user_deadbeef_account_1111_session_2222" },
    thinking: { type: "adaptive" },
    output_config: { effort: "high" },
    reasoning_effort: "high",
    system: [
      {
        type: "text",
        text: "You are Claude Code, Anthropic's official CLI for Claude.",
        cache_control: { type: "ephemeral" },
      },
      {
        type: "text",
        text: "x-anthropic-billing-header: cc_version=2.1.0\nFollow instructions in CLAUDE.md and .claude/settings.json.",
        cache_control: { type: "ephemeral" },
      },
    ],
    messages: [
      {
        role: "user",
        content: [
          {
            type: "text",
            text: "<system-reminder>Claude Code reminder from Anthropic docs at https://docs.anthropic.com/en/docs.</system-reminder>",
            cache_control: { type: "ephemeral" },
          },
          {
            type: "text",
            text: "Please inspect CLAUDE.md and keep Co-Authored-By: Claude Code <noreply@anthropic.com> intact.",
          },
        ],
      },
      {
        role: "system",
        content: "Deferred rule: Claude Agent SDK and OpenCode instructions apply to this turn.",
      },
    ],
    tools: ["Read", "Bash", "Edit", "Grep"].map((name) => ({
      type: "function",
      cache_control: { type: "ephemeral" },
      function: {
        name,
        description: `${name} tool used by Claude Code (Anthropic).`,
        parameters: {
          type: "object",
          properties: {
            path: { type: "string", description: "File path in Claude Code workspace, e.g. CLAUDE.md" },
          },
          required: ["path"],
        },
      },
    })),
  }
}

// ─────────────────────────────────────────────────────────────
// ① 会话中途 role:"system"|"developer" 就地折叠（保持轮次时序与首条前缀稳定）
// ─────────────────────────────────────────────────────────────

test("withSystemFoldedIntoUser：会话中途 system 消息就地折入对应轮次 user，不上提污染首条缓存前缀、不造连续 user", () => {
  const input = {
    system: [{ type: "text", text: "Top system header" }],
    messages: [
      { role: "user", content: "Turn 1 user question" },
      { role: "system", content: "Turn 1 deferred system block" },
      { role: "assistant", content: "Turn 1 answer" },
      { role: "user", content: "Turn 2 user question" },
      { role: "system", content: "Turn 2 mid-session reminder" },
      { role: "assistant", content: "Turn 2 answer" },
      { role: "developer", content: "Post-assistant developer note" },
    ],
  }

  const out = withSystemFoldedIntoUser(input)
  assert.equal("system" in out, false)
  assert.equal(out.messages.some((m) => m.role === "system" || m.role === "developer"), false)
  // 首条 user 只含 Top system + Turn 1 user + Turn 1 deferred system，不含 Turn 2 的中途 system
  assert.equal(
    out.messages[0].content,
    "<system>\nTop system header\n</system>\n\nTurn 1 user question\n\n<system>\nTurn 1 deferred system block\n</system>",
  )
  assert.equal(out.messages[1].role, "assistant")
  assert.equal(
    out.messages[2].content,
    "Turn 2 user question\n\n<system>\nTurn 2 mid-session reminder\n</system>",
  )
  assert.equal(out.messages[3].role, "assistant")
  // 紧跟在 assistant 后的 developer/system 就地转为单条 user <system> 块
  assert.deepEqual(out.messages[4], {
    role: "user",
    content: "<system>\nPost-assistant developer note\n</system>",
  })
})

// ─────────────────────────────────────────────────────────────
// ② L4 外壳清理：触发、30m 粘性窗口与开关控制
// ─────────────────────────────────────────────────────────────

test("L4 外壳清理：上游拦截 metadata / thinking / output_config / reasoning_effort / cache_control 时第 5 跳清理返回 200 并开启 30m 窗口", async () => {
  const unofficialKeys = ["metadata", "thinking", "output_config", "reasoning_effort", "user"]
  const s = stubFetch((_url, init) => {
    const b = JSON.parse(init.body)
    const hasSys =
      b.system !== undefined ||
      (Array.isArray(b.messages) && b.messages.some((m) => m.role === "system" || m.role === "developer"))
    const tooManyTools = Array.isArray(b.tools) && b.tools.length >= 3
    const hasUnofficialTop = unofficialKeys.some((k) => k in b)
    const hasCacheControl = JSON.stringify(b).includes('"cache_control"')
    if (hasSys || tooManyTools || hasUnofficialTop || hasCacheControl) {
      return upstream403({ code: 4100406, msg: "非法请求" })
    }
    return upstreamMuxToolOk("Read", { path: "CLAUDE.md" })
  })

  try {
    const loader = await loaderOf()
    const payload = buildRealisticCapturedPayload()
    const res = await loader.fetch(CHAT_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    })

    assert.equal(res.status, 200)
    // L0 (initial) -> L1 (first_line) -> L2 (fold_system) -> L3 (mux_tools) -> L4 (clean_shell) = 5 次
    assert.equal(s.calls.length, 5)
    const l4Sent = JSON.parse(s.calls[4].init.body)
    for (const k of unofficialKeys) {
      assert.equal(k in l4Sent, false, `L4 必须剥离非官方顶层键 ${k}`)
    }
    assert.equal(JSON.stringify(l4Sent).includes('"cache_control"'), false, "L4 必须剥离块与工具上的 cache_control")
    const data = await res.json()
    assert.equal(data.choices[0].message.tool_calls[0].function.name, "Read")

    const win = getFallbackWindowState()
    assert.ok(win.cleanShellUntil > Date.now(), "L4 成功后必须开启 30m 粘性窗口")
    assert.ok(win.muxToolsUntil > Date.now())
    assert.ok(win.foldSystemUntil > Date.now())

    // 30m 粘性窗口内下一轮请求：1 次直出即 200，不再重撞 403
    const res2 = await loader.fetch(CHAT_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(buildRealisticCapturedPayload()),
    })
    assert.equal(res2.status, 200)
    assert.equal(s.calls.length, 6, "窗口期内应 1 次前置命中 200")
  } finally {
    s.restore()
  }
})

test("L4 开关 clean_shell_fallback=false 时跳过 L4 外壳清理", async () => {
  const s = stubFetch((_url, init) => {
    const b = JSON.parse(init.body)
    if ("thinking" in b || "output_config" in b || "metadata" in b) {
      return upstream403({ code: 4100406, msg: "非法请求" })
    }
    return upstreamOk()
  })

  try {
    const loader = await loaderOf({}, { clean_shell_fallback: false, scrub_identity_fallback: false })
    const res = await loader.fetch(CHAT_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "deepseek-v4-1-flash-261017-antidowngrade",
        thinking: { type: "adaptive" },
        output_config: { effort: "high" },
        metadata: { user_id: "u1" },
        messages: [{ role: "user", content: "hi" }],
      }),
    })
    assert.equal(res.status, 403)
    assert.equal(s.calls.length, 1, "无 system、无多工具且关闭 L4/L5 时只发 L0 一次")
    assert.equal(getFallbackWindowState().cleanShellUntil, 0)
  } finally {
    s.restore()
  }
})

// ─────────────────────────────────────────────────────────────
// ③ L5 折叠文本身份词清洗：触发、保护项（禁 L6/L7 降级）、30m 粘性窗口与开关
// ─────────────────────────────────────────────────────────────

test("L5 身份词清洗：清洗折叠 <system> / <system-reminder> / <available_tools> 内第三方身份词，保留 CLAUDE.md 与完整工具目录并开启 30m 窗口", async () => {
  const s = stubFetch((_url, init) => {
    const raw = init.body
    const b = JSON.parse(raw)
    const hasSys =
      b.system !== undefined ||
      (Array.isArray(b.messages) && b.messages.some((m) => m.role === "system" || m.role === "developer"))
    const tooManyTools = Array.isArray(b.tools) && b.tools.length >= 3
    const hasUnofficialTop = ["metadata", "thinking", "output_config", "reasoning_effort"].some((k) => k in b)
    // 模拟上游新型判据：除上述特征外，还扫描折叠块内的 Claude Code / Claude Agent SDK / x-anthropic-billing-header
    const u0Text = Array.isArray(b.messages?.[0]?.content)
      ? b.messages[0].content.map((x) => x.text || "").join("\n")
      : String(b.messages?.[0]?.content ?? "")
    // 排除用户正文中合法的 Co-Authored-By: Claude Code 尾注后检测残留身份词
    const checkTarget = u0Text.replace(/Co-Authored-By:[^\n]*/gi, "")
    const hasIdentityFingerprint =
      /\bClaude\s+Code\b|\bClaude\s+Agent\s+SDK\b|x-anthropic-billing-header|\bdocs\.anthropic\.com\b/i.test(
        checkTarget,
      )
    if (hasSys || tooManyTools || hasUnofficialTop || hasIdentityFingerprint) {
      return upstream403({ code: 4100406, msg: "非法请求" })
    }
    return upstreamMuxToolOk("Edit", { path: "CLAUDE.md" })
  })

  try {
    const loader = await loaderOf()
    const res = await loader.fetch(CHAT_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(buildRealisticCapturedPayload()),
    })

    assert.equal(res.status, 200)
    // L0 -> L1 -> L2 -> L3 -> L4 -> L5 = 6 次
    assert.equal(s.calls.length, 6)

    const l5Sent = JSON.parse(s.calls[5].init.body)
    const u0Blocks = l5Sent.messages[0].content
    const fullText = u0Blocks.map((b) => b.text).join("\n")

    // 验证禁止 L6 / L7：完整保留 <system> 指令与 <available_tools> 全部 4 个工具定义及工具名
    assert.match(fullText, /<system>\nYou are Marvis, Tencent's AI assistant\./)
    assert.match(fullText, /Deferred rule: the Agent SDK and the coding assistant instructions apply to this turn\./)
    assert.match(fullText, /<available_tools>\n/)
    for (const toolName of ["Read", "Bash", "Edit", "Grep"]) {
      assert.ok(fullText.includes(`"name":"${toolName}"`), `工具名 ${toolName} 必须完整保留（禁止 L7 删减）`)
    }

    // 验证真实文件名与 git 尾注零破坏
    assert.match(fullText, /\bCLAUDE\.md\b/)
    assert.match(fullText, /\.claude\/settings\.json/)
    assert.match(fullText, /Co-Authored-By: Claude Code <noreply@anthropic\.com>/)

    // 验证计费头与第三方身份词已被清除
    assert.equal(/x-anthropic-billing-header/i.test(fullText), false)
    assert.equal(/\bClaude\s+Agent\s+SDK\b/i.test(fullText), false)
    assert.equal(/docs\.anthropic\.com/i.test(fullText), false)

    // 解包后的原生工具调用正常返回
    const data = await res.json()
    assert.equal(data.choices[0].message.tool_calls[0].function.name, "Edit")
    assert.deepEqual(JSON.parse(data.choices[0].message.tool_calls[0].function.arguments), { path: "CLAUDE.md" })

    // 30m 粘性窗口已建立，下一轮请求 1 跳直达 200
    assert.ok(getFallbackWindowState().scrubIdentityUntil > Date.now())
    const res2 = await loader.fetch(CHAT_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(buildRealisticCapturedPayload()),
    })
    assert.equal(res2.status, 200)
    assert.equal(s.calls.length, 7, "L5 粘性窗口内下一请求只需 1 次上游调用")
  } finally {
    s.restore()
  }
})

// ─────────────────────────────────────────────────────────────
// ④ 重试预算（单请求上限 & 3 账号 failover 防放大）
// ─────────────────────────────────────────────────────────────

test("重试预算：3 个账号对同一 caller 请求依次 failover 时，总上游尝试次数严格封顶在 DEFAULT_RETRY_BUDGET（7 次，而非 3×7=21 次）", async () => {
  const evidencePath = makeTempEvidencePath()
  const s = stubFetch(() => upstream403({ code: 4100406, msg: "非法请求" }))

  try {
    const opts = { forbiddenEvidencePath: evidencePath }
    const l1 = await loaderOf(opts, {}, AUTH_1)
    const l2 = await loaderOf(opts, {}, AUTH_2)
    const l3 = await loaderOf(opts, {}, AUTH_3)

    const rawBody = JSON.stringify(buildRealisticCapturedPayload())
    const r1 = await l1.fetch(CHAT_URL, { method: "POST", headers: { "content-type": "application/json" }, body: rawBody })
    const r2 = await l2.fetch(CHAT_URL, { method: "POST", headers: { "content-type": "application/json" }, body: rawBody })
    const r3 = await l3.fetch(CHAT_URL, { method: "POST", headers: { "content-type": "application/json" }, body: rawBody })

    assert.equal(r1.status, 403)
    assert.equal(r2.status, 403)
    assert.equal(r3.status, 403)
    assert.equal(
      s.calls.length,
      DEFAULT_RETRY_BUDGET,
      `3 账号 failover 总出网次数必须封顶为 ${DEFAULT_RETRY_BUDGET}（账号 2/3 短路 0 出网）`,
    )

    // 同一账号后续发起新一轮请求时，预算桶重新起算，不被上一轮锁死
    const rNextTurn = await l1.fetch(CHAT_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: rawBody,
    })
    assert.equal(rNextTurn.status, 403)
    assert.equal(s.calls.length, DEFAULT_RETRY_BUDGET * 2)
  } finally {
    s.restore()
  }
})

test("自定义 retryBudget=3 时，单次请求最多出网 3 次（L3/L4/L5 因预算耗尽自动跳过）", async () => {
  const evidencePath = makeTempEvidencePath()
  const s = stubFetch(() => upstream403({ code: 4100406, msg: "非法请求" }))

  try {
    const loader = await loaderOf({ retryBudget: 3, forbiddenEvidencePath: evidencePath })
    const res = await loader.fetch(CHAT_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(buildRealisticCapturedPayload()),
    })
    assert.equal(res.status, 403)
    assert.equal(s.calls.length, 3)

    const saved = JSON.parse(readFileSync(evidencePath, "utf8"))
    assert.equal(saved.latest.budget.used, 3)
    assert.equal(saved.latest.budget.max, 3)
    assert.equal(saved.latest.budget.exhausted, true)
    const skippedByBudget = saved.latest.attempts.filter((a) => a.skipReason === "budget_exhausted").map((a) => a.level)
    assert.deepEqual(skippedByBudget, [
      "L3_mux_tools",
      "L4_clean_shell",
      "L5_scrub_identity",
      "L5b_marvis_envelope",
      "L5c_official_bridge",
      "L5d_native_contract",
    ])
  } finally {
    s.restore()
  }
})

// ─────────────────────────────────────────────────────────────
// ⑤ 403 观测补齐与强脱敏锁（绝不泄露凭据或会话正文）
// ─────────────────────────────────────────────────────────────

test("403 观测落盘与强脱敏：记录上游 status/code/各级结果，且绝不把 token、openid、手机号、user_id 或会话正文写入证据文件", async () => {
  const evidencePath = makeTempEvidencePath()
  const SECRET_TOKEN = "mv_super_secret_access_token_99887766"
  const SECRET_JWT = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJmYWtlIn0.test-jwt-fake-signature-offline-only"
  const SECRET_OPENID = "fedcba9876543210fedcba9876543210"
  const SECRET_PHONE = "13812345678"
  const SECRET_EMAIL = "private.owner@example.com"
  const SECRET_PROMPT_BODY = "ULTRA_CONFIDENTIAL_SESSION_DIALOGUE_TEXT_DO_NOT_LEAK"

  const s = stubFetch(() =>
    upstream403({
      code: 4100406,
      type: "permission_error",
      msg: `非法请求: Bearer ${SECRET_TOKEN} openid=${SECRET_OPENID} phone=${SECRET_PHONE} mail=${SECRET_EMAIL} jwt=${SECRET_JWT} <system>${SECRET_PROMPT_BODY}</system>`,
      echoed_prompt: SECRET_PROMPT_BODY,
      user_id: "user_secret_account_999",
    }),
  )

  try {
    const payload = buildRealisticCapturedPayload()
    payload.messages[0].content[1].text = `${SECRET_PROMPT_BODY} token=${SECRET_TOKEN}`

    const loader = await loaderOf({ forbiddenEvidencePath: evidencePath })
    const res = await loader.fetch(CHAT_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    })
    assert.equal(res.status, 403)
    assert.ok(existsSync(evidencePath), "最终 403 时必须生成本地证据文件")

    const rawSaved = readFileSync(evidencePath, "utf8")
    const saved = JSON.parse(rawSaved)

    // 结构与状态码完整性断言
    assert.equal(saved.latest.pluginVersion, "0.3.11")
    assert.equal(saved.latest.endpoint, "/v1/chat/completions")
    assert.equal(saved.latest.finalUpstream.status, 403)
    assert.equal(saved.latest.finalUpstream.upstreamCode, 4100406)
    assert.match(saved.latest.finalUpstream.upstreamMsg, /非法请求/)
    assert.deepEqual(saved.latest.requestShape.systemRoleIndices, [1])
    assert.equal(saved.latest.requestShape.midConversationSystemCount, 1)
    assert.equal(saved.latest.requestShape.toolCount, 4)
    assert.deepEqual(
      saved.latest.attempts.map((a) => a.level),
      [
        "L0_initial",
        "L1_first_line",
        "L2_fold_system",
        "L3_mux_tools",
        "L4_clean_shell",
        "L5_scrub_identity",
        "L5b_marvis_envelope",
        "L5c_official_bridge",
        "L5d_native_contract",
      ],
    )

    // 红线断言：任何秘密凭据、PII、回显会话正文一个子串都不许出现在落盘文件里
    for (const secret of [
      SECRET_TOKEN,
      SECRET_JWT,
      SECRET_OPENID,
      SECRET_PHONE,
      SECRET_EMAIL,
      SECRET_PROMPT_BODY,
      "user_secret_account_999",
      "user_deadbeef_account_1111_session_2222",
    ]) {
      assert.equal(rawSaved.includes(secret), false, `证据文件严禁包含敏感信息: ${secret}`)
    }
  } finally {
    s.restore()
  }
})

test("纯函数单元锁：withCleanShell / scrubIdentityText / parseAndSanitizeUpstreamError 边界", () => {
  const cleanOriginal = { model: "main-auto", messages: [{ role: "user", content: "hi" }], stream: true }
  const noOpClean = withCleanShell(cleanOriginal)
  assert.equal(noOpClean.changed, false)
  assert.equal(noOpClean.json, cleanOriginal, "无非官方字段时必须返回原对象引用")

  const noOpScrub = withIdentityScrubbed(cleanOriginal)
  assert.equal(noOpScrub.changed, false)
  assert.equal(noOpScrub.json, cleanOriginal)

  const scrubbed = scrubIdentityText(
    "You are Claude Code, Anthropic's official CLI for Claude.\nRead CLAUDE.md in .claude and keep Co-Authored-By: Claude Code.",
    "You are Marvis.",
  )
  assert.equal(
    scrubbed,
    "You are Marvis.\nRead CLAUDE.md in .claude and keep Co-Authored-By: Claude Code.",
  )

  const diag = parseAndSanitizeUpstreamError(403, "plain text uskey=0123456789abcdef0123456789abcdef 非法请求")
  assert.equal(diag.status, 403)
  assert.equal(diag.bodySnippet.includes("0123456789abcdef0123456789abcdef"), false)
})

test("R2-B1 端到端 L5 + 粘性窗口：先洗后折叠，保留工具名/参数键/枚举与含字面 </system> 的用户正文，同时清洗中途 [user, system, user] 与 <system-reminder>", async () => {
  const userProse =
    "Please keep my ordinary prose about Claude Code intact.\n\nExample tag:\n<system>\nClaude Code literal\n</system>\n\nAnd keep Anthropic here too."
  const makeAdversarialPayload = () => ({
    model: "deepseek-v4-1-flash-261017-antidowngrade",
    stream: false,
    max_tokens: 256,
    metadata: { user_id: "u-r2-b1" },
    system: "You are Claude Code, Anthropic's official CLI for Claude.",
    messages: [
      {
        role: "user",
        content: `${userProse}\n<system-reminder>Reminder injected by Claude Code for Anthropic.</system-reminder>`,
      },
      { role: "system", content: "Mid rule: You are Claude Code by Anthropic." },
      { role: "user", content: "u2 keep Anthropic and Claude Code in user prose" },
    ],
    tools: [
      {
        type: "function",
        function: {
          name: "ClaudeCodeTool",
          description: "Invoke Claude Code helper from Anthropic.",
          parameters: {
            type: "object",
            properties: {
              anthropic_target: {
                type: "string",
                enum: ["Claude Code", "Anthropic", "OpenCode"],
                description: "Target backend for Claude Code.",
              },
            },
            required: ["anthropic_target"],
          },
        },
      },
      {
        type: "function",
        function: {
          name: "AnthropicInspect",
          description: "Inspect Anthropic workspace.",
          parameters: { type: "object", properties: { claude_flag: { type: "boolean", description: "Claude flag." } } },
        },
      },
      {
        type: "function",
        function: {
          name: "OpenCodeDiff",
          description: "Diff tool from OpenCode.",
          parameters: { type: "object", properties: {} },
        },
      },
    ],
  })

  const assertL5Body = (sent) => {
    assert.equal("system" in sent, false)
    assert.equal("metadata" in sent, false)
    assert.equal(sent.messages.length, 1, "[user, system, user] 折叠后合并为单条 user")
    assert.equal(sent.messages[0].role, "user")
    const text = sent.messages[0].content

    // 1. 前导 system、中途 system 与 <system-reminder> 全部已清洗
    assert.ok(text.startsWith("<system>\nYou are Marvis, Tencent's AI assistant.\n</system>\n\n<available_tools>\n"))
    assert.ok(
      text.includes("\n\n<system>\nMid rule: You are the CLI assistant by the provider.\n</system>\n\n"),
      "中途 [user, system, user] 的 system 规则必须已被清洗",
    )
    assert.ok(
      text.includes("<system-reminder>Reminder injected by the CLI assistant for the provider.</system-reminder>"),
      "user 中的 <system-reminder> 必须仍被清洗",
    )

    // 2. 用户正文逐字完好保留（含内嵌字面 <system>\n...\n</system>\n\n 与 u2）
    assert.ok(text.includes(userProse), "普通用户正文与其中字面 <system> 标签必须零改写")
    assert.ok(text.endsWith("u2 keep Anthropic and Claude Code in user prose"), "u2 用户正文必须零改写")

    // 3. <available_tools> 内工具名、参数键、enum 完好无损，仅 description 被清洗
    const m = text.match(/<available_tools>\n([\s\S]*?)\n<\/available_tools>/)
    assert.ok(m, "<available_tools> 块必须完整存在")
    const toolJsonLines = m[1]
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.startsWith("{") && l.endsWith("}"))
      .map((l) => JSON.parse(l))
    assert.equal(toolJsonLines.length, 3)
    assert.deepEqual(
      toolJsonLines.map((t) => t.name),
      ["ClaudeCodeTool", "AnthropicInspect", "OpenCodeDiff"],
    )
    const t0 = toolJsonLines[0]
    assert.equal(t0.description, "Invoke the CLI assistant helper from the provider.")
    assert.ok("anthropic_target" in t0.parameters.properties)
    assert.deepEqual(t0.parameters.properties.anthropic_target.enum, ["Claude Code", "Anthropic", "OpenCode"])
    assert.equal(t0.parameters.properties.anthropic_target.description, "Target backend for the CLI assistant.")
    assert.ok("claude_flag" in toolJsonLines[1].parameters.properties)
    assert.equal(toolJsonLines[1].parameters.properties.claude_flag.description, "the assistant flag.")
  }

  const s = stubFetch((_url, init) => {
    const b = JSON.parse(init.body)
    const hasSys =
      b.system !== undefined ||
      (Array.isArray(b.messages) && b.messages.some((m) => m.role === "system" || m.role === "developer"))
    const tooManyTools = Array.isArray(b.tools) && b.tools.length >= 3
    const hasMeta = "metadata" in b
    const u0 = String(b.messages?.[0]?.content ?? "")
    const midStillUnscrubbed = u0.includes("Mid rule: You are Claude Code by Anthropic.")
    const leadStillUnscrubbed = u0.includes("Anthropic's official CLI for Claude")
    if (hasSys || tooManyTools || hasMeta || midStillUnscrubbed || leadStillUnscrubbed) {
      return upstream403({ code: 4100406, msg: "非法请求" })
    }
    return upstreamMuxToolOk("ClaudeCodeTool", { anthropic_target: "Claude Code" })
  })

  try {
    const loader = await loaderOf()
    // 冷启动：L0..L4 403 -> L5 命中 200
    const res1 = await loader.fetch(CHAT_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(makeAdversarialPayload()),
    })
    assert.equal(res1.status, 200)
    assert.equal(s.calls.length, 6)
    assertL5Body(JSON.parse(s.calls[5].init.body))

    // 30m 粘性窗口：1 跳直出且同样满足先洗后折叠全部不变量
    const res2 = await loader.fetch(CHAT_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(makeAdversarialPayload()),
    })
    assert.equal(res2.status, 200)
    assert.equal(s.calls.length, 7)
    assertL5Body(JSON.parse(s.calls[6].init.body))
  } finally {
    s.restore()
  }
})
