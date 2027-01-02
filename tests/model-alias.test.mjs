// tests/model-alias.test.mjs —— 旧数字模型 ID 的兼容映射
//
// 0.2.x 的 config.models 是数组，magpie 持久化成下标 "0"…"14"；
// 旧路由组仍引用 marvis/0，请求体就是 model:"0"，上游 400 无效模型 id。
// loader 必须把它归一成真正的槽位名。
//
// 0.3.12 起模型表只剩 3 个可用槽位（main-auto / qwen-memory-compression-int8 /
// observation-compress-model）；旧 15 条名字与数字下标统一归到 main-auto。

import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"

import { MODEL_ALIASES, canonicalModelId, displayModelId, DISPLAY_BY_SLOT } from "../src/context.mjs"

test("数字 ID 锁死旧 15 条顺序，统一归一到 main-auto", () => {
  assert.equal(canonicalModelId("0"), "main-auto")
  assert.equal(canonicalModelId("7"), "main-auto")
  assert.equal(canonicalModelId("8"), "main-auto")
  assert.equal(canonicalModelId("14"), "main-auto")
  assert.equal(canonicalModelId("deepseek-v4-1-flash-261017"), "main-auto", "旧显示名也要归一成槽位")
  assert.equal(Object.keys(MODEL_ALIASES).length, 15, "数字别名必须锁死旧 15 条，不能按新表派生")
})

test("真实槽位名 / 未知 ID 原样返回", () => {
  assert.equal(canonicalModelId("main-auto"), "main-auto")
  assert.equal(canonicalModelId("qwen-memory-compression-int8"), "qwen-memory-compression-int8")
  assert.equal(canonicalModelId("observation-compress-model"), "observation-compress-model")
  assert.equal(canonicalModelId("not-a-model"), "not-a-model")
  assert.equal(canonicalModelId(undefined), "")
})

test("loader 确实调用了归一函数（改回不调用会 400）", () => {
  const source = readFileSync(new URL("../src/hooks/loader.mjs", import.meta.url), "utf8")
  assert.match(source, /canonicalModelId/)
  assert.match(source, /json\.model = canonical/)
})

test("旧显示名 / 旧槽位名仍能归一（改名不打断已有路由）", () => {
  for (const name of [
    "deepseek-v4-pro-202606",
    "deepseek-v4-pro-external",
    "deepseek-v4-1-flash-261017-antidowngrade",
    "deepseek-v4-1-flash-261017 (防降级)",
    "DeepSeek V4.1 Flash 1017",
    "DeepSeek V4.1 Flash 1214",
    "DeepSeek V4 Flash",
    "HY-Vision-2.0-instruct",
    "hy4",
    "qwen3-vision",
    "auto",
  ]) {
    assert.equal(canonicalModelId(name), "main-auto", `${name} 必须归一到 main-auto`)
  }
})

test("新表 3 条槽位的显示名与槽位名互相可归一", () => {
  assert.equal(canonicalModelId("main-auto"), "main-auto")
  assert.equal(canonicalModelId("auto"), "main-auto")
  assert.equal(displayModelId("main-auto"), "auto")
  assert.equal(canonicalModelId("qwen-memory-compression-int8"), "qwen-memory-compression-int8")
  assert.equal(canonicalModelId("observation-compress-model"), "observation-compress-model")
  assert.equal(Object.keys(DISPLAY_BY_SLOT).length, 3)
})

test("denylist 里的旧槽位名不归一（仍保持本地 404）", () => {
  for (const name of ["kimi-k2.5", "claude-sonnet-4-6", "claude-opus-4-6", "gpt-5.4", "glm-5v-turbo-thinking", "memory-compress", "hy4-pro"]) {
    assert.equal(canonicalModelId(name), name, `${name} 不能被归一到现存槽位`)
  }
})

test("模型显示名必须是纯 ASCII —— 非 ASCII 会让部分客户端（Copilot）在回复阶段卡死", () => {
  // issue #15：显示名带全角括号与空格时，VS Code Copilot 选它会一直停在回复中，DSH 下正常。
  for (const [slot, name] of Object.entries(DISPLAY_BY_SLOT)) {
    assert.match(name, /^[\x20-\x7e]+$/, `槽位 ${slot} 的显示名含非 ASCII 字符：${name}`)
  }
})
