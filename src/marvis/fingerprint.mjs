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
//       （取不到时回退到按该 guid 注册的在线配对 / 本机 SDK，别直接给空串）
//     · 会话是反代自持的（插件登录时生成的 guid）→ 用按那个 guid 注册出来的 qimei36
//
// ⚠ 2027-01-02 实测：**虚拟设备对被上游 4100404 拒绝**（即便 qimei36 是按该 guid 注册的）。
//   ⇒ 登录时优先用本机官方客户端真机设备（resolveLoginDevice），拿不到才走虚拟设备 +
//     在线配对 + 可用性校验（见 login.mjs / hooks/methods.mjs）。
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
import { newDeviceGuid } from "./device.mjs"
import { qimei36OnlineSync } from "./qimei-online.mjs"
import {
  clientDeviceDisabled,
  clientDeviceGuid,
  virtualDeviceGuid,
} from "./virtual-device.mjs"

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
/** 已经探测过一遍但没找到（避免 authorize / 每次诊断都重扫客户端数据目录） */
let clientQimeiProbed = false
const QIMEI36_RE = /^[0-9a-f]{36}$/i

/** 归一 / 校验 qimei36：只接受 36 位 hex，非法值当没有（不能拿去出票）。 */
function cleanQimei(value) {
  const v = String(value ?? "").trim()
  return QIMEI36_RE.test(v) ? v.toLowerCase() : ""
}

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
  // 环境变量每次现读（单测会在同一进程里来回改它）
  const env = cleanQimei(process.env.MARVIS_QIMEI36)
  if (env) {
    clientQimeiCache = env
    return env
  }
  // 显式禁用客户端真机身份 → 不把本机客户端的 qimei36 当可用指纹
  if (clientDeviceDisabled()) return ""
  // 显式覆盖客户端 guid（测试 / 特殊部署）：只认 MARVIS_QIMEI36 / native 文件，
  // 不去扫真实客户端数据，避免把真机指纹配到另一个 guid 上。
  const overriddenGuid = String(process.env.MARVIS_CLIENT_GUID ?? "").trim()
  if (!overriddenGuid && clientQimeiCache) return clientQimeiCache
  if (!overriddenGuid && clientQimeiProbed) return ""
  for (const name of ["qimei36.txt", "qimei.txt"]) {
    try {
      const v = cleanQimei(readFileSync(join(NATIVE_DIR, name), "utf8"))
      if (v) {
        clientQimeiCache = v
        return v
      }
    } catch {
      /* 文件不存在就继续 */
    }
  }
  if (overriddenGuid) return ""
  clientQimeiProbed = true
  const fromClient = detectQimeiFromClient()
  const cleanFromClient = cleanQimei(fromClient)
  if (cleanFromClient) {
    clientQimeiCache = cleanFromClient
    return cleanFromClient
  }
  const b = tryBeacon()
  if (b && typeof b.getQimei === "function") {
    try {
      const v = cleanQimei(b.getQimei())
      if (v) {
        clientQimeiCache = v
        return v
      }
    } catch {
      /* 取不到就算了 */
    }
  }
  const fromShim = cleanQimei(shimQimei())
  if (fromShim) {
    clientQimeiCache = fromShim
    return fromShim
  }
  return ""
}

/** 清空指纹探测缓存（测试用）。 */
export function resetFingerprintCaches() {
  clientQimeiCache = ""
  clientQimeiProbed = false
  lastTicketSource = "none"
}

/**
 * 尽量补全「客户端真机 qimei36」：先走 clientQimei36（env / 文件 / 客户端数据目录 /
 * beacon napi / 已初始化的 shim）；仍为空且在 Bun 运行时下，再初始化官方 C 桥取一次。
 * 只在**登录 / 诊断**路径调用（本地操作，不联网），不要在每请求热路径上调用。
 *
 * @returns {Promise<string>} 36 位 hex 或空串
 */
export async function warmClientQimei() {
  if (clientDeviceDisabled()) return ""
  const hit = clientQimei36()
  if (hit) return hit
  // 显式覆盖客户端 guid 时只认 env / native 文件，不拿本机真实指纹去配假 guid
  if (String(process.env.MARVIS_CLIENT_GUID ?? "").trim()) return ""
  if (process.versions?.bun) {
    try {
      if (await shimInit(SHIM_APP_KEY, SHIM_APP_VERSION)) {
        const q = cleanQimei(shimQimei())
        if (q) {
          clientQimeiCache = q
          return q
        }
      }
    } catch {
      /* 取不到就当没有 */
    }
  }
  return ""
}

/**
 * 解析账号这一次该带的 qimei36，并说明来源（describeDevice 用）。
 *
 * 回退链（**不跨设备**）：
 *   · guid == 客户端设备 guid 时：
 *       客户端真机指纹（clientQimei36：env → native/qimei36.txt → 客户端数据目录 → beacon）
 *       → 按该 guid 注册的在线配对 → 显式 env → mac / shim / beacon（同一台真机的其它来源）
 *       ⚠ 客户端指纹探测失败时**不能直接给空串**：已注册的配对仍然可用（测试要求）。
 *   · 其它 guid（虚拟设备）：只认按该 guid 注册的在线配对 → 显式 env；绝不借别的设备的指纹。
 *   · 没 guid：旧版按 openid 的在线配对 → env → mac / shim / beacon。
 *
 * @param {{ guid?: string, openid?: string, login_openid?: string }} [acct]
 * @returns {{ value: string, source: "client"|"pairing"|"env"|"legacy-openid"|"mac"|"shim"|"beacon"|"none" }}
 */
function resolveQimei(acct = {}) {
  const guid = String(acct?.guid ?? "").trim().toLowerCase()
  // 兼容两种传法：协议层传 openid，旧调用点传 login_openid
  const openid = String(acct?.openid ?? acct?.login_openid ?? "")
  const env = cleanQimei(process.env.MARVIS_QIMEI36)
  const fromMac = () => (process.platform === "darwin" && macAvailable() ? cleanQimei(macQimei()) : "")
  const fromShim = () => cleanQimei(shimQimei())
  const fromBeacon = () => {
    const b = tryBeacon()
    if (!b) return ""
    try {
      return cleanQimei(b.getQimei())
    } catch {
      return ""
    }
  }

  if (guid) {
    const clientGuid = clientDeviceGuid()
    const isClientDevice = Boolean(clientGuid && guid === clientGuid)
    if (isClientDevice) {
      // 会话是官方客户端那台的 → 优先用客户端真机指纹
      const q = clientQimei36()
      if (q) return { value: q, source: "client" }
    }
    // 按这个 guid 注册出来的在线配对（客户端指纹取不到时的合理回退）
    const paired = qimei36OnlineSync(openid, guid)
    if (paired) return { value: paired, source: "pairing" }
    // 显式指定（运维指定 / 单测）
    if (env) return { value: env, source: "env" }
    if (isClientDevice) {
      // 同一台真机设备的其它指纹来源（只在客户端 guid 下允许）
      const fromMacQ = fromMac()
      if (fromMacQ) return { value: fromMacQ, source: "mac" }
      const fromShimQ = fromShim()
      if (fromShimQ) return { value: fromShimQ, source: "shim" }
      const fromBeaconQ = fromBeacon()
      if (fromBeaconQ) return { value: fromBeaconQ, source: "beacon" }
    }
    // ⚠ 没有配对就**不返回别的设备的 qimei36** —— 宁可没票，
    //   也不能拿一个对不上的 qimei36 出票（必然被判设备指纹异常 4100404）。
    return { value: "", source: "none" }
  }

  if (openid) {
    // 旧版遗留：按 openid 存的在线虚拟设备（没有 guid 的调用方）
    const legacy = qimei36OnlineSync(openid)
    if (legacy) return { value: legacy, source: "legacy-openid" }
    if (env) return { value: env, source: "env" }
  } else if (env) {
    return { value: env, source: "env" }
  }
  const fromMacQ = fromMac()
  if (fromMacQ) return { value: fromMacQ, source: "mac" }
  const fromShimQ = fromShim()
  if (fromShimQ) return { value: fromShimQ, source: "shim" }
  const fromBeaconQ = fromBeacon()
  if (fromBeaconQ) return { value: fromBeaconQ, source: "beacon" }
  return { value: "", source: "none" }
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
  return resolveQimei(acct).value
}

/**
 * 登录时该把 token 绑到哪台设备（**只在本机做判断，不联网**）。
 *
 * 策略（2027-01-02 实测后的取舍）：
 *   1. 本机检测到官方客户端设备（注册表 svid，`clientDeviceGuid()` 非空）
 *      → 用**客户端真机 guid**（与「从本机 Marvis 导入」一致）。上游只认这种真机配对；
 *        若这个 guid 读不到 qimei36，登录会在 `ensureLoginDeviceUsable()` 明确报错并
 *        提示打开客户端 / 设 MARVIS_QIMEI36，**不会**退回注定 4100404 的虚拟设备。
 *      ⚠ 代价：同一台客户端设备只有一个有效登录态 —— 用插件登录**另一个账号**会把
 *        旧账号/客户端自己顶掉（401）；同一个账号重新登录通常只是续期。多账号请分设备。
 *   2. 完全没有客户端设备 → 用新的随机虚拟 guid；登录成功后由
 *      `ensureLoginDeviceUsable()` 注册 qimei 配对并做真实可用性校验（失败不落盘账号）。
 *
 * ⚠ authorize() 会调用本函数：只做一次本地 reg 查询（结果缓存），**不扫描/不联网**。
 *
 * @returns {Promise<{ guid: string, kind: "client"|"virtual" }>}
 */
export async function resolveLoginDevice() {
  if (!clientDeviceDisabled()) {
    const guid = clientDeviceGuid()
    if (guid) return { guid, kind: "client" }
  }
  return { guid: newDeviceGuid(), kind: "virtual" }
}

/**
 * 设备诊断（给 loader 的 4100404 文案 / 排障用）—— **不含 token / openid 明文**，
 * 也不包含 qimei36 本身。
 *
 * @param {{ guid?: string, openid?: string, login_openid?: string, metadata?: { guid?: string, openid?: string } }} [acct]
 * @returns {{
 *   guid: string, deviceKind: "client"|"virtual"|"none", isClientDevice: boolean,
 *   hasQimei: boolean, qimeiSource: string, hasRegisteredPairing: boolean,
 *   ticketSource: string, canMintLocal: boolean, localTicketEnabled: boolean,
 *   isDeterministicVirtualGuid: boolean, advice: string
 * }}
 */
export function describeDevice(acct = {}) {
  const guid = String(acct?.guid ?? acct?.metadata?.guid ?? "").trim().toLowerCase()
  const openid = String(acct?.openid ?? acct?.login_openid ?? acct?.metadata?.openid ?? "")
  const clientGuid = clientDeviceGuid()
  const isClientDevice = Boolean(guid && clientGuid && guid === clientGuid)
  const { value: qimei, source: qimeiSource } = resolveQimei(acct)
  const hasQimei = Boolean(qimei)
  const hasRegisteredPairing = Boolean(guid && qimei36OnlineSync(openid, guid))
  const deviceKind = !guid ? "none" : isClientDevice ? "client" : "virtual"
  const isDeterministicVirtualGuid = Boolean(guid && openid && guid === virtualDeviceGuid(openid))
  const localTicketEnabled = process.env.MARVIS_USKEY_LOCAL !== "0"
  const canMintLocal = hasQimei && localTicketEnabled

  let advice
  if (!guid) {
    advice = "账号缺少设备 guid：请求无法通过设备校验；请删除该账号后重新登录。"
  } else if (isClientDevice && !hasQimei) {
    advice =
      "账号绑定的是本机官方客户端设备，但读不到它的 qimei36（客户端未登录 / 数据目录读不到）；" +
      "请打开并登录 Marvis 客户端，或设置 MARVIS_QIMEI36 / 放置 native/qimei36.txt 后重试。"
  } else if (isClientDevice) {
    advice =
      "设备是本机官方客户端真机（guid 与 qimei36 成对）。若仍 4100404，问题多半不在设备配对：" +
      "请确认 qimei36 来自这台设备（不是从别处拷来的 MARVIS_QIMEI36 / qimei36.txt），" +
      "并检查这次请求的 uskey 出票与请求头形态。"
  } else if (hasQimei) {
    advice =
      "账号绑定的是插件虚拟设备（guid 不是本机官方客户端设备）。实测上游会以 4100404 拒绝虚拟设备" +
      "（即使已注册 qimei36 配对）。请删除该账号并重新登录：本机有官方客户端时会自动改用客户端真机设备，" +
      "或直接用「从本机 Marvis 导入」。"
  } else {
    advice =
      "账号绑定的是插件虚拟设备，且没有注册 qimei36 配对（只能发随机 uskey → 4100404）。" +
      "请删除该账号并重新登录（本机有官方客户端时会自动改用真机设备），或改用「从本机 Marvis 导入」。"
  }

  return {
    guid,
    deviceKind,
    isClientDevice,
    hasQimei,
    qimeiSource,
    hasRegisteredPairing,
    ticketSource: lastTicketSource,
    canMintLocal,
    localTicketEnabled,
    isDeterministicVirtualGuid,
    advice,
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
