// tests/login-device.test.mjs —— 登录设备选择 / 配对 / 可用性校验的形状锁
//
// 2027-01-02 的事实（改代码前先读）：
//   · 官方客户端真机设备（svid + 客户端 qimei36）→ 上游 200；
//   · 插件虚拟设备（随机 guid，哪怕按该 guid 在线注册了 qimei36）→ 4100404 被拒。
// 写死的行为：
//   ① 有客户端真机配对时，OAuth/手动粘贴登录优先用客户端 guid（不再造虚拟设备死号）；
//   ② 没有客户端真机配对时，用新虚拟 guid，登录成功后必须 await ensureQimei36Online 注册配对；
//   ③ 虚拟设备必须再经一次真实最小 chat 请求校验，只有 2xx 才返回账号；
//   ④ 配对失败 / 4100404 / 401 / 网络错误 / 其它非 2xx → 抛清晰中文错误（callback reject，
//      宿主不落盘该账号），文案指向官方客户端 / 从本机导入，绝不提「装 DLL」；
//   ⑤ 手动粘贴失败后 state→guid 放回，可重试；
//   ⑥ describeDevice() 不泄露 openid / token。
//
// 全部离线：fetch 全部 stub；qimei 生成器用 __setQimeiGeneratorForTests 注入。
// 跑法：node --test tests/login-device.test.mjs

import test, { beforeEach, afterEach } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

import { methods } from "../src/hooks/methods.mjs"
import { __setQimeiGeneratorForTests, macForGuid } from "../src/marvis/qimei-online.mjs"
import {
  qimei36,
  uskeyOf,
  ticketSource,
  describeDevice,
  resolveLoginDevice,
  resetFingerprintCaches,
} from "../src/marvis/fingerprint.mjs"
import { resetQimeiOnlineCache } from "../src/marvis/qimei-online.mjs"
import { resetClientDeviceCache } from "../src/marvis/virtual-device.mjs"
import { probeDeviceUsable, ensureLoginDeviceUsable } from "../src/marvis/login.mjs"
import { OBSERVATION_READ_FILE_SYSTEM } from "../src/marvis/observation-template.mjs"

const OAUTH_PATH = "/marvis_client_login/marvis_oauth"
const CODE = "A1B2C3D4E5F6A1B2C3D4E5F6A1B2C3D4"
const OPENID = "0A1B2C3D4E5F60718293A4B5C6D7E8F9"
const TOKEN = "TOKEN_abc123"

// 全部是形状占位，不是真实设备/真实指纹
const CLIENT_GUID = "11112222333344445555666677778888"
const CLIENT_QIMEI = "0123456789abcdef0123456789abcdef0123"
const VIRTUAL_QIMEI = "abcdef0123456789abcdef0123456789abcd"

const ENV_KEYS = [
  "MARVIS_CLIENT_DEVICE",
  "MARVIS_CLIENT_GUID",
  "MARVIS_QIMEI36",
  "MARVIS_QIMEI36_ONLINE",
  "MARVIS_QIMEI36_FILE",
  "MARVIS_USKEY_LOCAL",
]
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]))
const realFetch = globalThis.fetch

let workDir = ""
let cacheFile = ""

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), "marvis-login-device-"))
  cacheFile = join(workDir, "qimei36.json")
  writeFileSync(cacheFile, "{}")

  delete process.env.MARVIS_CLIENT_DEVICE
  delete process.env.MARVIS_CLIENT_GUID
  delete process.env.MARVIS_QIMEI36
  delete process.env.MARVIS_USKEY_LOCAL
  process.env.MARVIS_QIMEI36_ONLINE = "0" // 默认不联网；需要配对的用例自己打开（generator 仍注入）
  process.env.MARVIS_QIMEI36_FILE = cacheFile

  __setQimeiGeneratorForTests(null)
  resetQimeiOnlineCache()
  resetFingerprintCaches()
  resetClientDeviceCache()
})

afterEach(() => {
  __setQimeiGeneratorForTests(null)
  resetQimeiOnlineCache()
  resetFingerprintCaches()
  resetClientDeviceCache()
  globalThis.fetch = realFetch
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
})

/** 模拟「本机有官方客户端真机设备」 */
function useClientDevice() {
  delete process.env.MARVIS_CLIENT_DEVICE
  process.env.MARVIS_CLIENT_GUID = CLIENT_GUID
  process.env.MARVIS_QIMEI36 = CLIENT_QIMEI
  resetFingerprintCaches()
  resetClientDeviceCache()
}

/** 模拟「本机没有客户端真机设备」 */
function useNoClientDevice() {
  process.env.MARVIS_CLIENT_DEVICE = "0"
  delete process.env.MARVIS_CLIENT_GUID
  delete process.env.MARVIS_QIMEI36
  resetFingerprintCaches()
  resetClientDeviceCache()
}

function json(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  })
}

/** 官方成功形态：302 + Set-Cookie（无 body） */
function ok302({ openid = OPENID, token = TOKEN, loginType = "QC" } = {}) {
  const setCookies = [
    `openid=${openid}; Path=/; Domain=.qq.com; HttpOnly`,
    `accesstoken=${token}; Path=/; Domain=.qq.com; HttpOnly`,
    "refreshtoken=REFRESH_def456; Path=/; Domain=.qq.com; HttpOnly",
    `logintype=${loginType}; Path=/; Domain=.qq.com`,
    `nickname=${encodeURIComponent("测试用户")}; Path=/; Domain=.qq.com`,
    "head_img_url=https%3A%2F%2Fthirdqq.qlogo.cn%2Fabc%2F100; Path=/; Domain=.qq.com",
    "access_token_expire_time=1893000000; Path=/; Domain=.qq.com",
    "appid=1903794758; Path=/; Domain=.qq.com",
    "scope=all; Path=/; Domain=.qq.com",
    "is_locked=0; Path=/; Domain=.qq.com",
  ]
  const headers = new Headers()
  for (const c of setCookies) headers.append("set-cookie", c)
  headers.set("location", "https://yybadaccess.3g.qq.com/marvis_client_login/oauth_done")
  return new Response(null, { status: 302, headers })
}

/**
 * 替身 fetch：oauth 换码 302 + cookie；用户信息 JSON；/v1/chat/completions 交给 probe；
 * snowflake 直接抛错（qimei 申请必须走注入的 generator，不能真联网）。
 */
function stubFetch({ probe, loginType = "QC" } = {}) {
  const calls = []
  const fn = async (url, init = {}) => {
    const u = String(url)
    const headers = new Headers(init.headers ?? {})
    calls.push({ url: u, init, headers, body: typeof init.body === "string" ? init.body : "" })
    if (u.includes(OAUTH_PATH)) return ok302({ loginType })
    if (u.includes("marvis_get_user_info")) {
      return json(200, { ret: 0, nick_name: "测试用户", head_img_url: "" })
    }
    if (u.includes("/v1/chat/completions")) {
      if (!probe) throw new Error("本用例不应发可用性探测请求")
      return typeof probe === "function" ? probe(calls[calls.length - 1]) : probe
    }
    if (u.includes("snowflake.qq.com")) throw new Error("测试不应该真的联网申请 qimei")
    return new Response("not found", { status: 404 })
  }
  globalThis.fetch = fn
  return calls
}

function manual(platform) {
  return methods().find((m) => m.label.includes("粘贴") && m.label.includes(platform))
}

function pastedFor(authUrl, { loginType = "QC" } = {}) {
  const u = new URL(authUrl)
  const state = u.searchParams.get("state")
  return { state, pasted: `https://yybadaccess.3g.qq.com${OAUTH_PATH}?login_type=${loginType}&code=${CODE}&state=${state}` }
}

function readCache() {
  try {
    return JSON.parse(readFileSync(cacheFile, "utf8"))
  } catch {
    return {}
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// ① 客户端真机设备优先
// ─────────────────────────────────────────────────────────────────────────────

test("有客户端真机配对：手动粘贴登录用客户端 guid，不注册 qimei、不探测、直接成功", async () => {
  useClientDevice()
  let genCalls = 0
  __setQimeiGeneratorForTests(async () => {
    genCalls += 1
    return { qimei36: VIRTUAL_QIMEI }
  })

  const calls = stubFetch() // probe 未提供 → 若发探测会抛错
  const m = manual("微信")
  const flow = await m.authorize()
  assert.equal(calls.length, 0, "authorize 不能碰网络")

  const authUrl = new URL(flow.url)
  assert.equal(authUrl.searchParams.get("state"), CLIENT_GUID, "微信 state 就是设备 guid，应直接是客户端 guid")

  const { pasted } = pastedFor(flow.url, { loginType: "WX" })
  const auth = await flow.callback(pasted)

  assert.equal(auth.type, "success")
  assert.equal(auth.access, TOKEN)
  assert.equal(auth.metadata.guid, CLIENT_GUID, "新账号必须绑到客户端真机设备")
  assert.equal(auth.metadata.openid, OPENID)

  // 换码请求带的是客户端 guid
  const exchange = calls.find((c) => c.url.includes(OAUTH_PATH))
  assert.equal(exchange.headers.get("ual-access-guid"), CLIENT_GUID)

  // 没有注册虚拟配对、没有发探测请求
  assert.equal(genCalls, 0, "客户端真机配对不需要再注册虚拟 qimei")
  assert.equal(calls.filter((c) => c.url.includes("/v1/chat/completions")).length, 0)
  assert.deepEqual(readCache(), {}, "不应往在线配对缓存里写东西")
})

test("有客户端真机配对：QQ 登录用 state→guid 映射到客户端 guid（不是随机虚拟 guid）", async () => {
  useClientDevice()
  const calls = stubFetch()
  const m = manual("QQ")
  const flow = await m.authorize()
  assert.equal(calls.length, 0)
  const { state, pasted } = pastedFor(flow.url, { loginType: "QC" })
  assert.match(state, /^\d+(\.\d+)?$/, "QQ state 仍是官方要求的小数")
  const auth = await flow.callback(pasted)
  assert.equal(auth.type, "success")
  assert.equal(auth.metadata.guid, CLIENT_GUID)
  const exchange = calls.find((c) => c.url.includes(OAUTH_PATH))
  assert.equal(exchange.headers.get("ual-access-guid"), CLIENT_GUID)
  assert.equal(calls.filter((c) => c.url.includes("/v1/chat/completions")).length, 0)
})

test("有客户端设备 guid 但读不到 qimei36：明确报错（不退回虚拟设备、不注册、不保存）", async () => {
  // 客户端 svid 存在（覆盖模拟），但没有任何客户端指纹来源
  delete process.env.MARVIS_CLIENT_DEVICE
  process.env.MARVIS_CLIENT_GUID = CLIENT_GUID
  delete process.env.MARVIS_QIMEI36
  process.env.MARVIS_QIMEI36_ONLINE = "1"
  resetFingerprintCaches()
  resetClientDeviceCache()

  let genCalls = 0
  __setQimeiGeneratorForTests(async () => {
    genCalls += 1
    return { qimei36: VIRTUAL_QIMEI }
  })
  const calls = stubFetch({ loginType: "WX" }) // 若发探测会抛错

  const m = manual("微信")
  const flow = await m.authorize()
  assert.equal(new URL(flow.url).searchParams.get("state"), CLIENT_GUID, "有 svid 就必须绑客户端设备")
  const { pasted } = pastedFor(flow.url, { loginType: "WX" })

  await assert.rejects(
    () => flow.callback(pasted),
    (err) => {
      assert.equal(err.code, "device_client_qimei_missing")
      assert.match(err.message, /qimei36/)
      assert.match(err.message, /未保存/)
      assert.match(err.message, /Marvis 客户端/)
      assert.match(err.message, /MARVIS_QIMEI36|native\/qimei36\.txt/)
      assert.match(err.message, /从本机 Marvis 导入/)
      assert.doesNotMatch(err.message, /DLL|beacon_wrapper|beacon_shim/i)
      return true
    },
  )
  assert.equal(genCalls, 0, "有客户端设备时不应退回虚拟设备注册")
  assert.deepEqual(readCache(), {})
  assert.equal(calls.filter((c) => c.url.includes("/snowflake.qq.com")).length, 0)
  assert.equal(calls.filter((c) => c.url.includes("/v1/chat/completions")).length, 0)
})

// ─────────────────────────────────────────────────────────────────────────────
// ② 无客户端设备 → 虚拟 guid + 在线注册配对 + 真实可用性校验
// ─────────────────────────────────────────────────────────────────────────────

test("无客户端设备：虚拟 guid 登录后 await ensureQimei36Online 注册配对并持久化，探测 2xx 才成功", async () => {
  useNoClientDevice()
  process.env.MARVIS_QIMEI36_ONLINE = "1" // 允许注册（生成器已注入，不真联网）

  const genCalls = []
  __setQimeiGeneratorForTests(async (mac, config, opts = {}) => {
    genCalls.push({ mac, guid: opts.guid, hasConfig: Boolean(config) })
    return { qimei36: VIRTUAL_QIMEI }
  })

  let probeCalls = 0
  const calls = stubFetch({
    loginType: "WX",
    probe: () => {
      probeCalls += 1
      return json(200, { id: "chatcmpl-probe", choices: [{ message: { role: "assistant", content: "hi" } }] })
    },
  })

  const device = await resolveLoginDevice()
  assert.equal(device.kind, "virtual", "无客户端设备时应选虚拟 guid")
  assert.match(device.guid, /^[0-9a-f]{32}$/)

  const m = manual("微信")
  const flow = await m.authorize()
  const { state, pasted } = pastedFor(flow.url, { loginType: "WX" })
  const guid = state
  assert.match(guid, /^[0-9a-f]{32}$/)
  assert.notEqual(guid, CLIENT_GUID)

  const auth = await flow.callback(pasted)

  // 1) 配对注册：generator 被调一次、MAC/guid 对得上
  assert.equal(genCalls.length, 1, "应 await ensureQimei36Online 注册一次配对")
  assert.equal(genCalls[0].guid, guid, "注册时上报的 guid 必须与请求头 / 授权时一致")
  assert.equal(genCalls[0].mac, macForGuid(guid))
  assert.equal(genCalls[0].hasConfig, true)

  // 2) 配对已落盘到 MARVIS_QIMEI36_FILE（按 guid 键，含 mac/guid/qimei36）
  const cache = readCache()
  assert.equal(cache[`guid:${guid}`]?.qimei36, VIRTUAL_QIMEI, "配对必须持久化到 qimei 缓存文件")
  assert.equal(cache[`guid:${guid}`]?.guid, guid)
  assert.equal(cache[`guid:${guid}`]?.mac, macForGuid(guid))

  // 3) 配对完成后的 qimei36 解析命中的是刚注册的配对
  assert.equal(qimei36({ openid: OPENID, guid }), VIRTUAL_QIMEI)

  // 4) 可用性探测：真实最小 chat 请求，带本地签 504 字符 uskey + qimei36 + guid
  assert.equal(probeCalls, 1, "虚拟设备必须经过一次真实可用性校验")
  const probeReq = calls.find((c) => c.url.includes("/v1/chat/completions"))
  assert.ok(probeReq, "应发出探测请求")
  assert.equal(probeReq.url, "https://yybadaccess.3g.qq.com/v1/chat/completions")
  assert.equal(probeReq.init.method, "POST")
  assert.equal(probeReq.headers.get("ual-access-guid"), guid)
  assert.equal(probeReq.headers.get("x-device-guid"), guid)
  assert.equal(probeReq.headers.get("ual-access-access-token"), TOKEN)
  assert.equal(probeReq.headers.get("ual-access-openid"), OPENID)
  assert.equal(probeReq.headers.get("user-agent"), "AsyncOpenAI/Python 2.32.0")
  const ext = JSON.parse(probeReq.headers.get("ual-access-marvisext"))
  assert.equal(ext.guid, guid)
  assert.equal(ext.qimei36, VIRTUAL_QIMEI, "ext 的 qimei36 必须是配对注册出来的")
  assert.equal(ext.uskey.length, 504, "本地签 uskey 504 字符")
  assert.match(ext.uskey, /^CsDVDCER/)
  const probeBody = JSON.parse(probeReq.body)
  assert.equal(probeBody.model, "main-auto")
  assert.deepEqual(
    probeBody.messages[0],
    { role: "system", content: OBSERVATION_READ_FILE_SYSTEM },
    "system 必须是当前上游放行的官方 Observation(read_file) 模板（Hello 已失效）",
  )
  assert.equal(probeBody.tools, undefined, "探测请求不能带 tools")
  assert.equal(probeBody.stream, false)

  // 5) 返回给宿主的账号：guid 是虚拟 guid，登录成功
  assert.equal(auth.type, "success")
  assert.equal(auth.metadata.guid, guid)
  assert.equal(auth.metadata.loginType, "2")

  // 6) 后续请求热路径：按配对出本地票，不再联网
  const acct = { openid: OPENID, accessToken: TOKEN, guid, loginType: "2" }
  const busInfo = `marvisAgentTag=main&marvisConversationID=conv_a&marvisResponseID=resp_a&marvisScene=agent_chat&model=main-auto&nonce=n1&originOpenID=${OPENID}`
  const ticket = await uskeyOf(acct, { busInfo })
  assert.equal(ticketSource(), "local")
  assert.equal(ticket.length, 504)
  assert.equal(genCalls.length, 1, "请求热路径不能再注册/联网")
  assert.equal(probeCalls, 1)
})

test("无客户端设备：QQ 登录走 state→虚拟 guid 映射，同样完成配对 + 校验", async () => {
  useNoClientDevice()
  process.env.MARVIS_QIMEI36_ONLINE = "1"
  __setQimeiGeneratorForTests(async () => ({ qimei36: VIRTUAL_QIMEI }))
  const calls = stubFetch({ probe: () => json(200, { id: "ok" }) })
  const m = manual("QQ")
  const flow = await m.authorize()
  const { state, pasted } = pastedFor(flow.url, { loginType: "QC" })
  assert.match(state, /^\d+(\.\d+)?$/)
  const auth = await flow.callback(pasted)
  assert.equal(auth.type, "success")
  assert.match(auth.metadata.guid, /^[0-9a-f]{32}$/)
  const exchange = calls.find((c) => c.url.includes(OAUTH_PATH))
  assert.equal(exchange.headers.get("ual-access-guid"), auth.metadata.guid)
  assert.equal(readCache()[`guid:${auth.metadata.guid}`]?.qimei36, VIRTUAL_QIMEI)
  assert.equal(calls.filter((c) => c.url.includes("/v1/chat/completions")).length, 1)
})

// ─────────────────────────────────────────────────────────────────────────────
// ③ 虚拟设备失败：清晰中文错误、不保存坏账号
// ─────────────────────────────────────────────────────────────────────────────

test("虚拟设备被 4100404 拒绝：callback 抛清晰中文错误，不返回账号，不引导装 DLL", async () => {
  useNoClientDevice()
  process.env.MARVIS_QIMEI36_ONLINE = "1"
  let genCalls = 0
  __setQimeiGeneratorForTests(async () => {
    genCalls += 1
    return { qimei36: VIRTUAL_QIMEI }
  })
  const calls = stubFetch({
    loginType: "WX",
    probe: () => json(403, { code: 4100404, msg: "客户端通用错误:请求被风控拦截" }),
  })

  const m = manual("微信")
  const flow = await m.authorize()
  const { pasted } = pastedFor(flow.url, { loginType: "WX" })

  let caught = null
  try {
    await flow.callback(pasted)
  } catch (err) {
    caught = err
  }
  assert.ok(caught, "callback 必须抛错（宿主不会保存被拒的账号）")
  assert.equal(caught.code, "device_virtual_rejected")
  assert.match(caught.message, /4100404/)
  assert.match(caught.message, /虚拟设备/)
  assert.match(caught.message, /未保存/)
  assert.match(caught.message, /官方 Marvis 客户端/)
  assert.match(caught.message, /从本机 Marvis 导入/)
  // 绝不能继续误导用户去折腾 DLL / beacon
  assert.doesNotMatch(caught.message, /DLL|beacon_wrapper|beacon_shim/i)

  assert.equal(genCalls, 1, "配对注册已经尝试过")
  assert.equal(calls.filter((c) => c.url.includes("/v1/chat/completions")).length, 1, "确实做了可用性探测")
})

test("虚拟设备配对失败（generator 抛错）：清晰中文错误、不探测、不保存", async () => {
  useNoClientDevice()
  process.env.MARVIS_QIMEI36_ONLINE = "1"
  let genCalls = 0
  __setQimeiGeneratorForTests(async () => {
    genCalls += 1
    throw new Error("offline")
  })
  const calls = stubFetch({
    loginType: "WX",
    probe: () => {
      throw new Error("配对都失败了，不该再探测")
    },
  })

  const m = manual("微信")
  const flow = await m.authorize()
  const { pasted } = pastedFor(flow.url, { loginType: "WX" })

  await assert.rejects(
    () => flow.callback(pasted),
    (err) => {
      assert.equal(err.code, "device_pair_failed")
      assert.match(err.message, /qimei36/)
      assert.match(err.message, /配对/)
      assert.match(err.message, /4100404/)
      assert.match(err.message, /未保存/)
      assert.match(err.message, /官方 Marvis 客户端/)
      assert.match(err.message, /从本机 Marvis 导入/)
      assert.doesNotMatch(err.message, /DLL|beacon_wrapper|beacon_shim/i)
      return true
    },
  )
  assert.equal(genCalls, 1)
  assert.equal(calls.filter((c) => c.url.includes("/v1/chat/completions")).length, 0, "配对失败后不应再发探测")
  assert.deepEqual(readCache(), {}, "失败不应留下配对缓存")
})

test("MARVIS_QIMEI36_ONLINE=0（不允许联网）时虚拟设备登录失败：明确指向配对失败且不落盘", async () => {
  useNoClientDevice()
  process.env.MARVIS_QIMEI36_ONLINE = "0"
  let genCalls = 0
  __setQimeiGeneratorForTests(async () => {
    genCalls += 1
    return { qimei36: VIRTUAL_QIMEI }
  })
  stubFetch({ loginType: "WX" })
  const m = manual("微信")
  const flow = await m.authorize()
  const { pasted } = pastedFor(flow.url, { loginType: "WX" })
  await assert.rejects(
    () => flow.callback(pasted),
    (err) => {
      assert.equal(err.code, "device_pair_failed")
      assert.match(err.message, /MARVIS_QIMEI36_ONLINE=0/)
      assert.match(err.message, /未保存/)
      return true
    },
  )
  assert.equal(genCalls, 0, "关闭联网后连 generator 都不该调用")
  assert.deepEqual(readCache(), {})
})

test("可用性探测网络错误：不保存账号，报错说明无法确认设备可用", async () => {
  useNoClientDevice()
  process.env.MARVIS_QIMEI36_ONLINE = "1"
  __setQimeiGeneratorForTests(async () => ({ qimei36: VIRTUAL_QIMEI }))
  stubFetch({
    loginType: "WX",
    probe: () => {
      throw new Error("socket hang up")
    },
  })
  const m = manual("微信")
  const flow = await m.authorize()
  const { pasted } = pastedFor(flow.url, { loginType: "WX" })
  await assert.rejects(
    () => flow.callback(pasted),
    (err) => {
      assert.equal(err.code, "device_probe_failed")
      assert.match(err.message, /socket hang up/)
      assert.match(err.message, /未保存/)
      assert.match(err.message, /官方 Marvis 客户端|从本机 Marvis 导入/)
      return true
    },
  )
})

test("可用性探测返回其它状态（如 404/500）：同样不保存，带 HTTP 状态", async () => {
  useNoClientDevice()
  process.env.MARVIS_QIMEI36_ONLINE = "1"
  __setQimeiGeneratorForTests(async () => ({ qimei36: VIRTUAL_QIMEI }))
  stubFetch({ loginType: "WX", probe: () => new Response("not found", { status: 404 }) })
  const m = manual("微信")
  const flow = await m.authorize()
  const { pasted } = pastedFor(flow.url, { loginType: "WX" })
  await assert.rejects(
    () => flow.callback(pasted),
    (err) => {
      assert.equal(err.code, "device_probe_rejected")
      assert.match(err.message, /HTTP 404/)
      assert.match(err.message, /未保存/)
      return true
    },
  )
})

test("可用性探测返回 401/4100403：提示登录态失效，不保存", async () => {
  useNoClientDevice()
  process.env.MARVIS_QIMEI36_ONLINE = "1"
  __setQimeiGeneratorForTests(async () => ({ qimei36: VIRTUAL_QIMEI }))
  stubFetch({ loginType: "WX", probe: () => json(401, { code: 4100403, msg: "登录态过期" }) })
  const m = manual("微信")
  const flow = await m.authorize()
  const { pasted } = pastedFor(flow.url, { loginType: "WX" })
  await assert.rejects(
    () => flow.callback(pasted),
    (err) => {
      assert.equal(err.code, "device_auth_expired")
      assert.match(err.message, /401|4100403/)
      assert.match(err.message, /未保存/)
      return true
    },
  )
})

test("手动粘贴设备校验失败后可重试：state→guid 放回，第二次成功", async () => {
  useNoClientDevice()
  process.env.MARVIS_QIMEI36_ONLINE = "1"
  __setQimeiGeneratorForTests(async () => ({ qimei36: VIRTUAL_QIMEI }))
  let probeAttempt = 0
  stubFetch({
    loginType: "WX",
    probe: () => {
      probeAttempt += 1
      if (probeAttempt === 1) return json(403, { code: 4100404, msg: "请求被风控拦截" })
      return json(200, { id: "ok" })
    },
  })
  const m = manual("微信")
  const flow = await m.authorize()
  const { pasted } = pastedFor(flow.url, { loginType: "WX" })
  await assert.rejects(() => flow.callback(pasted), /4100404/)
  const auth = await flow.callback(pasted)
  assert.equal(auth.type, "success")
  assert.equal(probeAttempt, 2)
})

// ─────────────────────────────────────────────────────────────────────────────
// ④ 低层 API
// ─────────────────────────────────────────────────────────────────────────────

test("ensureLoginDeviceUsable：客户端 guid 但 qimei 缺失 → 明确报错不保存", async () => {
  // 客户端 guid 覆盖了，但没给 MARVIS_QIMEI36 → clientQimei36() 拿不到
  delete process.env.MARVIS_CLIENT_DEVICE
  process.env.MARVIS_CLIENT_GUID = CLIENT_GUID
  delete process.env.MARVIS_QIMEI36
  resetFingerprintCaches()
  resetClientDeviceCache()

  const desc = describeDevice({ openid: OPENID, guid: CLIENT_GUID })
  assert.equal(desc.isClientDevice, true)
  assert.equal(desc.hasQimei, false)

  await assert.rejects(
    () =>
      ensureLoginDeviceUsable({
        openid: OPENID,
        accessToken: TOKEN,
        guid: CLIENT_GUID,
        loginType: "1",
      }),
    (err) => {
      assert.equal(err.code, "device_client_qimei_missing")
      assert.match(err.message, /qimei36/)
      assert.match(err.message, /未保存/)
      assert.match(err.message, /官方 Marvis 客户端|Marvis 客户端/)
      assert.doesNotMatch(err.message, /DLL|beacon_wrapper|beacon_shim/i)
      return true
    },
  )
})

test("probeDeviceUsable：把 2xx / 4100404 / 401 / 网络错误 / 其它状态分类清楚", async () => {
  const acct = { openid: OPENID, accessToken: TOKEN, guid: CLIENT_GUID, loginType: "1" }
  useClientDevice()

  globalThis.fetch = async () => json(200, { id: "ok" })
  assert.equal((await probeDeviceUsable(acct)).kind, "accepted")

  globalThis.fetch = async () => json(403, { code: 4100404, msg: "请求被风控拦截" })
  const risk = await probeDeviceUsable(acct)
  assert.equal(risk.kind, "risk_blocked")
  assert.equal(risk.ok, false)
  assert.equal(risk.status, 403)

  globalThis.fetch = async () => json(401, { code: 4100403, msg: "登录态过期" })
  assert.equal((await probeDeviceUsable(acct)).kind, "auth_expired")

  globalThis.fetch = async () => {
    throw new Error("ECONNRESET")
  }
  const net = await probeDeviceUsable(acct)
  assert.equal(net.kind, "network")
  assert.match(net.text, /ECONNRESET/)

  globalThis.fetch = async () => json(400, { code: 1234, msg: "bad" })
  const other = await probeDeviceUsable(acct)
  assert.equal(other.kind, "unexpected")
  assert.equal(other.status, 400)
})

test("resolveLoginDevice：本机有官方客户端设备时优先用客户端 guid，没有才用新虚拟 guid", async () => {
  useClientDevice()
  const withClient = await resolveLoginDevice()
  assert.equal(withClient.kind, "client")
  assert.equal(withClient.guid, CLIENT_GUID)

  useNoClientDevice()
  const noClient = await resolveLoginDevice()
  assert.equal(noClient.kind, "virtual")
  assert.match(noClient.guid, /^[0-9a-f]{32}$/)
  assert.notEqual(noClient.guid, CLIENT_GUID)
})

test("describeDevice：客户端账号字段齐全，且不泄露 openid / token", () => {
  useClientDevice()
  const desc = describeDevice({
    openid: OPENID,
    accessToken: TOKEN,
    guid: CLIENT_GUID,
    metadata: { openid: OPENID, guid: CLIENT_GUID },
  })
  assert.equal(desc.guid, CLIENT_GUID)
  assert.equal(desc.isClientDevice, true)
  assert.equal(desc.deviceKind, "client")
  assert.equal(desc.hasQimei, true)
  assert.equal(desc.qimeiSource, "client")
  assert.equal(desc.ticketSource, "none")
  assert.equal(desc.canMintLocal, true)
  assert.equal(typeof desc.advice, "string")
  assert.match(desc.advice, /真机/)

  const dumped = JSON.stringify(desc)
  assert.ok(!dumped.includes(OPENID), "不能输出 openid 明文")
  assert.ok(!dumped.includes(TOKEN), "不能输出 token 明文")
  assert.ok(!dumped.includes(CLIENT_QIMEI), "不能输出 qimei36 明文")
})

test("describeDevice：虚拟设备 + 已注册配对 vs 未配对，advice 能区分", () => {
  useNoClientDevice()
  const guid = "abcdefabcdefabcdefabcdefabcdefab"
  const paired = describeDevice({ openid: OPENID, guid })
  assert.equal(paired.deviceKind, "virtual")
  assert.equal(paired.isClientDevice, false)
  assert.equal(paired.hasQimei, false)
  assert.equal(paired.qimeiSource, "none")
  assert.equal(paired.canMintLocal, false)
  assert.equal(paired.hasRegisteredPairing, false)
  assert.match(paired.advice, /虚拟设备/)
  assert.match(paired.advice, /4100404/)

  // 写入按 guid 的配对缓存
  writeFileSync(cacheFile, JSON.stringify({ [`guid:${guid}`]: { guid, qimei36: VIRTUAL_QIMEI, mac: "aa" } }))
  resetQimeiOnlineCache()
  const withPairing = describeDevice({ openid: OPENID, guid })
  assert.equal(withPairing.hasQimei, true)
  assert.equal(withPairing.qimeiSource, "pairing")
  assert.equal(withPairing.hasRegisteredPairing, true)
  assert.equal(withPairing.canMintLocal, true)
  assert.match(withPairing.advice, /虚拟设备/)
  assert.match(withPairing.advice, /重新登录/)

  // 即使配对存在，非客户端 guid 也不会被判成客户端设备
  assert.equal(withPairing.isClientDevice, false)
  const dumped = JSON.stringify(withPairing)
  assert.ok(!dumped.includes(OPENID))
  assert.ok(!dumped.includes(VIRTUAL_QIMEI))
})

test("describeDevice：ticketSource 反映上一张 uskey 的来源", async () => {
  useClientDevice()
  resetFingerprintCaches()
  const acct = { openid: OPENID, guid: CLIENT_GUID, accessToken: TOKEN, loginType: "1" }
  const busInfo = `marvisAgentTag=main&marvisConversationID=conv_a&marvisResponseID=resp_a&marvisScene=agent_chat&model=main-auto&nonce=n1&originOpenID=${OPENID}`
  await uskeyOf(acct, { busInfo })
  assert.equal(ticketSource(), "local")
  const desc = describeDevice(acct)
  assert.equal(desc.ticketSource, "local")
  assert.equal(desc.canMintLocal, true)
})
