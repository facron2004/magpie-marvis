// 虚拟设备 —— 反代自持的「设备身份」
//
// 上游按「guid + qimei36」这一对认设备：
//   · 请求头 `Ual-Access-Guid` / `X-Device-GUID` / ext.guid 三处都带 guid；
//   · qimei36 是**这台设备**注册出来的（官方 Beacon SDK 注册时上报的是本机 svid）。
// 两边必须是同一台设备注册出来的同一对，否则上游判设备指纹异常 → 403 4100404。
//
// 2027-01-01 实测（同一台机器，官方客户端 vs 反代）：
//   官方客户端：guid=cf49098e… + qimei36=83a4386b… → 干净，没有任何风控记录
//   反代：      guid=cf49098e… + qimei36=f19cdef2…（另一台虚拟设备）→ 4100404
//   ⇒ **不是客户端那台设备被封了**，而是 guid 与 qimei36 压根不是同一台设备。
//
// 2027-01-02 进一步实测：**虚拟设备对本身（按 guid 在线注册出来的 qimei36）也会被
//   4100404 拒绝**；只有官方客户端真机设备（svid + 客户端 qimei36）才被接受。
//   ⇒ 登录流程（见 hooks/methods.mjs / login.mjs）优先用本机客户端真机设备；
//     拿不到客户端设备时才退到虚拟设备，并在登录时注册配对 + 做可用性校验。
//
// 多账号提醒：同一台官方客户端设备只有一个有效登录态。插件登录也共用这台设备时，
//   同一账号重新登录通常只是续期；**不同账号**在同一设备上登录会互相顶掉（旧号 401），
//   官方客户端自己的登录也可能把插件会话顶掉（临时换取 token 后由插件持有）。
//
// 这里提供：
//   · clientDeviceGuid() —— 官方客户端那台设备的 guid（注册表 svid）
//   · virtualDeviceGuid() —— 反代自持的虚拟设备 guid（按 openid 确定性派生，重启不变）
//   · effectiveGuid()     —— 这个账号实际该用哪个 guid
//   · clientDeviceDisabled() —— 是否被显式关闭了「优先用客户端真机设备」

import { createHash } from "node:crypto"
import { execFileSync } from "node:child_process"

/**
 * 环境变量（测试 / 运维 / 兜底）：
 *   · `MARVIS_CLIENT_DEVICE=0|off|none` —— 禁用客户端真机设备检测，强制走虚拟设备；
 *   · `MARVIS_CLIENT_GUID=<32 位 hex>` —— 覆盖客户端设备 guid（需配合 `MARVIS_QIMEI36`，
 *     仅用于测试 / 特殊部署；不会去读真实客户端的指纹，避免把真机 qimei 配到假 guid 上）。
 * 未设置时走自动探测（Windows 注册表 `HKCU\SOFTWARE\Tencent\Marvis\Env\svid`）。
 */
const DISABLED_RX = /^(?:0|off|none|false|no|disabled?)$/i

export function clientDeviceDisabled() {
  return DISABLED_RX.test(String(process.env.MARVIS_CLIENT_DEVICE ?? "").trim())
}

/** 显式覆盖的客户端 guid；没设置返回 undefined；非法 / 被禁用返回空串 */
function overriddenClientGuid() {
  if (clientDeviceDisabled()) return ""
  const raw = String(process.env.MARVIS_CLIENT_GUID ?? "").trim().toLowerCase()
  if (!raw) return undefined
  return /^[0-9a-f]{32}$/.test(raw) ? raw : ""
}

/**
 * 官方客户端的设备 guid（注册表 HKCU\SOFTWARE\Tencent\Marvis\Env\svid）。
 *
 * ⚠ 拿不到就返回空串 —— **不能**用派生兜底：派生值会被误当成「某个客户端设备」，
 *   把两台不相干的设备搅在一起。
 * @returns {string} 32 位小写 hex 或空串
 */
let cachedClientGuid

export function clientDeviceGuid() {
  const override = overriddenClientGuid()
  if (override !== undefined) return override
  if (cachedClientGuid !== undefined) return cachedClientGuid
  cachedClientGuid = readClientDeviceGuid()
  return cachedClientGuid
}

/** 清空客户端 guid 探测缓存（测试用；环境变量覆盖每次都会重新读，不受缓存影响）。 */
export function resetClientDeviceCache() {
  cachedClientGuid = undefined
}

function readClientDeviceGuid() {
  try {
    const out = execFileSync(
      "reg",
      ["query", String.raw`HKCU\SOFTWARE\Tencent\Marvis\Env`, "/v", "svid"],
      { encoding: "utf8", windowsHide: true, timeout: 3000 },
    )
    const m = /svid\s+REG_SZ\s+([0-9a-fA-F]{32})/.exec(out)
    return m ? m[1].toLowerCase() : ""
  } catch {
    return ""
  }
}

/**
 * 反代自持的虚拟设备 guid（按 openid 确定性派生）。
 *
 * 同一个账号永远得到同一个 guid → 换机器、重启、续期都不影响；
 * 不同账号互不相同 → 多个账号不会互相顶掉登录态（同一设备只保留一个有效登录态）。
 *
 * @param {string} openid
 * @returns {string} 32 位小写 hex
 */
export function virtualDeviceGuid(openid) {
  const id = String(openid ?? "").trim()
  if (!id) return ""
  return createHash("md5").update("marvis-virtual-device:" + id, "utf8").digest("hex")
}

/**
 * 这个账号实际该用的设备 guid。
 *
 * ⚠⚠ **会话的设备不可改**：token 是发给「某台设备」的，换 guid 发请求 → 401 登录态失效
 *   （2027-01-01 实测：客户端的 token 配虚拟设备 guid → 401）。
 *   ⇒ 反代要与客户端解耦，只能靠**用插件自己的虚拟设备重新登录**（拿到绑定虚拟设备的 token），
 *   不能靠改写已有账号的 guid。
 *
 * · 有 guid → 原样用（会话绑在哪台设备就发哪台）
 * · 没有 guid → 用虚拟设备（按 openid 派生）
 *
 * @param {{ openid?: string, guid?: string }} meta
 * @returns {string}
 */
export function effectiveGuid(meta = {}) {
  const openid = String(meta.openid ?? "").trim()
  const guid = String(meta.guid ?? "").trim().toLowerCase()
  if (guid) return guid
  return virtualDeviceGuid(openid)
}
