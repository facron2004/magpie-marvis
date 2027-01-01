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
// 这里提供：
//   · clientDeviceGuid() —— 官方客户端那台设备的 guid（注册表 svid）
//   · virtualDeviceGuid() —— 反代自持的虚拟设备 guid（按 openid 确定性派生，重启不变）
//   · effectiveGuid()     —— 这个账号实际该用哪个 guid

import { createHash } from "node:crypto"
import { execFileSync } from "node:child_process"

/**
 * 官方客户端的设备 guid（注册表 HKCU\SOFTWARE\Tencent\Marvis\Env\svid）。
 *
 * ⚠ 拿不到就返回空串 —— **不能**用派生兜底：派生值会被误当成「某个客户端设备」，
 *   把两台不相干的设备搅在一起。
 * @returns {string} 32 位小写 hex 或空串
 */
let cachedClientGuid

export function clientDeviceGuid() {
  if (cachedClientGuid !== undefined) return cachedClientGuid
  cachedClientGuid = readClientDeviceGuid()
  return cachedClientGuid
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
