// 在线 qimei36 兜底会真的联网申请：测试里关掉，否则没有本地设备指纹的机器（CI /
// 没装 Marvis 客户端）每个 loader 用例都会多算一次 fetch，断言全红。
process.env.MARVIS_QIMEI36_ONLINE = "0"

import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const dir = mkdtempSync(join(tmpdir(), "mv-loader-test-"))
const file = join(dir, "state.json")
process.env.MARVIS_COOLDOWN_FILE = file
delete process.env.MARVIS_COOLDOWN_DISABLE
const { loaderHook } = await import("../src/hooks/loader.mjs")
const { refreshHook } = await import("../src/hooks/refresh.mjs")
const { deviceKey, noteAccountAuth, noteDeviceRisk } = await import("../src/marvis/cooldown.mjs")
const guid = "0".repeat(32)
const key = deviceKey(guid)
const state = () => JSON.parse(readFileSync(file, "utf8"))
const original = globalThis.fetch
test.beforeEach(() => writeFileSync(file, "{}"))
test.afterEach(() => { globalThis.fetch = original })
test.after(() => rmSync(dir, { recursive: true, force: true }))

async function chat(access = "old-session", fields = {}, stream = false) {
  const loader = await loaderHook({})(async () => ({
    access, metadata: { openid: "offline-user", guid, loginType: "1" }, ...fields,
  }))
  return loader.fetch("https://example.invalid/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({
      model: "deepseek-v4-1-flash-261017", stream, messages: [{ role: "user", content: "ok" }],
    }),
  })
}

test("可续期的 OAuth 401 交给 Magpie，续期未换 access 仍可立即恢复", async () => {
  const auth = {
    type: "oauth", access: "offline", refresh: "refresh", expires: Date.now() + 3600000,
    metadata: { openid: "offline-user", guid, loginType: "1" },
  }
  let calls = 0
  globalThis.fetch = async (url) => {
    if (url.includes("marvis_refresh_token")) {
      return Response.json({ code: 0, user_info: { access_token: "offline", expires_in: 7200 } })
    }
    if (url.includes("marvis_get_user_info")) return Response.json({ ret: -1 })
    calls++
    if (calls === 2) return Response.json({ choices: [] })
    return new Response('{"code":4100403}', { status: 401 })
  }
  const first = await chat(auth.access, auth)
  assert.equal(first.status, 401)
  assert.equal(first.headers.get("X-Magpie-Sign-In"), null)
  // Magpie staleAccess 把 expires 设为 1，下一次 options() 先执行 refresh。
  const renewed = await refreshHook()({ ...auth, expires: 1 })
  const fresh = { ...auth, ...renewed }
  assert.equal((await chat(auth.access, fresh)).status, 200)
  const denied = await chat(auth.access, fresh)
  assert.equal(denied.status, 401)
  assert.equal(denied.headers.get("X-Magpie-Sign-In"), "expired")
  assert.equal((await chat(auth.access, fresh)).status, 401)
  assert.equal(calls, 3)
})

test("同一主路由的 JSON、SSE 回包各自保留正确的格式", async () => {
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body)
    assert.equal(body.model, "main-auto")
    return body.stream ? new Response("data: [DONE]\n\n") : Response.json({ choices: [] })
  }
  const json = await chat()
  assert.match(json.headers.get("content-type"), /application\/json/)
  assert.deepEqual(await json.json(), { choices: [] })
  const sse = await chat("old-session", {}, true)
  assert.match(sse.headers.get("content-type"), /text\/event-stream/)
  assert.equal(await sse.text(), "data: [DONE]\n\n")
})

test("401 只跳过已失效的会话，重新登录可立刻请求", async () => {
  let calls = 0
  globalThis.fetch = async () => ++calls === 1
    ? new Response('{"code":4100403}', { status: 401 })
    : new Response("data: OK\n\n")
  assert.equal((await chat()).status, 401)
  assert.equal((await chat()).status, 401)
  assert.equal(calls, 1)
  assert.ok(!readFileSync(file, "utf8").includes("old-session"))
  assert.equal((await chat("fresh-session")).status, 200)
  assert.equal(calls, 2)
})

test("退避刚到期时其他账号的 401 不会清空退避轮次", () => {
  const ms = noteDeviceRisk(guid)
  const previous = state()
  previous[key].until = Date.now() - 1
  writeFileSync(file, JSON.stringify(previous))
  noteAccountAuth("marvis", "other")
  assert.equal(noteDeviceRisk(guid), 2 * ms)
})

test("明确的 4100404 优先于 HTTP 401，同设备新会话也暂停", async () => {
  let calls = 0
  globalThis.fetch = async () => {
    calls++
    return new Response('{"code":4100404}', { status: 401 })
  }
  const first = await chat()
  assert.equal(first.status, 503)
  const { error } = await first.json()
  assert.match(error.message, /HTTP 401/)
  assert.match(error.message, /chat\/completions.*main-auto/)
  assert.doesNotMatch(error.message, /offline-user|example\.invalid|old-session/)
  assert.ok(Number(first.headers.get("Retry-After")) > 0)
  assert.equal(first.headers.get("X-Magpie-Sign-In"), null)
  assert.equal((await (await chat("fresh-session")).json()).error.code, "device_cooling")
  assert.equal(calls, 1)
})

test("4100406 非法请求不重试、不触发设备冷却或账号失效，后续正常请求可立即发出", async () => {
  let calls = 0
  globalThis.fetch = async () => {
    calls++
    return calls === 1
      ? new Response('{"code":4100406,"msg":"非法请求"}', { status: 403 })
      : new Response("data: OK\n\n")
  }
  const first = await chat()
  assert.equal(first.status, 400)
  assert.equal((await first.json()).error.code, "upstream_request_rejected")
  assert.equal(calls, 1, "4100406 不在插件内重发")
  const second = await chat()
  assert.equal(second.status, 200)
  assert.equal(calls, 2, "4100406 不写入冷却，下一次请求正常出网")
})

test("后续响应出现 4100404 必须停止并记录，不能丢失分类", async () => {
  let calls = 0
  globalThis.fetch = async () => new Response(++calls === 1
    ? '{"code":4100406,"msg":"非法请求"}'
    : '{"code":4100404,"type":"permission_error"}', { status: 403 })
  // 4100406 不再触发重试，直接改由下一次独立请求打到 4100404
  const first = await chat()
  assert.equal(first.status, 400)
  const second = await chat()
  assert.equal((await second.json()).error.code, "risk_blocked")
  assert.equal((await chat()).status, 503)
  assert.equal(calls, 2)
})

test("后续响应出现 401 也会标记该会话失效（4100406 本身不误标失效）", async () => {
  let calls = 0
  globalThis.fetch = async () => ++calls === 1
    ? new Response('{"msg":"非法请求"}', { status: 403 })
    : new Response('{"code":4100403}', { status: 401 })
  const first = await chat()
  assert.equal(first.status, 400)
  assert.equal(first.headers.get("X-Magpie-Sign-In"), null, "4100406 不能误标登录失效")
  const second = await chat()
  assert.equal(second.headers.get("X-Magpie-Sign-In"), "expired")
  assert.equal((await chat()).status, 401)
  assert.equal(calls, 2)
})

test("已在途的成功响应不会清掉并发请求触发的冷却，到期后成功才清除记录", async () => {
  globalThis.fetch = async () => {
    noteDeviceRisk(guid)
    return new Response("data: OK\n\n")
  }
  assert.equal((await chat()).status, 200)
  assert.equal((await chat()).status, 503)
  const previous = state()
  previous[key].until = Date.now() - 1
  writeFileSync(file, JSON.stringify(previous))
  globalThis.fetch = async () => new Response("data: OK\n\n")
  assert.equal((await chat()).status, 200)
  assert.equal(state()[key], undefined)
})
