# README 截图拍摄清单（需实机手动截取并替换）

为避免自动化截图泄露本机隐私信息，以下 3 张图片请在你本地运行中的 DSH Desktop 中真实截取后保存到 `assets/`，再把 `README.md` 中的占位列表替换为 Markdown 图片引用。

## 统一拍摄规范

- **推荐窗口尺寸**：`1280 × 800`（Retina @2x 清晰度更佳，避免超宽屏文字过小）。
- **主题建议**：深色或浅色均可，建议 3 张保持同一主题。
- **发布前必查打码清单**：
  - [ ] 本机用户名与绝对路径（如 `/Users/<name>/...` → `~/...`）
  - [ ] 个人邮箱、ChatGPT/OpenAI 账号信息
  - [ ] API Key、Bearer Token、JWT 或任意敏感环境变量
  - [ ] 真实工作区里的私有代码、密钥文件或客户数据
  - [ ] 完整会话 ID / 内部端口或无关侧栏会话标题

---

## 1. `assets/01-model-selector.png` — 模型选择器与推理档位

- **前置操作**：确保已重启 DSH Desktop 并成功加载新版 `dsh-codex-acp`。
- **演示画面**：新建一个干净的测试会话（可临时切到公开示例目录），点击输入框下方的模型选择器，展开 `Codex ACP (Local CLI)` 分组并停留在推理档位子菜单上（例如展示 `low` / `medium` / `high`）。
- **建议演示对话**：可留白，或在输入框中附带一张非敏感测试图片以同时体现贴图提问能力。

## 2. `assets/02-quota-diagnostics.png` — 配额余量、诊断命令与工具进度

- **前置操作**：在测试会话中发送一条只读命令请求（如：`查看当前目录的文件列表并说明 README 的主要章节`），让模型流式输出思考/工具执行进度（`> [工具] 运行中/已完成：...`）。
- **演示画面**：在同一会话中执行 `/codex status`，完整露出：
  - 「已连接」状态
  - 配额余量与重置时间
  - `codex` / `codex-acp` 路径（脱敏为 `~/...`）、来源标签（`系统` / `内置回退`）与版本
  - 最近脱敏审批记录或工具执行进度
- **打码提醒**：检查输出中显示的审批目标或路径是否包含真实用户名。

## 3. `assets/03-agent-teams-usage.png` — AgentTeams 协同或 Token 用量账单

- **可选方案 A（AgentTeams）**：在一个示例团队任务中展示 `codex-acp` 成员与其他模型（如 DeepSeek / Gemini / Claude）并行协同的任务板或结果汇总。
- **可选方案 B（用量账单）**：开启 `@kenz1117/dsh-ui-usage-billing` 弹窗，展示 `codex-acp` 的分项 Token（输入 / 输出 / 缓存命中 / 推理）统计。
- **打码提醒**：遮盖与演示无关的历史会话名称和项目路径。

---

## 替换为正式图片引用

放好上述 3 张 PNG 后：
1. 在 `package.json` 的 `files` 中补充 `"assets/*.png"`（或改用 GitHub raw URL 引用，以保持 npm 包体积精简）。
2. 将 `README.md`「界面预览」一节替换为：

```markdown
![模型选择器与推理档位](./assets/01-model-selector.png)
![配额余量与诊断命令](./assets/02-quota-diagnostics.png)
![AgentTeams 协同与用量账单](./assets/03-agent-teams-usage.png)
```
