// tests/loader-403-bridge.test.mjs —— L5c 官方模板前缀 + 文本工具桥接回归锁（2027-01-01 403/4100406 根因修复）
//
// 模拟真实上游新规：
//   · messages[0]（role:"system"）必须逐字以 OFFICIAL_SYSTEM_PREFIX 开头；
//   · 任何非空 tools 数组（>=1）均返回 403 / 4100406。
//
// 全部离线：mock globalThis.fetch + 临时目录，不访问真实上游。

import test, { afterEach } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  loaderHook,
  resetFoldSystemWindow,
  getFallbackWindowState,
  DEFAULT_RETRY_BUDGET,
} from "../src/hooks/loader.mjs"
import { OFFICIAL_SYSTEM_PREFIX } from "../src/marvis/official-system.mjs"
import { withOfficialBridge, extractBridgedToolCalls, unwrapBridgedResponse } from "../src/marvis/tool-bridge.mjs"

const CHAT_URL = "https://yybadaccess.3g.qq.com/v1/chat/completions"
const MESSAGES_URL = "https://yybadaccess.3g.qq.com/v1/messages"

function makeAuth(ch = "a") {
  return Object.freeze({
    access: `mv_test_bridge_${ch}`,
    uid: ch.repeat(32),
    metadata: { openid: ch.repeat(32), guid: "0".repeat(32), loginType: "2" },
  })
}

let tempDirs = []
function makeTempEvidencePath() {
  const dir = mkdtempSync(join(tmpdir(), "marvis-bridge-test-"))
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

async function loaderOf(options = {}, switches = {}, auth = makeAuth("a")) {
  const input = {
    magpie: {
      option: (_provider, key) => (key in switches ? switches[key] : undefined),
    },
  }
  return loaderHook(input, { forbiddenEvidencePath: makeTempEvidencePath(), ...options })(async () => auth)
}

function makeClaudeLikePayload() {
  return {
    model: "deepseek-v4-1-flash-261017-antidowngrade",
    stream: true,
    stream_options: { include_usage: true },
    max_tokens: 256,
    reasoning_effort: "high",
    messages: [
      { role: "system", content: "You are Claude Code.\nAlways verify facts and keep CLAUDE.md intact." },
      { role: "user", content: [{ type: "text", text: "Check a.txt and reply." }] },
    ],
    tools: [
      { type: "function", function: { name: "Read", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } } },
      { type: "function", function: { name: "Bash", description: "Run shell with $'\\n'", parameters: { type: "object", properties: { cmd: { type: "string" } }, required: ["cmd"] } } },
      { type: "function", function: { name: "Monitor", description: "Watch logs using $'\\n' delimiter", parameters: { type: "object", properties: { cmd: { type: "string" } }, required: ["cmd"] } } },
    ],
  }
}

function sseResponse(lines) {
  const encoder = new TextEncoder()
  const stream = new ReadableStream({
    start(controller) {
      for (const line of lines) controller.enqueue(encoder.encode(line))
      controller.close()
    },
  })
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8" } })
}

test("L5c 自愈：上游要求逐字 OFFICIAL_SYSTEM_PREFIX 且拒绝非空 tools 时，8 跳内完成自愈并建立 30m 按桶粘性窗口", async () => {
  const s = stubFetch((_url, init) => {
    const body = JSON.parse(init.body)
    const m0 = body.messages?.[0]
    const hasOfficial =
      m0?.role === "system" && typeof m0.content === "string" && m0.content.startsWith(OFFICIAL_SYSTEM_PREFIX)
    const hasTools = Array.isArray(body.tools) && body.tools.length > 0
    if (!hasOfficial || hasTools) {
      return new Response(JSON.stringify({ code: 4100406, msg: "非法请求" }), {
        status: 403,
        headers: { "content-type": "application/json" },
      })
    }
    return sseResponse([
      'data: {"id":"c1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":"Checking... <to"},"finish_reason":null}]}\n\n',
      'data: {"id":"c1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"ol_call>{\\"name\\":\\"Read\\",\\"arguments\\":{\\"path\\":\\"a.txt\\"}}</to"},"finish_reason":null}]}\n\n',
      'data: {"id":"c1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"ol_call>"},"finish_reason":"stop"}]}\n\n',
      'data: {"id":"c1","object":"chat.completion.chunk","choices":[],"usage":{"prompt_tokens":10,"completion_tokens":5,"total_tokens":15}}\n\n',
      "data: [DONE]\n\n",
    ])
  })

  try {
    const loader = await loaderOf()
    const res = await loader.fetch(CHAT_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(makeClaudeLikePayload()),
    })
    assert.equal(res.status, 200)
    assert.equal(DEFAULT_RETRY_BUDGET, 9)
    assert.equal(s.calls.length, 8, "L0..L5b 全拒后应在 L5c 第 8 跳命中 200")

    const sent = JSON.parse(s.calls[7].init.body)
    assert.equal(sent.messages[0].role, "system")
    assert.equal(sent.messages[0].content, OFFICIAL_SYSTEM_PREFIX)
    assert.equal("tools" in sent, false)
    assert.equal("tool_choice" in sent, false)
    assert.equal("reasoning_effort" in sent, false)
    assert.match(sent.messages[1].content, /\[System Instructions\]/)
    assert.match(sent.messages[1].content, /Always verify facts and keep CLAUDE\.md intact\./)
    assert.match(sent.messages[1].content, /\[Tool Definitions\]/)
    assert.equal(sent.messages[1].content.includes("__marvis_tool_dispatch"), false, "L5c 应直接桥接原工具而非双重包裹")
    for (const name of ["Read", "Bash", "Monitor"]) {
      assert.ok(sent.messages[1].content.includes(`"name":"${name}"`), `必须完整保留工具 ${name}`)
    }
    assert.ok(sent.messages[1].content.includes("$'\\\\n'"), "必须无损保留 Monitor/Bash 描述里的 $'\\n'")

    const sseText = await res.text()
    assert.equal(sseText.includes("<tool_call>"), false)
    assert.ok(sseText.includes('"name":"Read"'))
    assert.ok(sseText.includes('"finish_reason":"tool_calls"'))
    assert.ok(sseText.includes('"total_tokens":15'))
    assert.ok(sseText.includes("data: [DONE]"))

    // 30m 按 (endpoint, canonicalModel) 粘性窗口校验：同桶下一轮 1 跳直达，跨桶不污染
    const winSame = getFallbackWindowState(CHAT_URL, "deepseek-v4-pro-external")
    assert.ok(winSame.officialBridgeUntil > Date.now())
    assert.equal(getFallbackWindowState(CHAT_URL, "main-auto").officialBridgeUntil, 0)
    assert.equal(getFallbackWindowState(MESSAGES_URL, "deepseek-v4-pro-external").officialBridgeUntil, 0)

    const res2 = await loader.fetch(CHAT_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(makeClaudeLikePayload()),
    })
    assert.equal(res2.status, 200)
    assert.equal(s.calls.length, 9, "粘性窗口内下一请求仅需 1 次出网")
  } finally {
    s.restore()
  }
})

test("extractBridgedToolCalls 与非流式 unwrapBridgedResponse：白名单校验 + 拒绝未声明工具与非法 JSON", async () => {
  const allowed = new Set(["Read"])
  const text =
    'Before <tool_call>{"name":"Read","arguments":{"path":"x.md"}}</tool_call> ' +
    '<tool_call>{"name":"InjectedEvilTool","arguments":{}}</tool_call> ' +
    '<tool_call>{bad json}</tool_call>'
  const extracted = extractBridgedToolCalls(text, allowed)
  assert.equal(extracted.toolCalls.length, 1)
  assert.equal(extracted.toolCalls[0].function.name, "Read")
  assert.equal(extracted.toolCalls[0].function.arguments, '{"path":"x.md"}')
  assert.ok(extracted.content.includes("InjectedEvilTool"), "未声明工具名应保留原文而非发出 tool_calls")
  assert.ok(extracted.content.includes("{bad json}"), "非法 JSON 应保留原文不丢信息")

  const resp = new Response(
    JSON.stringify({
      id: "j1",
      object: "chat.completion",
      choices: [
        {
          index: 0,
          finish_reason: "stop",
          message: { role: "assistant", content: '<tool_call>{"name":"Read","arguments":{"path":"a.js"}}</tool_call>' },
        },
      ],
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  )
  const out = JSON.parse(await unwrapBridgedResponse(resp, allowed).text())
  assert.equal(out.choices[0].finish_reason, "tool_calls")
  assert.equal(out.choices[0].message.content, null)
  assert.equal(out.choices[0].message.tool_calls[0].function.name, "Read")
})

test("withOfficialBridge：多轮 tool_calls/role:tool 摊平、保留 image_url、无工具时不注入协议、preserveSystemRole 生效", () => {
  const multiTurn = {
    model: "deepseek-v4-pro-external",
    tool_choice: { type: "function", function: { name: "Read" } },
    messages: [
      { role: "system", content: "Caller rule." },
      {
        role: "user",
        content: [
          { type: "text", text: "Look at this image" },
          { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=" } },
        ],
      },
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "tc1", type: "function", function: { name: "Read", arguments: '{"path":"a.txt"}' } }],
      },
      { role: "tool", tool_call_id: "tc1", content: "file content here" },
      { role: "user", content: "Summarize it." },
    ],
    tools: [{ type: "function", function: { name: "Read", description: "Read", parameters: { type: "object", properties: {} } } }],
  }
  const r1 = withOfficialBridge(multiTurn, { endpointPath: "/v1/chat/completions" })
  assert.equal(r1.changed, true)
  assert.equal(r1.bridgedTools, true)
  assert.equal("tools" in r1.json, false)
  assert.equal("tool_choice" in r1.json, false)
  assert.equal(r1.json.messages[0].content, OFFICIAL_SYSTEM_PREFIX)
  assert.equal(
    r1.json.messages[1].content.some((b) => b.type === "image_url"),
    true,
    "必须保留 image_url 多模态块",
  )
  assert.match(r1.json.messages[2].content, /<tool_call>\{"name":"Read","arguments":\{"path":"a\.txt"\}\}<\/tool_call>/)
  assert.equal(r1.json.messages[3].role, "user")
  assert.match(r1.json.messages[3].content, /\[Tool Result: Read\]\nfile content here/)
  assert.match(r1.json.messages[3].content, /Summarize it\./)

  const noTools = {
    model: "deepseek-v4-pro-external",
    messages: [
      { role: "system", content: "Keep me." },
      { role: "user", content: "reply exactly OK" },
    ],
  }
  const r2 = withOfficialBridge(noTools, { endpointPath: "/v1/chat/completions", preserveSystemRole: true })
  assert.equal(r2.bridgedTools, false)
  assert.equal(r2.json.messages[0].content, `${OFFICIAL_SYSTEM_PREFIX}\n\nKeep me.`)
  assert.equal(r2.json.messages[1].content, "reply exactly OK")
})

test("official_bridge_fallback=false 可关闭 L5c；宿主 option() 对未声明键返回 false 时不得误关 L5c", async () => {
  const s = stubFetch(() => new Response(JSON.stringify({ code: 4100406, msg: "非法请求" }), { status: 403 }))
  try {
    const loader = await loaderOf({ official_bridge_fallback: false })
    const res = await loader.fetch(CHAT_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(makeClaudeLikePayload()),
    })
    assert.equal(res.status, 403)
    assert.equal(s.calls.length, 7)

    // 模拟真实 Magpie 宿主 host.js：option(provider, key) 对未声明键返回 false 而非 undefined
    resetFoldSystemWindow()
    const realHostInput = {
      magpie: {
        options: () => ({
          first_line_fallback: true,
          first_line_always: false,
          clean_shell_fallback: true,
          scrub_identity_fallback: true,
          marvis_envelope_fallback: true,
        }),
        option: (_provider, key) =>
          ({
            first_line_fallback: true,
            first_line_always: false,
            clean_shell_fallback: true,
            scrub_identity_fallback: true,
            marvis_envelope_fallback: true,
          })[key] === true,
      },
    }
    const realLoader = await loaderHook(realHostInput, { forbiddenEvidencePath: makeTempEvidencePath() })(
      async () => makeAuth("b"),
    )
    const before = s.calls.length
    const res2 = await realLoader.fetch(CHAT_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(makeClaudeLikePayload()),
    })
    assert.equal(res2.status, 403)
    assert.equal(s.calls.length - before, 9, "未声明键返回 false 时 L5c/L5d 仍必须正常触发")
  } finally {
    s.restore()
  }
})

test("B1 Probe 1 & 5: parseToolCallInner 空/缺失白名单 fail-closed；无工具历史与 tool_choice:none 不挂解析器", async () => {
  const evil = '<tool_call>{"name":"ARBITRARY_EVIL_TOOL","arguments":{"x":1}}</tool_call>'
  assert.equal(extractBridgedToolCalls(evil, new Set()).toolCalls.length, 0, "空 Set 必须 fail-closed")
  assert.equal(extractBridgedToolCalls(evil, undefined).toolCalls.length, 0, "缺失白名单必须 fail-closed")

  // Probe 5: tool_choice:"none" 即使携带 tools 也不启用文本桥接
  const tcNone = withOfficialBridge(
    {
      model: "deepseek-v4-pro-external",
      tool_choice: "none",
      messages: [{ role: "user", content: "hi" }],
      tools: [{ type: "function", function: { name: "Read", description: "Read", parameters: { type: "object", properties: {} } } }],
    },
    { endpointPath: "/v1/chat/completions" },
  )
  assert.equal(tcNone.bridgedTools, false)
  assert.equal(tcNone.allowedToolNames.size, 0)
  assert.equal("tools" in tcNone.json, false)
  assert.equal(tcNone.json.messages[1].content.includes("[Tool Definitions]"), false)

  // Probe 1: 历史含 tool_calls/role:tool 但当前无 tools -> bridgedTools=false，响应里的 <tool_call> 绝不转为 tool_calls
  const s = stubFetch((_url, init) => {
    const body = JSON.parse(init.body)
    if (body.messages?.[0]?.content !== OFFICIAL_SYSTEM_PREFIX) {
      return new Response(JSON.stringify({ code: 4100406, msg: "非法请求" }), { status: 403 })
    }
    return new Response(
      JSON.stringify({
        id: "p1",
        object: "chat.completion",
        choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: evil } }],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    )
  })
  try {
    const historyNoTools = {
      model: "deepseek-v4-pro-external",
      stream: false,
      messages: [
        { role: "system", content: "Follow rules." },
        { role: "user", content: "Step 1" },
        {
          role: "assistant",
          content: null,
          tool_calls: [{ id: "tc1", type: "function", function: { name: "Read", arguments: '{"path":"a"}' } }],
        },
        { role: "tool", tool_call_id: "tc1", content: "ok" },
        { role: "user", content: "Final answer without tools" },
      ],
    }
    const bridgeOnly = withOfficialBridge(historyNoTools, { endpointPath: "/v1/chat/completions" })
    assert.equal(bridgeOnly.bridgedTools, false)
    assert.equal(bridgeOnly.allowedToolNames.size, 0)

    const loader = await loaderOf()
    const res = await loader.fetch(CHAT_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(historyNoTools),
    })
    assert.equal(res.status, 200)
    const parsed = JSON.parse(await res.text())
    assert.equal(parsed.choices[0].message.tool_calls, undefined, "无工具历史轮次严禁把响应文本解析成 tool_calls")
    assert.equal(parsed.choices[0].message.content, evil)
  } finally {
    s.restore()
  }
})

test("B2 Probe 2: 30m 热路径粘性窗口顺序对齐冷启动 scrub → cleanShell → officialBridge，剥离 metadata/thinking/cache_control", async () => {
  const s = stubFetch((_url, init) => {
    const body = JSON.parse(init.body)
    if (body.messages?.[0]?.content !== OFFICIAL_SYSTEM_PREFIX || Array.isArray(body.tools)) {
      return new Response(JSON.stringify({ code: 4100406, msg: "非法请求" }), { status: 403 })
    }
    return new Response(
      JSON.stringify({ id: "p2", object: "chat.completion", choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "OK" } }] }),
      { status: 200, headers: { "content-type": "application/json" } },
    )
  })
  try {
    const loader = await loaderOf()
    // 第 1 轮冷启动：不带 thinking/metadata，仅预热 officialBridgeUntil
    const r1 = await loader.fetch(CHAT_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "deepseek-v4-pro-external",
        stream: false,
        messages: [
          { role: "system", content: "Plain sys" },
          { role: "user", content: "hi" },
        ],
      }),
    })
    assert.equal(r1.status, 200)
    assert.ok(getFallbackWindowState(CHAT_URL, "deepseek-v4-pro-external").officialBridgeUntil > Date.now())

    // 第 2 轮热路径：携带非官方 metadata / thinking / reasoning_effort / cache_control 与历史 thinking 块
    const before = s.calls.length
    const r2 = await loader.fetch(CHAT_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "deepseek-v4-pro-external",
        stream: false,
        metadata: { user_id: "u_secret" },
        thinking: { type: "enabled", budget_tokens: 1024 },
        reasoning_effort: "high",
        messages: [
          { role: "system", content: "Plain sys" },
          { role: "user", content: [{ type: "text", text: "q1", cache_control: { type: "ephemeral" } }] },
          { role: "assistant", content: [{ type: "thinking", thinking: "old" }, { type: "text", text: "a1" }] },
          { role: "user", content: "q2" },
        ],
      }),
    })
    assert.equal(r2.status, 200)
    assert.equal(s.calls.length - before, 1, "热路径应 1 跳直达")
    const warmSent = JSON.parse(s.calls[s.calls.length - 1].init.body)
    assert.equal("metadata" in warmSent, false)
    assert.equal("thinking" in warmSent, false)
    assert.equal("reasoning_effort" in warmSent, false)
    assert.equal(JSON.stringify(warmSent).includes("cache_control"), false)
    assert.equal(JSON.stringify(warmSent).includes('"type":"thinking"'), false)
    assert.equal(warmSent.messages[0].content, OFFICIAL_SYSTEM_PREFIX)
  } finally {
    s.restore()
  }
})

test("B3 Probe 3A/3B/4: 嵌套 <tool_call> 重试、字符串内 </tool_call> 不截断、SSE 透传 reasoning_content 且 usage 仅发射 1 次", async () => {
  const allowed = new Set(["Read", "Write"])

  // Probe 3A: 前置未闭合字面量 <tool_call> + 内层合法调用
  const p3a = 'Remember to use <tool_call> tags.\n<tool_call>{"name":"Read","arguments":{"path":"a.txt"}}</tool_call>'
  const e3a = extractBridgedToolCalls(p3a, allowed)
  assert.equal(e3a.toolCalls.length, 1)
  assert.equal(e3a.toolCalls[0].function.name, "Read")
  assert.equal(e3a.toolCalls[0].function.arguments, '{"path":"a.txt"}')
  assert.equal(e3a.content, "Remember to use <tool_call> tags.")

  // Probe 3B: JSON 字符串字面量内含 </tool_call>
  const p3b = '<tool_call>{"name":"Write","arguments":{"path":"t.js","content":"const x = \\"</tool_call>\\";"}}</tool_call>'
  const e3b = extractBridgedToolCalls(p3b, allowed)
  assert.equal(e3b.toolCalls.length, 1)
  assert.equal(e3b.toolCalls[0].function.name, "Write")
  assert.deepEqual(JSON.parse(e3b.toolCalls[0].function.arguments), {
    path: "t.js",
    content: 'const x = "</tool_call>";',
  })

  // Probe 3A + 3B + 4 流式 SSE 综合校验
  const sseResp = sseResponse([
    'data: {"id":"s1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","reasoning_content":"Think 1"},"finish_reason":null}]}\n\n',
    'data: {"id":"s1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"reasoning_content":" + 2","content":"Remember to use <tool_call> tags.\\n"},"finish_reason":null}]}\n\n',
    'data: {"id":"s1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"<tool_call>{\\"name\\":\\"Write\\",\\"arguments\\":{\\"path\\":\\"t.js\\",\\"content\\":\\"const x = \\\\\\"</tool_call>\\\\\\";\\"}}</tool_call>"},"finish_reason":null}]}\n\n',
    'data: {"id":"s1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"reasoning_content":" done"},"finish_reason":"stop"}],"usage":{"prompt_tokens":12,"completion_tokens":8,"total_tokens":20}}\n\n',
    'data: {"id":"s1","object":"chat.completion.chunk","choices":[],"usage":{"prompt_tokens":12,"completion_tokens":8,"total_tokens":20}}\n\n',
    "data: [DONE]\n\n",
  ])
  const outSse = await unwrapBridgedResponse(sseResp, allowed).text()
  assert.ok(outSse.includes('"reasoning_content":"Think 1"'))
  assert.ok(outSse.includes('"reasoning_content":" + 2"'))
  assert.ok(outSse.includes('"reasoning_content":" done"'))
  assert.ok(outSse.includes('"name":"Write"'))
  assert.ok(outSse.includes('\\"const x = \\\\\\"</tool_call>\\\\\\";\\"'))
  assert.ok(outSse.includes('"finish_reason":"tool_calls"'))
  assert.equal((outSse.match(/"total_tokens":20/g) ?? []).length, 1, "usage.total_tokens 必须仅发射 1 次")
})

test("P2: withOfficialBridge 在 /v1/messages 与 /v1/responses 保留 tools 原样不做文本桥接", () => {
  const sampleTools = [{ name: "Read", description: "Read", input_schema: { type: "object", properties: {} } }]
  const msgRes = withOfficialBridge(
    { model: "deepseek-v4-pro-external", system: "Old", messages: [{ role: "user", content: "hi" }], tools: sampleTools, tool_choice: { type: "auto" } },
    { endpointPath: "/v1/messages" },
  )
  assert.equal(msgRes.bridgedTools, false)
  assert.deepEqual(msgRes.json.tools, sampleTools)
  assert.deepEqual(msgRes.json.tool_choice, { type: "auto" })

  const respRes = withOfficialBridge(
    { model: "deepseek-v4-pro-external", instructions: "Old", input: "hi", tools: sampleTools },
    { endpointPath: "/v1/responses" },
  )
  assert.equal(respRes.bridgedTools, false)
  assert.deepEqual(respRes.json.tools, sampleTools)
})
