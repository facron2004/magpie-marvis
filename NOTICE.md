# NOTICE

本项目的部分**协议原语与工程模式**提炼自以下以 MIT 许可发布的项目。实现已改写为厂商无关的通用版本：
没有复制厂商域名、签名算法、登录页选择器、模型目录或额度表。

## magpie-community/plugins

- 仓库：https://github.com/magpie-community/plugins
- 许可：MIT
- 版权：Copyright (c) 2026 magpie-community contributors；`packages/codearts` 包内 LICENSE 另列
  Copyright (c) 2026 yuweihao17 / Sakura-Natsu，`packages/zen-free` 包内 LICENSE 另列
  Copyright (c) 2026 xiaozhou26。
- 吸收内容：
  - `packages/codearts`（https://github.com/magpie-community/plugins/tree/main/packages/codearts）：
    `parseSseEvents` / `completionFromChunks` / `foldAnswer` 的 SSE 折叠与 tool_calls 合并思路；
    `peekAnswer` 的 200 内嵌错误窥探与 replay 思路（`src/openai-sse.mjs`）；
    `createConcurrencyGate` 的并发闸参考（未直接采用）
  - `packages/zen-free`（https://github.com/magpie-community/plugins/tree/main/packages/zen-free）：
    `stream.mjs` 的 Chat accumulator、`tool-response.mjs` 的 `framesFrom` 帧解析、
    `TextDecoder(fatal, ignoreBOM)` 与 32 MiB 上限（`src/openai-sse.mjs`）
  - `packages/raccoon`（https://github.com/magpie-community/plugins/tree/main/packages/raccoon）：
    loopback OAuth 的 state 单值校验、Host 校验、单次回调与 CSP 处理（`src/oauth-pkce.mjs`）；
    refresh 单飞 + 60 秒回放（`src/refresh-lock.mjs`）
  - `packages/workbuddy`（https://github.com/magpie-community/plugins/tree/main/packages/workbuddy）：
    refresh 单飞 / 短回放结构（`src/refresh-lock.mjs`）

## magpie-marvis

- 仓库：https://github.com/MYCF711/magpie-marvis
- 许可：MIT
- 本仓库在其 0.2.57 之上继续维护。协议、登录和模型目录来自该项目，0.2.58 起的 uskey 现签是这里加的。

## MiraiHub

- 仓库：https://github.com/xiaofan6ya/MiraiHub
- 许可：MIT，Copyright (c) 2026 HanHan666666、Copyright (c) 2026 Chris
- 本仓库 `src/marvis/local-uskey.mjs` 的 uskey 生成算法（AES-128-CBC + TEA 双反馈 + 自定义 base64）
  移植自该项目；JS 版取自 https://github.com/try2223/magpie-marvis-2api （MIT）。
  许可全文与逐项说明见 [THIRD-PARTY.md](./THIRD-PARTY.md)。

## MYCF711 自有 MIT 插件

- `magpie-magicrew-auth` — https://github.com/MYCF711/magpie-magicrew-auth
  - `src/model-context.mjs`：查 `~/.cache/magpie/models.json` 的递归索引与 TTL 缓存模式（`src/model-context.mjs`）
  - `src/hooks/loader.mjs`：工具 schema 兼容改写（`walkSchema` 只走 schema 位置、非布尔 `additionalProperties` → `true`、删 `items:{}`、`items` 子树 union 摊平且不留空 schema）的思路与边界（`src/tool-schema.mjs`）
  - `src/key-store.mjs`：`renewOnce` 按 siteId + account 的并发去重（`src/refresh-lock.mjs`）
- `magpie-officeace` — https://github.com/MYCF711/magpie-officeace
  - `src/login.mjs`：`refreshOnce` 按 refreshToken 键控（`src/refresh-lock.mjs`）
- `magpie-trustoken-auth` — https://github.com/MYCF711/magpie-trustoken-auth
  - `src/oauth.mjs`：`beginOAuth` / PKCE S256 / 127.0.0.1 随机端口回调（`src/oauth-pkce.mjs`）
- `magpie-loomy-auth` — https://github.com/MYCF711/magpie-loomy-auth
  - `tests/mount.test.mjs`：入口唯一函数导出 / 九钩子 / config / loader / usage 的挂载测试结构（`tests/mount.test.mjs`）

## @pigman18/magpie-marvis

- 仓库 / npm：https://www.npmjs.com/package/@pigman18/magpie-marvis （参考版本 `0.7.1`；上游源自 MYCF711/magpie-marvis）
- 许可：MIT，Copyright (c) 2026 magpie-marvis contributors
- 吸收内容：
  - `src/marvis/observation-template.mjs`：官方 Observation `read_file` 模板原文（3129 字，`OBSERVATION_READ_FILE_SYSTEM`）与身份续写提示（`OBSERVATION_ROLE_PROMPT` 基础文案）；
  - `src/marvis/text-bridge.mjs`：在最终透出正文里给残留字面 `<tool_call>` 等标记插入零宽空格（U+200B）以避免被 Magpie 网关 `textcalls.go` 二次解析的思路（`escapeResidualToolTags`）

## zhuweiyou/magpie-marvis（社区 MIT 分支）

- 仓库：https://github.com/zhuweiyou/magpie-marvis （issue #62 多账号复测结论、PR #58 / v0.21.10 裸参数 JSON 兜底思路）
- 许可：MIT
- 吸收内容：严格限制「整条回复为单一 JSON 对象、键集与 `properties` 完全一致、`required` 齐全、类型匹配且唯一命中工具」的裸参数 JSON 还原判据（`extractBareJsonToolCall`）

以上项目的版权归各自作者所有，按 MIT 许可使用。本项目自身同样以 MIT 许可发布，完整许可正文见 `LICENSE`。
