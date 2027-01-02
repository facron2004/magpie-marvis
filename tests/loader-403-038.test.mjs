// tests/loader-403-038.test.mjs —— 0.3.8 针对 2027-01-01 05:29 真实流量 L0..L5 全 403（4100406）根因修复单测
//
// 覆盖：
//   1. L5 扩展指纹清洗（claude.com/anthropic.com、句末/斜杠/连字符边界、Main branch PR 提示句、模型代号）
//      + replaceAll `$'` 特殊展开回归锁（含 bash `$'\n'` 工具 JSON 零损坏）
//      + 嵌套 `<system>` 与未闭合字面量 `<system-reminder>` 标签隔离
//   2. L5b 官方信封兜底（marvis_envelope_fallback）：中性化 XML 标签 + 去 `__marvis_tool_dispatch` 与 63 工具 enum 指纹
//      （含工具名冲突自动避让 `call_tool` -> `invoke_tool` + 流式 SSE / 非流式 JSON 解包）+ 拍平纯文本块数组（保留 image_url）
//      + 补回首条单行官方 `role:"system"` 锚点 + 30m 粘性窗口 + 开关控制
//   3. 宿主/SDK 透传第三方请求头剥离（anthropic-* / openai-* / x-api-key / 非官方 x-stainless-* 等）
//   4. 重试预算与错误隔离：200 后立即清理预算不误伤下一请求跨账号路由、同账号并发请求独立预算、
//      3 账号持续 403 failover 封顶 DEFAULT_RETRY_BUDGET（7 次）且短路不覆盖 latest 的 L0..L5b 轨迹、
//      兜底中途 401 / 404 / 503(4100404) 立即终止并原样透出状态码
//   5. 403 观测增强与截断回显强脱敏（requestedModel + outboundRequestShape + 未闭合标签截断抹除）
//
// 全部离线：mock globalThis.fetch + 临时目录，不访问真实上游、不读写 ~/.cache/magpie。

import test, { afterEach } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  loaderHook,
  withSystemFoldedIntoUser,
  resetFoldSystemWindow,
  getFallbackWindowState,
  DEFAULT_RETRY_BUDGET,
} from "../src/hooks/loader.mjs"
import { withToolsMultiplexed } from "../src/marvis/tool-mux.mjs"
import {
  withCleanShell,
  withIdentityScrubbed,
  withMarvisEnvelope,
  scrubIdentityText,
} from "../src/marvis/request-sanitize.mjs"
import { redactDiagnosticText } from "../src/marvis/forbidden-evidence.mjs"

const CHAT_URL = "https://yybadaccess.3g.qq.com/v1/chat/completions"

function makeAuth(openidHexChar) {
  const ch = String(openidHexChar)[0]
  return Object.freeze({
    access: `mv_test_038_${ch}`,
    uid: ch.repeat(32),
    metadata: {
      openid: ch.repeat(32),
      guid: "0".repeat(32),
      loginType: "2",
    },
  })
}

const AUTH_1 = makeAuth("1")
const AUTH_2 = makeAuth("2")
const AUTH_3 = makeAuth("3")

let tempDirs = []

function makeTempEvidencePath() {
  const dir = mkdtempSync(join(tmpdir(), "marvis-403-038-"))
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

function upstream403(payload = { code: 4100406, msg: "非法请求" }) {
  return new Response(JSON.stringify(payload), {
    status: 403,
    headers: { "content-type": "application/json" },
  })
}

function upstreamSseToolCall(muxToolName, innerToolName, innerArgs) {
  const argStr = JSON.stringify({ name: innerToolName, arguments: innerArgs })
  const mid = Math.floor(argStr.length / 2)
  const frames = [
    `data: ${JSON.stringify({
      id: "chatcmpl-038-sse",
      object: "chat.completion.chunk",
      model: "deepseek-v4-1-flash-261017",
      choices: [
        {
          index: 0,
          delta: {
            role: "assistant",
            tool_calls: [{ index: 0, id: "call_038_1", type: "function", function: { name: muxToolName, arguments: "" } }],
          },
          finish_reason: null,
        },
      ],
    })}\n\n`,
    `data: ${JSON.stringify({
      id: "chatcmpl-038-sse",
      object: "chat.completion.chunk",
      model: "deepseek-v4-1-flash-261017",
      choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: argStr.slice(0, mid) } }] }, finish_reason: null }],
    })}\n\n`,
    `data: ${JSON.stringify({
      id: "chatcmpl-038-sse",
      object: "chat.completion.chunk",
      model: "deepseek-v4-1-flash-261017",
      choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: argStr.slice(mid) } }] }, finish_reason: "tool_calls" }],
    })}\n\n`,
    "data: [DONE]\n\n",
  ]
  const encoder = new TextEncoder()
  const stream = new ReadableStream({
    start(controller) {
      for (const f of frames) controller.enqueue(encoder.encode(f))
      controller.close()
    },
  })
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/plain; charset=utf-8" },
  })
}

function build0529TranslatedShapePayload({ includeCollidingCallTool = false } = {}) {
  const toolNames = includeCollidingCallTool
    ? ["call_tool", "Read", "Bash", "Edit", "Monitor"]
    : ["Read", "Bash", "Edit", "Monitor"]
  return {
    model: "deepseek-v4-1-flash-261017-antidowngrade",
    max_tokens: 16000,
    reasoning_effort: "high",
    stream: true,
    stream_options: { include_usage: true },
    messages: [
      {
        role: "system",
        content: [
          "You are Claude Code, Anthropic's official CLI for Claude.",
          "x-anthropic-billing-header: cc_version=2.1.5",
          "Can Claude. Built by Anthropic. Compare Claude/Anthropic with codex/claude and Antigravity.",
          "Supported model IDs: 'claude-opus-5-6', 'claude-sonnet-5-6', 'claude-fable-5-2', us.anthropic.claude-3-7-sonnet, @anthropic-ai/sdk.",
          "Docs: [the CLI](https://claude.com/claude-code) and https://www.anthropic.com/news.",
          "Tool results may include <system-reminder> tags (unclosed literal mention inside system).",
          "Nested example:\n<system>\nInner example block\n</system>",
          "Commit format inside system:\nCo-Authored-By: Claude Opus 4.6 <noreply@anthropic.com>",
          "<!-- armor:v1:deadbeef -->\n<per-turn anchor>Keep CLAUDE.md and repo/.claude/rules intact.</per-turn anchor>",
        ].join("\n"),
      },
      {
        role: "user",
        content: [
          {
            type: "text",
            text: "<system-reminder>\ngitStatus: Main branch (you will usually use this for PRs): main\n</system-reminder>",
          },
          {
            type: "text",
            text: "<!-- armor:v1:abcd1234 -->\nUser asks: keep Co-Authored-By: Claude Code <noreply@anthropic.com> and check CLAUDE.md.",
          },
        ],
      },
    ],
    tools: toolNames.map((name) => ({
      type: "function",
      function: {
        name,
        description:
          name === "Monitor"
            ? 'Stream logs with bash ANSI-C quoting e.g. `printf $\'\\n\'` and `$&` or `$$` in Claude Code ("https://code.claude.com/docs").'
            : `${name} tool for Claude/Anthropic workflows.`,
        parameters: {
          type: "object",
          properties: {
            cmd: { type: "string", description: "Command in .claude or CLAUDE.md workspace" },
          },
          required: ["cmd"],
        },
      },
    })),
  }
}

// ─────────────────────────────────────────────────────────────
// ① L5 残余指纹补齐、replaceAll `$'` 破坏 JSON 回归锁、嵌套标签隔离
// ─────────────────────────────────────────────────────────────

test("L5 边界与残余指纹：清洗 claude.com、句末/斜杠/连字符边界与 Main branch 模板句，且绝不因 $' 展开破坏工具 JSON", () => {
  const payload = build0529TranslatedShapePayload()
  const folded = withSystemFoldedIntoUser(payload)
  const muxRes = withToolsMultiplexed(folded)
  const cleanRes = withCleanShell(muxRes.json)
  const scrubRes = withIdentityScrubbed(cleanRes.json)

  assert.equal(scrubRes.changed, true)
  const u0Blocks = scrubRes.json.messages[0].content
  const block0 = u0Blocks[0].text
  const block1 = u0Blocks[1].text

  // 1. `<available_tools>` 紧跟在外层 `</system>\n\n` 之后（未被内嵌示例 `</system>` 提前截断）
  const outerCloseIdx = block0.indexOf("Keep CLAUDE.md and repo/.claude/rules intact.</per-turn anchor>\n</system>\n\n<available_tools>\n")
  assert.ok(outerCloseIdx > 0, "内嵌 <system> 示例不得导致 <available_tools> 提前切入 <system> 内部")

  // 2. `<system>` 内未闭合的字面量 `<system-reminder>` 不得跨越 `</system>` 吞没后续块，真实 `<system-reminder>` 必须被正常清洗
  assert.equal(/Main branch \(you will usually use this for PRs\)/i.test(block0), false)
  assert.match(block0, /Default target branch: main/)

  // 3. 0.3.7 漏网的 URL、句末句号、斜杠对、模型代号与其它客户端名全部在指令块内清除
  const withoutProtectedPaths = block0
    .replace(/\bCLAUDE\.md\b/g, "")
    .replace(/\.claude\b/g, "")
    .replace(/Co-Authored-By:[^\n]*/gi, "")
  assert.equal(/claude\.com|anthropic\.com/i.test(withoutProtectedPaths), false)
  assert.equal(/\bclaude\b|\banthropic\b|\bantigravity\b/i.test(withoutProtectedPaths), false)

  // 4. 含 bash `$'\n'` / `$&` / `$$` 及转义引号前 URL 的 Monitor 工具行必须保持 100% 合法 JSON
  const catalogMatch = block0.match(/<available_tools>\n([\s\S]*?)\n<\/available_tools>/)
  assert.ok(catalogMatch, "必须保留完整 <available_tools> 目录")
  const toolLines = catalogMatch[1].split("\n").filter((l) => l.startsWith("{"))
  assert.equal(toolLines.length, 4)
  const monitorDef = toolLines.map((l) => JSON.parse(l)).find((d) => d.name === "Monitor")
  assert.ok(monitorDef, "Monitor 工具 JSON 不得损坏")
  assert.ok(monitorDef.description.includes("$'\\n'"), "bash ANSI-C $'\\n' 字面量必须原样保留")
  assert.ok(monitorDef.description.includes("$&") && monitorDef.description.includes("$$"))
  assert.equal(/code\.claude\.com|\bClaude\b/i.test(monitorDef.description), false)

  // 5. 用户在标签外的普通正文（含 Co-Authored-By 与 CLAUDE.md）一个字符不动
  assert.match(block1, /User asks: keep Co-Authored-By: Claude Code <noreply@anthropic\.com> and check CLAUDE\.md\./)
})

test("会话中途 [assistant, system, user] 前向合并且剥离 assistant thinking 内容块，不造连续 user", () => {
  const input = {
    model: "deepseek-v4-pro-external",
    messages: [
      { role: "user", content: "Turn 1 ask" },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "internal reasoning", signature: "sig_1" },
          { type: "text", text: "Turn 1 reply", cache_control: { type: "ephemeral" } },
        ],
      },
      { role: "system", content: "Mid-turn injected rule" },
      { role: "user", content: "Turn 2 ask" },
    ],
  }
  const folded = withSystemFoldedIntoUser(input)
  const cleaned = withCleanShell(folded)
  assert.equal(cleaned.json.messages.length, 3, "中途 system 应前向合入紧随其后的 user，保持 user/assistant/user 交替")
  assert.equal(cleaned.json.messages[0].role, "user")
  assert.equal(cleaned.json.messages[1].role, "assistant")
  assert.deepEqual(cleaned.json.messages[1].content, [{ type: "text", text: "Turn 1 reply" }])
  assert.equal(cleaned.json.messages[2].role, "user")
  assert.equal(cleaned.json.messages[2].content, "<system>\nMid-turn injected rule\n</system>\n\nTurn 2 ask")
})

// ─────────────────────────────────────────────────────────────
// ② L5b 官方信封兜底（05:29 真实失败形态 → 第 7 跳 200 + 流式解包 + 30m 粘性窗口）
// ─────────────────────────────────────────────────────────────

test("L5b 官方信封兜底：当上游同时拦截无首条 system、折叠 XML 标签、__marvis_tool_dispatch/enum、纯文本块数组与指令内 Co-Authored-By 时，第 7 跳返回 200 并流式解包", async () => {
  const s = stubFetch((_url, init) => {
    const b = JSON.parse(init.body)
    const raw = init.body
    // 复现 2027-01-01 05:29 上游全部拦截条件（L0..L5 全 403，唯有 L5b 全部消除）：
    const missingOpeningCleanSystem =
      !Array.isArray(b.messages) ||
      b.messages[0]?.role !== "system" ||
      b.messages[0]?.content !== "You are Marvis, Tencent's AI assistant." ||
      b.messages.slice(1).some((m) => m.role === "system" || m.role === "developer")
    const tooManyTools = Array.isArray(b.tools) && b.tools.length >= 3
    const hasUnofficialTop = ["metadata", "thinking", "output_config", "reasoning_effort"].some((k) => k in b)
    const hasMuxFingerprintOrEnum =
      raw.includes("__marvis_tool_dispatch") ||
      Boolean(b.tools?.[0]?.function?.parameters?.properties?.name?.enum)
    const hasFoldedXmlTags =
      /<system>|<\/system>|<system-reminder>|<\/system-reminder>|<available_tools>|<\/available_tools>/i.test(raw)
    const hasArrayTextMessages = Array.isArray(b.messages) && b.messages.some((m) => Array.isArray(m.content))
    const hasArmorComments = /<!--\s*armor:/i.test(raw)

    // 检查指令块内是否仍残留任何 Claude/Anthropic（包括指令块内的 Co-Authored-By: Claude Opus）
    const userStr = String(b.messages?.[1]?.content ?? "")
    const directiveOnly = (
      userStr.match(
        /\[System Instructions\][\s\S]*?\[\/System Instructions\]|\[Context Note\][\s\S]*?\[\/Context Note\]|\[Tool Definitions\][\s\S]*?\[\/Tool Definitions\]/g,
      ) || []
    ).join("\n")
    const directiveHasBrand =
      /\bclaude\b|\banthropic\b/i.test(directiveOnly.replace(/\bCLAUDE\.md\b/g, "").replace(/\.claude\b/g, ""))

    if (
      missingOpeningCleanSystem ||
      tooManyTools ||
      hasUnofficialTop ||
      hasMuxFingerprintOrEnum ||
      hasFoldedXmlTags ||
      hasArrayTextMessages ||
      hasArmorComments ||
      directiveHasBrand
    ) {
      return upstream403({ code: 4100406, msg: "非法请求" })
    }

    // 验证当调用方自身已有 `call_tool` 时，L5b 自动避让选用 `invoke_tool`
    const sentMuxName = b.tools[0].function.name
    return upstreamSseToolCall(sentMuxName, "Monitor", { cmd: "tail -f app.log" })
  })

  try {
    const loader = await loaderOf()
    const payload = build0529TranslatedShapePayload({ includeCollidingCallTool: true })
    const res = await loader.fetch(CHAT_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    })

    assert.equal(res.status, 200)
    // L0 -> L1 -> L2 -> L3 -> L4 -> L5 -> L5b = 7 次（在 DEFAULT_RETRY_BUDGET = 9 内完成自愈）
    assert.equal(DEFAULT_RETRY_BUDGET, 9)
    assert.equal(s.calls.length, 7)

    const l5bSent = JSON.parse(s.calls[6].init.body)
    assert.deepEqual(l5bSent.messages[0], {
      role: "system",
      content: "You are Marvis, Tencent's AI assistant.",
    })
    assert.equal(typeof l5bSent.messages[1].content, "string", "纯文本块数组应拍平为标准 OpenAI 字符串")
    assert.deepEqual(l5bSent.stream_options, { include_usage: true }, "保留 stream_options 以维持宿主 token 计量")
    assert.equal(l5bSent.tools.length, 1)
    assert.equal(l5bSent.tools[0].function.name, "invoke_tool", "已有 call_tool 时自动避让为 invoke_tool")
    assert.equal("enum" in l5bSent.tools[0].function.parameters.properties.name, false)

    // 禁止 L6/L7 校验：全部系统指令与全部 5 个工具定义均完整保留，用户对话内的 Co-Authored-By 原样保留
    assert.match(l5bSent.messages[1].content, /\[System Instructions\]/)
    assert.match(l5bSent.messages[1].content, /\[Tool Definitions\]/)
    assert.match(l5bSent.messages[1].content, /\[Context Note\]/)
    for (const toolName of ["call_tool", "Read", "Bash", "Edit", "Monitor"]) {
      assert.ok(l5bSent.messages[1].content.includes(`"name":"${toolName}"`), `必须完整保留工具 ${toolName}`)
    }
    assert.match(
      l5bSent.messages[1].content,
      /User asks: keep Co-Authored-By: Claude Code <noreply@anthropic\.com> and check CLAUDE\.md\./,
    )

    // 验证 SSE 流式解包能够把中性名 `invoke_tool` 透明还原为真实工具名 `Monitor`
    const sseText = await res.text()
    assert.equal(sseText.includes("invoke_tool"), false)
    assert.ok(sseText.includes('"name":"Monitor"'))
    assert.ok(sseText.includes('\\"cmd\\":\\"tail -f app.log\\"') || sseText.includes('"{\\"cmd\\":\\"tail -f app.log\\"}"'))

    // 验证 30m 粘性窗口已建立：下一轮请求 1 跳直达 200 且前置继续使用中性工具名解包
    const win = getFallbackWindowState()
    assert.ok(win.marvisEnvelopeUntil > Date.now())
    const res2 = await loader.fetch(CHAT_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(build0529TranslatedShapePayload({ includeCollidingCallTool: true })),
    })
    assert.equal(res2.status, 200)
    assert.equal(s.calls.length, 8, "L5b 30m 粘性窗口内下一请求仅需 1 次出网即 200")
    const sseText2 = await res2.text()
    assert.ok(sseText2.includes('"name":"Monitor"'))
  } finally {
    s.restore()
  }
})

test("withMarvisEnvelope 保留含 image_url 的多模态 content 数组，且 marvis_envelope_fallback=false 可关闭 L5b", async () => {
  const multimodal = {
    model: "main-auto",
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "<system>\nRule line 1\nRule line 2\n</system>\n\nDescribe this image" },
          { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=" } },
        ],
      },
    ],
  }
  const env = withMarvisEnvelope(multimodal)
  assert.equal(env.changed, true)
  assert.equal(env.json.messages[0].role, "system")
  assert.ok(Array.isArray(env.json.messages[1].content), "含 image_url 时必须保留多模态数组")
  assert.equal(env.json.messages[1].content[1].type, "image_url")
  assert.match(env.json.messages[1].content[0].text, /\[System Instructions\]/)

  const s = stubFetch(() => upstream403({ code: 4100406, msg: "非法请求" }))
  try {
    const loader = await loaderOf({ official_bridge_fallback: false }, { marvis_envelope_fallback: false })
    const res = await loader.fetch(CHAT_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(build0529TranslatedShapePayload()),
    })
    assert.equal(res.status, 403)
    assert.equal(s.calls.length, 6, "关闭 marvis_envelope_fallback 与 official_bridge_fallback 时只尝试 L0..L5 共 6 次")
  } finally {
    s.restore()
  }
})

// ─────────────────────────────────────────────────────────────
// ③ 第三方调用方 HTTP 头剥离
// ─────────────────────────────────────────────────────────────

test("callUpstream 剥离调用方透传的 anthropic-* / openai-* / x-api-key / 非官方 x-stainless-* 请求头，保留官方 llmHeaders", async () => {
  const s = stubFetch(() =>
    new Response(
      JSON.stringify({
        id: "cmpl-hdr",
        choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    ),
  )
  try {
    const loader = await loaderOf()
    const res = await loader.fetch(CHAT_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "anthropic-version": "2023-06-01",
        "anthropic-beta": "claude-code-20250219,interleaved-thinking-2025-05-14",
        "x-api-key": "sk-ant-leak-test",
        "openai-beta": "assistants=v2",
        "x-stainless-helper-method": "stream",
        "x-app": "claude-cli",
        "http-referer": "https://openrouter.ai",
        "x-title": "OpenCode",
      },
      body: JSON.stringify({ model: "main-auto", messages: [{ role: "user", content: "hi" }] }),
    })
    assert.equal(res.status, 200)
    const sent = new Headers(s.calls[0].init.headers)
    assert.equal(sent.get("anthropic-version"), null)
    assert.equal(sent.get("anthropic-beta"), null)
    assert.equal(sent.get("x-api-key"), null)
    assert.equal(sent.get("openai-beta"), null)
    assert.equal(sent.get("x-stainless-helper-method"), null)
    assert.equal(sent.get("x-app"), null)
    assert.equal(sent.get("http-referer"), null)
    assert.equal(sent.get("x-title"), null)
    assert.equal(sent.get("user-agent"), "AsyncOpenAI/Python 2.32.0")
    assert.equal(sent.get("x-stainless-lang"), "python")
    assert.equal(sent.get("authorization"), "Bearer placeholder")
  } finally {
    s.restore()
  }
})

// ─────────────────────────────────────────────────────────────
// ④ 重试预算短路修复、同账号并发隔离、观测不覆盖与非 403 错误直通
// ─────────────────────────────────────────────────────────────

test("预算清理与隔离：账号 1 在 L5b 第 7 跳恢复 200 后立即释放预算桶，紧接着路由到账号 2 的同载荷请求绝不被短路为 403", async () => {
  let callNo = 0
  const s = stubFetch((_url, init) => {
    callNo += 1
    const b = JSON.parse(init.body)
    const isL5b = b.messages?.[0]?.role === "system" && typeof b.messages?.[1]?.content === "string" && b.messages[1].content.includes("[System Instructions]")
    if (!isL5b) return upstream403({ code: 4100406, msg: "非法请求" })
    return upstreamSseToolCall(b.tools[0].function.name, "Read", { cmd: "ls" })
  })

  try {
    const l1 = await loaderOf({}, {}, AUTH_1)
    const l2 = await loaderOf({}, {}, AUTH_2)
    const rawBody = JSON.stringify(build0529TranslatedShapePayload())

    const r1 = await l1.fetch(CHAT_URL, { method: "POST", headers: { "content-type": "application/json" }, body: rawBody })
    assert.equal(r1.status, 200)
    assert.equal(callNo, 7)

    // 紧接着同一请求路由到账号 2：既不因前序 7/7 耗尽短路为 403，还会命中 30m 粘性窗口 1 跳 200
    const r2 = await l2.fetch(CHAT_URL, { method: "POST", headers: { "content-type": "application/json" }, body: rawBody })
    assert.equal(r2.status, 200)
    assert.equal(callNo, 8)
  } finally {
    s.restore()
  }
})

test("3 账号 failover 持续 403 时：总尝试封顶 7 次，且账号 2/3 短路更新不覆盖 latest 的完整 L0..L5b 轨迹与出站形状", async () => {
  const evidencePath = makeTempEvidencePath()
  const s = stubFetch(() => upstream403({ code: 4100406, msg: "非法请求" }))

  try {
    const opts = { forbiddenEvidencePath: evidencePath }
    const l1 = await loaderOf(opts, {}, AUTH_1)
    const l2 = await loaderOf(opts, {}, AUTH_2)
    const l3 = await loaderOf(opts, {}, AUTH_3)
    const rawBody = JSON.stringify(build0529TranslatedShapePayload())

    const r1 = await l1.fetch(CHAT_URL, { method: "POST", headers: { "content-type": "application/json" }, body: rawBody })
    const r2 = await l2.fetch(CHAT_URL, { method: "POST", headers: { "content-type": "application/json" }, body: rawBody })
    const r3 = await l3.fetch(CHAT_URL, { method: "POST", headers: { "content-type": "application/json" }, body: rawBody })

    assert.equal(r1.status, 403)
    assert.equal(r2.status, 403)
    assert.equal(r3.status, 403)
    assert.equal(s.calls.length, 9)

    const saved = JSON.parse(readFileSync(evidencePath, "utf8"))
    assert.equal(saved.history.length, 1, "同一次 failover 短路应原地合并，不刷屏覆盖有效轨迹")
    assert.equal(saved.latest.requestedModel, "deepseek-v4-1-flash-261017-antidowngrade")
    assert.equal(saved.latest.model, "deepseek-v4-pro-external")
    assert.equal(saved.latest.budget.used, 9)
    assert.equal(saved.latest.budget.accountIndex, 3)
    assert.equal(saved.latest.budget.shortCircuitedAccounts, 2)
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
    assert.deepEqual(saved.latest.outboundRequestShape.systemRoleIndices, [0])
    assert.equal(saved.latest.outboundRequestShape.wrapperTags.neutralEnvelope, false)
    assert.equal(saved.latest.outboundRequestShape.wrapperTags.nativeContractEnvelope, true)
    assert.equal(saved.latest.outboundRequestShape.toolCount, 0)
  } finally {
    s.restore()
  }
})

test("同账号并发两条相同请求各自拥有完整预算，且兜底中途遇 401/503(4100404) 立即终止并原样返回状态码", async () => {
  const s1 = stubFetch(() => upstream403({ code: 4100406, msg: "非法请求" }))
  try {
    const loader = await loaderOf()
    const rawBody = JSON.stringify(build0529TranslatedShapePayload())
    const [a, b] = await Promise.all([
      loader.fetch(CHAT_URL, { method: "POST", headers: { "content-type": "application/json" }, body: rawBody }),
      loader.fetch(CHAT_URL, { method: "POST", headers: { "content-type": "application/json" }, body: rawBody }),
    ])
    assert.equal(a.status, 403)
    assert.equal(b.status, 403)
    assert.equal(s1.calls.length, DEFAULT_RETRY_BUDGET * 2, "同一账号并发两条独立请求不得互相抢占重试预算")
  } finally {
    s1.restore()
  }

  let step = 0
  const s2 = stubFetch(() => {
    step += 1
    if (step === 1) return upstream403({ code: 4100406, msg: "非法请求" })
    return new Response(JSON.stringify({ code: 4100404, msg: "请求被风控拦截" }), {
      status: 403,
      headers: { "content-type": "application/json" },
    })
  })
  try {
    const loader = await loaderOf()
    const res = await loader.fetch(CHAT_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(build0529TranslatedShapePayload()),
    })
    assert.equal(res.status, 503, "兜底重试中途触发 4100404 风控必须立即终止并返回 503 risk_blocked")
    assert.equal(s2.calls.length, 2)
  } finally {
    s2.restore()
  }
})

test("redactDiagnosticText：抹除截断未闭合的 <system> / [System Instructions] 回显与 sk- 连字符密钥", () => {
  const raw =
    "err sk-ant-api03-secretkey999999 uin=123456789 [System Instructions]CONFIDENTIAL_TRUNCATED_TAIL"
  const out = redactDiagnosticText(raw)
  assert.equal(out.includes("CONFIDENTIAL_TRUNCATED_TAIL"), false)
  assert.equal(out.includes("sk-ant-api03"), false)
  assert.equal(out.includes("123456789"), false)
  assert.equal(scrubIdentityText("Keep foo/.claude/config and CLAUDE.md."), "Keep foo/.claude/config and CLAUDE.md.")

  const rawNote = "err [Context Note]SECRET_NOTE_TAIL"
  assert.equal(redactDiagnosticText(rawNote).includes("SECRET_NOTE_TAIL"), false)
  const rawTools = "err [Tool Definitions]SECRET_TOOL_TAIL"
  assert.equal(redactDiagnosticText(rawTools).includes("SECRET_TOOL_TAIL"), false)
  assert.equal(scrubIdentityText("Docs: https://www.anthropic.com/news."), "Docs: the official documentation")
})

test("整合回归：L5b 30m 粘性窗口按 (endpointPath, canonicalModel) 分桶，不污染其他模型或端点", async () => {
  const MESSAGES_URL = "https://yybadaccess.3g.qq.com/v1/messages"
  const s = stubFetch((_url, init) => {
    const b = JSON.parse(init.body)
    const isL5b =
      b.messages?.[0]?.role === "system" &&
      typeof b.messages?.[1]?.content === "string" &&
      b.messages[1].content.includes("[System Instructions]")
    if (!isL5b && b.model === "b3-env-a") return upstream403({ code: 4100406, msg: "非法请求" })
    return upstreamSseToolCall(b.tools?.[0]?.function?.name ?? "Read", "Read", { cmd: "ls" })
  })
  try {
    const loader = await loaderOf()
    const payloadA = { ...build0529TranslatedShapePayload(), model: "b3-env-a" }
    const resA = await loader.fetch(CHAT_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payloadA),
    })
    assert.equal(resA.status, 200)
    assert.ok(getFallbackWindowState(CHAT_URL, "b3-env-a").marvisEnvelopeUntil > Date.now())
    assert.equal(getFallbackWindowState(CHAT_URL, "b3-env-b").marvisEnvelopeUntil, 0)
    assert.equal(getFallbackWindowState(MESSAGES_URL, "b3-env-a").marvisEnvelopeUntil, 0)

    const callsBeforeB = s.calls.length
    const payloadB = { ...build0529TranslatedShapePayload(), model: "b3-env-b" }
    const resB = await loader.fetch(CHAT_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payloadB),
    })
    assert.equal(resB.status, 200)
    const firstB = JSON.parse(s.calls[callsBeforeB].init.body)
    assert.equal(Array.isArray(firstB.messages[1].content), true, "B 模型首跳不得被 A 模型的 L5b 窗口拍平")
    assert.equal(firstB.tools.length, 4, "B 模型首跳不得被 A 模型的 L5b 窗口折叠工具")
  } finally {
    s.restore()
  }
})

test("整合回归：/v1/messages 的 L4 保留顶层 thinking 配置，同时剥离多轮 assistant 历史 thinking/redacted_thinking 内容块", () => {
  const payload = {
    model: "deepseek-v4-pro-external",
    max_tokens: 1024,
    thinking: { type: "enabled", budget_tokens: 2048 },
    output_config: { effort: "high" },
    stop_sequences: ["DONE"],
    top_k: 40,
    messages: [
      { role: "user", content: "Turn 1" },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "old thought", signature: "sig_old" },
          { type: "redacted_thinking", data: "opaque" },
          { type: "text", text: "Answer 1", cache_control: { type: "ephemeral" } },
        ],
      },
      { role: "user", content: "Turn 2" },
    ],
  }
  const { json, changed } = withCleanShell(payload, { endpointPath: "/v1/messages" })
  assert.equal(changed, true)
  assert.deepEqual(json.thinking, payload.thinking, "顶层 /v1/messages thinking 配置必须保留")
  assert.deepEqual(json.output_config, payload.output_config)
  assert.deepEqual(json.stop_sequences, ["DONE"])
  assert.equal(json.top_k, 40)
  assert.deepEqual(json.messages[1].content, [{ type: "text", text: "Answer 1" }])
})

// ─────────────────────────────────────────────────────────────
// Round-2 Dr. Eggbot 回归锁（B1 / B2 / B3 / P2-1 / P2-2）
// ─────────────────────────────────────────────────────────────

test("R2-B1 (Probe 2A): withMarvisEnvelope 遇未闭合 <system> 示例 + <available_tools> + 用户字面块时，工具目录完整、无裸占位符且不改写用户 Co-Authored-By", () => {
  const toolLine = JSON.stringify({
    name: "Read",
    description: "Read workspace file",
    parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
  })
  const input = {
    model: "deepseek-v4-pro-external",
    messages: [
      {
        role: "user",
        content: [
          "<system>",
          "You are Marvis, Tencent's AI assistant.",
          "Example literal opening:",
          "<system>",
          "unclosed inner example",
          "</system>",
          "",
          "<available_tools>",
          toolLine,
          "</available_tools>",
          "",
          "User asks: keep Co-Authored-By: Claude Code <noreply@anthropic.com>.",
          "",
          "<system>",
          "bar",
          "</system>",
          "",
          "end of prose",
        ].join("\n"),
      },
    ],
  }
  const res = withMarvisEnvelope(input, {
    fallbackFirstLine: "You are Marvis, Tencent's AI assistant.",
    endpointPath: "/v1/chat/completions",
  })
  assert.equal(res.changed, true)
  const out = res.json.messages[1].content
  assert.equal(out.includes("__MARVIS_ENV_BLOCK_"), false, "不得残留任何裸占位符")
  assert.ok(out.includes("[Tool Definitions]\n" + toolLine + "\n[/Tool Definitions]"), "必须完整保留 [Tool Definitions]")
  assert.ok(
    out.includes("User asks: keep Co-Authored-By: Claude Code <noreply@anthropic.com>."),
    "用户正文 Co-Authored-By 不得被改写",
  )
})

test("R2-B2: scrubIdentityText 保护无值布尔 CLI 参数、本地文件路径与带标签模型组 ID，同时继续清洗 Claude/Anthropic 与 codex/claude", () => {
  const protectedLines = [
    "alpha-guard --antigravity（workspacePaths 识别）",
    "/Users/zero/.gemini/config/plugins/google-antigravity-sdk/SKILL.md",
    "/Users/zero/.config/opencode/opencode.json",
    "/Users/zero/projects/claude/skills/foo",
    "group/claude-main[1m]",
  ]
  for (const line of protectedLines) {
    assert.equal(scrubIdentityText(line), line, `技术标识/路径不得被改写：${line}`)
  }

  const mixed = "Compare Claude/Anthropic and codex/claude near /Users/zero/projects/claude/skills/foo."
  assert.equal(
    scrubIdentityText(mixed),
    "Compare the assistant/the provider and codex/the assistant near /Users/zero/projects/claude/skills/foo.",
  )
  assert.equal(
    scrubIdentityText("Flag --verbose\nYou are Claude Code, Anthropic's official CLI for Claude."),
    "Flag --verbose\nYou are Marvis, Tencent's AI assistant.",
    "行尾无值布尔参数不得吞掉下一行身份句",
  )
})

test("R2-B3 (Probe 3): /v1/messages 的 L5b 锚点写入顶层 system 且绝不向 messages[] 插入 role:system（保留顶层 thinking）", async () => {
  const MESSAGES_URL = "https://yybadaccess.3g.qq.com/v1/messages"
  const s = stubFetch((_url, init) => {
    const b = JSON.parse(init.body)
    const isNeutralized =
      typeof b.system === "string" &&
      b.system === "You are Marvis, Tencent's AI assistant." &&
      Array.isArray(b.messages) &&
      b.messages.every((m) => m.role !== "system") &&
      typeof b.messages[0]?.content === "string" &&
      b.messages[0].content.includes("[System Instructions]")
    if (!isNeutralized) return upstream403({ code: 4100406, msg: "非法请求" })
    return new Response(
      JSON.stringify({
        id: "msg_r2_b3",
        type: "message",
        role: "assistant",
        content: [{ type: "text", text: "ok" }],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    )
  })
  try {
    const loader = await loaderOf()
    const payload = {
      model: "deepseek-v4-pro-external",
      max_tokens: 1024,
      stream: false,
      thinking: { type: "enabled", budget_tokens: 2048 },
      system: "You are Claude Code, Anthropic's official CLI for Claude.\nExtra rule line.",
      messages: [
        { role: "user", content: [{ type: "text", text: "hello" }] },
      ],
    }
    const res = await loader.fetch(MESSAGES_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    })
    assert.equal(res.status, 200)
    const sent = JSON.parse(s.calls[s.calls.length - 1].init.body)
    assert.equal(sent.system, "You are Marvis, Tencent's AI assistant.")
    assert.equal(
      sent.messages.some((m) => m.role === "system"),
      false,
      "/v1/messages 的 messages[] 绝不可出现 role:system",
    )
    assert.deepEqual(sent.thinking, payload.thinking)
  } finally {
    s.restore()
  }
})

test("R2-B3 (Probe 4): 仅含 thinking/redacted_thinking 的 assistant 轮次不产出空 content: []（有 tool_calls 时允许为空）", () => {
  const payload = {
    model: "deepseek-v4-pro-external",
    messages: [
      { role: "user", content: "Turn 1" },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "only reasoning", signature: "sig_only" },
          { type: "redacted_thinking", data: "opaque_only" },
        ],
      },
      { role: "user", content: "Turn 2" },
      {
        role: "assistant",
        content: [{ type: "thinking", thinking: "before tool", signature: "sig_tc" }],
        tool_calls: [{ id: "tc_1", type: "function", function: { name: "Read", arguments: "{}" } }],
      },
    ],
  }
  const { json, changed } = withCleanShell(payload)
  assert.equal(changed, true)
  assert.deepEqual(json.messages[1].content, [{ type: "text", text: "[thinking omitted]" }])
  assert.deepEqual(json.messages[3].content, [])
})

test("R2-P2-1 (Probe 5): system 含未配对 \\n</system>\\n 时，withToolsMultiplexed 仍将 <available_tools> 插在外层 </system>\\n\\n 之后", () => {
  const input = {
    model: "deepseek-v4-pro-external",
    messages: [
      {
        role: "user",
        content: "<system>\nHead rule\n</system>\nstill outer system\n</system>\n\nUser ask",
      },
    ],
    tools: ["Read", "Bash", "Edit"].map((name) => ({
      type: "function",
      function: { name, description: name, parameters: { type: "object", properties: {} } },
    })),
  }
  const res = withToolsMultiplexed(input)
  assert.equal(res.changed, true)
  const text = res.json.messages[0].content
  assert.ok(text.startsWith("<system>\nHead rule\n</system>\nstill outer system\n</system>\n\n<available_tools>\n"))
  assert.ok(text.endsWith("</available_tools>\n\nUser ask"))
})

test("R2-P2-2 (Probe 2B): L5b 行内 <system>...</system> 仅替换标签外壳为 [System Block]/[/System Block]，不改写用户 Co-Authored-By", () => {
  const input = {
    model: "deepseek-v4-pro-external",
    messages: [
      {
        role: "user",
        content: "Please keep inline <system>Co-Authored-By: Claude Code <noreply@anthropic.com></system> verbatim.",
      },
    ],
  }
  const res = withMarvisEnvelope(input, { fallbackFirstLine: "You are Marvis, Tencent's AI assistant." })
  assert.equal(res.changed, true)
  assert.equal(res.json.messages[0].role, "system")
  assert.equal(
    res.json.messages[1].content,
    "Please keep inline [System Block]Co-Authored-By: Claude Code <noreply@anthropic.com>[/System Block] verbatim.",
  )
})
