// tests/model-catalog-support.test.mjs —— 配置合并的展示目录 / 归一化回归锁
//
// 背景：用户配置可能因手工配置或陈旧路由包含 `kimi-k2.5`；该槽位实测上游
// 返回 500，属于 `context.mjs` 的 `isUnavailableModel` 明确判死的**不可用名单**。
//
// 0.2.60（实测）：模型表按实际服务的模型重写；0.2.64 删掉与 external 重复的 official、
// V4 Flash 显示名去掉 volcengine 后缀；0.2.65 恢复 0.2.64 误下架的 external（= 1017），
// 并停用 261017 旧名字（进 denylist），共 7 条；0.2.66 新增 Flash 1214 / H20 后共 9 条：
//   auto / DeepSeek V4.1 Flash 1017（槽位 deepseek-v4.1-flash-external） /
//   DeepSeek V4 Flash（槽位 deepseek-v4-flash-volcengine） / hy4 / hy4-flash /
//   HY-Vision-2.0-instruct / qwen3-vision
// 同时把 400 的旧槽位（claude-sonnet-4-6 / claude-opus-4-6 / gpt-5.4 …）加进 denylist。
//
// 合并策略（0.2.22 起，**不可用 denylist + 其余保留**）：
//   · 删 = 只有 `isUnavailableModel` 判为不可用的条目
//   · 留 = 其余默认表（TABLE）外条目原样保留 —— TABLE 是**对外展示目录**，
//     不是上游可用性全集；`app-auto` 等旧真实槽位上游仍 200，不能误删
//     （见 tests/legacy-model-config.test.mjs）
//   · 归一 = 能落进 TABLE 的（数字下标 `0`…`7` / 槽位名 / 真实显示名 / 旧显示名）仍归一成真实显示名
//
// 硬要求（用户指定，不许妥协）：
//   1. Magpie 的模型**键 / id / name** 必须是真实模型名，绝不能出现内部槽位名 `main-auto`
//   2. `main-auto` 只允许作为上游 `apiId` / `api.id`
//   3. denylist 条目必须被清除，不得静默改成 main-auto 或其他模型
//   4. 旧数组 / 数字下标 / 槽位名 → 真实显示名的兼容不能回归

import test from "node:test"
import assert from "node:assert/strict"

import {
  staticModels,
  providerModels,
  canonicalModelId,
  displayModelId,
  expectedServedModel,
  DISPLAY_BY_SLOT,
  MODEL_ALIASES,
} from "../src/context.mjs"
import { mergeModels } from "../src/hooks/config.mjs"

const defaults = staticModels()
const defaultKeys = Object.keys(defaults).sort()

// 0.2.66 的 9 条默认模型（顺序 = TABLE 顺序；后面带显示名的键发上游用槽位名）
const MODEL_NAMES = [
  "auto",
  "DeepSeek V4.1 Flash 1017",
  "DeepSeek V4 Flash",
  "hy4",
  "hy4-flash",
  "HY-Vision-2.0-instruct",
  "qwen3-vision",
  "DeepSeek V4.1 Flash 1214",
  "DeepSeek V4.1 Flash H20",
]

// ── 1. denylist 条目清除 ─────────────────────────────────────────

test("mergeModels 删除 denylist 中的不可用条目 kimi-k2.5（对象形态）", () => {
  const user = {
    ...defaults,
    "kimi-k2.5": {
      id: "kimi-k2.5",
      name: "kimi-k2.5",
      apiId: "kimi-k2.5",
      limit: { context: 128_000, output: 32_000 },
      tool_call: true,
      reasoning: true,
    },
  }
  const merged = mergeModels(defaults, user)
  assert.equal(merged["kimi-k2.5"], undefined, "失效模型 kimi-k2.5 必须被清除")
  assert.deepEqual(
    Object.keys(merged).filter((k) => /kimi/i.test(k)),
    [],
    "输出里不应残留任何 kimi 条目",
  )
  assert.deepEqual(Object.keys(merged).sort(), defaultKeys, "输出键集合应等于默认表")
})

test("mergeModels 删除数组形态末尾多出来的 denylist 条目", () => {
  // 旧数组带多一条 kimi：denylist 命中，必须丢弃
  const user = [...Object.values(defaults), { id: "kimi-k2.5", name: "kimi-k2.5", apiId: "kimi-k2.5" }]
  const merged = mergeModels(defaults, user)
  assert.equal(merged["kimi-k2.5"], undefined, "数组末尾的 denylist 条目也必须被清除")
  assert.deepEqual(Object.keys(merged).sort(), defaultKeys)
})

test("denylist 条目不会被静默改写成 main-auto 或其他真实模型", () => {
  const user = { "kimi-k2.5": { id: "kimi-k2.5", name: "kimi-k2.5" } }
  const merged = mergeModels(defaults, user)
  // 不能凭空多出一个指向 main-auto 的伪造条目
  assert.equal(Object.keys(merged).includes("kimi-k2.5"), false)
  // main-auto 的真实显示名那条只能是默认自带的，不能被当成 kimi 的替身多出来
  assert.equal(merged["auto"].apiId, "main-auto")
  assert.deepEqual(Object.keys(merged).sort(), defaultKeys)
})

test("0.2.60 denylist：0.2.59 的 3 个 400 槽位（claude/gpt）被清除，旧路由不再指向它们", () => {
  for (const id of ["claude-sonnet-4-6", "claude-opus-4-6", "gpt-5.4", "gpt-5.4-2026-03-05"]) {
    const user = {
      ...defaults,
      [id]: { id, name: id, apiId: id, tool_call: true, reasoning: true, limit: { context: 1_000_000 } },
    }
    const merged = mergeModels(defaults, user)
    assert.equal(merged[id], undefined, `${id} 实测 400 无效模型id，必须被清除`)
    assert.deepEqual(Object.keys(merged).sort(), defaultKeys)
  }
})

test("0.2.65：261017 旧名字条目被清除（用户要求停用），不归一成 main-auto / external 续命", () => {
  for (const id of ["deepseek-v4-1-flash-261017", "deepseek-v4-1-flash-261017-antidowngrade", "deepseek-v4-1-flash-261017 (防降级)"]) {
    const user = {
      ...defaults,
      [id]: { id, name: id, apiId: id, tool_call: true, reasoning: true, limit: { context: 1_000_000 } },
    }
    const merged = mergeModels(defaults, user)
    assert.equal(merged[id], undefined, `${id} 已停用，必须从配置里清除`)
    // 不能被静默改写成 auto / 1017 条目冒充可用
    assert.equal(merged["auto"].apiId, "main-auto")
    assert.equal(merged["DeepSeek V4.1 Flash 1017"].apiId, "deepseek-v4.1-flash-external")
    assert.deepEqual(Object.keys(merged).sort(), defaultKeys, "合并后仍是默认表，不多不少")
  }
})

test("denylist 之外的手工槽位保留：TABLE 是展示目录，不是可用性全集", () => {
  const user = {
    "app-auto": {
      id: "app-auto",
      name: "app-auto",
      apiId: "app-auto",
      tool_call: true,
      reasoning: true,
      limit: { context: 1_000_000, output: 32_000 },
    },
  }
  const merged = mergeModels(defaults, user)
  assert.ok(merged["app-auto"], "不在 denylist 里的旧真实槽位不能删")
  assert.equal(merged["app-auto"].id, "app-auto", "原条目不能被改名成默认模型")
  assert.equal(merged["app-auto"].name, "app-auto")
  assert.equal(merged["app-auto"].limit.context, 1_000_000)
  // 展示目录本身不因用户配置变大
  assert.deepEqual(Object.keys(defaults).sort(), defaultKeys)
})

// ── 2. 真实显示名 / 槽位归一保留 ──────────────────────────────────

test("真实显示名保留：默认合并后 key、id、name 三者一致且是真实模型名", () => {
  const merged = mergeModels(defaults, {})
  for (const [key, model] of Object.entries(merged)) {
    assert.equal(model.id, key, `id 必须等于真实显示名（${key}）`)
    assert.equal(model.name, key, `name 必须等于真实显示名（${key}）`)
    assert.notEqual(key, "main-auto", "键不能是内部槽位名 main-auto")
    assert.notEqual(model.id, "main-auto", "id 不能是内部槽位名 main-auto")
    assert.notEqual(model.name, "main-auto", "name 不能是内部槽位名 main-auto")
  }
  assert.equal(merged["auto"].apiId, "main-auto", "apiId 才允许是上游槽位名 main-auto")
  assert.deepEqual(Object.keys(merged).sort(), defaultKeys)
  assert.equal(Object.keys(defaults).length, 9, "0.2.66 对外静态目录 9 条")
})

test("旧槽位名 main-auto 归一成真实显示名，apiId 保留 main-auto，用户字段优先", () => {
  const user = {
    "main-auto": {
      id: "main-auto",
      name: "main-auto", // 即使是槽位名，也不能显示到 name
      limit: { context: 2_000_000 },
    },
  }
  const merged = mergeModels(defaults, user)
  assert.equal(merged["main-auto"], undefined, "不能以 main-auto 作为模型键")
  const model = merged["auto"]
  assert.ok(model, "main-auto 必须归一成 auto（现在 main-auto 的显示名）")
  assert.equal(model.id, "auto")
  assert.equal(model.name, "auto", "name 不能显示成槽位名 main-auto")
  assert.equal(model.apiId, "main-auto", "apiId 保留上游槽位名")
  assert.equal(model.limit.context, 2_000_000, "用户改过的 context 必须保留")
  assert.equal(typeof model.limit.output, "number", "用户没改的 output 不能被吃掉")
})

test("用户自定义 name 保留，不会被改回默认显示名", () => {
  const user = {
    auto: { id: "auto", name: "我的自动路由" },
  }
  const merged = mergeModels(defaults, user)
  assert.equal(merged["auto"].name, "我的自动路由")
  assert.equal(merged["auto"].id, "auto")
})

// ── 3. staticModels() / providerModels() 可见面不含 main-auto ─────

test("staticModels() 可见 key/id/name 均不含 main-auto；apiId 可以是 main-auto", () => {
  const models = staticModels()
  for (const [key, model] of Object.entries(models)) {
    assert.notEqual(key, "main-auto")
    assert.notEqual(model.id, "main-auto")
    assert.notEqual(model.name, "main-auto")
  }
  assert.ok(
    Object.values(models).some((m) => m.apiId === "main-auto"),
    "apiId 允许是上游槽位名 main-auto",
  )
})

test("providerModels() 可见 key/id/name 均不含 main-auto；api.id 可以是 main-auto", () => {
  const models = providerModels()
  for (const [key, model] of Object.entries(models)) {
    assert.notEqual(key, "main-auto")
    assert.notEqual(model.id, "main-auto")
    assert.notEqual(model.name, "main-auto")
    assert.equal(model.id, model.name, "对外 id 与 name 都应是真实模型名")
  }
  assert.ok(
    Object.values(models).some((m) => m.api?.id === "main-auto"),
    "api.id 允许是上游槽位名 main-auto",
  )
})

// ── 4. 旧数字映射不回归 ──────────────────────────────────────────

test("旧数字下标对象键归一成真实显示名（旧路由不回归）", () => {
  // 旧版把模型表持久化成 {"0":..,"1":..}，且 id 也是数字
  // ⚠ 不能用 `Object.values(defaults)` 按下标建：旧下标是 0.2.63 的 8 格顺序，
  //   删掉 official 后表内下标已经前移，按下标套会对到错的模型（下标 6 原本是 HY-Vision，现在是 qwen3-vision）
  const user = Object.fromEntries(
    Object.entries(MODEL_ALIASES).map(([index, slot]) => [
      index,
      { ...defaults[DISPLAY_BY_SLOT[slot]], id: index, name: index },
    ]),
  )
  const merged = mergeModels(defaults, user)
  assert.deepEqual(
    Object.keys(merged).filter((k) => /^\d+$/.test(k)),
    [],
    "输出不应残留纯数字键",
  )
  assert.deepEqual(Object.keys(merged).sort(), defaultKeys)
  assert.equal(merged["auto"].apiId, "main-auto")
  assert.equal(merged["HY-Vision-2.0-instruct"].apiId, "HY-Vision-2.0-instruct")
  assert.equal(merged["qwen3-vision"].apiId, "venus-vision-llm")
})

test("0.2.64 删掉 official 后：旧配置里那条并进 external（1017），不新增重复条目（旧路由不回归）", () => {
  const user = {
    ...defaults,
    "deepseek-v4.1-flash-official": {
      ...defaults["DeepSeek V4.1 Flash 1017"],
      id: "deepseek-v4.1-flash-official",
      name: "deepseek-v4.1-flash-official",
    },
  }
  const merged = mergeModels(defaults, user)
  assert.equal(merged["deepseek-v4.1-flash-official"], undefined, "不能残留 official 条目")
  assert.equal(merged["DeepSeek V4.1 Flash 1017"].apiId, "deepseek-v4.1-flash-external", "发上游仍是槽位名")
  assert.deepEqual(Object.keys(merged).sort(), defaultKeys, "合并后仍是 7 条，不多不少")
})

test("canonicalModelId / displayModelId 的数字与槽位映射不回归", () => {
  assert.equal(canonicalModelId("0"), "main-auto")
  assert.equal(canonicalModelId("7"), "venus-vision-llm")
  assert.equal(canonicalModelId("deepseek-v4-1-flash-261017"), "deepseek-v4-1-flash-261017", "261017 旧名字不再归一（已停用）")
  assert.equal(displayModelId("main-auto"), "auto")
  assert.equal(displayModelId("auto"), "auto")
  assert.equal(displayModelId("deepseek-v4.1-flash-external"), "DeepSeek V4.1 Flash 1017", "0.2.65 恢复的显示名")
  assert.equal(displayModelId("deepseek-v4-flash-volcengine"), "DeepSeek V4 Flash", "0.2.64 去掉 volcengine 后缀")
  assert.equal(canonicalModelId("hy4"), "hy4")
  assert.equal(canonicalModelId("hy4-flash"), "hy4-flash")
  assert.equal(canonicalModelId("HY-Vision-2.0-instruct"), "HY-Vision-2.0-instruct")
})

// ── 5. 推理挡位：metadata 必须声明，否则 DSH / Codex 的选择器会缺项 ──────────
//
// 2026-11-15：DSH 接入页给 DeepSeek 的挡位映射就是 low / high / max
// （对比 workbuddy 的 `reasoningEfforts: {off, low, high, max}`）。插件不声明
// `variants` 时，Magpie 只能落到客户端默认值 —— DSH 里 Marvis 的 4.1f 条目
// 直接没有这组挡位，Codex 目录则生成 low/medium/high/ultra（缺 max）。
// 直打上游实测：low / high / max 三挡都 200，且推理 token 随挡位递增。
//
// 2026-12-18 复测：deepseek-v4.1-flash-external、deepseek-v4-flash-volcengine、
// hy4、hy4-flash 三挡都 200（reasoning_tokens 随挡位变化）；main-auto 也带三挡。

const EFFORT_MODELS = [
  "auto",
  "DeepSeek V4.1 Flash 1017",
  "DeepSeek V4 Flash",
  "hy4",
  "hy4-flash",
]

test("五条带 reasoning 的模型声明 low/high/max 三挡（config 形状）", () => {
  for (const name of EFFORT_MODELS) {
    const model = defaults[name]
    assert.ok(model, `缺少模型：${name}`)
    assert.deepEqual(Object.keys(model.variants).sort(), ["high", "low", "max"], `${name} 挡位不对`)
    for (const effort of ["low", "high", "max"]) {
      assert.equal(model.variants[effort].reasoningEffort, effort, `${name} 的 ${effort} 要映射到自身`)
    }
  }
})

test("五条带 reasoning 的模型在 provider.models 里也带 variants（Codex 目录来源）", () => {
  const models = providerModels()
  for (const name of EFFORT_MODELS) {
    assert.deepEqual(Object.keys(models[name].variants).sort(), ["high", "low", "max"], `${name} 缺 variants`)
  }
})

test("非推理模型不凭空声明 variants（HY-Vision / qwen3-vision）", () => {
  for (const name of ["HY-Vision-2.0-instruct", "qwen3-vision"]) {
    assert.equal(defaults[name].variants, undefined, `${name} 不该有 variants`)
    assert.equal(providerModels()[name].variants, undefined)
    assert.equal(defaults[name].reasoning, false)
    assert.equal(providerModels()[name].capabilities.reasoning, false)
  }
})

test("HY-Vision-2.0-instruct 不声明 tool_call（实测不调工具）", () => {
  assert.equal(defaults["HY-Vision-2.0-instruct"].tool_call, false)
  assert.equal(providerModels()["HY-Vision-2.0-instruct"].capabilities.toolcall, false)
  // qwen3-vision 实测能调工具
  assert.equal(defaults["qwen3-vision"].tool_call, true)
  assert.equal(providerModels()["qwen3-vision"].capabilities.toolcall, true)
})

test("0.2.66 的 9 条模型：能力声明与实测一致", () => {
  assert.deepEqual(MODEL_NAMES.sort(), defaultKeys)
  for (const name of ["auto", "DeepSeek V4.1 Flash 1214", "DeepSeek V4.1 Flash 1017", "DeepSeek V4.1 Flash H20", "DeepSeek V4 Flash", "hy4", "hy4-flash", "HY-Vision-2.0-instruct", "qwen3-vision"]) {
    assert.ok(defaults[name], `缺模型 ${name}`)
    assert.equal(defaults[name].attachment, true, `${name} 实测能识图`)
    assert.equal(defaults[name].modalities.input.includes("image"), true)
    assert.equal(providerModels()[name].capabilities.attachment, true)
  }
})

// ─────────────────────────────────────────────────────────────
// 自查探针的「应该服务哪个上游模型」（issue #43）
//
// 0.2.60 起显示名就是实测实际模型名，所以默认 expectedServedModel(slot) = 显示名。
// 两个例外：main-auto 按难度路由（没有固定落点 → null）、
// venus-vision-llm 上游实际 id 是 server:279790（显示名取了 qwen3-vision）。
// ─────────────────────────────────────────────────────────────

test("expectedServedModel：显示名 = 实测模型名；main-auto 返回 null；volcengine / external 映射到槽位名；venus 映射到 server:279790", () => {
  assert.equal(expectedServedModel("main-auto"), null, "main-auto 按难度路由，没有固定落点")
  // external / volcengine 显示名 ≠ 槽位名，都按槽位名断言（上游响应只回槽位名）
  assert.equal(expectedServedModel("deepseek-v4.1-flash-external"), "deepseek-v4.1-flash-external", "上游只回槽位名，不能拿显示名去比")
  assert.equal(expectedServedModel("deepseek-v4-flash-official"), "deepseek-v4-flash-official")
  assert.equal(expectedServedModel("deepseek-v4.1-flash-h20"), "deepseek-v4.1-flash-h20")
  assert.equal(expectedServedModel("deepseek-v4-flash-official"), "deepseek-v4-flash-official")
  assert.equal(expectedServedModel("deepseek-v4.1-flash-h20"), "deepseek-v4.1-flash-h20")
  assert.equal(expectedServedModel("deepseek-v4-flash-volcengine"), "deepseek-v4-flash-volcengine", "显示名去后缀后，声明值仍是槽位名（防探针假报警）")
  assert.equal(canonicalModelId("deepseek-v4.1-flash-official"), "deepseek-v4.1-flash-external")
  assert.equal(expectedServedModel("hy4"), "hy4")
  assert.equal(expectedServedModel("hy4-flash"), "hy4-flash")
  assert.equal(expectedServedModel("HY-Vision-2.0-instruct"), "HY-Vision-2.0-instruct")
  assert.equal(expectedServedModel("venus-vision-llm"), "server:279790")
  assert.equal(expectedServedModel("not-a-slot"), "not-a-slot")
})

test("计费价从 magpie 的 models.json 取，不写死在插件里", async () => {
  const { mkdtempSync, writeFileSync } = await import("node:fs")
  const { tmpdir } = await import("node:os")
  const { join } = await import("node:path")
  const { resetCatalogCache } = await import("../src/marvis/prices.mjs")
  const dir = mkdtempSync(join(tmpdir(), "marvis-prices-"))
  const file = join(dir, "models.json")
  writeFileSync(file, JSON.stringify({
    "tencent-tokenhub": {
      models: {
        "deepseek-v4.1-flash": { cost: { input: 0.15, output: 0.6, cache_read: 0.003 } },
        hy4: { cost: { input: 0.834, output: 2.501, cache_read: 0.042 } },
        "hy4-flash": { cost: { input: 0.07, output: 0.281, cache_read: 0.003 } },
      },
    },
    reseller: { models: { "deepseek-v4-flash": { cost: { input: 9, output: 9, cache_read: 1 } } } },
    deepseek: { models: { "deepseek-v4-flash": { cost: { input: 0.15, output: 0.6, cache_read: 0.003 } } } },
  }))
  const prev = process.env.MAGPIE_MODELS
  process.env.MAGPIE_MODELS = file
  resetCatalogCache()
  try {
    const models = staticModels()
    const runtime = providerModels()
    // DeepSeek V4.1 Flash 1017（external 槽位）用 tencent-tokenhub 的价
    assert.equal(models["DeepSeek V4.1 Flash 1017"].cost.input, 0.15)
    assert.equal(models["DeepSeek V4.1 Flash 1017"].cost.cache_read, 0.003)
    assert.equal(models["DeepSeek V4.1 Flash 1017"].cost.output, 0.6)
    // DeepSeek V4 Flash（volcengine 槽位）用 deepseek 原厂价，reseller 的同名裸 id 不许赢
    assert.equal(models["DeepSeek V4 Flash"].cost.input, 0.15)
    assert.equal(models["DeepSeek V4 Flash"].cost.cache_read, 0.003)
    assert.equal(models["DeepSeek V4 Flash"].cost.output, 0.6)
    assert.equal(runtime["DeepSeek V4 Flash"].cost.cache.read, 0.003)
    // 混元两条
    assert.equal(models["hy4"].cost.input, 0.834)
    assert.equal(models["hy4-flash"].cost.output, 0.281)
    assert.equal(runtime["hy4"].cost.cache.read, 0.042)
    // 目录里没有的模型不计价，不编一个价
    assert.equal(models["HY-Vision-2.0-instruct"].cost, undefined)
    assert.equal(models["qwen3-vision"].cost, undefined)
    assert.equal(models["auto"].cost, undefined)
  } finally {
    if (prev === undefined) delete process.env.MAGPIE_MODELS
    else process.env.MAGPIE_MODELS = prev
    resetCatalogCache()
  }
})
