import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it, vi } from "vitest";
import { createOrchestratorApp } from "../src/app/index.js";
import { createStorage } from "../src/storage/index.js";
import type { RoleExecutor } from "../src/executors/types.js";
import type { OrchestratorConfig, RoleRunResult, StandardMessage } from "../src/types.js";
import { testCursorConfig, testRole, testSkillsConfig } from "./helpers.js";

function createTempArtifactsRoot(): string {
  const root = join(tmpdir(), `tg-team-artifacts-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  mkdirSync(root, { recursive: true });
  return root;
}

function teamConfig(artifactsRoot: string): OrchestratorConfig {
  return {
    telegram: {
      botToken: "token",
      botTokenEnv: "TELEGRAM_BOT_TOKEN",
      defaultBotId: "project",
      bots: [
        {
          botId: "product",
          botToken: "product-token",
          botTokenEnv: "TELEGRAM_PRODUCT_BOT_TOKEN",
          roleIds: ["pm"],
          username: "sys_product_bot",
        },
        {
          botId: "frontend",
          botToken: "frontend-token",
          botTokenEnv: "TELEGRAM_FRONTEND_BOT_TOKEN",
          roleIds: ["frontend"],
          username: "sys_web_bot",
        },
        {
          botId: "project",
          botToken: "project-token",
          botTokenEnv: "TELEGRAM_PROJECT_BOT_TOKEN",
          roleIds: ["project"],
          username: "sys_project_bot",
        },
        {
          botId: "ptest",
          botToken: "ptest-token",
          botTokenEnv: "TELEGRAM_PTEST_BOT_TOKEN",
          roleIds: ["ptest"],
          username: "sys_ptest_bot",
        },
      ],
      ingress: { mode: "polling" },
      allowedChatIds: [],
      allowedUserIds: [],
    },
    storage: { sqlitePath: ":memory:" },
    codex: { defaultModel: null, maxConcurrentWorkspaces: 1 },
    cursor: testCursorConfig,
    skills: testSkillsConfig,
    workflow: {
      defaultIntakeRole: "pm",
      requireProductPlanForImplementation: true,
      requireQAAfterImplementation: true,
      requireSelfCheckBeforeQA: true,
      allowDirectRoleExecutionWithFlag: "--direct",
    },
    artifacts: {
      root: artifactsRoot,
      productPlansDir: "product-plans",
      implementationPlansDir: "implementation-plans",
      testPlansDir: "test-plans",
      testReportsDir: "test-reports",
    },
    projects: {
      root: "D:/work/ai/projects",
      defaultProjectId: null,
      allowCreateFromTelegram: true,
      items: [],
    },
    roles: [
      testRole({
        roleId: "pm",
        displayName: "产品经理",
        runtime: "codex",
        triggers: ["@pm", "#需求"],
        workspace: "D:/work/ai/product-plans",
        systemPrompt: "你是产品经理。",
      }),
      testRole({
        roleId: "frontend",
        displayName: "全栈工程师",
        runtime: "codex",
        triggers: ["@frontend"],
        workspace: "D:/work/ai/frontend-app",
        systemPrompt: "你是全栈工程师。",
      }),
      testRole({
        roleId: "project",
        displayName: "项目总指挥",
        runtime: "codex",
        orchestratorAdmin: true,
        triggers: ["@project"],
        workspace: "D:/work/ai/orchestration",
        systemPrompt: "你是项目总指挥。",
        telegramBotId: "project",
      }),
      testRole({
        roleId: "ptest",
        displayName: "测试工程师",
        runtime: "codex",
        triggers: ["@ptest"],
        workspace: "D:/work/ai/qa",
        systemPrompt: "你是测试工程师。",
        telegramBotId: "ptest",
      }),
    ],
  };
}

function teamConfigWithRobot(artifactsRoot: string): OrchestratorConfig {
  const base = teamConfig(artifactsRoot);
  return {
    ...base,
    telegram: {
      ...base.telegram,
      bots: [
        ...(base.telegram.bots ?? []),
        {
          botId: "robot_test",
          botToken: "robot-test-token",
          botTokenEnv: "TELEGRAM_ROBOT_TEST_BOT_TOKEN",
          roleIds: ["robot_test"],
          username: "sys_robot_test_bot",
        },
      ],
    },
    roles: [
      ...base.roles,
      testRole({
        roleId: "robot_test",
        displayName: "Flow Test Engineer",
        runtime: "codex",
        triggers: ["@robot_test", "E2E"],
        workspace: "D:/work/ai/flow-test",
        systemPrompt: "Validate full Telegram orchestration flows.",
        telegramBotId: "robot_test",
      }),
    ],
  };
}

function message(text: string, sourceBotId?: string): StandardMessage {
  return {
    sourceBotId,
    updateId: Math.floor(Math.random() * 1_000_000),
    chatId: 100,
    userId: 200,
    messageId: 300,
    text,
    raw: { update_id: 1 },
  };
}

describe("team workflow", () => {
  it("chains frontend self-check to ptest QA task", async () => {
    const artifactsRoot = createTempArtifactsRoot();
    const storage = createStorage(":memory:");
    const executor: RoleExecutor = {
      runtime: "codex",
      run: vi
        .fn()
        .mockResolvedValueOnce({
          text: ["# Product Plan", "", "## Handoff", "assignee: frontend"].join("\n"),
          runtime: "codex",
        } satisfies RoleRunResult)
        .mockResolvedValueOnce({
          text: [
            "# Implementation Plan",
            "",
            "## Self-check",
            "lint/test ok",
            "Self-check: PASS",
          ].join("\n"),
          runtime: "codex",
        } satisfies RoleRunResult)
        .mockResolvedValueOnce({
          text: ["# Test Report", "", "Verdict: PASS"].join("\n"),
          runtime: "codex",
        } satisfies RoleRunResult)
        .mockResolvedValueOnce({
          text: "# Project Acceptance\n\nVerdict: PASS",
          runtime: "codex",
        } satisfies RoleRunResult),
    };

    const app = createOrchestratorApp(teamConfig(artifactsRoot), {
      storage,
      executor,
      telegram: { start: vi.fn(), stop: vi.fn(), reply: vi.fn() },
    });

    await app.handleMessage(message("#需求 team flow"));

    const tasks = storage.listTasks();
    expect(tasks.map((t) => t.roleId)).toEqual(["pm", "frontend", "ptest", "project"]);
    expect(tasks[1].stage).toBe("ready_for_qa");
    expect(tasks[2].stage).toBe("qa_passed");
    expect(tasks[3].stage).toBe("done");
    expect(executor.run).toHaveBeenCalledTimes(4);

    storage.close();
    rmSync(artifactsRoot, { recursive: true, force: true });
  });

  it("internally hands robot_test addressed bot messages to product for smoke flow demands", async () => {
    const artifactsRoot = createTempArtifactsRoot();
    const storage = createStorage(":memory:");
    const executor: RoleExecutor = {
      runtime: "codex",
      run: vi
        .fn()
        .mockResolvedValueOnce({
          text: "# Product Plan\n\n## Handoff\nassignee: frontend",
          runtime: "codex",
        } satisfies RoleRunResult)
        .mockResolvedValueOnce({
          text: "# Implementation Plan\n\nSelf-check: PASS",
          runtime: "codex",
        } satisfies RoleRunResult)
        .mockResolvedValueOnce({
          text: "# Test Report\n\nVerdict: PASS",
          runtime: "codex",
        } satisfies RoleRunResult)
        .mockResolvedValueOnce({
          text: "# Project Acceptance\n\nVerdict: PASS",
          runtime: "codex",
        } satisfies RoleRunResult),
    };
    const reply = vi.fn().mockResolvedValue(undefined);
    const app = createOrchestratorApp(teamConfigWithRobot(artifactsRoot), {
      storage,
      executor,
      telegram: { start: vi.fn(), stop: vi.fn(), reply },
    });

    await app.handleMessage(message("@sys_product_bot #需求 FLOW_SMOKE robot starts PM handoff", "robot_test"));

    const tasks = storage.listTasks();
    expect(tasks.map((t) => t.roleId)).toEqual(["pm", "frontend", "ptest", "project"]);
    expect(tasks.some((t) => t.status === "skipped")).toBe(false);
    expect(executor.run).toHaveBeenCalledTimes(4);
    expect(reply.mock.calls.some((call) => String(call[1]).includes("Internal handoff to @sys_product_bot"))).toBe(true);
    expect(storage.listTelegramUpdates({ chatId: 100, limit: 10 }).map((update) => update.sourceBotId)).toEqual([
      "robot_test",
      "product",
    ]);

    storage.close();
    rmSync(artifactsRoot, { recursive: true, force: true });
  });

  it("internally hands robot_test addressed bot messages to project commands", async () => {
    const artifactsRoot = createTempArtifactsRoot();
    const storage = createStorage(":memory:");
    const config = teamConfigWithRobot(artifactsRoot);
    config.projects.items = [
      {
        projectId: "frontend-app",
        name: "Frontend App",
        workspaces: {
          frontend: "D:/work/ai/frontend-app",
          pm: "D:/work/ai/projects/frontend-app/product",
          ptest: "D:/work/ai/projects/frontend-app/qa",
          project: "D:/work/ai/projects/frontend-app/orchestration",
          robot_test: "D:/work/ai/projects/frontend-app/flow-test",
        },
      },
    ];
    const app = createOrchestratorApp(config, {
      storage,
      executor: { run: vi.fn() },
      telegram: { start: vi.fn(), stop: vi.fn(), reply: vi.fn() },
    });

    await app.handleMessage(message("@sys_project_bot /project set frontend-app", "robot_test"));

    expect(storage.getConversationProject(100, undefined)).toBe("frontend-app");
    expect(storage.listTelegramUpdates({ chatId: 100, limit: 10 }).map((update) => update.sourceBotId)).toEqual([
      "robot_test",
      "project",
    ]);

    storage.close();
    rmSync(artifactsRoot, { recursive: true, force: true });
  });

  it("hands QA PASS to project acceptance", async () => {
    const artifactsRoot = createTempArtifactsRoot();
    const storage = createStorage(":memory:");
    const executor: RoleExecutor = {
      runtime: "codex",
      run: vi
        .fn()
        .mockResolvedValueOnce({
          text: "# Product Plan\n\n## Handoff\nassignee: frontend",
          runtime: "codex",
        } satisfies RoleRunResult)
        .mockResolvedValueOnce({
          text: "# Implementation Plan\n\nSelf-check: PASS",
          runtime: "codex",
        } satisfies RoleRunResult)
        .mockResolvedValueOnce({
          text: "# Test Report\n\nVerdict: PASS",
          runtime: "codex",
        } satisfies RoleRunResult)
        .mockResolvedValueOnce({
          text: "# Project Acceptance\n\nVerdict: PASS",
          runtime: "codex",
        } satisfies RoleRunResult),
    };

    const app = createOrchestratorApp(teamConfig(artifactsRoot), {
      storage,
      executor,
      telegram: { start: vi.fn(), stop: vi.fn(), reply: vi.fn() },
    });

    await app.handleMessage(message("#需求 project acceptance flow"));

    const tasks = storage.listTasks();
    expect(tasks.map((t) => t.roleId)).toEqual(["pm", "frontend", "ptest", "project"]);
    expect(tasks[3]).toMatchObject({ roleId: "project", stage: "done", status: "succeeded" });
    expect(executor.run).toHaveBeenCalledTimes(4);

    storage.close();
    rmSync(artifactsRoot, { recursive: true, force: true });
  });

  it("routes project acceptance failures back to product and repeats development QA", async () => {
    const artifactsRoot = createTempArtifactsRoot();
    const storage = createStorage(":memory:");
    const executor: RoleExecutor = {
      runtime: "codex",
      run: vi
        .fn()
        .mockResolvedValueOnce({
          text: "# Product Plan\n\n## Handoff\nassignee: frontend",
          runtime: "codex",
        } satisfies RoleRunResult)
        .mockResolvedValueOnce({
          text: "# Implementation Plan\n\nSelf-check: PASS",
          runtime: "codex",
        } satisfies RoleRunResult)
        .mockResolvedValueOnce({
          text: "# Test Report\n\nVerdict: PASS",
          runtime: "codex",
        } satisfies RoleRunResult)
        .mockResolvedValueOnce({
          text: "# Project Acceptance\n\nVerdict: FAIL\nReject: pm\nReason: scope mismatch",
          runtime: "codex",
        } satisfies RoleRunResult)
        .mockResolvedValueOnce({
          text: "# Product Plan\n\n## Handoff\nassignee: frontend\n\nUpdated scope",
          runtime: "codex",
        } satisfies RoleRunResult)
        .mockResolvedValueOnce({
          text: "# Implementation Plan\n\nSelf-check: PASS\n\nUpdated implementation",
          runtime: "codex",
        } satisfies RoleRunResult)
        .mockResolvedValueOnce({
          text: "# Test Report\n\nVerdict: PASS",
          runtime: "codex",
        } satisfies RoleRunResult)
        .mockResolvedValueOnce({
          text: "# Project Acceptance\n\nVerdict: PASS",
          runtime: "codex",
        } satisfies RoleRunResult),
    };

    const app = createOrchestratorApp(teamConfig(artifactsRoot), {
      storage,
      executor,
      telegram: { start: vi.fn(), stop: vi.fn(), reply: vi.fn() },
    });

    await app.handleMessage(message("#需求 project reject loop"));

    const tasks = storage.listTasks();
    expect(tasks.map((t) => t.roleId)).toEqual(["pm", "frontend", "ptest", "project", "pm", "frontend", "ptest", "project"]);
    expect(tasks[3]).toMatchObject({ roleId: "project", stage: "rejected_to_pm", status: "failed" });
    expect(tasks[4].text).toContain("Project Acceptance Reject Summary");
    expect(tasks[7]).toMatchObject({ roleId: "project", stage: "done", status: "succeeded" });
    expect(executor.run).toHaveBeenCalledTimes(8);

    storage.close();
    rmSync(artifactsRoot, { recursive: true, force: true });
  });

  it("structures QA reject handoff and acknowledges frontend rework clearly", async () => {
    const artifactsRoot = createTempArtifactsRoot();
    const storage = createStorage(":memory:");
    const executor: RoleExecutor = {
      runtime: "codex",
      run: vi
        .fn()
        .mockResolvedValueOnce({
          text: "# Product Plan\n\n## Handoff\nassignee: frontend",
          runtime: "codex",
        } satisfies RoleRunResult)
        .mockResolvedValueOnce({
          text: "# Implementation Plan\n\nSelf-check: PASS",
          runtime: "codex",
        } satisfies RoleRunResult)
        .mockResolvedValueOnce({
          text: [
            "# Test Report",
            "",
            "Verdict: FAIL",
            "Reject: frontend",
            "Reason: ** Product Plan **本轮补齐项** 仍未实现（BUG-001 ~ BUG-004 未修复），不符合 Acceptance Criteria",
            "",
            "## Failed Items",
            "- BUG-001 登录失败",
            "- BUG-002 路由错误",
            "- BUG-003 文案缺失",
            "- BUG-004 测试未补",
          ].join("\n"),
          runtime: "codex",
        } satisfies RoleRunResult)
        .mockResolvedValueOnce({
          text: "# Implementation Plan\n\nSelf-check: PASS",
          runtime: "codex",
        } satisfies RoleRunResult)
        .mockResolvedValueOnce({
          text: "# Test Report\n\nVerdict: PASS",
          runtime: "codex",
        } satisfies RoleRunResult)
        .mockResolvedValueOnce({
          text: "# Project Acceptance\n\nVerdict: PASS",
          runtime: "codex",
        } satisfies RoleRunResult),
    };
    const reply = vi.fn().mockResolvedValue(undefined);
    const app = createOrchestratorApp(teamConfig(artifactsRoot), {
      storage,
      executor,
      telegram: { start: vi.fn(), stop: vi.fn(), reply },
    });

    await app.handleMessage(message("#需求 team flow reject"));

    const tasks = storage.listTasks();
    expect(tasks.map((t) => t.roleId)).toEqual(["pm", "frontend", "ptest", "frontend", "ptest", "project"]);
    const reworkTask = tasks[3];
    expect(reworkTask.parentTaskId).toBe(tasks[2].id);
    expect(reworkTask.text).toContain("QA Reject Summary");
    expect(reworkTask.text).toContain("BUG-001 登录失败");
    expect(reworkTask.text).toContain("BUG-004 测试未补");
    expect(reworkTask.text).toContain("Required response");
    const reworkAck = reply.mock.calls.find((call) => String(call[1]).includes(`taskId: ${reworkTask.id.slice(-4)}`));
    expect(String(reworkAck?.[1])).toContain("收到，正在处理验收问题");
    expect(String(reworkAck?.[1])).toContain("BUG-001 ~ BUG-004");
    expect(String(reworkAck?.[1])).not.toContain(reworkTask.id);

    storage.close();
    rmSync(artifactsRoot, { recursive: true, force: true });
  });

  it("blocks QA when self-check fails", async () => {
    const artifactsRoot = createTempArtifactsRoot();
    const storage = createStorage(":memory:");
    const executor: RoleExecutor = {
      runtime: "codex",
      run: vi
        .fn()
        .mockResolvedValueOnce({
          text: "# Product Plan\n\n## Handoff\nassignee: frontend",
          runtime: "codex",
        })
        .mockResolvedValueOnce({
          text: "# Implementation Plan\n\nSelf-check: FAIL",
          runtime: "codex",
        }),
    };
    const app = createOrchestratorApp(teamConfig(artifactsRoot), {
      storage,
      executor,
      telegram: { start: vi.fn(), stop: vi.fn(), reply: vi.fn() },
    });

    await app.handleMessage(message("#需求 self check fail"));

    expect(storage.listTasks().map((t) => [t.roleId, t.stage, t.status])).toEqual([
      ["pm", "ready_for_frontend", "succeeded"],
      ["frontend", "frontend_self_check", "failed"],
    ]);
    expect(executor.run).toHaveBeenCalledTimes(2);

    storage.close();
    rmSync(artifactsRoot, { recursive: true, force: true });
  });

  it("allows project bot to dispatch tasks", async () => {
    const artifactsRoot = createTempArtifactsRoot();
    const storage = createStorage(":memory:");
    const executor: RoleExecutor = {
      runtime: "codex",
      run: vi.fn().mockResolvedValue({ text: "done", runtime: "codex" }),
    };
    const reply = vi.fn().mockResolvedValue(undefined);
    const app = createOrchestratorApp(teamConfig(artifactsRoot), {
      storage,
      executor,
      telegram: { start: vi.fn(), stop: vi.fn(), reply },
    });

    await app.handleMessage(message("/dispatch frontend fix login", "project"));

    expect(storage.listTasks().map((t) => t.roleId)).toEqual(["frontend"]);
    expect(executor.run).toHaveBeenCalledTimes(1);

    storage.close();
    rmSync(artifactsRoot, { recursive: true, force: true });
  });

  it("rejects dispatch from non-admin bot", async () => {
    const artifactsRoot = createTempArtifactsRoot();
    const storage = createStorage(":memory:");
    const executor: RoleExecutor = {
      runtime: "codex",
      run: vi.fn(),
    };
    const reply = vi.fn().mockResolvedValue(undefined);
    const app = createOrchestratorApp(teamConfig(artifactsRoot), {
      storage,
      executor,
      telegram: { start: vi.fn(), stop: vi.fn(), reply },
    });

    await app.handleMessage(message("/dispatch frontend noop", "frontend"));

    expect(storage.listTasks()).toHaveLength(0);
    expect(reply).toHaveBeenCalledWith(100, expect.stringContaining("仅项目总指挥"), expect.anything());

    storage.close();
    rmSync(artifactsRoot, { recursive: true, force: true });
  });

  // --- robot_test 驱动的整体功能性测试（对应 docs/FLOW_TEST_GOALS.md 第 7 节） ---

  it("internally hands robot_test smoke flow to product and blocks QA on self-check fail", async () => {
    const artifactsRoot = createTempArtifactsRoot();
    const storage = createStorage(":memory:");
    const executor: RoleExecutor = {
      runtime: "codex",
      run: vi
        .fn()
        .mockResolvedValueOnce({ text: "# Product Plan\n\n## Handoff\nassignee: frontend", runtime: "codex" })
        .mockResolvedValueOnce({ text: "# Implementation Plan\n\nSelf-check: FAIL", runtime: "codex" }),
    };
    const reply = vi.fn().mockResolvedValue(undefined);
    const app = createOrchestratorApp(teamConfigWithRobot(artifactsRoot), {
      storage,
      executor,
      telegram: { start: vi.fn(), stop: vi.fn(), reply },
    });

    await app.handleMessage(message("@sys_product_bot #需求 robot test self check fail", "robot_test"));

    const tasks = storage.listTasks();
    expect(tasks.map((t) => [t.roleId, t.stage, t.status])).toEqual([
      ["pm", "ready_for_frontend", "succeeded"],
      ["frontend", "frontend_self_check", "failed"],
    ]);
    expect(executor.run).toHaveBeenCalledTimes(2);
    expect(reply.mock.calls.some((call) => String(call[1]).includes("Internal handoff to @sys_product_bot"))).toBe(true);
    expect(storage.listTelegramUpdates({ chatId: 100, limit: 10 }).map((update) => update.sourceBotId)).toEqual([
      "robot_test",
      "product",
    ]);

    storage.close();
    rmSync(artifactsRoot, { recursive: true, force: true });
  });

  it("internally hands robot_test smoke flow to product and recovers from QA reject to frontend", async () => {
    const artifactsRoot = createTempArtifactsRoot();
    const storage = createStorage(":memory:");
    const executor: RoleExecutor = {
      runtime: "codex",
      run: vi
        .fn()
        .mockResolvedValueOnce({ text: "# Product Plan\n\n## Handoff\nassignee: frontend", runtime: "codex" })
        .mockResolvedValueOnce({ text: "# Implementation Plan\n\nSelf-check: PASS", runtime: "codex" })
        .mockResolvedValueOnce({
          text: ["# Test Report", "", "Verdict: FAIL", "Reject: frontend", "Reason: BUG-001 登录失败"].join("\n"),
          runtime: "codex",
        })
        .mockResolvedValueOnce({ text: "# Implementation Plan\n\nSelf-check: PASS", runtime: "codex" })
        .mockResolvedValueOnce({ text: "# Test Report\n\nVerdict: PASS", runtime: "codex" })
        .mockResolvedValueOnce({ text: "# Project Acceptance\n\nVerdict: PASS", runtime: "codex" }),
    };
    const reply = vi.fn().mockResolvedValue(undefined);
    const app = createOrchestratorApp(teamConfigWithRobot(artifactsRoot), {
      storage,
      executor,
      telegram: { start: vi.fn(), stop: vi.fn(), reply },
    });

    await app.handleMessage(message("@sys_product_bot #需求 robot test qa reject loop", "robot_test"));

    const tasks = storage.listTasks();
    expect(tasks.map((t) => t.roleId)).toEqual(["pm", "frontend", "ptest", "frontend", "ptest", "project"]);
    expect(tasks[2]).toMatchObject({ roleId: "ptest", stage: "rejected_to_dev", status: "failed" });
    expect(tasks[3].parentTaskId).toBe(tasks[2].id);
    expect(tasks[3].text).toContain("QA Reject Summary");
    expect(tasks[5]).toMatchObject({ roleId: "project", stage: "done", status: "succeeded" });
    expect(executor.run).toHaveBeenCalledTimes(6);
    expect(storage.listTelegramUpdates({ chatId: 100, limit: 10 }).map((update) => update.sourceBotId)).toEqual([
      "robot_test",
      "product",
    ]);

    storage.close();
    rmSync(artifactsRoot, { recursive: true, force: true });
  });

  it("internally hands robot_test smoke flow to product and recovers from project reject to pm", async () => {
    const artifactsRoot = createTempArtifactsRoot();
    const storage = createStorage(":memory:");
    const executor: RoleExecutor = {
      runtime: "codex",
      run: vi
        .fn()
        .mockResolvedValueOnce({ text: "# Product Plan\n\n## Handoff\nassignee: frontend", runtime: "codex" })
        .mockResolvedValueOnce({ text: "# Implementation Plan\n\nSelf-check: PASS", runtime: "codex" })
        .mockResolvedValueOnce({ text: "# Test Report\n\nVerdict: PASS", runtime: "codex" })
        .mockResolvedValueOnce({
          text: "# Project Acceptance\n\nVerdict: FAIL\nReject: pm\nReason: scope mismatch",
          runtime: "codex",
        })
        .mockResolvedValueOnce({ text: "# Product Plan\n\n## Handoff\nassignee: frontend\n\nUpdated scope", runtime: "codex" })
        .mockResolvedValueOnce({ text: "# Implementation Plan\n\nSelf-check: PASS", runtime: "codex" })
        .mockResolvedValueOnce({ text: "# Test Report\n\nVerdict: PASS", runtime: "codex" })
        .mockResolvedValueOnce({ text: "# Project Acceptance\n\nVerdict: PASS", runtime: "codex" }),
    };
    const reply = vi.fn().mockResolvedValue(undefined);
    const app = createOrchestratorApp(teamConfigWithRobot(artifactsRoot), {
      storage,
      executor,
      telegram: { start: vi.fn(), stop: vi.fn(), reply },
    });

    await app.handleMessage(message("@sys_product_bot #需求 robot test project reject loop", "robot_test"));

    const tasks = storage.listTasks();
    expect(tasks.map((t) => t.roleId)).toEqual(["pm", "frontend", "ptest", "project", "pm", "frontend", "ptest", "project"]);
    expect(tasks[3]).toMatchObject({ roleId: "project", stage: "rejected_to_pm", status: "failed" });
    expect(tasks[4].text).toContain("Project Acceptance Reject Summary");
    expect(tasks[7]).toMatchObject({ roleId: "project", stage: "done", status: "succeeded" });
    expect(executor.run).toHaveBeenCalledTimes(8);
    expect(storage.listTelegramUpdates({ chatId: 100, limit: 10 }).map((update) => update.sourceBotId)).toEqual([
      "robot_test",
      "product",
    ]);

    storage.close();
    rmSync(artifactsRoot, { recursive: true, force: true });
  });

  it("internally hands robot_test /progress request to project bot and reports global progress", async () => {
    const artifactsRoot = createTempArtifactsRoot();
    const storage = createStorage(":memory:");
    const executor: RoleExecutor = {
      runtime: "codex",
      run: vi.fn(),
    };
    const reply = vi.fn().mockResolvedValue(undefined);
    const app = createOrchestratorApp(teamConfigWithRobot(artifactsRoot), {
      storage,
      executor,
      telegram: { start: vi.fn(), stop: vi.fn(), reply },
    });

    // robot_test 直接向项目总指挥查询全局进度（空状态）
    await app.handleMessage(message("@sys_project_bot /progress", "robot_test"));

    // /progress 仅查询，不应创建任务
    expect(storage.listTasks()).toHaveLength(0);
    expect(executor.run).not.toHaveBeenCalled();
    expect(reply.mock.calls.some((call) => String(call[1]).includes("Internal handoff to @sys_project_bot"))).toBe(true);
    const progressReply = reply.mock.calls.find((call) => String(call[1]).startsWith("项目进度"));
    expect(progressReply).toBeTruthy();
    expect(String(progressReply?.[1])).toContain("产品经理");
    expect(storage.listTelegramUpdates({ chatId: 100, limit: 10 }).map((update) => update.sourceBotId)).toEqual([
      "robot_test",
      "project",
    ]);

    storage.close();
    rmSync(artifactsRoot, { recursive: true, force: true });
  });

  it("internally hands robot_test /tasks request to project bot and lists tasks", async () => {
    const artifactsRoot = createTempArtifactsRoot();
    const storage = createStorage(":memory:");
    const executor: RoleExecutor = {
      runtime: "codex",
      run: vi.fn(),
    };
    const reply = vi.fn().mockResolvedValue(undefined);
    const app = createOrchestratorApp(teamConfigWithRobot(artifactsRoot), {
      storage,
      executor,
      telegram: { start: vi.fn(), stop: vi.fn(), reply },
    });

    // robot_test 直接向项目总指挥查询任务列表（空状态）
    await app.handleMessage(message("@sys_project_bot /tasks", "robot_test"));

    expect(storage.listTasks()).toHaveLength(0);
    expect(executor.run).not.toHaveBeenCalled();
    const tasksReply = reply.mock.calls.find((call) => String(call[1]).startsWith("任务列表"));
    expect(tasksReply).toBeTruthy();
    expect(String(tasksReply?.[1])).toContain("当前没有可展示的有效任务");
    expect(storage.listTelegramUpdates({ chatId: 100, limit: 10 }).map((update) => update.sourceBotId)).toEqual([
      "robot_test",
      "project",
    ]);

    storage.close();
    rmSync(artifactsRoot, { recursive: true, force: true });
  });

  it("internally hands robot_test /dispatch command to project bot and dispatches a role task", async () => {
    const artifactsRoot = createTempArtifactsRoot();
    const storage = createStorage(":memory:");
    const executor: RoleExecutor = {
      runtime: "codex",
      run: vi.fn().mockResolvedValue({ text: "done", runtime: "codex" }),
    };
    const reply = vi.fn().mockResolvedValue(undefined);
    const app = createOrchestratorApp(teamConfigWithRobot(artifactsRoot), {
      storage,
      executor,
      telegram: { start: vi.fn(), stop: vi.fn(), reply },
    });

    await app.handleMessage(message("@sys_project_bot /dispatch frontend fix login", "robot_test"));

    const tasks = storage.listTasks();
    expect(tasks.map((t) => t.roleId)).toEqual(["frontend"]);
    expect(tasks[0].text).toBe("fix login");
    expect(executor.run).toHaveBeenCalledTimes(1);
    expect(reply.mock.calls.some((call) => String(call[1]).includes("Internal handoff to @sys_project_bot"))).toBe(true);
    expect(reply.mock.calls.some((call) => String(call[1]).includes("项目总指挥已下达任务"))).toBe(true);
    expect(storage.listTelegramUpdates({ chatId: 100, limit: 10 }).map((update) => update.sourceBotId)).toEqual([
      "robot_test",
      "project",
    ]);

    storage.close();
    rmSync(artifactsRoot, { recursive: true, force: true });
  });
});
