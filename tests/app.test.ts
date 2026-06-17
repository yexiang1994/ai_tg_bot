import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { createOrchestratorApp } from "../src/app/index.js";
import { createStorage } from "../src/storage/index.js";
import type { CodexExecutor } from "../src/codex/index.js";
import type { RoleExecutorRegistry } from "../src/executors/types.js";
import type { OrchestratorConfig, StandardMessage } from "../src/types.js";
import { testCursorConfig, testRole, testSkillsConfig } from "./helpers.js";

function config(): OrchestratorConfig {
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
      allowedChatIds: [100],
      allowedUserIds: [],
    },
    storage: { sqlitePath: ":memory:" },
    codex: { defaultModel: null, maxConcurrentWorkspaces: 1 },
    cursor: testCursorConfig,
    skills: testSkillsConfig,
    artifacts: {
      root: "D:/work/ai/tg-codex-orchestrator/data/artifacts",
      productPlansDir: "product-plans",
      implementationPlansDir: "implementation-plans",
      testPlansDir: "test-plans",
      testReportsDir: "test-reports",
    },
    projects: {
      root: join(tmpdir(), "tg-codex-projects"),
      defaultProjectId: null,
      allowCreateFromTelegram: true,
      items: [
        {
          projectId: "resume",
          name: "Resume",
          workspaces: {
            frontend: "D:/work/ai/resume-interface",
          },
        },
      ],
    },
    roles: [
      testRole({
        roleId: "pm",
        displayName: "产品经理",
        triggers: ["@pm"],
        workspace: "D:/product",
        systemPrompt: "负责需求澄清、产品设计、前后端规划和计划交付。",
      }),
      testRole({
        roleId: "frontend",
        displayName: "前端工程师",
        triggers: ["@frontend"],
        workspace: "D:/repo",
        systemPrompt: "frontend",
        telegramBotId: "frontend",
      }),
    ],
  };
}

function message(overrides: Partial<StandardMessage> = {}): StandardMessage {
  return {
    updateId: 1,
    chatId: 100,
    userId: 200,
    messageId: 300,
    text: "@frontend 修复按钮",
    raw: { update_id: 1 },
    ...overrides,
  };
}

describe("createOrchestratorApp", () => {
  it("keeps fresh running tasks active when the app is created", () => {
    const storage = createStorage(":memory:");
    const running = storage.createTask({
      updateId: 1,
      roleId: "project",
      workspace: "D:/repo",
      chatId: 100,
      userId: 200,
      messageId: 300,
      text: "stale task",
    });
    storage.updateTaskStatus(running.id, "running");

    createOrchestratorApp(config(), {
      storage,
      codex: { run: vi.fn() },
      telegram: { start: vi.fn(), stop: vi.fn(), reply: vi.fn() },
    });

    expect(storage.getTask(running.id)).toMatchObject({
      status: "running",
      stage: "intake",
    });
    storage.close();
  });

  it("notifies Telegram about stale recovered interrupted tasks on startup", async () => {
    const dir = join(tmpdir(), `tg-codex-recovery-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    const sqlitePath = join(dir, "orchestrator.sqlite");
    const storage = createStorage(sqlitePath);
    const running = storage.createTask({
      updateId: 1,
      roleId: "frontend",
      workspace: "D:/repo",
      chatId: 100,
      userId: 200,
      messageId: 300,
      text: "stale task",
    });
    storage.updateTaskStatus(running.id, "running");
    const db = new Database(sqlitePath);
    db.prepare("UPDATE tasks SET updated_at = datetime('now', '-11 minutes') WHERE id = ?").run(running.id);
    db.close();
    const reply = vi.fn().mockResolvedValue(undefined);

    const app = createOrchestratorApp(config(), {
      storage,
      codex: { run: vi.fn() },
      telegram: { start: vi.fn(), stop: vi.fn(), reply },
    });

    await app.start();

    expect(reply).toHaveBeenCalledWith(
      100,
      expect.stringContaining("进程重启中断"),
      expect.objectContaining({ replyToMessageId: 300, botId: "frontend" }),
    );
    expect(storage.getTaskEvents(running.id).some((event) => event.eventType === "recovery_notified")).toBe(true);
    storage.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("starts progress monitoring even if Telegram polling startup does not resolve", async () => {
    vi.useFakeTimers();
    const storage = createStorage(":memory:");
    const reply = vi.fn().mockResolvedValue(undefined);
    const appConfig = {
      ...config(),
      monitoring: {
        enabled: true,
        scanIntervalSeconds: 1,
        notifyAfterSeconds: 1,
      },
    };
    const app = createOrchestratorApp(appConfig, {
      storage,
      codex: { run: vi.fn() },
      telegram: {
        start: vi.fn(() => new Promise<void>(() => {})),
        stop: vi.fn(),
        reply,
      },
    });
    const running = storage.createTask({
      updateId: 1,
      roleId: "frontend",
      workspace: "D:/repo",
      chatId: 100,
      userId: 200,
      messageId: 300,
      text: "slow task",
      status: "running",
      stage: "frontend_implementation",
    });
    storage.addTaskEvent(running.id, "started", { workspace: running.workspace });

    void app.start();
    await vi.advanceTimersByTimeAsync(1000);

    expect(reply).toHaveBeenCalled();
    expect(storage.getTaskEvents(running.id).some((event) => event.eventType === "progress_reported")).toBe(true);

    app.stop("test");
    storage.close();
    vi.useRealTimers();
  });

  it("fails startup when Telegram polling never becomes ready", async () => {
    vi.useFakeTimers();
    const storage = createStorage(":memory:");
    const app = createOrchestratorApp(config(), {
      storage,
      codex: { run: vi.fn() },
      telegram: {
        start: vi.fn(() => new Promise<void>(() => {})),
        stop: vi.fn(),
        reply: vi.fn(),
      },
    });

    const startupTimedOut = app.start().then(
      () => false,
      (error: unknown) => error instanceof Error && error.message.includes("Telegram startup timed out"),
    );
    await vi.advanceTimersByTimeAsync(30_000);

    await expect(Promise.race([startupTimedOut, Promise.resolve(false)])).resolves.toBe(true);
    storage.close();
    vi.useRealTimers();
  });

  it("aborts role execution when it exceeds the timeout threshold", async () => {
    vi.useFakeTimers();
    const storage = createStorage(":memory:");
    const reply = vi.fn().mockResolvedValue(undefined);
    let receivedSignal: AbortSignal | undefined;
    const executor: RoleExecutorRegistry = {
      run: vi.fn((_role, _message, options) => {
        receivedSignal = options?.signal;
        return new Promise<{ text: string; runtime: "codex" }>((resolve, reject) => {
          options?.signal?.addEventListener("abort", () => {
            reject(new Error("Cursor execution aborted"));
          });
        });
      }),
    };
    const app = createOrchestratorApp(
      {
        ...config(),
        cursor: { ...testCursorConfig, timeoutSeconds: 1 },
      },
      {
        storage,
        executor,
        telegram: { start: vi.fn(), stop: vi.fn(), reply },
      },
    );

    const handlePromise = app.handleMessage(message());
    await vi.advanceTimersByTimeAsync(0);
    expect(executor.run).toHaveBeenCalledOnce();

    await vi.advanceTimersByTimeAsync(1000);

    expect(receivedSignal?.aborted).toBe(true);
    await handlePromise;

    expect(storage.listTasks()[0]).toMatchObject({
      status: "failed",
    });
    expect(
      reply.mock.calls.some((call) =>
        String(call[1]).includes("Cursor execution aborted"),
      ),
    ).toBe(true);
    storage.close();
    vi.useRealTimers();
  });


  it("records failed Telegram replies and continues draining queued tasks", async () => {
    const storage = createStorage(":memory:");
    const reply = vi.fn(async (_chatId: number, text: string) => {
      if (text.includes("failed: first failure")) {
        throw new Error("telegram unavailable");
      }
    });
    const executor: RoleExecutorRegistry = {
      run: vi
        .fn()
        .mockRejectedValueOnce(new Error("first failure"))
        .mockResolvedValueOnce({ text: "second done", runtime: "codex" }),
    };
    const app = createOrchestratorApp(config(), {
      storage,
      executor,
      telegram: { start: vi.fn(), stop: vi.fn(), reply },
    });

    await app.handleMessage(message({ text: "@pm @frontend run both roles" }));

    const tasks = storage.listTasks();
    expect(tasks).toHaveLength(2);
    expect(tasks[0]).toMatchObject({ roleId: "pm", status: "failed", stage: "blocked" });
    expect(tasks[1]).toMatchObject({ roleId: "frontend", status: "succeeded" });
    expect(storage.getTaskEvents(tasks[0].id).some((event) => event.eventType === "telegram_reply_failed")).toBe(true);
    storage.close();
  });

  it("executes a task even when the acknowledgement reply hangs", async () => {
    const storage = createStorage(":memory:");
    const executor: RoleExecutorRegistry = {
      run: vi.fn().mockResolvedValue({ text: "done", runtime: "codex" }),
    };
    const reply = vi.fn((_chatId: number, _text: string) => {
      if (reply.mock.calls.length === 1) {
        return new Promise<void>(() => {});
      }
      return Promise.resolve();
    });
    const app = createOrchestratorApp(config(), {
      storage,
      executor,
      telegram: { start: vi.fn(), stop: vi.fn(), reply },
    });

    const handlePromise = app.handleMessage(message({ sourceBotId: "frontend", text: "@frontend --direct run" }));
    await vi.waitFor(() => expect(executor.run).toHaveBeenCalledOnce());
    await expect(handlePromise).resolves.toBeUndefined();

    expect(storage.listTasks()[0]).toMatchObject({ roleId: "frontend", status: "succeeded" });
    storage.close();
  });

  it("uses each queued task's own message context while another drain is active", async () => {
    const storage = createStorage(":memory:");
    let releasePm: (() => void) | undefined;
    const executor: RoleExecutorRegistry = {
      run: vi.fn((role, taskMessage) => {
        if (role.roleId === "pm") {
          return new Promise<{ text: string; runtime: "codex" }>((resolve) => {
            releasePm = () => resolve({ text: "pm done", runtime: "codex" });
          });
        }

        return Promise.resolve({ text: `done ${taskMessage.messageId}`, runtime: "codex" as const });
      }),
    };
    const app = createOrchestratorApp(config(), {
      storage,
      executor,
      telegram: { start: vi.fn(), stop: vi.fn(), reply: vi.fn() },
    });

    const first = app.handleMessage(message({ sourceBotId: "product", text: "@pm first product topic", messageId: 300 }));
    await vi.waitFor(() => expect(executor.run).toHaveBeenCalledTimes(1));

    const second = app.handleMessage(
      message({ sourceBotId: "frontend", text: "@frontend --direct current frontend subject", messageId: 401 }),
    );
    releasePm?.();
    await Promise.all([first, second]);

    const frontendCall = vi.mocked(executor.run).mock.calls.find(([role]) => role.roleId === "frontend");
    expect(frontendCall?.[1]).toMatchObject({
      sourceBotId: "frontend",
      messageId: 401,
    });
    expect(frontendCall?.[1].text).toContain("current frontend subject");
    expect(frontendCall?.[1].text).not.toContain("first product topic");
    storage.close();
  });

  it("adds a current task topic guard for every role prompt", async () => {
    const storage = createStorage(":memory:");
    const executor: RoleExecutorRegistry = {
      run: vi.fn((role) =>
        Promise.resolve({
          text:
            role.roleId === "ptest"
              ? "# Test Report\n\nVerdict: PASS"
              : role.roleId === "project"
                ? "# Project Acceptance\n\nVerdict: PASS"
                : "done",
          runtime: "codex" as const,
        }),
      ),
    };
    const allRoleConfig: OrchestratorConfig = {
      ...config(),
      roles: [
        ...config().roles,
        testRole({
          roleId: "ptest",
          displayName: "测试工程师",
          triggers: ["@ptest"],
          workspace: "D:/qa",
          systemPrompt: "ptest",
        }),
        testRole({
          roleId: "project",
          displayName: "项目总指挥",
          triggers: ["@project"],
          workspace: "D:/project",
          systemPrompt: "project",
        }),
      ],
    };
    const app = createOrchestratorApp(allRoleConfig, {
      storage,
      executor,
      telegram: { start: vi.fn(), stop: vi.fn(), reply: vi.fn() },
    });

    for (const roleId of ["pm", "frontend", "ptest", "project"]) {
      await app.handleMessage(message({ text: `@${roleId} --direct unique topic for ${roleId}` }));
    }

    const calls = vi.mocked(executor.run).mock.calls;
    expect(calls.map(([role]) => role.roleId)).toEqual(["pm", "frontend", "ptest", "project", "project"]);
    for (const roleId of ["pm", "frontend", "ptest", "project"]) {
      const call = calls.find(([role, taskMessage]) => role.roleId === roleId && taskMessage.text.includes(`unique topic for ${roleId}`));
      expect(call).toBeTruthy();
      const [role, taskMessage] = call!;
      expect(taskMessage.text).toContain("Current Task Topic");
      expect(taskMessage.text).toContain(`- roleId: ${role.roleId}`);
      expect(taskMessage.text).toContain(`unique topic for ${role.roleId}`);
      expect(taskMessage.text).toContain("Only answer the current task topic");
    }
    storage.close();
  });

  it("runs the matching role and replies to Telegram", async () => {
    const storage = createStorage(":memory:");
    const reply = vi.fn().mockResolvedValue(undefined);
    const codex: CodexExecutor = {
      run: vi.fn().mockResolvedValue({ text: "完成", runtime: "codex" }),
    };

    const app = createOrchestratorApp(config(), {
      storage,
      codex,
      telegram: { start: vi.fn(), stop: vi.fn(), reply },
    });

    await app.handleMessage(message());

    expect(codex.run).toHaveBeenCalledOnce();
    const task = storage.listTasks()[0];
    const shortId = task.id.slice(-4);
    expect(reply.mock.calls.some((call) => String(call[1]).includes(`taskId: ${shortId}`))).toBe(true);
    expect(reply.mock.calls.some((call) => String(call[1]).includes(`taskId: ${task.id}`))).toBe(false);
    expect(reply.mock.calls.some((call) => String(call[1]).includes("Git:"))).toBe(false);
    expect(reply.mock.calls.some((call) => String(call[1]).includes("Path:"))).toBe(true);
    expect(reply.mock.calls.some((call) => call[2]?.document?.path?.endsWith(".md"))).toBe(true);
    storage.close();
  });

  it("resolves /status by the short task id suffix", async () => {
    const storage = createStorage(":memory:");
    const reply = vi.fn().mockResolvedValue(undefined);
    const task = storage.createTask({
      updateId: 1,
      roleId: "frontend",
      workspace: "D:/repo",
      chatId: 100,
      userId: 200,
      messageId: 301,
      text: "existing task",
      status: "running",
      stage: "frontend_implementation",
    });
    const app = createOrchestratorApp(config(), {
      storage,
      codex: { run: vi.fn() },
      telegram: { start: vi.fn(), stop: vi.fn(), reply },
    });

    await app.handleMessage(message({ text: `/status ${task.id.slice(-4)}` }));

    expect(reply.mock.calls[0][1]).toContain(`Task ${task.id.slice(-4)}`);
    expect(reply.mock.calls[0][1]).not.toContain(task.id);
    storage.close();
  });

  it("records skipped tasks for unauthorized chats", async () => {
    const storage = createStorage(":memory:");
    const codex: CodexExecutor = { run: vi.fn() };
    const app = createOrchestratorApp(config(), {
      storage,
      codex,
      telegram: { start: vi.fn(), stop: vi.fn(), reply: vi.fn() },
    });

    await app.handleMessage(message({ chatId: 999 }));

    expect(codex.run).not.toHaveBeenCalled();
    storage.close();
  });

  it("replies with Telegram ids for /id", async () => {
    const storage = createStorage(":memory:");
    const reply = vi.fn().mockResolvedValue(undefined);
    const app = createOrchestratorApp(
      {
        ...config(),
        telegram: {
          ...config().telegram,
          allowedChatIds: [],
        },
      },
      {
        storage,
        codex: { run: vi.fn() },
        telegram: { start: vi.fn(), stop: vi.fn(), reply },
      },
    );

    await app.handleMessage({
      updateId: 99,
      chatId: -100123,
      userId: 456,
      messageId: 789,
      threadId: 321,
      text: "/id",
      raw: { update_id: 99 },
    });

    expect(reply).toHaveBeenCalledWith(
      -100123,
      expect.stringContaining("chatId: -100123"),
      { threadId: 321, replyToMessageId: 789 },
    );
    expect(reply.mock.calls[0][1]).toContain("userId: 456");
    expect(reply.mock.calls[0][1]).toContain("threadId: 321");
    storage.close();
  });

  it("accepts Telegram bot mentions in slash commands", async () => {
    const storage = createStorage(":memory:");
    const reply = vi.fn().mockResolvedValue(undefined);
    const app = createOrchestratorApp(
      {
        ...config(),
        telegram: {
          ...config().telegram,
          allowedChatIds: [],
        },
      },
      {
        storage,
        codex: { run: vi.fn() },
        telegram: { start: vi.fn(), stop: vi.fn(), reply },
      },
    );

    await app.handleMessage(message({ text: "/id@sys_product_bot" }));

    expect(reply.mock.calls[0][1]).toContain("chatId: 100");
    storage.close();
  });

  it("accepts Telegram bot mentions before slash commands", async () => {
    const storage = createStorage(":memory:");
    const reply = vi.fn().mockResolvedValue(undefined);
    const executor: RoleExecutorRegistry = {
      run: vi.fn().mockResolvedValue({ text: "should not run", runtime: "codex" }),
    };
    const app = createOrchestratorApp(
      {
        ...config(),
        telegram: {
          ...config().telegram,
          allowedChatIds: [],
        },
      },
      {
        storage,
        executor,
        telegram: { start: vi.fn(), stop: vi.fn(), reply },
      },
    );

    await app.handleMessage(message({ text: "@sys_product_bot /id", sourceBotId: "product" }));

    expect(executor.run).not.toHaveBeenCalled();
    expect(reply.mock.calls[0][1]).toContain("chatId: 100");
    storage.close();
  });

  it("creates a project folder and sets it as the conversation default", async () => {
    const storage = createStorage(":memory:");
    const reply = vi.fn().mockResolvedValue(undefined);
    const root = join(tmpdir(), `tg-codex-projects-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    const appConfig = {
      ...config(),
      telegram: {
        ...config().telegram,
        allowedChatIds: [],
      },
      projects: {
        ...config().projects,
        root,
      },
    };
    const app = createOrchestratorApp(appConfig, {
      storage,
      codex: { run: vi.fn() },
      telegram: { start: vi.fn(), stop: vi.fn(), reply },
    });

    await app.handleMessage(message({ text: "/project create demo Demo Project" }));

    expect(storage.getConversationProject(100, undefined)).toBe("demo");
    expect(storage.getProject("demo")?.workspaces.frontend).toBe(join(root, "demo", "app"));
    expect(existsSync(join(root, "demo", "app"))).toBe(true);
    expect(reply.mock.calls[0][1]).toContain("demo");

    storage.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("creates the flow-test workspace when the robot_test role is configured", async () => {
    const storage = createStorage(":memory:");
    const reply = vi.fn().mockResolvedValue(undefined);
    const root = join(tmpdir(), `tg-codex-projects-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    const appConfig: OrchestratorConfig = {
      ...config(),
      telegram: {
        ...config().telegram,
        allowedChatIds: [],
        bots: [
          ...(config().telegram.bots ?? []),
          {
            botId: "robot_test",
            botToken: "robot-test-token",
            botTokenEnv: "TELEGRAM_ROBOT_TEST_BOT_TOKEN",
            roleIds: ["robot_test"],
            username: "sys_robot_test_bot",
          },
        ],
      },
      projects: {
        ...config().projects,
        root,
      },
      roles: [
        ...config().roles,
        testRole({
          roleId: "robot_test",
          displayName: "Flow Test Engineer",
          runtime: "codex",
          triggers: ["@robot_test", "E2E"],
          workspace: "D:/flow-test",
          systemPrompt: "Validate orchestration flows.",
          telegramBotId: "robot_test",
        }),
      ],
    };
    const app = createOrchestratorApp(appConfig, {
      storage,
      codex: { run: vi.fn() },
      telegram: { start: vi.fn(), stop: vi.fn(), reply },
    });

    await app.handleMessage(message({ text: "/project create demo Demo Project" }));

    expect(storage.getProject("demo")?.workspaces.robot_test).toBe(join(root, "demo", "flow-test"));
    expect(existsSync(join(root, "demo", "flow-test"))).toBe(true);
    expect(existsSync(join(root, "demo", "flow-test", "AGENTS.md"))).toBe(true);

    storage.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("accepts a bot mention after /project before the action", async () => {
    const storage = createStorage(":memory:");
    const reply = vi.fn().mockResolvedValue(undefined);
    const app = createOrchestratorApp(config(), {
      storage,
      codex: { run: vi.fn() },
      telegram: { start: vi.fn(), stop: vi.fn(), reply },
    });

    await app.handleMessage(message({ text: "/project @sys_product_bot current" }));

    expect(reply.mock.calls[0][1]).toContain("Current project");
    storage.close();
  });

  it("uses the conversation project workspace when creating role tasks", async () => {
    const storage = createStorage(":memory:");
    const codex: CodexExecutor = {
      run: vi.fn().mockResolvedValue({ text: "done", runtime: "codex" }),
    };
    storage.setConversationProject(100, undefined, "resume");
    const app = createOrchestratorApp(config(), {
      storage,
      codex,
      telegram: { start: vi.fn(), stop: vi.fn(), reply: vi.fn() },
    });

    await app.handleMessage(message());

    expect(storage.listTasks()[0].workspace).toBe("D:/work/ai/resume-interface");
    expect(codex.run).toHaveBeenCalledWith(
      expect.objectContaining({ workspace: "D:/work/ai/resume-interface" }),
      expect.anything(),
      expect.anything(),
    );

    storage.close();
  });

  it("ignores messages addressed to a different bot when privacy is disabled", async () => {
    const storage = createStorage(":memory:");
    const codex: CodexExecutor = { run: vi.fn() };
    const reply = vi.fn().mockResolvedValue(undefined);
    const app = createOrchestratorApp(config(), {
      storage,
      codex,
      telegram: { start: vi.fn(), stop: vi.fn(), reply },
    });

    await app.handleMessage(message({ sourceBotId: "product", text: "@sys_web_bot 你现在有什么任务" }));

    expect(codex.run).not.toHaveBeenCalled();
    expect(reply).not.toHaveBeenCalled();
    expect(storage.listTasks()[0]).toMatchObject({
      roleId: "system",
      status: "skipped",
      error: "message addressed to another Telegram bot",
    });
    storage.close();
  });

  it("diagnoses no reply for running tasks", async () => {
    const storage = createStorage(":memory:");
    const reply = vi.fn().mockResolvedValue(undefined);

    const app = createOrchestratorApp(config(), {
      storage,
      codex: { run: vi.fn() },
      telegram: { start: vi.fn(), stop: vi.fn(), reply },
    });

    storage.createTask({
      updateId: 1,
      roleId: "frontend",
      workspace: "D:/repo",
      chatId: 100,
      userId: 200,
      messageId: 299,
      text: "修复按钮",
      status: "running",
      stage: "frontend_implementation",
    });

    await app.handleMessage(message({ sourceBotId: "frontend", text: "/why", messageId: 301 }));

    expect(reply).toHaveBeenCalled();
    expect(String(reply.mock.calls[0]?.[1])).toContain("无回复诊断");
    expect(String(reply.mock.calls[0]?.[1])).toContain("执行中");
    storage.close();
  });

  it("reports recent tasks from /tasks", async () => {
    const storage = createStorage(":memory:");
    const reply = vi.fn().mockResolvedValue(undefined);
    storage.createTask({
      updateId: 1,
      roleId: "pm",
      workspace: "D:/repo",
      chatId: 100,
      userId: 200,
      messageId: 300,
      text: "#需求 优化登录体验",
      status: "succeeded",
      stage: "product_planning",
    });
    const app = createOrchestratorApp(config(), {
      storage,
      codex: { run: vi.fn() },
      telegram: { start: vi.fn(), stop: vi.fn(), reply },
    });

    await app.handleMessage(message({ text: "/tasks@sys_product_bot" }));

    expect(reply.mock.calls[0][1]).toContain("任务列表");
    expect(reply.mock.calls[0][1]).toContain("产品规划");
    expect(reply.mock.calls[0][1]).toContain("优化登录体验");
    storage.close();
  });

  it("lets the project manager query recent conversation messages", async () => {
    const storage = createStorage(":memory:");
    const reply = vi.fn().mockResolvedValue(undefined);
    storage.saveTelegramUpdate({
      sourceBotId: "product",
      updateId: 10,
      chatId: 100,
      userId: 200,
      messageId: 301,
      text: "@sys_product_bot 生成登录页计划",
      raw: { update_id: 10 },
    });
    storage.saveTelegramUpdate({
      sourceBotId: "frontend",
      updateId: 11,
      chatId: 100,
      userId: 201,
      messageId: 302,
      text: "@sys_web_bot 已开始开发登录页",
      raw: { update_id: 11 },
    });
    const app = createOrchestratorApp(config(), {
      storage,
      codex: { run: vi.fn() },
      telegram: { start: vi.fn(), stop: vi.fn(), reply },
    });

    await app.handleMessage(message({ sourceBotId: "project", text: "/conversation" }));

    expect(reply.mock.calls[0][1]).toContain("对话记录");
    expect(reply.mock.calls[0][1]).toContain("product");
    expect(reply.mock.calls[0][1]).toContain("frontend");
    expect(reply.mock.calls[0][1]).toContain("登录页");
    storage.close();
  });

  it("lets the project manager list project artifact files", async () => {
    const storage = createStorage(":memory:");
    const reply = vi.fn().mockResolvedValue(undefined);
    storage.setConversationProject(100, undefined, "resume");
    const task = storage.createTask({
      updateId: 1,
      roleId: "pm",
      workspace: "D:/repo",
      chatId: 100,
      userId: 200,
      messageId: 301,
      text: "resume plan",
      status: "succeeded",
      stage: "ready_for_frontend",
      projectId: "resume",
    });
    const artifact = storage.createArtifact({
      taskId: task.id,
      type: "product_plan",
      path: join(tmpdir(), "resume-product-plan.md"),
      createdByRoleId: "pm",
    });
    storage.attachArtifactToTask(task.id, artifact.id);
    const app = createOrchestratorApp(config(), {
      storage,
      codex: { run: vi.fn() },
      telegram: { start: vi.fn(), stop: vi.fn(), reply },
    });

    await app.handleMessage(message({ sourceBotId: "project", text: "/files" }));

    expect(reply.mock.calls[0][1]).toContain("项目文件");
    expect(reply.mock.calls[0][1]).toContain("resume");
    expect(reply.mock.calls[0][1]).toContain("product_plan");
    expect(reply.mock.calls[0][1]).toContain("resume-product-plan.md");
    storage.close();
  });

  it("resends the latest plan from a natural-language request with ack and completion feedback", async () => {
    const storage = createStorage(":memory:");
    const reply = vi.fn().mockResolvedValue(undefined);
    const codex: CodexExecutor = { run: vi.fn() };
    const task = storage.createTask({
      updateId: 1,
      roleId: "pm",
      workspace: "D:/repo",
      chatId: 100,
      userId: 200,
      messageId: 301,
      text: "old demand",
      status: "succeeded",
      stage: "ready_for_frontend",
    });
    const artifact = storage.createArtifact({
      taskId: task.id,
      type: "product_plan",
      path: join(tmpdir(), "previous-product-plan.md"),
      createdByRoleId: "pm",
      gitUrl: "file:///plans/previous-product-plan.md#abc123",
    });
    storage.attachArtifactToTask(task.id, artifact.id);
    const app = createOrchestratorApp(config(), {
      storage,
      codex,
      telegram: { start: vi.fn(), stop: vi.fn(), reply },
    });

    await app.handleMessage(message({ sourceBotId: "product", text: "@sys_product_bot previous plan send me" }));

    expect(codex.run).not.toHaveBeenCalled();
    expect(reply.mock.calls).toHaveLength(3);
    expect(reply.mock.calls[0][1]).toContain("收到");
    expect(reply.mock.calls[0][1]).toContain("查找");
    expect(reply.mock.calls[1][1]).toContain("Plan");
    expect(reply.mock.calls[1][1]).not.toContain("Git:");
    expect(reply.mock.calls[1][2]).toEqual(expect.objectContaining({ document: { path: artifact.path } }));
    expect(reply.mock.calls[2][1]).toContain("已发送");
    storage.close();
  });

  it("resends the latest plan from /plan when no task id is provided", async () => {
    const storage = createStorage(":memory:");
    const reply = vi.fn().mockResolvedValue(undefined);
    const task = storage.createTask({
      updateId: 1,
      roleId: "frontend",
      workspace: "D:/repo",
      chatId: 100,
      userId: 200,
      messageId: 301,
      text: "old implementation",
      status: "succeeded",
      stage: "done",
    });
    const artifact = storage.createArtifact({
      taskId: task.id,
      type: "implementation_plan",
      path: join(tmpdir(), "previous-implementation-plan.md"),
      createdByRoleId: "frontend",
    });
    storage.attachArtifactToTask(task.id, artifact.id);
    const app = createOrchestratorApp(config(), {
      storage,
      codex: { run: vi.fn() },
      telegram: { start: vi.fn(), stop: vi.fn(), reply },
    });

    await app.handleMessage(message({ sourceBotId: "frontend", text: "/plan@sys_web_bot" }));

    expect(reply.mock.calls).toHaveLength(3);
    expect(reply.mock.calls[1][2]).toEqual(expect.objectContaining({ document: { path: artifact.path } }));
    expect(reply.mock.calls[2][1]).toContain("已发送");
    storage.close();
  });

  it("treats Chinese task-status questions as task queries instead of product planning", async () => {
    const storage = createStorage(":memory:");
    const reply = vi.fn().mockResolvedValue(undefined);
    const codex: CodexExecutor = { run: vi.fn() };
    const app = createOrchestratorApp(config(), {
      storage,
      codex,
      telegram: { start: vi.fn(), stop: vi.fn(), reply },
    });

    await app.handleMessage(message({ sourceBotId: "product", text: "@sys_product_bot 我在问你任务，不是规划任务" }));

    expect(codex.run).not.toHaveBeenCalled();
    expect(reply.mock.calls[0][1]).toContain("任务列表");
    expect(storage.listTasks().some((task) => task.roleId === "pm")).toBe(false);
    storage.close();
  });

  it("treats Chinese task-list questions with 有哪些 as task queries", async () => {
    const storage = createStorage(":memory:");
    const reply = vi.fn().mockResolvedValue(undefined);
    const codex: CodexExecutor = { run: vi.fn() };
    const app = createOrchestratorApp(config(), {
      storage,
      codex,
      telegram: { start: vi.fn(), stop: vi.fn(), reply },
    });

    await app.handleMessage(message({ sourceBotId: "product", text: "@sys_product_bot 你现在有哪些任务" }));

    expect(codex.run).not.toHaveBeenCalled();
    expect(reply.mock.calls[0][1]).toContain("任务列表");
    expect(storage.listTasks().some((task) => task.roleId === "pm")).toBe(false);
    storage.close();
  });

  it("answers role responsibility questions without creating planning tasks", async () => {
    const storage = createStorage(":memory:");
    const reply = vi.fn().mockResolvedValue(undefined);
    const codex: CodexExecutor = { run: vi.fn() };
    const app = createOrchestratorApp(config(), {
      storage,
      codex,
      telegram: { start: vi.fn(), stop: vi.fn(), reply },
    });

    await app.handleMessage(message({ sourceBotId: "product", text: "@sys_product_bot 你的职责是什么" }));

    expect(codex.run).not.toHaveBeenCalled();
    expect(reply.mock.calls[0][1]).toContain("职责");
    expect(storage.listTasks().some((task) => task.roleId === "pm")).toBe(false);
    storage.close();
  });

  it("answers model questions for cursor roles without queueing executor", async () => {
    const storage = createStorage(":memory:");
    const reply = vi.fn().mockResolvedValue(undefined);
    const codex: CodexExecutor = { run: vi.fn() };
    const teamLikeConfig: OrchestratorConfig = {
      ...config(),
      telegram: {
        ...config().telegram,
        bots: [
          ...(config().telegram.bots ?? []),
          {
            botId: "ptest",
            botToken: "ptest-token",
            botTokenEnv: "TELEGRAM_PTEST_BOT_TOKEN",
            roleIds: ["ptest"],
            username: "sys_ptest_bot",
          },
        ],
      },
      roles: [
        ...config().roles,
        testRole({
          roleId: "ptest",
          displayName: "测试工程师",
          runtime: "cursor",
          cursor: { model: "default" },
          triggers: ["@ptest"],
          workspace: "D:/qa",
          systemPrompt: "你是测试工程师。",
          telegramBotId: "ptest",
        }),
      ],
    };
    const app = createOrchestratorApp(teamLikeConfig, {
      storage,
      codex,
      telegram: { start: vi.fn(), stop: vi.fn(), reply },
    });

    await app.handleMessage(message({ sourceBotId: "ptest", text: "@sys_ptest_bot 你是什么模型" }));

    expect(codex.run).not.toHaveBeenCalled();
    expect(reply.mock.calls[0][1]).toContain("runtime: cursor");
    expect(reply.mock.calls[0][1]).toContain("model: default");
    expect(storage.listTasks()).toHaveLength(0);
    storage.close();
  });

  it("answers frontend model questions without requiring a Product Plan", async () => {
    const storage = createStorage(":memory:");
    const reply = vi.fn().mockResolvedValue(undefined);
    const codex: CodexExecutor = { run: vi.fn() };
    const app = createOrchestratorApp(config(), {
      storage,
      codex,
      telegram: { start: vi.fn(), stop: vi.fn(), reply },
    });

    await app.handleMessage(message({ sourceBotId: "frontend", text: "@sys_web_bot 你是哪个大模型" }));

    expect(codex.run).not.toHaveBeenCalled();
    expect(storage.listTasks()).toHaveLength(0);
    expect(reply.mock.calls[0][1]).toContain("roleId: frontend");
    expect(reply.mock.calls[0][1]).toContain("model:");
    expect(reply.mock.calls[0][1]).not.toContain("缺少 Product Plan");
    storage.close();
  });

  it("routes an explicit bot mention only to that bot's bound role", async () => {
    const storage = createStorage(":memory:");
    const reply = vi.fn().mockResolvedValue(undefined);
    const run = vi.fn().mockResolvedValue({ text: "# Test Report\n\nVerdict: PASS", runtime: "codex" });
    const teamLikeConfig: OrchestratorConfig = {
      ...config(),
      workflow: {
        defaultIntakeRole: "pm",
        requireProductPlanForImplementation: true,
        allowDirectRoleExecutionWithFlag: "--direct",
      },
      telegram: {
        ...config().telegram,
        bots: [
          ...(config().telegram.bots ?? []),
          {
            botId: "ptest",
            botToken: "ptest-token",
            botTokenEnv: "TELEGRAM_PTEST_BOT_TOKEN",
            roleIds: ["ptest"],
            username: "sys_ptest_bot",
          },
        ],
      },
      roles: [
        {
          ...config().roles[0],
          triggers: ["@pm", "PRD"],
        },
        ...config().roles.slice(1),
        testRole({
          roleId: "ptest",
          displayName: "Test Engineer",
          triggers: ["@ptest", "QA"],
          workspace: "D:/qa",
          systemPrompt: "test",
          telegramBotId: "ptest",
        }),
      ],
    };
    const app = createOrchestratorApp(teamLikeConfig, {
      storage,
      codex: { run },
      telegram: { start: vi.fn(), stop: vi.fn(), reply },
    });

    await app.handleMessage(message({ sourceBotId: "ptest", text: "@sys_ptest_bot PRD QA acceptance check" }));

    expect(storage.listTasks().map((task) => task.roleId)).toEqual(["ptest"]);
    expect(run).toHaveBeenCalledOnce();
    expect(run.mock.calls[0]?.[0]).toMatchObject({ roleId: "ptest" });
    storage.close();
  });

  it("does not let product bot handle messages explicitly addressed to the ptest role", async () => {
    const storage = createStorage(":memory:");
    const reply = vi.fn().mockResolvedValue(undefined);
    const run = vi.fn().mockResolvedValue({ text: "# Test Report\n\nVerdict: PASS", runtime: "codex" });
    const teamLikeConfig: OrchestratorConfig = {
      ...config(),
      workflow: {
        defaultIntakeRole: "pm",
        requireProductPlanForImplementation: true,
        allowDirectRoleExecutionWithFlag: "--direct",
      },
      telegram: {
        ...config().telegram,
        bots: [
          ...(config().telegram.bots ?? []),
          {
            botId: "ptest",
            botToken: "ptest-token",
            botTokenEnv: "TELEGRAM_PTEST_BOT_TOKEN",
            roleIds: ["ptest"],
            username: "sys_ptest_bot",
          },
        ],
      },
      roles: [
        ...config().roles,
        testRole({
          roleId: "ptest",
          displayName: "Test Engineer",
          triggers: ["@ptest", "QA"],
          workspace: "D:/qa",
          systemPrompt: "test",
          telegramBotId: "ptest",
        }),
      ],
    };
    const app = createOrchestratorApp(teamLikeConfig, {
      storage,
      codex: { run },
      telegram: { start: vi.fn(), stop: vi.fn(), reply },
    });

    await app.handleMessage(message({ sourceBotId: "product", text: "@ptest QA acceptance check" }));

    expect(run).not.toHaveBeenCalled();
    expect(reply).not.toHaveBeenCalled();
    expect(storage.listTasks().map((task) => task.roleId)).toEqual(["system"]);
    storage.close();
  });

  it("routes an explicit role mention directly to ptest from the ptest bot", async () => {
    const storage = createStorage(":memory:");
    const reply = vi.fn().mockResolvedValue(undefined);
    const run = vi.fn().mockResolvedValue({ text: "# Test Report\n\nVerdict: PASS", runtime: "codex" });
    const teamLikeConfig: OrchestratorConfig = {
      ...config(),
      workflow: {
        defaultIntakeRole: "pm",
        requireProductPlanForImplementation: true,
        allowDirectRoleExecutionWithFlag: "--direct",
      },
      telegram: {
        ...config().telegram,
        bots: [
          ...(config().telegram.bots ?? []),
          {
            botId: "ptest",
            botToken: "ptest-token",
            botTokenEnv: "TELEGRAM_PTEST_BOT_TOKEN",
            roleIds: ["ptest"],
            username: "sys_ptest_bot",
          },
        ],
      },
      roles: [
        ...config().roles,
        testRole({
          roleId: "ptest",
          displayName: "Test Engineer",
          triggers: ["@ptest", "QA"],
          workspace: "D:/qa",
          systemPrompt: "test",
          telegramBotId: "ptest",
        }),
      ],
    };
    const app = createOrchestratorApp(teamLikeConfig, {
      storage,
      codex: { run },
      telegram: { start: vi.fn(), stop: vi.fn(), reply },
    });

    await app.handleMessage(message({ sourceBotId: "ptest", text: "@ptest QA acceptance check" }));

    expect(storage.listTasks().map((task) => task.roleId)).toEqual(["ptest"]);
    expect(run).toHaveBeenCalledOnce();
    expect(run.mock.calls[0]?.[0]).toMatchObject({ roleId: "ptest" });
    storage.close();
  });

  it("persists robot_test flow reports as artifacts", async () => {
    const storage = createStorage(":memory:");
    const reply = vi.fn().mockResolvedValue(undefined);
    const artifactsRoot = join(tmpdir(), `tg-flow-artifacts-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    const run = vi.fn().mockResolvedValue({
      text: [
        "# Flow Test Report",
        "",
        "## Flow Test Plan",
        "- Check PM -> frontend -> QA -> project acceptance.",
        "",
        "## Observed Tasks",
        "- bot=robot_test role=robot_test taskId=1234",
        "",
        "Verdict: PASS",
      ].join("\n"),
      runtime: "codex",
    });
    const teamLikeConfig: OrchestratorConfig = {
      ...config(),
      artifacts: {
        ...config().artifacts,
        root: artifactsRoot,
      },
      workflow: {
        defaultIntakeRole: "pm",
        requireProductPlanForImplementation: true,
        allowDirectRoleExecutionWithFlag: "--direct",
      },
      telegram: {
        ...config().telegram,
        bots: [
          ...(config().telegram.bots ?? []),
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
        ...config().roles,
        testRole({
          roleId: "robot_test",
          displayName: "Flow Test Engineer",
          triggers: ["@robot_test", "E2E"],
          workspace: "D:/flow-test",
          systemPrompt: "Validate orchestration flows.",
          telegramBotId: "robot_test",
        }),
      ],
    };
    const app = createOrchestratorApp(teamLikeConfig, {
      storage,
      codex: { run },
      telegram: { start: vi.fn(), stop: vi.fn(), reply },
    });

    await app.handleMessage(message({ sourceBotId: "robot_test", text: "@sys_robot_test_bot E2E run flow" }));

    const task = storage.listTasks()[0];
    const artifact = storage.listArtifacts()[0];
    expect(task).toMatchObject({ roleId: "robot_test", stage: "done", status: "succeeded" });
    expect(artifact).toMatchObject({ taskId: task.id, type: "test_report", createdByRoleId: "robot_test" });
    expect(existsSync(artifact.path)).toBe(true);
    expect(reply.mock.calls.some((call) => call[2]?.document?.path === artifact.path)).toBe(true);

    storage.close();
    rmSync(artifactsRoot, { recursive: true, force: true });
  });

  it("marks robot_test flow failures as failed tasks while keeping the report artifact", async () => {
    const storage = createStorage(":memory:");
    const reply = vi.fn().mockResolvedValue(undefined);
    const artifactsRoot = join(tmpdir(), `tg-flow-artifacts-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    const run = vi.fn().mockResolvedValue({
      text: [
        "# Flow Test Report",
        "",
        "## Flow Test Plan",
        "- Check PM -> frontend -> QA -> project acceptance.",
        "",
        "## Observations",
        "| Step | Bot | Role | taskId | Status | Artifact/Output |",
        "| --- | --- | --- | --- | --- | --- |",
        "| 1 | sys_project_bot | project | abcd | blocked | /progress denied |",
        "",
        "## Result",
        "Verdict: FAIL",
        "",
        "## Failure Analysis",
        "- Breakpoint: project progress command did not return status.",
      ].join("\n"),
      runtime: "codex",
    });
    const teamLikeConfig: OrchestratorConfig = {
      ...config(),
      artifacts: {
        ...config().artifacts,
        root: artifactsRoot,
      },
      workflow: {
        defaultIntakeRole: "pm",
        requireProductPlanForImplementation: true,
        allowDirectRoleExecutionWithFlag: "--direct",
      },
      telegram: {
        ...config().telegram,
        bots: [
          ...(config().telegram.bots ?? []),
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
        ...config().roles,
        testRole({
          roleId: "robot_test",
          displayName: "Flow Test Engineer",
          triggers: ["@robot_test", "E2E"],
          workspace: "D:/flow-test",
          systemPrompt: "Validate orchestration flows.",
          telegramBotId: "robot_test",
        }),
      ],
    };
    const app = createOrchestratorApp(teamLikeConfig, {
      storage,
      codex: { run },
      telegram: { start: vi.fn(), stop: vi.fn(), reply },
    });

    await app.handleMessage(message({ sourceBotId: "robot_test", text: "@sys_robot_test_bot E2E run flow" }));

    const task = storage.listTasks()[0];
    const artifact = storage.listArtifacts()[0];
    expect(task).toMatchObject({
      roleId: "robot_test",
      stage: "blocked",
      status: "failed",
      error: "Flow test verdict failed",
    });
    expect(artifact).toMatchObject({ taskId: task.id, type: "test_report", createdByRoleId: "robot_test" });
    expect(existsSync(artifact.path)).toBe(true);
    expect(reply.mock.calls.some((call) => call[2]?.document?.path === artifact.path)).toBe(true);

    storage.close();
    rmSync(artifactsRoot, { recursive: true, force: true });
  });
});
