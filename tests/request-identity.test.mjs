import test from "node:test"
import assert from "node:assert/strict"
import { requestIdentity } from "../src/marvis/protocol.mjs"

test("requestIdentity 把同一组 id 写进 bus_info", () => {
  const id = requestIdentity(
    { openid: "openid-1", loginType: "2" },
    { model: "main-auto", nonce: "nonce-1", conversationId: "conv_abc", responseId: "resp_def" },
  )
  assert.equal(id.agentTag, "main")
  assert.equal(id.scene, "agent_chat")
  // 2026-12-17 线格式抓包：主 chat 的 Ual-Access-Login-Type 恒为 6（LOGIN_TYPE_PC_MARVIS），
  //   与账号自己的 QC/WX 码（1/2）不同；两边混用会让 uskey 与头绑错身份 → 4100404
  assert.equal(id.loginType, "6")
  assert.match(id.busInfo, /marvisConversationID=conv_abc/)
  assert.match(id.busInfo, /marvisResponseID=resp_def/)
  assert.match(id.busInfo, /model=main-auto/)
  assert.match(id.busInfo, /nonce=nonce-1/)
  assert.match(id.busInfo, /originOpenID=openid-1/)
})
