# dsh-codex-acp

DeepSeek Harness（DSH）的 Codex ACP LLM provider。Codex 执行原生命令和文件工具；需要审批的 ACP 请求交给 DSH 审批服务。AgentTeams 协调工具通过本地桥交给 DSH 执行，同一 ACP 会话在结果返回后继续运行。

## 前置条件与版本要求

- **DeepSeek Harness (DSH)**：`>=0.3.0-rc.4 <0.5.0-0`（peer 依赖 `@deepseek-ai/cordis >=4.2.0 <5`、`@deepseek-ai/dsh-llm`、`@deepseek-ai/dsh-subprocess >=0.3.0-rc.4 <0.5.0-0`）。
- **Node.js**：`>=24.22.3`。
- **Codex CLI**：已安装并完成登录的本地 `codex` 可执行文件，版本要求 `>=0.166.0`。
- **Codex ACP**：已安装 `@agentclientprotocol/codex-acp`（提供 `codex-acp` 可执行文件；已知 M3 使用过 `codex-acp 2.17.0`）。
- **跨机器路径探测**：`codexPath` 与 `codexAcpPath` 默认指向 `/opt/homebrew/bin/codex` 和 `/opt/homebrew/bin/codex-acp`。当默认路径不存在时，插件会自动回退到系统 `PATH` 中探测 `codex` / `codex-acp` 的绝对路径；若你显式配置了自定义的绝对路径，则始终以显式配置优先（不会静默回退）。

## 安装方式

### 1. 通过 dshmarket 安装（推荐）

在 DeepSeek Harness 中打开插件市场（`dshmarket`），搜索 `dsh-codex-acp`（显示名称 **Codex ACP**）并点击安装与启用，随后按需重启或重载对应 profile 即可使用 `codex-acp` provider。

### 2. 通过 npm / DSH CLI 安装

如果你已安装 DSH CLI，可直接从 npm 安装并添加到目标 profile（例如 `desktop`）：

```sh
dsh plugin --profile desktop add dsh-codex-acp
```

或在对应的 DSH profile 目录中通过包管理器安装 `dsh-codex-acp` 并将其加入 `dsh.profile.bundles`。安装后如需自定义二进制路径或超时配置，可在 profile 的 `cordis.patch.yml` 中配置 `llm-codex-acp`。

### 3. 从 GitHub 源码安装（本地开发 / 调试）

仓库地址：<https://github.com/SHJ-SHJ0128/dsh-codex-acp>

```sh
git clone https://github.com/SHJ-SHJ0128/dsh-codex-acp.git
cd dsh-codex-acp
npm ci
npm run check
```

然后使用 `dsh plugin --profile desktop add link:<仓库绝对路径>` 链接到本地 profile（详见下方 Desktop profile 安装步骤）。

## 安装到现有 desktop profile

下面的例子使用 DSH Desktop 附带的 CLI，路径按本机实际安装位置调整。执行前先退出 Desktop，检查当前 profile 和工作树，确认备份目录不存在。不要覆盖现有备份，也不要修改 `~/.codex/config.toml`。

1. 构建本仓库，并检查版本和二进制路径：

   ```sh
   cd /path/to/dsh-codex-acp
   node --version
   /opt/homebrew/bin/codex --version
   /opt/homebrew/bin/codex-acp --version
   npm ci
   npm run check
   ```

   `npm ci` 会重建本仓库的 `node_modules`；`npm run check` 包含类型检查、构建和测试。

2. 备份 `~/.dsh/profiles/desktop/cordis.patch.yml`、`package.json`、`pnpm-lock.yaml`，保留文件权限及时间戳。例如在终端执行：

   ```sh
   mkdir -p "$HOME/.dsh/backups"
   m4_backup_dir=$(mktemp -d "$HOME/.dsh/backups/m4-desktop.XXXXXX")
   cp -p "$HOME/.dsh/profiles/desktop/cordis.patch.yml" "$m4_backup_dir/"
   cp -p "$HOME/.dsh/profiles/desktop/package.json" "$m4_backup_dir/"
   cp -p "$HOME/.dsh/profiles/desktop/pnpm-lock.yaml" "$m4_backup_dir/"
   printf 'Backup: %s\n' "$m4_backup_dir"
   git status --short --branch
   git rev-parse HEAD
   ```

   记录显示的备份位置和提交，便于回滚和区分之后的改动。勿备份或公开 `.env`、凭据和会话数据作为故障报告。

3. 检查 `cordis.patch.yml` 中现有旧 ACP 路径。如果同一个 `insert` 中存在 `subagent-codex-acp` 和 `tool-subagent-codex-acp`，在完成备份后移除这两个完整条目；保留该 `insert` 下其他条目。不要删除 `subagent-codex` 或其他 provider。清理旧条目的目的在于避免旧 provider 路径和新 provider 同时可用。

4. 将构建好的本地包链接进 desktop profile：

   ```sh
   '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh' plugin --profile desktop add link:/path/to/dsh-codex-acp
   ```

   DSH CLI 将 `plugin` 的参数转发给 profile 中的 pnpm。检查 `~/.dsh/profiles/desktop/package.json` 的依赖中有 `dsh-codex-acp`，并在 `dsh.profile.bundles` 数组追加 `"dsh-codex-acp"`（如果尚不存在）；保留既有 bundle 顺序与内容。bundle 声明会应用本项目的 `cordis.patch.yml`，注册 `llm-codex-acp`。

5. 若需要在 AgentTeams 中显式选择此 provider，在 profile 的 `subagent-model-selection-settings.config.allowedModels` 列表添加实际可用的模型路由，例如：

   ```yaml
   - provider: codex-acp
     model: gpt-6.1-terra
   ```

   模型列表由已登录 Codex ACP 动态发现；上面的模型 ID 只是示例，需以本机实际列出的 ID 为准，不保证每个账户都可用。保留其他 provider 的条目，不要重复添加同一路由。

6. 需要覆盖默认设置时，在 profile patch 中添加或修改以下按 ID 配置的条目，并将路径替换为本机路径：

   ```yaml
   - id: llm-codex-acp
     name: dsh-codex-acp
     config:
       codexPath: /opt/homebrew/bin/codex
       codexAcpPath: /opt/homebrew/bin/codex-acp
       initialAgentMode: read-only
   ```

7. 启动 Desktop，检查 `codex-acp` provider 和可用模型。再在临时工作区分别验证人工允许一次、拒绝一次以及同会话续聊；只有观察到真实 GUI 点击结果后才能标记 GUI 验收通过。

该流程涉及安装和 profile 修改，实际执行前应由使用者确认。旧路径的包可能被其他功能使用，不要因为移除两个 patch 条目就自动卸载其依赖。

## 配置

以下值由 `src/settings.ts` 提供；时间单位为毫秒。

| 设置 | 默认值 | 作用 |
| --- | --- | --- |
| `codexPath` | `/opt/homebrew/bin/codex` | Codex CLI 绝对路径（默认路径不存在时回退探测 `PATH` 中的 `codex`） |
| `codexAcpPath` | `/opt/homebrew/bin/codex-acp` | Codex ACP 可执行文件绝对路径（默认路径不存在时回退探测 `PATH` 中的 `codex-acp`） |
| `extraArgs` | `[]` | 传给 ACP 进程的额外参数 |
| `initialAgentMode` | `read-only` | 初始模式；也可设置 `workspace-write` |
| `handshakeTimeoutMs` | `30000` | ACP 初始化和会话建立超时 |
| `requestTimeoutMs` | `30000` | 普通 ACP 请求超时 |
| `promptTimeoutMs` | `300000` | 回合无活动时间及挂起工具结果的等待上限 |
| `approvalTimeoutMs` | `120000` | 等待 DSH 审批超时，超时失败关闭 |
| `cancelGraceMs` | `10000` | 取消后等待 ACP 确认及关闭进程的宽限时间 |
| `enableDiagnosticsLog` | `false` | 输出诊断日志；警告仍可能记录 |

审批桥只处理 Codex ACP 实际发出的权限请求。仅 DSH `allowed-once` 对应 ACP `allow_once`；审批服务缺失、拒绝、取消、超时或异常时不会放行。`workspace-write` 可能允许其沙箱策略内的写入，无需假设每个文件操作都会弹窗。

## 卸载与回滚

退出 Desktop 后，先检查安装后 profile 是否有其他变更。移除 `dsh.profile.bundles` 中本插件条目及仅为本插件新增的 `llm-codex-acp` 配置、`allowedModels` 路由；如需要恢复旧 ACP 路径，从安装前备份中恢复那两个原始条目。通过 DSH CLI 的 `plugin --profile desktop remove dsh-codex-acp` 移除本地依赖并检查 profile 依赖和锁文件。若需恢复完整备份，先对照当前配置，避免覆盖安装后新加的其他设置；必要时恢复 `package.json`、`pnpm-lock.yaml` 和 `cordis.patch.yml` 的相应部分，再重启 Desktop 验证。不要删除 Codex 登录状态、其他插件或项目工作区。

## 日志与隐私

插件对子进程 stderr、诊断日志和审批目标摘要使用模式匹配脱敏，涵盖 Bearer token、部分 `sk-` 密钥、常见 JSON 凭据字段及部分环境变量赋值；子进程环境也采用允许列表。审批提示仍可能包含成员名、工作区、命令或目标路径。模式匹配不能保证捕获所有密钥或敏感内容，也不代表 Codex、DSH 或其他插件的日志均已脱敏。分享日志、配置或截图前，请自行检查并删除凭据、私人路径及敏感输入。
