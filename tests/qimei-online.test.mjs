// tests/qimei-online.test.mjs —— 纯 JS 在线申请 qimei36（按 openid 派生虚拟设备）
//
// 全部离线：只测 MAC 派生 / 缓存 / qimei36() 取值 / uskeyOf 用上在线 qimei36，
// 不向 snowflake.qq.com 发网络请求（申请失败/成功都由真实环境验证过）。
// 其它测试文件默认把联网关掉；这个文件测的就是这条通道，开回来（fetch 仍然 stub）。
process.env.MARVIS_QIMEI36_ONLINE = "1"

import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

import {
  __setQimeiGeneratorForTests,
  ensureQimei36Online,
  macForGuid,
  macForOpenid,
  qimei36OnlineSync,
  resetQimeiOnlineCache,
} from "../src/marvis/qimei-online.mjs"
import {
  describeDevice,
  qimei36,
  resetFingerprintCaches,
  uskeyOf,
  ticketSource,
} from "../src/marvis/fingerprint.mjs"
import { resetClientDeviceCache } from "../src/marvis/virtual-device.mjs"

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

// ─────────────────────────────────────────────────────────────────────────────
// 回退链 / 幂等 / 退避 —— 用注入的 generator 模拟 snowflake，不真联网
// ─────────────────────────────────────────────────────────────────────────────

const CLIENT_GUID = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
const CLIENT_QIMEI = "111122223333444455556666777788889999"

test("qimei36 回退链：guid==客户端设备 guid 但客户端指纹取不到时，用该 guid 已注册的在线配对", () => {
  const saved = {
    dev: process.env.MARVIS_CLIENT_DEVICE,
    guid: process.env.MARVIS_CLIENT_GUID,
    q: process.env.MARVIS_QIMEI36,
    file: process.env.MARVIS_QIMEI36_FILE,
  }
  try {
    delete process.env.MARVIS_CLIENT_DEVICE
    process.env.MARVIS_CLIENT_GUID = CLIENT_GUID
    delete process.env.MARVIS_QIMEI36
    withCacheFile({ ["guid:" + CLIENT_GUID]: { guid: CLIENT_GUID, qimei36: Q36 } })
    resetClientDeviceCache()
    resetFingerprintCaches()

    assert.equal(
      qimei36({ guid: CLIENT_GUID, openid: OPENID }),
      Q36,
      "客户端指纹探测失败时不能直接空串跳过已注册配对",
    )
    const d = describeDevice({ guid: CLIENT_GUID, openid: OPENID })
    assert.equal(d.isClientDevice, true)
    assert.equal(d.hasQimei, true)
    assert.equal(d.qimeiSource, "pairing")
    assert.equal(d.hasRegisteredPairing, true)
    assert.equal(d.canMintLocal, true)
  } finally {
    for (const [k, v] of [
      ["MARVIS_CLIENT_DEVICE", saved.dev],
      ["MARVIS_CLIENT_GUID", saved.guid],
      ["MARVIS_QIMEI36", saved.q],
      ["MARVIS_QIMEI36_FILE", saved.file],
    ]) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    resetClientDeviceCache()
    resetFingerprintCaches()
    resetQimeiOnlineCache()
  }
})

test("qimei36 回退链：客户端设备 guid 下，客户端真机指纹优先于在线配对", () => {
  const saved = {
    dev: process.env.MARVIS_CLIENT_DEVICE,
    guid: process.env.MARVIS_CLIENT_GUID,
    q: process.env.MARVIS_QIMEI36,
    file: process.env.MARVIS_QIMEI36_FILE,
  }
  try {
    delete process.env.MARVIS_CLIENT_DEVICE
    process.env.MARVIS_CLIENT_GUID = CLIENT_GUID
    process.env.MARVIS_QIMEI36 = CLIENT_QIMEI
    withCacheFile({ ["guid:" + CLIENT_GUID]: { guid: CLIENT_GUID, qimei36: Q36 } })
    resetClientDeviceCache()
    resetFingerprintCaches()
    assert.equal(qimei36({ guid: CLIENT_GUID, openid: OPENID }), CLIENT_QIMEI)
    assert.equal(describeDevice({ guid: CLIENT_GUID }).qimeiSource, "client")
  } finally {
    for (const [k, v] of [
      ["MARVIS_CLIENT_DEVICE", saved.dev],
      ["MARVIS_CLIENT_GUID", saved.guid],
      ["MARVIS_QIMEI36", saved.q],
      ["MARVIS_QIMEI36_FILE", saved.file],
    ]) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    resetClientDeviceCache()
    resetFingerprintCaches()
    resetQimeiOnlineCache()
  }
})

test("qimei36 回退链：虚拟设备 guid 不会借用客户端真机 / 别的设备的 qimei36", () => {
  const saved = {
    dev: process.env.MARVIS_CLIENT_DEVICE,
    guid: process.env.MARVIS_CLIENT_GUID,
    q: process.env.MARVIS_QIMEI36,
    file: process.env.MARVIS_QIMEI36_FILE,
  }
  try {
    delete process.env.MARVIS_CLIENT_DEVICE
    process.env.MARVIS_CLIENT_GUID = CLIENT_GUID
    delete process.env.MARVIS_QIMEI36
    // 只有客户端设备的配对，没有这台虚拟设备的
    withCacheFile({ ["guid:" + CLIENT_GUID]: { guid: CLIENT_GUID, qimei36: Q36 } })
    resetClientDeviceCache()
    resetFingerprintCaches()
    assert.equal(qimei36({ guid: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", openid: OPENID }), "")
  } finally {
    for (const [k, v] of [
      ["MARVIS_CLIENT_DEVICE", saved.dev],
      ["MARVIS_CLIENT_GUID", saved.guid],
      ["MARVIS_QIMEI36", saved.q],
      ["MARVIS_QIMEI36_FILE", saved.file],
    ]) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    resetClientDeviceCache()
    resetFingerprintCaches()
    resetQimeiOnlineCache()
  }
})

test("ensureQimei36Online：并发只申请一次；成功后幂等命中缓存；按 guid 独立注册", async () => {
  const savedFile = process.env.MARVIS_QIMEI36_FILE
  withCacheFile({})
  const G1 = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
  const G2 = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
  const Q1 = "0123456789abcdef0123456789abcdef0123"
  const Q2 = "fedcba9876543210fedcba9876543210fedc"
  const calls = []
  __setQimeiGeneratorForTests(async (mac, config, opts = {}) => {
    calls.push({ mac, guid: opts.guid, hasConfig: Boolean(config) })
    return { qimei36: opts.guid === G2 ? Q2 : Q1 }
  })
  try {
    const [a, b] = await Promise.all([ensureQimei36Online(OPENID, G1), ensureQimei36Online(OTHER, G1)])
    assert.equal(a, Q1)
    assert.equal(b, Q1)
    assert.equal(calls.length, 1, "并发两次只发一次申请")
    assert.equal(calls[0].guid, G1, "注册上报的 guid 必须与请求 guid 逐字一致")
    assert.equal(calls[0].mac, macForGuid(G1), "MAC 按 guid 派生，不按 openid")
    assert.equal(calls[0].hasConfig, true)

    // 幂等：命中缓存，不再调 generator
    assert.equal(await ensureQimei36Online(OPENID, G1), Q1)
    assert.equal(await ensureQimei36Online(OTHER, G1), Q1)
    assert.equal(calls.length, 1, "成功后重复调用不应再申请")

    // 另一个设备 guid 各自独立申请
    assert.equal(await ensureQimei36Online(OPENID, G2), Q2)
    assert.equal(calls.length, 2)
    assert.equal(calls[1].guid, G2)

    const onDisk = JSON.parse(readFileSync(process.env.MARVIS_QIMEI36_FILE, "utf8"))
    assert.equal(onDisk["guid:" + G1].qimei36, Q1)
    assert.equal(onDisk["guid:" + G2].qimei36, Q2)
    assert.equal(qimei36OnlineSync(OPENID, G1), Q1)
    assert.equal(qimei36OnlineSync(OPENID, G2), Q2)
  } finally {
    __setQimeiGeneratorForTests(null)
    if (savedFile === undefined) delete process.env.MARVIS_QIMEI36_FILE
    else process.env.MARVIS_QIMEI36_FILE = savedFile
  }
})

test("ensureQimei36Online：失败后退避 5 分钟不重试；reset 后恢复重试；非法 qimei 视为失败", async () => {
  const savedFile = process.env.MARVIS_QIMEI36_FILE
  withCacheFile({})
  const G = "cccccccccccccccccccccccccccccccc"
  let calls = 0
  let mode = "throw"
  __setQimeiGeneratorForTests(async () => {
    calls += 1
    if (mode === "throw") throw new Error("offline")
    if (mode === "invalid") return { qimei36: "not-a-valid-qimei" }
    return { qimei36: Q36 }
  })
  try {
    assert.equal(await ensureQimei36Online(OPENID, G), "")
    assert.equal(calls, 1)
    // 退避窗口内：即使 generator 已恢复也不重试
    mode = "ok"
    assert.equal(await ensureQimei36Online(OPENID, G), "")
    assert.equal(calls, 1, "失败后 5 分钟内不再联网")

    // 清内存退避（不删磁盘缓存）→ 重试成功
    resetQimeiOnlineCache()
    assert.equal(await ensureQimei36Online(OPENID, G), Q36)
    assert.equal(calls, 2)

    // 非法 qimei 当作失败：不写缓存、进入退避
    resetQimeiOnlineCache()
    const G2 = "dddddddddddddddddddddddddddddddd"
    mode = "invalid"
    assert.equal(await ensureQimei36Online(OPENID, G2), "")
    assert.equal(calls, 3)
    mode = "ok"
    assert.equal(await ensureQimei36Online(OPENID, G2), "")
    assert.equal(calls, 3, "非法返回也进入失败退避")
    const onDisk = JSON.parse(readFileSync(process.env.MARVIS_QIMEI36_FILE, "utf8"))
    assert.equal(onDisk["guid:" + G2], undefined, "非法 qimei 不能落盘")
  } finally {
    __setQimeiGeneratorForTests(null)
    if (savedFile === undefined) delete process.env.MARVIS_QIMEI36_FILE
    else process.env.MARVIS_QIMEI36_FILE = savedFile
  }
})
