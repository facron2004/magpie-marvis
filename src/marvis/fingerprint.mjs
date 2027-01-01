// 设备指纹 —— uskey / qimei36 的来源
//
// 2026-11-17 16:42 之后，腾讯 Marvis 的 `/v1/chat/completions` 会校验
// `Ual-Access-MarvisExt.uskey` 是否由 Beacon/Qimei SDK 按**本次请求上下文**现算。
// 随机 uskey 第一次请求就会 4100404（issue #70 / #71 / #72）。
//
// 本模块按优先级走三条路：
//   1. native/ 里的官方 Beacon SDK（beacon_napi.node）—— 推荐；
//   2. MARVIS_USKEY_URL 指向的外部出票服务（Docker / 容器场景）；
//   3. 仅开发兜底：MARVIS_ALLOW_RANDOM_USKEY=1 时随机生成。
//
// native/ 需要的 4 个文件：beacon_napi.node / qimei.dll / beacon_sdk.dll / beacon_wrapper.dll
// 从本机 Marvis 客户端的 win32-native 目录复制。qimei36 可以放在 native/qimei36.txt，
// 也可以用环境变量 MARVIS_QIMEI36 传入。

import { randomBytes } from "node:crypto"
import { createRequire } from "node:module"
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import {
  shimInit,
  shimUskey,
  shimQimei,
  shimAvailable,
  shimErrorText,
  shimStatus,
} from "./beacon-shim.mjs"
import { mintUskey } from "./local-uskey.mjs"
import { ensureQimei36Online, qimei36OnlineSync } from "./qimei-online.mjs"

const require = createRequire(import.meta.url)

const HERE = dirname(fileURLToPath(import.meta.url))
/** 插件根目录下的 native/；可用 MARVIS_NATIVE_DIR 指到外部目录 */
export const NATIVE_DIR = process.env.MARVIS_NATIVE_DIR || join(HERE, "..", "..", "native")

/** 四个文件一起才工作（beacon_napi.node 靠同目录兄弟 DLL 动态加载） */
const REQUIRED = ["beacon_napi.node", "qimei.dll", "beacon_sdk.dll", "beacon_wrapper.dll"]

/** 上游 appKey —— 来自 Marvis 的 resources/.env 的 MARVIS_QIMEI_APPKEY */
const APP_KEY = process.env.MARVIS_QIMEI_APPKEY || "0WIN06Y06DKV1IUQ"
/** Beacon SDK 初始化版本；Marvis 1.60.3400.x 实测可用 */
const APP_VERSION = process.env.MARVIS_APP_VERSION || "1.60.3800.92"

/** native SDK 的业务 id（不是 /v3 的 marvis_client） */
export const USKEY_BUS_ID = process.env.MARVIS_USKEY_BUSID || "marvis"

/** 旧版随机兜底的字节长度；只在开发兜底时使用 */
export const USKEY_BYTES = 376

/** @type {{ getUskey?: Function, getQimei?: Function, init?: Function, setCommonParams?: Function } | null} */
let beacon = null
let beaconTried = false
let beaconError = ""
let commonKey = ""
let qimeiCache = ""
let externalQimei = ""
let androidLib = null
let androidCtx = 0
let androidError = ""
let warnedAndroid = false
let warnedRandom = false
/** 上一张票的来源：napi=官方 SDK 现签 / shim=C 桥 / random=随机兜底 / external=外部服务 */
let lastTicketSource = "none"
let warnedNative = false
let warnedLocal = false

function warnOnce(msg) {
  if (warnedNative) return
  warnedNative = true
  try {
    console.warn(`[marvis-fingerprint] ${msg}`)
  } catch {
    /* 日志失败不影响请求 */
  }
}

/** header 的登录方式数字码 → SDK/cookie 的写法（1→QC，2→WX） */
function loginTypeWord(code) {
  const c = String(code ?? "").trim().toUpperCase()
  if (c === "QC" || c === "1") return "QC"
  if (c === "WX" || c === "2") return "WX"
  return c || "WX"
}

function applyCommon(common) {
  if (!beacon || !common) return
  const key = JSON.stringify(common)
  if (key === commonKey) return
  if (typeof beacon.setCommonParams === "function") {
    try {
      beacon.setCommonParams(common)
      commonKey = key
    } catch (err) {
      beaconError = `setCommonParams: ${err?.message ?? err}`
    }
  }
  // ⚠⚠ setLoginIdentity(openId, loginType) —— 官方 SDK 的**登录身份绑定**入口。
  //   只有它能把「这张票属于哪个账号、哪种登录方式」写进票据。
  //   不调用它 → 票里没有账号绑定 → 上游按「未登录身份」判风控（4100404）。
  //   C 桥（beacon_shim.dll）没有这个入口，只有 beacon_napi.node 有。
  if (typeof beacon.setLoginIdentity === "function") {
    try {
      // SDK 侧的登录方式用 cookie 里的写法（WX / QC），与 header 的数字码（2 / 1）不是一套。
      beacon.setLoginIdentity(String(common.login_openid ?? ""), loginTypeWord(common.login_type))
    } catch (err) {
      beaconError = `setLoginIdentity: ${err?.message ?? err}`
    }
  }
}

/**
 * 加载官方 Beacon SDK。
 *
 * 注意：`beacon_napi.node` 的真实签名是 `init(appKey, appVersion)`，
 * 不是 `init({ appKey, appVersion })`；`getUskey` 的第二参是 `busInfo` 字符串，
 * 不是 `{ reqScene, taskType }`。旧实现这两处都传错了，所以即使放了 native/
 * 也拿不到与请求上下文绑定的票。
 *
 * @param {{ guid?: string, login_openid?: string, login_type?: string }} [common]
 * @returns {object | null}
 */
function loadBeacon(common = {}) {
  if (beaconTried) {
    applyCommon(common)
    return beacon
  }
  beaconTried = true
  try {
    if (!REQUIRED.every((f) => existsSync(join(NATIVE_DIR, f)))) {
      beaconError = `native/ 缺少文件：${REQUIRED.join(" / ")}（目录 ${NATIVE_DIR}）`
      return null
    }
    const mod = require(join(NATIVE_DIR, "beacon_napi.node"))
    // 有的版本 init 返回 0，有的返回 undefined；调用失败也继续试着出票。
    try {
      mod.init(APP_KEY, APP_VERSION)
    } catch (err) {
      beaconError = `init: ${err?.message ?? err}`
    }
    beacon = mod
    applyCommon(common)
    return mod
  } catch (err) {
    beaconError = `${err?.name ?? "Error"}: ${err?.message ?? err}`
    return null
  }
}

/**
 * 外部出票服务地址：环境变量优先，其次插件 native/uskey-url.txt。
 * Android 手机上没有环境变量时，可以把 URL 写在文件里。
 */
function uskeyUrl() {
  const env = String(process.env.MARVIS_USKEY_URL || "").trim()
  if (env) return env
  // Android / ARM64 的 magpie App：默认找本机 DSH 出票守护进程（启动脚本会自动拉起）。
  if (process.platform === "android" || (process.platform === "linux" && process.arch === "arm64")) {
    return "http://127.0.0.1:4617/uskey"
  }
  for (const name of ["uskey-url.txt", "uskey_url.txt"]) {
    try {
      const v = readFileSync(join(NATIVE_DIR, name), "utf8").trim()
      if (v) return v
    } catch {
      /* 文件不存在就继续 */
    }
  }
  return ""
}

/**
 * 从外部出票服务取一张 uskey。
 *
 * 请求：POST `MARVIS_USKEY_URL`
 * body：{"busid":"marvis","businfo":"...","common":{"guid":"...","login_openid":"...","login_type":"6"}}
 * 响应：{"uskey":"..."} 或纯文本 uskey。
 *
 * @param {{ guid?: string, login_openid?: string, login_type?: string }} common
 * @param {string} busInfo
 * @returns {Promise<string>}
 */
async function externalUskey(common, busInfo) {
  const url = uskeyUrl()
  if (!url) return ""
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ busid: USKEY_BUS_ID, businfo: busInfo, common }),
    })
    if (!res.ok) return ""
    const text = await res.text()
    try {
      const json = JSON.parse(text)
      const q = String(json?.qimei36 || json?.data?.qimei36 || "").trim()
      if (q) externalQimei = q
      return String(json?.uskey || json?.data?.uskey || "").trim()
    } catch {
      return text.trim()
    }
  } catch {
    return ""
  }
}

const QIMEI_RX = /qimei36\W{0,3}([0-9a-f]{36,40})\b/i
const CLIENT_FILE_RX = /(\.log$|\.txt$|\.ldb$|\.sst$|\.json$|manifest|current)/i
const SKIP_DIR_RX = /(node_modules|Cache|GPUCache|Code Cache|Crashpad)/i
const MAX_SCAN_FILE = 8 * 1024 * 1024

/** 从 Marvis 客户端数据目录里找 qimei36（Windows 安装后通常已经有真值） */
function detectQimeiFromClient() {
  const roots = [process.env.APPDATA, process.env.LOCALAPPDATA, process.env.TEMP]
    .filter(Boolean)
    .map((base) => join(String(base), "Tencent", "Marvis"))

  const scan = (dir, depth) => {
    if (depth > 5) return ""
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return ""
    }
    for (const entry of entries) {
      const file = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (SKIP_DIR_RX.test(entry.name)) continue
        const found = scan(file, depth + 1)
        if (found) return found
        continue
      }
      if (!entry.isFile() || !CLIENT_FILE_RX.test(entry.name)) continue
      try {
        if (statSync(file).size > MAX_SCAN_FILE) continue
        const text = readFileSync(file, "utf8")
        const m = QIMEI_RX.exec(text)
        if (m) return m[1]
      } catch {
        /* 单个文件读不了就跳过 */
      }
    }
    return ""
  }

  for (const root of roots) {
    const found = scan(root, 0)
    if (found) return found
  }
  return ""
}

/**
 * 设备 qimei36。
 *
 * 取真值顺序：MARVIS_QIMEI36 → native/qimei36.txt → native/qimei.txt →
 * Marvis 客户端数据目录 → Beacon SDK 的 getQimei()。
 * 取不到就返回空串；调用方据此决定要不要把该字段放进请求。
 *
 * @param {{ guid?: string, login_openid?: string, login_type?: string }} [common]
 * @returns {string}
 */
export function qimei36(common = {}) {
  const openid = String(common.login_openid ?? "")
  // ⚠ 默认走 openid 模式：**按 openid 派生一台插件自己的虚拟设备**，
  //   不要用官方客户端的 qimei36 —— 共用设备时，客户端登录会顶掉反代会话、风控也会连坐
  //   （2027-01-01 实测）。需要改回客户端设备时设 MARVIS_QIMEI36_MODE=client。
  const mode = String(process.env.MARVIS_QIMEI36_MODE || "openid").trim().toLowerCase()
  // ⚠ 票据里的 qimei36 必须与**会话绑定的设备**一致，否则上游判设备不符 → 403。
  //   账号的 guid 等于官方客户端的设备 guid（会话是从客户端那儿的）→ 就得用客户端的 qimei36；
  //   账号有自己的虚拟 guid（反代自己登录的）→ 用 openid 虚拟设备的 qimei36。
  const acctGuid = String(common.guid ?? "").trim()
  const clientGuid = safeSdkDeviceGuid()
  const onClientDevice = !!acctGuid && !!clientGuid && acctGuid === clientGuid
  if (openid && mode === "openid" && !onClientDevice) {
    const online = qimei36OnlineSync(openid)
    if (online) return online
  }
  if (qimeiCache) return qimeiCache
  if (externalQimei) return externalQimei

  const env = String(process.env.MARVIS_QIMEI36 || "").trim()
  if (env) {
    qimeiCache = env
    return env
  }

  for (const name of ["qimei36.txt", "qimei.txt"]) {
    try {
      const v = readFileSync(join(NATIVE_DIR, name), "utf8").trim()
      if (v) {
        qimeiCache = v
        return v
      }
    } catch {
      /* 文件不存在就继续 */
    }
  }

  // C 桥（beacon_wrapper.dll）—— 官方客户端里只有它，没有 beacon_napi.node。
  // 桥需要先 init，而 init 是异步的：第一次由 uskeyOf() 负责；这里只读已就绪的实例。
  if (shimAvailable()) {
    const v = shimQimei()
    if (v) {
      qimeiCache = v
      return v
    }
  }

  const b = loadBeacon(common)
  if (b && typeof b.getQimei === "function") {
    try {
      const v = String(b.getQimei() ?? "").trim()
      if (v) {
        qimeiCache = v
        return v
      }
    } catch {
      /* 继续从客户端数据里找 */
    }
  }

  const fromClient = detectQimeiFromClient()
  if (fromClient) {
    qimeiCache = fromClient
    return fromClient
  }

  // 最后兜底：按 openid 在线申请的虚拟设备 qimei36（缓存命中；首次由 uskeyOf 异步申请）
  if (openid) {
    const online = qimei36OnlineSync(openid)
    if (online) return online
  }
  return ""
}

/**
 * 本地随机 uskey —— 只用于开发兜底。
 * 2026-11-17 之后上游会按请求上下文校验，随机值在正式环境会 4100404。
 * @returns {string}
 */
export function localUskey() {
  return randomBytes(USKEY_BYTES).toString("base64")
}

/** `localUskey()` 的别名，保留旧名字方便迁移。 */
export function syntheticUskey() {
  return localUskey()
}

/**
 * Android / Bun 内置出票：直接 dlopen APP 里的 libqimei.so，调用导出的
 * UKInstanceGetDefault / UKInstanceInit / UKInstanceGetUSkey。
 *
 * 这条路只依赖插件 native/libqimei.so，不再需要外部 Python 服务；
 * Node（Windows / Linux）上 process.versions.bun 为空，会跳过。
 */
async function androidBunUskey(busInfo) {
  if (!process.versions?.bun) {
    androidError = "process.versions.bun 不存在（当前不是 Bun 运行时）"
    return ""
  }
  const libPath = join(NATIVE_DIR, "libqimei.so")
  if (!existsSync(libPath)) return ""
  try {
    if (!androidLib) {
      const { dlopen, FFIType } = await import("bun:ffi")
      androidLib = dlopen(libPath, {
        UKInstanceGetDefault: { args: [], returns: FFIType.ptr },
        UKInstanceInit: {
          args: [FFIType.ptr, FFIType.cstring, FFIType.cstring],
          returns: FFIType.void,
        },
        UKInstanceGetUSkey: {
          args: [FFIType.ptr, FFIType.cstring, FFIType.cstring, FFIType.cstring],
          returns: FFIType.cstring,
        },
      })
      androidCtx = androidLib.symbols.UKInstanceGetDefault()
      androidLib.symbols.UKInstanceInit(androidCtx, APP_KEY, APP_VERSION)
    }
    const ticket = androidLib.symbols.UKInstanceGetUSkey(androidCtx, "marvis", busInfo, "")
    return String(ticket || "").trim()
  } catch (err) {
    androidError = `${err?.name ?? "Error"}: ${err?.message ?? err}`
    if (!warnedAndroid) {
      warnedAndroid = true
      if (process.env.MARVIS_DEBUG_FFI === "1") {
        try {
          console.warn(`[marvis-fingerprint] Android Bun 出票失败：${androidError}`)
        } catch {
          /* 日志失败不影响请求 */
        }
      }
    }
    return ""
  }
}

/**
 * Beacon SDK **当前这台设备**的 guid。
 *
 * ⚠ 登录必须用它，而不是随便生成一个：
 *   票据是这张设备签的，上游按「设备 + 账号」校验；
 *   登录时用别的 guid → 会话与出票设备对不上 → 403 风控 / 401 登录态过期。
 *
 * @returns {string} 32 位小写 hex；取不到返回空串
 */
/**
 * 官方客户端当前的设备 guid（取不到返回空串）。
 * ⚠ 不能直接用 sdkDeviceGuid()：它会 loadBeacon()，在 native 缺失时抛异常。
 */
function safeSdkDeviceGuid() {
  try {
    return sdkDeviceGuid()
  } catch {
    return ""
  }
}

export function sdkDeviceGuid() {
  const b = loadBeacon({})
  if (!b) return ""
  try {
    const raw = typeof b.getCommonParams === "function" ? b.getCommonParams() : null
    const j = typeof raw === "string" ? JSON.parse(raw) : raw
    const g = String(j?.guid ?? "").trim()
    return /^[0-9a-f]{32}$/i.test(g) ? g.toLowerCase() : ""
  } catch {
    return ""
  }
}

/**
 * 按本次请求上下文出一张 uskey。
 *
 * @param {{ guid?: string, openid?: string, loginType?: string }} [acct]
 * @param {{ busInfo?: string, loginType?: string }} [identity]
 * @returns {Promise<string>}
 */
/**
 * 上一张 uskey 的来源（诊断用）：
 *   local   —— 纯 JS 本地签票（MiraiHub 算法，AES-128-CBC + TEA；2026-12-18 实测唯一能过）
 *   napi    —— 官方 Beacon SDK 现签（带账号身份绑定）
 *   shim    —— C 桥直调 beacon_wrapper.dll（拿不到 setLoginIdentity，票里无账号绑定）
 *   random  —— 随机兜底（上游必 4100404）
 *   none    —— 还没出过票
 */
export function ticketSource() {
  return lastTicketSource
}

/**
 * 纯 JS 本地签一张 uskey（不需要任何 DLL / 外部服务）。
 *
 * 2026-12-18 实测：官方 beacon_napi / beacon_wrapper 现签出来的 524 字符票
 * 被上游 4100404 拒；同一请求只把 uskey 换成这份本地签的 504 字符票 → 200。
 * 说明上游已经不再认客户端 SDK 这条出票路径，只认这种 504 字符格式。
 * 票绑定 qimei36 + busInfo（conv/resp/scene/model/nonce/originOpenID），每次现签。
 *
 * @param {string} busInfo
 * @returns {string} 504 字符 uskey；qimei36 不可用或签名失败时返回空串
 */
function localTicket(busInfo, common = {}) {
  const qimei = qimei36(common)
  if (!/^[0-9a-f]{36}$/i.test(qimei)) {
    if (!warnedLocal) {
      warnedLocal = true
      warnOnce("没有可用的 qimei36，无法本地签 uskey（尝试 native/ 里的 qimei36.txt 或 MARVIS_QIMEI36）")
    }
    return ""
  }
  try {
    const ticket = mintUskey(qimei, busInfo)
    if (ticket) return ticket
  } catch (err) {
    if (!warnedLocal) {
      warnedLocal = true
      warnOnce(`本地签 uskey 失败：${err?.message ?? err}`)
    }
  }
  return ""
}

export async function uskeyOf(acct = {}, identity = {}) {
  const busInfo = String(identity.busInfo || "")
  if (!busInfo) throw new Error("uskeyOf 需要 identity.busInfo（请求上下文不能为空）")

  const common = {
    guid: String(acct.guid ?? ""),
    login_openid: String(acct.openid ?? ""),
    // ⚠ SDK 侧的登录方式是**账号自己的** QC/WX 码（1/2，setLoginIdentity 再转成 QC/WX 词），
    //   不是 chat header / ext / businfo 里的 `6`（LOGIN_TYPE_PC_MARVIS）。两边混用会让票绑错身份
    //   → 4100404（2026-12-17 实测：官方 beacon 上报里 login_type 是 "QC"）。
    login_type: String(acct.loginType ?? identity.loginType ?? process.env.MARVIS_LOGIN_TYPE ?? "6"),
  }

  // ⓪ 在线申请 qimei36（按 openid 派生虚拟设备，见 qimei-online.mjs）：
  //    MARVIS_QIMEI36_MODE=openid → 总是用在线 qimei36（缓存命中 1ms）；
  //    其它模式 → 本地取不到 qimei36 时兜底尝试一次（失败不抛，走原兜底）。
  const openid = common.login_openid
  if (openid) {
    const qimeiMode = String(process.env.MARVIS_QIMEI36_MODE || "openid").trim().toLowerCase()
    if (qimeiMode === "openid" || !qimei36(common)) {
      await ensureQimei36Online(openid)
    }
  }

  // ⓪ 纯 JS 本地签（默认，2026-12-18 起唯一实测能过上游的路径）
  if (process.env.MARVIS_USKEY_LOCAL !== "0") {
    const local = localTicket(busInfo, common)
    if (local) { lastTicketSource = "local"; return local }
  }

  // ① 官方 Beacon SDK（beacon_napi.node）—— 唯一能调用 setLoginIdentity 的通道。
  //    票里必须带「设备 + openid + login_type」的绑定，否则上游按未登录身份风控拦截
  //    （2026-12-17 实测：不绑定 → 403 4100404）。
  const b = loadBeacon(common)
  if (b && typeof b.getUskey === "function") {
    try {
      const real = String(b.getUskey(USKEY_BUS_ID, busInfo) ?? "").trim()
      if (real && real !== "null") { lastTicketSource = "napi"; return real }
    } catch (err) {
      beaconError = `getUskey: ${err?.message ?? err}`
    }
  }

  // ② C 桥直调官方 beacon_wrapper.dll —— 没有 beacon_napi.node 时的退路。
  //    ⚠ 桥拿不到 setLoginIdentity，票里没有账号绑定，2026-12-17 起会被上游风控拦。
  if (await shimInit(APP_KEY, APP_VERSION)) {
    const ticket = shimUskey(busInfo)
    if (ticket) { lastTicketSource = "shim"; return ticket }
    beaconError = `beacon_shim 出票为空（${shimErrorText() || "rc<=0"}）`
  }

  const android = await androidBunUskey(busInfo)
  if (android) return android

  const external = await externalUskey(common, busInfo)
  if (external) return external

  // 开发兜底：默认允许（保持旧行为），线上请把 native/ 放好或设置 MARVIS_USKEY_URL。
  // 想强制检查是否真的在出票，设 MARVIS_ALLOW_RANDOM_USKEY=0。
  if (process.env.MARVIS_ALLOW_RANDOM_USKEY !== "0") {
    if (!warnedRandom) {
      warnedRandom = true
      warnOnce(
        `没有可用的 Beacon 出票（${beaconError || "native/ 不可用"}），` +
          "正在使用随机 uskey；2026-11-17 之后上游会返回 4100404。请安装 native/ 或设置 MARVIS_USKEY_URL。",
      )
    }
    return localUskey()
  }

  throw new Error(
    `Marvis uskey 出票失败：请把 Marvis 客户端的 native 文件（beacon_wrapper.dll 等）与 ` +
      `beacon_shim.dll 放进 ${NATIVE_DIR}，或设置 MARVIS_USKEY_URL。` +
      `${beaconError ? `底层原因：${beaconError}` : ""}${shimErrorText() ? ` 桥：${shimErrorText()}` : ""}`,
  )
}

/** 当前是否在用官方 Beacon SDK 签指纹（诊断用） */
export function usingNativeFingerprint() {
  return shimAvailable() || loadBeacon() !== null
}

/** 出票/指纹状态（诊断用） */
export function fingerprintStatus() {
  const native = usingNativeFingerprint()
  const qimei = qimei36()
  return {
    native,
    nativeDir: NATIVE_DIR,
    qimei36: qimei ? `${qimei.slice(0, 6)}…` : "",
    qimei36Length: qimei.length,
    backend: shimAvailable()
      ? "beacon-shim"
      : androidLib
        ? "android-bun"
        : native
          ? "native"
          : uskeyUrl()
            ? "external"
            : "random",
    shim: shimStatus(),
    error: androidError || beaconError || shimErrorText(),
  }
}

/** 给用户看的说明 */
export function fingerprintHint() {
  if (process.env.MARVIS_USKEY_LOCAL !== "0") return "使用本地纯 JS 出票（504 字符 uskey，无需 native/ DLL）"
  if (shimAvailable()) return "直调 native/beacon_wrapper.dll 现签设备指纹（beacon_shim 桥）"
  if (usingNativeFingerprint()) return "使用 native/ 里的 Beacon SDK 现签设备指纹"
  if (uskeyUrl()) return "使用外部出票服务（MARVIS_USKEY_URL / native/uskey-url.txt）"
  return "未配置真实出票：随机 uskey 会被上游 4100404 拦截"
}
