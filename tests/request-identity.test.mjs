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
  assert.match(id.busInfo, /marvisConversationID=conv_abc/)
  assert.match(id.busInfo, /marvisResponseID=resp_def/)
  assert.match(id.busInfo, /model=main-auto/)
  assert.match(id.busInfo, /nonce=nonce-1/)
  assert.match(id.busInfo, /originOpenID=openid-1/)
})

test("loginType 恒为 6（LOGIN_TYPE_PC_MARVIS）：账号的 QC/WX 码不参与，否则 4100404 风控", () => {
  for (const acct of [{ openid: "o", loginType: "1" }, { openid: "o", loginType: "2" }, { openid: "o" }]) {
    assert.equal(requestIdentity(acct).loginType, "6")
    assert.equal(requestIdentity(acct, { loginType: "1" }).loginType, "6")
  }
})
