// tests/wx-appid.test.mjs —— 微信 appid 的默认值与覆盖顺序
//
// 0.2.60 把公开客户端 appid 从源码里拿掉之后，GitHub 源安装没有 native/wx-appid，
// authorizeUrl("WX") 会直接抛「未配置微信 appid」（issue #2）。
// 这个值是官方渲染层写死的 OAuth client id，不是密钥，必须能在没有任何本机文件时拼出授权页。
//
// 跑法：node --test tests/wx-appid.test.mjs

import test from "node:test"
import assert from "node:assert/strict"

import { WX_APP_ID } from "../src/context.mjs"
import { authorizeUrl, resolveWxAppId, wxAppId } from "../src/marvis/login.mjs"

const PUBLIC_APP_ID = "wxb650708317d56f88"

test("内置微信 appid 是官方客户端的公开值", () => {
  assert.equal(WX_APP_ID, PUBLIC_APP_ID)
})

test("没有环境变量、没有文件时用内置公开 appid", () => {
  assert.equal(resolveWxAppId({}), PUBLIC_APP_ID)
  assert.equal(resolveWxAppId({ env: "", file: "" }), PUBLIC_APP_ID)
  assert.equal(resolveWxAppId({ env: "   ", file: " \n" }), PUBLIC_APP_ID)
})

test("环境变量优先于文件，文件优先于内置值", () => {
  assert.equal(resolveWxAppId({ env: "wx-from-env", file: "wx-from-file" }), "wx-from-env")
  assert.equal(resolveWxAppId({ env: "", file: "wx-from-file" }), "wx-from-file")
  assert.equal(resolveWxAppId({ env: "  wx-trim  ", file: "wx-from-file" }), "wx-trim")
})

test("默认安装也能拼出微信授权页，且不会抛「未配置」", () => {
  const prev = process.env.MARVIS_WX_APP_ID
  delete process.env.MARVIS_WX_APP_ID
  try {
    const appid = wxAppId()
    assert.ok(appid, "wxAppId() 不能是空串")
    const url = authorizeUrl("WX", "0123456789abcdef0123456789abcdef")
    const u = new URL(url)
    assert.equal(u.origin + u.pathname, "https://open.weixin.qq.com/connect/qrconnect")
    assert.equal(u.searchParams.get("appid"), appid)
    assert.equal(u.searchParams.get("response_type"), "code")
    assert.equal(u.searchParams.get("scope"), "snsapi_login")
    assert.match(u.searchParams.get("redirect_uri") ?? "", /login_type=WX/)
    // 本机若写了 native/wx-appid，用的是那个覆盖值；否则必须是内置公开值。
    if (appid !== PUBLIC_APP_ID) {
      assert.equal(resolveWxAppId({ env: "", file: "" }), PUBLIC_APP_ID)
    } else {
      assert.equal(appid, PUBLIC_APP_ID)
    }
  } finally {
    if (prev === undefined) delete process.env.MARVIS_WX_APP_ID
    else process.env.MARVIS_WX_APP_ID = prev
  }
})
