// tests/official-system.test.mjs —— 2027-01-01 上游要求：
// 请求必须带 role 为 system/developer 且以官方 Marvis system 前缀开头的消息，
// 普通 system / 无 system / system 转 user 都会被 4100406 拒。

import test from "node:test"
import assert from "node:assert/strict"

import { OFFICIAL_SYSTEM_PREFIX, OFFICIAL_SYSTEM_MARKER } from "../src/marvis/official-system.mjs"
import { ensureOfficialSystem, hasOfficialPrefix } from "../src/marvis/system-prefix.mjs"

test("官方前缀内容与标记存在（2027-01-01 18:29 起必须含「Windows 环境身份补充」段，3535 字）", () => {
  assert.ok(OFFICIAL_SYSTEM_PREFIX.length >= 3535)
  assert.ok(OFFICIAL_SYSTEM_PREFIX.includes("## Windows 环境身份补充"))
  assert.equal(OFFICIAL_SYSTEM_MARKER, "# 角色定位")
  assert.ok(OFFICIAL_SYSTEM_PREFIX.startsWith(OFFICIAL_SYSTEM_MARKER))
  assert.equal(hasOfficialPrefix(OFFICIAL_SYSTEM_PREFIX), true)
})

test("chat：无 system 时自动补一条官方 system 放在最前面", () => {
  const input = { model: "main-auto", messages: [{ role: "user", content: "hi" }] }
  const out = ensureOfficialSystem(input, "chat")
  assert.notEqual(out, input)
  assert.equal(out.messages.length, 2)
  assert.equal(out.messages[0].role, "system")
  assert.equal(out.messages[0].content, OFFICIAL_SYSTEM_PREFIX)
  assert.deepEqual(out.messages[1], input.messages[0])
})

test("chat：多条 system/developer 收拢成一条，官方前缀 + 自定义文本", () => {
  const input = {
    messages: [
      { role: "user", content: "u1" },
      { role: "system", content: "规则A" },
      { role: "developer", content: [{ type: "text", text: "规则B" }] },
      { role: "assistant", content: "a1" },
    ],
  }
  const out = ensureOfficialSystem(input, "chat")
  assert.equal(out.messages.length, 3)
  assert.equal(out.messages[0].role, "system")
  assert.ok(out.messages[0].content.startsWith(OFFICIAL_SYSTEM_PREFIX))
  assert.ok(out.messages[0].content.includes("规则A"))
  assert.ok(out.messages[0].content.includes("规则B"))
  assert.deepEqual(out.messages.slice(1), [{ role: "user", content: "u1" }, { role: "assistant", content: "a1" }])
  // 不修改原输入
  assert.equal(input.messages.length, 4)
})

test("chat：已经带官方前缀时不重复注入（返回原引用）", () => {
  const system = `${OFFICIAL_SYSTEM_PREFIX}\n\n自定义`
  const input = { messages: [{ role: "system", content: system }, { role: "user", content: "hi" }] }
  const out = ensureOfficialSystem(input, "chat")
  assert.equal(out, input)
})

test("anthropic：顶层 system 字符串 / text 块 / 缺失三种形状", () => {
  const str = ensureOfficialSystem({ system: "自定义", messages: [{ role: "user", content: "hi" }] }, "anthropic")
  assert.ok(str.system.startsWith(OFFICIAL_SYSTEM_PREFIX))
  assert.ok(str.system.endsWith("自定义"))

  const blocks = ensureOfficialSystem({ system: [{ type: "text", text: "块" }], messages: [] }, "anthropic")
  assert.equal(blocks.system[0].type, "text")
  assert.ok(blocks.system[0].text.startsWith(OFFICIAL_SYSTEM_PREFIX))
  assert.ok(blocks.system[0].text.endsWith("块"))

  const missing = ensureOfficialSystem({ messages: [{ role: "user", content: "hi" }] }, "anthropic")
  assert.equal(missing.system, OFFICIAL_SYSTEM_PREFIX)
})

test("responses：instructions 补前缀；input 里的 system 收拢进 instructions", () => {
  const out = ensureOfficialSystem({
    input: [{ role: "system", content: "规则" }, { role: "user", content: "hi" }],
  }, "responses")
  assert.ok(out.instructions.startsWith(OFFICIAL_SYSTEM_PREFIX))
  assert.ok(out.instructions.includes("规则"))
  assert.deepEqual(out.input, [{ role: "user", content: "hi" }])

  const existing = ensureOfficialSystem({ instructions: "已有", input: "hi" }, "responses")
  assert.ok(existing.instructions.startsWith(OFFICIAL_SYSTEM_PREFIX))
  assert.ok(existing.instructions.endsWith("已有"))
})
