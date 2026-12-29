// tests/plugin-options.test.mjs —— provider 卡片上开关的契约锁
//
// 2026-12-28：「被拦改首行 / 每个请求改首行」两个开关已退役。
// 上游拒的是 system/developer 角色本身，loader 已自动把角色转成 user 并原样保留提示词正文，
// 不再需要（也不应在卡片上展示）引导用户改首行的开关。

import test from "node:test"
import assert from "node:assert/strict"

import { PLUGIN_OPTIONS } from "../src/context.mjs"
import { authHooks } from "../src/auth.mjs"

const OPTION_KEY = /^[a-z0-9_-]{1,40}$/
const MAX_OPTIONS = 16

test("auth.options 是数组，且不再包含任何首行改写开关", () => {
  const auth = authHooks({}, {})
  assert.ok(Array.isArray(auth.options), "auth.options 必须是数组")
  assert.equal(auth.options, PLUGIN_OPTIONS, "同一份声明，别在别处再抄一遍")
  const keys = auth.options.map((o) => o.key)
  assert.deepEqual(keys, [], "首行开关已退役，卡片上不再画这些开关")
  assert.ok(!keys.includes("first_line_fallback"))
  assert.ok(!keys.includes("first_line_always"))
})

test("若未来新增开关，每条仍需符合 magpie 校验规则", () => {
  assert.ok(PLUGIN_OPTIONS.length <= MAX_OPTIONS)
  const seen = new Set()
  for (const o of PLUGIN_OPTIONS) {
    assert.match(o.key, OPTION_KEY)
    assert.ok(!seen.has(o.key))
    seen.add(o.key)
    assert.equal(typeof o.label, "string")
    assert.ok(o.label.trim().length > 0 && o.label.trim().length <= 60)
    assert.equal(o.description, undefined, "不写 description，避免压到模型区块")
    assert.equal(o.descriptions, undefined)
  }
})
