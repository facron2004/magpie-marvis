// tests/loader-403-bridge.test.mjs —— 2027-01-02 system=Hello 文本桥接回归锁
//
// 上游 `/v1/chat/completions` 规则：
//   · system 只接受字面量 `Hello`（或完整官方模板），其他 system 一律 403 / 4100406；
//   · 任何非空 tools 数组 → 403 / 4100406。
// 插件统一走文本桥接：system 固定 Hello，调用方 system 与工具目录折进首条 user，
// 响应侧把 <tool_call>（含 hy4 常见的未闭合块）还原成标准 tool_calls。
//
// 全部离线：mock globalThis.fetch，不访问真实上游。

import test, { afterEach } from "node:test"
import assert from "node:assert/strict"

import { loaderHook } from "../src/hooks/loader.mjs"
import { withOfficialBridge, extractBridgedToolCalls, unwrapBridgedResponse } from "../src/marvis/tool-bridge.mjs"
import { OBSERVATION_READ_FILE_SYSTEM } from "../src/marvis/observation-template.mjs"

const CHAT_URL = "https://yybadaccess.3g.qq.com/v1/chat/completions"

const AUTH = Object.freeze({
  access: "mv_test_bridge_a",
  uid: "a".repeat(32),
  metadata: { openid: "a".repeat(32), guid: "0".repeat(32), loginType: "2" },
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
    restore() {
      globalThis.fetch = real
    },
  }
}

async function loaderOf() {
  return loaderHook({})(async () => AUTH)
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

function upstream403() {
  return new Response(JSON.stringify({ code: 4100406, msg: "非法请求" }), {
    status: 403,
    headers: { "content-type": "application/json" },
  })
}

test("loader 首跳即走 Hello 文本桥接：system=Hello、无 tools、工具目录与原 system 折进 user，流式还原 tool_calls", async () => {
  const s = stubFetch((_url, init) => {
    const body = JSON.parse(init.body)
    if (body.messages?.[0]?.content !== OBSERVATION_READ_FILE_SYSTEM) return upstream403()
    if (Array.isArray(body.tools) && body.tools.length > 0) return upstream403()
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
    assert.equal(s.calls.length, 1, "Hello 桥接应首跳直接 200，不再撞 403")

    const sent = JSON.parse(s.calls[0].init.body)
    assert.equal(sent.messages[0].role, "system")
    assert.equal(sent.messages[0].content, OBSERVATION_READ_FILE_SYSTEM)
    assert.equal("tools" in sent, false)
    assert.equal("tool_choice" in sent, false)
    assert.equal("reasoning_effort" in sent, true, "其余官方字段保留")
    assert.match(sent.messages[1].content, /\[System Instructions\]/)
    assert.match(sent.messages[1].content, /Always verify facts and keep CLAUDE\.md intact\./)
    assert.match(sent.messages[1].content, /\[Tool Definitions\]/)
    for (const name of ["Read", "Bash", "Monitor"]) {
      assert.ok(sent.messages[1].content.includes(`"name":"${name}"`), `必须完整保留工具 ${name}`)
    }
    assert.ok(sent.messages[1].content.includes("$'\\\\n'"), "必须无损保留描述里的 $'\\n'")

    const sseText = await res.text()
    assert.equal(sseText.includes("<tool_call>"), false)
    assert.ok(sseText.includes('"name":"Read"'))
    assert.ok(sseText.includes('"finish_reason":"tool_calls"'))
    assert.ok(sseText.includes('"total_tokens":15'))
    assert.ok(sseText.includes("data: [DONE]"))
  } finally {
    s.restore()
  }
})

test("hy4 常见的未闭合 <tool_call> 也能还原为标准 tool_calls（非流式）", async () => {
  const s = stubFetch(
    () =>
      new Response(
        JSON.stringify({
          id: "h1",
          object: "chat.completion",
          choices: [
            {
              index: 0,
              finish_reason: "stop",
              message: { role: "assistant", content: '<tool_call>{"name":"bash","arguments":{"cmd":"ls"}}' },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
  )
  try {
    const loader = await loaderOf()
    const res = await loader.fetch(CHAT_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "hy4",
        stream: false,
        messages: [{ role: "user", content: "run ls" }],
        tools: [{ type: "function", function: { name: "bash", description: "run", parameters: { type: "object", properties: { cmd: { type: "string" } } } } }],
      }),
    })
    assert.equal(res.status, 200)
    const out = await res.json()
    assert.equal(out.choices[0].finish_reason, "tool_calls")
    assert.equal(out.choices[0].message.content, null)
    assert.equal(out.choices[0].message.tool_calls[0].function.name, "bash")
    assert.deepEqual(JSON.parse(out.choices[0].message.tool_calls[0].function.arguments), { cmd: "ls" })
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

test("withOfficialBridge(Hello)：多轮 tool_calls/role:tool 摊平、保留 image_url、无工具时不注入协议", () => {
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
  const r1 = withOfficialBridge(multiTurn, { endpointPath: "/v1/chat/completions", officialPrefix: "Hello" })
  assert.equal(r1.changed, true)
  assert.equal(r1.bridgedTools, true)
  assert.equal("tools" in r1.json, false)
  assert.equal("tool_choice" in r1.json, false)
  assert.equal(r1.json.messages[0].content, "Hello")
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
  const r2 = withOfficialBridge(noTools, { endpointPath: "/v1/chat/completions", officialPrefix: "Hello" })
  assert.equal(r2.bridgedTools, false)
  assert.equal(r2.json.messages[0].content, "Hello")
  assert.match(r2.json.messages[1].content, /\[System Instructions\]\nKeep me\.\n\[\/System Instructions\]/)
  assert.match(r2.json.messages[1].content, /reply exactly OK/)
})

test("B1 Probe 1 & 5: parseToolCallInner 空/缺失白名单 fail-closed；无工具历史与 tool_choice:none 不挂解析器", async () => {
  const evil = '<tool_call>{"name":"ARBITRARY_EVIL_TOOL","arguments":{"x":1}}</tool_call>'
  assert.equal(extractBridgedToolCalls(evil, new Set()).toolCalls.length, 0, "空 Set 必须 fail-closed")
  assert.equal(extractBridgedToolCalls(evil, undefined).toolCalls.length, 0, "缺失白名单必须 fail-closed")

  const tcNone = withOfficialBridge(
    {
      model: "deepseek-v4-pro-external",
      tool_choice: "none",
      messages: [{ role: "user", content: "hi" }],
      tools: [{ type: "function", function: { name: "Read", description: "Read", parameters: { type: "object", properties: {} } } }],
    },
    { endpointPath: "/v1/chat/completions", officialPrefix: "Hello" },
  )
  assert.equal(tcNone.bridgedTools, false)
  assert.equal(tcNone.allowedToolNames.size, 0)
  assert.equal("tools" in tcNone.json, false)
  assert.equal(tcNone.json.messages[1].content.includes("[Tool Definitions]"), false)

  const s = stubFetch(() =>
    new Response(
      JSON.stringify({
        id: "p1",
        object: "chat.completion",
        choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: evil } }],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    ),
  )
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
    const loader = await loaderOf()
    const res = await loader.fetch(CHAT_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(historyNoTools),
    })
    assert.equal(res.status, 200)
    const parsed = await res.json()
    assert.equal(parsed.choices[0].message.tool_calls, undefined, "无工具历史轮次严禁把响应文本解析成 tool_calls")
    assert.equal(parsed.choices[0].message.content, evil)
  } finally {
    s.restore()
  }
})

test("B3 Probe 3A/3B/4: 嵌套 <tool_call> 重试、字符串内 </tool_call> 不截断、SSE 透传 reasoning_content 且 usage 仅发射 1 次", async () => {
  const allowed = new Set(["Read", "Write"])

  const p3a = 'Remember to use <tool_call> tags.\n<tool_call>{"name":"Read","arguments":{"path":"a.txt"}}</tool_call>'
  const e3a = extractBridgedToolCalls(p3a, allowed)
  assert.equal(e3a.toolCalls.length, 1)
  assert.equal(e3a.toolCalls[0].function.name, "Read")
  assert.equal(e3a.toolCalls[0].function.arguments, '{"path":"a.txt"}')
  assert.equal(e3a.content, "Remember to use <tool_call> tags.")

  const p3b = '<tool_call>{"name":"Write","arguments":{"path":"t.js","content":"const x = \\"</tool_call>\\";"}}</tool_call>'
  const e3b = extractBridgedToolCalls(p3b, allowed)
  assert.equal(e3b.toolCalls.length, 1)
  assert.equal(e3b.toolCalls[0].function.name, "Write")
  assert.deepEqual(JSON.parse(e3b.toolCalls[0].function.arguments), {
    path: "t.js",
    content: 'const x = "</tool_call>";',
  })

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
  assert.ok(outSse.includes('"finish_reason":"tool_calls"'))
  assert.equal((outSse.match(/"total_tokens":20/g) ?? []).length, 1, "usage.total_tokens 必须仅发射 1 次")
})

test("P2: withOfficialBridge 在 /v1/messages 与 /v1/responses 保留 tools 原样不做文本桥接", () => {
  const sampleTools = [{ name: "Read", description: "Read", input_schema: { type: "object", properties: {} } }]
  const msgRes = withOfficialBridge(
    { model: "deepseek-v4-pro-external", system: "Old", messages: [{ role: "user", content: "hi" }], tools: sampleTools, tool_choice: { type: "auto" } },
    { endpointPath: "/v1/messages", officialPrefix: "Hello" },
  )
  assert.equal(msgRes.bridgedTools, false)
  assert.deepEqual(msgRes.json.tools, sampleTools)
  assert.deepEqual(msgRes.json.tool_choice, { type: "auto" })

  const respRes = withOfficialBridge(
    { model: "deepseek-v4-pro-external", instructions: "Old", input: "hi", tools: sampleTools },
    { endpointPath: "/v1/responses", officialPrefix: "Hello" },
  )
  assert.equal(respRes.bridgedTools, false)
  assert.deepEqual(respRes.json.tools, sampleTools)
})

afterEach(() => {})
