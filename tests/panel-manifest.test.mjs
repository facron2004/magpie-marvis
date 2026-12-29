// tests/panel-manifest.test.mjs —— 面板与插件选项清单的契约锁
//
// 2026-12-28：provider 卡片上的「首行文本」面板已从 magpie.panels 注销，
// 插件选项默认值与 optionsExample 也不再预填「提示词首行替换」，避免旧的首行/内容过滤话术残留。

import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync, existsSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..")
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"))
const panels = pkg.magpie?.panels ?? []
const SLOTS = new Set(["agents", "usage", "settings", "provider"])

function panelFiles(panel) {
  const html = readFileSync(join(ROOT, panel.file), "utf8")
  const srcs = [...html.matchAll(/<script[^>]+src="([^"]+)"/g)].map((m) => m[1])
  const own = srcs.find((s) => !s.includes("_magpie/"))
  assert.ok(own, `${panel.file} 要有自己的脚本`)
  const js = readFileSync(join(dirname(join(ROOT, panel.file)), own), "utf8")
  return { html, srcs, js }
}

test("magpie.panels 不挂任何首行面板，且声明形状合法", () => {
  assert.ok(Array.isArray(panels), "magpie.panels 若存在必须是数组")
  assert.ok(panels.length <= 8, "magpie 一个插件最多 8 个面板")
  for (const p of panels) {
    assert.ok(SLOTS.has(p.slot), `slot 非法：${p.slot}`)
    assert.ok(typeof p.title === "string" && p.title.trim())
    assert.ok(p.file.endsWith(".html") && existsSync(join(ROOT, p.file)))
    assert.ok(!/first-line/.test(p.file), "不得再注册首行文本面板")
  }
})

test("插件选项默认值与示例不再包含「提示词首行替换」或首行兜底说明", () => {
  const opts = pkg.magpie?.options ?? {}
  assert.deepEqual(opts, {}, "magpie.options 默认应为空对象 {}")
  const ex = pkg.optionsExample ?? {}
  assert.deepEqual(ex, {}, "optionsExample 不应再预填首行兜底 JSON")
  const raw = JSON.stringify({ opts, ex })
  assert.ok(!raw.includes("提示词首行替换") && !raw.includes("首行兜底") && !raw.includes("451129479"))
})

test("若未来新增面板，仍须走 bridge 且不自行发网络请求", () => {
  for (const panel of panels) {
    const { srcs, js } = panelFiles(panel)
    assert.ok(srcs.some((s) => s.includes("_magpie/bridge.js")))
    assert.ok(!/\bfetch\s*\(/.test(js))
  }
})
