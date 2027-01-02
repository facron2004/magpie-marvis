// 0.3.10 回归锁：应对 2027-01-01 20:10+ 上游第 3 波 403/4100406 校验收紧（L5d_native_contract）
//
// 全部离线 mock fetch + 临时目录，绝不向上游发任何请求：
//   1. 冷启动第 3 波严格网关（同时拦截 3,535 字符截断前缀、平台不一致 X-Stainless-OS、非空 tools、
//      已公开的 [System Instructions]/[Tool Definitions]/<tool_call>/[Tool Result:] 包装指纹、
//      缺 <query> 用户包裹、反引号第三方 SDK/模型标识与历史 assistant.reasoning_content）→ L5d 第 9 跳自愈；
//   2. 极简 2 条消息 0 工具请求（复现 20:29:02 真实 403 样本结构）在 L5c 403 后于 L5d 恢复 200，且 0 工具不误解析 action_json；
//   3. 粘性窗口热升级（复现 20:10:43 真实故障）：officialBridgeUntil 生效期间 L0(L5c) 撞 403，
//      同请求第 2 跳直达 L5d 200，清除旧 officialBridgeUntil 并切换为 30m nativeContractUntil；
//   4. ```action_json 解析器、跨 chunk 分片 ```act + ion_json 嵌套重试、字符串内含 ``` / </tool_call> 不截断、
//      普通 ```js 代码块原样透传、白名单 fail-closed、reasoning_content 透传与 usage 单次发射；
//   5. 幂等性、多模态 image_url 保留、native_contract_fallback 独立开关与 <section>/<query> 证据脱敏。

import { test, beforeEach, after } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

import {
  DEFAULT_RETRY_BUDGET,
  getFallbackWindowState,
  loaderHook,
  resetFoldSystemWindow,
} from "../src/hooks/loader.mjs"
import {
  OFFICIAL_SYSTEM_FULL_MACOS,
  OFFICIAL_SYSTEM_FULL_WINDOWS,
  OFFICIAL_SYSTEM_PREFIX,
  officialSystemPromptFor,
} from "../src/marvis/official-system.mjs"
import {
  extractBridgedToolCalls,
  unwrapBridgedResponse,
  withNativeContract,
} from "../src/marvis/tool-bridge.mjs"

const CHAT_URL = "https://marvis.game.qq.com/v1/chat/completions"
const tempDirs = []

function makeTempEvidencePath() {
  const dir = mkdtempSync(join(tmpdir(), "marvis-403-0310-"))
  tempDirs.push(dir)
  return join(dir, "marvis-403-evidence.json")
}

beforeEach(() => resetFoldSystemWindow())
after(() => {
  for (const dir of tempDirs) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
})

function makeAuth(id = "a") {
  return {
    type: "api",
    key: `tok-${id}`,
    uid: `oid-${id}`,
    metadata: { openid: `oid-${id}`, guid: `aabbccdd11223344aabbccdd1122334${id}`, loginType: "2" },
  }
}

async function loaderOf(opts = {}, magpieMap = {}, auth = makeAuth("1")) {
  const input = {
    magpie: {
      options: () => magpieMap,
      option: (_provider, key) => magpieMap[key],
    },
  }
  return loaderHook(input, { forbiddenEvidencePath: makeTempEvidencePath(), ...opts })(async () => auth)
}

function stubFetch(handler) {
  const orig = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init })
    return handler(url, init, calls.length)
  }
  return {
    calls,
    restore() {
      globalThis.fetch = orig
    },
  }
}

function sseResponse(frames) {
  const encoder = new TextEncoder()
  return new Response(
    new ReadableStream({
      start(controller) {
        for (const frame of frames) controller.enqueue(encoder.encode(frame))
        controller.close()
      },
    }),
    { status: 200, headers: { "content-type": "text/plain; charset=utf-8" } },
  )
}

function upstream403() {
  return new Response(JSON.stringify({ code: 4100406, msg: "非法请求" }), {
    status: 403,
    headers: { "content-type": "application/json" },
  })
}

function headerValue(headers, name) {
  const lower = name.toLowerCase()
  for (const [k, v] of Object.entries(headers ?? {})) {
    if (k.toLowerCase() === lower) return v
  }
  return undefined
}

/**
 * 模拟 2027-01-01 20:10+ 上游第 3 波 `/v1/chat/completions` 严格校验器。
 */
function checkWave3NativeGate(body, headers) {
  const expectedPrompt = officialSystemPromptFor()
  const extRaw = headerValue(headers, "Ual-Access-MarvisExt")
  const ext = extRaw ? JSON.parse(extRaw) : {}
  const stainlessOs = headerValue(headers, "X-Stainless-OS")
  if (ext.clientPlatform === "Mac" && stainlessOs !== "MacOS") return "platform_header_mismatch"
  if (ext.clientPlatform === "PC" && stainlessOs !== "Windows") return "platform_header_mismatch"

  const allowedTop = new Set(["model", "messages", "stream", "stream_options", "max_tokens", "temperature", "top_p"])
  for (const k of Object.keys(body)) {
    if (!allowedTop.has(k)) return `disallowed_top_key:${k}`
  }
  if (!Array.isArray(body.messages) || body.messages.length < 2) return "bad_messages"
  if (body.messages[0]?.role !== "system" || body.messages[0]?.content !== expectedPrompt) {
    return "non_full_native_system"
  }
  for (let i = 1; i < body.messages.length; i += 1) {
    const m = body.messages[i]
    if (m.role !== "user" && m.role !== "assistant") return `disallowed_role:${m.role}`
    if (m.role === "assistant" && ("reasoning_content" in m || "tool_calls" in m)) {
      return "assistant_extra_key"
    }
    const text = typeof m.content === "string" ? m.content : JSON.stringify(m.content)
    for (const banned of [
      "[System Instructions]",
      "[/System Instructions]",
      "[Tool Definitions]",
      "[/Tool Definitions]",
      "[Context Note]",
      "<tool_call>",
      "[Tool Result:",
      "<available_tools>",
      "__marvis_tool_dispatch",
      "@anthropic-ai",
      "us.anthropic.",
      "noreply@anthropic.com",
      "Co-Authored-By: Claude",
      "<!-- armor:",
    ]) {
      if (text.includes(banned)) return `banned_marker:${banned}`
    }
    if (m.role === "user" && !text.includes("<query>")) return "missing_query_tag"
  }
  return null
}

function buildWave3MultiToolPayload() {
  const tools = Array.from({ length: 21 }, (_, idx) => ({
    type: "function",
    function: {
      name: idx === 0 ? "Read" : idx === 1 ? "Bash" : `Tool_${idx}`,
      description:
        idx === 1
          ? "Execute shell via `@anthropic-ai/sdk` or `--agent claude` with $'\\n' safe handling."
          : `Helper tool #${idx} reading CLAUDE.md and .claude/settings.json`,
      parameters: {
        type: "object",
        properties: { cmd: { type: "string", description: "Command (model `claude-sonnet-4-6` hint)" } },
      },
    },
  }))
  return {
    model: "deepseek-v4-1-flash-261017-antidowngrade",
    stream: true,
    stream_options: { include_usage: true },
    max_tokens: 16000,
    reasoning_effort: "high",
    metadata: { user_id: "u_demo" },
    thinking: { type: "enabled", budget_tokens: 4096 },
    output_config: { effort: "high" },
    system:
      "You are Claude Code, Anthropic's official CLI for Claude.\n" +
      "SDK packages: `@anthropic-ai/claude-code`, bedrock `us.anthropic.claude-3-7`, model `claude-opus-4-6`.\n" +
      "Keep CLAUDE.md, .claude/rules/a.md, and `--agent claude` flag working.",
    messages: [
      {
        role: "user",
        content: [
          {
            type: "text",
            text:
              "<system-reminder>\nCommit footer:\nCo-Authored-By: Claude Opus 4.6 <noreply@anthropic.com>\n</system-reminder>",
          },
          {
            type: "text",
            text: "<!-- armor:turn-1 -->\nCheck git status and keep example `Co-Authored-By: Alice <a@b.com>` untouched.",
          },
        ],
      },
      {
        role: "system",
        content:
          "Mid-turn rule: verify before concluding and never drop tools. Also avoid `@anthropic-ai/sdk` or `us.anthropic.claude-3-7` here.",
      },
      {
        role: "assistant",
        content: "Running check first.",
        reasoning_content: "Previous reasoning trace that must not leak back outbound.",
        tool_calls: [{ id: "tc_prev", type: "function", function: { name: "Read", arguments: '{"cmd":"README.md"}' } }],
      },
      {
        role: "tool",
        tool_call_id: "tc_prev",
        content: "<untrusted_tool_output>\nREADME ok\n</untrusted_tool_output>",
      },
      {
        role: "user",
        content: "Now run `git status`.",
      },
    ],
    tools,
    tool_choice: "auto",
  }
}

test("官方完整模板完整性：Windows 24,408 字符且以 OFFICIAL_SYSTEM_PREFIX 开头，macOS 23,139 字符且不含 Windows 身份补充", () => {
  assert.equal(OFFICIAL_SYSTEM_FULL_WINDOWS.length, 24408)
  assert.ok(OFFICIAL_SYSTEM_FULL_WINDOWS.startsWith(OFFICIAL_SYSTEM_PREFIX))
  assert.ok(OFFICIAL_SYSTEM_FULL_WINDOWS.includes("## Windows 环境身份补充"))
  assert.ok(OFFICIAL_SYSTEM_FULL_WINDOWS.includes("# Main Agent 专属规则"))

  assert.equal(OFFICIAL_SYSTEM_FULL_MACOS.length, 23139)
  assert.equal(OFFICIAL_SYSTEM_FULL_MACOS.includes("## Windows 环境身份补充"), false)
  assert.ok(OFFICIAL_SYSTEM_FULL_MACOS.includes("## macOS 专属规则"))
  assert.ok(OFFICIAL_SYSTEM_FULL_MACOS.includes("# Main Agent 专属规则"))

  assert.equal(officialSystemPromptFor("darwin"), OFFICIAL_SYSTEM_FULL_MACOS)
  assert.equal(officialSystemPromptFor("win32"), OFFICIAL_SYSTEM_FULL_WINDOWS)
})

test("L5d 原生契约冷启动自愈：21 工具 + 中途 system + 反引号指纹 + 历史 reasoning_content 在第 9 跳恢复 200 并建立 30m 粘性窗口", async () => {
  const rejectReasons = []
  const s = stubFetch((_url, init) => {
    const body = JSON.parse(init.body)
    const reason = checkWave3NativeGate(body, init.headers)
    if (reason) {
      rejectReasons.push(reason)
      return upstream403()
    }
    return sseResponse([
      'data: {"id":"w3","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":"Checking status.\\n```act"},"finish_reason":null}]}\n\n',
      'data: {"id":"w3","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"ion_json\\n{\\"name\\":\\"Bash\\",\\"arguments\\":{\\"cmd\\":\\"git status\\"}}\\n`"},"finish_reason":null}]}\n\n',
      'data: {"id":"w3","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"``"},"finish_reason":"stop"}],"usage":{"prompt_tokens":100,"completion_tokens":20,"total_tokens":120}}\n\n',
      "data: [DONE]\n\n",
    ])
  })

  try {
    const loader = await loaderOf()
    const res = await loader.fetch(CHAT_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(buildWave3MultiToolPayload()),
    })
    assert.equal(res.status, 200)
    assert.equal(DEFAULT_RETRY_BUDGET, 9)
    assert.equal(s.calls.length, 9, `L0..L5c 全拒（${rejectReasons.join(",")}）后应在 L5d 第 9 跳命中 200`)

    const sent = JSON.parse(s.calls[8].init.body)
    assert.equal(sent.messages[0].role, "system")
    assert.equal(sent.messages[0].content, officialSystemPromptFor())
    assert.equal("tools" in sent, false)
    assert.equal("reasoning_effort" in sent, false)
    assert.equal("metadata" in sent, false)
    assert.equal("thinking" in sent, false)
    assert.equal("output_config" in sent, false)

    const allUserText = sent.messages
      .filter((m) => m.role === "user")
      .map((m) => m.content)
      .join("\n")
    // 100% 保留业务规则、全部 21 个工具与用户正文（零 L6/L7 降级）
    assert.ok(allUserText.includes('<section name="conversation_project" operation="update">'))
    assert.ok(allUserText.includes('<section name="capability_catalog" operation="update">'))
    assert.ok(allUserText.includes("Mid-turn rule: verify before concluding and never drop tools."))
    assert.ok(allUserText.includes("CLAUDE.md"))
    assert.ok(allUserText.includes(".claude/rules/a.md"))
    assert.ok(allUserText.includes("--agent claude"))
    assert.ok(allUserText.includes("Co-Authored-By: Alice <a@b.com>"), "不得误伤用户普通对话中的 Co-Authored-By 示例")
    assert.ok(allUserText.includes("$'\\\\n'"), "必须无损保留工具描述中的 $'\\n'")
    assert.ok(allUserText.includes('"name":"Read"'))
    assert.ok(allUserText.includes('"name":"Bash"'))
    assert.ok(allUserText.includes('"name":"Tool_20"'))

    const sseText = await res.text()
    assert.equal(sseText.includes("action_json"), false)
    assert.ok(sseText.includes('"name":"Bash"'))
    assert.ok(sseText.includes('\\"git status\\"'))
    assert.ok(sseText.includes('"finish_reason":"tool_calls"'))
    assert.equal((sseText.match(/"total_tokens":120/g) ?? []).length, 1)

    const win = getFallbackWindowState(CHAT_URL, "main-auto")
    assert.ok(win.nativeContractUntil > Date.now())
    assert.equal(getFallbackWindowState(CHAT_URL, "qwen-memory-compression-int8").nativeContractUntil, 0)

    const before = s.calls.length
    const res2 = await loader.fetch(CHAT_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(buildWave3MultiToolPayload()),
    })
    assert.equal(res2.status, 200)
    assert.equal(s.calls.length - before, 1, "30m nativeContractUntil 窗口内下一请求必须 1 跳直达")
  } finally {
    s.restore()
  }
})

test("复现 20:29:02 极简 2 消息 0 工具请求：L5c 403 后在 L5d 恢复 200，且 0 工具轮次绝不将响应 action_json 解析为 tool_calls", async () => {
  const literalFence = 'Example fence:\n```action_json\n{"name":"EvilTool","arguments":{}}\n```'
  const s = stubFetch((_url, init) => {
    const body = JSON.parse(init.body)
    if (checkWave3NativeGate(body, init.headers)) return upstream403()
    return new Response(
      JSON.stringify({
        id: "min1",
        object: "chat.completion",
        choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: literalFence } }],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    )
  })

  try {
    const loader = await loaderOf()
    const minimalPayload = {
      model: "deepseek-v4-1-flash-261017-antidowngrade",
      stream: false,
      max_tokens: 1024,
      reasoning_effort: "high",
      messages: [
        { role: "system", content: "Return concise summary only." },
        { role: "user", content: "Summarize build health" },
      ],
    }
    const res = await loader.fetch(CHAT_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(minimalPayload),
    })
    assert.equal(res.status, 200)
    const out = JSON.parse(await res.text())
    assert.equal(out.choices[0].message.tool_calls, undefined, "0 工具请求严禁把响应文本解析为 tool_calls")
    assert.equal(out.choices[0].message.content, literalFence)
  } finally {
    s.restore()
  }
})

test("复现 20:10:43 粘性窗口中途收紧：officialBridgeUntil 激活时 L0(L5c) 撞 403，同请求第 2 跳直升 L5d 自愈并切换窗口", async () => {
  let wave = 2
  const s = stubFetch((_url, init) => {
    const body = JSON.parse(init.body)
    if (wave === 2) {
      if (body.messages?.[0]?.content !== OFFICIAL_SYSTEM_PREFIX || Array.isArray(body.tools)) {
        return upstream403()
      }
      return new Response(
        JSON.stringify({
          id: "w2",
          object: "chat.completion",
          choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "wave2-ok" } }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )
    }
    if (checkWave3NativeGate(body, init.headers)) return upstream403()
    return new Response(
      JSON.stringify({
        id: "w3",
        object: "chat.completion",
        choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "wave3-ok" } }],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    )
  })

  try {
    const loader = await loaderOf()
    const payload = {
      model: "deepseek-v4-1-flash-261017-antidowngrade",
      stream: false,
      messages: [
        { role: "system", content: "Keep answers brief." },
        { role: "user", content: "ping" },
      ],
    }
    // 阶段 1：Wave-2 下预热 L5c 的 officialBridgeUntil 粘性窗口
    const r1 = await loader.fetch(CHAT_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    })
    assert.equal(r1.status, 200)
    assert.ok(getFallbackWindowState(CHAT_URL, "deepseek-v4-pro-external").officialBridgeUntil > Date.now())

    // 阶段 2：20:10 上游切到 Wave-3，L5c 在 L0 被拒，同请求第 2 跳必须直达 L5d 自愈（而非全 skip 报 403）
    wave = 3
    const beforeUpgrade = s.calls.length
    const r2 = await loader.fetch(CHAT_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    })
    assert.equal(r2.status, 200)
    assert.equal(s.calls.length - beforeUpgrade, 2, "L0(L5c) 403 后同请求第 2 跳即升级 L5d 成功")
    const winAfter = getFallbackWindowState(CHAT_URL, "deepseek-v4-pro-external")
    assert.equal(winAfter.officialBridgeUntil, 0, "旧 L5c 粘性窗口应被清零")
    assert.ok(winAfter.nativeContractUntil > Date.now(), "新 L5d 粘性窗口应生效")

    // 阶段 3：后续请求 1 跳直达 L5d
    const beforeWarm = s.calls.length
    const r3 = await loader.fetch(CHAT_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    })
    assert.equal(r3.status, 200)
    assert.equal(s.calls.length - beforeWarm, 1)
  } finally {
    s.restore()
  }
})

test("native action_json 解析器：字符串内含 ``` 与 </tool_call> 不截断、跨 chunk ```act+ion_json 嵌套重试、普通 ```js 代码块透传", async () => {
  const allowed = new Set(["Write", "Read"])
  const complexCode = 'const snippet = "```js\\nconsole.log(1)\\n``` and </tool_call>";'
  const raw =
    "Here is a normal code block:\n```js\nconsole.log('keep me')\n```\n" +
    `\`\`\`action_json\n${JSON.stringify({ name: "Write", arguments: { path: "a.js", content: complexCode } })}\n\`\`\``
  const parsed = extractBridgedToolCalls(raw, allowed, { format: "native" })
  assert.equal(parsed.toolCalls.length, 1)
  assert.equal(parsed.toolCalls[0].function.name, "Write")
  assert.deepEqual(JSON.parse(parsed.toolCalls[0].function.arguments), {
    path: "a.js",
    content: complexCode,
  })
  assert.ok(parsed.content.includes("```js\nconsole.log('keep me')\n```"))

  // 空/缺失白名单必须 fail-closed
  assert.equal(extractBridgedToolCalls(raw, new Set(), { format: "native" }).toolCalls.length, 0)
  assert.equal(extractBridgedToolCalls(raw, undefined, { format: "native" }).toolCalls.length, 0)

  // 流式跨 chunk 边界：前置未闭合 ```action_json + 跨 chunk 的 ```act / ion_json 内层合法调用 + reasoning_content
  const sseResp = sseResponse([
    'data: {"id":"n1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","reasoning_content":"step1","content":"Use ```action_json format:\\n{\\"bad\\":1}\\n```act"},"finish_reason":null}]}\n\n',
    'data: {"id":"n1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"ion_json\\n{\\"name\\":\\"Read\\",\\"arguments\\":{\\"path\\":\\"ok.md\\"}}\\n```"},"finish_reason":null}]}\n\n',
    'data: {"id":"n1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"reasoning_content":" step2"},"finish_reason":"stop"}],"usage":{"prompt_tokens":9,"completion_tokens":4,"total_tokens":13}}\n\n',
    "data: [DONE]\n\n",
  ])
  const outSse = await unwrapBridgedResponse(sseResp, allowed, { format: "native" }).text()
  assert.ok(outSse.includes('"reasoning_content":"step1"'))
  assert.ok(outSse.includes('"reasoning_content":" step2"'))
  assert.ok(outSse.includes('"name":"Read"'))
  assert.ok(outSse.includes('\\"ok.md\\"'))
  assert.ok(outSse.includes('"finish_reason":"tool_calls"'))
  assert.equal((outSse.match(/"total_tokens":13/g) ?? []).length, 1)
})

test("withNativeContract 幂等性、保留多模态 image_url、以及 L5d 403 落盘证据对 <section>/<query> 的强脱敏", async () => {
  const multimodal = {
    model: "deepseek-v4-pro-external",
    messages: [
      { role: "system", content: "Inspect screenshot carefully." },
      {
        role: "user",
        content: [
          { type: "text", text: "What error is shown?" },
          { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=" } },
        ],
      },
    ],
  }
  const first = withNativeContract(multimodal, { endpointPath: "/v1/chat/completions" })
  assert.equal(first.changed, true)
  assert.equal(
    first.json.messages[1].content.some((b) => b.type === "image_url"),
    true,
    "多模态 image_url 块必须原样保留",
  )
  const textBlocks = first.json.messages[1].content.filter((b) => b.type === "text").map((b) => b.text).join("\n")
  assert.match(textBlocks, /<query>\nWhat error is shown\?\n<\/query>/)

  const second = withNativeContract(first.json, { endpointPath: "/v1/chat/completions" })
  assert.equal(second.changed, false, "withNativeContract 重复调用必须幂等（changed=false）")

  // 验证证据落盘对上游回显中 <section>/<query> 内部会话正文的强脱敏
  const evidencePath = makeTempEvidencePath()
  const SECRET_QUERY = "ULTRA_SECRET_USER_QUERY_99481"
  const SECRET_SECTION = "ULTRA_SECRET_SYSTEM_SECTION_77219"
  const s = stubFetch(() =>
    new Response(
      JSON.stringify({
        code: 4100406,
        msg: `非法请求: <section name="conversation_project">${SECRET_SECTION}</section> <query>${SECRET_QUERY}</query>`,
      }),
      { status: 403, headers: { "content-type": "application/json" } },
    ),
  )
  try {
    const loader = await loaderOf({ forbiddenEvidencePath: evidencePath })
    const res = await loader.fetch(CHAT_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "deepseek-v4-pro-external",
        messages: [
          { role: "system", content: SECRET_SECTION },
          { role: "user", content: SECRET_QUERY },
        ],
      }),
    })
    assert.equal(res.status, 403)
    const rawSaved = readFileSync(evidencePath, "utf8")
    assert.equal(rawSaved.includes(SECRET_QUERY), false, "严禁泄露 <query> 内用户正文")
    assert.equal(rawSaved.includes(SECRET_SECTION), false, "严禁泄露 <section> 内系统指令正文")
    const saved = JSON.parse(rawSaved)
    assert.equal(saved.latest.outboundRequestShape.wrapperTags.nativeContractEnvelope, true)
    assert.equal(saved.latest.outboundRequestShape.wrapperTags.neutralEnvelope, false)
  } finally {
    s.restore()
  }
})
