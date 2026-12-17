// 从 magpie 自己的 models.dev 目录取价，不在插件里写死单价。
//
// magpie 把目录放在缓存的 models.json。插件进程是 magpie-bun.exe，
// 它就在 <cache>/bun/<version>/ 下面，往上走就能找到这份目录。
// 测试可以用 MAGPIE_MODELS 指到一份小目录。

import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

// 同一模型被多家标价时，先用原厂，再用 magpie 目录里常见的镜像。
const PREFER = ["deepseek", "anthropic", "openai", "tencent", "vercel", "opencode"]

let indexedFrom = ""
/** @type {Map<string, { input: number, output: number, cacheRead: number, cacheWrite: number, score: number }> | null} */
let index = null

export function catalogPath() {
  const explicit = process.env.MAGPIE_MODELS
  if (explicit && existsSync(explicit)) return explicit
  const roots = []
  if (process.env.MAGPIE_CACHE) roots.push(process.env.MAGPIE_CACHE)
  roots.push(join(homedir(), ".cache", "magpie"))
  let dir = dirname(process.execPath)
  for (let i = 0; i < 5 && dir; i++) {
    roots.push(dir)
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  for (const root of roots) {
    const file = join(root, "models.json")
    if (existsSync(file)) return file
  }
  return ""
}

function load() {
  const file = catalogPath()
  if (index && indexedFrom === file) return index
  index = new Map()
  indexedFrom = file
  if (!file) return index
  let json
  try {
    json = JSON.parse(readFileSync(file, "utf8"))
  } catch {
    return index
  }
  for (const [prov, entry] of Object.entries(json)) {
    const models = entry?.models
    if (!models || typeof models !== "object") continue
    const rank = PREFER.indexOf(prov)
    const score = rank === -1 ? PREFER.length : rank
    for (const [id, model] of Object.entries(models)) {
      const raw = model?.cost
      if (!raw || typeof raw !== "object") continue
      const price = {
        input: Number(raw.input) || 0,
        output: Number(raw.output) || 0,
        cacheRead: Number(raw.cache_read ?? raw.cache?.read) || 0,
        cacheWrite: Number(raw.cache_write ?? raw.cache?.write) || 0,
        score,
      }
      if (!price.input && !price.output) continue
      const bare = id.split("/").pop()
      for (const key of [`${prov}/${id}`, bare]) {
        const prev = index.get(key)
        if (!prev || score < prev.score) index.set(key, price)
      }
    }
  }
  return index
}

/**
 * @param {string[]} keys 先写 `厂商/模型`，再写裸 id
 * @returns {{ input: number, output: number, cacheRead: number, cacheWrite: number } | null}
 */
export function costFromCatalog(keys) {
  const cat = load()
  for (const key of keys) {
    const hit = cat.get(key)
    if (hit) return hit
  }
  return null
}

export function resetCatalogCache() {
  index = null
  indexedFrom = ""
}
