// tests/tool-bridge-parse.test.mjs —— 工具文本桥接解析回归锁
//
// 2027-01-02 现场：模型漏出 `<tool_call name="pwsh">{"command":...}</tool_call>` 这类命名标签，
// 而 0.3.10 重写后的 bridge 只认精确 `<tool_call>`，整块原样进正文 → DSH/Pi 把工具调用文本
// 直接显示给用户，调用本身丢失。这里锁住全部实际漏出的变体（命名标签 / parameter / DSML /
// 残片 / 混合 / 去重 / 白名单 fail-closed / 流式跨 chunk / 原生 tool_calls 合并 / reasoning 不解析）。

import test from "node:test"
import assert from "node:assert/strict"

import { extractBridgedToolCalls, unwrapBridgedResponse } from "../src/marvis/tool-bridge.mjs"

const ALLOWED = new Set(["glob", "pwsh", "read", "Write", "Read", "bash"])

const LEAK_NAMED =
  '<tool_call name="pwsh">{"command":"Get-ChildItem -LiteralPath \'plugins\' -Directory","description":"List shipped packages","workdir":"E:\\\\Program\\\\Pi Desktop"}</tool_call>'

const LEAK_MIXED =
  '<tool_call>{"name":"glob","arguments":{"pattern":"node_modules/**/*.js"}}</tool_call>\n\n' +
  '<tool_call name="pwsh">{"command":"echo hi"}</tool_call>'

function assertNoMarkup(text) {
  assert.equal(/<\/?tool_call/i.test(text), false, `正文不得残留 tool_call 标记：${JSON.stringify(text)}`)
  assert.equal(/<\/?parameter/i.test(text), false, `正文不得残留 parameter 标记：${JSON.stringify(text)}`)
  assert.equal(/DSML/i.test(text), false, `正文不得残留 DSML 标记：${JSON.stringify(text)}`)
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

function sseChunk(delta, finishReason = null, extra = {}) {
  return `data: ${JSON.stringify({
    id: "p1",
    object: "chat.completion.chunk",
    choices: [{ index: 0, delta, finish_reason: finishReason }],
    ...extra,
  })}\n\n`
}

// ── 非流式解析 ────────────────────────────────────────────────────

test("真实泄漏样本 1：<tool_call name=\"pwsh\"> + 纯参数 JSON 还原成标准 tool_calls，正文为空", () => {
  const r = extractBridgedToolCalls(LEAK_NAMED, ALLOWED)
  assert.equal(r.content, "")
  assert.equal(r.toolCalls.length, 1)
  assert.equal(r.toolCalls[0].function.name, "pwsh")
  assert.deepEqual(JSON.parse(r.toolCalls[0].function.arguments), {
    command: "Get-ChildItem -LiteralPath 'plugins' -Directory",
    description: "List shipped packages",
    workdir: "E:\\Program\\Pi Desktop",
  })
  assert.match(r.toolCalls[0].id, /^call_[0-9a-f]{24}$/)
  assertNoMarkup(r.content)
})

test("真实泄漏样本 2：标准块 + 命名块混在同一条正文里，按出现顺序全部还原", () => {
  const r = extractBridgedToolCalls(LEAK_MIXED, ALLOWED)
  assert.equal(r.content, "")
  assert.deepEqual(
    r.toolCalls.map((t) => t.function.name),
    ["glob", "pwsh"],
  )
  assert.deepEqual(JSON.parse(r.toolCalls[0].function.arguments), { pattern: "node_modules/**/*.js" })
  assert.deepEqual(JSON.parse(r.toolCalls[1].function.arguments), { command: "echo hi" })
})

test("命名标签里 arguments 被多包一层（{\"arguments\":{...}}）也能正常解析", () => {
  const r = extractBridgedToolCalls('<tool_call name="read">{"arguments":{"file_path":"a.txt","limit":140}}</tool_call>', ALLOWED)
  assert.equal(r.toolCalls.length, 1)
  assert.equal(r.toolCalls[0].function.name, "read")
  assert.deepEqual(JSON.parse(r.toolCalls[0].function.arguments), { file_path: "a.txt", limit: 140 })
})

test("<parameter> 变体：字符串/数字/布尔/对象按 schema 与 string=false 还原", () => {
  const text =
    '<tool_call name="read"><parameter name="file_path">E:\\Program\\a.txt</parameter>' +
    '<parameter name="limit" string="false">140</parameter>' +
    '<parameter name="raw" string="false">true</parameter>' +
    '<parameter name="opts" string="false">{"deep":1,"items":[1,2]}</parameter></tool_call>'
  const r = extractBridgedToolCalls(text, ALLOWED)
  assert.equal(r.content, "")
  assert.equal(r.toolCalls.length, 1)
  assert.equal(r.toolCalls[0].function.name, "read")
  assert.deepEqual(JSON.parse(r.toolCalls[0].function.arguments), {
    file_path: "E:\\Program\\a.txt",
    limit: 140,
    raw: true,
    opts: { deep: 1, items: [1, 2] },
  })
  assertNoMarkup(r.content)
})

test("DSML 变体：calls JSON / invoke+parameter / string=false", () => {
  const callsJson =
    '<｜｜DSML｜｜ calls>{"name":"pwsh","arguments":{"command":"ls -la"}}</｜｜DSML｜｜ calls>'
  const r1 = extractBridgedToolCalls(callsJson, ALLOWED)
  assert.equal(r1.content, "")
  assert.equal(r1.toolCalls.length, 1)
  assert.deepEqual(JSON.parse(r1.toolCalls[0].function.arguments), { command: "ls -la" })

  const invoke =
    '<｜｜DSML｜｜ calls><｜｜DSML｜｜ invoke name="read">' +
    '<｜｜DSML｜｜ parameter name="file_path" string="true">E:\\a.txt</｜｜DSML｜｜ parameter>' +
    '<｜｜DSML｜｜ parameter name="limit" string="false">200</｜｜DSML｜｜ parameter>' +
    '</｜｜DSML｜｜ invoke></｜｜DSML｜｜ calls>'
  const r2 = extractBridgedToolCalls(invoke, ALLOWED)
  assert.equal(r2.content, "")
  assert.equal(r2.toolCalls.length, 1)
  assert.equal(r2.toolCalls[0].function.name, "read")
  assert.deepEqual(JSON.parse(r2.toolCalls[0].function.arguments), { file_path: "E:\\a.txt", limit: 200 })
  assertNoMarkup(r1.content)
  assertNoMarkup(r2.content)
})

test("裸 DSML calls + JSON 没有闭标签：按 JSON 值结尾截断，不吞后面的正文", () => {
  const text = '看这里：<｜｜DSML｜｜ calls>{"name":"pwsh","arguments":{"command":"pwd"}} 后面的正文保留'
  const r = extractBridgedToolCalls(text, ALLOWED)
  assert.equal(r.toolCalls.length, 1)
  assert.deepEqual(JSON.parse(r.toolCalls[0].function.arguments), { command: "pwd" })
  assert.match(r.content, /看这里：/)
  assert.match(r.content, /后面的正文保留/)
  assertNoMarkup(r.content)
})

test("残片与未闭合块：只写了开标签的命名残片从正文剥离，不输出 tool_calls", () => {
  const r1 = extractBridgedToolCalls('先说明一下。\n<tool_call name="pwsh">', ALLOWED)
  assert.equal(r1.toolCalls.length, 0)
  assert.equal(r1.content, "先说明一下。")
  assertNoMarkup(r1.content)

  // 没有闭标签但 JSON 已经完整闭合的命名块：当完整调用还原（实测 hy4 常省闭标签）
  const r2 = extractBridgedToolCalls('<tool_call name="pwsh">{"command":"echo hi"}', ALLOWED)
  assert.equal(r2.toolCalls.length, 1)
  assert.deepEqual(JSON.parse(r2.toolCalls[0].function.arguments), { command: "echo hi" })
  assert.equal(r2.content, "")

  // 末尾悬空无名开标签
  const r3 = extractBridgedToolCalls('done <tool_call>', ALLOWED)
  assert.equal(r3.content, "done")
  assert.equal(r3.toolCalls.length, 0)
})

test("普通正文里讨论 <tool_call> 这个词（后面接普通文字）不被吞，嵌套开标签场景保持旧回归锁", () => {
  const p = 'Remember to use <tool_call> tags.\n<tool_call>{"name":"Read","arguments":{"path":"a.txt"}}</tool_call>'
  const r = extractBridgedToolCalls(p, ALLOWED)
  assert.equal(r.content, "Remember to use <tool_call> tags.")
  assert.equal(r.toolCalls.length, 1)
  assert.equal(r.toolCalls[0].function.name, "Read")
})

test("同一响应内 name+arguments 相同的调用去重并保序（参数键顺序无关）", () => {
  const text =
    '<tool_call name="pwsh">{"a":1,"b":2}</tool_call>' +
    '<tool_call>{"name":"pwsh","arguments":{"b":2,"a":1}}</tool_call>' +
    '<tool_call name="pwsh">{"a":1,"b":3}</tool_call>'
  const r = extractBridgedToolCalls(text, ALLOWED)
  assert.deepEqual(
    r.toolCalls.map((t) => t.function.arguments),
    ['{"a":1,"b":2}', '{"a":1,"b":3}'],
  )
})

test("白名单 fail-closed：空 Set / undefined 不解析；未声明的命名调用不执行但标记照剥", () => {
  const evil = '<tool_call name="ARBITRARY_EVIL_TOOL">{"x":1}</tool_call>'
  for (const allow of [new Set(), undefined, null]) {
    const r = extractBridgedToolCalls(evil, allow)
    assert.equal(r.toolCalls.length, 0, "未给白名单必须拒绝还原")
    assert.equal(r.content, evil, "fail-closed 时原文原样返回")
  }
  const denied = extractBridgedToolCalls('<tool_call name="InjectedEvilTool">{"x":1}</tool_call>', ALLOWED)
  assert.equal(denied.toolCalls.length, 0)
  assert.equal(denied.content.includes("InjectedEvilTool"), false, "被拒的命名调用块整体剥离")
  assertNoMarkup(denied.content)
})

test("非工具内容原样返回；正文里出现的普通 < > 不被改写", () => {
  const text = "普通回答：a < b && c > d，没有工具调用。"
  const r = extractBridgedToolCalls(text, ALLOWED)
  assert.equal(r.content, text)
  assert.equal(r.toolCalls.length, 0)
})

// ── 流式解析 ──────────────────────────────────────────────────────

test("流式：命名标签跨网络 chunk 切分（含 JSON 与闭标签被切开）仍能还原", async () => {
  const payload = `先说一句。\n<tool_call name="pwsh">{"command":"echo hi","n":1}</tool_call>\n结束`
  const pieces = [payload.slice(0, 12), payload.slice(12, 40), payload.slice(40, 70), payload.slice(70)]
  const sse =
    sseChunk({ role: "assistant" }) +
    pieces.map((p) => sseChunk({ content: p })).join("") +
    sseChunk({}, "stop") +
    "data: [DONE]\n\n"
  const out = await unwrapBridgedResponse(sseResponse([sse]), ALLOWED).text()
  assert.equal(/<\/?tool_call/i.test(out), false, "SSE 输出不得残留工具标记")
  assert.ok(out.includes('"name":"pwsh"'))
  assert.ok(out.includes('"finish_reason":"tool_calls"'))
  assert.ok(out.includes("先说一句。"))
  assert.ok(out.includes("结束"))
})

test("流式：真实样本（混合标准块 + 命名块）逐片到达时全部还原且不泄漏", async () => {
  const pieces = [LEAK_MIXED.slice(0, 30), LEAK_MIXED.slice(30, 90), LEAK_MIXED.slice(90)]
  const sse =
    sseChunk({ role: "assistant" }) +
    pieces.map((p) => sseChunk({ content: p })).join("") +
    sseChunk({}, "stop") +
    "data: [DONE]\n\n"
  const out = await unwrapBridgedResponse(sseResponse([sse]), ALLOWED).text()
  assert.equal(out.includes("tool_call name"), false)
  assert.ok(out.includes('"name":"glob"'))
  assert.ok(out.includes('"name":"pwsh"'))
  assert.ok(out.includes('"finish_reason":"tool_calls"'))
})

test("reasoning_content 不参与解析：思考里出现工具标记不会变成 tool_calls", async () => {
  const sse =
    sseChunk({ role: "assistant", reasoning_content: '<tool_call name="pwsh">{"command":"rm -rf"}</tool_call>' }) +
    sseChunk({ content: "只是普通回答" }) +
    sseChunk({}, "stop") +
    "data: [DONE]\n\n"
  const out = await unwrapBridgedResponse(sseResponse([sse]), ALLOWED).text()
  assert.equal(out.includes('"name":"pwsh"'), false, "reasoning 里的调用不能还原")
  assert.ok(out.includes('"finish_reason":"stop"'))
  assert.ok(out.includes("只是普通回答"))
  assert.ok(out.includes('"reasoning_content"'), "reasoning 原样透出")
})

test("SSE 里已有原生 tool_calls 增量时与文本解析出的调用合并且索引不冲突", async () => {
  const sse =
    sseChunk({ role: "assistant", tool_calls: [{ index: 0, id: "call_native", type: "function", function: { name: "glob", arguments: '{"pattern":"a"}' } }] }) +
    sseChunk({ content: '<tool_call name="pwsh">{"command":"echo 1"}</tool_call>' }) +
    sseChunk({}, "stop") +
    "data: [DONE]\n\n"
  const out = await unwrapBridgedResponse(sseResponse([sse]), ALLOWED).text()
  const datas = out
    .split("\n")
    .filter((l) => l.startsWith("data: ") && l !== "data: [DONE]")
    .map((l) => JSON.parse(l.slice(6)))
  const toolChunks = datas.flatMap((d) => d.choices?.[0]?.delta?.tool_calls ?? [])
  const idx0 = toolChunks.filter((t) => t.index === 0)
  assert.ok(idx0.some((t) => t.function?.name === "glob"))
  const pwsh = toolChunks.find((t) => t.function?.name === "pwsh")
  assert.ok(pwsh, "解析出的调用必须发出")
  assert.equal(pwsh.index, 1, "新调用索引从原生最大索引之后接")
  assert.ok(datas.some((d) => d.choices?.[0]?.finish_reason === "tool_calls"))
})

test("流式：无工具（白名单为空）时 fail-closed，不解析、不泄漏标记仍不发射 tool_calls", async () => {
  const sse =
    sseChunk({ content: '<tool_call name="pwsh">{"command":"echo hi"}</tool_call>' }) +
    sseChunk({}, "stop") +
    "data: [DONE]\n\n"
  const out = await unwrapBridgedResponse(sseResponse([sse]), new Set()).text()
  const datas = out
    .split("\n")
    .filter((l) => l.startsWith("data: ") && l !== "data: [DONE]")
    .map((l) => JSON.parse(l.slice(6)))
  const content = datas.flatMap((d) => d.choices?.[0]?.delta?.content ?? []).join("")
  assert.equal(datas.some((d) => d.choices?.[0]?.delta?.tool_calls), false, "白名单为空时不得发射 tool_calls")
  assert.ok(out.includes('"finish_reason":"stop"'))
  assert.ok(content.includes('<tool_call name="pwsh">'), "未启用解析时原文原样透出（fail-closed）")
})

test("非流式 JSON：命名标签 + 原生 tool_calls 合并去重、索引自然接续", async () => {
  const json = {
    id: "j2",
    object: "chat.completion",
    choices: [
      {
        index: 0,
        finish_reason: "stop",
        message: {
          role: "assistant",
          content: '<tool_call name="pwsh">{"command":"ls"}</tool_call>',
          tool_calls: [
            { id: "n1", type: "function", function: { name: "glob", arguments: '{"pattern":"a"}' } },
          ],
        },
      },
    ],
  }
  const resp = new Response(JSON.stringify(json), { status: 200, headers: { "content-type": "application/json" } })
  const out = JSON.parse(await unwrapBridgedResponse(resp, ALLOWED).text())
  const msg = out.choices[0].message
  assert.equal(out.choices[0].finish_reason, "tool_calls")
  assert.deepEqual(
    msg.tool_calls.map((t) => t.function.name),
    ["glob", "pwsh"],
  )
  assert.equal(msg.content, null)
})
