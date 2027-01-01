// forbidden-evidence.mjs —— 最终 403 脱敏观测落盘（解决 usage 只剩统一提示文案的盲区）
//
// 只在所有已启用且在预算内的兜底级别耗尽、最终仍向宿主返回 403 时落盘一份结构化诊断：
//   · 上游原始 HTTP status、业务错误码（如 4100406）、脱敏后的错误消息与响应片段；
//   · 本次请求的纯结构特征（顶层键名、非官方顶层键名、消息条数、system 角色下标、工具数）；
//   · 本次触发的各级兜底（L0..L5）执行或跳过结果，以及跨账号重试预算消耗；
//
// 红线：绝不写入任何 token / openid / guid / uskey / 手机号 / 邮箱 / user_id 或任何会话正文。

import { randomBytes } from "node:crypto"
import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { officialTopKeysFor } from "./request-sanitize.mjs"

export const DEFAULT_EVIDENCE_FILENAME = "marvis-403-evidence.json"
const MAX_EVIDENCE_HISTORY = 50
const MAX_MSG_CHARS = 160
const MAX_SNIPPET_CHARS = 240

/**
 * 强脱敏一段上游错误文本：剥除一切疑似凭据、长 hex/base64、联系方式、user_id 与可能被回显的提示词片段。
 *
 * @param {unknown} raw
 * @param {number} [maxChars]
 * @returns {string}
 */
export function redactDiagnosticText(raw, maxChars = MAX_SNIPPET_CHARS) {
  if (raw == null) return ""
  let s = String(raw)
  if (!s) return ""

  // 若上游错误体意外回显了折叠标签或对话块，先整段抹掉。
  // ⚠ 必须覆盖**未闭合**标签（截断到串尾），只匹配闭合对会让截断的错误消息把提示词原文带进证据文件。
  //   先按 greedy 闭合对整块抹掉（块内若含嵌套字面 </system> 也不会漏尾巴），
  //   再把残留的未闭合开标签截断到串尾。
  s = s.replace(/<\s*system-reminder(?![\w-])[^>]*>[\s\S]*<\s*\/\s*system-reminder\s*>/gi, "[REDACTED_PROMPT]")
  s = s.replace(/<\s*available_tools(?![\w-])[^>]*>[\s\S]*<\s*\/\s*available_tools\s*>/gi, "[REDACTED_TOOLS]")
  s = s.replace(/<\s*system(?![\w-])[^>]*>[\s\S]*<\s*\/\s*system\s*>/gi, "[REDACTED_PROMPT]")
  s = s.replace(/<\s*section(?![\w-])[^>]*>[\s\S]*<\s*\/\s*section\s*>/gi, "[REDACTED_PROMPT]")
  s = s.replace(/<\s*query(?![\w-])[^>]*>[\s\S]*<\s*\/\s*query\s*>/gi, "[REDACTED_PROMPT]")
  s = s.replace(/<\s*system-reminder(?![\w-])[\s\S]*$/i, "[REDACTED_PROMPT]")
  s = s.replace(/<\s*available_tools(?![\w-])[\s\S]*$/i, "[REDACTED_TOOLS]")
  s = s.replace(/<\s*system(?![\w-])[\s\S]*$/i, "[REDACTED_PROMPT]")
  s = s.replace(/<\s*section(?![\w-])[\s\S]*$/i, "[REDACTED_PROMPT]")
  s = s.replace(/<\s*query(?![\w-])[\s\S]*$/i, "[REDACTED_PROMPT]")
  s = s.replace(/\[System Instructions\][\s\S]*\[\/System Instructions\]/gi, "[REDACTED_PROMPT]")
  s = s.replace(/\[Context Note\][\s\S]*\[\/Context Note\]/gi, "[REDACTED_PROMPT]")
  s = s.replace(/\[Tool Definitions\][\s\S]*\[\/Tool Definitions\]/gi, "[REDACTED_TOOLS]")
  s = s.replace(/\[System Instructions\][\s\S]*$/i, "[REDACTED_PROMPT]")
  s = s.replace(/\[Context Note\][\s\S]*$/i, "[REDACTED_PROMPT]")
  s = s.replace(/\[Tool Definitions\][\s\S]*$/i, "[REDACTED_TOOLS]")

  // 显式凭据前缀与 Bearer / JWT
  s = s.replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer [REDACTED_TOKEN]")
  s = s.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]+)?/g, "[REDACTED_JWT]")
  s = s.replace(/\b(?:mv|sk|rk|pk|ak)[_-][A-Za-z0-9_-]{8,}\b/gi, "[REDACTED_TOKEN]")
  s = s.replace(/\bsk-[A-Za-z0-9._-]+/gi, "[REDACTED_TOKEN]")

  // 敏感键值（JSON 或 query/header 形态）
  s = s.replace(
    /(?<![A-Za-z0-9_-])("?(?:access_?token|refresh_?token|id_?token|api_?key|authorization|ual-access-[a-z-]+|uskey|openid|originopenid|guid|qimei\d*|cookie|secret|password|user_id|session_id|account_uuid|device_id|token|uin)"?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,&}]+)/gi,
    '$1"[REDACTED]"',
  )

  // 邮箱、手机号、长十六进制 ID（>=24 位）、长 base64/不透明 token（>=32 位无空格字母数字串）
  s = s.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[REDACTED_EMAIL]")
  s = s.replace(/(?<!\d)1[3-9]\d{9}(?!\d)/g, "[REDACTED_PHONE]")
  s = s.replace(/\b[0-9a-fA-F]{24,}\b/g, "[REDACTED_HEX]")
  s = s.replace(/[A-Za-z0-9+/=_-]{32,}/g, "[REDACTED_BLOB]")

  s = s.replace(/\s+/g, " ").trim()
  return s.length > maxChars ? `${s.slice(0, maxChars)}...` : s
}

/**
 * 解析上游错误响应，只提取安全诊断字段（status / code / type / msg / traceId）并生成脱敏片段。
 * 绝不把上游可能回显的 `input` / `messages` / `prompt` / `detail` 等原样写入证据。
 *
 * @param {number | string} status
 * @param {string} rawText
 */
export function parseAndSanitizeUpstreamError(status, rawText) {
  const safeText = typeof rawText === "string" ? rawText : ""
  let parsed = null
  if (safeText.trim().startsWith("{")) {
    try {
      parsed = JSON.parse(safeText)
    } catch {
      parsed = null
    }
  }

  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const errObj = parsed.error && typeof parsed.error === "object" ? parsed.error : null
    const rawCode = parsed.code ?? errObj?.code ?? null
    const upstreamCode =
      typeof rawCode === "number" || typeof rawCode === "string"
        ? redactDiagnosticText(rawCode, 64)
        : null
    const NumericOrStrCode =
      typeof rawCode === "number" && Number.isFinite(rawCode) ? rawCode : upstreamCode

    const rawType = parsed.type ?? errObj?.type ?? null
    const upstreamType = typeof rawType === "string" ? redactDiagnosticText(rawType, 64) : null

    const rawMsg = parsed.msg ?? parsed.message ?? errObj?.message ?? errObj?.msg ?? null
    const upstreamMsg = typeof rawMsg === "string" ? redactDiagnosticText(rawMsg, MAX_MSG_CHARS) : null

    const rawTrace = parsed.request_id ?? parsed.requestId ?? parsed.trace_id ?? parsed.traceId ?? null
    const traceId = typeof rawTrace === "string" ? redactDiagnosticText(rawTrace, 64) : null

    // 用白名单安全字段重建 bodySnippet，彻底阻断未知字段夹带回显正文
    const safeEnvelope = {}
    if (NumericOrStrCode !== null) safeEnvelope.code = NumericOrStrCode
    if (upstreamType) safeEnvelope.type = upstreamType
    if (upstreamMsg) safeEnvelope.msg = upstreamMsg
    if (traceId) safeEnvelope.trace_id = traceId

    const snippet =
      Object.keys(safeEnvelope).length > 0
        ? JSON.stringify(safeEnvelope).slice(0, MAX_SNIPPET_CHARS)
        : `{keys:${Object.keys(parsed).slice(0, 8).map((k) => redactDiagnosticText(k, 24)).join(",")}}`

    return {
      status,
      upstreamCode: NumericOrStrCode,
      upstreamType,
      upstreamMsg,
      bodySnippet: snippet,
    }
  }

  const redacted = redactDiagnosticText(safeText, MAX_SNIPPET_CHARS)
  return {
    status,
    upstreamCode: null,
    upstreamType: null,
    upstreamMsg: redacted ? redacted.slice(0, MAX_MSG_CHARS) : null,
    bodySnippet: redacted,
  }
}

/**
 * 提取请求体的纯结构画像（零正文、零用户标识）。
 * @param {unknown} json
 * @param {string | Record<string, any>} [endpointOrOptions]
 */
export function summarizeRequestShape(json, endpointOrOptions) {
  if (!json || typeof json !== "object" || Array.isArray(json)) {
    return {
      topKeys: [],
      unofficialTopKeys: [],
      hasTopSystem: false,
      hasTopInstructions: false,
      messageCount: 0,
      arrayContentMessageCount: 0,
      systemRoleIndices: [],
      midConversationSystemCount: 0,
      toolCount: 0,
      stream: false,
      wrapperTags: {
        foldedSystemXml: false,
        systemReminderXml: false,
        availableToolsXml: false,
        neutralEnvelope: false,
        nativeContractEnvelope: false,
      },
    }
  }
  const obj = /** @type {Record<string, any>} */ (json)
  const topKeys = Object.keys(obj).sort()
  const officialTopKeys = officialTopKeysFor(endpointOrOptions)
  const unofficialTopKeys = topKeys.filter((k) => !officialTopKeys.has(k))
  const msgs = Array.isArray(obj.messages) ? obj.messages : Array.isArray(obj.input) ? obj.input : []
  const systemRoleIndices = []
  let seenNonSystem = false
  let midConversationSystemCount = 0
  let arrayContentMessageCount = 0
  let foldedSystemXml = false
  let systemReminderXml = false
  let availableToolsXml = false
  let neutralEnvelope = false
  let nativeContractEnvelope = false

  const scanTextTags = (s) => {
    if (typeof s !== "string" || !s) return
    if (s.includes("<system>")) foldedSystemXml = true
    if (s.includes("<system-reminder>")) systemReminderXml = true
    if (s.includes("<available_tools>")) availableToolsXml = true
    if (
      s.includes("[System Instructions]") ||
      s.includes("[Context Note]") ||
      s.includes("[Tool Definitions]")
    ) {
      neutralEnvelope = true
    }
    if (s.includes('<section name="') || s.includes("<query>")) {
      nativeContractEnvelope = true
    }
  }

  for (let i = 0; i < msgs.length; i += 1) {
    const m = msgs[i]
    const isSys = Boolean(m && typeof m === "object" && (m.role === "system" || m.role === "developer"))
    if (isSys) {
      systemRoleIndices.push(i)
      if (seenNonSystem) midConversationSystemCount += 1
    } else if (m && typeof m === "object") {
      seenNonSystem = true
    }
    if (m && typeof m === "object") {
      if (Array.isArray(m.content)) {
        arrayContentMessageCount += 1
        for (const blk of m.content) {
          if (blk && typeof blk === "object" && typeof blk.text === "string") {
            scanTextTags(blk.text)
          }
        }
      } else if (typeof m.content === "string") {
        scanTextTags(m.content)
      }
    }
  }
  if (typeof obj.input === "string") scanTextTags(obj.input)

  return {
    topKeys,
    unofficialTopKeys,
    hasTopSystem: obj.system !== undefined,
    hasTopInstructions: typeof obj.instructions === "string" && obj.instructions.length > 0,
    messageCount: msgs.length,
    arrayContentMessageCount,
    systemRoleIndices: systemRoleIndices.slice(0, 32),
    midConversationSystemCount,
    toolCount: Array.isArray(obj.tools) ? obj.tools.length : 0,
    stream: Boolean(obj.stream),
    wrapperTags: {
      foldedSystemXml,
      systemReminderXml,
      availableToolsXml,
      neutralEnvelope,
      nativeContractEnvelope,
    },
  }
}

/** 证据路径里出现任意 `..` 路径段即拒绝（相对穿越与绝对穿越都不允许） */
function hasTraversalSegment(p) {
  return String(p)
    .split(/[\\/]+/)
    .some((seg) => seg === "..")
}

function isWithinDir(parent, child) {
  const rel = relative(parent, child)
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel)
}

function lstatOptional(p) {
  try {
    return lstatSync(p)
  } catch (err) {
    if (err && err.code === "ENOENT") return null
    throw err
  }
}

/**
 * 拒绝路径上我们可控范围内的符号链接：
 *   · 目标文件本身存在且是符号链接 → 拒绝；
 *   · 证据目录及其各级父组件是符号链接 → 拒绝（跳过根级系统符号链接如 macOS `/var`、`/tmp`）。
 *
 * @param {string} filePath
 */
function assertNoEvidenceSymlinks(filePath) {
  const target = lstatOptional(filePath)
  if (target && target.isSymbolicLink()) throw new Error("evidence target is a symlink")

  const dir = dirname(filePath)
  const resolvedDir = resolve(dir)
  const parts = resolvedDir.split(sep).filter(Boolean)
  let current = sep
  for (let i = 0; i < parts.length; i += 1) {
    current = join(current, parts[i])
    const st = lstatOptional(current)
    // 根级系统符号链接（如 macOS /var -> /private/var、/tmp -> /private/tmp）放行
    if (st && st.isSymbolicLink() && i > 0) throw new Error("evidence parent component is a symlink")
  }
}

/**
 * 校验显式传入或环境变量指定的证据路径：
 *   · 任何环境均拒绝含 `..` 穿越段的路径；
 *   · 非测试运行态（`!process.env.NODE_TEST_CONTEXT`）下只允许严格位于 `~/.cache/magpie` 内的绝对路径，
 *     拒绝相对路径与指向 `~/.cache/magpie` 之外的绝对路径。
 *
 * @param {string} raw
 * @returns {string}
 */
function validateExplicitEvidencePath(raw) {
  if (hasTraversalSegment(raw)) return ""
  if (process.env.NODE_TEST_CONTEXT) return raw
  if (!isAbsolute(raw)) return ""
  const cacheDir = resolve(join(homedir(), ".cache", "magpie"))
  const resolvedFile = resolve(raw)
  return isWithinDir(cacheDir, resolvedFile) ? resolvedFile : ""
}

/**
 * 解析本地 403 证据文件路径：
 *   1. `options.forbiddenEvidencePath` / `options.evidencePath` 显式传入时优先（传 `false` / `null` 显式关闭）；
 *   2. 环境变量 `MARVIS_403_EVIDENCE_PATH` 次之；
 *   3. `node --test` 运行期内未显式传路径则默认不落盘，避免离线单测污染本机 `~/.cache/magpie`；
 *   4. 真实运行态落入 `~/.cache/magpie/marvis-403-evidence.json`。
 *
 * 任何显式/环境变量/默认路径包含 `..` 穿越段一律拒绝（返回 `""`）；非测试环境下所有显式、
 * 环境变量及默认路径均须为绝对路径且严格位于 `~/.cache/magpie` 内。
 *
 * @param {any} [options]
 * @returns {string}
 */
export function resolveEvidencePath(options) {
  const explicit = options?.forbiddenEvidencePath ?? options?.evidencePath
  if (explicit === false || explicit === null) return ""
  if (typeof explicit === "string" && explicit.trim()) {
    return validateExplicitEvidencePath(explicit.trim())
  }
  if (typeof process.env.MARVIS_403_EVIDENCE_PATH === "string" && process.env.MARVIS_403_EVIDENCE_PATH.trim()) {
    return validateExplicitEvidencePath(process.env.MARVIS_403_EVIDENCE_PATH.trim())
  }
  if (process.env.NODE_TEST_CONTEXT) return ""
  const cacheDir = join(homedir(), ".cache", "magpie")
  const candidate = join(cacheDir, DEFAULT_EVIDENCE_FILENAME)
  if (hasTraversalSegment(candidate)) return ""
  const resolvedDir = resolve(cacheDir)
  const resolvedFile = resolve(candidate)
  return isWithinDir(resolvedDir, resolvedFile) ? candidate : ""
}

/**
 * 将一次最终 403 的脱敏观测证据原子写入本地缓存文件（失败静默，绝不影响主请求返回）。
 *
 * 安全约束：
 *   · 临时文件名带 `pid + 6 字节随机 hex`，用 `O_CREAT | O_EXCL | O_NOFOLLOW` 打开并 `fchmod(0600)`，
 *     防止预置可预测路径符号链接覆写任意文件、并发 403 撞名；
 *   · 自动创建的专用证据目录为 `0700`（仅在本次创建时 chmod，不改宿主已有的共享目录权限）；
 *   · 目标 / 父路径符号链接与 `..` 穿越一律拒绝。
 *
 * @param {Record<string, any>} entry
 * @param {any} [options]
 * @returns {string} 实际写入路径；未写入时返回 `""`
 */
export function recordForbiddenEvidence(entry, options) {
  const filePath = resolveEvidencePath(options)
  if (!filePath) return ""
  let tmpPath = ""
  let fd
  let renamed = false
  try {
    if (hasTraversalSegment(filePath)) return ""
    assertNoEvidenceSymlinks(filePath)

    const dir = dirname(filePath)
    const existingDir = lstatOptional(dir)
    if (!existingDir) {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      try {
        chmodSync(dir, 0o700)
      } catch {
        /* 某些文件系统不支持 chmod，不影响写入 */
      }
    }
    assertNoEvidenceSymlinks(filePath)

    let history = []
    try {
      const prev = JSON.parse(readFileSync(filePath, "utf8"))
      if (Array.isArray(prev?.history)) history = prev.history
    } catch {
      /* 首次写入或旧文件损坏时重建 */
    }
    const { shortCircuited, ...cleanEntry } = entry ?? {}
    const head = history[0]
    const isSameFailoverShortCircuit =
      Boolean(shortCircuited) &&
      head &&
      typeof head === "object" &&
      cleanEntry?.budget?.callerHash &&
      cleanEntry.budget.callerHash !== "unhashed" &&
      head?.budget?.callerHash === cleanEntry.budget.callerHash

    // 同一次 failover 的后续短路账号只原地合并预算计数，不覆盖首账号完整 L0..L5b 轨迹；
    // 若当前队首已不是同一 callerHash（无关请求），短路记录直接跳过不刷屏。
    if (shortCircuited && !isSameFailoverShortCircuit) {
      return filePath
    }

    let latest = cleanEntry
    let nextHistory
    if (isSameFailoverShortCircuit) {
      latest = {
        ...head,
        lastShortCircuitAt: cleanEntry.at,
        budget: {
          ...head.budget,
          ...cleanEntry.budget,
        },
      }
      nextHistory = [latest, ...history.slice(1)].slice(0, MAX_EVIDENCE_HISTORY)
    } else {
      nextHistory = [cleanEntry, ...history].slice(0, MAX_EVIDENCE_HISTORY)
    }

    const payload = {
      updatedAt: cleanEntry.at,
      latest,
      history: nextHistory,
    }
    tmpPath = `${filePath}.tmp.${process.pid}.${randomBytes(6).toString("hex")}`
    const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0)
    fd = openSync(tmpPath, flags, 0o600)
    try {
      fchmodSync(fd, 0o600)
      chmodSync(tmpPath, 0o600)
    } catch {
      /* 某些文件系统不支持 fchmod/chmod */
    }
    writeFileSync(fd, `${JSON.stringify(payload, null, 2)}\n`, "utf8")
    try {
      fsyncSync(fd)
    } catch {
      /* ignore */
    }
    closeSync(fd)
    fd = undefined
    renameSync(tmpPath, filePath)
    renamed = true
    return filePath
  } catch {
    return ""
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        /* ignore */
      }
    }
    if (tmpPath && !renamed) {
      try {
        unlinkSync(tmpPath)
      } catch {
        /* ignore */
      }
    }
  }
}
