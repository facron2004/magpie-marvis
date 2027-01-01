// tests/qimei-online.test.mjs —— 纯 JS 在线申请 qimei36（按 openid 派生虚拟设备）
//
// 全部离线：只测 MAC 派生 / 缓存 / qimei36() 取值 / uskeyOf 用上在线 qimei36，
// 不向 snowflake.qq.com 发网络请求（申请失败/成功都由真实环境验证过）。
// 其它测试文件默认把联网关掉；这个文件测的就是这条通道，开回来（fetch 仍然 stub）。
process.env.MARVIS_QIMEI36_ONLINE = "1"

import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

import {
  macForOpenid,
  qimei36OnlineSync,
  resetQimeiOnlineCache,
} from "../src/marvis/qimei-online.mjs"
import { qimei36, uskeyOf, ticketSource } from "../src/marvis/fingerprint.mjs"

const OPENID = "0123456789ABCDEF0123456789ABCDEF"
const OTHER = "FEDCBA9876543210FEDCBA9876543210"
const Q36 = "0123456789abcdef0123456789abcdef0123"

function withCacheFile(value) {
  const dir = mkdtempSync(join(tmpdir(), "marvis-qimei-test-"))
  const file = join(dir, "qimei36.json")
  writeFileSync(file, JSON.stringify(value))
  process.env.MARVIS_QIMEI36_FILE = file
  resetQimeiOnlineCache()
  return file
}

test("macForOpenid：按 openid 确定性派生、locally-administered 单播地址", () => {
  const a = macForOpenid(OPENID)
  const b = macForOpenid(OPENID)
  const c = macForOpenid(OTHER)
  assert.match(a, /^[0-9a-f]{12}$/)
  assert.equal(a, b, "同一 openid 永远同一 MAC（同一台虚拟设备）")
  assert.notEqual(a, c, "不同 openid 派生不同 MAC（各自独立设备）")
  const first = parseInt(a.slice(0, 2), 16)
  assert.equal(first & 0x01, 0, "必须是单播地址（首字节最低位 0）")
  assert.equal(first & 0x02, 0x02, "必须是 locally-administered（首字节 bit1 = 1）")
})

test("qimei36OnlineSync：只读缓存，未命中返回空串", () => {
  withCacheFile({ [OPENID]: { qimei36: Q36 } })
  assert.equal(qimei36OnlineSync(OPENID), Q36)
  assert.equal(qimei36OnlineSync(OTHER), "")
  assert.equal(qimei36OnlineSync(""), "")
})

test("MARVIS_QIMEI36_MODE=openid：qimei36() 优先用该 openid 的在线虚拟设备", () => {
  withCacheFile({ [OPENID]: { qimei36: Q36 }, [OTHER]: { qimei36: "abcdef0123456789abcdef0123456789abcd" } })
  process.env.MARVIS_QIMEI36_MODE = "openid"
  // 本地真设备指纹也在（模拟装了客户端）：openid 模式下仍应优先在线虚拟设备
  process.env.MARVIS_QIMEI36 = "111122223333444455556666777788889999"
  try {
    assert.equal(qimei36({ login_openid: OPENID }), Q36)
    assert.equal(qimei36({ login_openid: OTHER }), "abcdef0123456789abcdef0123456789abcd")
  } finally {
    delete process.env.MARVIS_QIMEI36_MODE
    delete process.env.MARVIS_QIMEI36
  }
})

test("uskeyOf 用在线 qimei36 出票：ticketSource=local，票长 504、qimei36() 返回在线值", async () => {
  const acct = { guid: "0123456789abcdef0123456789abcdef", openid: OPENID, loginType: "1" }
  // ⚠ qimei36 按**设备 guid** 存（注册时上报的就是这个 guid，与请求头 Ual-Access-Guid 同源）
  withCacheFile({ ["guid:" + acct.guid]: { qimei36: Q36 } })
  process.env.MARVIS_QIMEI36_MODE = "openid"
  const busInfo =
    "marvisAgentTag=main&marvisConversationID=conv_a&marvisResponseID=resp_a&marvisScene=agent_chat&model=main-auto&nonce=n1&originOpenID=" +
    OPENID
  try {
    const u = await uskeyOf(acct, { busInfo })
    assert.equal(ticketSource(), "local")
    assert.equal(u.length, 504)
    assert.match(u, /^CsDVDCER/)
    assert.equal(qimei36({ login_openid: OPENID, guid: acct.guid }), Q36)
  } finally {
    delete process.env.MARVIS_QIMEI36_MODE
  }
})

test("设备自洽：qimei36 必须与请求头的 guid 配对，别拿别的设备的来出票", () => {
  const acct = { guid: "0123456789abcdef0123456789abcdef", openid: OPENID, loginType: "1" }
  // 缓存里只有**另一台设备**（另一个 guid）的 qimei36
  withCacheFile({ ["guid:ffffffffffffffffffffffffffffffff"]: { qimei36: Q36 } })
  process.env.MARVIS_QIMEI36_MODE = "openid"
  try {
    assert.equal(
      qimei36({ login_openid: OPENID, guid: acct.guid }),
      "",
      "对不上的 qimei36 不能给（上游按 guid + qimei36 这一对认设备）",
    )
  } finally {
    delete process.env.MARVIS_QIMEI36_MODE
  }
})

test("ensureQimei36Online：申请失败后 5 分钟内不重试，并发只申请一次", async () => {
  const savedFile = process.env.MARVIS_QIMEI36_FILE
  withCacheFile({})
  let calls = 0
  const realFetch = globalThis.fetch
  globalThis.fetch = async () => {
    calls++
    throw new Error("offline")
  }
  try {
    const { ensureQimei36Online } = await import("../src/marvis/qimei-online.mjs")
    const [a, b] = await Promise.all([ensureQimei36Online(OPENID), ensureQimei36Online(OPENID)])
    assert.equal(a, "")
    assert.equal(b, "")
    assert.equal(calls, 1, "并发两次只发一次申请")
    assert.equal(await ensureQimei36Online(OPENID), "")
    assert.equal(calls, 1, "失败后 5 分钟内不再联网（避免每次请求等满 8s 超时）")
  } finally {
    globalThis.fetch = realFetch
    if (savedFile === undefined) delete process.env.MARVIS_QIMEI36_FILE
    else process.env.MARVIS_QIMEI36_FILE = savedFile
  }
})

test("MARVIS_QIMEI36_ONLINE=0：一个网络请求都不发（CI / 无客户端机器上跑 loader 测试的前提）", async () => {
  const savedFile = process.env.MARVIS_QIMEI36_FILE
  withCacheFile({})
  let calls = 0
  const realFetch = globalThis.fetch
  globalThis.fetch = async () => {
    calls++
    throw new Error("offline")
  }
  try {
    const { ensureQimei36Online } = await import("../src/marvis/qimei-online.mjs")
    process.env.MARVIS_QIMEI36_ONLINE = "0"
    assert.equal(await ensureQimei36Online(OPENID), "")
    assert.equal(calls, 0, "关掉联网后不应发出任何请求")
  } finally {
    process.env.MARVIS_QIMEI36_ONLINE = "1"
    globalThis.fetch = realFetch
    if (savedFile === undefined) delete process.env.MARVIS_QIMEI36_FILE
    else process.env.MARVIS_QIMEI36_FILE = savedFile
  }
})
