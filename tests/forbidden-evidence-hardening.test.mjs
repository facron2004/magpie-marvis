// tests/forbidden-evidence-hardening.test.mjs —— 0.3.8 B1 回归锁：
//   · 原子落盘防符号链接覆写（随机临时名 + O_EXCL/O_NOFOLLOW + 0600 + 0700 专用目录）
//   · 目标 / 父目录符号链接拒绝、相对路径穿越拒绝、默认路径严格位于 ~/.cache/magpie
//   · 未闭合 <system>/<system-reminder>/<available_tools> 截断脱敏 + token/uin/sk- 凭据脱敏
//
// 全部离线：只读写系统临时目录，不触碰真实 ~/.cache/magpie。

import test, { afterEach } from "node:test"
import assert from "node:assert/strict"
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, sep } from "node:path"

import {
  parseAndSanitizeUpstreamError,
  recordForbiddenEvidence,
  redactDiagnosticText,
  resolveEvidencePath,
} from "../src/marvis/forbidden-evidence.mjs"

let tempDirs = []

function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), "marvis-b1-test-"))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const d of tempDirs) {
    try {
      rmSync(d, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
  tempDirs = []
})

test("B1: 预置可预测 .tmp.<pid> 符号链接不会覆写 victim，证据仍以 0600 原子落盘", () => {
  const dir = makeTempDir()
  const victim = join(dir, "victim.txt")
  writeFileSync(victim, "DO_NOT_TOUCH", { mode: 0o644 })
  const evidencePath = join(dir, "marvis-403-evidence.json")
  symlinkSync(victim, `${evidencePath}.tmp.${process.pid}`)

  const written = recordForbiddenEvidence(
    { at: "2027-01-01T00:00:00.000Z", marker: "first" },
    { forbiddenEvidencePath: evidencePath },
  )

  assert.equal(written, evidencePath)
  assert.equal(readFileSync(victim, "utf8"), "DO_NOT_TOUCH", "victim.txt 绝不可被临时文件符号链接覆写")
  const saved = JSON.parse(readFileSync(evidencePath, "utf8"))
  assert.equal(saved.latest.marker, "first")
  assert.equal(statSync(evidencePath).mode & 0o777, 0o600, "证据文件权限必须是 0600")
})

test("B1: 目标证据文件本身是符号链接时拒绝写入并保持 victim 不变", () => {
  const dir = makeTempDir()
  const victim = join(dir, "victim.txt")
  writeFileSync(victim, "DO_NOT_TOUCH", { mode: 0o644 })
  const evidencePath = join(dir, "marvis-403-evidence.json")
  symlinkSync(victim, evidencePath)

  const written = recordForbiddenEvidence(
    { at: "2027-01-01T00:00:00.000Z", marker: "second" },
    { forbiddenEvidencePath: evidencePath },
  )

  assert.equal(written, "", "目标是符号链接时必须拒绝写入")
  assert.equal(readFileSync(victim, "utf8"), "DO_NOT_TOUCH")
  assert.equal(lstatSync(evidencePath).isSymbolicLink(), true, "原符号链接不得被 rename 替换")
})

test("B1: 证据目录父路径是符号链接时拒绝写入（不跟随链接写到受害者目录）", () => {
  const dir = makeTempDir()
  const realDir = join(dir, "real")
  mkdirSync(realDir, { mode: 0o700 })
  const linkDir = join(dir, "link")
  symlinkSync(realDir, linkDir)

  const written = recordForbiddenEvidence(
    { at: "2027-01-01T00:00:00.000Z", marker: "through-link" },
    { forbiddenEvidencePath: join(linkDir, "marvis-403-evidence.json") },
  )

  assert.equal(written, "", "父目录是符号链接时必须拒绝写入")
  assert.equal(existsSync(join(realDir, "marvis-403-evidence.json")), false)
})

test("B1: 自动创建的专用证据目录权限为 0700，文件权限严格 0600", () => {
  const dir = makeTempDir()
  const evidencePath = join(dir, "nested-cache-dir", "marvis-403-evidence.json")

  const written = recordForbiddenEvidence(
    { at: "2027-01-01T00:00:00.000Z", marker: "private-dir" },
    { forbiddenEvidencePath: evidencePath },
  )

  assert.equal(written, evidencePath)
  assert.equal(statSync(dirname(evidencePath)).mode & 0o777, 0o700, "新建证据目录必须为 0700")
  assert.equal(statSync(evidencePath).mode & 0o777, 0o600, "证据文件必须为 0600")
})

test("B1: resolveEvidencePath 拒绝相对/绝对 .. 路径穿越，默认路径严格位于 ~/.cache/magpie", () => {
  assert.equal(resolveEvidencePath({ forbiddenEvidencePath: "../../etc/evil.json" }), "")
  assert.equal(resolveEvidencePath({ evidencePath: "/tmp/../etc/evil.json" }), "")
  assert.equal(resolveEvidencePath({ forbiddenEvidencePath: join("a", "..", "..", "evil.json") }), "")

  const prevEnv = process.env.MARVIS_403_EVIDENCE_PATH
  process.env.MARVIS_403_EVIDENCE_PATH = "../../etc/evil-from-env.json"
  try {
    assert.equal(resolveEvidencePath({}), "", "环境变量路径穿越同样拒绝")
  } finally {
    if (prevEnv === undefined) delete process.env.MARVIS_403_EVIDENCE_PATH
    else process.env.MARVIS_403_EVIDENCE_PATH = prevEnv
  }

  const prevHome = process.env.HOME
  const prevCtx = process.env.NODE_TEST_CONTEXT
  const prevEv = process.env.MARVIS_403_EVIDENCE_PATH
  const fakeHome = makeTempDir()
  process.env.HOME = fakeHome
  delete process.env.NODE_TEST_CONTEXT
  delete process.env.MARVIS_403_EVIDENCE_PATH
  try {
    const p = resolveEvidencePath({})
    const expectedDir = join(fakeHome, ".cache", "magpie")
    assert.equal(p, join(expectedDir, "marvis-403-evidence.json"))
    assert.ok(p.startsWith(`${expectedDir}${sep}`), "默认证据路径必须严格位于 ~/.cache/magpie 内")
    assert.equal(p.includes(".."), false)
  } finally {
    if (prevHome === undefined) delete process.env.HOME
    else process.env.HOME = prevHome
    if (prevCtx === undefined) delete process.env.NODE_TEST_CONTEXT
    else process.env.NODE_TEST_CONTEXT = prevCtx
    if (prevEv === undefined) delete process.env.MARVIS_403_EVIDENCE_PATH
    else process.env.MARVIS_403_EVIDENCE_PATH = prevEv
  }
})

test("B1: 未闭合 <system>/<system-reminder>/<available_tools> 从标签起截断到串尾全量脱敏", () => {
  const raw =
    "非法请求: <system>You are Jarvis. Secret user prompt: my diagnosis is diabetes and salary is 50000"
  const out = redactDiagnosticText(raw, 1000)
  assert.equal(out.includes("diabetes"), false)
  assert.equal(out.includes("salary"), false)
  assert.equal(out.includes("Jarvis"), false)
  assert.match(out, /\[REDACTED_PROMPT\]/)

  const reminder = redactDiagnosticText("非法请求 <system-reminder>secret reminder tail", 1000)
  assert.equal(reminder.includes("secret"), false)
  assert.match(reminder, /\[REDACTED_PROMPT\]/)

  const tools = redactDiagnosticText("非法请求 <available_tools>secret tool schema tail", 1000)
  assert.equal(tools.includes("secret"), false)
  assert.match(tools, /\[REDACTED_TOOLS\]/)
})

test("B1: token / uin 键值与 sk- 前缀凭据被脱敏（含 JSON 错误体解析落盘字段）", () => {
  const token = "abc123secretvalue"
  const apiKey = "sk-proj-abcdefghijklmnop123456"
  const out = redactDiagnosticText(`token=${token} uin=273819001 key=${apiKey}`, 500)
  assert.equal(out.includes(token), false)
  assert.equal(out.includes("273819001"), false)
  assert.equal(out.includes(apiKey), false)

  const diag = parseAndSanitizeUpstreamError(
    403,
    JSON.stringify({
      code: 4100406,
      msg: `非法请求: token=${token} uin=273819001 <system>truncated prompt body secret`,
    }),
  )
  assert.equal(diag.upstreamMsg.includes(token), false)
  assert.equal(diag.upstreamMsg.includes("273819001"), false)
  assert.equal(diag.upstreamMsg.includes("truncated prompt body secret"), false)
  assert.equal(diag.bodySnippet.includes(token), false)
})

test("P2-B: 非测试运行态拒绝相对路径与 ~/.cache/magpie 之外的绝对路径，放行 ~/.cache/magpie 内绝对路径", () => {
  const prevHome = process.env.HOME
  const prevCtx = process.env.NODE_TEST_CONTEXT
  const prevEv = process.env.MARVIS_403_EVIDENCE_PATH
  const fakeHome = makeTempDir()
  const allowedInsideCache = join(fakeHome, ".cache", "magpie", "custom-403.json")
  const prefixCollisionOutside = join(fakeHome, ".cache", "magpie-evil", "escape.json")

  process.env.HOME = fakeHome
  delete process.env.NODE_TEST_CONTEXT
  delete process.env.MARVIS_403_EVIDENCE_PATH
  try {
    // 1. 相对路径拒绝（options 与 env 均拒绝）
    assert.equal(resolveEvidencePath({ forbiddenEvidencePath: "rel/escape.json" }), "")
    assert.equal(resolveEvidencePath({ evidencePath: "rel/escape.json" }), "")

    // 2. ~/.cache/magpie 之外的绝对路径与前缀碰撞目录拒绝
    assert.equal(resolveEvidencePath({ forbiddenEvidencePath: "/tmp/outside-cache.json" }), "")
    assert.equal(resolveEvidencePath({ forbiddenEvidencePath: prefixCollisionOutside }), "")
    assert.equal(resolveEvidencePath({ forbiddenEvidencePath: join(fakeHome, ".cache", "magpie") }), "")

    // 3. 环境变量同样受非测试路径边界约束
    process.env.MARVIS_403_EVIDENCE_PATH = "rel/escape.json"
    assert.equal(resolveEvidencePath({}), "")
    process.env.MARVIS_403_EVIDENCE_PATH = "/tmp/outside-cache.json"
    assert.equal(resolveEvidencePath({}), "")
    process.env.MARVIS_403_EVIDENCE_PATH = allowedInsideCache
    assert.equal(resolveEvidencePath({}), allowedInsideCache)
    delete process.env.MARVIS_403_EVIDENCE_PATH

    // 4. ~/.cache/magpie 内的绝对路径正常放行
    assert.equal(resolveEvidencePath({ forbiddenEvidencePath: allowedInsideCache }), allowedInsideCache)
  } finally {
    if (prevHome === undefined) delete process.env.HOME
    else process.env.HOME = prevHome
    if (prevCtx === undefined) delete process.env.NODE_TEST_CONTEXT
    else process.env.NODE_TEST_CONTEXT = prevCtx
    if (prevEv === undefined) delete process.env.MARVIS_403_EVIDENCE_PATH
    else process.env.MARVIS_403_EVIDENCE_PATH = prevEv
  }
})
