// 设备级风控冷却 + 账号级跳过 —— 防止插件自己把设备/账号压在风控里
//
// 2026-12-17 的实测结论（重要）：
//   ① 上游 4100404「请求被风控拦截」是**按设备**判的，不是按账号。
//      实测：三个账号共用同一台设备（guid 相同）→ 一台设备进风控，三个账号一起进；
//      换账号绕不过去，只有「停止出网、等窗口过去」才行。
//   ② 同一台设备**只保留一个有效登录态**：后登录的账号会把先登录的顶掉（先登录的随后 401）。
//   ③ 请求越密，风控窗口越长 —— 所以被拦后继续重试 = 自己把自己关在门外。
//
// 这里做三件事：
//   1. 设备撞过风控 → 记**设备级冷却**（默认 10 分钟，指数退避到最多 2 小时），
//      冷却期间**所有账号都不出网**（只回一条说明），让窗口自然过去；
//   2. 账号登录失效（401）→ 记**账号级跳过窗口**（默认 30 分钟），别每次请求都白费一次；
//   3. 请求成功 → 清掉该账号的冷却。
//
// 状态落在临时目录（进程重启也还在），按设备 / 账号分别记。

import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

// 状态文件**跨进程共享**（固定名）：magpie / 插件宿主重启后，设备冷却和退避轮次都还在。
// 按进程隔离时，每次重启都会忘掉风控、从第一轮重新打上游 —— 风控窗口只会被拖得更长。
// 单元测试用 MARVIS_COOLDOWN_DISABLE=1 / MARVIS_COOLDOWN_FILE 隔离，碰不到这个文件。
// shortcut: 多进程同时写会互相覆盖（读-改-写）；真出现多宿主并发再换文件锁。
const FILE = process.env.MARVIS_COOLDOWN_FILE || join(tmpdir(), "magpie-marvis-cooldown.json")
const OLD_PREFIX = "magpie-marvis-cooldown-"
const OLD_MAX_AGE_MS = 6 * 60 * 60_000

export const DEFAULT_RISK_COOLDOWN_MS = 10 * 60_000
export const MAX_RISK_COOLDOWN_MS = 2 * 60 * 60_000
export const DEFAULT_AUTH_COOLDOWN_MS = 30 * 60_000

/**
 * 禁用开关（单元测试用）：设成 "1" 时所有冷却判定都放行、也不写状态。
 * 生产环境不要设 —— 冷却是防止「越打越严」的关键。
 */
function disabled() {
  return String(process.env.MARVIS_COOLDOWN_DISABLE || "") === "1"
}

/** 清空当前进程的状态（测试用） */
export function resetCooldownState() {
  try {
    writeFileSync(FILE, "{}")
  } catch {
    /* 清不掉就下次再说 */
  }
}

function readState() {
  try {
    if (!existsSync(FILE)) return {}
    const j = JSON.parse(readFileSync(FILE, "utf8"))
    return j && typeof j === "object" ? j : {}
  } catch {
    return {}
  }
}

function writeState(state) {
  try {
    mkdirSync(dirname(FILE), { recursive: true })
    pruneOldFiles()
    writeFileSync(FILE, JSON.stringify(state, null, 2))
  } catch {
    /* 写不进去也不影响请求 */
  }
}

/** 清理别的进程留下的旧状态文件（超过 6 小时） */
function pruneOldFiles() {
  try {
    const dir = dirname(FILE)
    const now = Date.now()
    for (const name of readdirSync(dir)) {
      if (!name.startsWith(OLD_PREFIX)) continue
      const p = join(dir, name)
      try {
        if (now - statSync(p).mtimeMs > OLD_MAX_AGE_MS) rmSync(p, { force: true })
      } catch {
        /* 删不掉就下次再说 */
      }
    }
  } catch {
    /* 没有目录就算了 */
  }
}

function prune(state, now) {
  for (const [k, v] of Object.entries(state)) {
    // 到期可以请求，但还要记住轮次。否则另一个账号先回 401 就会重置退避。
    const retain = v?.kind === "risk" ? MAX_RISK_COOLDOWN_MS : 0
    if (!Number.isFinite(v?.until) || v.until + retain <= now) delete state[k]
  }
  return state
}

/** 设备级键 */
export function deviceKey(guid) {
  return "device:" + String(guid ?? "unknown")
}

/** 账号级键 */
export function accountKey(provider, openid, access) {
  const key = "account:" + String(provider ?? "") + ":" + String(openid ?? "")
  // 只记失效会话的摘要。续期或重新登录不继承原会话的 401。
  return access ? key + ":" + createHash("sha256").update(access).digest("hex") : key
}

/**
 * 设备冷却还剩多久（毫秒）。0 = 可以出网。
 * @param {string} guid 设备 guid
 */
export function deviceCooldownRemainingMs(guid) {
  if (disabled()) return 0
  const state = prune(readState(), Date.now())
  const v = state[deviceKey(guid)]
  if (!v) return 0
  return Math.max(0, v.until - Date.now())
}

/**
 * 账号跳过窗口还剩多久（毫秒）。
 * @param {string} provider
 * @param {string} openid
 */
export function accountCooldownRemainingMs(provider, openid, access) {
  if (disabled()) return 0
  const state = prune(readState(), Date.now())
  const v = state[accountKey(provider, openid, access)]
  if (!v) return 0
  return Math.max(0, v.until - Date.now())
}

/**
 * 记一次**设备级**风控冷却（指数退避：连续被拦会越等越久）。
 * @param {string} guid
 */
export function noteDeviceRisk(guid) {
  if (disabled()) return 0
  const now = Date.now()
  const state = prune(readState(), now)
  const key = deviceKey(guid)
  const prev = state[key]
  const base = Number(process.env.MARVIS_RISK_COOLDOWN_MS || DEFAULT_RISK_COOLDOWN_MS)
  // 退避：上一轮等了 base*2^(n-1)，这一轮翻倍（封顶 MAX）
  const rounds = prev && prev.rounds ? prev.rounds + 1 : 1
  const ms = Math.min(MAX_RISK_COOLDOWN_MS, base * 2 ** (rounds - 1))
  state[key] = { until: now + ms, kind: "risk", at: now, rounds }
  writeState(state)
  return ms
}

/**
 * 记一次**账号级**跳过（登录失效）。
 * @param {string} provider
 * @param {string} openid
 */
export function noteAccountAuth(provider, openid, access) {
  if (disabled()) return 0
  const now = Date.now()
  const state = prune(readState(), now)
  const ms = Number(process.env.MARVIS_AUTH_COOLDOWN_MS || DEFAULT_AUTH_COOLDOWN_MS)
  state[accountKey(provider, openid, access)] = { until: now + ms, kind: "auth", at: now }
  writeState(state)
  return ms
}

/** 请求成功 → 清掉该账号的冷却（设备冷却由成功也一并清） */
export function clearCooldown(provider, openid, guid, access) {
  if (disabled()) return
  const state = readState()
  let changed = false
  for (const k of [accountKey(provider, openid, access), deviceKey(guid)]) {
    // 已经在途的成功响应不能取消另一请求刚触发的暂停。
    if (access && state[k]?.until > Date.now()) continue
    if (k in state) { delete state[k]; changed = true }
  }
  if (changed) writeState(state)
}

/** 冷却剩余分钟数（文案用） */
export function minutesLeft(ms) {
  return Math.max(1, Math.ceil(ms / 60_000))
}
