// 设备指纹 —— uskey / qimei36 的来源
//
// 这两个值都是 Marvis 客户端在本地生成的设备标识，随每个请求放进
// `Ual-Access-MarvisExt` 头里。本模块负责给出符合上游格式的值。
//
// 2026-11-17 之后，`/v1/chat/completions` 会校验 uskey 是否按**本次请求的 bus_info**
// 由 Beacon SDK 现签。随机串第一次就会 4100404。
//
// 出票顺序（本仓库在同步上游 0.3.10 时保留的 Windows 路径）：
//   0. 纯 JS 本地签（504 字符票，local-uskey.mjs）
//      —— 2026-12-18 实测：官方 SDK 现签的 524 字符票被上游 4100404 拒，
//      同一请求只把 uskey 换成这份本地签的票 → 200。
//   1. macOS：复用客户端自带的 beacon_napi.node（见 beacon-mac.mjs，无需 C 桥）
//   2. native/beacon_shim.dll + beacon_wrapper.dll（官方 Windows 客户端只有 DLL，没有 napi）
//   3. native/beacon_napi.node（旧的 Node 插件形态，可选）
//   4. 随机串（没有 SDK 时的兜底；线上会被 4100404）
//
// ⚠⚠ **设备自洽**：上游按「guid + qimei36」这一对认设备（2027-01-01 实测）。
//   官方客户端 guid=cf49098e… + qimei36=83a4386b… → 干净；
//   反代拿另一个设备的 qimei36 配这个 guid → 4100404。
//   ⇒ 会话绑在哪台设备，就用**那台设备**的 qimei36：
//     · 会话是官方客户端的（guid == 注册表 svid）→ 用客户端真机指纹
//     · 会话是反代自持的（插件登录时生成的 guid）→ 用按那个 guid 注册出来的 qimei36
//
// DLL 不随仓库分发。桥的源码在 native/marvis_beacon_shim.c。
//
// ⚠ `qimei36` 取不到真值时返回空串，由调用方整个不发该字段 ——
//   这个字段上游要求与设备一致，不适合用占位值冒充。

import { randomBytes } from "node:crypto"
import { createRequire } from "node:module"
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { shimAvailable, shimInit, shimQimei, shimUskey } from "./beacon-shim.mjs"
import {
  macAvailable,
  macErrorText,
  macInit,
  macNativeDir,
  macQimei,
  macUskey,
} from "./beacon-mac.mjs"
import { mintUskey } from "./local-uskey.mjs"
import { ensureQimei36Online, qimei36OnlineSync } from "./qimei-online.mjs"
import { clientDeviceGuid } from "./virtual-device.mjs"

/** 与 beacon_shim 初始化用的 appKey / 版本。可用环境变量覆盖。 */
const SHIM_APP_KEY = process.env.MARVIS_QIMEI_APPKEY || "0WIN06Y06DKV1IUQ"
const SHIM_APP_VERSION = process.env.MARVIS_APP_VERSION || "1.60.3400.35"

const require = createRequire(import.meta.url)

const HERE = dirname(fileURLToPath(import.meta.url))
/** 插件根目录下的 native/ —— 可选 */
export const NATIVE_DIR = join(HERE, "..", "..", "native")

/** 四个文件一起才工作（beacon_napi.node 靠同目录兄弟 DLL 动态加载） */
const REQUIRED = ["beacon_napi.node", "qimei.dll", "beacon_sdk.dll", "beacon_wrapper.dll"]

/** 上游 appKey —— 来自 Marvis 的 resources/.env 的 MARVIS_QIMEI_APPKEY */
const APP_KEY = "0WIN06Y06DKV1IUQ"
const APP_VERSION = "1.60.3300.408"

/** uskey 的字节长度 */
export const USKEY_BYTES = 376

/** 上一张票的来源（诊断用）：local / mac / shim / napi / random */
let lastTicketSource = "none"

/** @type {{ getUskey: Function, getQimei: Function } | null} */
let beacon = null
let beaconTried = false

/** 上一张票的来源（诊断用） */
export function ticketSource() {
  return lastTicketSource
}

/**
 * 尝试加载**可选**的 Beacon SDK。失败不抛、不阻塞 —— 返回 null 即走本地生成。
 * @returns {{ getUskey: Function, getQimei: Function } | null}
 */
function tryBeacon() {
  if (beaconTried) return beacon
  beaconTried = true
  try {
    if (!REQUIRED.every((f) => existsSync(join(NATIVE_DIR, f)))) return null
    const mod = require(join(NATIVE_DIR, "beacon_napi.node"))
    if (mod.init({ appKey: APP_KEY, appVersion: APP_VERSION }) !== 0) return null
    beacon = mod
    return beacon
  } catch {
    return null
  }
}

// ── 官方客户端那台设备的真机 qimei36 ─────────────────────────────
// 客户端 localStorage 里存的是 **"qimei"**（不是 qimei36）："qimei":"83a4386b…"
// Beacon 库里则是 "A153":"83a4386b…"（A3 = 同一条记录的 guid）
const QIMEI_RX = /qimei(?:36)?\W{0,4}([0-9a-f]{36,40})\b/i
const CLIENT_FILE_RX = /(\.log$|\.txt$|\.ldb$|\.sst$|\.json$|\.db$|manifest|current)/i
const SKIP_DIR_RX = /(node_modules|Cache|GPUCache|Code Cache|Crashpad)/i
const MAX_SCAN_FILE = 8 * 1024 * 1024

/** 客户端真机 qimei36 的探测结果（记一次就够：客户端不会中途换指纹） */
let clientQimeiCache = ""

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
 * 官方客户端这台设备的真机 qimei36。
 *
 * 取值顺序：MARVIS_QIMEI36 → native/qimei36.txt → 客户端数据目录（localStorage 的
 *   "qimei" / Beacon 库）→ 官方 Beacon SDK 的 getQimei()。
 *
 * ⚠ 只有「会话绑在客户端那台设备上」时才会用它 —— 用别的 qimei36 配这个 guid
 *   会被上游判设备指纹异常（4100404）。
 *
 * @returns {string} 36 位小写 hex；取不到返回空串
 */
export function clientQimei36() {
  if (clientQimeiCache) return clientQimeiCache
  const env = String(process.env.MARVIS_QIMEI36 || "").trim()
  if (env) {
    clientQimeiCache = env
    return env
  }
  for (const name of ["qimei36.txt", "qimei.txt"]) {
    try {
      const v = readFileSync(join(NATIVE_DIR, name), "utf8").trim()
      if (v) {
        clientQimeiCache = v
        return v
      }
    } catch {
      /* 文件不存在就继续 */
    }
  }
  const fromClient = detectQimeiFromClient()
  if (fromClient) {
    clientQimeiCache = fromClient
    return fromClient
  }
  const b = tryBeacon()
  if (b && typeof b.getQimei === "function") {
    try {
      const v = String(b.getQimei() ?? "").trim()
      if (v) {
        clientQimeiCache = v
        return v
      }
    } catch {
      /* 取不到就算了 */
    }
  }
  return ""
}

/**
 * 设备 qimei36 —— **取不到真值就返回空串**。
 * 调用方据此决定要不要把该字段放进请求。
 *
 * ⚠ 与会话设备**配对**：会话绑在哪台设备就用那台设备的 qimei36。
 *
 * @param {{ guid?: string, openid?: string }} [acct]
 * @returns {string} 真值或空串
 */
export function qimei36(acct = {}) {
  const guid = String(acct?.guid ?? "").trim()
  // 兼容两种传法：协议层传 openid，旧调用点传 login_openid
  const openid = String(acct?.openid ?? acct?.login_openid ?? "")
  const env = String(process.env.MARVIS_QIMEI36 || "").trim()
  if (guid) {
    const clientGuid = clientDeviceGuid()
    if (clientGuid && guid === clientGuid) {
      // 会话是从官方客户端导入的 → 设备就是**客户端那台** → 必须用客户端真机指纹
      const q = clientQimei36()
      if (q) return q
    } else {
      // 反代自持的设备 → 用**按这个 guid 注册出来**的那一个
      const paired = qimei36OnlineSync(openid, guid)
      if (paired) return paired
      // 显式指定（运维指定 / 单测）
      if (env) return env
      // ⚠ 没有配对的那个就**不返回别的设备的 qimei36** —— 宁可没票，
      //   也不能拿一个对不上的 qimei36 出票（必然被判设备指纹异常 4100404）。
      return ""
    }
  } else if (openid) {
    // 旧版遗留：按 openid 存的在线虚拟设备（没有 guid 的调用方）
    const legacy = qimei36OnlineSync(openid)
    if (legacy) return legacy
    if (env) return env
  } else if (env) {
    return env
  }
  if (process.platform === "darwin" && macAvailable()) {
    const fromMac = macQimei()
    if (fromMac) return fromMac
  }
  const fromShim = shimQimei()
  if (fromShim) return fromShim
  const b = tryBeacon()
  if (!b) return ""
  try {
    return String(b.getQimei() ?? "")
  } catch {
    return ""
  }
}

/**
 * 按本次请求上下文出一张 uskey。
 *
 * @param {{ guid?: string, openid?: string } | string} [acct]
 *   旧调用 `uskeyOf("marvis_client")` 仍然接受，但没有 busInfo 时签不出上下文票。
 * @param {{ busInfo?: string }} [identity]
 * @returns {Promise<string>}
 */
export async function uskeyOf(acct = {}, identity = {}) {
  const busInfo = typeof acct === "string" ? "" : String(identity?.busInfo || "")
  const businessId = typeof acct === "string" ? acct : "marvis"

  // ⓪ 纯 JS 本地签（504 字符票）—— 票绑定 qimei36 + busInfo，每次现签。
  //   2026-12-18 实测：官方 SDK 现签的 524 字符票被上游 4100404 拒，同一请求只把 uskey
  //   换成这份本地签的票 → 200。设 MARVIS_USKEY_LOCAL=0 可关掉（走官方 SDK / C 桥）。
  //
  //   ⚠ 热路径**不联网**：反代自持设备的 qimei36 在**登录时**就注册好了（见 hooks/methods.mjs），
  //   这里只读缓存。请求里再联网会让测试与线上都多等一个 RTT。
  if (busInfo && typeof acct !== "string" && process.env.MARVIS_USKEY_LOCAL !== "0") {
    const q = qimei36(acct)
    if (q) {
      const ticket = mintUskey(q, busInfo)
      if (ticket) {
        lastTicketSource = "local"
        return ticket
      }
    }
  }

  // macOS：客户端自带 N-API 插件，不需要 C 桥，也不需要环境变量
  if (busInfo && process.platform === "darwin" && macAvailable()) {
    if (await macInit(SHIM_APP_KEY, SHIM_APP_VERSION)) {
      const ticket = macUskey(busInfo, businessId)
      if (ticket) {
        lastTicketSource = "mac"
        return ticket
      }
    }
  }

  if (busInfo && (await shimInit(SHIM_APP_KEY, SHIM_APP_VERSION))) {
    const ticket = shimUskey(busInfo)
    if (ticket) {
      lastTicketSource = "shim"
      return ticket
    }
  }

  const b = tryBeacon()
  if (b) {
    try {
      const real = String(b.getUskey(businessId, busInfo || { reqScene: 1, taskType: "user" }) ?? "")
      if (real && real !== "null") {
        lastTicketSource = "napi"
        return real
      }
    } catch {
      /* 拿不到就落到本地生成，不阻塞请求 */
    }
  }
  lastTicketSource = "random"
  return localUskey()
}

/**
 * 本地生成 uskey：与上游格式一致的 base64 串。
 * @returns {string}
 */
export function localUskey() {
  return randomBytes(USKEY_BYTES).toString("base64")
}

/**
 * `localUskey()` 的别名，保留旧名字方便迁移。
 * @returns {string}
 */
export function syntheticUskey() {
  return localUskey()
}

/** 当前是否在用 SDK 签指纹（诊断用） */
export function usingNativeFingerprint() {
  if (process.platform === "darwin" && macAvailable() && macQimei()) return true
  return shimAvailable() || tryBeacon() !== null
}

/** 给用户看的说明 */
export function fingerprintHint() {
  if (process.env.MARVIS_USKEY_LOCAL !== "0") {
    return "使用本地纯 JS 出票（504 字符票，无需 native/ DLL）"
  }
  if (usingNativeFingerprint()) {
    return process.platform === "darwin"
      ? `使用 Marvis 客户端自带的 Beacon SDK 现签设备指纹（${macNativeDir()}）`
      : "使用 native/ 里的 Beacon SDK 现签设备指纹"
  }
  if (process.platform === "darwin") {
    return `没找到可用的 Marvis 客户端出票组件：${macErrorText() || "未安装 Marvis.app"}`
  }
  return "本地生成设备指纹（无需 native/ 目录）"
}
