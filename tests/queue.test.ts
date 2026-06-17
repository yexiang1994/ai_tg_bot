import { describe, expect, it, vi } from "vitest";
import { WorkspaceTaskQueue } from "../src/queue/index.js";
import type { TaskRecord } from "../src/types.js";

function task(id: string, workspace: string): TaskRecord {
  return {
    id,
    updateId: 1,
    roleId: id,
    workspace,
    chatId: 10,
    userId: 20,
    messageId: 30,
    text: id,
    status: "queued",
    stage: "intake",
    attempts: 0,
    createdAt: "now",
    updatedAt: "now",
  };
}

describe("WorkspaceTaskQueue", () => {
  it("runs tasks for the same workspace serially", async () => {
    const queue = new WorkspaceTaskQueue({ maxConcurrentWorkspaces: 2 });
    const events: string[] = [];

    queue.enqueue(task("a", "D:/repo"));
    queue.enqueue(task("b", "D:/repo"));

    await queue.drain(async (queuedTask) => {
      events.push(`start:${queuedTask.id}`);
      await Promise.resolve();
      events.push(`end:${queuedTask.id}`);
    });

    expect(events).toEqual(["start:a", "end:a", "start:b", "end:b"]);
  });

  it("allows tasks for different workspaces to overlap", async () => {
    const queue = new WorkspaceTaskQueue({ maxConcurrentWorkspaces: 2 });
    const events: string[] = [];

    queue.enqueue(task("a", "D:/repo-a"));
    queue.enqueue(task("b", "D:/repo-b"));

    await queue.drain(async (queuedTask) => {
      events.push(`start:${queuedTask.id}`);
      await new Promise((resolve) => setTimeout(resolve, queuedTask.id === "a" ? 20 : 0));
      events.push(`end:${queuedTask.id}`);
    });

    expect(events).toEqual(["start:a", "start:b", "end:b", "end:a"]);
  });

  it("continues draining when a processor throws", async () => {
    const queue = new WorkspaceTaskQueue({ maxConcurrentWorkspaces: 1 });
    const events: string[] = [];

    queue.enqueue(task("a", "D:/repo"));
    queue.enqueue(task("b", "D:/repo"));

    await queue.drain(async (queuedTask) => {
      events.push(queuedTask.id);
      if (queuedTask.id === "a") {
        throw new Error("boom");
      }
    });

    expect(events).toEqual(["a", "b"]);
  });

  it("starts tasks enqueued while a drain is active when capacity is available", async () => {
    const queue = new WorkspaceTaskQueue({ maxConcurrentWorkspaces: 2 });
    const events: string[] = [];
    let releaseA: (() => void) | undefined;

    queue.enqueue(task("a", "D:/repo-a"));
    const drainPromise = queue.drain(async (queuedTask) => {
      events.push(`start:${queuedTask.id}`);
      if (queuedTask.id === "a") {
        await new Promise<void>((resolve) => {
          releaseA = resolve;
        });
      }
      events.push(`end:${queuedTask.id}`);
    });

    try {
      await vi.waitFor(() => expect(events).toContain("start:a"));

      queue.enqueue(task("b", "D:/repo-b"));

      await vi.waitFor(() => expect(events).toContain("start:b"), { timeout: 100 });
    } finally {
      releaseA?.();
      await drainPromise;
    }
  });
});
