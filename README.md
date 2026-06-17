# Telegram Codex Orchestrator

Telegram 多角色编排服务，支持按角色配置 **Codex SDK** 或 **Cursor SDK**（含子程序）。

完整使用手册见 [docs/USAGE.md](docs/USAGE.md)。

## 快速启动

### 方式一：bat 守护启动（推荐）

```bat
cd D:\work\ai\tg-codex-orchestrator
start-orchestrator.bat --check
start-orchestrator.bat team
```

其他配置：

```bat
start-orchestrator.bat          rem 全 Cursor 两角色
start-orchestrator.bat mixed    rem pm=Codex, frontend=Cursor
start-orchestrator.bat team     rem 四角色：产品+全栈+项目+测试
```

停止：

```bat
stop-orchestrator.bat
```

日志：`data\orchestrator.log`

僵死任务：启动时自动恢复；手动执行 `npm run tasks:recover`

任务进度：默认每 3 分钟扫描运行中任务，超时未完成后自动播报

### 方式二：命令行

```powershell
cd d:\work\ai\tg-codex-orchestrator
Copy-Item config\.env.example .env
# 编辑 .env：CURSOR_API_KEY、TELEGRAM_*_BOT_TOKEN（四路 bot）
npm install
npx playwright install chromium
npm run db:init
npm run dev
```

## 配置 Profile

| 文件 | 说明 |
|------|------|
| `config/orchestrator.yaml` | 默认：pm + frontend 均 `runtime: cursor` |
| `config/orchestrator.mixed.yaml` | 混合：pm=codex，frontend=cursor |
| `config/orchestrator.team.yaml` | 团队：四 bot + QA 流水线 + 项目总指挥 |

`.env` 中设置 `ORCHESTRATOR_CONFIG=config/orchestrator.team.yaml` 启用团队模式。

## 四角色流水线（team）

```text
#需求 → 产品经理(Codex) → 全栈(Cursor) → 测试(Cursor+Playwright) → 通过/打回
项目总指挥：/project /progress /dispatch /deploy /git
```

## Cursor API Key

从 [Cursor Dashboard → Integrations](https://cursor.com/dashboard/integrations) 获取，写入 `.env`（勿提交 git）。
