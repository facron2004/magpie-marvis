// 在线 qimei36 兜底会真的联网申请：测试里关掉，否则没有本地设备指纹的机器（CI /
// 没装 Marvis 客户端）每个 loader 用例都会多算一次 fetch，断言全红。
process.env.MARVIS_QIMEI36_ONLINE = "0"
// tests/upstream-override.test.mjs —— 可选 OpenAI-compatible 上游配置
//
// 默认不设 MARVIS_UPSTREAM_* 时，所有请求仍走官方 BASE_V1。
// 设了之后只换 base/可选的鉴权与账号头，不改变模型归一、流式透传和错误分流。

import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

process.env.MARVIS_COOLDOWN_FILE ||= join(tmpdir(), `magpie-marvis-upstream-test-${process.pid}.json`)
process.env.MARVIS_COOLDOWN_DISABLE = "1"
process.env.MARVIS_QIMEI36 ||= "0123456789abcdef0123456789abcdef0123"

const { loaderHook } = await import("../src/hooks/loader.mjs")
const { BASE_V1, providerModels, upstreamSettings } = await import("../src/context.mjs")
const { configHook } = await import("../src/hooks/config.mjs")
const { deviceCooldownRemainingMs, noteDeviceRisk, resetCooldownState } = await import(
  "../src/marvis/cooldown.mjs"
)

const AUTH = Object.freeze({
  access: "mv_test_upstream_override",
  uid: "0123456789abcdef0123456789abcdef",
  metadata: {
    openid: "fedcba9876543210fedcba9876543210",
    guid: "0".repeat(32),
    loginType: "1",
  },
})

const UPSTREAM_ENV = [
  "MARVIS_UPSTREAM_BASE_URL",
  "MARVIS_UPSTREAM_API_KEY",
  "MARVIS_UPSTREAM_MODEL",
  "MARVIS_UPSTREAM_ACCOUNT_HEADER",
  "MARVIS_UPSTREAM_ACCOUNT_FIELD",
]

async function withUpstreamEnv(values, fn) {
  const previous = Object.fromEntries(UPSTREAM_ENV.map((key) => [key, process.env[key]]))
  try {
    for (const key of UPSTREAM_ENV) {
      if (values[key] === undefined) delete process.env[key]
      else process.env[key] = values[key]
    }
    return await fn()
  } finally {
    for (const key of UPSTREAM_ENV) {
      if (previous[key] === undefined) delete process.env[key]
      else process.env[key] = previous[key]
    }
  }
}

function stubFetch(handler) {
  const calls = []
  const real = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    calls.push({ url: typeof input === "string" ? input : String(input), init: init ?? {} })
    return handler(input, init ?? {})
  }
  return {
    calls,
    restore: () => {
      globalThis.fetch = real
    },
  }
}

function chatRequest(model = "deepseek-v4-1-flash-261017", stream = false) {
  return {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model,
      stream,
      messages: [{ role: "user", content: "ping" }],
    }),
  }
}

function okResponse() {
  return new Response(
    JSON.stringify({
      id: "chatcmpl-test",
      object: "chat.completion",
      choices: [{ index: 0, message: { role: "assistant", content: "pong" }, finish_reason: "stop" }],
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  )
}

test("默认配置完全不变：官方 BASE_V1、模型目录、config 与 loader 一致", async () => {
  await withUpstreamEnv({}, async () => {
    const settings = upstreamSettings()
    assert.deepEqual(settings, {
      enabled: false,
      baseURL: BASE_V1,
      apiKey: "",
      model: "",
      accountHeader: "",
      accountField: "",
    })

    const models = providerModels()
    assert.equal(Object.values(models)[0].api.url, BASE_V1)

    const cfg = {}
    await configHook()(cfg)
    assert.equal(cfg.provider.marvis.api, BASE_V1)

    const loader = await loaderHook({})(async () => AUTH)
    assert.equal(loader.baseURL, BASE_V1)
  })
})

test("自定义上游：只换 base，转发账号头、Bearer 与模型覆盖，默认模型归一仍生效", async () => {
  await withUpstreamEnv(
    {
      MARVIS_UPSTREAM_BASE_URL: "http://127.0.0.1:18080/v1/",
      MARVIS_UPSTREAM_API_KEY: "unit-test-upstream-key",
      MARVIS_UPSTREAM_MODEL: "custom-model",
      MARVIS_UPSTREAM_ACCOUNT_HEADER: "_marvis_openid",
      MARVIS_UPSTREAM_ACCOUNT_FIELD: "_marvis_openid",
    },
    async () => {
      const settings = upstreamSettings()
      assert.equal(settings.enabled, true)
      assert.equal(settings.baseURL, "http://127.0.0.1:18080/v1")
      assert.equal(settings.model, "custom-model")
      assert.equal(settings.accountHeader, "_marvis_openid")
      assert.equal(settings.accountField, "_marvis_openid")

      const models = providerModels()
      assert.equal(Object.values(models)[0].api.url, "http://127.0.0.1:18080/v1")

      const cfg = { provider: { marvis: { api: "https://old.example/v1" } } }
      await configHook()(cfg)
      assert.equal(cfg.provider.marvis.api, "http://127.0.0.1:18080/v1")

      const stub = stubFetch(() => okResponse())
      try {
        const loader = await loaderHook({})(async () => AUTH)
        assert.equal(loader.baseURL, "http://127.0.0.1:18080/v1")
        const init = chatRequest()
        init.headers = {
          ...init.headers,
          "Ual-Access-Openid": "leaked-openid",
          "Ual-Access-Access-Token": "leaked-token",
          "Ual-Access-MarvisExt": "leaked-uskey",
          "Marvis-Scene": "agent_chat",
          "X-Device-GUID": "leaked-guid",
          "x-custom": "kept",
        }
        const res = await loader.fetch(`${BASE_V1}/chat/completions`, init)
        assert.equal(res.status, 200)
        assert.equal(stub.calls.length, 1)
        const call = stub.calls[0]
        assert.equal(call.url, "http://127.0.0.1:18080/v1/chat/completions")
        assert.equal(call.init.headers.Authorization, "Bearer unit-test-upstream-key")
        assert.equal(call.init.headers["_marvis_openid"], AUTH.metadata.openid)
        assert.equal(call.init.headers["x-custom"], "kept")
        const leaked = Object.keys(call.init.headers).filter(
          (key) => /^(ual-access-|marvis-)/i.test(key) || key.toLowerCase() === "x-device-guid",
        )
        assert.deepEqual(leaked, [], "自定义上游不得收到 Marvis 专用头 / access token / uskey")
        const body = JSON.parse(call.init.body)
        assert.equal(body.model, "custom-model")
        assert.equal(body._marvis_openid, AUTH.metadata.openid)
        assert.equal(body.messages[0].content, "ping")
      } finally {
        stub.restore()
      }
    },
  )
})

test("自定义上游：/responses 保留端点后缀和查询串，/models 不被改写", async () => {
  await withUpstreamEnv({ MARVIS_UPSTREAM_BASE_URL: "http://127.0.0.1:18080/v1" }, async () => {
    const stub = stubFetch(() => okResponse())
    try {
      const loader = await loaderHook({})(async () => AUTH)
      await loader.fetch(`${BASE_V1}/responses?trace=1`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "auto", input: "ping" }),
      })
      assert.equal(stub.calls[0].url, "http://127.0.0.1:18080/v1/responses?trace=1")

      await loader.fetch(`${BASE_V1}/models`)
      assert.equal(stub.calls[1].url, `${BASE_V1}/models`)
    } finally {
      stub.restore()
    }
  })
})

test("自定义上游不依赖本地 uskey 出票，也不发送任何 Marvis 专用头", async () => {
  await withUpstreamEnv(
    {
      MARVIS_UPSTREAM_BASE_URL: "http://127.0.0.1:18080/v1",
      MARVIS_UPSTREAM_ACCOUNT_FIELD: "_marvis_openid",
    },
    async () => {
      const previous = {
        qimei: process.env.MARVIS_QIMEI36,
        local: process.env.MARVIS_USKEY_LOCAL,
        random: process.env.MARVIS_ALLOW_RANDOM_USKEY,
      }
      process.env.MARVIS_QIMEI36 = ""
      process.env.MARVIS_USKEY_LOCAL = "0"
      process.env.MARVIS_ALLOW_RANDOM_USKEY = "0"
      const stub = stubFetch(() => okResponse())
      try {
        const loader = await loaderHook({})(async () => AUTH)
        const res = await loader.fetch(`${BASE_V1}/chat/completions`, chatRequest())
        assert.equal(res.status, 200)
        const call = stub.calls[0]
        assert.equal(JSON.parse(call.init.body)._marvis_openid, AUTH.metadata.openid)
        assert.equal(Object.keys(call.init.headers).some((key) => /^(ual-access-|marvis-)/i.test(key)), false)
      } finally {
        stub.restore()
        for (const [key, value] of [
          ["MARVIS_QIMEI36", previous.qimei],
          ["MARVIS_USKEY_LOCAL", previous.local],
          ["MARVIS_ALLOW_RANDOM_USKEY", previous.random],
        ]) {
          if (value === undefined) delete process.env[key]
          else process.env[key] = value
        }
      }
    },
  )
})

test("未启用自定义上游时，账号字段注入配置不会改变官方请求体", async () => {
  await withUpstreamEnv({ MARVIS_UPSTREAM_ACCOUNT_FIELD: "_marvis_openid" }, async () => {
    const stub = stubFetch(() => okResponse())
    try {
      const loader = await loaderHook({})(async () => AUTH)
      await loader.fetch(`${BASE_V1}/chat/completions`, chatRequest("main-auto"))
      const call = stub.calls[0]
      assert.equal(JSON.parse(call.init.body)._marvis_openid, undefined)
      assert.equal(call.init.headers["Ual-Access-Openid"], AUTH.metadata.openid)
    } finally {
      stub.restore()
    }
  })
})

test("自定义上游完全隔离共享 Marvis 冷却：不读取、不清除、4100404 也不写入", async () => {
  await withUpstreamEnv(
    {
      MARVIS_UPSTREAM_BASE_URL: "http://127.0.0.1:18080/v1",
      MARVIS_UPSTREAM_ACCOUNT_FIELD: "_marvis_openid",
    },
    async () => {
      process.env.MARVIS_COOLDOWN_DISABLE = "0"
      resetCooldownState()
      const riskMs = noteDeviceRisk(AUTH.metadata.guid)
      assert.ok(riskMs > 0)
      const before = JSON.parse(readFileSync(process.env.MARVIS_COOLDOWN_FILE, "utf8"))
      const beforeKey = Object.keys(before).find((key) => key.startsWith("device:"))
      assert.ok(beforeKey, "测试前应有一份设备冷却")
      const roundsBefore = before[beforeKey].rounds
      const untilBefore = before[beforeKey].until

      let response = okResponse()
      const stub = stubFetch(() => response)
      try {
        const loader = await loaderHook({})(async () => AUTH)
        const success = await loader.fetch(`${BASE_V1}/chat/completions`, chatRequest())
        assert.equal(success.status, 200, "自定义上游不应被官方设备冷却挡住")
        assert.ok(deviceCooldownRemainingMs(AUTH.metadata.guid) > 0, "成功响应不应清除官方冷却")

        response = new Response(JSON.stringify({ code: 4100404, msg: "风控拦截" }), {
          status: 403,
          headers: { "content-type": "application/json" },
        })
        const blocked = await loader.fetch(`${BASE_V1}/chat/completions`, chatRequest())
        assert.equal(blocked.status, 503)
        const after = JSON.parse(readFileSync(process.env.MARVIS_COOLDOWN_FILE, "utf8"))
        assert.equal(after[beforeKey].rounds, roundsBefore, "自定义上游 4100404 不应增加官方冷却轮次")
        assert.equal(after[beforeKey].until, untilBefore, "自定义上游 4100404 不应延长官方冷却")
      } finally {
        stub.restore()
        resetCooldownState()
        process.env.MARVIS_COOLDOWN_DISABLE = "1"
      }
    },
  )
})

test("非法配置回退默认值，且账号头不能覆盖 Authorization", async () => {
  await withUpstreamEnv(
    {
      MARVIS_UPSTREAM_BASE_URL: "file:///tmp/not-http",
      MARVIS_UPSTREAM_API_KEY: "bad\nkey",
      MARVIS_UPSTREAM_ACCOUNT_HEADER: "Authorization",
      MARVIS_UPSTREAM_ACCOUNT_FIELD: "constructor",
      MARVIS_UPSTREAM_MODEL: "bad\nmodel",
    },
    async () => {
      const settings = upstreamSettings()
      assert.equal(settings.enabled, false)
      assert.equal(settings.baseURL, BASE_V1)
      assert.equal(settings.apiKey, "")
      assert.equal(settings.accountHeader, "")
      assert.equal(settings.accountField, "")
      assert.equal(settings.model, "")
    },
  )
})

test("账号字段不能覆盖 OpenAI 核心请求字段，非法值安全回退为不注入", async () => {
  for (const field of [
    "model",
    "messages",
    "input",
    "stream",
    "tools",
    "tool_choice",
    "temperature",
    "max_tokens",
    "max_output_tokens",
    "__proto__",
  ]) {
    await withUpstreamEnv({ MARVIS_UPSTREAM_ACCOUNT_FIELD: field }, async () => {
      assert.equal(upstreamSettings().accountField, "", `字段 ${field} 必须被拒绝`)
    })
  }

  await withUpstreamEnv(
    { MARVIS_UPSTREAM_BASE_URL: "http://127.0.0.1:18080/v1", MARVIS_UPSTREAM_ACCOUNT_FIELD: "messages" },
    async () => {
      const stub = stubFetch(() => okResponse())
      try {
        const loader = await loaderHook({})(async () => AUTH)
        const res = await loader.fetch(`${BASE_V1}/chat/completions`, chatRequest())
        assert.equal(res.status, 200)
        const body = JSON.parse(stub.calls[0].init.body)
        assert.equal(body.messages[0].content, "ping")
        assert.equal(body._marvis_openid, undefined)
      } finally {
        stub.restore()
      }
    },
  )
})
