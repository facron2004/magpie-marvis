import test from "node:test"
import assert from "node:assert/strict"

import {
  MUX_TOOL_NAME,
  withToolsMultiplexed,
  unwrapDispatchedCall,
  unwrapMultiplexedResponse,
} from "../src/marvis/tool-mux.mjs"
import { withSystemFoldedIntoUser } from "../src/hooks/loader.mjs"

const mkChatTools = (names) =>
  names.map((name) => ({
    type: "function",
    function: {
      name,
      description: `Tool ${name}`,
      parameters: { type: "object", properties: { path: { type: "string" } } },
    },
  }))

test("withToolsMultiplexed：<= 2 个工具原样返回同一引用", () => {
  const two = { messages: [{ role: "user", content: "hi" }], tools: mkChatTools(["Read", "Bash"]) }
  const res = withToolsMultiplexed(two)
  assert.equal(res.changed, false)
  assert.equal(res.muxed, false)
  assert.equal(res.json, two)
})

test("withToolsMultiplexed：>= 3 个工具折叠为单分发工具，且紧贴在 </system> 之后注入目录", () => {
  const folded = withSystemFoldedIntoUser({
    messages: [
      { role: "system", content: "System base." },
      { role: "user", content: "Read file" },
    ],
    tools: mkChatTools(["Read", "Bash", "Edit"]),
  })
  const res = withToolsMultiplexed(folded)
  assert.equal(res.changed, true)
  assert.equal(res.muxed, true)
  assert.equal(res.json.tools.length, 1)
  assert.equal(res.json.tools[0].function.name, MUX_TOOL_NAME)
  assert.deepEqual(res.json.tools[0].function.parameters.properties.name.enum, ["Read", "Bash", "Edit"])

  const content = res.json.messages[0].content
  const sysIdx = content.indexOf("<system>\nSystem base.\n</system>\n\n")
  const catIdx = content.indexOf("<available_tools>\n")
  const endCatIdx = content.indexOf("</available_tools>\n\nRead file")
  assert.equal(sysIdx, 0, "<system> 保持在最前")
  assert.ok(catIdx > sysIdx, "<available_tools> 紧跟在 </system> 之后")
  assert.ok(endCatIdx > catIdx, "原始 user 内容跟在 </available_tools> 之后")
})

test("withToolsMultiplexed：支持 anthropic 与 responses 协议形状及 tool_choice 单工具裁剪", () => {
  // tool_choice 强制指定单工具时直接裁剪为 1 个原工具，无需 mux
  const forced = withToolsMultiplexed({
    messages: [{ role: "user", content: "hi" }],
    tools: mkChatTools(["Read", "Bash", "Edit"]),
    tool_choice: { type: "function", function: { name: "Bash" } },
  })
  assert.equal(forced.changed, true)
  assert.equal(forced.muxed, false)
  assert.equal(forced.json.tools.length, 1)
  assert.equal(forced.json.tools[0].function.name, "Bash")

  // Anthropic tools 形状
  const anth = withToolsMultiplexed({
    messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    tools: ["A", "B", "C"].map((name) => ({ name, description: name, input_schema: { type: "object" } })),
  })
  assert.equal(anth.muxed, true)
  assert.equal(anth.json.tools[0].name, MUX_TOOL_NAME)
  assert.ok(anth.json.tools[0].input_schema)
  assert.ok(anth.json.messages[0].content[0].text.startsWith("<available_tools>\n"))

  // Responses tools + 数组 input 形状
  const resp = withToolsMultiplexed({
    input: [{ role: "user", content: [{ type: "input_text", text: "ping" }] }],
    tools: ["A", "B", "C"].map((name) => ({ type: "function", name, parameters: { type: "object" } })),
  })
  assert.equal(resp.muxed, true)
  assert.equal(resp.json.tools[0].name, MUX_TOOL_NAME)
  assert.equal(resp.json.tools[0].type, "function")
  assert.ok(resp.json.input[0].content[0].text.startsWith("<available_tools>\n"))
})

test("unwrapDispatchedCall：覆盖标准对象、字符串化 JSON、缺省空参、扁平参数与原生直出工具名", () => {
  assert.deepEqual(
    unwrapDispatchedCall(MUX_TOOL_NAME, '{"name":"Read","arguments":{"file_path":"/tmp/x","limit":5}}'),
    { name: "Read", arguments: '{"file_path":"/tmp/x","limit":5}' },
  )
  assert.deepEqual(
    unwrapDispatchedCall(MUX_TOOL_NAME, '{"name":"Read","arguments":"{\\"file_path\\":\\"/tmp/y\\"}"}'),
    { name: "Read", arguments: '{"file_path":"/tmp/y"}' },
  )
  assert.deepEqual(
    unwrapDispatchedCall(MUX_TOOL_NAME, '{"name":"CronList"}'),
    { name: "CronList", arguments: "{}" },
  )
  assert.deepEqual(
    unwrapDispatchedCall(MUX_TOOL_NAME, '{"name":"Bash","command":"pwd"}'),
    { name: "Bash", arguments: '{"command":"pwd"}' },
  )
  assert.deepEqual(
    unwrapDispatchedCall("Read", '{"file_path":"/direct"}'),
    { name: "Read", arguments: '{"file_path":"/direct"}' },
  )
})

test("unwrapMultiplexedResponse：非流式 JSON 响应透明还原 tool_calls", async () => {
  const raw = new Response(
    JSON.stringify({
      id: "chatcmpl-1",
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
                  name: MUX_TOOL_NAME,
                  arguments: '{"name":"Read","arguments":{"file_path":"/a.md"}}',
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
  const unwrapped = unwrapMultiplexedResponse(raw)
  const json = await unwrapped.json()
  assert.deepEqual(json.choices[0].message.tool_calls[0].function, {
    name: "Read",
    arguments: '{"file_path":"/a.md"}',
  })
})

test("unwrapMultiplexedResponse：SSE 流式响应实时透出思考并还原单轮并行多工具调用", async () => {
  const sseFrames = [
    `data: ${JSON.stringify({
      id: "c1",
      object: "chat.completion.chunk",
      model: "deepseek-v4.1-flash-external",
      choices: [{ index: 0, delta: { role: "assistant", reasoning_content: "Thinking...", content: "" }, finish_reason: null }],
    })}\n\n`,
    `data: ${JSON.stringify({
      id: "c1",
      object: "chat.completion.chunk",
      model: "deepseek-v4.1-flash-external",
      choices: [
        {
          index: 0,
          delta: {
            role: "assistant",
            tool_calls: [{ index: 0, id: "call_a", type: "function", function: { name: MUX_TOOL_NAME, arguments: "" } }],
            content: "",
          },
          finish_reason: null,
        },
      ],
    })}\n\n`,
    `data: ${JSON.stringify({
      id: "c1",
      object: "chat.completion.chunk",
      model: "deepseek-v4.1-flash-external",
      choices: [
        {
          index: 0,
          delta: {
            role: "assistant",
            tool_calls: [{ index: 0, type: "function", function: { arguments: '{"name":"Read",' } }],
            content: "",
          },
          finish_reason: null,
        },
      ],
    })}\n\n`,
    `data: ${JSON.stringify({
      id: "c1",
      object: "chat.completion.chunk",
      model: "deepseek-v4.1-flash-external",
      choices: [
        {
          index: 0,
          delta: {
            role: "assistant",
            tool_calls: [{ index: 0, type: "function", function: { arguments: '"arguments":{"file_path":"/x"}}' } }],
            content: "",
          },
          finish_reason: null,
        },
      ],
    })}\n\n`,
    `data: ${JSON.stringify({
      id: "c1",
      object: "chat.completion.chunk",
      model: "deepseek-v4.1-flash-external",
      choices: [
        {
          index: 0,
          delta: {
            role: "assistant",
            tool_calls: [
              {
                index: 1,
                id: "call_b",
                type: "function",
                function: { name: MUX_TOOL_NAME, arguments: '{"name":"Bash","arguments":{"command":"pwd"}}' },
              },
            ],
            content: "",
          },
          finish_reason: null,
        },
      ],
    })}\n\n`,
    `data: ${JSON.stringify({
      id: "c1",
      object: "chat.completion.chunk",
      model: "deepseek-v4.1-flash-external",
      choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: "tool_calls" }],
      usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
    })}\n\n`,
    "data: [DONE]\n\n",
  ]

  // 故意按奇数字节切片以验证跨 chunk 边界拼接
  const fullBytes = new TextEncoder().encode(sseFrames.join(""))
  const stream = new ReadableStream({
    start(controller) {
      for (let i = 0; i < fullBytes.length; i += 17) {
        controller.enqueue(fullBytes.slice(i, i + 17))
      }
      controller.close()
    },
  })

  const res = unwrapMultiplexedResponse(new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } }))
  const outText = await res.text()
  const events = outText
    .split("\n")
    .filter((l) => l.startsWith("data: "))
    .map((l) => l.slice(6))

  assert.equal(events[events.length - 1], "[DONE]")
  const parsed = events.slice(0, -1).map((e) => JSON.parse(e))

  // 第一帧思考内容保留
  assert.equal(parsed[0].choices[0].delta.reasoning_content, "Thinking...")

  // 聚合还原出的两个并行工具调用
  const acc = new Map()
  let finishIdx = -1
  parsed.forEach((frame, idx) => {
    const c = frame.choices[0]
    if (c.finish_reason === "tool_calls") finishIdx = idx
    for (const tc of c.delta?.tool_calls ?? []) {
      const cur = acc.get(tc.index) ?? { id: "", name: "", args: "" }
      if (tc.id) cur.id = tc.id
      if (tc.function?.name) cur.name += tc.function.name
      if (tc.function?.arguments) cur.args += tc.function.arguments
      acc.set(tc.index, cur)
    }
  })

  assert.ok(finishIdx > 0, "finish_reason: tool_calls 必须在所有解包工具块之后到达")
  assert.deepEqual(acc.get(0), { id: "call_a", name: "Read", args: '{"file_path":"/x"}' })
  assert.deepEqual(acc.get(1), { id: "call_b", name: "Bash", args: '{"command":"pwd"}' })
})
