# Review Agent — AI 代码审查 Agent

用 DeepSeek 的 **function calling** 做的代码审查 Agent，自带**确定性评测**。可本地跑（审视一个注入 bug 的 demo 仓库），也可作为 **GitHub Action** 审真实 PR。

> 零运行时依赖：只用 Node 内置 `fs` / `path` / `fetch`。

## 结构

```
review-agent/
  agent.mjs           本地版：function calling 循环 + 工具集
  eval.mjs            确定性评测：跑 agent → 匹配 golden → 算 Recall/Precision
  golden.json         基准：13 个注入 bug（定位 + 关键词）
  demo-repo/          注入 bug 的 Node API 项目（5 个文件）
  github-agent.mjs    GitHub 版：工具走 GitHub REST API（同一套 function calling 循环）
  .github/workflows/review-pr.yml   GitHub Action（手动触发 + 最小权限）
  .env.example        本地 .env 的样子（不含真实 key）
```

## 本地跑确定性评测（不需要 GitHub，不花钱）

```bash
# 在仓库根目录，.env 里填 DEEPSEEK_API_KEY（.env 已被 gitignore）
node eval.mjs
```

输出：Recall（抓 bug 率）/ Precision（误报率）。demo 里注入 13 个真实 bug（XSS、明文密码、硬编码密钥、越权、未校验等）。

评测说明：golden 用关键词匹配，agent 若发现基准外的问题会算成误报；生产级可升级为 **LLM-as-judge** 做语义匹配 && 多次运行取平均（agent 是非确定性的）。

## 部署为 GitHub Action 审真实 PR

1. 把整个 `review-agent/` 内容作为你仓库根目录推到 GitHub。
2. **仓库 Settings → Secrets and variables → Actions** 添加 `DEEPSEEK_API_KEY`（你的 DeepSeek key，加密存储，不会进公开仓库）。
3. 在 Actions 里手动触发 `AI Code Review` 工作流，输入要审的 PR 编号。
4. Agent 会在该 PR 上发布一条 **review 评论**（总结所有 findings）。

## 安全设计（为什么公开仓库也安全）

- **不用任何个人 token**：GitHub Action 用内置的 `GITHUB_TOKEN`（仓库作用域、自动过期、GitHub 管理）。
- **最小权限**：工作流 `permissions` 只给 `contents: read` + `pull-requests: write`。
- **DeepSeek key 走 GitHub Secret**：加密存储、只按名字引用，绝不进仓库。
- **手动触发（`workflow_dispatch`）**：陌生人开 PR 不会自动触发 AI 审查，也就不能白白消耗你的 DeepSeek 额度。
- **本地 `.env` 被 gitignore**：不会把 key 提交进公开仓库。

## Agent 逻辑

```
PR 变更文件
  → DeepSeek(带 tools) 决定读哪个文件/搜什么/是否提交
  → 执行工具（list_files / read_file / search_code）
  → 结果喂回，再决策
  → 直到调用 submit_review 提交 findings → 写回 GitHub
```

工具集共用一个循环；本地和 GitHub 只是工具的**数据源**不同（本地目录 vs GitHub API），工具名/签名一致。
