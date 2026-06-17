import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it, vi } from "vitest";
import { createOrchestratorApp } from "../src/app/index.js";
import { createStorage } from "../src/storage/index.js";
import type { CodexExecutor } from "../src/codex/index.js";
import type { OrchestratorConfig, RoleRunResult, StandardMessage } from "../src/types.js";
import { testCursorConfig, testRole, testSkillsConfig } from "./helpers.js";

function createTempArtifactsRoot(): string {
  const root = join(tmpdir(), `tg-codex-artifacts-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  mkdirSync(root, { recursive: true });
  return root;
}

function config(artifactsRoot: string): OrchestratorConfig {
  return {
    telegram: {
      botToken: "token",
      botTokenEnv: "TELEGRAM_BOT_TOKEN",
      defaultBotId: "product",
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
        triggers: ["@pm", "#需求", "PRD", "产品设计", "规划"],
        workspace: "D:/work/ai/product-plans",
        systemPrompt: "你是产品经理。",
      }),
      testRole({
        roleId: "frontend",
        displayName: "前端工程师",
        triggers: ["@frontend", "#前端", "UI", "页面"],
        workspace: "D:/work/ai/frontend-app",
        systemPrompt: "你是前端工程师。",
      }),
    ],
  };
}

function message(text: string): StandardMessage {
  return {
    updateId: Math.floor(Math.random() * 1_000_000),
    chatId: 100,
    userId: 200,
    messageId: 300,
    text,
    raw: { update_id: 1 },
  };
}

describe("product-first workflow", () => {
  it("routes a demand message through PM planning before creating a frontend child task", async () => {
    const artifactsRoot = createTempArtifactsRoot();
    const storage = createStorage(":memory:");
    const codex: CodexExecutor = {
      run: vi
        .fn()
        .mockResolvedValueOnce({
          text: [
            "# Product Plan: Login polish",
            "",
            "## Goal",
            "Improve the login experience.",
            "",
            "## Handoff",
            "assignee: frontend",
            "priority: normal",
          ].join("\n"),
          runtime: "codex",
        })
        .mockResolvedValueOnce({
          text: [
            "# Frontend Implementation Plan: Login polish",
            "",
            "## Source Product Plan",
            "Linked product plan.",
            "",
            "## Implementation Steps",
            "Update the login button.",
            "",
            "## Self-check",
            "Self-check: PASS",
          ].join("\n"),
          runtime: "codex",
        }),
    };
    const reply = vi.fn().mockResolvedValue(undefined);

    const app = createOrchestratorApp(config(artifactsRoot), {
      storage,
      codex,
      telegram: { start: vi.fn(), stop: vi.fn(), reply },
    });

    await app.handleMessage(message("#需求 improve login experience"));

    const tasks = storage.listTasks();
    expect(tasks.map((task) => [task.roleId, task.stage, task.parentTaskId])).toEqual([
      ["pm", "ready_for_frontend", undefined],
      ["frontend", "done", tasks[0].id],
    ]);
    expect(storage.listArtifacts().map((artifact) => artifact.type)).toEqual([
      "product_plan",
      "implementation_plan",
    ]);
    const productPlan = storage.listArtifacts()[0];
    expect(productPlan.gitUrl).toContain("product-plans");
    expect(codex.run).toHaveBeenCalledTimes(2);
    expect(codex.run).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ roleId: "frontend" }),
      expect.objectContaining({
        text: expect.stringContaining(productPlan.gitUrl!),
      }),
      expect.anything(),
    );
    expect(reply).toHaveBeenCalledWith(
      100,
      expect.stringContaining("已收到任务"),
      expect.objectContaining({ replyToMessageId: 300 }),
    );
    expect(reply).toHaveBeenCalledWith(
      100,
      expect.not.stringContaining("Git:"),
      expect.objectContaining({
        replyToMessageId: 300,
        document: expect.objectContaining({ path: productPlan.path }),
      }),
    );
    const productPlanReply = reply.mock.calls.find((call) => String(call[1]).includes("Product Plan created."))?.[1];
    expect(productPlanReply).toContain("@sys_web_bot");
    expect(productPlanReply).toContain("制定开发计划并实施");

    storage.close();
    rmSync(artifactsRoot, { recursive: true, force: true });
  });

  it("routes product slash commands addressed to the product bot through PM planning", async () => {
    const artifactsRoot = createTempArtifactsRoot();
    const storage = createStorage(":memory:");
    const codex: CodexExecutor = {
      run: vi
        .fn()
        .mockResolvedValueOnce({
          text: [
            "# Product Plan: Profile page",
            "",
            "## Goal",
            "Create a profile page.",
            "",
            "## Handoff",
            "assignee: frontend",
          ].join("\n"),
          runtime: "codex",
        })
        .mockResolvedValueOnce({ text: "# Frontend Implementation Plan: Profile page", runtime: "codex" }),
    };
    const app = createOrchestratorApp(config(artifactsRoot), {
      storage,
      codex,
      telegram: { start: vi.fn(), stop: vi.fn(), reply: vi.fn() },
    });

    await app.handleMessage(message("/demand@sys_product_bot 做一个个人介绍页面"));

    expect(storage.listTasks().map((task) => task.roleId)).toEqual(["pm", "frontend"]);
    expect(codex.run).toHaveBeenCalledTimes(2);

    storage.close();
    rmSync(artifactsRoot, { recursive: true, force: true });
  });

  it("allows direct frontend execution only when --direct is present", async () => {
    const artifactsRoot = createTempArtifactsRoot();
    const storage = createStorage(":memory:");
    const codex: CodexExecutor = {
      run: vi.fn().mockResolvedValue({ text: "直接完成", runtime: "codex" }),
    };
    const app = createOrchestratorApp(config(artifactsRoot), {
      storage,
      codex,
      telegram: { start: vi.fn(), stop: vi.fn(), reply: vi.fn() },
    });

    await app.handleMessage(message("@frontend --direct fix button color"));

    expect(storage.listTasks().map((task) => [task.roleId, task.stage])).toEqual([
      ["frontend", "done"],
    ]);
    expect(codex.run).toHaveBeenCalledTimes(1);

    storage.close();
    rmSync(artifactsRoot, { recursive: true, force: true });
  });

  it("keeps messages addressed to the frontend bot on the frontend role and blocks without a product plan", async () => {
    const artifactsRoot = createTempArtifactsRoot();
    const storage = createStorage(":memory:");
    const codex: CodexExecutor = {
      run: vi.fn().mockResolvedValue({
        text: [
          "# Frontend Implementation Plan: EV website",
          "",
          "## Implementation Steps",
          "Build from the product plan.",
        ].join("\n"),
        runtime: "codex",
      }),
    };
    const reply = vi.fn().mockResolvedValue(undefined);
    const app = createOrchestratorApp(config(artifactsRoot), {
      storage,
      codex,
      telegram: { start: vi.fn(), stop: vi.fn(), reply },
    });

    await app.handleMessage({
      ...message("@sys_web_bot 根据上面的产品手册制定开发计划"),
      sourceBotId: "frontend",
    });

    expect(storage.listTasks().map((task) => task.roleId)).toEqual(["frontend"]);
    expect(storage.listTasks()[0]).toMatchObject({ stage: "blocked", status: "blocked" });
    expect(codex.run).not.toHaveBeenCalled();
    expect(reply.mock.calls[0][1]).toContain("前端");

    storage.close();
    rmSync(artifactsRoot, { recursive: true, force: true });
  });

  it("routes @frontend directly and blocks when a product plan is required but missing", async () => {
    const artifactsRoot = createTempArtifactsRoot();
    const storage = createStorage(":memory:");
    const codex: CodexExecutor = { run: vi.fn() };
    const app = createOrchestratorApp(config(artifactsRoot), {
      storage,
      codex,
      telegram: { start: vi.fn(), stop: vi.fn(), reply: vi.fn() },
    });

    await app.handleMessage(message("@frontend adjust home information architecture"));

    expect(storage.listTasks().map((task) => [task.roleId, task.stage, task.status])).toEqual([
      ["frontend", "blocked", "blocked"],
    ]);
    expect(codex.run).not.toHaveBeenCalled();

    storage.close();
    rmSync(artifactsRoot, { recursive: true, force: true });
  });

  it("acks product tasks before asynchronous planning completes", async () => {
    const artifactsRoot = createTempArtifactsRoot();
    const storage = createStorage(":memory:");
    let release!: () => void;
    let handlePromise!: Promise<void>;
    const reply = vi.fn().mockResolvedValue(undefined);
    const planningStarted = new Promise<void>((resolve) => {
      const codex: CodexExecutor = {
        run: vi.fn(
          () =>
            new Promise<RoleRunResult>((innerResolve) => {
              resolve();
              release = () => innerResolve({ text: "# Product Plan: Slow\n\n## Goal\nSlow planning.", runtime: "codex" });
            }),
        ),
      };
      const app = createOrchestratorApp(config(artifactsRoot), {
        storage,
        codex,
        telegram: { start: vi.fn(), stop: vi.fn(), reply },
      });

      handlePromise = app.handleMessage(message("slow planning"));
    });

    await planningStarted;
    // The handler must acknowledge the task while Codex is still running.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(reply).toHaveBeenCalledWith(
      100,
      expect.stringContaining("已收到任务"),
      expect.objectContaining({ replyToMessageId: 300 }),
    );
    release();
    await handlePromise;

    storage.close();
    rmSync(artifactsRoot, { recursive: true, force: true });
  });
});
