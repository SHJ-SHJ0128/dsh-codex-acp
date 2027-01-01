# dsh-codex-acp（Codex ACP 模型提供方）

[![npm version](https://img.shields.io/npm/v/dsh-codex-acp)](https://www.npmjs.com/package/dsh-codex-acp)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![DSH](https://img.shields.io/badge/DSH-%3E%3D0.3.0--rc.4%20%3C0.5.0-0-0a7ea4)](https://github.com/SHJ-SHJ0128/dsh-codex-acp)

将本机已登录的 **OpenAI Codex CLI** 通过官方 ACP 协议（`@agentclientprotocol/codex-acp`）接入 **DeepSeek Harness (DSH)**，注册为 `codex-acp` 模型提供方。

| 对比维度 | 直接填 OpenAI API Key | 本插件（复用 Codex CLI 订阅） |
| --- | --- | --- |
| 鉴权与计费 | 需单独申请并充值 API Key | 直接复用本机 `codex login` 订阅登录态 |
| 工具与审批 | 仅调用 LLM 文本/工具接口 | 原生执行 + DSH 审批弹窗（fail-closed） |
| 配额与多模态 | 需另配查询工具 | 内置 `/codex` 配额/诊断命令、贴图提问与进度透出 |

### 核心特性

- **免填 API Key**：直接复用本机 `codex login` 的账号/订阅登录态，不在 DSH 中重复配置或存储 OpenAI 密钥。
- **动态模型与推理档位**：自动发现当前账号下可用的全部 Codex 模型及推理强度（如 `low` / `medium` / `high`），直接在 DSH 对话框的模型选择器中切换。
- **配额余量与诊断命令**：通过 `/codex` 斜杠命令查看连接状态、命中的 `codex` / `codex-acp` 来源（`系统` / `内置回退` / `自定义`）与版本、各窗口配额余量与重置时间、最近脱敏审批记录，并支持刷新模型列表、刷新配额、重连、重置异常会话与输出脱敏诊断信息。
- **支持贴图提问（多模态）**：根据 ACP 握手返回的 `promptCapabilities.image` 动态声明 `['text', 'image']` 能力；保留图片自动转成 ACP image block，已卸载（`offloaded`）或异常图片安全降级为占位文本。
- **原生工具执行进度**：在可折叠的思考/过程区（`reasoning` 块）实时透出脱敏的原生工具标题与状态（准备中 / 运行中 / 已完成 / 失败），不干扰最终回复与 AgentTeams MCP 工具调用。
- **受控会话重置**：保留 `broken` 状态拒绝静默自动恢复的安全原则，提供 `/codex reset` 命令（运行中拒绝强制重置），清理映射后下一条消息干净新建 ACP 会话。
- **AgentTeams 协同与完整用量上报**：内置本地鉴权 MCP 桥，按轮准确上报分项 Token（输入、输出、缓存命中、缓存写入、推理），无缝对接 `@kenz1117/dsh-ui-usage-billing` 等用量账单插件。

---

## 三步快速上手（新手推荐）

### 第一步：确认本机 Codex 登录态（无需再单独安装 `codex-acp`）

插件已内置 `@agentclientprotocol/codex-acp` 依赖（及其附带的 `@openai/codex`），探测优先级为：**默认路径 `/opt/homebrew/bin/` → 系统 `PATH` → 插件内置依赖**（显式配置自定义路径时始终以显式配置优先）。

如果你此前尚未登录过 Codex CLI，只需在终端安装并登录一次即可：

```sh
npm install -g @openai/codex
codex login
```

> 若你本机已经登录过 Codex CLI，可以直接跳到第二步；本机未全局安装 `codex-acp` 时，插件会自动回退使用内置依赖。

### 第二步：在 DSH 插件市场一键安装

1. 打开 DeepSeek Harness 左侧或设置中的 **插件市场（`dshmarket`）**。
2. 搜索 **`dsh-codex-acp`**（或 **Codex ACP**），点击 **安装** 并确保插件处于 **已启用** 状态。
   - *注：若通过命令行安装，也可执行：`dsh plugin --profile desktop add dsh-codex-acp`（首次发布 24 小时内如需立即拉取最新版可指定版本号，如 `dsh-codex-acp@1.1.0`）。*

### 第三步：在对话或 AgentTeams 中选择模型开始使用

- **日常单聊 / 编程**：新建或打开任意会话，点击输入框附近的 **模型选择器**，在 `Codex ACP (Local CLI)`（`codex-acp`）分组下选择模型与推理档位即可直接对话（支持直接粘贴/拖拽图片提问）。
- **查看配额与诊断**：在聊天框输入 `/codex`（支持 `status` / `quota` / `refresh` / `reconnect` / `reset` / `diag`）。
- **作为 AgentTeams 队员（可选）**：若希望在 `/agent-teams` 组建多模型团队时派任务给 Codex，可在团队计划中指定 `provider: "codex-acp"` 及本机已发现的模型 ID（也可在设置或 `cordis.patch.yml` 的 `subagent-model-selection-settings.config.allowedModels` 中加入常用路由）。

---

## 界面预览（待补实机截图）

> 为保证真实性，本仓库暂不内置伪造或模拟界面图。待实机截取并完成隐私打码后，将按如下位置展示（完整拍摄尺寸、演示对话与打码清单见 [`assets/SCREENSHOT_CHECKLIST.md`](./assets/SCREENSHOT_CHECKLIST.md)）：

1. **模型选择器**（`assets/01-model-selector.png`）：展示 `codex-acp` 动态模型列表与推理档位切换。
2. **配额余量与诊断命令输出**（`assets/02-quota-diagnostics.png`）：展示 `/codex status` 输出、二进制来源/版本、工具执行进度或审批弹窗。
3. **AgentTeams 协同或用量账单**（`assets/03-agent-teams-usage.png`）：展示多模型协作或 `@kenz1117/dsh-ui-usage-billing` 分项 Token 统计。

---

## 常见问题排查（FAQ）

1. **启用插件后模型列表里没有看到 `codex-acp` 的模型？**
   - **先确认已完成登录授权**：插件已内置 `@agentclientprotocol/codex-acp`，**无需**手动全局安装或运行 `codex-acp --version`。请先确认在终端执行过 `codex login` 并成功登录。
   - **模型列表为空时的自检步骤**：
     1. 在聊天框执行 `/codex status`，查看实际命中的 `codex` / `codex-acp` 路径（系统 / 内置回退 / 自定义）、版本及友好错误提示。
     2. 执行 `/codex refresh` 刷新模型列表；若提示未登录，先在终端运行 `codex login` 后再刷新。
     3. 若你的 `codex` 位于 `nvm` / `fnm` / `volta` 等非默认目录且探测失败，可在插件设置中将 `codexPath` 填为 `which codex` 输出的绝对路径（通常无需填写 `codexAcpPath`）。
2. **为什么默认不能直接改文件或执行高风险命令？如何切换到可写模式？**
   - 为避免在首次接入时意外修改仓库，`initialAgentMode` 默认设为更安全的 **`read-only`**（只读探测；越权操作仍会通过 DSH 审批弹窗向你确认）。
   - 如果你希望默认允许工作区内文件写入，只需一步在 DSH 插件设置中将 `initialAgentMode` 改为 **`workspace-write`**（或在 profile 的 `cordis.patch.yml` 中添加如下配置）：

     ```yaml
     - id: llm-codex-acp
       name: dsh-codex-acp
       config:
         initialAgentMode: workspace-write
     ```
3. **遇到会话提示 `broken` 状态怎么办？**
   - 为避免静默丢失上下文或重复执行副作用，插件在 `broken` 状态下会拒绝自动恢复。请在对话中执行 `/codex reset`，下一条消息即可干净新建 ACP 会话。
4. **账单插件（如 `@kenz1117/dsh-ui-usage-billing`）能否统计 Codex 用量？**
   - `v1.0.0+` 已完整支持分项 Token（输入、输出、缓存命中、缓存写入、推理）与跨工具暂停的高水位差额上报，开启账单插件即可实时查看消耗。

---

## 可选配置项

绝大多数用户保持默认即可；如需自定义，可在 DSH 插件设置或 profile 的 `cordis.patch.yml` 中按 `id: llm-codex-acp` 覆盖（时间单位均为毫秒）：

| 设置项 | 默认值 | 说明 |
| --- | --- | --- |
| `codexPath` | `/opt/homebrew/bin/codex` | `codex` 可执行文件绝对路径（默认路径不存在时自动回退 `PATH` → 内置依赖） |
| `codexAcpPath` | `/opt/homebrew/bin/codex-acp` | `codex-acp` 可执行文件绝对路径（默认路径不存在时自动回退 `PATH` → 内置依赖） |
| `initialAgentMode` | `read-only` | 初始沙箱模式；可选 `read-only` 或 `workspace-write` |
| `extraArgs` | `[]` | 传给 `codex-acp` 子进程的额外启动参数 |
| `handshakeTimeoutMs` | `30000` | ACP 握手初始化与建连超时 |
| `requestTimeoutMs` | `30000` | 常规 ACP JSON-RPC 请求超时 |
| `promptTimeoutMs` | `300000` | 单轮无活动输出或等待挂起工具结果的超时上限 |
| `approvalTimeoutMs` | `120000` | 等待 DSH 用户审批超时（超时自动拒绝放行） |
| `cancelGraceMs` | `10000` | 用户点击停止后等待 ACP 确认取消的宽限时间 |
| `enableDiagnosticsLog` | `false` | 是否开启详细运行诊断日志 |

---

## 环境要求与从源码调试

- **DeepSeek Harness (DSH)**：`>=0.3.0-rc.4 <0.5.0-0`
- **Node.js**：`^22.19.0 || >=24.0.0`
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
- **日志与诊断脱敏**：对子进程 `stderr`、诊断报告（`/codex diag`）和审批摘要内置脱敏（遮盖常见 Bearer token、`sk-` 密钥、JWT、邮箱与路径中的本机用户名），且图片转换过程绝不打印 base64；但公开分享日志或截图前仍请自行核查。
- **审批默认安全（Fail-Closed）**：仅在收到 DSH 明确的 `allowed-once` 时向 ACP 返回单次放行；审批服务不可用、超时、取消或拒绝时一律拦截。
