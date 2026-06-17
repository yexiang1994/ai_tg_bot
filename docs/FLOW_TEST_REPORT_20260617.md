# 编排器全流程测试报告

**测试日期**: 2026-06-17
**配置文件**: config/orchestrator.team.yaml
**PM模型变更**: codex runtime → cursor runtime + Pro/zai-org/GLM-5.1

---

## 一、配置变更摘要

| 变更项 | 变更前 | 变更后 |
|--------|--------|--------|
| PM runtime | codex | cursor |
| PM model | null (codex默认) | Pro/zai-org/GLM-5.1 |
| PM agents | 无 | explore + shell |

变更涉及3个配置文件：`orchestrator.yaml`、`orchestrator.mixed.yaml`、`orchestrator.team.yaml`

---

## 二、Bug修复总结

### P0-1: 三点叫停机制链路断裂修复 ✅

**问题**：ptest反复打回frontend 6+次，三点叫停未触发。根因是 `findRelatedEvents` 只用 failed/blocked 任务的 parentTaskId 构建链路映射，成功的中间节点（如第二次frontend succeeded）不在映射中，导致链路在中间断裂。

**修复**：
- `extractRetryEventsFromTasks` 改为从**所有任务**（含succeeded）生成 RetryEvent，保持完整链路
- `findRelatedEvents` 改为先追溯到根任务（无parentTaskId的任务），再从根做BFS收集整棵任务树
- 新增 `findRootTaskId` 辅助函数，3处 `checkRetryLimit` 调用均传入 rootTaskId
- `checkRetryLimit` 新增第4个可选参数 `rootTaskId`

**修改文件**: `src/app/retry-guard.ts`, `src/app/index.ts`, `tests/retry-guard.test.ts`

### P0-2: 同消息触发多个PM任务修复 ✅

**问题**：同一用户消息被多个bot polling同时收到，每个都进入 `handleProductFirstMessage`，创建多个PM任务，产出矛盾的Product Plan。

**修复**：在 `handleProductFirstMessage` 中创建PM任务前，检查同一 updateId 是否已存在非skipped的PM任务。

**修改文件**: `src/app/index.ts`

### P1-1: 编排器启动polling健康检查 ✅

**问题**：编排器重启后5个bot虽然打印"starting polling"但无后续确认，无法判断polling是否真正建立。

**修复**：每个bot启动前调用 `getMe()` 验证token有效性和代理连接，launch后打印成功/失败日志。

**修改文件**: `src/telegram/index.ts`

### P2: MaxListenersExceededWarning ✅

**修复**：`setMaxListeners` 从50提高到100。

**修改文件**: `src/app/index.ts`

---

## 三、历史数据全流程分析

### 2.1 总体统计

| 角色 | 成功 | 失败 | 阻塞 | 跳过 |
|------|------|------|------|------|
| pm | 22 | 13 | 0 | 0 |
| frontend | 28 | 7 | 3 | 0 |
| ptest | 2 | 25 | 0 | 0 |
| project | 14 | 6 | 0 | 0 |
| system | 0 | 0 | 0 | 158 |

**ptest 失败率极高（25/27 = 92.6%）**，这是最严重的问题。

### 2.2 完整任务链路分析（汽车官网项目）

以汽车官网为例，存在两条并行的PM→frontend→ptest链路：

**链路 A (root: 13f5a4b5)**：
- PM → frontend (3.5min) → ptest FAIL → frontend → ptest FAIL → ... → 6次QA拒绝后终于PASS → project PASS
- 总任务: 16, QA拒绝: 6, QA通过: 1

**链路 B (root: 1eee47af)**：
- PM → frontend (3.5min) → ptest FAIL → frontend → ptest FAIL → ... → 6次QA拒绝后终于PASS → project PASS
- 总任务: 16, QA拒绝: 6, QA通过: 1

### 2.3 核心死循环问题：frontend/ptest 反复打回

#### 现象描述
ptest 角色**反复因同一测试项 (TP-063: 底部CTA) 失败而打回 frontend**。两个PM产出了**不同验收标准**的Product Plan：
- Plan A 期望底部CTA: 「预约试驾 + 车型」
- Plan B 期望底部CTA: 「联系销售 + 预约试驾」

两组frontend任务在**同一个代码仓库**中反复修改 `layout.js`，互相覆盖对方的修复，导致ptest永远无法两头同时通过。

#### 时间线（链路A为例）
```
04:06:29 PM 产出 Plan A
04:10:02 Frontend 实现完成
04:13:30 ptest FAIL (第1次)
04:21:05 Frontend 修复
04:22:03 ptest FAIL (第2次)
...中间继续反复...
04:41:45 Frontend 修复
04:42:26 ptest PASS
04:44:37 project ACCEPTED
```

**一个需求从PM到完成花了约38分钟，其中大部分时间消耗在frontend/ptest死循环上。**

### 2.4 三点叫停机制未触发

尽管同一测试项 TP-063 失败了 6 次以上，**三点叫停机制 (retry_stopped) 完全没有触发**。查找 task_events 表中 `retry_stopped` 事件为 0 条。

这可能是因为：
1. 每次QA reject后创建的是**新的child task**（新task id），三点叫停可能基于task id跟踪而非基于parent task链
2. 或者 `qa_reject_dev` 类型的问题计数跨parent链被分散了（两条并行链互相分散了计数）

---

## 三、发现的问题清单

### 🔴 P0: ptest/frontend 死循环未叫停

**问题**：ptest 反复因同一问题打回 frontend，超过3次仍未触发三点叫停。  
**影响**：任务在 frontend↔ptest 间无限循环，浪费大量时间和资源。  
**根因**：三点叫停的 `parentTaskId` 追踪可能基于 `parentTaskId` 而非全局任务链路根；并行链路分散了计数。  
**建议**：
1. 改为检查**同根任务链**上相同类型reject事件的次数
2. 当同一检查项（如TP-063）重复失败3次时，应自动升级阻塞

### 🔴 P0: 并行PM任务产出矛盾验收标准

**问题**：两条PM链路（来自同一个群消息被多个bot收到）产出了不同的Product Plan，验收标准相互矛盾。  
**影响**：frontend在同一个workspace中只能满足一个Plan，另一个ptest必然失败。  
**根因**：同一条用户消息被多个bot的polling同时接收，触发了多个PM任务。  
**建议**：
1. 对同一条Telegram update去重，只创建一个PM任务
2. 或者确保只有defaultIntakeRole的bot处理原始消息

### 🟡 P1: system角色大量skipped消息

**问题**：system角色共158条skipped消息。  
**根因**：同一条消息被5个bot同时收到，每个bot都会处理，只有第一个匹配的bot成功创建任务，其他被标记为"addressed to another bot/role"。  
**建议**：
1. 优化消息路由，在创建task前先检查是否已有同updateId的任务

### 🟡 P1: robot_test 角色从未被触发

**问题**：数据库中 `robot_test` 角色没有任何任务记录。  
**根因**：从未有人给 @sys_robot_test_bot 发送过流程测试消息；且编排器重启后Telegram polling连接存在问题，导致新发送的消息无法被接收。  
**建议**：
1. 添加手动触发robot_test的CLI命令
2. 修复编排器重启后的polling连接恢复机制

### 🟡 P1: 编排器重启后polling不接收新消息

**问题**：杀掉编排器进程并重启后，虽然5个bot都成功开始polling，但发送到群组的新消息完全无法被接收。  
**可能根因**：
1. Telegraf的long-polling代理连接在重启后可能出现挂起
2. 之前进程的getUpdates offset可能已超过新消息的update_id  
**建议**：
1. 添加健康检查端点或心跳日志
2. 启动时检查并重置 polling offset

### 🟢 P2: MaxListenersExceededWarning

**问题**：日志中反复出现 `MaxListenersExceededWarning: Possible EventTarget memory leak`。  
**建议**：在 `src/app/index.ts` 顶部调用 `setMaxListeners(20)` 或更高。

### 🟢 P2: project角色对"暂停所有角色任务"请求未正确处理

**问题**：用户发送 `@sys_project_bot 暂停所有角色的任务`，project角色创建了blocked任务但最终状态为succeeded（矛盾）。  
**建议**：澄清project角色处理管理命令时的status映射逻辑。

---

## 四、测试结论

| 测试项 | 状态 | 备注 |
|--------|------|------|
| PM角色切换到GLM-5.1 | ✅ 通过 | 配置已变更，编排器启动显示 `pm -> runtime cursor` |
| PM→frontend自动交接 | ✅ 通过 | 历史数据确认PM完成后自动创建frontend任务 |
| frontend自检(Self-check) | ✅ 通过 | 未发现self_check_failed事件 |
| frontend→ptest自动交接 | ✅ 通过 | 历史数据确认frontend完成后自动创建ptest任务 |
| ptest验收打回 | ✅ 通过 | Verdict: FAIL + Reject: frontend 工作正常 |
| ptest验收通过→project | ✅ 通过 | Verdict: PASS 后自动创建project review |
| ptest/frontend死循环 | ❌ 失败 | 3+次重复打回未触发三点叫停 |
| 并行任务验收标准冲突 | ❌ 失败 | 同一需求产生两个矛盾Plan |
| robot_test流程测试 | ⚠️ 未测试 | 编排器polling无法接收新消息 |
| 编排器重启恢复 | ❌ 失败 | 重启后polling不工作 |

---

## 五、建议优先修复

1. **三点叫停机制**：改为基于根任务ID链路追踪，而非单个parentTaskId
2. **消息去重**：同updateId只创建一次PM任务
3. **编排器polling健壮性**：添加启动健康检查和offset重置
4. **robot_test手册触发**：支持CLI直接注入测试流程
