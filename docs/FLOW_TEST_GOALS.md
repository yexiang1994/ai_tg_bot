# 流程测试角色目标文档

## 1. 背景

`tg-codex-orchestrator` 已经支持多 Telegram bot、多角色、多 workspace 的协作模式。当前团队模式包含产品经理、全栈工程师、项目总指挥、测试工程师，以及新增的流程测试工程师。

新增 `robot_test` 角色后，系统需要具备一类独立能力：不只验证单个角色是否能处理任务，还要验证完整 Telegram 自动化编排链路是否能按预期流转。流程测试角色通过 Telegram 向其他角色下达任务、发送命令、观察进度、读取产物和结论，最终判断整条协作流程是否可用。

## 2. 目标

流程测试角色的目标是验证从需求提出到开发、测试、打回、进度汇总的端到端闭环。

具体目标包括：

- 通过 Telegram 触发产品经理制定产品方案。
- 通过 Telegram 或项目总指挥调度全栈工程师执行开发。
- 验证全栈工程师能够基于产品方案生成开发计划并完成实现。
- 验证全栈工程师在开发完成后能够交接测试工程师生成测试计划。
- 验证测试工程师能够执行测试用例并输出测试报告。
- 验证测试失败时，测试工程师能够明确打回产品经理或全栈工程师。
- 验证项目总指挥能够处理日常琐碎对话、查看所有角色进度、调度任务和发送项目命令。
- 形成可复查的 Flow Test Plan、执行记录、taskId、角色状态和 PASS/FAIL 结论。

## 3. 角色边界

`robot_test` 是流程测试工程师，不替代其他业务角色产出内容。

| 角色 | 职责 | 流程测试关注点 |
| --- | --- | --- |
| `pm` | 产品设计，输出 Product Plan | 是否被正确触发，是否产出完整产品计划，是否 handoff 给全栈 |
| `frontend` | 全栈开发，输出 Implementation Plan 并实现 | 是否读取 Product Plan，是否制定开发计划，是否自检并交接测试 |
| `ptest` | 测试设计和验收，输出 Test Plan/Test Report | 是否读取产品与开发产物，是否执行测试，是否能 PASS 或打回 |
| `project` | 项目总指挥，处理项目命令和进度 | 是否能查看全局进度、调度角色、处理日常管理请求 |
| `robot_test` | 验证流程链路 | 是否能驱动和观察完整流程，不直接替代业务产出 |

流程测试角色可以发送命令、触发任务、检查记录、总结断点，但不应直接修改业务代码，不应替代产品做需求设计，不应替代测试角色做完整业务验收。

## 4. 核心流程

### 4.1 标准成功流程

```text
robot_test 发起流程测试
  -> project 确认当前项目和角色状态
  -> pm 接收需求并输出 Product Plan
  -> frontend 读取 Product Plan，输出 Implementation Plan
  -> frontend 执行开发并输出 Self-check: PASS
  -> frontend 交接 ptest
  -> ptest 读取 Product Plan 和 Implementation Plan
  -> ptest 生成 Test Plan 并执行测试用例
  -> ptest 输出 Test Report 和 Verdict: PASS
  -> project 查看全链路进度并确认完成
  -> robot_test 输出 Flow Test Report
```

### 4.2 测试失败打回开发流程

```text
ptest 发现实现缺陷
  -> 输出 Verdict: FAIL
  -> 输出 Reject: frontend 和失败原因
  -> frontend 接收返工任务
  -> frontend 修复问题并重新 Self-check
  -> ptest 重新测试
  -> 测试通过后交给 project 汇总
```

### 4.3 规格问题打回产品流程

```text
ptest 或 project 发现产品规格不清或验收标准不一致
  -> 输出 Verdict: FAIL
  -> 输出 Reject: pm 和原因
  -> pm 修订 Product Plan
  -> frontend 根据新版 Product Plan 重新开发或调整
  -> ptest 重新测试
  -> project 汇总最终状态
```

### 4.4 项目总指挥日常调度流程

```text
用户或 robot_test 向 project 提问
  -> project 查询当前项目
  -> project 查看任务和角色进度
  -> project 给出下一步建议
  -> 必要时通过 /dispatch 调度 pm、frontend 或 ptest
```

## 5. 可验证能力

流程测试需要覆盖以下能力。

### 5.1 Telegram 触发能力

- 能通过 `@sys_product_bot` 或需求触发词触发产品角色。
- 能通过 `@sys_project_bot /dispatch <roleId> <instruction>` 调度其他角色。
- 能通过 `@sys_project_bot /progress` 查看全局进度。
- 能通过 `@sys_project_bot /tasks` 查看任务列表。
- 能通过自然语言让项目总指挥处理日常管理问题。

### 5.2 角色流转能力

- 产品计划完成后，应能交给全栈工程师。
- 全栈开发完成后，必须先输出 `Self-check: PASS` 才能进入测试。
- 测试通过时，应输出 `Verdict: PASS`。
- 测试失败时，应输出 `Verdict: FAIL`，并明确 `Reject: pm` 或 `Reject: frontend`。
- 项目验收失败时，应能重新进入产品或开发修正流程。

### 5.3 产物记录能力

- Product Plan 应保存为 artifact。
- Implementation Plan 应保存为 artifact。
- Test Plan 和 Test Report 应保存为 artifact 或可从任务输出追踪。
- Telegram 回复中应包含摘要、路径、taskId 后四位或可追踪标识。
- 流程测试报告应记录观察到的 bot、role、taskId 后四位、状态和结论。

### 5.4 异常定位能力

- 能识别角色未触发。
- 能识别任务长时间无进展。
- 能识别缺少 Product Plan 导致开发阻塞。
- 能识别全栈自检失败导致无法进入测试。
- 能识别测试失败后的打回对象是否正确。
- 能给出最小复现步骤、影响角色和建议处理命令。

## 6. 成功标准

一轮流程测试通过需要满足以下条件：

- `robot_test` 能发起并描述 Flow Test Plan。
- `pm` 能产出包含 Goal、User Flow、Requirements、Frontend Scope、Backend Scope、Data Flow、Acceptance Criteria、Handoff 的 Product Plan。
- `frontend` 能基于 Product Plan 产出 Implementation Plan 并执行开发。
- `frontend` 完成后输出 `Self-check: PASS`。
- `ptest` 能产出 Test Plan，执行测试用例，并输出 Test Report。
- 成功场景下，`ptest` 输出 `Verdict: PASS`。
- 失败场景下，`ptest` 输出 `Verdict: FAIL`，并正确打回 `pm` 或 `frontend`。
- `project` 能通过 `/progress` 或 `/tasks` 查看所有角色任务进度。
- `robot_test` 最终输出流程测试结论，并包含观察到的 role、bot、taskId 后四位和 PASS/FAIL 判断。

## 7. 建议测试场景

### 7.1 正常成功流

目标：验证从需求到产品、开发、测试、项目汇总的完整成功链路。

示例动作：

```text
@sys_robot_test_bot 发起一次完整流程测试：让产品设计一个小功能，交给全栈开发，再交给测试验收，最后让项目总指挥查看进度并总结。
```

预期结果：

- 产品、全栈、测试、项目总指挥均被正确触发。
- 所有关键产物存在。
- 最终测试结果为 `Verdict: PASS`。
- 项目总指挥能汇总状态。

### 7.2 开发自检失败流

目标：验证全栈开发未通过自检时不会进入测试。

预期结果：

- `frontend` 输出 `Self-check: FAIL`。
- 系统不应自动交给 `ptest`。
- `robot_test` 能记录阻塞点和建议下一步。

### 7.3 测试失败打回开发流

目标：验证实现缺陷能被测试角色打回给全栈工程师。

预期结果：

- `ptest` 输出 `Verdict: FAIL`。
- `ptest` 输出 `Reject: frontend`。
- 返工任务包含 QA Reject Summary 和失败项。
- `frontend` 修复后能重新进入测试。

### 7.4 规格问题打回产品流

目标：验证需求或验收标准问题能被打回产品经理。

预期结果：

- `ptest` 或 `project` 输出规格不一致原因。
- 打回对象为 `pm`。
- `pm` 修订 Product Plan。
- 修订后重新进入开发和测试流程。

### 7.5 项目总指挥日常管理流

目标：验证项目经理角色能处理日常琐碎管理对话。

示例动作：

```text
@sys_project_bot 当前项目进展怎么样？还有哪些角色在处理任务？下一步应该找谁？
```

预期结果：

- `project` 能确认当前项目。
- `project` 能查看任务状态。
- `project` 能给出下一步角色建议。
- 必要时可通过 `/dispatch` 下达具体任务。

## 8. 非目标

流程测试不负责以下事项：

- 不替代产品经理完成真实业务需求设计。
- 不替代全栈工程师直接修改业务代码。
- 不替代测试工程师完成所有细节验收。
- 不保证业务功能本身完全正确，只验证协作链路是否按预期运行。
- 不绕过项目总指挥权限直接执行高风险部署或 git 操作。

## 9. 输出格式要求

流程测试角色每次执行后应输出 Markdown 格式报告，建议包含：

```markdown
# Flow Test Report

## Flow Test Plan
- 目标：
- 入口命令：
- 预期角色链路：

## Execution Steps
1. ...

## Observations
| Step | Bot | Role | taskId | Status | Artifact/Output |
| --- | --- | --- | --- | --- | --- |

## Result
Verdict: PASS 或 Verdict: FAIL

## Failure Analysis
- 断点：
- 影响角色：
- 最小复现：
- 建议命令：
```

## 10. 后续演进

后续可以继续增强以下能力：

- 自动生成标准 Telegram 流程测试命令模板。
- 支持从 SQLite 读取完整任务链路并自动生成流程报告。
- 支持流程回放，对比本轮和上轮任务状态。
- 支持按项目输出角色健康度和任务吞吐统计。
- 支持将流程测试失败自动转为项目总指挥可调度的修复任务。
- 支持将常见流程断点沉淀为固定诊断规则。
