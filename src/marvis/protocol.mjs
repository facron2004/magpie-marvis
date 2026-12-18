// Marvis 上游协议 —— 请求头与签名
//
// 两个上游，两套鉴权，**不要混**：
//   /v1/chat/completions  模型网关 → Ual-Access-Openid/Access-Token/Login-Type/Guid
//                                       + Ual-Access-MarvisExt（uskey 指纹）。不要签名。
//   /v3/*                 业务接口 → 要 md5(query + timestamp + accessKey + nonce) 签名。
//
// 模型网关的 UA 必须是 `AsyncOpenAI/Python 2.32.0`（Marvis agent 自己的）。
// 换成浏览器 UA 或 magpie 自己的 UA 都可能被 4100404 风控拦下。
//
// 重点（2026-11-17 之后）：uskey 不是随机串，必须按本次请求的 bus_info 用 Beacon SDK 现算：
//   marvisAgentTag=main
//   &marvisConversationID=conv_<32hex>
//   &marvisResponseID=resp_<32hex>
//   &marvisScene=agent_chat
//   &model=<槽位名>
//   &nonce=<uuid>
//   &originOpenID=<openid>
// 这套值同时写进 Marvis-* 请求头和 Ual-Access-MarvisExt.uskey 的生成上下文。

import { createHash, randomUUID } from "node:crypto"
import { ACCESS_KEY, BUSINESS_ID, CLIENT, BROWSER_UA, BASE } from "../context.mjs"
import { uskeyOf, qimei36 } from "./fingerprint.mjs"

function hex32() {
  return randomUUID().replace(/-/g, "")
}

/**
 * 官方客户端发 chat 时 `Ual-Access-Login-Type`、ext.qimei36、uskey 票里的 login_type 恒为 `6`
 * （agent 里的 `LOGIN_TYPE_PC_MARVIS`），与账号是 QQ 还是微信登录无关。
 */
const LOGIN_TYPE_PC_MARVIS = "6"

/**
 * 本次请求的 Marvis 上下文。
 *
 * 每次调用都生成新的 conv / resp / nonce；同一请求内 busInfo 与后续请求头共用这一份，
 * 不能中途再生成第二套，否则 uskey 与头对不上。
 *
 * @param {{ openid?: string }} acct
 * @param {{ scene?: string, agentTag?: string, model?: string, conversationId?: string, responseId?: string, nonce?: string }} [opts]
 */
export function requestIdentity(acct, opts = {}) {
  const agentTag = opts.agentTag || process.env.MARVIS_AGENT_TAG || "main"
  const scene = opts.scene || process.env.MARVIS_SCENE || "agent_chat"
  const model = opts.model || "main-auto"
  const conversationId = opts.conversationId || `conv_${hex32()}`
  const responseId = opts.responseId || `resp_${hex32()}`
  const nonce = opts.nonce || randomUUID()
  // ⚠ 只认 `6`：账号自己的 QC/WX 码（1/2）是**登录态**的类型，拿它发 chat 会让 uskey 票
  //   和 Ual-Access-Login-Type 绑错身份 → 4100404 风控（2026-12-17 实测：改成 6 才过风控）。
  const loginType = String(process.env.MARVIS_LOGIN_TYPE || LOGIN_TYPE_PC_MARVIS)
  const busInfo = [
    `marvisAgentTag=${agentTag}`,
    `marvisConversationID=${conversationId}`,
    `marvisResponseID=${responseId}`,
    `marvisScene=${scene}`,
    `model=${model}`,
    `nonce=${nonce}`,
    `originOpenID=${acct?.openid ?? ""}`,
  ].join("&")
  return { agentTag, scene, model, conversationId, responseId, nonce, loginType, busInfo }
}

/**
 * 模型网关要求的 `Ual-Access-MarvisExt` 值。
 *
 * 字段顺序照抄官方客户端：qimei36 / osVersion / guid / uskey / nonce / reqScene / taskType /
 * clientVersion / clientPlatform / clientPlatformVersion / subScene / isIoa。
 * JSON 必须紧凑（不能有空格）；服务端按原文字符串校验。
 *
 * @param {{ guid?: string, clientVersion?: string }} acct
 * @param {{ busInfo: string, nonce: string, loginType?: string }} identity
 * @returns {Promise<string>}
 */
export async function marvisExt(acct, identity) {
  const uskey = await uskeyOf(acct, identity)
  const qimei = qimei36({
    guid: acct?.guid ?? "",
    login_openid: acct?.openid ?? "",
    // SDK 侧用**账号自己的** QC/WX 码（1/2），别用 chat 的 `6` —— 见 fingerprint.mjs uskeyOf 的说明
    login_type: acct?.loginType ?? identity?.loginType ?? "6",
  })

  const ext = {
    ...(qimei ? { qimei36: qimei } : {}),
    osVersion: process.env.MARVIS_OS_VERSION || "Windows-10-10.0.26200",
    guid: acct?.guid ?? "",
    // ⚠ 官方 ext 里**没有 originOpenID**（2026-12-17 从 MarvisAgent 内存抓到的真实 ext 逐字段核对：
    //   qimei36 / osVersion / guid / uskey / nonce / reqScene / taskType / clientVersion /
    //   clientPlatform / clientPlatformVersion / [subScene] / isIoa）。上游按字面字符串校验，
    //   多一个字段同样会被判风控（403 4100404）——originOpenID 只在 uskey 票的 businfo 里。
    uskey,
    nonce: identity.nonce,
    // 主 chat 是 0；memory 那类子场景才是 1（官方样本：主 chat reqScene 0，mem_episode_* reqScene 1）
    reqScene: Number(process.env.MARVIS_REQ_SCENE ?? 0),
    taskType: "user",
    // ⚠ clientVersion 是 **agent 版本**（1.60.3800.870），clientPlatformVersion 才是 app 版本（1.60.3800.92）
    clientVersion: process.env.MARVIS_CLIENT_VERSION || "1.60.3800.870",
    clientPlatform: process.env.MARVIS_CLIENT_PLATFORM || "Windows",
    clientPlatformVersion: process.env.MARVIS_CLIENT_PLATFORM_VERSION || "1.60.3800.92",
    // ⚠ subScene 必须在 isIoa **前面**：上游按 ext 的字面顺序校验，顺序错了会被判风控。
    ...(process.env.MARVIS_SUB_SCENE ? { subScene: process.env.MARVIS_SUB_SCENE } : {}),
    isIoa: false,
  }
  return JSON.stringify(ext)
}

/**
 * 模型网关的完整请求头。
 *
 * @param {{ openid: string, accessToken: string, guid: string, loginType?: string, clientVersion?: string }} acct
 * @param {{ scene?: string, agentTag?: string, model?: string, conversationId?: string, responseId?: string, nonce?: string }} [opts]
 * @returns {Promise<Record<string, string>>}
 */
export async function llmHeaders(acct, opts = {}) {
  const identity = requestIdentity(acct, opts)
  const ext = await marvisExt(acct, identity)
  return {
    Accept: "application/json",
    "Content-Type": "application/json",
    "User-Agent": CLIENT,
    "X-Stainless-Lang": "python",
    "X-Stainless-Package-Version": "2.32.0",
    "X-Stainless-OS": "Windows",
    "X-Stainless-Arch": "other:amd64",
    "X-Stainless-Runtime": "CPython",
    "X-Stainless-Runtime-Version": "3.11.9",
    "X-Stainless-Async": "async:asyncio",
    "X-Stainless-Raw-Response": "true",
    // 官方（openai SDK 2.32.0）这两个头是小写
    "x-stainless-read-timeout": "600.0",
    "x-stainless-retry-count": "0",
    Authorization: "Bearer placeholder",
    "Ual-Access-Openid": acct.openid,
    "Ual-Access-Access-Token": acct.accessToken,
    "Ual-Access-Login-Type": identity.loginType,
    "Ual-Access-Guid": acct.guid ?? "",
    "Ual-Access-Requestid": identity.responseId,
    "Marvis-AgentTag": identity.agentTag,
    "Marvis-Conversation-ID": identity.conversationId,
    "Marvis-Response-ID": identity.responseId,
    "Marvis-Scene": identity.scene,
    // ⚠ 官方请求头里没有 Marvis-Model-Level（2026-12-17 线格式抓包核对），多发会被判风控
    "Marvis-Protocol-Version": "1000",
    "X-Device-GUID": acct.guid ?? "",
    "Ual-Access-MarvisExt": ext,
  }
}

/**
 * `/v3/*` 业务接口的签名。
 *
 * 逆向自 Marvis 主进程：md5(query + timestamp + accessKey + nonce)，
 * accessKey 硬编码在渲染层（`fpzkeTlcGLVP37qiOWd29MyaOqaJYxMi`）。
 *
 * @param {string} query 签名原文 —— GET 是查询串（不含 `?`），POST 是 JSON body
 * @param {string} timestamp 毫秒时间戳
 * @param {string} nonce 4 位随机数
 * @returns {string} 32 位小写 hex
 */
export function ualSignature(query, timestamp, nonce) {
  return createHash("md5").update(query + timestamp + ACCESS_KEY + nonce).digest("hex")
}

/**
 * `/v3/*` 业务接口的完整请求头。
 *
 * @param {{ openid: string, accessToken: string, guid: string, loginType?: string }} acct
 * @param {{ query: string, method?: string }} opts
 * @returns {Record<string, string>}
 */
export function businessHeaders(acct, { query, method = "GET" }) {
  const timestamp = String(Date.now())
  const nonce = String(1000 + Math.floor(Math.random() * 9000))
  return {
    Accept: "*/*",
    "Content-Type": "application/json; charset=utf-8",
    "User-Agent": BROWSER_UA,
    "Ual-Access-Businessid": BUSINESS_ID,
    "Ual-Access-Timestamp": timestamp,
    "Ual-Access-Nonce": nonce,
    "Ual-Access-Signature": ualSignature(query, timestamp, nonce),
    "Ual-Access-Guid": acct.guid ?? "",
    "Ual-Access-Access-Token": acct.accessToken,
    "Ual-Access-Login-Type": acct.loginType ?? "1",
    "Ual-Access-Openid": acct.openid,
    ...(method === "POST" ? {} : {}),
  }
}

/** 模型网关地址 */
export const CHAT_URL = `${BASE}/v1/chat/completions`
