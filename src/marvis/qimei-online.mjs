// qimei-online.mjs — 纯 JS 在线申请 qimei36（按 openid 派生虚拟设备）
//
// 背景：qimei36 目前只能从本机 Marvis 客户端 / 文件里取（MARVIS_QIMEI36 →
// native/qimei36.txt → beacon shim → beacon_napi → 客户端数据目录）。没装客户端的
// 机器拿不到 qimei36 → 纯 JS uskey 签不了 → 4100404；同一台机器的多个账号还共用
// 同一个真设备指纹。
//
// 这里按 originOpenID 确定性派生一台固定的虚拟设备（locally-administered MAC），
// 向 snowflake.qq.com 在线申请 qimei36，按 openid 落盘缓存：
//   - 一个 openid 一台独立虚拟设备（MAC 由 openid 的 sha256 派生，重启不换指纹）；
//   - 首次申请约 300–600ms，之后命中缓存 1ms；
//   - 缓存文件默认 %TEMP%/magpie-marvis-qimei36.json，可用 MARVIS_QIMEI36_FILE 覆盖。
//
// 开关：MARVIS_QIMEI36_MODE=openid 时优先用这里的在线 qimei36；其它模式下只作为
// 「本地取不到 qimei36」时的最后兜底（见 fingerprint.mjs 的 uskeyOf / qimei36）。
//
// 协议实现（qimei-client/wire/sign/packet/protocol + qimei-default.json）来自
// @zhuweiyou/magpie-marvis-fallback（MIT），署名见 THIRD-PARTY.md。

import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { tmpdir } from "node:os"
import { fileURLToPath } from "node:url"

import { generateQimei } from "./qimei-client.mjs"

const HERE = dirname(fileURLToPath(import.meta.url))
const QIMEI36_RE = /^[0-9a-f]{36}$/i

/**
 * 实际的上游申请实现。默认是 `generateQimei`（向 snowflake.qq.com 发加密请求）；
 * 单元测试通过 `__setQimeiGeneratorForTests()` 注入假的实现，避免真联网。
 */
let generateQimeiImpl = generateQimei

/**
 * 仅供单元测试：替换 / 还原在线申请实现（传 null 还原真实实现）。
 * 会清空内存缓存与失败退避状态。
 * @param {typeof generateQimei | null} fn
 */
export function __setQimeiGeneratorForTests(fn) {
  generateQimeiImpl = typeof fn === "function" ? fn : generateQimei
  resetQimeiOnlineCache()
}

function cacheFile() {
  return process.env.MARVIS_QIMEI36_FILE || join(tmpdir(), "magpie-marvis-qimei36.json")
}

let cache = null

function loadCache() {
  if (cache) return cache
  try {
    const obj = JSON.parse(readFileSync(cacheFile(), "utf8"))
    cache = obj && typeof obj === "object" && !Array.isArray(obj) ? obj : {}
  } catch {
    cache = {}
  }
  return cache
}

function saveCache() {
  try {
    mkdirSync(dirname(cacheFile()), { recursive: true })
    writeFileSync(cacheFile(), JSON.stringify(cache, null, 2))
  } catch {
    /* 缓存写不了不影响本次出票 */
  }
}

let defaultConfig
function qimeiConfig() {
  if (defaultConfig !== undefined) return defaultConfig
  try {
    defaultConfig = JSON.parse(readFileSync(join(HERE, "qimei-default.json"), "utf8"))
  } catch {
    defaultConfig = null
  }
  return defaultConfig
}

/**
 * 由 openid 确定性派生一个虚拟设备的 MAC（locally-administered 单播地址）。
 * 同一 openid 永远得到同一个 MAC → 同一台虚拟设备；不同账号互不相同。
 * @param {string} openid
 * @returns {string} 12 位小写 hex
 */
export function macForOpenid(openid) {
  const digest = createHash("sha256").update("marvis-local-mac:" + String(openid || "")).digest()
  const mac = Buffer.from(digest.subarray(0, 6))
  mac[0] = (mac[0] & 0xfe) | 0x02
  return mac.toString("hex")
}

/**
 * 由**设备 guid** 确定性派生 MAC。
 *
 * ⚠ 用 guid 而不是 openid 派生：换一台设备（换 guid）就换一个新 MAC、
 *   换一个新 qimei36 —— 这样「guid + qimei36」这一对是**这台设备自己注册出来的**，
 *   不会和别的 guid 共用同一个 qimei36（上游按这一对认设备，共用就判指纹异常）。
 *
 * @param {string} guid
 * @returns {string} 12 位小写 hex
 */
export function macForGuid(guid) {
  const digest = createHash("sha256").update("marvis-local-mac:guid:" + String(guid || "")).digest()
  const mac = Buffer.from(digest.subarray(0, 6))
  mac[0] = (mac[0] & 0xfe) | 0x02
  return mac.toString("hex")
}

/**
 * 只读缓存（不发网络请求）。没有返回空串。
 *
 * ⚠ 给了 `guid` 就**只认 guid 键**：另一个设备注册出来的 qimei36 与本账号的 guid
 *   不是一对，拿来用会判设备指纹异常（4100404）。
 *
 * @param {string} openid 旧版遗留键（没有 guid 时才用）
 * @param {string} [guid] 本账号这台设备的 guid
 */
export function qimei36OnlineSync(openid, guid) {
  const g = String(guid ?? "").trim()
  if (g) {
    const v = loadCache()["guid:" + g.toLowerCase()]?.qimei36
    return typeof v === "string" && QIMEI36_RE.test(v) ? v : ""
  }
  const id = String(openid || "")
  if (!id) return ""
  const v = loadCache()[id]?.qimei36
  return typeof v === "string" && QIMEI36_RE.test(v) ? v : ""
}

const RETRY_MS = 5 * 60 * 1000
const failedAt = new Map()
const inflight = new Map()

/**
 * 取该 openid 的在线 qimei36（缓存命中直接返回；否则向 snowflake 申请）。
 * 失败返回空串（调用方应回退到本地取值顺序），不抛异常。
 * @param {string} openid
 * @returns {Promise<string>}
 */
export async function ensureQimei36Online(openid, guid) {
  const g = String(guid ?? "").trim()
  const id = g ? "guid:" + g.toLowerCase() : String(openid || "")
  if (!id) return ""
  const hit = qimei36OnlineSync(openid, guid)
  if (hit) return hit
  if (!qimeiConfig()) return ""
  // MARVIS_QIMEI36_ONLINE=0：完全不联网（单元测试里关掉，否则没有本地指纹的机器
  // 每次跑 loader 测试都会真的请求 snowflake 并多算一次 fetch；不想让插件访问
  // snowflake.qq.com 的用户也可以直接关）
  if (process.env.MARVIS_QIMEI36_ONLINE === "0") return ""
  // uskeyOf 在每条上游请求的热路径上：失败后 5 分钟内不再联网，否则每次请求都要
  // 等满 8s 超时（snowflake.qq.com 在境外 / 受限网络常不可达）。
  const last = failedAt.get(id)
  if (last && Date.now() - last < RETRY_MS) return ""
  if (inflight.has(id)) return inflight.get(id) // 并发请求共用一次申请
  const p = requestQimei36(openid, guid).finally(() => inflight.delete(id))
  inflight.set(id, p)
  return p
}

async function requestQimei36(openid, guid) {
  const g = String(guid ?? "").trim()
  const id = g ? "guid:" + g.toLowerCase() : String(openid || "")
  try {
    // ⚠ MAC 与 guid 一一对应：换设备就换 MAC（不复用别的设备的 qimei36）
    const mac = g ? macForGuid(g) : macForOpenid(String(openid || ""))
    // ⚠ 注册时上报的 guid 必须与请求头 Ual-Access-Guid **逐字一致**
    const r = await generateQimeiImpl(mac, qimeiConfig(), g ? { guid: g } : {})
    const q = String(r?.qimei36 || "").trim()
    if (!QIMEI36_RE.test(q)) {
      failedAt.set(id, Date.now())
      return ""
    }
    loadCache()[id] = { mac, ...(g ? { guid: g } : {}), qimei36: q, at: Date.now() }
    saveCache()
    failedAt.delete(id)
    return q
  } catch {
    failedAt.set(id, Date.now())
    return ""
  }
}

/**
 * 清空内存里的缓存与失败退避 / inflight 记录（测试用；磁盘文件由 MARVIS_QIMEI36_FILE 隔离）。
 * 注意：磁盘缓存文件不会被删，下一次 `qimei36OnlineSync` 仍会读它。
 */
export function resetQimeiOnlineCache() {
  cache = null
  failedAt.clear()
  inflight.clear()
}
