# 编排器流程逻辑文档

> 本文档描述 tg-codex-orchestrator 项目的完整消息处理流程、角色间协作链路、
> 任务生命周期以及三大安全机制。最后更新: 2026-06-17。

---

## 目录

1. [消息入口](#1-消息入口)
2. [handleMessage 决策树](#2-handlemessage-决策树)
3. [角色路由逻辑](#3-角色路由逻辑)
4. [工作流完整管道](#4-工作流完整管道)
5. [任务生命周期](#5-任务生命周期)
6. [三点叫停机制](#6-三点叫停机制)
7. [队列调度系统](#7-队列调度系统)
8. [Cursor 执行器](#8-cursor-执行器)
9. [特殊指令流程](#9-特殊指令流程)
10. [已知问题清单](#10-已知问题清单)

---

## 1. 消息入口

### 1.1 Telegram Polling（主入口）

```
Telegraf 实例 (每个 bot token 一个)
  → normalizeTelegramUpdate(ctx.update)
  → StandardMessage { sourceBotId, updateId, chatId, userId, isFromBot, messageId, threadId, text, raw }
  → dispatchTelegramMessage(onMessage, {...message, sourceBotId})
  → handleMessage(message)
```

- 模式: `polling`（默认）或 `webhook`
- Agent handler timeout: 30 分钟
- 代理支持: 自动读取 `HTTPS_PROXY` / `HTTP_PROXY`
- 启动重试: 429（按 retry_after）、5xx、连接错误均自动重试，间隔 5s
- 健康检查: 启动前先调用 `getMe()` 验证 token

### 1.2 Robot Test Ingress（注入入口）

通过 `createRobotTestIngressMessage()` 构造合成消息:

```typescript
{
  sourceBotId: "robot_test",          // 标记来源
  updateId: -Date.now(),             // 负数标识合成消息
  chatId: 目标群组ID,
  userId: null,                       // 无真实用户
  isFromBot: undefined,              // 关键：不被 isFromBot 检查拦截
  messageId: botApiMessageId,
  text: 消息内容,
  raw: { syntheticRobotTestIngress: { mode: "bot_api_bridge", ... } }
}
```

**为什么需要这个入口？** Telegram 不把 bot 发的消息回传给其他 bot 的 polling，
所以 robot_test 发的消息无法被 product_bot 的 polling 收到。通过此入口，
消息直接注入 `handleMessage()`，绕过 Telegram 层。

### 1.3 Bot-to-Bot 内部转发

当 `handleRobotTestBotHandoff` 检测到 robot_test 来源的消息提及其他 bot 时:

```
原消息: sourceBotId=robot_test, text 中含 @sys_product_bot
  ↓ 识别出 targetBot = { botId: "product", username: "sys_product_bot" }
  ↓ 回复确认: "[robot_test] Internal handoff to @sys_product_bot accepted..."
  ↓ 递归调用 handleMessage:
    sourceBotId = "product"
    updateId = abs(original) * 1000 + botIndex + 1  (合成 ID，避免重复)
    raw = { syntheticBotHandoff: { fromBotId, toBotId, originalUpdateId }, originalRaw }
```

---

## 2. handleMessage 决策树

`handleMessage(message)` 的处理步骤严格按顺序执行，**第一个匹配的早返回生效**:

| 序号 | 检查 | 条件 | 结果 |
|------|------|------|------|
| 1 | `saveTelegramUpdate` | 始终 | 记录原始消息到 DB |
| 2 | `handleRobotTestBotHandoff` | `sourceBotId` 映射到 `robot_test` + 提到了其他已知 bot | **早返回** → 递归调用 |
| 3 | `isFromBot` | `message.isFromBot === true` | `system/skipped` → **早返回** |
| 4 | `isAddressedToAnotherBot` | `@` 提到了一个非当前 bot 的已知 bot | `system/skipped` → **早返回** |
| 5 | `isAddressedToAnotherRole` | `@roleId` 指向当前 bot 不负责的角色 | `system/skipped` → **早返回** |
| 6 | `isMessageAllowedGlobally` | `allowedChatIds`/`allowedUserIds` 不含当前消息 | `system/skipped` + 回复解释 → **早返回** |
| 7 | `handleWorkflowCommand` | 匹配 `/status`, `/tasks`, `/progress` 等命令或中文问题 | **早返回** |
| 8 | `handleRoleMetaQuestion` | "你是什么模型"、"你的职责" 等元问题 | **早返回** |
| 9 | **工作流入口** | `config.workflow` 存在 && 非 `--direct` && 非 `shouldRunTargetedRoleDirectly` | → `handleProductFirstMessage` |
| 10 | `roles.length === 0` | 无角色触发匹配 | `system/skipped` → **早返回** |
| 11 | **角色循环** | 遍历每个匹配角色 | 见下方 |

### 角色循环内部 (步骤 11)

| 子步骤 | 检查 | 结果 |
|--------|------|------|
| 11a | `isMessageAllowedForRole` | 不通过 → 该角色 `skipped`，继续下个角色 |
| 11b | `requireProductPlanForImplementation` + 角色=frontend + 非 `--direct` | `blocked/blocked` + 回复，继续下个角色 |
| 11c | 创建任务 + 入队 + 回执 | 正常创建 |

---

## 3. 角色路由逻辑

### 3.1 触发匹配

`routeMessageToRoles`: 对消息文本做 `text.includes(trigger)` 子串匹配。
例如配置 `triggers: ["@pm", "#需求", "PRD"]`，消息含任一即命中。

### 3.2 角色优先级

1. **显式角色提及** (`@roleId`): 消息含 `@pm`、`@frontend` 等 → 只路由到被提及的角色
2. **Bot 绑定角色**: 当前 bot 的 `roleIds` 配置
3. **触发词路由**: 无显式提及时，按 `triggers` 匹配

### 3.3 Bot → Role 映射（team 配置示例）

| Bot ID | Telegram Username | 负责角色 |
|--------|------------------|---------|
| `product` | `@sys_product_bot` | `pm` |
| `frontend` | `@sys_web_bot` | `frontend` |
| `project` | `@sys_project_bot` | `project` |
| `ptest` | `@sys_ptest_bot` | `ptest` |
| `robot_test` | `@sys_robot_test_bot` | `robot_test` |

### 3.4 工作空间解析

`resolveRoleWorkspace(role, message)`:
1. 从消息的 `chatId` 查找绑定项目
2. 如果项目有 `workspaces[role.roleId]`，使用项目级工作空间
3. 否则使用角色配置的默认 `workspace`

---

## 4. 工作流完整管道

### 4.1 正向成功路径

```
用户消息 (#需求 / @sys_product_bot)
  │
  ▼
┌─────────────────────┐
│  PM (产品经理)        │  stage: product_planning
│  输出: Product Plan   │  artifact: product_plan
│  含 Handoff: assignee│  stage → ready_for_frontend
└──────────┬──────────┘
           │ extractHandoffAssignee === "frontend"
           ▼
┌─────────────────────┐
│  前端 (全栈工程师)     │  stage: frontend_planning → frontend_implementation
│  读取 Product Plan    │  artifact: implementation_plan
│  Self-check: PASS    │  stage → ready_for_qa
│                      │  status → succeeded
└──────────┬──────────┘
           │ requireQAAfterImplementation
           ▼
┌─────────────────────┐
│  测试 (测试工程师)     │  stage: qa_planning → qa_testing
│  读取两个 Plan        │  artifacts: test_plan + test_report
│  Verdict: PASS       │  stage → qa_passed
│                      │  status → succeeded
└──────────┬──────────┘
           │ enqueueProjectReviewTask
           ▼
┌─────────────────────┐
│  项目 (项目总指挥)     │  stage: project_review
│  Verdict: PASS       │  stage → done
│                      │  status → succeeded
└─────────────────────┘
```

### 4.2 返工路径

#### QA 打回前端

```
ptest 输出:
  Verdict: FAIL
  Reject: frontend          (默认打回目标)
  原因: 具体缺陷描述

编排器:
  stage → rejected_to_dev
  创建 frontend 子任务 (parent = ptest 任务)
  text 包含 QA Reject Summary
  → 前端重新开发 → Self-check → ptest 复测
```

#### QA 打回产品

```
ptest 输出:
  Verdict: FAIL
  Reject: pm                 (规格/验收不符)

编排器:
  stage → rejected_to_pm
  创建 pm 子任务
  → 重新产品规划 → 前端 → 测试
```

#### 项目验收打回

```
project 输出:
  Verdict: FAIL
  原因: 具体原因

编排器:
  stage → rejected_to_pm
  创建 pm 子任务
  → 整条链路重跑
```

### 4.3 自检流程

```
frontend 执行完成:
  extractSelfCheckPassed(resultText)?
  ├─ PASS → stage: ready_for_qa → 入 QA
  └─ FAIL 或缺失:
       ├─ 三点叫停检查 (self_check_fail)
       │   └─ 已发生 ≥3 次 → stage: blocked, 叫停通知
       └─ 未达阈值 → stage: frontend_self_check, status: failed
                    → 回复提示重新提交
```

---

## 5. 任务生命周期

### 5.1 状态 (TaskStatus)

| 状态 | 含义 |
|------|------|
| `queued` | 已创建，等待执行 |
| `running` | 正在执行中 |
| `succeeded` | 执行成功 |
| `failed` | 执行失败 |
| `blocked` | 被三点叫停或其他原因阻塞 |
| `skipped` | 被跳过（权限不符、发给其他 bot 等） |

### 5.2 阶段 (TaskStage)

```
intake                    ← 初始/通用入口
product_planning          ← PM 正在规划
ready_for_frontend        ← PM 完成，等待前端
frontend_planning         ← 前端正在规划
frontend_implementation   ← 前端正在实施
frontend_self_check       ← 前端自检未通过
ready_for_qa              ← 前端完成，等待 QA
qa_planning               ← QA 正在制定测试计划
qa_testing                ← QA 正在执行测试
qa_passed                 ← QA 通过
project_review            ← 项目验收中
rejected_to_pm            ← 打回 PM
rejected_to_dev           ← 打回前端
done                      ← 完成
blocked                   ← 阻塞
```

### 5.3 状态转换图

```
                    ┌──────────┐
      createTask    │  queued  │
           │        └────┬─────┘
           │             │ dequeue
           ▼             ▼
                    ┌──────────┐
                    │  running │──── 执行成功 ────┐
                    └────┬─────┘                   │
                         │                         ▼
                    执行失败              ┌──────────────┐
                         │               │  succeeded   │
                         ▼               └──────────────┘
                  ┌──────────┐
                  │  failed  │──── 三点叫停 ──→ blocked
                  └──────────┘
```

### 5.4 任务事件

每个关键状态变化都会记录 `task_events`:

| 事件 | 触发时机 |
|------|---------|
| `queued` | 任务创建时 |
| `acknowledged` | 回复"已收到任务"时 |
| `started` | 任务开始执行时 |
| `agent_output` | 执行器返回结果时 |
| `telegram_reply` | 回复 Telegram 时 |
| `self_check_failed` | 前端自检未通过时 |
| `qa_passed` / `qa_rejected` | QA 判定结果 |
| `project_accepted` / `project_rejected` | 项目验收结果 |
| `flow_test_passed` / `flow_test_failed` | robot_test 流程测试结果 |
| `retry_stopped` | 三点叫停触发时 |

---

## 6. 三点叫停机制

### 6.1 触发条件

当**同一条任务链**上同一类型的问题连续出现 **≥ 3 次**时，自动叫停并通知人工干预。

### 6.2 问题类型

| problemType | 触发场景 |
|-------------|---------|
| `self_check_fail` | 前端自检反复不通过 |
| `qa_reject_dev` | QA 反复打回前端 |
| `qa_reject_pm` | QA 反复打回产品 |
| `project_reject` | 项目验收反复打回 |
| `execution_failed` | 执行反复崩溃 |

### 6.3 叫停判定算法

```
1. extractRetryEventsFromTasks(allTasks)
   从所有任务生成事件映射（包含 succeeded 中间节点）

2. findRelatedEvents(events, problemType, parentTaskId, rootTaskId)
   从当前任务沿 parentTaskId 回溯到根任务
   BFS 收集全树上同类型事件

3. checkRetryLimit(relatedEvents, problemType, ...)
   count >= 3 → shouldStop = true
   生成通知: 包含历史记录、建议操作
```

### 6.4 叫停后的处理

- 任务状态 → `blocked/blocked`
- 通过 Telegram 通知人工
- 通知包含: 历史摘要、影响角色、建议命令
- 人工可通过 `/dispatch` 手动恢复

---

## 7. 队列调度系统

### 7.1 WorkspaceTaskQueue

- **同一 workspace** 内的任务**串行执行**（FIFO）
- **不同 workspace** 的任务**并行执行**
- 最大并行数: `config.codex.maxConcurrentWorkspaces`（默认 2）

### 7.2 Drain 生命周期

```typescript
// handleMessage 中:
draining ??= queue.drain((task) => processTaskSafely(task, message))
  .finally(() => { draining = null; });
await draining;
```

- 首次调用设置 `draining` Promise
- 并发的 `handleMessage` 调用复用同一个 drain
- drain 完成后重置为 null

---

## 8. Cursor 执行器

### 8.1 执行流程

```
1. 动态导入 @cursor/sdk
2. 构建 prompt (buildRolePrompt)
3. 解析 Cursor 配置 (模型、agents、settingSources)
4. 会话管理:
   - per_role: 从 storage 获取已有 sessionId，workspace 匹配则恢复，否则新建
   - per_task: 每次创建新会话，执行后销毁
5. Agent.open → Agent.resume (已有) 或 Agent.create (新建)
6. sendPromptWithRecovery → agent.send(prompt)
7. waitForCursorRun → run.wait() 或 race with abortSignal
8. 返回 { text, sessionId, runtime: "cursor", raw }
9. 会话持久化 (sessionPolicy === "per_role")
```

### 8.2 超时处理

- `roleTimeoutMs = config.cursor.timeoutSeconds * 1000`
- 当前实现: 设置 warning timer 但**不会主动中止**执行
- abort signal 来自外部（如进程退出）

### 8.3 Agent 配置结构

```typescript
{
  apiKey,
  model: { id: modelId },      // cursorRole.model ?? config.cursor.defaultModel
  local: {
    cwd: role.workspace,
    settingSources,              // ["project", "user"] 等
  },
  agents?: {
    [name]: { description, prompt, model? }
  }
}
```

---

## 9. 特殊指令流程

### 9.1 工作流命令

| 命令 | 权限 | 功能 |
|------|------|------|
| `/tasks` | 所有 | 查看近期任务 |
| `/status <taskId>` | 所有 | 查看单个任务状态 |
| `/why` | 所有 | 诊断为什么没回复 |
| `/plan [taskId]` | 所有 | 重发最近计划文件 |
| `/handoff <roleId> <taskId>` | 所有 | 创建跨角色子任务 |
| `/progress` | Admin | 查看流水线进度 |
| `/dispatch <roleId> <instruction>` | Admin | 向指定角色下达任务 |
| `/deploy [project]` | Admin | 部署 |
| `/git <args>` | Admin | 执行 git 操作 |
| `/project list\|current\|set\|create` | 按操作 | 项目管理 |
| `/conversation [limit]` | Project Admin | 查看对话记录 |
| `/files` | Project Admin | 查看项目文件 |

### 9.2 中文语义识别

| 模式 | 识别为 |
|------|-------|
| 有什么任务/任务状态/卡住 | → 任务列表 |
| 你的职责/你是什么角色 | → 角色描述 |
| 怎么没回复/还在跑吗 | → 无回复诊断 |
| 之前/最近/上次的计划 | → 重发计划 |

> ⚠️ **注意**: `isTaskStatusQuestion` 对长消息(>300字符)只在前80字符内匹配，
> 防止需求内容中的关键词被误判为命令查询。

### 9.3 无回复诊断 (`/why`)

诊断原因:
`addressed_other_bot` | `global_denied` | `no_trigger` | `role_denied` |
`task_running` | `task_queued` | `task_failed` | `task_interrupted` |
`wrong_bot_hint` | `awaiting_pipeline` | `completed` | `no_record`

---

## 10. 已知问题清单

| 级别 | 问题 | 状态 |
|------|------|------|
| P0 | `isTaskStatusQuestion` 误匹配需求消息 | ✅ 已修复 |
| P0 | PM 角色模型名 `Pro/zai-org/GLM-5.1` 失效 | ✅ 已修复(改为 default) |
| P1 | `reply target missing` 回复引用丢失 | ⚠️ 有 fallback，不影响功能 |
| P2 | MaxListenersExceededWarning (Cursor SDK) | ⚠️ setMaxListeners 已提高 |
| P2 | 进程崩溃后任务卡在 running | ⚠️ 有 recoverInterruptedTasks 但仅恢复10分钟前的 |
| P1 | 编排器重启后 polling 不接收新消息 | ❌ 未修复 |
| P1 | robot_test 角色在生产编排器中从未被自动触发 | ❌ 需脚本注入 |
