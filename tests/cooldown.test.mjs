// 冷却机制（设备级风控 / 账号级跳过 / 指数退避）
import test from "node:test"
import assert from "node:assert/strict"
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const dir = mkdtempSync(join(tmpdir(), "mv-cooldown-test-"))
process.env.MARVIS_COOLDOWN_FILE = join(dir, "state.json")

const {
  deviceCooldownRemainingMs,
  accountCooldownRemainingMs,
  noteDeviceRisk,
  noteAccountAuth,
  clearCooldown,
  minutesLeft,
  deviceKey,
  accountKey,
} = await import("../src/marvis/cooldown.mjs")

const GUID = "a".repeat(32)

test("初始没有冷却", () => {
  assert.equal(deviceCooldownRemainingMs(GUID), 0)
  assert.equal(accountCooldownRemainingMs("marvis", "o1"), 0)
})

test("设备撞风控 → 设备级冷却，所有账号一起跳过", () => {
  const ms = noteDeviceRisk(GUID)
  assert.ok(ms >= 9 * 60_000, "默认至少 10 分钟")
  assert.ok(deviceCooldownRemainingMs(GUID) > 0, "设备进入冷却")
  // 设备冷却与账号无关：换一个账号也挡得住
  assert.equal(accountCooldownRemainingMs("marvis", "other"), 0)
})

test("账号登录失效 → 只跳这个账号", () => {
  noteAccountAuth("marvis", "o1")
  assert.ok(accountCooldownRemainingMs("marvis", "o1") > 0)
  assert.equal(accountCooldownRemainingMs("marvis", "o2"), 0)
})

test("连续被拦 → 指数退避（10 → 20 → 40 …），封顶 2 小时", () => {
  const a = noteDeviceRisk("b".repeat(32))
  const b = noteDeviceRisk("b".repeat(32))
  const c = noteDeviceRisk("b".repeat(32))
  assert.ok(b > a, "第二次更久")
  assert.ok(c > b, "第三次更久")
  assert.ok(c <= 2 * 60 * 60_000 + 1000, "不超过 2 小时")
})

test("请求成功 → 清掉冷却", () => {
  noteDeviceRisk(GUID)
  noteAccountAuth("marvis", "o1")
  clearCooldown("marvis", "o1", GUID)
  assert.equal(deviceCooldownRemainingMs(GUID), 0)
  assert.equal(accountCooldownRemainingMs("marvis", "o1"), 0)
})

test("键名：设备与账号分开", () => {
  assert.equal(deviceKey(GUID), "device:" + GUID)
  assert.equal(accountKey("marvis", "o1"), "account:marvis:o1")
})

test("minutesLeft 至少 1 分钟（文案用）", () => {
  assert.equal(minutesLeft(0), 1)
  assert.equal(minutesLeft(60_000), 1)
  assert.equal(minutesLeft(120_000), 2)
})

test.after(() => {
  try { rmSync(dir, { recursive: true, force: true }) } catch {}
})
