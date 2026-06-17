import { describe, expect, it, vi } from "vitest";
import {
  formatTaskProgressReport,
  listActiveRoleTasks,
  PROGRESS_REPORT_EVENT,
  shouldReportTaskProgress,
  taskActiveSince,
} from "../src/app/task-monitor.js";
import { createTaskMonitor } from "../src/app/task-monitor-runner.js";
import type { TaskRecord } from "../src/types.js";
import { testRole } from "./helpers.js";

const THREE_MINUTES = 3 * 60_000;

function task(overrides: Partial<TaskRecord> = {}): TaskRecord {
  const createdAt = new Date(Date.now() - 5 * 60_000).toISOString();
  return {
    id: "task-1",
    updateId: 1,
    roleId: "project",
    workspace: "D:/repo",
    chatId: 100,
    userId: 200,
    messageId: 300,
    text: "@sys_project_bot 分析 github 项目",
    status: "running",
    stage: "intake",
    attempts: 1,
    error: null,
    createdAt,
    updatedAt: createdAt,
    ...overrides,
  };
}

describe("task monitor helpers", () => {
  it("lists only active role tasks", () => {
    const tasks = [
      task(),
      task({ id: "task-2", status: "queued" }),
      task({ id: "task-3", roleId: "system", status: "running" }),
      task({ id: "task-4", status: "succeeded" }),
    ];

    expect(listActiveRoleTasks(tasks).map((item) => item.id)).toEqual(["task-1", "task-2"]);
  });

  it("reports progress after notify threshold and throttles by scan interval", () => {
    const now = Date.now();
    const startedAt = new Date(now - 4 * 60_000).toISOString();
    const events = [
      { id: "e1", taskId: "task-1", eventType: "started", payload: {}, createdAt: startedAt },
      {
        id: "e2",
        taskId: "task-1",
        eventType: PROGRESS_REPORT_EVENT,
        payload: {},
        createdAt: new Date(now - 60_000).toISOString(),
      },
    ];
    const options = { scanIntervalMs: THREE_MINUTES, notifyAfterMs: THREE_MINUTES };

    expect(shouldReportTaskProgress(task(), events.slice(0, 1), options, now)).toBe(true);
    expect(shouldReportTaskProgress(task(), events, options, now)).toBe(false);
    expect(shouldReportTaskProgress(task({ status: "queued" }), events.slice(0, 1), options, now)).toBe(true);
    expect(shouldReportTaskProgress(task({ status: "succeeded" }), events.slice(0, 1), options, now)).toBe(false);
  });

  it("formats progress report in Chinese", () => {
    const startedAt = new Date(Date.now() - 6 * 60_000).toISOString();
    const text = formatTaskProgressReport(
      task(),
      [testRole({ roleId: "project", displayName: "项目总指挥", triggers: ["@project"], workspace: "D:/repo", systemPrompt: "协调" })],
      [{ id: "e1", taskId: "task-1", eventType: "started", payload: {}, createdAt: startedAt }],
    );

    expect(text).toContain("[执行进度播报]");
    expect(text).toContain("项目总指挥");
    expect(text).toContain("执行中");
    expect(text).toContain("taskId: sk-1");
  });

  it("uses queued event as active anchor when started is missing", () => {
    const queuedAt = "2026-06-15T10:00:00.000Z";
    expect(
      taskActiveSince(task({ status: "queued" }), [
        { id: "e1", taskId: "task-1", eventType: "queued", payload: {}, createdAt: queuedAt },
      ]),
    ).toBe(queuedAt);
  });
});

describe("createTaskMonitor", () => {
  it("sends telegram progress reports for long-running tasks", async () => {
    const startedAt = new Date(Date.now() - 4 * 60_000).toISOString();
    const taskRecord = task({ id: "t1", createdAt: startedAt, updatedAt: startedAt });
    const events = [{ id: "e1", taskId: "t1", eventType: "started", payload: {}, createdAt: startedAt }];
    const addTaskEvent = vi.fn();

    const reply = vi.fn().mockResolvedValue(undefined);
    const role = testRole({
      roleId: "project",
      displayName: "项目总指挥",
      telegramBotId: "project",
      triggers: ["@project"],
      workspace: "D:/repo",
      systemPrompt: "协调",
    });

    const monitor = createTaskMonitor({
      storage: {
        listTasks: () => [taskRecord],
        getTaskEvents: () => events,
        addTaskEvent,
      } as any,
      telegram: { start: vi.fn(), stop: vi.fn(), reply },
      roles: [role],
      config: { scanIntervalMs: THREE_MINUTES, notifyAfterMs: THREE_MINUTES },
      botIdForRole: () => "project",
    });

    await monitor.tick();

    expect(reply).toHaveBeenCalledOnce();
    expect(String(reply.mock.calls[0]?.[1])).toContain("[执行进度播报]");
    expect(addTaskEvent).toHaveBeenCalledWith(taskRecord.id, PROGRESS_REPORT_EVENT, expect.any(Object));
  });

  it("does nothing when there are no active tasks", async () => {
    const reply = vi.fn().mockResolvedValue(undefined);
    const monitor = createTaskMonitor({
      storage: {
        listTasks: () => [task({ status: "succeeded" })],
        getTaskEvents: () => [],
        addTaskEvent: vi.fn(),
      } as any,
      telegram: { start: vi.fn(), stop: vi.fn(), reply },
      roles: [],
      config: { scanIntervalMs: THREE_MINUTES, notifyAfterMs: THREE_MINUTES },
      botIdForRole: () => "project",
    });

    await monitor.tick();
    expect(reply).not.toHaveBeenCalled();
  });
});
