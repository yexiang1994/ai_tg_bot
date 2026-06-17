# Telegram Codex Orchestrator 使用手册

## 1. 这个服务做什么

`tg-codex-orchestrator` 用来把一个 Telegram 群里的消息分发给多个“虚拟角色”。每个角色绑定一个 Codex workspace，并根据触发词自动开始处理相关任务。

当前版本的流程是：

```text
Telegram polling -> 保存消息 -> 匹配角色 -> 创建任务 -> Codex 执行 -> 回复 Telegram -> 写入审计记录
```

第一版使用 Telegram polling，不需要公网 HTTPS 域名。以后可以通过配置切换到 webhook。

## 2. 环境要求

- Node.js 18 或更高版本。
- npm。
- 一个 Telegram Bot token。
- 本机已经可使用 Codex SDK 所需的认证环境。
- 每个角色绑定的 `workspace` 路径必须存在，并且是你允许该角色修改的目录。

## 3. 安装

进入项目目录：

```powershell
cd D:\work\ai\tg-codex-orchestrator
```

安装依赖：

```powershell
npm install
```

如果依赖安装失败，先确认当前网络可以访问 npm registry。

## 4. 创建 Telegram Bot

1. 在 Telegram 中打开 `@BotFather`。
2. 发送 `/newbot`。
3. 按提示创建 bot。
4. 复制 BotFather 返回的 bot token。
5. 如果 bot 要读取群里普通消息，需要根据实际群设置处理隐私模式：
   - 只通过 `@role`、命令、回复触发时，可以保留默认隐私模式。
   - 如果要读取群内所有消息，需要在 BotFather 中关闭 Group Privacy，或把 bot 加为管理员。

## 5. 创建配置文件

复制示例配置：

```powershell
Copy-Item config\orchestrator.example.yaml config\orchestrator.yaml
```

设置 Telegram token 环境变量：

```powershell
$env:TELEGRAM_BOT_TOKEN = "你的 Telegram Bot Token"
```

`config/orchestrator.yaml` 示例：

```yaml
telegram:
  botTokenEnv: TELEGRAM_BOT_TOKEN
  ingress:
    mode: polling
  allowedChatIds: []
  allowedUserIds: []

storage:
  sqlitePath: ./data/orchestrator.sqlite

codex:
  defaultModel: null
  maxConcurrentWorkspaces: 2

workflow:
  defaultIntakeRole: pm
  requireProductPlanForImplementation: true
  allowDirectRoleExecutionWithFlag: "--direct"

artifacts:
  root: ./data/artifacts
  productPlansDir: product-plans
  implementationPlansDir: implementation-plans

roles:
  - roleId: pm
    displayName: 产品经理
    triggers: ["@pm", "#需求", "PRD", "产品设计", "规划"]
    workspace: D:/work/ai/product-plans
    allowedChatIds: []
    allowedUserIds: []
    codexThreadPolicy: per_role
    systemPrompt: |
      你是产品经理。负责澄清需求、做产品设计、规划前后端边界，并输出 Product Plan。

  - roleId: frontend
    displayName: 前端工程师
    triggers: ["@frontend", "#前端", "UI", "页面"]
    workspace: D:/work/ai/some-product
    allowedChatIds: []
    allowedUserIds: []
    codexThreadPolicy: per_role
    systemPrompt: |
      你是前端工程师。只处理与你角色相关的需求，允许在绑定 workspace 内修改代码。
```

## 6. 配置说明

### telegram

- `botTokenEnv`: 读取 bot token 的环境变量名。默认使用 `TELEGRAM_BOT_TOKEN`。
- `ingress.mode`: 第一版使用 `polling`。`webhook` 是预留模式。
- `allowedChatIds`: 允许服务处理的 Telegram chat id。空数组表示不限制。
- `allowedUserIds`: 允许触发任务的 Telegram user id。空数组表示不限制。

上线或接入真实群前，建议填入明确的 `allowedChatIds` 和 `allowedUserIds`。

### storage

- `sqlitePath`: SQLite 数据库路径。默认写入 `./data/orchestrator.sqlite`。

数据库保存：

- Telegram 原始消息。
- 任务状态。
- Codex 输出。
- Telegram 回复记录。
- 角色与 Codex thread 的绑定关系。

### codex

- `defaultModel`: Codex 默认模型。`null` 表示使用 Codex SDK 默认值。
- `maxConcurrentWorkspaces`: 最多同时执行多少个不同 workspace 的任务。

同一个 `workspace` 的任务会串行执行，避免多个角色同时修改同一目录。

### workflow

- `defaultIntakeRole`: 默认需求入口角色。建议使用 `pm`。
- `requireProductPlanForImplementation`: 前端实施前是否必须有 Product Plan。
- `allowDirectRoleExecutionWithFlag`: 显式绕过产品规划的标记，默认 `--direct`。

默认流程是：Telegram 需求先交给产品角色，产品输出 Product Plan，再交给前端生成 Implementation Plan 并实施。

### artifacts

- `root`: 计划产物保存根目录。
- `productPlansDir`: Product Plan 子目录。
- `implementationPlansDir`: Frontend Implementation Plan 子目录。

### roles

每个角色代表一个可被群消息触发的 Codex worker。

- `roleId`: 角色唯一 ID，例如 `frontend`、`backend`、`pm`。
- `displayName`: 回复 Telegram 时显示的角色名。
- `triggers`: 触发词。消息文本包含任意触发词时，该角色会收到任务。
- `workspace`: 该角色绑定的工作目录。Codex 只应在这个目录内工作。
- `allowedChatIds`: 角色级 chat 白名单。空数组表示继承全局允许。
- `allowedUserIds`: 角色级 user 白名单。空数组表示继承全局允许。
- `allowedThreadIds`: 可选，限制 Telegram topic/thread。
- `codexThreadPolicy`:
  - `per_role`: 同一个角色复用同一个 Codex thread。
  - `per_task`: 每个任务创建新的 Codex thread。
- `systemPrompt`: 角色职责和工作规则。

## 7. 初始化数据库

```powershell
npm run db:init
```

这会根据配置里的 `storage.sqlitePath` 创建 SQLite 数据库和表结构。

## 8. 启动服务

```powershell
npm run dev
```

启动后，服务会用 polling 拉取 Telegram 消息。

如果使用自定义配置路径：

```powershell
$env:ORCHESTRATOR_CONFIG = "config\orchestrator.yaml"
npm run dev
```

## 9. 在 Telegram 中使用

### 产品先规划，再交给前端

在 Telegram 群里发送：

```text
#需求 优化登录体验，登录按钮要更明显，移动端也要好用
```

服务会执行：

1. 创建产品任务。
2. 产品角色生成 Product Plan。
3. Product Plan 保存到 `data/artifacts/product-plans`。
4. 如果 Product Plan 的 `Handoff` 指向 `frontend`，创建前端子任务。
5. 前端角色读取 Product Plan，生成 Implementation Plan。
6. Implementation Plan 保存到 `data/artifacts/implementation-plans`。
7. 前端执行实现并回写 Telegram。

### 直接让前端处理

只有在消息包含 `--direct` 时，前端会跳过产品规划：

```text
@frontend --direct 修复登录按钮颜色
```

### 普通角色触发

假设角色配置如下：

```yaml
roles:
  - roleId: frontend
    displayName: 前端工程师
    triggers: ["@frontend", "UI"]
    workspace: D:/work/ai/my-product
```

在 Telegram 群里发送：

```text
@frontend 帮我把登录按钮改成主色，并检查移动端布局
```

如果未启用 `workflow`，服务会执行：

1. 保存这条 Telegram 消息。
2. 根据 `@frontend` 匹配 `frontend` 角色。
3. 创建任务并写入 SQLite。
4. 调用 Codex SDK，让 Codex 在 `D:/work/ai/my-product` 中工作。
5. 把 Codex 输出回复到 Telegram。
6. 把执行结果写入 `task_events`。

如果一条消息同时包含多个角色的触发词，会为每个命中的角色创建任务。

## 10. 推荐角色配置

### 产品经理

```yaml
- roleId: pm
  displayName: 产品经理
  triggers: ["@pm", "#需求", "PRD", "用户故事"]
  workspace: D:/work/ai/product-docs
  allowedChatIds: []
  allowedUserIds: []
  codexThreadPolicy: per_role
  systemPrompt: |
    你是产品经理。负责澄清需求、拆分任务、维护 PRD、验收标准和前后端整体规划。
    输出 Product Plan，并在 Handoff 中指定 assignee: frontend。
```

### 前端工程师

```yaml
- roleId: frontend
  displayName: 前端工程师
  triggers: ["@frontend", "#前端", "UI", "页面"]
  workspace: D:/work/ai/frontend-app
  allowedChatIds: []
  allowedUserIds: []
  codexThreadPolicy: per_role
  systemPrompt: |
    你是前端工程师。负责 UI、交互、页面状态和前端测试。
```

### 后端工程师

```yaml
- roleId: backend
  displayName: 后端工程师
  triggers: ["@backend", "#后端", "API", "数据库"]
  workspace: D:/work/ai/backend-api
  allowedChatIds: []
  allowedUserIds: []
  codexThreadPolicy: per_role
  systemPrompt: |
    你是后端工程师。负责接口、数据模型、任务队列和服务端测试。
```

## 11. 常用命令

```powershell
npm run dev
```

启动 Telegram polling。

```powershell
npm run db:init
```

初始化 SQLite 数据库。

```powershell
npm run typecheck
```

运行 TypeScript 类型检查。

```powershell
npm test
```

运行单元测试。

## 12. 安全建议

- 不要把 Telegram bot token 写死进配置文件，使用环境变量。
- 真实群聊必须配置 `allowedChatIds`。
- 如果只有少数人可以触发任务，配置 `allowedUserIds`。
- 每个角色绑定独立 workspace，减少并发修改冲突。
- 不要把高权限目录配置成角色 workspace。
- 首次接入真实项目时，建议先用测试仓库验证一轮。

## 13. 排查问题

### 任务长时间显示「执行中」

1. 在 Telegram 发送 `@sys_project_bot /progress`、`/tasks` 或 `/why`（也可用自然语言：「怎么没有回复」）。
2. 查看 `data/orchestrator.log` 是否有 `process exited` 或 `ERROR_NOT_LOGGED_IN`。
3. **自动恢复**：orchestrator 每次启动会把遗留的 `running` 任务标为失败（原因：进程重启中断）。
4. **手动清理**（不重启时）：

```powershell
cd D:\work\ai\tg-codex-orchestrator
npm run tasks:recover
```

默认清理超过 10 分钟未更新的 `running` 任务。清理全部 running：

```powershell
node scripts/fix-stuck-tasks.mjs --minutes=0
```

5. 修复 Cursor 认证后，在对应 bot **重新发送**原消息。

### `Missing Telegram bot token environment variable`

没有设置配置中 `botTokenEnv` 指向的环境变量。

```powershell
$env:TELEGRAM_BOT_TOKEN = "你的 Telegram Bot Token"
```

### Telegram 群里发消息没有反应

检查：

- bot 是否已经加入群。
- bot 是否能看到普通群消息。
- 消息是否包含角色 `triggers`。
- `allowedChatIds` 是否包含当前群 id。
- `allowedUserIds` 是否包含发送者 user id。

### 任务没有执行

检查：

- 角色 `workspace` 是否存在。
- Codex SDK 认证是否可用。
- `codexThreadPolicy` 是否拼写为 `per_role` 或 `per_task`。
- SQLite 中 `tasks.status` 和 `task_events` 的错误记录。

### 同一个项目任务执行很慢

这是预期行为。同一个 `workspace` 的任务会串行执行，避免多个 Codex worker 同时修改同一个目录。

如需提高吞吐量，可以：

- 给不同角色配置不同 workspace。
- 增大 `codex.maxConcurrentWorkspaces`。

## 14. 团队四角色模式（orchestrator.team.yaml）

### Bot 与职责

| Bot | 角色 | 运行时 | 职责 |
|-----|------|--------|------|
| sys_product_bot | pm | Codex | 需求与 Product Plan |
| sys_web_bot | frontend（全栈） | Cursor | 实施 + 自检 |
| sys_ptest_bot | ptest | Cursor + Playwright | 测试计划、Chrome 验收、打回 |
| sys_project_bot | project | Cursor | 项目绑定、进度、调度、部署/git 指令 |

### 流水线

```text
#需求 → Product Plan → 全栈 Implementation Plan + Self-check: PASS → 测试 Test Plan/Report → Verdict
```

- 全栈交付必须含 `Self-check: PASS`，否则不进测试。
- 测试全部通过输出 `Verdict: PASS`；失败时 `Reject: pm`（规格问题）或 `Reject: frontend`（实现问题）。

### 项目总指挥命令

```text
@sys_project_bot /project set <projectId>
@sys_project_bot /progress
@sys_project_bot /dispatch frontend 修复登录按钮样式
@sys_project_bot /deploy
@sys_project_bot /git commit -m "release"
@sys_project_bot /tasks
```

### Playwright（Windows）

```powershell
npm install
npx playwright install chromium
```

测试角色会在项目 `qa` workspace 下使用 Playwright；有 Chrome 时可配置 `channel: 'chrome'`。

### Telegram E2E 验证清单

1. `@sys_project_bot /project set frontend-app`
2. `@sys_product_bot #需求 ...` → 收到 Product Plan
3. 全栈自动接手 → Implementation Plan + Self-check
4. `@sys_ptest_bot` 或自动触发 → Test Report + Verdict
5. `@sys_project_bot /progress` 查看四角色状态
6. 故意留缺陷验证打回 pm 或 frontend

## 15. 当前版本限制

- 第一版只建议使用 polling。
- 没有管理后台。
- 没有 Redis/Postgres，多进程部署需要后续扩展。
- 路由目前是触发词匹配，不包含 LLM 意图分类。
- Codex 执行失败会记录错误并回复 Telegram，但没有复杂重试策略。
