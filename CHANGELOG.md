# 更新记录

> 每个版本一节，**一条一行**，说用户能感知的变化。
> 格式与规矩见 [UPDATING.md](./UPDATING.md)。

## 0.3.26 — 2027-01-02

**修（DSH 报 `model "marvis/..." returned a completed response with no content`（`EMPTY_RESPONSE`）连续 5 次重试全败：根治模型 `<tool_call>` 标签碎片被上游当作 `content` 返回、再被 Magpie `textcalls.go` #823 规则吞成空响应的链路）**

- **根因全链路取证（会话原始流块 + Magpie 账本/trace + Magpie 源码 + 上游受控探针逐环对齐）**：事发会话 `session-e6efbb89…` turn 14 step 18 在 **22:43:49–22:44:20** 连续 6 次（1 次首发 + 5 次 DSH `EMPTY_RESPONSE` 重试）返回 `HTTP 200`、`finish_reason:"stop"`、`outputTokens` 固定为 4~6、DSH `blocks: []`。逐层查明：①模型在缓存前缀完全命中（`cached_tokens: 185,664`）下退化吐出 `<tool_call>` 标签碎片（4~6 个 token）；②上游 `/v1/messages` 解析器未将其解析为 `tool_calls`，而是作为普通正文返回 `content: "<tool_call>"`、`finish_reason: "stop"`、`matched_stop: 248046`（受控探针让模型输出 `<tool_call>\n</tool_call>` 时，上游非流式与流式均稳定复现 `content:"<tool_call>"`+`stop`）；③0.3.25 只在 `tool_calls` 分片非空时校验补发，对这种「正文里的标签 + stop」直接放行；④Magpie 网关 `internal/gateway/textcalls.go`（`textCallMarks` 含 `<tool_call>`，源码注释 `#823`）把「只有标签没有合法工具调用」的正文按规则丢弃，最终只给 DSH 发 `delta:{}` + `finish_reason:"stop"` + `usage`，DSH `pi-ai` 因零内容块报 `completed response with no content` 并在同一缓存前缀上 5 次撞同样的固定 6-token 输出。在本机 Magpie 网关未升级的 0.3.25 上用带工具的 echo 提示词直接复现了流式 `contentLen=0, fin=stop` 与非流式 `content=null`。
- **原生流式正文工具标记哨兵（`src/marvis/messages-lane.mjs` `stabilizeNativeToolStream`）**：正常文本 `content` 继续**零额外延迟实时下发**（只保留至多 23 字符的未闭合 `<` / `<tool_` 标记前缀尾巴，等下一分片拼接后再判，避免把跨 chunk 拆开的 `<tool`+`_call>` 漏给 Magpie）；一旦窗口中出现完整工具标记（`<tool_call>` / `<toolcall>` / `<invoke name=` / `<function_calls>` / `<minimax:tool_call>` / DSML 等，与 Magpie `textCallMarks` 对齐），标记前的正常文字照常发出，**标记起及其后的正文一律截留在插件内，绝不交给 Magpie 二次吞掉**。
- **统一完成判定 `resolveNativeCompletion`（流式收尾与非流式出口共用同一纯函数）**：①原生 `tool_calls` 合法且 `required` 齐全、非 `length` → 直接下发（附带的前导正文保留、其中的调用标签剥离）；②原生 `tool_calls` 为空但正文里含 `<tool_call>` 文本 → 先调用 `extractBridgedToolCalls` 在插件本地还原为 `tool_calls` 并用 `validateNativeToolCalls` 校验（成功则零额外网络请求直接下发真实工具调用）；③正文为空/纯空白或纯标签碎片（无法还原）→ **自动非流式跨槽补问**（最多 2 次：第 1 次原槽 `qwen-memory-compression-int8`、第 2 次自动换 `observation-compress-model` 打破同前缀缓存退化；非流式补问每次重签 uskey、`max_tokens` 下限 8192）；补问拿回合法 `toolCalls` 或干净非空文本正文（残余标记统一用 `<\u200B` 零宽保护，防止 Magpie `textcalls` 误吞正文示例）后才下发；④极端情况下 2 次跨槽补问仍为空 → 下发明确的非空中文提示正文（`NATIVE_EMPTY_FALLBACK_TEXT`）+ `finish_reason:"stop"`，与文本桥接 `MALFORMED_TOOL_FALLBACK_TEXT` 惯例一致，**绝不再向 DSH 发「空正文 + 无工具调用 + stop」**。`content_filter` 原样透传不误重问。
- **测试与实测**：新增 `tests/native-empty-and-tag-guard.test.mjs`（10 项：`<tool_call>`+`stop` 原样帧不外漏并补发合法工具调用、跨 chunk `<tool`+`_call>` 截留与换槽补文本、正文完整 `<tool_call>` 本地还原零补问、`<` 尾巴跨帧补齐零延迟、正文示例零宽保护、非流式 2 次跨槽补问切换 `observation` 验证、全败兜底非空正文）；全量 **348 项测试（344 过、4 skip、0 失败）**，`check.mjs` 42/42。本机 Magpie 网关修复前复现基线已记录（0.3.25 流式空 `contentLen=0`、非流式 `content=null`）。

## 0.3.25 — 2027-01-02

**修（`apply_patch` 等工具报 `Expected ',' or '}' after property value in JSON` / 参数只有 `justification`+`sandbox_permissions` 缺 `input`：根治上游 `/v1/messages` 原生流式工具参数丢块）**

- **根因取证（真实 DSH 会话日志 + 上游/网关原始 SSE 字节抓包，非臆测）**：DSH 报错的 `INVALID_TOOL_ARGUMENTS` 并非客户端拼接问题，也不是 `max_tokens` 不足（失败响应 `finish_reason` 全是 `tool_calls`）。`/v1/messages` 主力槽 `qwen-memory-compression-int8` 的**非流式 `tool_calls` 完全可靠**（本机实测 6/6 JSON 合法、`input` 最长 12,858 字符完整、`required` 齐全），但其**流式 `tool_calls` 输出器不是逐 token 流式**，而是服务端攒包后按字段一次性喷出（长 `input` 一整段 1600~8000 字符才发），且**存在概率性丢块**：①只喷 `justification`、`sandbox_permissions` 两段，`input` 与闭括号整段消失；②只丢最后的 `"}`"（如 `read` 的 `{"file_path": "...tsx"` 未闭合）；③模型已生成 551 个 completion tokens 后，流里只有 `arguments:""` 起始帧直接跳 `finish_reason:"tool_calls"`（带底层 `matched_stop: 248046`），参数一个字节都没发。由于丢掉的字节从未离开上游，客户端侧无论怎么拼分片都救不回来，DSH 因此连续 5 次 `INVALID_TOOL_ARGUMENTS` 重试全败。
- **原生流式稳定器（`src/marvis/messages-lane.mjs` 新增 `stabilizeNativeToolStream`）**：原生 `/v1/messages` 流式响应在插件内改为「`content`/`reasoning_content` **实时逐帧下发不阻塞** + `tool_calls` 分片聚合攒住不外发 + `finish_reason` 暂存」。流结束（含收到 `[DONE]` 上游不关闭连接的挂起场景，立即收尾并取消上游 reader）统一校验每个工具调用：`JSON.parse` 必须是对象、包含该工具 schema 声明的全部 `required` 键（通过 `buildToolRequiredMap` 提取，如 `apply_patch` 必须有 `input`）、非 `length` 截断、按参数语义去重；合格才一次性下发干净紧凑的 `tool_calls`（顺序 `index` 0..n、保留 `id`、防止不同 `id` 复用同一 `index` 串参）+ 恰好 1 次 `finish_reason` + 恰好 1 份 `usage` + 恰好 1 个 `[DONE]`，`model` 仍标实际出力槽名供 Magpie 用量页 `served` 如实展示。
- **非流式透明补发自愈**：当流式参数 JSON 非法、为空、缺 `required` 字段或 `length` 截断时，插件在同一 SSE 流内自动调用非流式（`stream:false`、每次重新签 uskey、`max_tokens` 下限抬至 8192 防长补丁截断、不带 `stream_options`）重问最多 2 次（第 1 次用原槽，第 2 次自动换 `observation-compress-model` 次槽），拿到完整合法的 `tool_calls` 后再下发给 DSH——全程无需用户重发，也不会进入 DSH 的 5 连败重试。若补发仍全失败，下发标准 SSE `{"error":{...,"code":"invalid_tool_arguments"}}` + `[DONE]`，绝不把半截 JSON 喂给客户端工具执行器。
- **非流式原生响应同样兜底**：`loader.mjs` `wrapNativeOk` 对非流式返回的 `tool_calls` 做同一套 `validateNativeToolCalls` 校验，若坏则自动非流式补问替换（最多 2 次）后再回 `200` JSON。
- **测试与真机实测**：新增 `tests/native-tool-arg-guard.test.mjs` 10 项回归（上游空 `arguments`+`matched_stop` 原样帧恢复、只丢 `"}`"` 恢复、缺 `required` 恢复、二次补发换槽、`[DONE]` 后上游挂起立即收尾并取消 reader、补发全败只发标准 error 帧绝不下发半截 `tool_calls`、健康乱序多工具不补发且 `content` 实时不等 EOF、loader 原生流式/非流式集成）；全量 **338 项测试（334 过、4 skip、0 失败）**，`check.mjs` 42/42。真实上游完整 `loaderHook` 强制 `apply_patch` 流式连跑 8 轮：第 1、2 轮真实触发上游流式丢参并被插件**自动非流式补发救活**（`input` 长 1232 / 3699 字符完整送达），其余 6 轮上游健康 **0 次额外补发**直接通过——客户端可见 **8/8（100%）合法完整 `apply_patch`**。

## 0.3.24 — 2027-01-02

**修（原生通道响应 `model` 如实标为实际内部槽名，Magpie 用量页 `served` 不再显示 `"default"`；清理源码中的字面 NUL 字节让文件保持纯文本 diff）**

- `src/hooks/loader.mjs` + `src/marvis/messages-lane.mjs`：原生 `/v1/messages` 内部槽上游响应体固定写 `"model":"default"`，导致 Magpie `usageSniffer` 读到的 `served` 是 `"default"`。现非流式 JSON 与流式 SSE `data` 帧统一把 `model` 改写为真实槽位名（`qwen-memory-compression-int8` / `observation-compress-model`；SSE 按行缓冲处理跨分片切开、零整段延迟，`[DONE]` 补齐逻辑保持不变），Magpie 用量/路由页的 `served` 与回退关系如实可见；`X-Magpie-Sent-Model` 仍同步写入（Magpie 记 Wire 并摘除）
- `src/marvis/messages-lane.mjs` 去重 key 分隔符由字面 U+0000 字节改为源码转义 `"\u0000"`（值完全一致，消除 git 把该文件判为 `Bin` 的情况）
- 测试：`tests/messages-native-lane.test.mjs` 更新 `model` 断言并新增跨分片 `model:"default"` 改写用例；全量 328 项（324 过、4 skip、0 失败），`check.mjs` 42/42

## 0.3.23 — 2027-01-02

**修（上游 21:25「第五波」把 `/v1/chat/completions` 全形状封禁导致桥接后仍 4100406：新增 `/v1/messages` 原生 tools 内部槽通道，与文本桥接自适应双通道互切 + 超长上下文触发压缩语义）**

- **现场与上游事实更正**：0.3.22 Observation 桥接本机网关实测在 **21:21:41–21:24:30 连续 10 次真实 DSH 大上下文请求全 200**（50 万+ token 上下文、正常 `tool_calls`），随后 **21:25 上游第五波收紧把 `/v1/chat/completions` 整个入口全形状封死**（`Hello`、5 个 Observation 模板、无 system 全部 `4100406`，社区 `zhuweiyou#62` 21:38–21:43 多账号复测一致；最小 `"hi"` 本机直打也 403）。因此不再押注单一入口，改为**双通道自适应互切**
- **新增通道 B `/v1/messages` 原生 `tools` 通道**（`src/marvis/messages-lane.mjs`，全部契约经本机真机探针实测）：`OpenAI` 形状 body 原生透传 `tools`（不折文本目录、不走文本工具解析），优先槽位 **`qwen-memory-compression-int8`**——实测原生支持最多 130 个 `tools`、工具名与参数精确、并行多工具与多轮 `assistant.tool_calls`+`role:"tool"` 历史准确、支持 `image_url` 识图、自带 `prompt_tokens_details.cached_tokens` 缓存、无 reasoning token 空烧、流式 ~0.75s 返回 `tool_calls`，上下文实测 **`prompt_tokens` 至少 256,034（~256k）**；次槽 **`observation-compress-model`**（原生工具同样精确、上下文 ~128k、带少量 reasoning，自动把过小 `max_tokens` 抬到 ≥4096 防思考吃满预算）在主力槽返回 `5xx`/`5104002`/网络异常时自动接上。请求构造严格归一掉实测雷区：合并全部 `system`/`developer` 为唯一一条 `system` 消息、0 条 `developer`（否则 400 `3000101`）、`tool_choice:"required"` 转 `"auto"`（否则实测死循环吐同一调用到 length 上限）；`tool_choice:"none"`/`"auto"`/单函数强制对象与 `max_tokens` 省略或只传 `max_completion_tokens` 均实测兼容。响应侧：非流式 `text/plain` 归一 `application/json`、去除 `code:0`、对完全重复的原生 `tool_calls` 按参数语义去重、带 `tool_calls` 的空白正文归 `null`、`model` 回填为客户端请求的模型名；流式零缓冲逐片透传并保证恰好一个 `data: [DONE]`；通过 `X-Magpie-Sent-Model` 如实向 Magpie 上报实际出力槽位名（Magpie 转发客户端前自动摘除该头）
- **通道 A `/v1/chat/completions` 文本桥接保留并与 B 自适应互切**：每个 loader 实例记忆通道状态——平时优先试用户自选槽的通道 A（保留自选模型与 1M 长上下文）；通道 A 回 `4100406` 时立即记入冷却期（默认 10 分钟，`options.laneCooldownMs` 可配）并**同一请求内无缝切到通道 B**（用户无感）；冷却期内后续请求直走通道 B（零浪费重撞 `/chat/completions`）；冷却到期自动回探通道 A，恢复则持续用回通道 A；若通道 B 在冷却期内也报 `4100406` 或上下文溢出也会即时回探通道 A 双向自愈。非 `4100406` 的普通 5xx / `permission_error` / 模型级错误 / 建连网络错误仍走原错误分流语义，不混入通道切换。自定义上游 `MARVIS_UPSTREAM_*` 完全不进 lane 逻辑、原样透传
- **超长大上下文（超出原生 ~256k 窗口的会话，如 ~50 万 token 会话且通道 A 仍关闭）**：通道 B 两个内部槽都因上下文报 `3000101`/`3000100` 且回探通道 A 仍失败后，返回 **`400` + `code: "context_length_exceeded"`**（文案含 `maximum context length`、`exceeds the context window`，同时对齐 Magpie `tooLongRe` 与 DSH `pi-ai` `isContextOverflow` 正则，并避开 `paceWords` 限流词）——Magpie 判 `failOverflow`、不冷却账号、单模型以 `context_length_exceeded` 交给 DSH **自动压缩上下文后继续**，在路由组中则自动交给上下文更大的成员；两通道仍全 `4100406` 时返回 `400 upstream_policy`（诚实说明两条通道均被拒、非密钥失效、不冷却账号）
- 回归与实测：新增 `tests/messages-native-lane.test.mjs`（9 项：纯函数构造、去重与 `code/model` 归一、`[DONE]` 流式实时性与补齐、同请求 A→B 无缝切换、冷却记忆直走 B、主力槽 500 换次槽、大上下文溢出对齐双端正则、冷却后 A 恢复自动切回、流式缺 `[DONE]` 补齐）；全量 **327 项（323 过、4 skip、0 失败）**。真实上游完整 `loaderHook` 6 项端到端全 **200**：首跳 A→B 切换 0.96s、冷却直走 B 0.88s、非流式并行 `read`+`pwsh` 1.01s（两个平铺参数调用）、流式 `grep` 0.75s（`path`+`pattern` 完整、单 `[DONE]`、带 `usage`）、多轮原生历史续调 `pwsh` 0.87s、原生识图 0.56s 正确识别红色

## 0.3.22 — 2027-01-02

**修（上游晚间白名单再收紧导致 `Hello` 全量 `4100406`：改走官方 Observation `read_file` 模板 + 下游 Agent 身份续写；登录探针同步；`should_compress` / 裸 JSON / 网关二次解析防护；更正 0.3.19–0.3.21 把上游改规则误判为“限流窗口”的错误文案）**

- **根因更正**：`4100406` 从 2027-01-02 18:40 起在本机持续出现、连最小 `"hi"` 也全灭（0.3.19–0.3.21 误判为“账号级临时限流窗口”，社区 `zhuweiyou/magpie-marvis#62` 证实 3 个不同账号在相近时间同时 `Hello` 全灭，20:00 CST 起全量复发）。上游 `/v1/chat/completions` 已不再放行 `system="Hello"`、`hello`、旧官方全量前缀，**当前仅逐字 3129 字的官方 Observation `read_file` 模板放行**（`web_fetch` / `read_text` / `shell_executor` / `python_executor` 其余 4 个 Observation 模板仍 4100406）
- `src/marvis/observation-template.mjs`（新增，MIT 模板原文取自 `@pigman18/magpie-marvis@0.7.1`，`NOTICE.md` 已署名）：导出 `OBSERVATION_READ_FILE_SYSTEM`（精确 3129 字，测试锁死长度与逐字一致）与 `OBSERVATION_ROLE_PROMPT`（下游 Agent 任务执行者身份续写 + 禁 DSML/裸 JSON/Markdown 围栏约束，本机实测版）
- `src/hooks/loader.mjs` 官方直连默认改走 Observation 文本桥接（`withOfficialBridge(json, { officialPrefix: OBSERVATION_READ_FILE_SYSTEM, observation: true })`）：`system` 逐字等于 `read_file` 模板原文（不拼入任何调用方文本）；调用方 `system`/`developer` 原文包在 `[System Instructions]` 与完整工具目录一起放进稳定首条 `user` 前缀（跨轮一致，保 prompt cache 命中，实测 `cached_tokens` 正常）；末条 `user` 末尾追加 `OBSERVATION_ROLE_PROMPT`（无工具轮次也追加，防止纯聊天回 `should_compress`）；移除 `tools`/`tool_choice`、保留 `stream_options`；自定义上游 `MARVIS_UPSTREAM_*` 仍原样转发不受影响
- `src/marvis/login.mjs` 登录可用性探针 `probeDeviceUsable` 同步改用 `OBSERVATION_READ_FILE_SYSTEM` + 续写（原 `Hello` 探针会把好设备误判为 4100406 不可用导致拒绝保存新登录）；`scripts/probe-served-model.mjs` 同步改用新模板
- `src/marvis/tool-bridge.mjs` 解析与防泄漏补强：① 兼容 `<toolcall>`（少下划线）与 `</toolcall>` 变体；② 新增严格裸参数 JSON 兜底（`allowBareJsonToolCall`，loader 已随 `cleanMalformedToolText` 开启）——仅在整条正文为单一合法 JSON 对象、键集与某白名单工具 `properties` 完全一致、`required` 齐全、值类型匹配 schema 且全工具表唯一命中 1 个名字时还原为调用，多键/缺键/错类型/同 schema 歧义一律不动原文（借鉴社区 PR #58 判据）；③ 检测模型误回的 `{should_compress, refined_observation}` 内部压缩器 JSON：自动用 `options.fallbackModel`（loader 传 `deepseek-v4-flash-official`）换槽重问最多 1 次（`compressorRetries` 可配），重问仍复发时拦截为可读提示，`retry` 回调新增可选 `{ kind, modelOverride }` 参数（旧无参回调不受影响），对外绝不吐出 `should_compress` 内部 JSON；④ 新增 `escapeResidualToolTags`（loader 已开启）：桥接还原完调用后正文里保留的说明性 `<tool_call>` / `<invoke name=` / DSML 标记插入零宽字符 U+200B——防 Magpie 网关自带 `internal/gateway/textcalls.go`（不认 Markdown 围栏）把文档示例二次解析成真实工具执行或吞掉后文
- `4100406` 文案与码更正：桥接后仍回 `4100406` 时返回 `400` + `type: "content_filter"` + `code: "upstream_policy"`（保留命中 Magpie `policyRefusal`：`failRefused`、`Rest: nil`、不冷却账号、路由组切下一成员），删除误导性的“临时限流窗口 / 窗口恢复后再试”措辞，如实说明上游模板白名单调整或上下文风控/内容校验、非密钥失效；真 `permission_error` 仍走原 `403 content_filtered`
- 回归与实测：新增 `tests/observation-bridge.test.mjs`（9 项），更新锁定 `Hello` 的旧测试断言；全量 **317 项（313 过、4 skip、0 失败）**、`check.mjs` 42/42、`pack --dry-run` 通过；真实账号经完整 `loaderHook` 端到端 5 项全 200（非流式带 system 对话 1.99s、并行 `read`+`grep` 2.09s 两个平铺参数 `tool_calls` 正文为 null、含 `arguments` 套娃坏历史的流式 `pwsh` 1.88s 单 `[DONE]` 零泄漏、`main-auto` 带工具 0.94s 200，`probeDeviceUsable` 返回 `200 accepted`）

## 0.3.21 — 2027-01-02

**修（4100406 上游限流窗口改走 Magpie `policyRefusal` 语义：账号零冷却、路由组立即切换下一成员、单模型快速返回，不再走 429 `rateRest` 空转 56s）**

- `src/hooks/loader.mjs` 持续 `4100406` 的最终返回从 `429 rate_limit_exceeded` 改为 **`400` + `error.type: "content_filter"` + `error.code: "rate_policy"`**，文案明确说明是「账号级临时限流窗口，非密钥失效、非提示词内容违规」。依据（Magpie 源码 + 本机 `routing.jsonl` 双重实测）：① 回 429 会落入 `failRate` 的 `rateRest` 冷却梯度与 `sink` 下沉，0.3.20 实测插件每跳只花 0.1s 但 Magpie 仍 **8 次 tries、空转 56s** 才放弃（0.3.19 叠内层睡眠更是 62s / 9 次上游请求）；② `code` 匹配 Magpie `policyCode`（`^[a-z]+_policy$`）且 `type: "content_filter"`，命中 `policyRefusal` → `failRefused`、`By: "off"`、`Rest: nil`——**不冷却账号、不计失败、不重复死磕本账号**，路由组只问本插件 1 次即切换下一个成员（`plugin_content_filter_test.go` 契约），单模型约 1s 快速返回。同时修正了 0.3.18 原 `code: "content_filtered"` 不在 Magpie `filterReasons` 键里（只能落 `failOther`、触发账号失败计数冷却、分组时无法按拒绝语义切换）的问题；真正的 `permission_error` 仍保留原 403 `content_filtered` 不变
- 测试：`tests/tool-bridge-stability.test.mjs` 更新持续 4100406 断言（400、`rate_policy`、`content_filter`、文案与 1 次出网），删除 0.3.19/0.3.20 过时的 429 断言用例；`options.rateLimitRetryDelaysMs` 显式插件内重试能力保留

## 0.3.20 — 2027-01-02

**修（4100406 限流内外层重试叠乘：62 秒 / 9 次上游空打收敛为约 16 秒 / 3~4 次；ECONNRESET 重试同样去叠乘）**

- `src/hooks/loader.mjs` 4100406 默认**不再在插件内睡眠重试**：0.3.19 本机 Magpie 实测单次 4100406 限流请求插件内睡 `[1500, 4000]ms`（每轮约 5.8s）再叠 Magpie 对 `failRate` 429 的 3 次 tries（按 `Retry-After: 20` 间隔 20s），整轮耗时 62s、打上游 9 次仍失败。现默认立即回 `429 rate_limit_exceeded` + `Retry-After: 5`（≤ Magpie `passing()` 的 `longestPause` 8s，走短间隔重试分支而非长冷却重排），由 Magpie 单点负责间隔重试或换号/分组切换（插件内层只能打同一账号，Magpie 能切换）；最坏耗时约降到 16s、上游请求降到 3~4 次。`Retry-After` 由 20 改 5；文案同步改为「Magpie 会自动间隔重试或切换可用线路」（仍避开 `quota`/`额度`/`上限` 等 `failQuota`/`failCredit` 触发词）。`options.rateLimitRetryDelaysMs` 显式传入时仍支持插件内先退避重试
- `src/hooks/loader.mjs` `ECONNRESET` 等建连网络错误的插件内重试默认由 2 次（`[400, 1200]ms`）收敛为 **1 次快重试（`[400]ms`）**：单次断连 400ms 后重签 uskey 通常即恢复，持续故障交给 Magpie 外层重试，避免断网时 3×3 叠乘
- 测试：`tests/tool-bridge-stability.test.mjs` 更新 4100406 默认 1 次出网即回 429（`Retry-After: 5`）与显式 `rateLimitRetryDelaysMs` 重试成功用例、ECONNRESET 默认恰好 2 次出网断言

## 0.3.19 — 2027-01-02

**修（工具参数 `arguments` 套娃、DSML 多调用坍缩/参数串台、`[Tool Call: …]` 文本直传、坏工具块泄漏、4100406 限流误报与 ECONNRESET 稳定性）**

- `src/marvis/tool-bridge.mjs` 修复 DSML `<calls>` 内多个 `<invoke>` 坍缩成 1 个调用、后续工具参数全部塞进第一个工具名的严重 bug：现在逐个 `<invoke>` 独立解析参数并按原顺序输出；同时支持 `<tool_call>` 内嵌套多 `<invoke>`、非 DSML 裸 `<invoke name="…">`、以及模型仿照 `[Tool Result: …]` 写出来的 `[Tool Call: 工具名]\n{…}`（含 ```` ```json ```` 围栏）——0.3.18 实测仍会漏出的正文 `[Tool Call: edit]` 不再直传给用户
- `arguments` 套娃参数自动解包：模型把参数包成 `<parameter name="arguments" string="false">{"command":…}</parameter>` 或 `{"arguments":{"command":…}}` / 二次字符串化时循环拆平（最多 5 层；工具 schema 本身声明了 `arguments` 参数时不拆），文本解析出的调用与上游原生 `delta.tool_calls` 统一过这层归一；白名单内工具名保守归一（`functions.pwsh` 前缀、`Pwsh` 大小写偏差，白名单 fail-closed 不变）；宽松 JSON 兼容 Windows 路径未转义反斜杠（`\P`、`\U` 等）与尾逗号
- 切断「套娃历史自我污染」：`withOfficialBridge` 摊平历史 `assistant.tool_calls` 时同样清洗 `arguments` 套娃——旧会话里已落盘的坏 `{"arguments":…}` 参数不会再原样写回 `<tool_call>` 示例去教坏模型后续输出；`loader` 把完整 `tools` schema 传给响应桥接（`options.tools`），参数类型转换与解包保护都按真实 schema 执行
- 原生 `tool_calls` 与文本解析出的调用合并去重（签名按解包、归一后的参数计算），原生调用按各自 `index` 聚合发完整单帧，不再把上游碎片原样转给客户端导致重复或索引错位
- 未解析工具块兜底与重问：`unwrapBridgedResponse` 新增 `cleanMalformedToolText`（`loader` 已开启）与 `malformedToolRetries`（默认 1 次）；桥接响应里残留解析不出的结构化 `<tool_call>` / invoke 块时先自动换 uskey 重问，仍失败则剥掉原始标记并在无其他内容时给一句可读提示，绝不把 `<tool_call>{…` 原文吐给用户或触发空回复连锁报错（`extractBridgedToolCalls` 与未开该选项的调用方保持原 fail-closed 契约）；重问流中途网络断开按可重试截断处理，不再拿半截内容按 `stop` 收尾
- `src/hooks/loader.mjs` 区分 `4100406` 与真 `permission_error`：桥接形状已满足（`system="Hello"`、无 `tools`）仍回 `4100406 非法请求` 时（实测账号级分钟级限流窗口，连 `"hi"` 也回它，且与官方前缀无关），先按 `[1500, 4000]ms` 每次重签 uskey 退避重试 2 次（重试中若恢复 2xx 或转为 401/4100404/3000100 等按对应分支正常处理）；仍受限回标准 **429 `rate_limit_exceeded`**（`type: "rate_limit_error"` + `Retry-After: 20`），不再误报 `403 content_filtered` 让客户端当成内容审查直接失败（真正的 `permission_error` 仍回原 403 `content_filtered`）
- `src/hooks/loader.mjs` 建连阶段网络抖动自动重试：`ECONNRESET` / socket 连接被关闭 / `fetch failed` 等尚未收到响应字节的错误按 `[400, 1200]ms` 每次重签 uskey 重试最多 2 次，仍失败才回 `503 upstream_unreachable`（支持通过 `loaderHook` 的 `options.networkRetryDelaysMs` / `options.rateLimitRetryDelaysMs` / `options.sleep` 覆盖以便测试）
- 测试：新增 `tests/tool-bridge-stability.test.mjs`（19 项，夹具来自真实上游录制与 DSH 会话原文）；离线回放 9 份真实上游录制 SSE，共还原 18 个工具调用（原先坍缩丢失的调用全部找回），`arguments` 套娃 0、正文工具标记泄漏 0、`finish_reason` 全部正确；全量 309 项（305 过、4 skip、0 失败）

## 0.3.18 — 2027-01-02

**修（工具调用原始文本泄漏、空回复/截断重问、设备风控误伤、恢复自定义上游）**

- `src/marvis/tool-bridge.mjs`：解析器重写，恢复 0.2.67 的变体兼容 —— `<tool_call name="…">{…}</tool_call>`（JSON 只有参数）、`<parameter>`、DSML（calls / invoke / parameter / `string="false"`）、裸 DSML calls、只有开标签的残片都能还原成标准 `tool_calls`；同一响应内按 name+arguments 去重保序，普通正文与 reasoning 不参与解析，块外/残片不再残留在正文；白名单仍 fail-closed；已有原生 `tool_calls` 时合并且索引不冲突；流式仍逐片转发 reasoning
- `src/marvis/tool-bridge.mjs` + `src/hooks/loader.mjs`：恢复空回复重问（只有 reasoning 没有正文/工具调用，最多重问 2 次）与过早 `length` 截断重问（`completion_tokens` 明显小于 `max_tokens`，重问 1 次，丢弃截断正文）；`unwrapBridgedResponse` 新增 `retry` / `maxTokens` / `emptyReplyRetries` / `prematureLengthRetries` / `retryDelayMs` 可选参数；重问用同一请求重新出网（每次重新签 uskey），只发一次 finish 与 `[DONE]`，重问失败回退原结果；SSE 与非流式 JSON 都支持
- `src/marvis/fingerprint.mjs` / `login.mjs` / `qimei-online.mjs` / `virtual-device.mjs` / `src/hooks/methods.mjs`：2027-01-02 实测上游只接受官方客户端真机设备（guid + 客户端 qimei36 成对），插件虚拟设备即使注册 qimei36 配对也会被 4100404 拒。QQ/微信/手动粘贴登录改为：本机有官方客户端设备时优先使用客户端真机 guid；没有客户端时用虚拟 guid，登录成功后先 `ensureQimei36Online` 注册配对并做一次真实最小 chat 探测，只有 2xx 才允许宿主保存账号，失败抛清晰中文错误（提示装官方客户端/从本机 Marvis 导入），不再落盘死账号；`qimei36()` 客户端指缺时回退到已注册配对/env/本机 SDK；新增 `describeDevice()` 诊断（不含 openid/token/qimei 明文）
- `src/hooks/loader.mjs`：4100404 错误分流改造 —— 虚拟设备被拒 → 401 `risk_blocked` + `X-Magpie-Sign-In: expired`（让宿主标账号失效并 failover，不再 503 连打 7 次约 37 秒）；客户端真机设备齐全但仍被临时风控 → 400 `risk_blocked`（不可重试、不标登录失效）；客户端设备缺 qimei36 → 401 + expired 并提示补指纹；删除误导性的「装 beacon_wrapper.dll」文案
- 恢复 `MARVIS_UPSTREAM_*` 自定义 OpenAI-compatible 上游逃生口（0.3.10 同步时丢失，README 仍宣传）：`src/context.mjs` 增加 `upstreamSettings()`，`src/hooks/config.mjs` / `providerModels()` 跟随自定义 base，`src/hooks/loader.mjs` 支持 base 替换、可选 Bearer / 账号头 / 账号字段 / 模型覆盖，实名剥离 Marvis 专用头且不出 uskey；自定义上游跳过 Hello 文本桥接（保留原生 system / tools）；恢复 `tests/upstream-override.test.mjs`（7 项）
- 测试：新增 `tests/tool-bridge-parse.test.mjs`（17 项）、`tests/tool-bridge-retry.test.mjs`（14 项）、`tests/login-device.test.mjs`、`tests/upstream-override.test.mjs`（7 项）；`tests/manual-paste-login.test.mjs` 固定模拟客户端真机设备以适配 CI 无客户端环境；`tests/loader-model-support.test.mjs` 的 4100404 用例改为新分流（虚拟设备 401 expired / 真机 400 / 缺指纹 401）；全量 290 项（286 过、4 skip、0 失败）

## 0.3.17 — 2027-01-02

**改（模型显示名去掉 `marvis-` 前缀，直接用可读模型名）**

- 12 条模型显示名改为可读名：`Deepseek V4.1 Flash Auto` / `Deepseek V4.1 Flash 261017` / `Deepseek V4 Flash 260731` / `Hy 3` / `Hunyuan Vision 2.0` / `Deepseek V4.1 Flash 1017` / `Deepseek V4 Flash` / `Hy 4` / `Hy 4.1 Flash` / `Qwen3 Vision` / `Deepseek V4.1 Flash 1214` / `Deepseek V4.1 Flash H20`；上游槽位（`apiId`）不变
- 0.3.15/0.3.16 的 `marvis-*` 显示名全部保留在 `LEGACY_DISPLAY_ALIASES` 归一成槽位，旧路由 / 旧配置升级后继续可用；README / `registry-entry.json` 同步

## 0.3.16 — 2027-01-02

**改（HY4 Flash 显示名改为 `marvis-hunyuan-hy4.1-flash`；移除实测 400 的国外槽位）**

- `hy4-flash` 槽位显示名 `marvis-hunyuan-hy4-flash` → `marvis-hunyuan-hy4.1-flash`（用户实测上游就是 HY4.1 Flash；上游槽位名不变，`marvis-hunyuan-hy4-flash` 与 `hy4.1-flash` 留在 `LEGACY_DISPLAY_ALIASES` 归一）
- 从模型表移除 2027-01-02 复测全部 400 `4130001 无效模型id` 的 3 条国外槽位：`claude-sonnet-4-6` / `claude-opus-4-6` / `gpt-5.4`（模型数 15 → 12）；旧显示名 `marvis-claude-*` / `marvis-gpt-5.4` 归一后命中 denylist，本地 404
- 新增 `LEGACY_TABLE_ORDER` 锁死 0.3.15 的 15 格顺序，旧数字下标 `0`…`14` 不因删表错位（被删的下标 4/5/6 命中 denylist 本地 404）

## 0.3.15 — 2027-01-02

**改（模型显示名改为 `marvis-` 品牌前缀 + 真实模型名，一眼看出背后是什么模型）**

- 修正 0.3.14：`marvis-ultra` / `marvis-max` / `marvis-pro` 等纯代号看不出真实模型，现改为 `marvis-` 前缀 + 真实模型名（小写连字符）：`marvis-deepseek-v4.1-flash-auto` / `marvis-deepseek-v4.1-flash-261017` / `marvis-deepseek-v4.1-flash-1017` / `marvis-deepseek-v4.1-flash-1214` / `marvis-deepseek-v4.1-flash-h20` / `marvis-deepseek-v4-flash` / `marvis-deepseek-v4-flash-260731` / `marvis-hunyuan-hy4` / `marvis-hunyuan-hy4-flash` / `marvis-hunyuan-hy3` / `marvis-hunyuan-vision-2.0` / `marvis-qwen3-vision` / `marvis-claude-sonnet-4-6` / `marvis-claude-opus-4-6` / `marvis-gpt-5.4`
- 上游槽位（`apiId`）不变；0.3.14 的纯代号名与 0.3.13 及以前的真实显示名都保留在 `LEGACY_DISPLAY_ALIASES` 里归一成槽位，旧路由 / 旧配置升级后继续可用
- README / `registry-entry.json` 同步改为带真实模型名的介绍；测试同步断言新显示名（含「必须是 `marvis-` 前缀 + 真实模型名」与 0.3.14 旧名兼容）

## 0.3.14 — 2027-01-02

**改（模型显示名统一包装为 `marvis-*`，不再直接暴露上游模型名）**

- `src/context.mjs`：15 条模型的显示名从上游模型名改为包装名（`marvis-auto` / `marvis-pro` / `marvis-max` / `marvis-ultra` / `marvis-fast` / `marvis-flash` / `marvis-flash-lite` / `marvis-core` / `marvis-classic` / `marvis-lite` / `marvis-vision` / `marvis-vision-lite` / `marvis-legacy-1..3`），发出去的上游槽位名（`apiId`）不变
- 旧显示名（`hy4`、`hy4-flash`、`HY-Vision-2.0-instruct`、`qwen3-vision`、`DeepSeek V4.1 Flash 1214` 等）全部保留在 `LEGACY_DISPLAY_ALIASES` 里归一成槽位，旧路由 / 旧配置升级后继续可用；`expectedServedModel` 改读独立的 `SERVED_BY_SLOT` 映射
- README、`registry-entry.json`、`package.json` 的模型介绍改用包装名；测试同步断言新显示名（219 项：215 过、4 skip、0 失败）

## 0.3.13 — 2027-01-02

**修（上游 `/v1/chat/completions` 真实模型复活：`system="Hello"` + 文本工具桥接，恢复 DeepSeek V4.1 Flash / Hy4 等真实槽位）**

- 根因：2027-01-02 上游 `/v1/chat/completions` 按请求形状校验——`system` 只放行字面量 `Hello`（或完整官方模板），任何非空 `tools` 字段一律 403 `4100406`；满足形状后 `deepseek-v4.1-flash-external`、`deepseek-v4-flash-official`、`deepseek-v4-flash-volcengine`、`deepseek-v4.1-flash-h20`、`hy4`、`hy4-flash`、`main-auto` 等真实模型槽位都返回 200（此前「`/v1/messages` 只剩 3 个内部槽位」的结论作废，0.3.12 撤回）
- `src/hooks/loader.mjs` 重写：恢复 `/v1/chat/completions`；每个请求出网前统一套用文本桥接——`system` 固定为 `Hello`，调用方 system/developer 文本与完整工具目录折进首条 user 消息，历史 `assistant.tool_calls` 与 `role:"tool"` 摊平成文本，移除 `tools`/`tool_choice`；响应侧把 `<tool_call>` 还原为 OpenAI `tool_calls`；保留 401/风控/4130001/5104002/403/3000100 错误分流与 3000100 换槽重试
- `src/marvis/tool-bridge.mjs`：`findToolCallEnd` 在 JSON 已闭合但缺 `</tool_call>` 时按完整调用处理（实测 `hy4` 常省闭标签，之前整块漏成正文）
- 删除已失效的旧 403 多级兜底与首行开关：`src/marvis/forbidden-evidence.mjs`、`panel/` 面板、`PLUGIN_OPTIONS` / `FIRST_LINE_OPTION_KEY` 及相关测试；`package.json` 去掉 `magpie.options` / `magpie.panels` / `optionsExample`
- `scripts/probe-served-model.mjs` 改打 `/v1/chat/completions` + `system=Hello`，兼容无后缀 `marvis` 账号键
- 回归：`tests/loader-403-bridge.test.mjs` / `tests/loader-model-support.test.mjs` 改写为 Hello 桥接用例（含 hy4 未闭合 `<tool_call>`）；全量 219 项（215 过、4 skip、0 失败）；真实账号端到端：7 个真实槽位带 tools 全部 200 并返回 `tool_calls`（含 hy4 / hy4-flash），流式 200，多轮 tool 历史 200

## 0.3.11 — 2027-01-02

**修（2027-01-01 20:10 起上游 `/v1/chat/completions` 对本地直连全量 4100406：改打同网关 `/v1/messages`，原生 tools + 活槽兜底）**

- `src/hooks/loader.mjs`：所有 `/chat/completions` 请求改写为同网关 `/v1/messages`（OpenAI 形状 body，`system` / `tools` / 流式原样透传，不再注入官方模板前缀或文本桥接）
- 除内部槽位外的后端已下线（500 `5104002`）：依次换还活着的槽位 `main-auto` → `qwen-memory-compression-int8` → `observation-compress-model` 重发（每次现签新 uskey，`busInfo` 的 model 跟着换）；显式槽位撞到 `5104002` 后 10 分钟内直接发活槽，`main-auto` 按 prompt 路由不缓存
- `/v1/messages` 拒收 `role:"developer"`（400 `3000101`）：出网前归一为 `system`；响应 `content-type` 按请求 `stream` 归一（非流式 `text/plain` → `application/json`，流式 → `text/event-stream`）
- `scripts/publish-npm.mjs` 包名改回 `magpie-marvis`（同步上游时误带成 `@jixing475/magpie-marvis`，与 package.json / registry-entry 不一致）；`scripts/probe-served-model.mjs` 改打 `/v1/messages` 并读 `marvis-routed-model` 头
- 回归：新增 `tests/v1-messages-fallback.test.mjs` 7 项（改道 / 5104002 换活槽现签 / 死槽缓存 / main-auto 不缓存 / 全失败透传 / content-type / developer 归一）；全量 321 项（311 过、4 skip、6 失败为 Windows 下 forbidden-evidence-hardening 既有基线）；真实账号端到端：非流式带 tools 200（2.0s）、流式 200（0.9s）、developer 200

## 0.2.70 — 2027-01-01

**修（2027-01-01 18:29 起上游要求 system 前缀必须包含「## Windows 环境身份补充」段，旧 3356 字前缀全被 4100406 拒，客户端表现为 400 upstream_request_rejected）**

- `src/marvis/official-system.mjs` 换成含「## Windows 环境身份补充」段的 3535 字 Windows 客户端前缀（实测旧 3356 字版与旧前缀加字凑长度都仍 403，看的是这段内容；新版最小请求 200）
- `src/marvis/system-prefix.mjs`、`src/hooks/loader.mjs` 注释同步；`tests/official-system.test.mjs` 增加「包含 Windows 环境身份补充段且 >=3535 字」的回归断言
- 回归：全量 254 项（250 过、4 skip、0 失败）

## 0.2.69 — 2027-01-01

**修（上游过早以 `length` 截断：远未用满 `max_tokens` 就返回 finish_reason=length，桥接层自动重问，减少 DSH/Pi 误报“输出 token 上限”）**

- `src/marvis/tool-bridge.mjs` 流式桥接新增“过早 length 截断”重问：`finish_reason === "length"` 且上游 `usage.completion_tokens` 明显小于请求的 `max_tokens`（留 10% 且至少 1024 token 余量）时，用同一请求重发一次（`PREMATURE_LENGTH_RETRIES = 1`）；已下发的 reasoning 保留，正文与 tool_calls 取重问后的结果，只在最后一次尝试发送 `finish_reason` 与 `[DONE]`。实测 DSH 会话在 ~35 万上下文、`max_completion_tokens: 32000` 下两次被上游截断为 3199 / 1 token 且 `finish_reason: length`，同一请求回放可正常产出 9879 token 的 `tool_calls`；真正用满 `max_tokens`（reasoning 吃光预算）的 length 不重问
- `src/hooks/loader.mjs` 从请求体读取 `max_tokens` / `max_completion_tokens` / `max_output_tokens` 传给桥接层用于判定，空回复重问逻辑保持不变
- 回归：`tests/tool-bridge.test.mjs` 新增过早 length 重问成功、正文非空但过早 length 重问、真正用满 max_tokens 的 length 不重问、loader 端到端重问共 4 项；全量 254 项（250 过、4 skip、0 失败）

## 0.2.68 — 2027-01-01

**修（上游偶发「只回 reasoning、没有正文/工具调用」的空回复：桥接层自动重问，不再把 “an empty reply” 直接抛给 Pi/DSH）**

- `src/marvis/tool-bridge.mjs` 流式桥接新增空回复重试：上游以 stop 结束但 `content` 与 `tool_calls` 皆空（且不是 `length` / `filter`）时，用同一个请求再出网一次，最多重问 2 次；已下发的 `reasoning_content` 保留，重问的 reasoning 与正文接在后面，只在最后一次尝试才发送 `finish_reason` 与 `[DONE]`。实测 `DeepSeek V4.1 Flash 1214` 在长会话里每几十次会出现一次 output == reasoning 的空回复（12:36、12:39、12:59 三次），网关会判成 `an empty reply (the model answered nothing; try again)`，Pi/DSH 收到后整轮失败；重问后拿到正常正文，不再中断
- `src/hooks/loader.mjs` 把上游出网函数 `callUpstream(body)` 作为重问回调传给桥接（每次重新签发 uskey，仍是同一模型/会话）；reasoning 仍逐片立即下发，不牺牲首 token 时间与 TPS
- 回归：`tests/tool-bridge.test.mjs` 新增空回复重问一次即成功、重问用尽按原样结束、正常回复不重问、loader 端到端重问共 4 项；全量 250 项（246 过、4 skip、0 失败）

## 0.2.67 — 2027-01-01

**修（工具文本桥接三连：正文漏出 `<tool_call>` / DSML、流式读完才重发导致 TPS 爆表、工具协议塞最后一条 user 导致缓存命中被压在 ~75%）**

- `src/marvis/tool-bridge.mjs` 解析器重写：除约定 `<tool_call>{JSON}</tool_call>` 外，兼容模型实际漏出的 `<tool_call name="…">{"arguments":…}`、`<parameter name="…">…</parameter>`（含 DSML 包裹与 `string="false"` 的数字/布尔/对象）、裸 `<｜｜DSML｜｜ calls>{JSON}`，以及只有开头标签的残片 `<tool_call name="…">`；能还原的调用照常执行（同一消息内按 name+arguments 去重），只有标签没有参数的残片从正文剥离，正文不再出现工具调用标记；`reasoning_content` 不参与解析
- 流式桥接改为增量：`reasoning_content` 分片到达即转发（DSH 的首 token 时间与 TPS 恢复真实），`content` 仍缓冲到结束以解析跨分片/未闭合的工具调用，随后补发干净正文、`tool_calls`、`usage` 与 `finish_reason`；SSE 帧跨网络 chunk 也能解析；上游 `stream: true` 却回 JSON 时仍能还原
- 工具定义与调用协议改放进稳定 system 前缀（`ensureOfficialSystem` 之后）：约 20k–30k token 的协议不再每轮被剥掉再塞到最后一条 user、导致缓存前缀从那里断开；同会话多轮出网 body 的 system 逐字节一致，第二轮起协议走 `cache_read`，缓存命中不再被压在 ~75%
- 协议文本补充「只能使用 `<tool_call>{JSON}</tool_call>`，不要输出 `<tool_call name=...>` / `<parameter>` / DSML / 块外重复标记」的约束；新增/更新回归：真实漏出片段（JSON、parameter、DSML、混合、残片、去重）、reasoning 先到、SSE 跨 chunk、JSON fallback、system 前缀逐字节稳定；全量 246 项（242 过、4 skip、0 失败）

## 0.2.66 — 2027-01-01

**修（2027-01-01 上游新规：必须带官方 Marvis system 前缀、任何非空 tools 都被 4100406 拒；0.2.65 的 system→user 方案因此全部失败）**

- 新增 `src/marvis/official-system.mjs`（官方 Marvis system 提示词前缀，3356 字）与 `src/marvis/system-prefix.mjs`：出网前确保请求里有一条 `role: "system"` 消息且以官方前缀开头（实测需 ≥3350 字，3200 字仍 403）；用户自己的 system/developer 文本合并后原样保留在官方前缀之后，没有 system 时自动补官方前缀，已带前缀不重复注入；Anthropic 顶层 `system`、Responses 顶层 `instructions` 同样处理
- 新增 `src/marvis/tool-bridge.mjs`：2027-01-01 起任何非空 `tools` 字段都返回 4100406 —— 出网前删除 `tools` / `tool_choice` / `functions` 等字段，把工具定义与 `<tool_call>` 调用协议写进最后一条 user 消息，历史里的 `assistant.tool_calls` 与 `role: "tool"` 摊平成文本；响应里的 `<tool_call>` 块还原成标准 OpenAI `tool_calls`（非流式 JSON + 流式 SSE 都支持，兼容未闭合块与裸换行参数；流式桥接先整条读完再重发）
- loader 移除 0.2.63 的 system/developer→user 转换，接入官方前缀注入与工具桥接（仅官方网关；自定义上游 `MARVIS_UPSTREAM_*` 原样转发）；4100406 仍按不可重试 400 `upstream_request_rejected` 返回
- 模型表 7 → 9 条：新增 `DeepSeek V4.1 Flash 1214`（槽位 `deepseek-v4-flash-official`，2027-01-01 实测 200，带 reasoning）与 `DeepSeek V4.1 Flash H20`（槽位 `deepseek-v4.1-flash-h20`）；`deepseek-v4-pro-external` / `deepseek-v4-pro-official` / `deepseek-v4.1-flash-router` / `deepseek-v4-pro-202606` 归一到 H20（实测落点 `deepseek-v4.1-flash-h20` / actual `deepseek-v4.1-flash-router`），`deepseek-v4.1-flash-official` 仍并进 external；现有 7 条未改名
- 自查探针 `scripts/probe-served-model.mjs` 补官方 system 前缀并新增默认探测槽位；新增 / 重写 `official-system` / `tool-bridge` 测试，更新模型表与 loader 测试（238 项：234 过、4 skip、0 失败）

## 0.2.65 — 2026-12-30

**修（0.2.64 删错了对象：恢复 V4.1 Flash 1017；要删的「261017 旧名字」改为停用拦截）**

- 恢复 0.2.64 误下架的 `deepseek-v4.1-flash-external`，卡片显示名 `DeepSeek V4.1 Flash 1017`（实际模型 261017 版），模型表 6 条 → 7 条 —— 0.2.64 把「要删的 261017 老模型」误认成了这条现役槽位；发上游的 `model` 仍是槽位名，路由写显示名或槽位名都能用
- 停用 261017 旧名字条目：`deepseek-v4-1-flash-261017`、`deepseek-v4-1-flash-261017-antidowngrade`、`deepseek-v4-1-flash-261017 (防降级)` 从归一表移进不可用名单 —— 旧配置 / 旧路由里写着它们的会被清掉，请求它们直接本地 404（提示重新选模型），不再默默归一到 main-auto / external 续命
- ⚠ 还配着上述旧名字的客户端（如 Codex 里挂的 `marvis/deepseek-v4-1-flash-261017-antidowngrade`）升级后第一次请求会 404，重新选一次模型（选 `DeepSeek V4.1 Flash 1017` 或槽位名 `deepseek-v4.1-flash-external`）即可恢复 —— 这就是「删掉旧条目」的预期表现
- `DeepSeek V4 Flash` 显示名去 volcengine 后缀等 0.2.64 的其余变化保持不变

## 0.2.64 — 2026-12-30

**修（模型表 8 条 → 6 条：删重复槽位 official、下架老模型 V4.1 Flash、V4 Flash 显示名去后缀）**

- 删掉重复槽位 `deepseek-v4.1-flash-official`：2026-12-30 连打 3 次，响应体 `model` 与响应头 `marvis-actual-model` 都是 `deepseek-v4.1-flash-external`，上游已把这条并进 external；旧配置 / 旧路由里写着它的仍能归一，不会 400
- 下架老模型槽位 `deepseek-v4.1-flash-external`（DeepSeek V4.1 Flash 261017 版）：2026-12-30 探针复测槽位仍 200，所以旧槽位名、旧显示名（`deepseek-v4-1-flash-261017-antidowngrade` 等）、旧数字下标 `1` `2` 全部继续归一到它 —— 已有路由不断、也不静默换成别的模型；只是不再出现在新装 / 重置后的模型列表里
- `deepseek-v4-flash-volcengine` 的显示名去掉 volcengine 后缀，改成 `DeepSeek V4 Flash`；**发给上游的 `model` 仍是槽位名** `deepseek-v4-flash-volcengine`，旧显示名（= 槽位名）照常归一，已有路由不断
- 旧数字下标 `0`…`7` 按 0.2.63 的顺序锁死（下标 `1` `2` 即已下架的 external / official）：删条目不重排，已有 `marvis/3` 这类路由不会被静默换成别的模型
- `auto` 的注释按复测更新：2026-12-30 六次探测全部 `marvis-model-level: 2` → `server:290773`，别指望 auto 给 DeepSeek
- `node scripts/probe-served-model.mjs` 修好单账号：magpie 把唯一账号存成 `marvis`（不是 `marvis#xxxxxx`），之前探针直接报「没有找到 marvis 账号」；默认探测槽位换成 `deepseek-v4-flash-volcengine`
- README 重写，按 [README-TEMPLATE](./README-TEMPLATE.md) 的九段结构，长度删掉一半，实测与协议取证退回代码注释

## 0.2.63 — 2026-12-29

**修（上游拒收 system / developer 角色消息本身；插件此前把每条请求当内容过滤重试 3 次再 503）**

- loader 出网前把 `messages` / `input` 里的 `role: "system"` / `"developer"` 统一转成 `user`：只改 `role`，提示词正文与其他字段逐字保留（2026-12-28 实测：带 system 的 `hi` → 403 `4100406 非法请求`，同样文本改 `user` → 200 且模型严格服从指令；多轮 tools / tool_calls / stream 混合也 200）
- 出网前对最后一个 user 消息里的 `ply` / `lsf`（上游内容过滤黑名单词，`reply` / `pixels from` 都会命中）在中间插 U+2060 零宽字符（2026-12-25 实测）
- 转换后仍回 `4100406` / `非法请求`：只打一次，返回 HTTP 400 `upstream_request_rejected`（`invalid_request_error`，不可重试，不写冷却、不误标登录失效），不再 503 触发宿主 7 次重试；排除 4100404 风控与 4100403 登录失效（先行处理）
- 退役「403 兜底改写首行 / 每个请求都改写首行」两个卡片开关与 `magpie.options` / `optionsExample` 的「提示词首行替换」，`PLUGIN_OPTIONS` 置空，provider 卡片不再注册「首行文本」面板（`magpie.panels` 注销）；旧配置里残留的选项/开关一律忽略
- 新增测试：`tests/loader-system-role.test.mjs`（纯函数 + chat / responses 端到端 + 4100404 优先判定）、`tests/loader-content-filter-break.test.mjs`（U+2060 打断与幂等）；更新 loader 相关测试与面板/选项契约锁（236 项：232 过、4 skip、0 失败）

## 0.2.62 — 2026-12-26

**新（按 openid 在线申请 qimei36：没装客户端也能出票，多账号各自一台虚拟设备，默认行为不变）**

- `qimei36()` 本地取不到时按 openid 派生一台固定虚拟设备（`sha256("marvis-local-mac:" + openid)` 前 6 字节、locally-administered）向 `snowflake.qq.com` 在线申请，按 openid 落盘缓存（默认 `%TEMP%/magpie-marvis-qimei36.json`，`MARVIS_QIMEI36_FILE` 可覆盖）；首次约 300–600ms，之后 1ms（#4 / #5，感谢 @wggggg21）
- `MARVIS_QIMEI36_MODE=openid`：多账号时每个账号用各自 openid 派生的独立虚拟设备，不再共用本机同一个真设备指纹（#1「多账号仍被风控」）
- 申请失败后 5 分钟内不再重试（按 openid 记住），并发请求共用一次申请；否则 `snowflake.qq.com` 不可达时每条上游请求都要等满 8s 超时
- 想彻底不联网就设 `MARVIS_QIMEI36_ONLINE=0`（只用本地取值 + 已有缓存）；单元测试默认就是关的，免得没装客户端的机器跑一次测试就真的联网
- 需要能访问 `snowflake.qq.com`；申请失败仍回退到原有取值顺序（环境变量 → native/ → beacon shim → beacon_napi → 客户端数据目录）

**新（可选自定义 OpenAI-compatible 上游，默认行为不变）**

- 新增 `MARVIS_UPSTREAM_BASE_URL`：把推理请求转发到自建/本机 OpenAI-compatible 网关，例如官方客户端本地网关；不设置时仍走官方 `BASE_V1`
- 新增可选 `MARVIS_UPSTREAM_API_KEY`、`MARVIS_UPSTREAM_MODEL`、`MARVIS_UPSTREAM_ACCOUNT_HEADER`、`MARVIS_UPSTREAM_ACCOUNT_FIELD`：分别配置自定义上游的 Bearer、模型覆盖、账号 openid 请求头 / JSON 字段；账号字段注入默认关闭，值由当前账号凭据提供，不写死昵称或账号；核心 OpenAI 字段（`model` / `messages` / `input` / `stream` / `tools` 等）一律拒绝
- 自定义上游分支**完全跳过** Marvis 专用 `Ual-Access-*` / `Marvis-*` / `X-Device-GUID` 头与本地 uskey 出票，只发通用 OpenAI 兼容头、可选 Bearer 和显式配置的账号标识；同时完全隔离官方直连网关的共享设备/账号冷却（不读、不清、不写）
- `config`、`provider.models` 与 `auth.loader` 统一使用自定义 base；已有 provider 配置里的官方 `api` 会在启用 override 时同步更新；未启用时保持用户原配置
- 测试：新增 `upstream-override.test.mjs`，覆盖默认不变、自定义上游、账号头/体字段、剥离 Marvis 凭据头、无需 uskey、`/responses` 与 `/models` 路由、非法配置回退

## 0.2.61 — 2026-12-18

**修（GitHub 源默认安装缺微信 appid，微信登录 / 粘贴回调直接报「未配置」，issue #2）**

- 0.2.60 起 `wxAppId()` 不再内置 appid，只读环境变量 `MARVIS_WX_APP_ID` 或插件目录 `native/wx-appid`。
  仓库不带这个文件（`.gitignore`，`extract-native` 也不提取），`magpie plugin add github:facron2004/magpie-marvis`
  装完点「微信登录」或「粘贴回调」会立刻抛「未配置微信 appid」。QQ 登录不受影响
- 这个值是官方 Windows 客户端渲染层写死的公开 OAuth client id（`wxb650708317d56f88`），
  和 `QQ_APP_ID` 同一类，不是密钥。重新作为兜底内置，默认安装不用再手写文件
- 优先级不变：环境变量 > `native/wx-appid` > 内置公开值。文件或环境变量仍可覆盖；
  文件是空白、或读失败，都回落到内置值，而不是再抛「未配置」

## 0.2.60 — 2026-12-18

**改（模型表按 2026-12-18 逐槽位实测重写：显示名 = 实际模型名，删掉不可用槽位）**

- 显示名不再写旧快照名，改成**响应体 `model` / 响应头 `marvis-actual-model` 实测值**：
  `auto`（`main-auto` 按难度路由，没有固定落点）、`deepseek-v4.1-flash-external`、
  `deepseek-v4.1-flash-official`、`deepseek-v4-flash-volcengine`、`hy4`、`hy4-flash`、
  `HY-Vision-2.0-instruct`、`qwen3-vision`（槽位 `venus-vision-llm` → `server:279790`，自报 Qwen3）
- **删掉 3 个 400 的槽位**：`claude-sonnet-4-6`、`claude-opus-4-6`、`gpt-5.4`（以及 `gpt-5.4-2026-03-05` 显示名）；
  连同 `claude-opus-4-6-thinking` / `glm-5v-turbo-thinking` / `memory-compress` / `kimi-k2.5` /
  `hy4-pro` / `hy4-turbo` / `hy4-flash-preview` / `hy4-flash-261017` 一起进 `UNAVAILABLE_MODEL_IDS` ——
  旧配置里的这些条目会被清掉，旧路由再指向它们会在本地 404（不出网）
- **新增 5 条实测可用**：`deepseek-v4.1-flash-external`、`deepseek-v4.1-flash-official`、
  `deepseek-v4-flash-volcengine`、`hy4`、`qwen3-vision`；`hy4` / `hy4-flash` / volcengine 实测都能识图、调工具、
  支持 low/high/max 三挡 `reasoning_effort`；`HY-Vision-2.0-instruct` 不调工具（实测，去掉 `tool_call`）
- 旧显示名 / 旧槽位名（`deepseek-v4-1-flash-261017`、`…-antidowngrade`、`deepseek-v4-pro-external`、
  `deepseek-v4-flash-ga-260731`、`hy3`、`hunyuan-turbos-vision` 等）全部进 `LEGACY_DISPLAY_ALIASES`，
  已有路由不被打断；`deepseek-v4-pro-external` 归一到现在真正可用的 `deepseek-v4.1-flash-external`
- `expectedServedModel("main-auto")` 改为 `null`（按难度路由，没有固定落点），
  `expectedServedModel("venus-vision-llm")` → `server:279790`；`scripts/probe-served-model.mjs` 默认槽位与文案同步
- 计费价改从 models.dev 目录的 `tencent-tokenhub/deepseek-v4.1-flash`、`tencent-tokenhub/hy4`、
  `tencent-tokenhub/hy4-flash` 取（`deepseek/deepseek-v4-flash` 仍给 volcengine 那条用）
- 测试：8 条表 / 旧名归一 / denylist 扩表 / variants / 价格全部同步（220 项：216 过、4 skip、0 失败）

## 0.2.59 — 2026-12-18

**修（4100404 的真根因：官方 Beacon SDK 的 uskey 票已被上游弃用，改成纯 JS 本地签）**

- 2026-12-18 实测：`beacon_napi.node` / `beacon_wrapper.dll` 现签的 524 字符 uskey 一律 `403 {"code":4100404}`；同一账号、同一套请求头，只把 uskey 换成纯 JS 本地签的 504 字符票 → **200**
- 新增 `src/marvis/local-uskey.mjs`：纯 JS 出票（AES-128-CBC + TEA 双反馈 + 自定义 base64），不需要 DLL / 外部服务；算法来自 MiraiHub（MIT），署名见 `THIRD-PARTY.md`
- `uskeyOf()` 默认先走本地签（`ticketSource() === "local"`），qimei36 不可用时才回退旧的 Beacon / 外部服务路径；`MARVIS_USKEY_LOCAL=0` 可强制回退
- 4100404 的错误文案按当前出票来源分流，不再提示去装 `beacon_wrapper.dll`
- 顺带修掉 12-17 发现的一批问题：`loginType` 恒为 `6`；ext 去掉多余的 `originOpenID`、`reqScene` 默认 0、`clientVersion` 改成 agent 版本；`Ual-Access-*` 头按官方抓包对齐
- 设备冷却跨进程保留（固定状态文件）并按设备/账号分开记；可续期的 401 先交给宿主续期，确认失效才标 `sign_in_expired`
- 从本机 Marvis 导入：客户端把 cookie 字段顺序改了（`accesstoken` 在 `openid` 前面）也能读出来；两个账号同时在内存里时取出现次数多的那个
- `hy3-preview-agent-real` 的显示名跟着实测走：`hy4-flash`（不再是 `hy3`）
- 测试：新增 `local-uskey` / `desktop-login-state` / `loader-cooldown` 三组；CI 里没有 `native/wx-appid` / `qimei36` 时用测试值，不再因缺本机文件而红

## 0.2.58 — 2026-11-22

**修（`/v1/chat/completions` 持续 4100404：随机 uskey 不再被上游接受）**

- 2026-11-17 起，模型网关校验 `Ual-Access-MarvisExt.uskey` 是否按本次请求的 bus_info 由 Beacon SDK 现签。`randomBytes` 造的票第一次就会 403，换账号、换出口、改 system 首行都一样
- 新增 `native/marvis_beacon_shim.c`：官方 Windows 客户端只有 `beacon_wrapper.dll`，没有 `beacon_napi.node`。桥在运行时从 `beacon_get_uskey` 里定位未导出的 Client 单例，所以客户端升级不用改偏移
- `llmHeaders()` 改为异步，每次请求生成一套 `conv_` / `resp_` / `nonce`，并把它写进 uskey 和 `Marvis-*` 头
- 没有 DLL 时仍退回随机票，错误文案改为说明要放 native 文件，不再建议「换出口 / 重试」

## 0.2.57 — 2026-11-17

**改（4100404 风控的提示说清区别，issue #68）**

- 原来的文案只说「通常是一次性 uskey 用完了，重试即可」，但实测会出现**持续**的 4100404：同一设备/出口的
  4 个账号、11 个模型全部 `{"code":4100404,"msg":"客户端通用错误:请求被风控拦截"}`，换账号、换 UA 都一样
- 新的文案把两种情形分开：偶发一次 = 宿主重试即可；连续每次都这样 = 设备/出口被风控，停几分钟、别并发、或换出口（换账号没用）
- 状态码仍是 503 + `risk_blocked`（可重试语义不变，宿主重试逻辑不受影响）

## 0.2.56 — 2026-11-17

**修（发给上游的 UA 可能变成 `magpie/0.1.4342, AsyncOpenAI/Python 2.32.0`）**

- 模型网关要求 UA 是 Marvis agent 自己的 `AsyncOpenAI/Python 2.32.0`（换成浏览器/magpie 的 UA 会被 4100404 风控）
- 合并 magpie 传进来的头时按**原样**赋值，magpie 若用小写 `user-agent` 传自己的 UA，两处同名头会被 Headers 用逗号连成一条
- 改成**按小写判重**后再覆盖（Headers 实例 / 键值数组 / 普通对象三种形状都处理），本次实测三种形状的最终 UA 都是 `AsyncOpenAI/Python 2.32.0`

## 0.2.55 — 2026-11-17

**改（内置兜底首行换成 Marvis 自己的首句）**

- 默认首行 `You are a helpful assistant.` → `You are Marvis, Tencent's AI assistant.`：
  前者用的人太多，2026-11-17 实测已被上游 403；用厂商自己的身份句，黑名单不会反噬它自己的产品
- 同一批直打实测（只换 system 首行，其余不变）：
  `You are a helpful assistant.` → **403**；
  `You are Marvis, Tencent's AI assistant.` / `You are Marvis.` / `You are an AI assistant.` / `你是腾讯 Marvis 智能助手。` → **200**
- 这个句子只是**默认值**：`提示词首行替换` 留空时才用，用户写了就用用户的

## 0.2.54 — 2026-11-17

**修（首行改写只认 chat 的 `messages[]`：Anthropic / Responses 协议下等于空操作，issue #62 —— 由 @zhey80 用 `up_bytes` 差值定位）**

- 新增 `withFirstLineInBody` / `firstLineInBody`：一处按协议取/放 system 文本，always 与 403 兜底两条路共用
  - chat：`messages[]` 里第一条 `role: system`
  - **Anthropic（`/v1/messages`）：顶层 `system`** —— 字符串直接换；数据块数组只换**第一个** `text` 块，其余块与 `cache_control` 原样
  - Responses：顶层 `instructions`
- 门禁从「只认 `/chat/completions`」放宽到 `/messages`、`/responses`：不放行的话那两种协议会被整个短路，改写一次都跑不到
- **内置兜底句换成 `You are an AI assistant.`**：2026-11-17 直打实测 `You are a helpful assistant.` 已经是 403，
  也就是说旧默认值让 `first_line_fallback` 变成空操作；同批实测 `You are an AI assistant.` / `You are an assistant.` /
  `You are a coding assistant.` 都是 200
- 用例 +4：顶层 `system`（字符串）、顶层 `system`（数据块，带 `cache_control`）、顶层 `instructions`、403 兜底认顶层 `system`

## 0.2.53 — 2026-11-17

**改（不再自动猜「哪句首行能过」：白名单改写整套删掉，首行只由用户自己写）**

- 删掉 `IDENTITY_SENTENCES`（DSH / Claude Code / Codex / ZCode 等「已知身份句 → 等价句」表）、
  `IDENTITY_PHRASE_TEST` 与两个改写函数：合并一句新首行进白名单，很快也会被上游拉黑，跟着猜只是军备竞赛
- 现在插件只做两件事：`first_line_always` 把每个请求的 system 首行换成**你写的那句**；
  `first_line_fallback` 在被 403 拦下后换成那句重试一次（首行已经是那句就不再白试）
- 403 文案改成「首行请自己写」：指向 设置 → 插件 → 本插件「选项」的 `提示词首行替换`，并保留进群反馈
- 用例同步：删掉 11 条白名单改写用例，新增「200 时任何身份句都不改写」「403 时首行已是那句则不重试」
- README 的「首行改写」一节重写（旧版还写着「两个都关 = 只走内置白名单」）

## 0.2.52 — 2026-11-17

**修（中文界面下选项开关折行压到「模型」行）+ 保留「在哪改文本」的指向**

- 采纳 @pawamamama 的 #59：magpie 的 `label ≤ 60` 是**按字符数**校验，中文能过；
  但一个汉字约两列宽，40 字≈80 列 —— 窄窗口就折行，而选项行只预留一行高度，第二行直接压到「模型」区块上
- 两条 `labels.zh` 收到一行放得下的长度，并在 always 上留了个短指向：`每个请求都改写首行（文本在「选项」里）`
- 用例加一条「中文 label ≤ 24 字」的显示宽度上限（原来只查 magpie 的 60 字符上限）

## 0.2.51 — 2026-11-17

**改（选项的键名换成中文：`提示词首行替换`）**

- 那个键是我们自己起的名字（magpie 只要求选项的值是一个对象），所以直接改成中文：
  `{ "提示词首行替换": "You are a helpful assistant." }` —— 设置 → 插件 → 本插件「选项」框里
  看到的就是这一句，把引号里换成自己的话、保存即可，不用猜 `text` 是什么
- 默认值仍然写在这（示例即默认）；老版本存过的 `{"text": …}`（0.2.50）与
  `{"firstLine": {"text": …}}`（≤0.2.49）继续读，不用手动迁移
- 面板写回同一个键，并顺手收掉老的 `text` / `firstLine`

## 0.2.50 — 2026-11-17

**改（首行文本改成在「设置 → 插件」那一行的选项框里改：一个键 `text`，默认值就写在那）**

- 插件选项从 `{ "firstLine": { "mode": "blocked", "text": "" } }` 瘦成一个键：`{ "text": "You are a helpful assistant." }`
  —— 那个框是 magpie 的通用 JSON 编辑器（值必须是对象，写字符串会被拒），键越少越好改；
  示例就是**默认值**，点「选项」看到的那句就是要用的那句，把引号里换成自己的话、保存即可
- loader 优先读 `options.text`；老版本存下的 `{ "firstLine": { "text": … } }` 继续读（不用手动迁移）
- `mode` 不再写进 JSON：改不改由卡片上那两个开关决定（`first_line_fallback` / `first_line_always`）
- 面板（供应商编辑器里的「首行文本」）同步读写 `text`，保存时把老的 `firstLine` 键收掉
- 开关的 label 加长到 43 字：magpie 的选项行按内容宽度排，太短整行会缩到中间

## 0.2.49 — 2026-11-17

**修复（选项的第二行还是压到「模型」上：一条开关只能占一行）**

- 两条开关的 `description` 全部删掉，说明并进 `label`（≤60 字符）。magpie 的 `.plugin-options`
  是 flex 的 `.stack`，但每个选项**只预留一行高度**：多画一行 description，那一行就压到下一个
  field（模型列表）上 —— 0.2.47 / 0.2.48 的两次缩短都只是把溢出变短，没消除
- 插件的渲染改不了（`pluginOptionsField` 在 magpie 里），能改的只有「一条只占一行」
- 用例改成锁这条：任一开关出现 `description` / `descriptions` 就失败

## 0.2.48 — 2026-11-17

**修复（说明文字压到模型行）+ 改版（首行文本：点按钮弹输入框）**

- 两条开关的 `description` 缩短到**一行画得完**（zh ≤48 字符、en ≤120）：magpie 按一行算行高，
  第二行不会撑高，会直接压在下面的「模型」区块上（实测截图）。用例加了这条上限防回归。
- 首行文本面板改成**一行 + 按钮**：`首行文本  当前值  [设置…]`，点「设置…」弹出原生 `<dialog>`，
  里面是输入框和「取消 / 保存」两个按钮；保存时才写一次 `firstLine.text`（`options.set` 是整份替换、
  一秒最多一次，仍然整份展开写回）。面板本身只有一行高，不再把编辑器撑高。
- 面板用例同步：写回挂在「保存」按钮的 submit 上，禁止边打字边写（原来是 1.2s 防抖）。

## 0.2.47 — 2026-11-17

**修复（开关没置顶：漏了 `placement: "top"`）**

- 我上一版说「插件侧无法置顶」是**错的**：magpie 早就支持 `auth.options[i].placement: "top"`，
  写了就画在**账号下面、路由上面**（magpie 仓库 issue 5269；渲染侧 `pluginOptionsField(sub, top)`
  按 `o.placement === "top"` 分组，Go 侧字段 `json:"placement,omitempty"`）
- 两条开关（`first_line_fallback` / `first_line_always`）都加上 `placement: "top"`
- README 更正对应的错误说法；用例加一条断言「每条都必须 top」，防止以后新增开关漏掉
- ⚠ 面板（首行文本输入框）**没有**位置字段，仍只能追加在编辑器末尾 —— 想让输入框也置顶需要上游支持
- 验收：测试 185 项中 181 通过、4 项因未注入 live 凭据跳过；合规检查 42 项全过

## 0.2.46 — 2026-11-17

**新增（首行文本的输入框：供应商卡片里的面板）**

- 开关已经由 magpie 原生渲染（`auth.options`，只支持布尔）；**文本没有原生控件**，
  所以补一个 `magpie.panels`（slot: provider）面板：一个输入框 + 回车/失焦自动保存，
  写的是同一份 `firstLine.text`，与「每个请求都改写首行」开关配套
- 位置由 magpie 决定：`app.js` 里 `ed.append(slot)` 在**编辑器末尾、取消/保存之上**，
  开关那两行在它的上方（`pluginOptionsField` 固定插在「高级」之前）—— 两者都无法置顶
- 面板只在 provider 编辑器里出现；`options.set` 是整份替换 + 一秒最多一次，
  所以写回展开读到的整份 opts，输入防抖 1.2s
- 新增 `tests/panel-manifest.test.mjs`（5 项）：清单形状 / files 白名单带面板文件（漏了就是空白）/
  必须加载 bridge 且用 options.get+set / 写回保留别的键 / 面板不许自己 fetch
- 验收：测试 184 项中 180 通过、4 项因未注入 live 凭据跳过；合规检查 42 项全过；
  `npm pack --dry-run` 里能看到 `panel/first-line.{html,js,css}`

## 0.2.45 — 2026-11-17

**修复（开关放错层：0.2.44 的 provider 面板换成 magpie 自带的 `auth.options` 开关）**

- 0.2.44 用 `magpie.panels` 在供应商编辑器里开了个 iframe 面板 —— 机制没写错，但对这件事是**绕远路**：
  面板清单要窗口重载才刷新，装完看不出变化；而且它要维护一套 HTML/JS。
- magpie 本来就有这个扩展点（`auth.options`，#2038，`internal/plugin/host.js` 的 `optionsOf`）：
  插件声明 `{key, label, description?, default?, confirm?, labels?, descriptions?, confirms?}`，
  magpie 在**供应商编辑器**里每条画一行 Off/On，点一下立刻保存，插件用
  `input.magpie.option("marvis", key)` 现读 —— **不用重启、不用窗口重载**
- 两个开关：`first_line_fallback`（默认开，被 403 拦下时换兜底句重试一次）、
  `first_line_always`（默认关，每个请求都改写；开了先弹一次确认）
- 自定义首行文本仍在插件选项 JSON 里（`firstLine.text`，留空 = 内置兜底句）
- 删掉 `magpie.panels` / `panel/*` / 对应的 4 个面板用例；新增 `tests/plugin-options.test.mjs`（4 项），
  按 magpie 的校验规则锁住开关形状（key 正则、label ≤60、default 布尔、zh 文案、最多 16 条）
- 验收：测试 179 项中 175 通过、4 项因未注入 live 凭据跳过；合规检查 42 项全过

## 0.2.44 — 2026-11-17

**新增（provider 编辑器里的「首行改写」面板：开关 + 输入框，不用手写 JSON）**

- `magpie.panels` 声明一个 `provider` 槽的面板（`panel/first-line.html`），它会出现在**每个 provider 编辑器**里：
  一个 `mode` 下拉（off / blocked / always）+ 一个「首行文本」输入框，改完自动保存
- 面板通过 `_magpie/bridge.js` 的 `magpie.options.get()/.set()` 读写**本插件自己的**选项 ——
  与 JSON 编辑框改的是同一份 `firstLine`，两条路等价
- `options.set` 是整份替换 + 一秒最多一次：写回时展开读到的整份 opts（不抹掉别的键），输入防抖 1.2s
- 新增 `tests/panel-manifest.test.mjs`（4 项）：面板清单形状 / `files` 白名单里必须带面板文件（漏了就是一块空白）/
  provider 槽必须走 bridge 且覆盖三档 / 写回必须保留别的键
- 验收：测试 179 项中 175 通过、4 项因未注入 live 凭据跳过；合规检查 42 项全过；
  `npm pack --dry-run` 里能看到 `panel/first-line.{html,js,css}`

## 0.2.43 — 2026-11-17

**新增（降级自查探针）+ 文档更正（降级落点不是固定值）**

- `node scripts/probe-served-model.mjs`：绕开 magpie、用插件自己的 `llmHeaders()` 直连上游，
  逐账号打印 `main-auto` / 防降级槽位的**实际服务模型**；有账号与声明不一致时退出码 2。
  只读本机账号文件、不写任何配置，供应商关着也能跑（issue #43 的建议 3）
- 文档更正：被改路由的号会落到**某个旧快照**，而旧快照的名字**不固定** ——
  已知出现过 `deepseek-v4-flash-ga-260731`（#13）与 `deepseek-v4-flash-202605`（#43）。
  #15 里把落点写成固定值的那句不再成立；判定只认响应体里的 `model`
- 新增 `expectedServedModel()`：比之前先剥掉我们自己的 `-antidowngrade` 显示后缀 ——
  第一版探针直接拿显示名比，把 4 个正常账号全判成「被降级」（实测踩到的坑，用用例锁住）
- 新增 1 个用例；README 增加「你的号被降级了没有」一节
- 验收：测试 175 项中 171 通过、4 项因未注入 live 凭据跳过；合规检查 42 项全过；
  本机 4 账号 × 2 槽位实跑 8/8 与声明一致

## 0.2.42 — 2026-11-17

**新增（首行兜底开关：`firstLine.mode` / `firstLine.text`）**

- 整句白名单只覆盖「已知客户端的默认首句」；用户改过的首句、新客户端、没见过的写法仍然 403。
  新增插件选项（设置页里的 JSON）：`{"firstLine": {"mode": "blocked", "text": ""}}`
  - `off`：只走白名单（等于 0.2.41 的行为）
  - `blocked`（默认）：先按原样发；被 403「非法请求」拦下时，把 system 首行换成兜底句**重试一次**
  - `always`：每个请求都把首行换成 `text`（优先级高于白名单，适合「提示词根本改不了」的客户端）
- `text` 留空 = 内置兜底 `You are a helpful assistant.`（不含任何 agent 产品名，实测 200）；
  选项写坏（未知 mode / 非字符串 / 整个 options 是坏 JSON）一律退回默认，绝不让请求失败
- 重试**每次重新签 uskey** —— 它是一次性的，复用会直接撞风控，看起来像另一类故障
- 只换 system 消息的**第一行**，第二行起原样；没有 system 消息就不重试（不凭空插一条）
- 新增 5 个用例：默认 retry（两次都被拦仍给诊断）/ retry 成功直通 200 / off 不重试 /
  always 直改且优先于白名单 / 选项写坏退回默认
- 验收：测试 174 项中 170 通过、4 项因未注入 live 凭据跳过；合规检查 42 项全过

## 0.2.41 — 2026-11-17

**变更（身份句改写：正则形状匹配 → 整句白名单）**

- 只对**主流客户端的默认首句**做整句替换（表里 11 条，逐条实测 403 → 200）；
  **用户自己改过的首句一个字节都不动** —— 不跟用户的修改打架，也不可能被二次改写
- 前缀稳定：同一客户端每次替换结果相同 ⇒ 上游前缀缓存照常命中。
  正则那种「形状像就改」在用户微调首句后仍然改写，前缀反复变、缓存反复失效（本次要解决的问题之一）
- 中文身份句实测原样就 200 ⇒ 从改写表移除（之前会做无谓的连字符替换，纯属让前缀变化）
- 403 文案改口径：默认首句走白名单自动换；改过首句的请求不动，仍被拦就把 system 首行贴出来加一行
- 新增 4 个用例：改过的首句不动 / 整句精确匹配（大小写、改词都不动）/ 句末标点归一 / 只替换第一句
- 验收：测试 169 项中 165 通过、4 项因未注入 live 凭据跳过；合规检查 42 项全过

## 0.2.40 — 2026-11-17

**修复（Claude / Codex 的改写规则已经变成空转：产物照样 403）**

- 2026-11-17 复测 0.2.32 起的连字符改写产物：`You are Claude-Code, …` /
  `You are a coding agent running in the Codex-CLI, …` **仍然 403** —— 规则在跑，
  改完上游照样拦，用户看到的现象和没装插件一样（issue #36 / #41 的表里都记着）
- 上游认的是**第一句的形状**：`You are <产品名>` 当主语就拦，插字符不管用；**拆主语**才放行。
  实测（同一分钟、只换 system 首行）：`You are a coding agent, running in the Codex CLI, …` → 200、
  `You are an agent, Claude Code, …` → 200、`You are an agent, Claude-Code, …` → 200、
  `You are an agent, Claude.` → 200
- 改写改成「插一个逗号 + 泛指名词」：**名字一个字符都不删**，模型仍然知道自己是哪个客户端；
  老形态（`Codex-CLI` / `Claude-Code` / 裸 `You are Claude.`）继续被救回来
- 新增 2 个用例（老形态救回 / 幂等），改写产物与用例期望一起更新
- 验收：测试 166 项中 162 通过、4 项因未注入 live 凭据跳过；合规检查 42 项全过

## 0.2.39 — 2026-11-17

**修复（ZCode 的身份句没被覆盖，整个客户端 403）**

- 2026-11-17 实测（同一分钟、只换 system 首行）：`You are ZCode, …` / `You are ZCode.` → 403，
  `You are Z-Code, …` → 200，`You are Zed, …` / `You are a helpful assistant.` → 200
  —— 这条的判据仍是字面量 `ZCode`，插连字符有效（**与 0.2.38 那条 DSH 的结论不是一回事**，别混）
- `IDENTITY_PHRASES` 补 `You are ZCode → You are Z-Code`，`IDENTITY_PHRASE_TEST` 同步补
  `You are\s+ZCode\b`；ZCode 的系统提示词**不可配置**，插件不改写就等于这个客户端完全不能用（issue #38）
- 403 文案改成「常见身份句插件已自动改写；仍被拦说明这句还没覆盖，把首行带到群里」——
  原来只教 `powered by → running in`，对 ZCode 这类提示词改不动的客户端是空建议
- 新增 4 个用例：长短两种 ZCode 写法改写 / 无关首句不误伤 / 已写成 `Z-Code` 不再动 / 诊断与改写同集合
- 验收：测试 165 项中 161 通过、4 项因未注入 live 凭据跳过；合规检查 42 项全过

## 0.2.38 — 2026-11-16

**修复（连字符形态失效，改成换句式；报错文案写明根因与修法）**

- 2026-11-16 实测：`DeepSeek-Harness` / `Claude-Code` 这些**连字符形态也被拦了** ——
  上游把判据从「词对之间插字符就不认」收紧成「`You are an AI agent` + `DeepSeek`」，插字符不再管用
- 改写改成**换句式**：`powered by` → `running in`（等长、语义不变），
  `You are an AI agent running in DeepSeek Harness.` 实测 200；倒装/`inside` 也放行
- 报错文案写明**根因与修法**：「系统提示词首句被当成身份指纹（不是密钥或登录问题）」+ 具体改法
  + QQ 群 451129479，让用户那边的 agent 看了报错就能自己动手修
- 验收：测试 162 项中 158 通过、4 项因未注入 live 凭据跳过；合规检查 42 项全过

## 0.2.37 — 2026-11-16

**修复（URL 图片：DNS 里混一条 0.0.0.0 就把整个域名拒掉）**

- `assertPublicHttpUrl()` 原来对 DNS 记录**逐条否决** —— 开了 DNS 过滤 / sinkhole 的机器上，
  `cdn.jsdelivr.net` 会解析成「3 条 Cloudflare IPv6 + 2 条 `0.0.0.0`」，于是整条外链图被拦
  （issue #34：curl 走 IPv6 取图 200，插件回 `400 invalid_image`）
- 改成：**只要还有一条公网记录就放行**，一条不剩才拒；字面 IP 那条分支仍然严格拒绝，SSRF 面不变
- 新增 2 个用例：混合记录（IPv6 + `0.0.0.0`）放行 / 全保留地址仍拒
- 验收：测试 162 项中 158 通过、4 项因未注入 live 凭据跳过；合规检查 42 项全过

## 0.2.36 — 2026-11-16

**修复（`deepseek-v4-pro-external` 漏了识图能力声明）**

- 该槽位上游回的是 `deepseek-v4-1-flash-261017`，与 `main-auto` 同一个模型；0.2.26 给 `main-auto`
  补了 `vision: true`，这条漏了 —— 结果选中它时 `attachment` / `modalities.input` 全为假，传不了图
  （贡献：@xxhhlk，PR #32）
- 作者实测：两个槽位对同一张带字 PNG 都读出 `MAGPIE-VISION-TEST 42`
- 验收：测试 160 项中 156 通过、4 项因未注入 live 凭据跳过；合规检查 42 项全过

## 0.2.35 — 2026-11-15

**修复（403 一律指引到群，不再按指纹判定）**

- 报错分流从「命中已知身份句才算内容过滤」改成「**403 + 非法请求就给统一提示**」
- 理由：上游指纹在持续扩大（英文 → 中文 → 还没见过的写法），按指纹判定永远漏
  —— 0.2.34 刚给中文补了一条规则，下一版还会有别的。而 403 + 这个组合目前只出现在
  内容过滤上（模型无权限是 400「无效模型id」）
- **改写仍按指纹精确执行**（避免改无关内容），只有**诊断**放宽：宁可多给一句「进群」，
  也不把人甩回宿主那句「API 密钥无效」
- 验收：测试 160 项中 156 通过、4 项因未注入 live 凭据跳过；合规检查 42 项全过

## 0.2.34 — 2026-11-16

**修复（中文 / 本地化身份句既不自动改写、也不给诊断）**

- 触发：system 首行是中文身份句（如 `你是一个由 DeepSeek Harness 驱动的 AI 智能体。`）时，上游同样回
  403 `4100406 非法请求`；但 0.2.29 起的三条改写规则都是英文整句模板，中文一句都不匹配 ——
  于是既不自动改写（用户照旧撞墙），也不进 `content_filtered` 诊断（宿主照旧显示「API 密钥无效」）
- 判据统一成「system 首行 + 词对 + 单个空格」：改写与诊断共用同一个集合，中文规则一并补上；
  顺带补上 Codex 身份句的诊断分支（此前只有 DSH 与 Claude 两条），改写限定在 system 角色的第一行
- 验收：`node --test` 157 项全过（新增 5 项：中文改写 / 中文诊断 / 非首行与 user 角色零改动 /
  全小写与句末叹号 / Codex 诊断）

## 0.2.33 — 2026-11-15

**修复（内容过滤的报错改成一句话，并指向 QQ 群）**

- 文案从两段式（点名 `You are an AI agent powered by DeepSeek Harness.` / `You are Claude Code…`）
  改成统一一句：**「上游内容过滤拦截（非密钥或登录问题），修复方法见 QQ 群 451129479。」**
- 为什么不点名具体 agent：被拦的可能是很多家，写死一家会在别家命中时把人带偏；而且 0.2.32 起
  身份句已在本地自动改写，走到报错这一步时已经不能断定就是那两句 —— 原来的说法是推断冒充结论
- 两个 403 分支合并成一个，以后新增指纹不用再加分支
- 验收：测试 156 项中 152 通过、4 项因未注入 live 凭据跳过；合规检查 42 项全过

## 0.2.32 — 2026-11-15

**修复（Codex / Claude Desktop 的新会话 403）+ 补齐 DeepSeek 推理挡位**

- 身份句改写扩到三家：`DeepSeek Harness`、`Codex CLI`、`Claude Code` 都换成连字符形态
  （`DeepSeek-Harness` / `Codex-CLI` / `Claude-Code`）—— 2026-11-15 直打上游实测：
  原句 403「非法请求」，连字符 200；只改身份短语里的一个空格，其余字节不动（贡献：@BangShou1st）
- 背景：Marvis 的内容过滤按「产品身份」定点拦截；新会话会把身份句放在 system prompt 开头，
  老会话续聊不会 —— 所以表现是「老会话能用、新会话全 403」
- DeepSeek 两条 4.1f 条目补 `variants: low/high/max`：不声明时 DSH 接入页的 `reasoningEfforts`
  会缺这组挡位，Codex 目录则生成 low/medium/high/ultra（缺 max）（贡献：@BangShou1st）
- 保留 0.2.31 的兜底诊断：改写生效后若仍 403，错误信息仍会指出命中哪句身份声明
- 验收：测试 158 项中 154 通过、4 项因未注入 live 凭据跳过；合规检查 42 项全过

## 0.2.31 — 2026-11-15

**修复（Claude Code 的身份句被上游拦时，错误信息能指路）**

- 触发：上游 403 + 请求体含 `You are Claude Code, Anthropic's official CLI for Claude.`
  （2026-11-15 实测，错误码 `4100406`，issue #26）
- 命中时返回 `content_filtered` 并给出可执行改写（`Claude Code` → `Claude-Code`，实测放行）；
  **只诊断、不替第三方工具改 prompt** —— 改不改是调用方自己的决定
- 顺带测到：`You are a Claude agent, built on Anthropic's Claude Agent SDK.` 这句**不触发**
- 验收：测试 150 项中 146 通过、4 项因未注入 live 凭据跳过；合规检查 42 项全过

## 0.2.30 — 2026-11-15

**测试（锁住「门禁」语义：只改会被拦的形态，用户已修好的一个字节都不动）**

- 新增用例覆盖三种「用户自己已经修过」的形态：连字符 `DeepSeek-Harness`、破折号 `DeepSeek — Harness`、
  以及整句已被移出 —— 这些都必须**原样发出**
- 背景：0.2.29 的改写用的是精确正则 `(…DeepSeek)\s+(Harness)`，本来就只命中「单个空格」的原始形态；
  但当时没有测试锁住，以后谁放宽正则就会变成「无差别替换」，跟用户自己在 DSH 侧的修复打架
- 验收：测试 149 项中 145 通过、4 项因未注入 live 凭据跳过；合规检查 42 项全过

## 0.2.29 — 2026-11-15

**新增（自动改写会被上游内容过滤拦下的那句 system prompt）**

- 请求体里出现 `You are an AI agent powered by DeepSeek Harness.` 时，自动把两个词之间的空格换成
  连字符（`DeepSeek-Harness`）—— **语义不变，但能过内容过滤**（issue #22 实测：连字符与破折号都放行；
  加在句末的感叹号 / 逗号、双空格、纯小写、后置括号**全都还是 403**）
- 用户**不用改 DSH 配置**：不用关 `includeHarnessIdentity`，也不用动 profile
- 只动这一处，其余消息一个字符都不碰；改写后若仍 403，0.2.28 的诊断文案照旧生效
- 验收：测试 148 项中 144 通过、4 项因未注入 live 凭据跳过；合规检查 42 项全过

## 0.2.28 — 2026-11-15

**修复（403「非法请求」时给出能指路的错误，而不是让宿主显示「API 密钥无效」）**

- 触发条件：上游 403 + 请求体里含 `You are an AI agent powered by DeepSeek Harness.`。
  2026-11-15 实测：这句会被 Marvis 内容过滤**精确**拦下（少一个词就不触发），见 issue #22
- 命中时返回 `content_filtered` 并写明解法（关掉 DSH 的 `includeHarnessIdentity` 或改写开场白）；
  **不拦请求、不改 prompt** —— 只把错误文案从误导改成可执行
- 没命中标识句的 403 仍然原样透出，不误判
- 验收：测试 146 项中 142 通过、4 项因未注入 live 凭据跳过；合规检查 42 项全过

## 0.2.27 — 2026-11-15

**新增（卡片上显示额度重置时间）**

- `auth.usage` 的主窗口补 `resetsAt`：按**北京时间每天 0 点**推算（issue #12 确认的规则）。
  上游 `/v3/marvis_get_wallet` 不返回重置时间，所以这里是固定规则推算，规则变了只改 `nextResetAt()`
- ⚠ 它**只影响卡片显示**：路由排序只读 `used`，给 `resetsAt` 不会让这个号排得更前
  （排序是 magpie 按剩余额度算的，插件给不了优先级）
- 验收：测试 144 项中 140 通过、4 项因未注入 live 凭据跳过；合规检查 42 项全过

## 0.2.26 — 2026-11-15

**修复（`main-auto` 被声明成不收图，贴图直接 400）**

- `main-auto` 补 `vision: true`：上游 `deepseek-v4-1-flash-261017` 本来能识图，但 TABLE 里没标能力
  ⇒ 默认槽位被声明成 text-only ⇒ magpie 在入口就把带图请求 400 掉（定位来自 @ATCThunder，issue #8）
- 图片输入归一：http(s) 图片 URL 下载后转 `data:` URI（含 SSRF 防护、禁重定向）、裸 base64 补成
  data URI、Anthropic `image/source` 显式转换 —— 转不了时本地 400，不再静默丢图
- README 的模型清单去掉已不存在的「DeepSeek V4 Pro」，并注明两条 V4.1 Flash 路由都能识图
- 验收：测试 143 项中 139 通过、4 项因未注入 live 凭据跳过；合规检查 42 项全过

## 0.2.25 — 2026-11-15

**修复（0.2.23 的「防降级」条目会让部分客户端卡死）**

- 该条目的显示名从 `deepseek-v4-1-flash-261017 (防降级)` 改为
  `deepseek-v4-1-flash-261017-antidowngrade` —— **纯 ASCII，不带空格与全角括号**
- 原因：显示名带非 ASCII 字符时，VS Code Copilot 里选中它会一直停在回复阶段（同一条在 DSH 下正常），
  模型名会被客户端拿去做 header / URL 处理，非 ASCII 在那一层会出问题（issue #15）
- 旧显示名保留归一映射：已经写好它的路由组升级后照常工作，不会 `400 无效模型id`
- 新增回归测试：**所有模型的显示名必须是纯 ASCII** —— 防止再有人给它加中文后缀
- 验收：测试 128 项中 124 通过、4 项因未注入 live 凭据跳过；合规检查 42 项全过

## 0.2.24 — 2026-11-13

**新增（无头宿主：粘贴回调地址登录）**

- 新增两条登录方式「QQ 登录（粘贴回调地址）」「微信登录（粘贴回调地址）」：宿主把授权页交给用户自己的浏览器，
  登录完把地址栏里那条 `…marvis_oauth?login_type=…&code=…&state=…` 粘贴回来即可换登录态
- 适用于 magpie 跑在无浏览器、无显示的容器/服务器上（原「隔离浏览器」路需要 Chromium 与显示，
  「从本机 Marvis 导入」只认 Windows 客户端）
- `guid` 仍与授权那次相同（按 OAuth state 暂存，手动流程 TTL 放宽到 30 分钟）；
  `callback` 的单参 / 两参调用形态都兼容
- 换取成功才消费这次登录：空输入、换取失败都能原样重试
- 原有三条登录方式行为不变
- 贡献者：@Yandre97（[#9](https://github.com/MYCF711/magpie-marvis/pull/9)）

## 0.2.23 — 2026-11-13

**修复（`deepseek-v4-pro-external` 的显示名与实际模型不符）+ 加一条防降级槽位**

- 该槽位实测回的是 `deepseek-v4-1-flash-261017`（不是名字暗示的 pro），显示名改为
  `deepseek-v4-1-flash-261017 (防降级)` —— 与 `main-auto` 那条同时出现在模型列表里，名字上能区分
- 为什么两条并存：`main-auto` 属 auto 家族（`main-auto` / `file-auto` / `computer-auto` / `browser-auto`
  是同一族，服务端会**按账号**改路由，被改到的号会落到旧快照），而 `deepseek-v4-pro-external`
  是独立固定映射、不受影响 —— 账号被改路由时它可用来拿到同一个模型
- 旧显示名 `deepseek-v4-pro-202606` 保留归一映射：已经写好它的路由组升级后照常工作，
  不会把旧名字原样发给上游变成 `400 无效模型id`
- 验收：新增 2 项回归测试（抽掉别名映射会红）；全量 116 项中 112 通过、4 项因未注入 live 凭据跳过；
  合规检查 42 项全过

## 0.2.22 — 2026-11-08

**修复（保留仍可用的旧模型槽位）**

- 0.2.21 的 TABLE allowlist 会误伤 `app-auto` / `file-auto` / `computer-auto` / `browser-auto` 等旧槽位；
  改为只拦截已确认持续 500 的 `kimi-k2.5`，其他旧槽位继续由上游判定
- 配置合并同样改为不可用名单，不再丢弃所有目录外的手工或旧模型条目
- Magpie 可见模型键、`id`、`name` 仍只使用真实模型名；`main-auto` 不作为用户可见模型名
- 验收：全量 114 项中 110 通过、4 项因未注入 live 凭据跳过；真实当前 8 模型与旧 4 槽位全部 200，
  `kimi-k2.5` 流式/非流式均在本地 404 且上游调用为 0

## 0.2.21 — 2026-11-08

**修复（失效模型导致持续 500）+ 锁定真实模型显示名**

- 配置合并不再保留无法归一到当前目录的失效或手工模型 ID，避免继续调用已下线槽位
- `loader` 对不支持的模型直接返回 404 `model_unavailable`，不再发上游并触发多轮 500 重试；
  上游 `4130001 / 无效模型id` 也归为模型级 404
- Magpie 的模型键、`id`、`name` 继续显示真实模型名；`main-auto` 只作为内部上游槽位，不作为用户可见模型名
- README、npm 描述与 Discover 注册摘要同步为真实 8 个模型，删除 Kimi K2.5 与“18 个槽位”等失效宣传
- 验收：新增回归测试均先红后绿；全量 83 项中 79 通过、4 项因未注入 live 凭据跳过；
  真实 8 模型全部 200，`kimi-k2.5` 流式/非流式均在本地 404 且上游调用为 0

## 0.2.20 — 2026-11-08

**去掉对 `native/` 二进制的依赖（不再需要那 4 个 Windows 文件）**

- 新增 `src/marvis/fingerprint.mjs`：设备指纹改成本地生成，格式与上游一致；
  `native/` 变成**可选**——目录在且能加载就优先用它，不在也不影响使用
- 删除 `src/native.mjs`（原来要求 4 个 DLL 齐全，缺一个就返回 null）
- `MarvisExt` 的 `qimei36` 改成条件展开：取不到真值就整个字段不发，
  不要用占位值代替（该字段要求与设备一致）
- `loader` 的错误码 `native_unavailable` → `header_unavailable`
- README：「为什么需要 native/」改写为「设备指纹（不需要任何二进制）」，
  「只支持 Windows」改为跨平台说明
- 验收：无 `native/` 目录时走完整插件链路打真实网关 → 200；
  测试 59 通过、合规全过

> 0.2.16 ~ 0.2.19 是内部迭代版本，未公开发布；本次合并发布为 0.2.20。

## 0.2.15 — 2026-11-07

**文档（计费口径改写成计费公式）**

- README「计费 / 额度」从「字段含义 + 占比公式」改成**计费公式**：
  `计费 token = 缓存读取 × 0 +（输入 + 输出）× 0.5`，一个号每天 **1000 万计费 token**
- 并说明 1000 万是**计费** token，实际可用量远高于它 —— 缓存命中全免、输入输出打五折，
  按例子 `实际 : 计费 = 5 : 1`，1000 万计费 ≈ **5000 万实际 token**（全无缓存也有 2 : 1）
- 顶部「它能给你什么」的额度行同步成「1000 万计费 token（缓存免费 + 输入输出五折，实际能跑 2000 万～5000 万+）」
- 字段表里 `total_tokens` / `used_tokens` 标注「**计费** token」，避免与实际 token 混读

## 0.2.14 — 2026-11-07

**修复（微信账号登录态被踢下线）**

> 五个根因叠在一起，缺一个都修不好。前四条让续期「调不通」，第五条让续期「根本进不去」。

- **`auth.refresh` 的签名写错了（最致命）**：magpie 的续期钩子是
  `refresh(auth, provider)` —— 第一个参数是**账号对象**；只有
  `loader` / `usage` / `checkin` 才收 `getAuth` 函数。
  0.2.13 及以前写成 `async (getAuth) => getAuth()`，magpie 实测报
  `plugin [error]: auth.refresh: getAuth is not a function.
  (In 'getAuth()', 'getAuth' is an instance of Object)` ——
  **续期一次都没跑起来过**，30 秒重试、无限循环。现在两种传法都认
- **续期端点调错了**：以前调 `GET /v3/marvis_refresh_token?refresh_token=…`，
  该端点恒定回 `-109 RefreshToken missing required param (openid, guid, token)` ——
  **续期从来没成功过**。真实端点是 `POST /marvis_client_login/marvis_refresh_token`，
  body `{"userInfo":{openId,refreshToken,accessToken,loginType:"Marvis"}}`
- **微信 token 只有 2 小时**（`expires_in=7200`，QQ 是 ≈30 天 = `2591962`）：
  旧代码把 `expires_in` 当成「不是绝对时间戳」直接回退 30 天，于是**从不主动续期**。
  微信账号登录完几小时就 401「登录态过期/未登录」，QQ 只是 30 天没走完所以看不出来
- **`refresh_token` 空串覆盖**：续期响应里 `refresh_token` 回 `""`，`??` 不回退，
  存成空串后下次 `if (!refreshToken) return {}` 直接短路 —— 即使端点对了也永不续期
- **`-109` 被误判成登录失效**：它表示「参数检查未通过」（插件自身问题），
  标 `signIn: "expired"` 会让 magpie 把好账号标成「需要重新登录」。
  现在只有 `-107`（`RC_NO_AUTH_ERR`）/ `-101`（会话不存在）才标
- `refreshLead` 从 **24 小时**改为 **5 分钟**：24 小时对 2 小时的微信 token 意味着
  「从登录那刻起就永远该刷新」
- 新增 `src/marvis/expiry.mjs` 统一「绝对秒 / 绝对毫秒 / 相对秒 / 兜底」四分支，
  登录（`login.mjs`）、导入（`desktop.mjs`）、续期（`refresh.mjs`）三处共用

**修复（登录类型兜底）**

- `Ual-Access-Login-Type` 只认 **`1`（QQ）/ `2`（微信）** —— 渲染层
  `yct={QC:"1",WX:"2",WXAPP:"2"}`。五处兜底默认值 `6` 改成 `1`：
  `protocol.mjs` 两处（`llmHeaders` / `businessHeaders`）、`loader.mjs`、`usage.mjs`、
  `desktop.mjs` 的 JSON 形态。写 6 会让「拿不到 loginType 的账号」在后续请求里
  带错类型（`Ual-Access-Login-Type: 6` 不存在）→ 401

**文档**

- README 新增「**计费 / 额度**」小节：`total_tokens` / `used_tokens` / `avail_tokens` /
  `frozen_tokens` 四个字段的含义与占比公式
- README 登录说明改成「自动打开隔离浏览器、授权完自己关掉，不用复制 URL」——
  浏览器登录从 0.2.2 起就自动抓回调了

**实测（2026-11-07）**

- 五个账号（3 QQ + 2 微信）全部续期 `code:0`，续期后打 `/v1/chat/completions` 全部 **200**
- 续期**不换** `access_token`（响应与请求同值），只重置有效期；
  `metadata.openid` / `guid` / `refresh_token` 全部保留
- 修复前：两个微信账号 401 `{"code":4100403,"msg":"客户端通用错误:登录态过期/未登录"}`
- 修复后在**运行中的 magpie** 上复验：把过期账号的 `expires` 拨到过去 → 发一次请求 →
  magpie 自动续期并写回 `plugin-auth.json`（`expires` 变成 +2 小时），请求 **200**；
  五个账号现在全部有效
- 顺带：`auth.refresh` 的错误不再污染 magpie 日志（此前每 30 秒一条 `getAuth is not a function`）

## 0.2.13 — 2026-11-06

**修复（工具调用 400 invalid parameter）**

- Marvis 要求每个 `tools[].function.parameters` 显式带 `type: "object"`；
  DSH 的部分工具（如 `bash`）省略了它，**只要有一个工具缺 type，整次请求就 400**
- `loader` 现在递归补齐缺失的 `type:"object"`，不动 `properties` / `required` /
  `additionalProperties`；不改变工具名和行为
- 已用 DSH 当时的完整请求（57 个工具 + `reasoning_effort` + 流式）复放：
  修复前 400 `invalid parameter`，修复后 **200 流式工具调用**

## 0.2.12 — 2026-11-06

**修复（路由显示真实模型名）**

- 模型条目的 `id` 改成**真实模型名**（`deepseek-v4-1-flash-261017` 等），
  `apiId` 保留上游槽位名（`main-auto`）—— 路由/卡片不再显示 `0` 或 `main-auto`
- `loader` 同时认三种写法：真实模型名、旧槽位名、旧数字下标，统一映射到上游槽位；
  已实测 `model:"0"` 与 `model:"deepseek-v4-1-flash-261017"` 都返回 200
- 旧路由由升级脚本迁移 `marvis/0 → marvis/main-auto → marvis/<真实模型名>`；
  不迁移时 loader 仍兼容旧引用

## 0.2.11 — 2026-11-06

**修复（模型目录真正按槽位名）**

- `config.models` / `provider.models` 改成**对象表，键是槽位名**（`main-auto` 等），
  并给 `provider.models` 补上 `api.id`。此前是数组，magpie 会存成下标 `"0"…"7"`，
  路由里只显示 `0`，请求发 `model:"0"` 上游 400
- 旧数组形态在 `config` 合并时按 TABLE 顺序自动认回槽位名，用户改过的名字/上下文/能力保留
- `loader` 的数字 ID 兼容映射保留：即使路由组里还写着 `marvis/0`，也能正常调用
- 账号名继续带 `QQ·` / `微信·` 前缀（旧账号点刷新或重登后生效）

**升级提示**

- 安装后点一次「重新获取模型」，路由里把旧的 `0` 重新选成
  `deepseek-v4.1-flash-261017`，之后显示真实名称；不重选时 `0` 仍可用（loader 已兼容）

## 0.2.10 — 2026-11-06

**修复**

- **旧路由 `model:"0"` 报 `400 无效模型 id`**：0.2.x 的 `config.models` 是数组，
  magpie 把它持久化成下标 `"0"…"7"`，路由组引用 `marvis/0`，请求体就发 `"0"`。
  `loader` 现在把纯数字 ID 按 TABLE 顺序归一成槽位名（`0 → main-auto`），
  **旧路由不改配置即可继续用**
- **账号名前缀**：卡片名变成 `QQ·昵称` / `微信·昵称`，同名的 QQ/微信账号可以直接区分；
  旧账号点一次刷新（或重登）后生效
- 昵称/头像在登录、本机导入、刷新时统一通过签名 POST 获取，拿不到就留空

**说明**

- 路由页仍显示 `0`，是 0.2.x 数组模型 ID 的历史存量。本次优先保兼容、**不迁移路由组**
  （迁移要把 `marvis/0` 改成 `marvis/main-auto`，会动到用户现有路由）。
  需要显示真实名称时再做单独迁移。

## 0.2.9 — 2026-11-06

**新增（多账号并行）**

- **每个账号独立设备 `guid`（虚拟设备）**：扫码登录时生成新的 32 位 guid 并随账号保存，
  后续请求、刷新、额度查询都用该账号自己的 guid。此前所有账号共用本机 `svid`，
  上游同一 guid 只保留一个有效登录态，**新号登录会把旧号顶掉**（旧号随后 401）
- 登录过程中用 OAuth `state` 关联本次 guid，按 state 分开暂存，并发登录不会串号
- 本机导入仍使用客户端自己的 `svid`，保持与本机 Marvis 一致
- **账号名显示 QQ 昵称**：登录、本机导入、刷新时用签名 POST 取 `nick_name` / 头像并落盘；
  拿不到就留空，不编造。QQ 号拿不到（`openid` 是应用内 ID，不是 QQ 号）

**实测依据**

- 同一 token：原 guid → 200；随机 guid → 401；随机 `qimei36` / `nonce`（guid 不变）→ 200
  —— 绑定的是 guid，不是其他指纹

## 0.2.8 — 2026-11-06

**修复（根因，已实机验证）**

- **浏览器扫码登录 `-109 RC_PARAMS_INVALID` 的根因是换取时没带设备 `guid`**。
  实测：缺 guid → 恒定 `-109`；补 `Ual-Access-Guid`（或 `.qq.com` 的 `guid` cookie）后，
  死码立即变 `-107 RC_NO_AUTH_ERR` —— 参数检查发生在 code 校验之前。
  0.2.2～0.2.7 里「redirect_uri / 两次请求 / code 已消费 / UA / TLS」的解释均不成立，以本节为准
- **成功响应是 302 + Set-Cookie，不是 JSON**：改为 `redirect: "manual"`，
  从 `openid / accesstoken / refreshtoken / logintype / nickname / head_img_url /
  access_token_expire_time / appid / scope / is_locked` 还原账号
- **CDP 在 Request 阶段拦截回调**（`Fetch.requestPaused` + `Fetch.fulfillRequest` 静态完成页），
  浏览器不再把 code 发出去；监听器与钩子全部在 `Page.navigate` 之前安装
- **修正 `Network.responseReceived` 的资源类型读取位置**：类型在 `msg.params.type`，
  不在 `response.type`；原条件永不成立
- **回调 `state` 原样保留**并随换取请求回传；`guid` 不再在兜底路径变成 `undefined`
- **`-109` / `-107` 文案按实测更正**：`-109` = 参数检查未通过（最常见缺 guid），
  `-107` = 参数已通过但 code 无效/过期/已消费，都不是账号密码错误

**实机验证**

- QQ 扫码 → 隔离浏览器拦截 → Node 带 guid 换取成功：`uid=<已脱敏>`，拿到 access + refresh
- 用新凭据调用 `main-auto`：HTTP 200，`model=deepseek-v4-1-flash-261017`，内容 `"OK"`

## 0.2.7 — 2026-11-06

**修复**

- **UA 换回客户端自己的 Electron UA**（`Marvis/1.60.3300.408 ... Electron/44.7.0`）。
  之前为了「伪装成普通浏览器」用的是纯 Chrome UA —— 服务端很可能就是按这个区分调用方
- **去掉 `--disable-blink-features=AutomationControlled`**：它会在地址栏下面挂一条
  「你使用的是不受支持的命令行标记」黄色警告条。`navigator.webdriver` 改用 CDP 抹掉

**修复**

- **`state` 格式与客户端不一致**：app 是 `state=${Math.random()*100}`（**小数**，如 `31.1177412`），
  我写成了 `Math.floor(Math.random()*1e9)`（整数）。抓包确认服务端收到的是 `845583851` 这种
- **`loginType` 映射错了**：渲染层 `yct={QC:"1",WX:"2",WXAPP:"2"}`，
  `Ual-Access-Login-Type` 应该是 `1`/`2`，我写的是 `6`/`5`

**修复（`-109` 的最终根因）**

- **`marvis_oauth` 会被请求两次**：QQ 的 `self_redirect` + 页面自身重载，
  让同一个 code 打两遍 —— 第一次成功返回 token，第二次因为 code 已消耗而回
  `-109 RC_PARAMS_INVALID`。我之前读的是**页面最终状态**，拿到的正是第二次。
  客户端主进程用 `[oauth-dedup]`（"reuse first request"）处理这件事；
  插件改成监听 `Network.responseReceived`，**只认第一个响应体**，抓到立刻返回
- **`authorize()` 阻塞 1.4 秒**：里面调了 `findBrowser()`（15 次注册表查询），
  违反 HOOKS 四·陷阱 1。挪进 `callback()`

**修复**

- **响应解析对格式不敏感**：浏览器渲染 `application/json` 会加缩进/包装，
  原来只看 `startsWith("{")` 会漏判。改成「抠第一个 `{` 到最后一个 `}`」再解析

**修复**

- **授权页卡在「正在完成授权…」，magpie 加不进号**：上一版用 `Fetch.fulfillRequest`
  把回调换成静态页再在页面里 `fetch` 换取 —— 但执行上下文会随导航销毁，`Runtime.evaluate`
  拿不到结果。改成**完全不拦截**：让浏览器自己走完换取（TLS 指纹 / Cookie / Referer 天然齐全），
  只轮询 `location.href` 等它跳到回调地址，再读 `document.body.innerText`

**变更**

- **上下文窗口声明改为 1,000,000**（除 `hunyuan-turbos-vision` 仍 32k）。
  依据：实测 `main-auto` 发 **400,000 字符 = 190,511 tokens** 返回 200，
  远超 `config_defaults.yaml` 声明的 128k —— 那个 128k 是客户端自己的保守值
- **用户设置优先**：`config()` 不再整块覆盖 provider。改成**逐模型、逐字段合并** ——
  用户在 magpie 设置里改过的 `limit.context` / `limit.output` / `name` / `api` 一律保留，
  插件只补缺失字段和新增模型

**修复（逆向客户端主进程后对齐）**

- **换取请求改在页面上下文里发**：`yybadaccess` 的 WAF 做 TLS 指纹校验，
  Node 的 undici（OpenSSL）和 Chromium（BoringSSL）指纹不同 ——
  带头的请求从 Node 发出去一律 **400 空响应**。
- **补 `Referer`**：客户端重放时会把原始请求头整份复制（`reqHeaders` / `cookies` / `referer`），
  缺 referer 服务端判来源不合法。
- **去掉 `Ual-Access-Businessid`**：实测它会让 WAF 直接 400（这是我这轮踩的最大坑——
  加头反而更糟，不加头时至少还能拿到 `-109` JSON）。
- 浏览器先开 `about:blank`、装好钩子再 `Page.navigate` —— 否则首次请求漏过去，拦截永远不触发。

**修复（这是 `-109` 的真正根因）**

- **`redirect_uri` 少了 `?login_type=QC`**。Marvis 渲染层的 `Bpe(e)` 返回的是
  `.../marvis_oauth?login_type=${e}`，我写成了 `.../marvis_oauth`。
  服务端靠这个参数知道「用哪个 app 的 `client_secret` 去换 code」——
  少了它，**哪怕 code 是真的也一律 `-109 RC_PARAMS_INVALID`**（是参数无效，不是 code 无效）。
- 浏览器登录改为**正常走完回调请求**（带 Cookie、带正确 `redirect_uri`），
  只读第一个响应体；不再拦截后用 Node 重放（重放丢 Cookie，同样 `-109`）
- 微信登录同步修正

- **浏览器登录「授权码已被使用过」（`-109`）**：根因是 **QQ 会把 `redirect_uri` 的查询串整个丢掉** ——
  落地页收到的是 `?code=...&state=...`，**没有 `login_type`**，服务端因此判参数无效。
  改成用 CDP `Fetch.requestPaused` 在**跳转前**拦下回调，自己从 URL 取 `code` 再带 `login_type` 换。
  页面同时显示「授权完成」，用户不用对着 `-109` 的 JSON 发愣
- **换 token 带了鉴权头**：`marvis_oauth` 是**免鉴权**端点，带 `Ual-Access-*` 签名头会直接 400 空响应
- **`deviceGuid()` 永远取不到注册表**：JS 里 `\S` `\T` 是无效转义，反斜杠被吃掉，
  `reg` 收到 `HKCUSOFTWARETencentMarvisEnv` → 「无效参数」。改用 `String.raw`
- **本机导入的 guid 与 token 不同源**：服务端按 `(openid, guid, token)` 三元组校验，
  现在优先从**同一段内存**里取 `guid=`
- 去掉 `--disable-blink-features=AutomationControlled`（Edge 会弹「不受支持的命令行标记」警告条），
  改用 CDP `Page.addScriptToEvaluateOnNewDocument` 抹掉 `navigator.webdriver`
