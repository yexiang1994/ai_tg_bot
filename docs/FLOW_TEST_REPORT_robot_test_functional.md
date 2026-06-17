# Flow Test Report

**测试日期**: 2026-06-17
**驱动角色**: sys_robot_test_bot（robot_test 流程测试工程师）
**测试方式**: 以 `sourceBotId="robot_test"` 为入口，经 `handleRobotTestBotHandoff` 内部转发到目标 bot，驱动完整角色协作链路
**测试代码**: `tests/team-workflow.test.ts`（robot_test 驱动用例区块）
**对应目标文档**: `docs/FLOW_TEST_GOALS.md` 第 5、7 节

---

## Flow Test Plan

- **目标**: 验证从需求提出到产品、开发、测试、返工、项目验收、项目打回重跑的端到端闭环，确认 `sys_robot_test_bot` 能通过内部 handoff 驱动并观察全部角色流转。
- **入口命令**（均由 robot_test 发出，含 `@target_bot` 触发内部转发）:
  - `@sys_product_bot #需求 <场景>` → 转发到 product bot → 进入 PM 工作流
  - `@sys_project_bot /progress` → 转发到 project bot → 全局进度
  - `@sys_project_bot /tasks` → 转发到 project bot → 任务列表
  - `@sys_project_bot /dispatch <roleId> <instruction>` → 转发到 project bot → 调度角色
- **预期角色链路**: `robot_test → (handoff) → pm → frontend → ptest → project → robot_test`

---

## Execution Steps

1. **场景 7.1 正常成功流**: robot_test 发 `@sys_product_bot #需求 FLOW_SMOKE...`，触发 product-first 工作流，预期 pm→frontend(Self-check:PASS)→ptest(Verdict:PASS)→project(Verdict:PASS) 四角色链。
2. **场景 7.2 开发自检失败流**: robot_test 发 `@sys_product_bot #需求 ... self check fail`，预期 frontend 输出 `Self-check: FAIL` 后**不进入 ptest**。
3. **场景 7.3 测试失败打回开发流**: robot_test 发 `@sys_product_bot #需求 ... qa reject loop`，预期 ptest 输出 `Verdict: FAIL` + `Reject: frontend`，返工 frontend 后重新进入 ptest 并通过。
4. **场景 7.4 规格问题打回产品流**: robot_test 发 `@sys_product_bot #需求 ... project reject loop`，预期 project 输出 `Verdict: FAIL` + `Reject: pm`，pm 修订 Product Plan 后重跑完整链。
5. **场景 7.5 项目总指挥日常管理流**: robot_test 分别发 `@sys_project_bot /progress`、`/tasks`、`/dispatch frontend fix login`，验证项目总指挥的进度查询与调度能力。

---

## Observations

| Step | Bot | Role | 测试用例 (tests/team-workflow.test.ts) | Status | Artifact / Output |
| --- | --- | --- | --- | --- | --- |
| 7.1 | sys_product_bot | pm→frontend→ptest→project | `internally hands robot_test addressed bot messages to product for smoke flow demands` (L216) | ✅ PASS | Product Plan / Implementation Plan / Test Report / Project Acceptance；4 任务链全 succeeded |
| 7.2 | sys_product_bot | pm→frontend | `internally hands robot_test smoke flow to product and blocks QA on self-check fail` (L553) | ✅ PASS | frontend `Self-check: FAIL`；stage=`frontend_self_check` status=`failed`；executor.run=2；无 ptest 任务 |
| 7.3 | sys_product_bot | pm→frontend→ptest→frontend→ptest→project | `internally hands robot_test smoke flow to product and recovers from QA reject to frontend` (L585) | ✅ PASS | ptest `Verdict: FAIL`+`Reject: frontend`，stage=`rejected_to_dev`；返工任务 parentTaskId 指向 ptest，含 `QA Reject Summary`；最终 project `Verdict: PASS`；6 任务链 |
| 7.4 | sys_product_bot | pm→frontend→ptest→project→pm→frontend→ptest→project | `internally hands robot_test smoke flow to product and recovers from project reject to pm` (L623) | ✅ PASS | project `Verdict: FAIL`+`Reject: pm`，stage=`rejected_to_pm`；重跑任务含 `Project Acceptance Reject Summary`；最终 project `Verdict: PASS`；8 任务链 |
| 7.5a | sys_project_bot | project | `internally hands robot_test /progress request to project bot and reports global progress` (L674) | ✅ PASS | 回复"项目进度"含"产品经理"；不创建任务；executor 未调用 |
| 7.5b | sys_project_bot | project | `internally hands robot_test /tasks request to project bot and lists tasks` (L704) | ✅ PASS | 回复"任务列表"含"当前没有可展示的有效任务"；不创建任务 |
| 7.5c | sys_project_bot | project→frontend | `internally hands robot_test /dispatch command to project bot and dispatches a role task` (L735) | ✅ PASS | 创建 frontend 任务（text=`fix login`）；executor.run=1；回复含"项目总指挥已下达任务" |

**内部转发达成性（所有场景共用）**: 每条 robot_test 消息均先收到 `[robot_test] Internal handoff to @<target> accepted` 确认，随后递归 `handleMessage` 以 `sourceBotId=<target>` 处理；`telegram_updates` 表记录两条更新（`robot_test` 原始 + 目标 bot 合成），可追踪。

---

## Result

**Verdict: PASS**

6 个 robot_test 驱动用例全部通过（场景 7.1–7.5 覆盖），整体测试套件 **23 文件 / 143 测试全绿**（原 137 + 新增 6）。

覆盖结论（对照 FLOW_TEST_GOALS.md 第 7 节）：

| 场景 | 修复前 robot_test 版 | 本次补全后 | 结论 |
| --- | --- | --- | --- |
| 7.1 成功流 | ✅ 已有 | ✅ | 完整覆盖 |
| 7.2 自检失败 | ❌ 缺失 | ✅ 新增 | 完整覆盖 |
| 7.3 测试打回开发 | ❌ 缺失 | ✅ 新增 | 完整覆盖 |
| 7.4 规格打回产品 | ❌ 缺失 | ✅ 新增 | 完整覆盖 |
| 7.5 日常管理 `/*/progress` | ❌ 全项目零测试 | ✅ 新增 /progress + /tasks + /dispatch | 完整覆盖 |

---

## Failure Analysis

本轮无新增断点。历史流程测试报告（`FLOW_TEST_REPORT_20260617.md`）记录的 P0 问题已在本次测试中确认修复并覆盖：

- **历史 P0：ptest↔frontend 死循环未叫停** — 已由 `retry-guard.ts` 的根任务链路追踪（`findRootTaskId`）修复；场景 7.3/7.4 的打回链路在本轮按预期在 ≤1 次返工后恢复，未进入死循环。
- **历史 P0：并行 PM 任务产出矛盾验收标准** — 已由 `handleProductFirstMessage` 的 updateId 去重修复；本轮每个场景的 robot_test 消息仅产生一条 PM 任务。
- **历史 P1：robot_test 角色从未被触发** — 本轮通过 `handleRobotTestBotHandoff` 内部转发路径，robot_test 已能稳定驱动 6 条场景，全部到达预期终态。
- **历史 P1：/progress 全项目零测试** — 本轮新增首个 `/progress` 用例，验证了"仅项目总指挥 bot 可查看全局进度"的权限链路（robot_test→project handoff 后 `isOrchestratorAdmin` 通过）。

**遗留约束（非本轮范围，不影响结论）**:

- 本轮为编排器逻辑层功能性测试（`RoleExecutor` 注入 mock，`:memory:` SQLite），不依赖真实 Telegram token / cursor、codex 运行时；真实 Telegram polling 联通性与 runtime 执行仍需在带 token 的环境另行验证。
- `src/telegram/index.ts:47` 存在预存在的 `HttpsProxyAgent` 类型告警，与本轮测试改动无关，测试套件不受影响。

---

## 建议后续

- 在具备真实 Telegram bot token 的环境，对 `/progress`、`/dispatch` 命令补充一次端到端冒烟，确认 polling 路径与内部 handoff 路径行为一致。
- 为三点叫停机制补充 robot_test 驱动的"3 次同类型打回后自动 blocked"用例（当前 retry-guard 已有单元测试，但未通过 robot_test handoff 路径覆盖）。
