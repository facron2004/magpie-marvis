// 冷却是防风控的生产特性；单元测试里关掉，避免用例之间互相污染。
process.env.MARVIS_COOLDOWN_DISABLE = "1"
// tests/desktop-login-state.test.mjs —— 从本机客户端内存里抠登录态
//
// 2026-12-17 实测：客户端把 cookie 字段顺序换了 —— accesstoken 排在 openid **前面**，
// 中间还夹着 marvis_id；旧正则写死「openid 紧跟 accesstoken」，于是「从本机导入」
// 明明扫到了内存却报「没有登录态」。另外换账号后新旧两个登录态会同时留在内存里。

import test from "node:test"
import assert from "node:assert/strict"

import { parseLoginState } from "../src/marvis/desktop.mjs"

const CUR = "0123456789ABCDEF0123456789ABCDEF"
const OLD = "FEDCBA9876543210FEDCBA9876543210"

const NEW_ORDER =
  "platform_type=2; system_version=10.0.26200; is_locked=; appid=1903794758; scope=; " +
  `accesstoken=mv_cur; marvis_id=${CUR}; openid=${CUR}; refreshtoken=ref_cur; logintype=QC; ` +
  "nickname=%E9%98%BF%E6%98%8E; head_img_url=http://thirdqq.qlogo.cn/ek_qqapp/abc; token_expire_time=1800086411"
const OLD_ORDER = `openid=${OLD}; accesstoken=mv_old; refreshtoken=ref_old; logintype=QC`

test("新顺序（accesstoken 在 openid 前面）读得出来", () => {
  const acct = parseLoginState(NEW_ORDER)
  assert.equal(acct.openid, CUR)
  assert.equal(acct.accessToken, "mv_cur")
  assert.equal(acct.refreshToken, "ref_cur")
  assert.equal(acct.loginType, "1")
  assert.equal(acct.expiresAt, 1800086411 * 1000)
})

test("旧顺序（openid 紧跟 accesstoken）仍然兼容", () => {
  const acct = parseLoginState(OLD_ORDER)
  assert.equal(acct.openid, OLD)
  assert.equal(acct.accessToken, "mv_old")
  assert.equal(acct.refreshToken, "ref_old")
})

test("两个账号同时在内存里：取出现次数多的那个，且不把两串 cookie 拼在一起", () => {
  const acct = parseLoginState(`${OLD_ORDER}; ${NEW_ORDER}; ${NEW_ORDER}`)
  assert.equal(acct.openid, CUR)
  assert.equal(acct.accessToken, "mv_cur")
  assert.equal(acct.refreshToken, "ref_cur")
})

test("微信登录态按 2 小时兜底，不共用 QQ 的 30 天", () => {
  const acct = parseLoginState(`openid=${CUR}; accesstoken=mv_wx; refreshtoken=ref_wx; logintype=WX`)
  assert.equal(acct.loginType, "2")
  assert.ok(acct.expiresAt - Date.now() <= 2 * 60 * 60_000 + 1000)
})

test("形态 2（JSON）仍然兼容", () => {
  const acct = parseLoginState(`{"openid":"${CUR}","accessToken":"mv_json","refreshToken":"ref_json"}`)
  assert.equal(acct.openid, CUR)
  assert.equal(acct.accessToken, "mv_json")
  assert.equal(acct.refreshToken, "ref_json")
})

test("没有登录态 → null", () => {
  assert.equal(parseLoginState(""), null)
  assert.equal(parseLoginState("accesstoken=mv_x; nickname=x"), null)
})
