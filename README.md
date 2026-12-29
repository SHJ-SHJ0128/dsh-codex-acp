# dsh-codex-acp（Codex ACP 模型提供方）

将本机已登录的 **OpenAI Codex CLI** 通过官方 ACP 协议（`@agentclientprotocol/codex-acp`）接入 **DeepSeek Harness (DSH)**，注册为 `codex-acp` 模型提供方。

- **免填 API Key**：直接复用本机 `codex login` 的账号/订阅登录态，不在 DSH 中重复配置或存储 OpenAI 密钥。
- **动态模型与推理档位**：自动发现当前账号下可用的全部 Codex 模型及推理强度（如 `low` / `medium` / `high`），直接在 DSH 对话框的模型选择器中切换。
- **原生执行 + DSH 审批联动**：Codex 原生执行命令与文件读写；遇到需要确认的操作时自动唤起 DSH 审批弹窗（拒绝、取消或超时均默认拦截，fail-closed）。
- **支持 AgentTeams 协同**：内置本地鉴权 MCP 桥，可将 `codex-acp` 模型选作 AgentTeams 团队成员，与 Gemini / Claude / DeepSeek 等模型分工协作。
- **完整 Token 用量上报**：按轮准确上报 `inputTokens`、`outputTokens`、`cacheReadTokens`、`cacheWriteTokens` 与 `reasoningTokens`，无缝对接 `@kenz1117/dsh-ui-usage-billing` 等用量账单插件。

---

## 三步快速上手（新手推荐）

### 第一步：安装并登录本机 Codex CLI 与 ACP 桥接器

在终端执行以下命令安装两个命令行工具，并完成一次登录（如果你已经用过 Codex CLI 并登录过，只需补装第二个包）：

```sh
npm install -g @openai/codex @agentclientprotocol/codex-acp
codex login
```

验证两个命令均可在终端正常运行：

```sh
codex --version
codex-acp --version
```

> 插件默认依次检查 `/opt/homebrew/bin/` 及系统 `PATH` 中的 `codex` 与 `codex-acp`，Mac（Apple Silicon / Intel）与 Linux 常规全局安装均可开箱即用，无需手写路径。

### 第二步：在 DSH 插件市场一键安装

1. 打开 DeepSeek Harness 左侧或设置中的 **插件市场（`dshmarket`）**。
2. 搜索 **`dsh-codex-acp`**（或 **Codex ACP**），点击 **安装** 并确保插件处于 **已启用** 状态。
   - *注：若通过命令行安装，也可执行：`dsh plugin --profile desktop add dsh-codex-acp`（首次发布 24 小时内如需立即拉取最新版可指定版本号，如 `dsh-codex-acp@0.1.3`）。*

### 第三步：在对话或 AgentTeams 中选择模型开始使用

- **日常单聊 / 编程**：新建或打开任意会话，点击输入框附近的 **模型选择器**，在 `Codex ACP (Local CLI)`（`codex-acp`）分组下选择模型与推理档位即可直接对话。
- **作为 AgentTeams 队员（可选）**：若希望在 `/agent-teams` 组建多模型团队时派任务给 Codex，可在团队计划中指定 `provider: "codex-acp"` 及本机已发现的模型 ID（也可在设置或 `cordis.patch.yml` 的 `subagent-model-selection-settings.config.allowedModels` 中加入常用路由）。

---

## 常见问题排查（FAQ）

1. **启用插件后模型列表里没有看到 `codex-acp` 的模型？**
   - 请在终端运行 `codex --version` 和 `codex-acp --version` 确认两者均已安装，且运行过 `codex login` 完成账号授权。
   - 若你的 Node 全局目录不在系统默认 `PATH`（例如使用了 `nvm` / `fnm` / `volta`），可在插件设置中将 `codexPath` 和 `codexAcpPath` 填为 `which codex` 与 `which codex-acp` 输出的绝对路径。
2. **为什么默认不能直接改文件或执行高风险命令？**
   - `initialAgentMode` 默认设为更安全的 `read-only`，越权操作会通过 DSH 审批弹窗询问你；如果你希望默认允许工作区内文件写入，可将 `initialAgentMode` 调整为 `workspace-write`。
3. **账单插件（如 `@kenz1117/dsh-ui-usage-billing`）能否统计 Codex 用量？**
   - `v0.1.2+` 已完整支持分项 Token（输入、输出、缓存命中、缓存写入、推理）与跨工具暂停的高水位差额上报，开启账单插件即可实时查看消耗。

---

## 可选配置项

绝大多数用户保持默认即可；如需自定义，可在 DSH 插件设置或 profile 的 `cordis.patch.yml` 中按 `id: llm-codex-acp` 覆盖（时间单位均为毫秒）：

| 设置项 | 默认值 | 说明 |
| --- | --- | --- |
| `codexPath` | `/opt/homebrew/bin/codex` | `codex` 可执行文件绝对路径（默认路径不存在时自动回退探测 `PATH`） |
| `codexAcpPath` | `/opt/homebrew/bin/codex-acp` | `codex-acp` 可执行文件绝对路径（默认路径不存在时自动回退探测 `PATH`） |
| `initialAgentMode` | `read-only` | 初始沙箱模式；可选 `read-only` 或 `workspace-write` |
| `extraArgs` | `[]` | 传给 `codex-acp` 子进程的额外启动参数 |
| `handshakeTimeoutMs` | `30000` | ACP 握手初始化与建连超时 |
| `requestTimeoutMs` | `30000` | 常规 ACP JSON-RPC 请求超时 |
| `promptTimeoutMs` | `300000` | 单轮无活动输出或等待挂起工具结果的超时上限 |
| `approvalTimeoutMs` | `120000` | 等待 DSH 用户审批超时（超时自动拒绝放行） |
| `cancelGraceMs` | `10000` | 用户点击停止后等待 ACP 确认取消的宽限时间 |
| `enableDiagnosticsLog` | `false` | 是否开启详细运行诊断日志 |

`cordis.patch.yml` 自定义示例：

```yaml
- id: llm-codex-acp
  name: dsh-codex-acp
  config:
    codexPath: /opt/homebrew/bin/codex
    codexAcpPath: /opt/homebrew/bin/codex-acp
    initialAgentMode: workspace-write
```

---

## 环境要求与从源码调试

- **DeepSeek Harness (DSH)**：`>=0.3.0-rc.4 <0.5.0-0`
- **Node.js**：`^24.22.3 || >=26.13.1`
- **Codex CLI**：`>=0.166.0`

本地克隆与构建校验：

```sh
git clone https://github.com/SHJ-SHJ0128/dsh-codex-acp.git
cd dsh-codex-acp
npm ci
npm run check
```

链接至本地 `desktop` profile 进行开发调试（执行前建议先备份 `~/.dsh/profiles/desktop/` 下的 `package.json` 与 `cordis.patch.yml`）：

```sh
dsh plugin --profile desktop add link:/path/to/dsh-codex-acp
```

卸载时执行 `dsh plugin --profile desktop remove dsh-codex-acp` 并清理手动添加的自定义配置条目即可，不会影响本机原有的 Codex CLI 登录态。

---

## 安全、日志与隐私

- **最小环境变量**：启动 `codex-acp` 子进程时使用白名单环境变量，避免无关宿主密钥泄漏。
- **日志脱敏**：对子进程 `stderr`、诊断输出和审批摘要内置正则脱敏（覆盖常见 Bearer token、`sk-` 密钥与凭据字段）；但公开分享日志或截图前仍请自行检查并隐去个人路径与敏感输入。
- **审批默认安全（Fail-Closed）**：仅在收到 DSH 明确的 `allowed-once` 时向 ACP 返回单次放行；审批服务不可用、超时、取消或拒绝时一律拦截。
