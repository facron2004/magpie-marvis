# 腾讯 Marvis TENCENT · magpie 供应商插件

**把腾讯 Marvis（应用宝 AI 助手）的 models 接进 [magpie](https://usemagpie.ai) / OpenCode —— 直接用可读模型名（如 `Deepseek V4.1 Flash 1214`、`Hy 4.1 Flash`），不用 API key，用 QQ 或微信登录。**

```
多款模型    Deepseek V4.1 Flash Auto 自动路由 + DeepSeek / 混元 / 视觉系列
1M 上下文   七条主力（两条视觉是 32k）
1000 万/天  一个号的计费 token；缓存免费、输入输出五折 ≈ 实际 2000 万–5000 万
免 API key  QQ / 微信授权即用，登录态存在 ~/.config/magpie/plugin-auth.json
```

> 非官方插件。Marvis 是腾讯的产品，这里只是把它自己的模型网关接到 magpie 上，与腾讯无关。

## 功能

- **免 key 登录** —— QQ / 微信 扫码授权，也能直接从本机 Marvis 客户端导入
- **可读模型名** —— 模型列表直接用可读模型名（如 `Hy 4.1 Flash`、`Deepseek V4.1 Flash 1214`），不带 `marvis-` 前缀；上游槽位照旧按真实 id 路由
- **思考三挡** —— `reasoning_effort` 支持 low / high / max，`reasoning_content` 原样透出
- **工具调用 + 识图** —— 上游 `/v1/chat/completions` 按白名单放行官方模板并拒绝非空 `tools`（2027-01-02 18:40 起旧 `Hello` 前缀已失效），插件统一走官方 Observation `read_file` 模板文本桥接（身份续写放末条 user，模板原文逐字不动）并在响应侧还原标准 `tool_calls`：兼容 `<tool_call>` / `<toolcall>`（JSON 或命名标签）、`<parameter>`、DSML（多 `<invoke>` 逐个独立解析不串参数）、裸 `<invoke>`、`[Tool Call: 工具名]`、严格裸参数 JSON、未闭合/残片；自动拆开 `{"arguments":…}` 套娃参数（并清洗出站历史里的旧坏参数防止模型越学越歪）、与原生 `tool_calls` 合并去重，正文不残留工具调用标签
- **反代稳定性（自动重问 + 拒绝分流 + 断线重连）** —— 空回复、过早 `length` 截断、无法解析的坏工具块、误回 `should_compress` 压缩器 JSON 都会自动重问（压缩器 JSON 自动换显式官方槽位重问，绝不把内部 JSON 吐给用户）；正文里作为示例出现的 `<tool_call>` 标记加零宽保护，防 Magpie 网关二次误执行；`ECONNRESET` 建连断线自动换新 uskey 快重试 1 次；桥接后仍被上游回 `4100406` 时按 Magpie `policyRefusal` 约定返回（`400 upstream_policy`）：**不冷却账号、路由组立即切换下一成员、单模型快速返回说明**，文案如实说明非密钥失效
- **system 提示词可用** —— 调用方的 system / developer 文本原样保留并折进首条 user 的 `[System Instructions]` 块（`system` 字段本身留给上游白名单要求的官方 `read_file` 模板原文）
- **额度条准确** —— 读 `/v3/marvis_get_wallet` 的四个字段，空号就显示空
- **多账号** —— 每个账号独立额度，额度耗尽按路由策略切号；同一客户端设备只保留一个有效登录态（见下方登录说明）
- **可换上游** —— `MARVIS_UPSTREAM_BASE_URL` 可指向本机网关或中转

## 模型

**Marvis 系列模型** —— 显示名直接用可读模型名；登录后跟随平台目录上下架。

| 显示名 | 定位 | 上下文 | 工具 | 识图 |
|---|---|---|---|---|
| `Deepseek V4.1 Flash Auto` | 自动路由（推荐） | 1M | ✓ | ✓ |
| `Deepseek V4.1 Flash 1214` | 专业均衡 | 1M | ✓ | ✓ |
| `Deepseek V4.1 Flash 1017` | 轻快 | 1M | ✓ | ✓ |
| `Deepseek V4.1 Flash H20` | 旗舰深度 | 1M | ✓ | ✓ |
| `Deepseek V4 Flash` | 基础轻量 | 1M | ✓ | ✓ |
| `Hy 4` | 旗舰通用 | 1M | ✓ | ✓ |
| `Hy 4.1 Flash` | 极速 | 1M | ✓ | ✓ |
| `Hunyuan Vision 2.0` | 视觉 | 32k | ✗ | ✓ |
| `Qwen3 Vision` | 视觉轻量 | 32k | ✓ | ✓ |

三条要知道的：

- **`Deepseek V4.1 Flash Auto` 是服务端自动路由** —— 按任务难度自动选择模型；要固定档位就选具体的模型条目
- **显示名不是上游 id** —— 发出去的 `model` 仍是上游槽位名；旧显示名（含 0.3.15/0.3.16 的 `marvis-*` 与 0.3.14 的 `marvis-auto` / `marvis-ultra` 等纯代号）升级后仍会自动归一成对应槽位，老路由不受影响；另有 `Deepseek V4.1 Flash 261017`（稳定备用）、`Deepseek V4 Flash 260731` / `Hy 3`（兼容旧槽位）等条目
- **优先选固定档位** —— 想要稳定输出就选 `Deepseek V4.1 Flash H20` / `Deepseek V4.1 Flash 1214` / `Hy 4` 等显式条目，不依赖自动路由的账号快照

> 全量目录以 `magpie plugin list` 为准；模型随平台上下架，这里只列当前实测在的。

## 额度

一个号每天 **1000 万计费 token**。计费 = 缓存读取 ×0 + （未命中输入 + 输出）×0.5，所以实际能跑 2000 万～5000 万 token，缓存命中越多越省。耗尽后上游回 **403**，换个号或等刷新即可，不是封号。

## 安装

在 magpie 的 **插件 → 发现** 搜 **腾讯 Marvis**，点安装；然后在 **供应商 → 添加 → 腾讯 Marvis** 选一种登录方式：

| 方式 | 什么时候用 |
|---|---|
| QQ 登录 / 微信登录 | 常规。会开一个**独立**浏览器窗口（不碰你日常浏览器），授权完自己关掉 |
| 从本机 Marvis 导入 | 已装 Marvis 客户端并登录过（仅 Windows） |
| QQ / 微信登录（粘贴回调地址） | magpie 跑在没有浏览器、没有显示的机器上（NAS、容器、WSL） |

登录态存在 `~/.config/magpie/plugin-auth.json`，多账号就是同一个文件里的多个条目。

**设备要求（2027-01-02 实测）**：模型网关只接受**官方 Marvis 客户端真机设备**的身份（guid 与客户端 qimei36 成对）；插件虚拟设备即使在线注册了 qimei36 配对也会被 4100404 拒绝。因此：

- 本机装了并登录过官方 Marvis 客户端时，QQ / 微信 / 手动粘贴登录会自动改用**客户端真机设备**（与「从本机 Marvis 导入」同一套身份）；同一设备只保留一个有效登录态，用插件登录**另一个账号**会顶掉旧号 / 客户端自己的登录，多账号请分设备。
- 没有官方客户端时，登录会用虚拟设备，并在保存前注册配对 + 做一次真实最小请求校验；校验不过会直接报错、不保存这个注定 4100404 的账号，而不是存一个之后每次请求都失败的号。
- 以前存过虚拟设备账号（guid 不是官方客户端设备）的，升级后第一次请求若仍遇 4100404，会在宿主里被标为登录失效；请删除该账号后重新登录，或改用「从本机 Marvis 导入」。

### 命令行

```bash
# 从仓库源码（拿最新代码）
magpie plugin add github:facron2004/magpie-marvis

# 从 npm
magpie plugin add magpie-marvis

# 确认装上了
magpie plugin list
# magpie-marvis  on
#   marvis (腾讯 {{PERSON_w09ndzcs}} TENCENT, 7 models)  signed in as <账号>
```

## 常见问题

**在 Marvis 客户端里也登录同一个号，会互相踢吗？** 会。`refresh` 会成对轮换 token，旧的立刻失效；同一账号只留一边。

**报 `403 4100404` 风控？** 设备身份没过：2027-01-02 起只有官方客户端真机设备（svid + 客户端 qimei36 成对）被接受。请优先用官方 Marvis 客户端登录后「从本机 Marvis 导入」，或直接点 QQ / 微信登录（检测到本机客户端时会自动用客户端设备，不再造虚拟设备死号）。需要手动指定指纹时可放 36 位 hex 的 qimei36 到 `native/qimei36.txt` 或环境变量 `MARVIS_QIMEI36`；不想联网申请配对可设 `MARVIS_QIMEI36_ONLINE=0`（虚拟设备登录时会被明确拒绝并给出提示）。

**想走本机网关或中转？** 设 `MARVIS_UPSTREAM_BASE_URL`（要含版本路径，如 `http://127.0.0.1:18080/v1`），可选 `MARVIS_UPSTREAM_API_KEY` / `MARVIS_UPSTREAM_MODEL` / `MARVIS_UPSTREAM_ACCOUNT_HEADER` / `MARVIS_UPSTREAM_ACCOUNT_FIELD`。这条路径按 OpenAI 兼容惯例原样转发（保留原生 system / tools，不做模板文本桥接），不发 Marvis 专用头，也不出 uskey。

**旧配置里的模型会不会断？** 不会。旧显示名（含 `marvis-*`）与旧数字下标 `0`…`14` 都归一成当前槽位；实测 400 的旧槽位（`kimi-k2.5`、`claude-*`、`gpt-5.4` 等）在**本地**直接 404，不出网、不拖累账号。

**微信登录用的是谁的 appid？** 官方客户端自带的公开值，已内置。要换设 `MARVIS_WX_APP_ID`。

**为什么还会遇到 403 / 4100406？** 上游 `/v1/chat/completions` 的 `system` 白名单近两天已多次调整（从官方前缀 → `Hello` → 2027-01-02 晚间的 Observation `read_file` 模板），且任何非空 `tools` 都会被拒。0.3.22 起插件统一把 `system` 逐字设为官方 `read_file` Observation 模板并去掉 `tools`、把调用方提示词与工具目录折进 user，登录探针也同步换用该模板。若上游之后再次修改模板白名单导致桥接后仍回 `4100406`，插件会按 Magpie `policyRefusal` 约定返回 `400 upstream_policy`（明确标注非密钥失效、不冷却账号、路由组立即切换下一成员），并同步更新模板。

## 参考源

完整版权声明见 [NOTICE.md](./NOTICE.md) 与 [THIRD-PARTY.md](./THIRD-PARTY.md)。

| 来源 | 用在哪 |
|---|---|
| [MYCF711/magpie-marvis](https://github.com/MYCF711/magpie-marvis)（MIT） | 0.2.57 的协议、登录与模型目录基础，本仓库在其之上继续 |
| [@pigman18/magpie-marvis](https://www.npmjs.com/package/@pigman18/magpie-marvis)（MIT） | 0.3.22 官方 Observation `read_file` 模板原文与身份续写、残留标记零宽保护思路 |
| [zhuweiyou/magpie-marvis](https://github.com/zhuweiyou/magpie-marvis)（MIT） | 0.3.22 Observation 白名单多账号复测结论、裸参数 JSON 严格兜底判据 |
| [xiaofan6ya/MiraiHub](https://github.com/xiaofan6ya/MiraiHub)（MIT） | uskey 生成算法（`src/marvis/local-uskey.mjs`），JS 版取自 [try2223/magpie-marvis-2api](https://github.com/try2223/magpie-marvis-2api)（MIT） |
| [@zhuweiyou/magpie-marvis-fallback](https://www.npmjs.com/package/@zhuweiyou/magpie-marvis-fallback)（MIT） | 在线 qimei36 申请的协议实现 |
| [magpie-community/plugins](https://github.com/magpie-community/plugins)（MIT） | SSE 折叠、OAuth state 校验、refresh 单飞等工程模式 |

---

> 更新记录：[`CHANGELOG.md`](./CHANGELOG.md)

## 许可

MIT。详见 [LICENSE](./LICENSE)。
