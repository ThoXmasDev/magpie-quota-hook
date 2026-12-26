# <img src="icon.svg" width="32" height="32" align="absmiddle" alt="magpie-quota-hook 图标" /> magpie-quota-hook

[English](README.md)

一个轻量的 **Magpie 异步网关请求钩子插件**（`onRequest`）：只要请求经过 Magpie 调用 **Codex 来源的 GPT 模型**（无论带不带 `codex/` 前缀），无论调用方是 **DSH**、**Claude Code**、**Antigravity**、**Hermes** 等其他 Agent，还是 **Codex 本体**，都能实时感知 5 小时与 7 天周额度、最早重置倒计时以及异常紧张/极度宽裕标签。

> 如果你不走 Magpie，只用原生 Codex 登录，请使用独立的 [`codex-quota-hook`](https://github.com/ThoXmasDev/codex-quota-hook)；本插件在 Magpie 中启用时，它会自动静默让位，避免重复注入。

## 特性

- **只对 Codex 来源的 GPT 模型生效**：自动识别所有经由 Magpie Codex 订阅路由的模型（不管模型名带不带前缀），不会误注到按量计费的 `openai/gpt-*` 或 DeepSeek、Gemini、WorkBuddy、GLM 等其他厂商模型。
  - **识别规则**：① `codex/`、`openai-codex/` 前缀直接命中；② 否则查询 Magpie 的 `/v1/models`，匹配所有 `owned_by: "codex"` 的完整模型 ID（如 `codex/gpt-6.3-astra`）及裸名（如 `gpt-6.3-astra`）；③ 若请求为无前缀裸名且 `/v1/models` 未将其归属给其他供应方，额外兜底 Codex 桌面端常见内置名（`gpt-reserve`、`gpt-5.6-sol`、`gpt-5.6-terra`、`codex-auto-review`）。
- **一次安装，全 Agent 生效**：通过 `"magpie": { "hooks": "./hooks.js" }` 跑在 Magpie 内置 Bun 宿主里，自动兼容 `chat`、`anthropic`、`responses`、`gemini` 四种请求协议。
- **精确截断小数（绝不向上四舍五入）**：例如 `99.999` 显示为 `99.99%`，避免高估剩余额度。
- **多号统一文案**：读取 `/v1/magpie/quotas?kept=1` 里的 Codex 订阅账号：
  - 单号：`5小时额度剩余 68%｜2小时后重置`
  - 多号：`5小时额度剩余 99.5%（2个号合计）｜最早2小时后重置`
  - 部分未知：`5小时已知剩余 60%（2个号中1个未知）｜最早2小时后重置`
  - 周额度（每次用户发消息都会附带，健康时不加多余标签；偏紧或快重置仍剩余大量时追加状态标签）：
    - 健康：`…｜周剩余 78%（最早4天20小时后重置）`
    - 紧张：`…｜周剩余 28%（最早4天20小时后重置｜周额度紧张）`
    - 极度宽裕：`…｜周剩余 65%（最早1天后重置｜周额度极度宽裕）`
- **多号阈值软化（`≥ 5` 个号）**：当可读账号数 ≥ 5 且合计剩余额度 ≥ 1 个完整号时，将“极度紧张”软化为“额度紧张”。
- **每次提问实时可见，工具续传尾追加保缓存**：绝不改动 `system`、`model`、`stream`、`tools`、`tool_choice`，也绝不回改历史中的旧 `user` 消息。
  - 用户发新消息时，默认每次都会把一行短提示附到最新 `user` 消息末尾（无论新旧会话、刚切模型还是第几轮提问都能看到实时额度；设 `throttle: true` 可按变化幅度/间隔节流）。
  - 纯工具结果续传时，仅在额度跨档变化（5%/3%/1%）、状态标签/重置点变化或距上次提醒超过 `remindIntervalMs`（默认 10 分钟）时，才在请求**最末尾**追加一条 `user` 短提示（紧跟在最新工具结果之后），确保前序 `tool_result` 与历史前缀缓存完整命中。
- **隐私安全 & 故障放行**：不保存邮箱或令牌；若 Magpie 接口不可用或超时，自动跳过并放行原请求。

## 安装

从 npm 安装（推荐，支持在 Magpie 详情页点赞 `♡` 与查看版本更新记录）：

```bash
magpie plugin add magpie-quota-hook
```

或从 GitHub 安装：

```bash
magpie plugin add github:ThoXmasDev/magpie-quota-hook
```

或从本地目录安装：

```bash
magpie plugin add ./magpie-quota-hook
```

## 如何确认已生效

本插件属于 Magpie 的**异步网关请求钩子**（`async gateway hook · onRequest`），会在 **设置 → 插件 → 已安装** 中显示（含调用次数、耗时、失败次数与最近结果），**不会**出现在单独的 Hook 管理页中。

1. 在 **设置 → 插件 → 已安装** 中确认状态为 `on`。
2. 在任意走 Magpie 的 Agent 中调用 Codex 来源的 GPT 模型（如 `codex/gpt-6.3-astra`），直接问模型“现在还能看到我的 Codex 5 小时剩余额度吗？”，能报出百分比和重置时间即说明注入成功。
3. 调试时可在插件 **选项** JSON 中临时加上 `"alwaysInject": true`，让每次命中请求都附带一行提示。

## 选项

在 Magpie 的「插件 → 已安装 → 选项」里编辑，或通过 CLI 设置：

```bash
magpie plugin options magpie-quota-hook '{"lang":"zh","magpieUrl":"http://127.0.0.1:3425","gatewayTimeoutMs":1000}'
```

| 选项 | 默认值 | 说明 |
| --- | --- | --- |
| `lang` | `"zh"` | 提示语言：`"zh"` 或 `"en"`。 |
| `magpieUrl` | `"http://127.0.0.1:3425"` | 本地 Magpie 网关地址（默认仅允许回环地址）。 |
| `allowRemote` | `false` | 若使用非本机网关地址，需显式设为 `true`。 |
| `apiKey` | `""` | 网关开启鉴权时的 Bearer Token。 |
| `cacheTtlMs` | `20000` | 额度内存缓存时长（毫秒）。 |
| `throttle` | `false` | 可选：设为 `true` 时恢复按会话节流（变化 ≥ 5%/3%/1%、标签/重置点变化或超过 `remindIntervalMs` 才重发）。 |
| `remindIntervalMs` | `600000` | 启用 `throttle: true` 时的兜底提醒间隔（默认 10 分钟）。 |
| `alwaysInject` | `false` | 设为 `true` 时跳过节流，连每次纯工具结果续传请求都在末尾追加提示。 |
| `gatewayTimeoutMs` | `1000` | Magpie 钩子超时预算（100–30000 毫秒）。 |

## 测试

```bash
node --test tests/*.test.mjs
```

## 许可证

MIT
