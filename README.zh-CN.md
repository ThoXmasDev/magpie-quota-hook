# magpie-quota-hook

[English](README.md)

一个轻量的 **Magpie 异步网关请求钩子插件**（`onRequest`）：只要请求经过 Magpie 路由到 **Codex 模型**（如 `codex/gpt-6.3-astra`），无论调用方是 **DeepSeek Harness (DSH)**、**Claude Code**、**Antigravity**、**Hermes** 还是 **Codex 本体**，都能实时感知 5 小时剩余额度、最早重置倒计时与异常宽裕/紧张标签。

> 如果你不走 Magpie，只用原生 Codex 登录，请使用独立的 [`codex-quota-hook`](https://github.com/ThoXmasDev/codex-quota-hook)。同一条走 Magpie 的 Codex 流量**不要同时开启两个插件**，否则会重复注入两行额度提示。

## 特性

- **聚焦 Codex**：仅在模型名为 `codex/` / `openai-codex/` 前缀，或经 `/v1/models` 确认为 `owned_by: "codex"` 时触发。DeepSeek、Gemini、WorkBuddy、GLM 等其他供应方直接跳过，零开销、零噪音。
- **一次安装，全 Agent 生效**：通过 `"magpie": { "hooks": "./hooks.js" }` 跑在 Magpie 内置 Bun 宿主里，自动兼容 `chat`、`anthropic`、`responses`、`gemini` 四种请求协议。
- **精确截断小数（绝不向上四舍五入）**：例如 `99.999` 显示为 `99.99%`，避免高估剩余额度。
- **多号统一文案**：读取 `/v1/magpie/quotas?kept=1` 里的 Codex 订阅账号：
  - 单号：`5小时额度剩余 68%｜2小时后重置`
  - 多号：`5小时额度剩余 99.5%（2个号合计）｜最早2小时后重置`
  - 部分未知：`5小时已知剩余 60%（2个号中1个未知）｜最早2小时后重置`
- **多号阈值软化（`≥ 5` 个号）**：当可读账号数 ≥ 5 且合计剩余额度 ≥ 1 个完整号时，将“极度紧张”软化为“额度紧张”。
- **节流且保护缓存**：绝不改动 `system`、`model`、`stream`、`tools`、`tool_choice`，仅在需要提醒时把一行短提示附到最新 `user` 消息末尾。按会话节流（剩余变化 ≥ 5%/3%/1%、标签/重置点变化、或距上次提醒 ≥ 10 分钟时重新提示）。
- **隐私安全 & 故障放行**：不保存邮箱或令牌；若 Magpie 接口不可用或超时，自动跳过并放行原请求。

## 安装

从 GitHub 安装：

```bash
magpie plugin add github:ThoXmasDev/magpie-quota-hook
```

或从本地目录安装：

```bash
magpie plugin add ./magpie-quota-hook
```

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
| `remindIntervalMs` | `600000` | 同一会话额度无变化时的兜底提醒间隔（默认 10 分钟）。 |
| `alwaysInject` | `false` | 设为 `true` 时跳过节流，每次命中 Codex 请求都附带提示。 |
| `gatewayTimeoutMs` | `1000` | Magpie 钩子超时预算（100–30000 毫秒）。 |

## 测试

```bash
node --test tests/*.test.mjs
```

## 许可证

MIT
