// tests/device-registry.test.mjs —— 每账号虚拟设备 guid 的形状锁
//
// token 与 guid 绑定：换掉 guid 会掉登录态。
// 所以「多账号并行」= 每个账号登录时生成独立 guid，并且不能在并发登录间串号。

import test from "node:test"
import assert from "node:assert/strict"

import { createDeviceRegistry, newDeviceGuid, stateOfUrl } from "../src/marvis/device.mjs"
import {
  clientDeviceDisabled,
  clientDeviceGuid,
  effectiveGuid,
  resetClientDeviceCache,
  virtualDeviceGuid,
} from "../src/marvis/virtual-device.mjs"

test("newDeviceGuid 是 32 位小写 hex，且每次不同", () => {
  const a = newDeviceGuid()
  const b = newDeviceGuid()
  assert.match(a, /^[0-9a-f]{32}$/)
  assert.match(b, /^[0-9a-f]{32}$/)
  assert.notEqual(a, b)
})

test("registry：state 一次性取出，take 后不再返回", () => {
  const r = createDeviceRegistry()
  r.remember("s1", "g1")
  assert.equal(r.take("s1"), "g1")
  assert.equal(r.take("s1"), "", "同一个 state 不能被取两次")
})

test("registry：并发两个 state 互不覆盖", () => {
  const r = createDeviceRegistry()
  r.remember("s1", "g1")
  r.remember("s2", "g2")
  assert.equal(r.size, 2)
  assert.equal(r.take("s2"), "g2")
  assert.equal(r.take("s1"), "g1")
})

test("registry：超过 TTL 的条目会被清掉", () => {
  let now = 1000
  const r = createDeviceRegistry({ ttlMs: 100, now: () => now })
  r.remember("s1", "g1")
  now = 1101
  assert.equal(r.take("s1"), "")
  assert.equal(r.size, 0)
})

test("stateOfUrl：能取 state，坏 URL 返回空串", () => {
  assert.equal(stateOfUrl("https://x/cb?code=1&state=31.117"), "31.117")
  assert.equal(stateOfUrl("https://x/cb?code=1"), "")
  assert.equal(stateOfUrl("not a url"), "")
})

test("clientDeviceGuid：MARVIS_CLIENT_GUID 可覆盖；非法覆盖 / MARVIS_CLIENT_DEVICE=0 返回空串", () => {
  const saved = {
    dev: process.env.MARVIS_CLIENT_DEVICE,
    guid: process.env.MARVIS_CLIENT_GUID,
  }
  try {
    delete process.env.MARVIS_CLIENT_DEVICE
    process.env.MARVIS_CLIENT_GUID = "0123456789abcdef0123456789abcdef"
    assert.equal(clientDeviceDisabled(), false)
    assert.equal(clientDeviceGuid(), "0123456789abcdef0123456789abcdef")

    // 大小写归一
    process.env.MARVIS_CLIENT_GUID = "0123456789ABCDEF0123456789ABCDEF"
    assert.equal(clientDeviceGuid(), "0123456789abcdef0123456789abcdef")

    // 非法覆盖 → 当作没有客户端设备（绝不拿派生值冒充）
    process.env.MARVIS_CLIENT_GUID = "not-a-guid"
    assert.equal(clientDeviceGuid(), "")

    // 禁用开关优先于覆盖
    delete process.env.MARVIS_CLIENT_GUID
    process.env.MARVIS_CLIENT_DEVICE = "0"
    assert.equal(clientDeviceDisabled(), true)
    assert.equal(clientDeviceGuid(), "")
    process.env.MARVIS_CLIENT_GUID = "0123456789abcdef0123456789abcdef"
    assert.equal(clientDeviceGuid(), "")
    process.env.MARVIS_CLIENT_DEVICE = "off"
    assert.equal(clientDeviceGuid(), "")
  } finally {
    if (saved.dev === undefined) delete process.env.MARVIS_CLIENT_DEVICE
    else process.env.MARVIS_CLIENT_DEVICE = saved.dev
    if (saved.guid === undefined) delete process.env.MARVIS_CLIENT_GUID
    else process.env.MARVIS_CLIENT_GUID = saved.guid
    resetClientDeviceCache()
  }
})

test("virtualDeviceGuid：按 openid 确定性派生（32 位小写 hex），不同 openid 不同，空 openid 返回空串", () => {
  const a = virtualDeviceGuid("OPENID_A")
  const b = virtualDeviceGuid("OPENID_B")
  assert.match(a, /^[0-9a-f]{32}$/)
  assert.equal(a, virtualDeviceGuid("OPENID_A"), "同一 openid 永远同一个虚拟设备 guid")
  assert.notEqual(a, b)
  assert.equal(virtualDeviceGuid(""), "")
  assert.equal(virtualDeviceGuid(), "")
})

test("effectiveGuid：已有 guid（小写归一）原样用，没有才按 openid 派生", () => {
  assert.equal(effectiveGuid({ openid: "OPENID_A", guid: "ABCDEF0123456789ABCDEF0123456789" }), "abcdef0123456789abcdef0123456789")
  assert.equal(effectiveGuid({ openid: "OPENID_A" }), virtualDeviceGuid("OPENID_A"))
  assert.equal(effectiveGuid({}), "")
})
