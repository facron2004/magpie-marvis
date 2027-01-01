// tests/desktop-import.test.mjs —— Windows「从本机 Marvis 导入」的内存形状锁
//
// Marvis 1.60.38.x 把登录态拆成 `key" value`（键后是引号+空格，没有冒号），
// openid 键叫 `login_openid`；旧扫描器只找 `openid=…;` + `accesstoken=…;` 的整串，
// 于是「从本机导入」在新客户端上永远报「读到了进程但里面没有登录态」。
//
// 写死的事实（改了就会被拦住）：
//   ① 新形状 `login_openid" <hex>` + `"accessToken":"…"` 能解出账号三件套
//   ② token 仍绑定内存里那份 guid（32 位 svid），不能被注册表派生值替换
//   ③ 登录方式从 login_type/logintype 的 QC/WX 推，WX → "2"，其它 → "1"
//   ④ 到期时间取内存里的 expireTime 秒（×1000），取不到按登录方式兜底
//   ⑤ 旧的两种形状（cookie 串 / JSON 串）仍然读，不回归

import test from "node:test"
import assert from "node:assert/strict"

import { parseLoginState } from "../src/marvis/desktop.mjs"

const OPENID = "0123456789ABCDEF0123456789ABCDEF" // 32 位十六进制占位，非真实账号
const TOKEN = "mv_FAKEtokenForShapeTest000000000" // 形状占位，非真实 token
const REFRESH = "AABBCCDDEEFF00112233445566778899" // 形状占位（纯 hex），非真实 refresh
const GUID = "00112233445566778899aabbccddeeff" // 32 位 svid 占位，非真实设备

/** 1.60.38.x 真实内存片段的近似形状 */
function newShape({ loginType = "QC", expire = "1799919743", guid = GUID } = {}) {
  return [
    "version=10.0.19045; logintype=; openid=; refreshtoken=; scope=",
    `x 184000; is_locked=; accesstoken=${TOKEN}; refreshtoken=${REFRESH}`,
    `loginType":"Marvis","accessToken":"${TOKEN}","refreshToken":"${REFRESH}","guid":"${guid}","expireTime":${expire}`,
    `30001301841d" login_openid" ${OPENID}" login_type" ${loginType}" event_type" web`,
  ].join("\n")
}

test("1.60.38.x 新形状：解出 openid / token / guid，不落回注册表 guid", () => {
  const acct = parseLoginState(newShape())
  assert.ok(acct, "新形状必须能解析")
  assert.equal(acct.openid, OPENID)
  assert.equal(acct.accessToken, TOKEN)
  assert.equal(acct.refreshToken, REFRESH)
  assert.equal(acct.guid, GUID, "guid 必须取内存里那份，不能被派生值替换")
  assert.equal(acct.loginType, "1")
  assert.equal(acct.expiresAt, 1799919743000)
})

test("微信登录：login_type=WX 推成 2；WXAPP 也算微信", () => {
  for (const lt of ["WX", "WXAPP"]) {
    const acct = parseLoginState(newShape({ loginType: lt }))
    assert.equal(acct.loginType, "2", `${lt} 必须算微信`)
  }
})

test("没有 expireTime 时按登录方式兜底（QQ 30 天 / 微信 2 小时）", () => {
  const qq = parseLoginState(newShape({ expire: "" }))
  const wx = parseLoginState(newShape({ loginType: "WX", expire: "" }))
  const now = Date.now()
  assert.ok(qq.expiresAt > now + 20 * 24 * 3600 * 1000)
  assert.ok(wx.expiresAt < now + 3 * 3600 * 1000)
})

test("旧形状仍然读：cookie 整串", () => {
  const text = `openid=${OPENID}; accesstoken=${TOKEN}; refreshtoken=${REFRESH}; logintype=QC; access_token_expire_time=1799919743; guid=${GUID}`
  const acct = parseLoginState(text)
  assert.ok(acct)
  assert.equal(acct.openid, OPENID)
  assert.equal(acct.accessToken, TOKEN)
  assert.equal(acct.guid, GUID)
})

test("旧形状仍然读：JSON 串", () => {
  const text = `"openid":"${OPENID}","accessToken":"${TOKEN}","refreshToken":"${REFRESH}"`
  const acct = parseLoginState(text)
  assert.ok(acct)
  assert.equal(acct.openid, OPENID)
  assert.equal(acct.accessToken, TOKEN)
})
