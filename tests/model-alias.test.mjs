// 冷却是防风控的生产特性；单元测试里关掉，避免用例之间互相污染。
process.env.MARVIS_COOLDOWN_DISABLE = "1"
// tests/model-alias.test.mjs —— 旧数字模型 ID / 旧显示名的兼容映射
//
// 0.2.x 的 config.models 是数组，magpie 持久化成下标 "0"…"7"；
// 旧路由组仍引用 marvis/0，请求体就是 model:"0"，上游 400 无效模型 id。
// loader 必须把它归一成真正的槽位名。
//
// 0.2.60 按 2026-12-18 实测重写了模型表（显示名 = 实际服务的模型名），
// 旧显示名 / 旧槽位名都进了 LEGACY_DISPLAY_ALIASES，已有路由不被打断。

import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"

import {
  MODEL_ALIASES,
  canonicalModelId,
  displayModelId,
  isUnavailableModel,
  DISPLAY_BY_SLOT,
} from "../src/context.mjs"

test("数字 ID 按 TABLE 顺序映射到槽位名", () => {
  assert.equal(canonicalModelId("0"), "main-auto")
  assert.equal(canonicalModelId("7"), "venus-vision-llm")
  assert.equal(Object.keys(MODEL_ALIASES).length, 8)
})

test("真实槽位名 / 未知 ID 原样返回", () => {
  assert.equal(canonicalModelId("main-auto"), "main-auto")
  assert.equal(canonicalModelId("deepseek-v4.1-flash-external"), "deepseek-v4.1-flash-external")
  assert.equal(canonicalModelId("hy4"), "hy4")
  assert.equal(canonicalModelId("not-a-model"), "not-a-model")
  assert.equal(canonicalModelId(undefined), "")
})

test("loader 确实调用了归一函数（改回不调用会 400）", () => {
  const source = readFileSync(new URL("../src/hooks/loader.mjs", import.meta.url), "utf8")
  assert.match(source, /canonicalModelId/)
  assert.match(source, /json\.model = canonical/)
})

test("旧显示名 deepseek-v4-pro-202606 仍能归一（改名不打断已有路由）", () => {
  // 0.2.22 及以前该槽位的展示名就是它；用户路由组里可能还写着这个名字。
  // 2027-01-01 实测 pro 系列落点是 deepseek-v4.1-flash-h20（router），不再归一到 external。
  assert.equal(canonicalModelId("deepseek-v4-pro-202606"), "deepseek-v4.1-flash-h20")
})

test("0.2.65：261017 旧名字停用（不再归一续命，请求本地 404）", () => {
  // 0.2.59 时代这些是显示名（main-auto 显示 deepseek-v4-1-flash-261017；防降级条目显示
  // …-antidowngrade），之前被归一到 main-auto / external 默默续命。用户要求删掉这些旧条目：
  // canonicalModelId 原样返回 + isUnavailableModel 命中 → mergeModels 清条目、loader 本地 404。
  for (const name of [
    "deepseek-v4-1-flash-261017",
    "deepseek-v4-1-flash-261017-antidowngrade",
    "deepseek-v4-1-flash-261017 (防降级)",
    "DEEPSEEK-V4-1-FLASH-261017", // 大小写不敏感
    " deepseek-v4-1-flash-261017-antidowngrade ", // 首尾空白也拦
  ]) {
    assert.equal(isUnavailableModel(name), true, `${JSON.stringify(name)} 必须判为不可用`)
  }
  // 未归一的名字原样返回（denylist 判断靠它命中）
  assert.equal(canonicalModelId("deepseek-v4-1-flash-261017-antidowngrade"), "deepseek-v4-1-flash-261017-antidowngrade")
})

test("现役 external 槽位（= DeepSeek V4.1 Flash 1017）不在停用名单里", () => {
  // 0.2.64 曾把它误下架、0.2.65 恢复 —— 这条是现役的，绝不能再进 denylist
  assert.equal(isUnavailableModel("deepseek-v4.1-flash-external"), false)
  assert.equal(isUnavailableModel("DeepSeek V4.1 Flash 1017"), false)
  assert.equal(canonicalModelId("DeepSeek V4.1 Flash 1017"), "deepseek-v4.1-flash-external", "显示名能归一回槽位")
  assert.equal(displayModelId("deepseek-v4.1-flash-external"), "DeepSeek V4.1 Flash 1017", "显示名写实际版本，发上游仍是槽位名")
  // 0.2.64：official 并进 external —— 旧 official 名仍归一到现役槽位
  assert.equal(canonicalModelId("deepseek-v4.1-flash-official"), "deepseek-v4.1-flash-external")
  assert.equal(canonicalModelId("deepseek-v4-pro-external"), "deepseek-v4.1-flash-h20")
  assert.equal(canonicalModelId("deepseek-v4-pro-official"), "deepseek-v4.1-flash-h20")
  assert.equal(canonicalModelId("deepseek-v4.1-flash-router"), "deepseek-v4.1-flash-h20")
  assert.equal(canonicalModelId("DeepSeek V4.1 Flash 1214"), "deepseek-v4-flash-official")
  assert.equal(canonicalModelId("DeepSeek V4.1 Flash H20"), "deepseek-v4.1-flash-h20")
  assert.equal(displayModelId("main-auto"), "auto")
})

test("0.2.59 其他旧显示名 / 旧槽位名 → 当前实际模型槽位", () => {
  assert.equal(canonicalModelId("deepseek-v4-flash-ga-260731"), "deepseek-v4-flash-volcengine")
  assert.equal(canonicalModelId("hy3-preview-agent"), "deepseek-v4-flash-volcengine")
  assert.equal(canonicalModelId("hy3-preview-agent-real"), "hy4-flash")
  assert.equal(canonicalModelId("hy3"), "hy4-flash")
  assert.equal(canonicalModelId("hunyuan-turbos-vision"), "HY-Vision-2.0-instruct")
})

test("模型显示名必须是纯 ASCII —— 非 ASCII 会让部分客户端（Copilot）在回复阶段卡死", () => {
  // issue #15：显示名带全角括号与空格时，VS Code Copilot 选它会一直停在回复中，DSH 下正常。
  for (const [slot, name] of Object.entries(DISPLAY_BY_SLOT)) {
    assert.match(name, /^[\x20-\x7e]+$/, `槽位 ${slot} 的显示名含非 ASCII 字符：${name}`)
  }
})

test("0.2.60 的表：显示名 = 实测实际模型名（例外见注释）", () => {
  assert.equal(DISPLAY_BY_SLOT["main-auto"], "auto", "main-auto 按难度路由，不能冒充固定模型名")
  assert.equal(DISPLAY_BY_SLOT["deepseek-v4.1-flash-external"], "DeepSeek V4.1 Flash 1017", "0.2.65 恢复：实际模型 261017 版，显示名写 1017")
  assert.equal(DISPLAY_BY_SLOT["deepseek-v4.1-flash-official"], undefined, "official 已并进 external（0.2.64 删除）")
  assert.equal(DISPLAY_BY_SLOT["deepseek-v4-flash-volcengine"], "DeepSeek V4 Flash", "0.2.64 显示名去 volcengine 后缀")
  assert.equal(canonicalModelId("DeepSeek V4 Flash"), "deepseek-v4-flash-volcengine", "新显示名能归一回槽位")
  assert.equal(canonicalModelId("deepseek-v4-flash-volcengine"), "deepseek-v4-flash-volcengine", "旧显示名（= 槽位名）原样直通")
  assert.equal(DISPLAY_BY_SLOT["hy4"], "hy4")
  assert.equal(DISPLAY_BY_SLOT["hy4-flash"], "hy4-flash")
  assert.equal(DISPLAY_BY_SLOT["HY-Vision-2.0-instruct"], "HY-Vision-2.0-instruct")
  assert.equal(DISPLAY_BY_SLOT["venus-vision-llm"], "qwen3-vision")
})
