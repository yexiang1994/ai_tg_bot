import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { createStorage } from "../src/storage/index.js";

describe("storage", () => {
  it("persists updates, tasks, events, and role threads", () => {
    const storage = createStorage(":memory:");

    storage.saveTelegramUpdate({
      updateId: 1,
      chatId: 10,
      userId: 20,
      messageId: 30,
      text: "@frontend hi",
      raw: { update_id: 1 },
    });

    const task = storage.createTask({
      updateId: 1,
      roleId: "frontend",
      workspace: "D:/repo",
      chatId: 10,
      userId: 20,
      messageId: 30,
      text: "@frontend hi",
    });

    storage.addTaskEvent(task.id, "codex_output", { text: "done" });
    const artifact = storage.createArtifact({
      taskId: task.id,
      type: "implementation_plan",
      path: "D:/repo/plan.md",
      createdByRoleId: "frontend",
      gitCommit: "abc123",
      gitUrl: "file:///D:/repo/plan.md#abc123",
    });
    storage.setRoleThread("frontend", "codex", "thread-1");

    expect(storage.getTask(task.id)).toMatchObject({ roleId: "frontend", status: "queued" });
    expect(storage.getTaskEvents(task.id)).toHaveLength(1);
    expect(storage.getArtifact(artifact.id)).toMatchObject({
      gitCommit: "abc123",
      gitUrl: "file:///D:/repo/plan.md#abc123",
    });
    expect(storage.getRoleThread("frontend", "codex")).toEqual({ sessionId: "thread-1", workspace: undefined });

    storage.close();
  });

  it("migrates legacy telegram update tables for multi-bot source tracking", () => {
    const dir = mkdtempSync(join(tmpdir(), "tg-codex-storage-"));
    const sqlitePath = join(dir, "legacy.sqlite");

    const legacyDb = new Database(sqlitePath);
    legacyDb.exec(`
      CREATE TABLE telegram_updates (
        update_id INTEGER PRIMARY KEY,
        chat_id INTEGER NOT NULL,
        user_id INTEGER,
        message_id INTEGER NOT NULL,
        thread_id INTEGER,
        text TEXT NOT NULL,
        raw_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE tasks (
        id TEXT PRIMARY KEY,
        update_id INTEGER NOT NULL,
        role_id TEXT NOT NULL,
        workspace TEXT NOT NULL,
        chat_id INTEGER NOT NULL,
        user_id INTEGER,
        message_id INTEGER NOT NULL,
        thread_id INTEGER,
        text TEXT NOT NULL,
        status TEXT NOT NULL,
        attempts INTEGER NOT NULL,
        error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
    legacyDb.close();

    const storage = createStorage(sqlitePath);
    storage.saveTelegramUpdate({
      sourceBotId: "product",
      updateId: 2,
      chatId: 10,
      userId: 20,
      messageId: 30,
      text: "/id",
      raw: { update_id: 2 },
    });
    storage.close();

    const migratedDb = new Database(sqlitePath);
    const row = migratedDb.prepare("SELECT source_bot_id FROM telegram_updates WHERE update_id = 2").get() as {
      source_bot_id: string;
    };
    migratedDb.close();
    rmSync(dir, { recursive: true, force: true });

    expect(row.source_bot_id).toBe("product");
  });

  it("stores projects and conversation defaults", () => {
    const storage = createStorage(":memory:");

    storage.upsertProject({
      projectId: "resume",
      name: "Resume",
      workspaces: {
        pm: "D:/work/ai/product-plans/resume",
        frontend: "D:/work/ai/resume-interface",
      },
    });
    storage.setConversationProject(100, undefined, "resume");

    expect(storage.getProject("resume")?.workspaces.frontend).toBe("D:/work/ai/resume-interface");
    expect(storage.getConversationProject(100, undefined)).toBe("resume");

    storage.close();
  });

  it("recovers interrupted running tasks on startup", () => {
    const storage = createStorage(":memory:");

    const running = storage.createTask({
      updateId: 1,
      roleId: "project",
      workspace: "D:/repo",
      chatId: 10,
      userId: 20,
      messageId: 30,
      text: "analyze repo",
    });
    storage.updateTaskStatus(running.id, "running");

    const recovered = storage.recoverInterruptedTasks();
    expect(recovered).toHaveLength(1);
    expect(recovered[0]?.id).toBe(running.id);
    expect(storage.getTask(running.id)).toMatchObject({
      status: "failed",
      stage: "blocked",
      error: expect.stringContaining("进程重启中断"),
    });
    expect(storage.getTaskEvents(running.id).some((event) => event.eventType === "interrupted")).toBe(true);

    storage.close();
  });

  it("only recovers stale running tasks when a threshold is set", () => {
    const storage = createStorage(":memory:");

    const running = storage.createTask({
      updateId: 2,
      roleId: "project",
      workspace: "D:/repo",
      chatId: 10,
      userId: 20,
      messageId: 31,
      text: "fresh task",
    });
    storage.updateTaskStatus(running.id, "running");

    const recovered = storage.recoverInterruptedTasks({ olderThanMinutes: 10 });
    expect(recovered).toHaveLength(0);
    expect(storage.getTask(running.id)?.status).toBe("running");

    storage.close();
  });
});
