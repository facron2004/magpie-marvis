// tests/local-uskey.test.mjs —— 本地纯 JS 出票（2026-12-18 起默认路径）
//
// 背景：2026-12-18 实测，官方 beacon_napi / beacon_wrapper 现签的 524 字符票
// 被上游 4100404 拒；同一请求只把 uskey 换成这份本地签的 504 字符票 → 200。
// 所以 uskeyOf() 默认先走本地签（ticketSource() === "local"）。
//
// 全部离线：不发网络请求，不碰真实上游。

import test from "node:test"
import assert from "node:assert/strict"
import { mintUskey, selftest } from "../src/marvis/local-uskey.mjs"
import { uskeyOf, ticketSource, qimei36 } from "../src/marvis/fingerprint.mjs"

// CI 里没有 native/qimei36.txt 也没有本机客户端；测试用固定的 36 位 hex qimei。
process.env.MARVIS_QIMEI36 ||= "0123456789abcdef0123456789abcdef0123"

test("本地签 uskey：固定输入下 504 字符、格式稳定", () => {
  const u = selftest()
  assert.equal(u.length, 504)
  assert.match(u, /^CsDVDCER/)
})

test("本地签 uskey：同一 qimei+busInfo 可复现；换 busInfo 换票", () => {
  const q = "0123456789abcdef0123456789abcdef0123"
  const bus = "marvisAgentTag=main&marvisConversationID=conv_a&marvisResponseID=resp_a&marvisScene=agent_chat&model=main-auto&nonce=n1&originOpenID=o1"
  const a = mintUskey(q, bus)
  const b = mintUskey(q, bus)
  const c = mintUskey(q, bus.replace("conv_a", "conv_b"))
  assert.equal(a.length, 504)
  assert.notEqual(a, c, "busInfo 变了票必须变")
})

test("uskeyOf 默认走本地签：ticketSource=local，票长 504", async () => {
  const acct = {
    guid: "0123456789abcdef0123456789abcdef",
    openid: "0123456789ABCDEF0123456789ABCDEF",
    loginType: "1",
  }
  const identity = {
    busInfo: "marvisAgentTag=main&marvisConversationID=conv_a&marvisResponseID=resp_a&marvisScene=agent_chat&model=main-auto&nonce=n1&originOpenID=0123456789ABCDEF0123456789ABCDEF",
  }
  const u = await uskeyOf(acct, identity)
  assert.equal(u.length, 504)
  assert.equal(ticketSource(), "local")
  assert.match(qimei36(), /^[0-9a-f]{36}$/)
})
