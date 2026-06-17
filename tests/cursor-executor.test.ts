import { beforeEach, describe, expect, it, vi } from "vitest";
import { createStorage } from "../src/storage/index.js";
import {
  createCursorExecutor,
  isCursorActiveRunError,
  isCursorRunTurnConflictError,
  isStaleCursorAgentError,
} from "../src/executors/cursor.js";
import type { OrchestratorConfig, StandardMessage } from "../src/types.js";
import { testCursorConfig, testRole, testSkillsConfig } from "./helpers.js";

const cursorSdkMock = vi.hoisted(() => {
  class CursorAgentError extends Error {}
  return {
    create: vi.fn(),
    resume: vi.fn(),
    CursorAgentError,
  };
});

vi.mock("@cursor/sdk", () => ({
  Agent: {
    create: cursorSdkMock.create,
    resume: cursorSdkMock.resume,
  },
  CursorAgentError: cursorSdkMock.CursorAgentError,
}));

const config = {
  codex: { defaultModel: null, maxConcurrentWorkspaces: 1 },
  cursor: testCursorConfig,
  skills: testSkillsConfig,
} as OrchestratorConfig;

const role = testRole({
  roleId: "frontend",
  displayName: "frontend",
  triggers: ["@frontend"],
  workspace: "D:/repo",
  systemPrompt: "frontend",
  runtime: "cursor",
});

const message: StandardMessage = {
  updateId: 1,
  chatId: 100,
  userId: 200,
  messageId: 300,
  text: "@frontend fix button",
  raw: {},
};

describe("cursor executor helpers", () => {
  beforeEach(() => {
    cursorSdkMock.create.mockReset();
    cursorSdkMock.resume.mockReset();
  });

  it("detects stale cursor agent errors", () => {
    expect(isStaleCursorAgentError(new Error("Agent agent-123 not found"))).toBe(true);
    expect(isStaleCursorAgentError(new Error("Invalid agent id"))).toBe(true);
    expect(isStaleCursorAgentError(new Error("network timeout"))).toBe(false);
  });

  it("detects active run errors", () => {
    expect(isCursorActiveRunError(new Error("Agent agent-123 already has active run"))).toBe(true);
    expect(isCursorActiveRunError(new Error("network timeout"))).toBe(false);
  });

  it("detects Cursor run turn sqlite constraint errors", () => {
    expect(isCursorRunTurnConflictError(new Error("SQLITE_CONSTRAINT: UNIQUE constraint failed: runs.agent_id, runs.turn_num"))).toBe(true);
    expect(isCursorRunTurnConflictError(new Error("UNIQUE constraint failed: other.table"))).toBe(false);
  });

  it("creates Cursor agents with Cursor's local default model", async () => {
    const storage = createStorage(":memory:");
    const wait = vi.fn().mockResolvedValue({ status: "finished", id: "run-1", result: "done" });
    cursorSdkMock.create.mockResolvedValue({
      agentId: "agent-1",
      send: vi.fn().mockResolvedValue({ wait }),
      [Symbol.asyncDispose]: vi.fn(),
    });

    const executor = createCursorExecutor(config, storage, "cursor-key");
    await executor.run(role, message);

    expect(cursorSdkMock.create).toHaveBeenCalledWith(
      expect.objectContaining({ model: { id: "default" } }),
    );
    storage.close();
  });

  it("forces a new local send when a resumed Cursor agent has an active run", async () => {
    const storage = createStorage(":memory:");
    storage.setRoleThread(role.roleId, "cursor", "agent-1", role.workspace);
    const wait = vi.fn().mockResolvedValue({ status: "finished", id: "run-2", result: "done" });
    const send = vi
      .fn()
      .mockRejectedValueOnce(new Error("Agent agent-1 already has active run"))
      .mockResolvedValueOnce({ wait });
    cursorSdkMock.resume.mockResolvedValue({
      agentId: "agent-1",
      send,
      [Symbol.asyncDispose]: vi.fn(),
    });

    const executor = createCursorExecutor(config, storage, "cursor-key");
    const result = await executor.run(role, message);

    expect(result.text).toBe("done");
    expect(send).toHaveBeenNthCalledWith(1, expect.any(String));
    expect(send).toHaveBeenNthCalledWith(2, expect.any(String), { local: { force: true } });
    storage.close();
  });

  it("recreates a resumed Cursor agent once when run turn storage conflicts", async () => {
    const storage = createStorage(":memory:");
    storage.setRoleThread(role.roleId, "cursor", "agent-old", role.workspace);
    const oldAgent = {
      agentId: "agent-old",
      send: vi.fn().mockRejectedValue(new Error("SQLITE_CONSTRAINT: UNIQUE constraint failed: runs.agent_id, runs.turn_num")),
      [Symbol.asyncDispose]: vi.fn(),
    };
    const wait = vi.fn().mockResolvedValue({ status: "finished", id: "run-new", result: "done after recreate" });
    const newAgent = {
      agentId: "agent-new",
      send: vi.fn().mockResolvedValue({ wait }),
      [Symbol.asyncDispose]: vi.fn(),
    };
    cursorSdkMock.resume.mockResolvedValue(oldAgent);
    cursorSdkMock.create.mockResolvedValue(newAgent);

    const executor = createCursorExecutor(config, storage, "cursor-key");
    const result = await executor.run(role, message);

    expect(result.text).toBe("done after recreate");
    expect(oldAgent.send).toHaveBeenCalledOnce();
    expect(cursorSdkMock.create).toHaveBeenCalledOnce();
    expect(newAgent.send).toHaveBeenCalledOnce();
    expect(storage.getRoleThread(role.roleId, "cursor")).toEqual({
      sessionId: "agent-new",
      workspace: role.workspace,
    });
    storage.close();
  });

  it("cancels the current Cursor run when the executor signal is aborted", async () => {
    const storage = createStorage(":memory:");
    const cancel = vi.fn().mockResolvedValue(undefined);
    const wait = vi.fn(() => new Promise(() => undefined));
    cursorSdkMock.create.mockResolvedValue({
      agentId: "agent-1",
      send: vi.fn().mockResolvedValue({ wait, cancel }),
      [Symbol.asyncDispose]: vi.fn(),
    });
    const abort = new AbortController();
    const executor = createCursorExecutor(config, storage, "cursor-key");

    const runPromise = executor.run(role, message, { signal: abort.signal });
    await Promise.resolve();
    await Promise.resolve();
    abort.abort(new Error("timeout"));

    await expect(runPromise).rejects.toThrow("Cursor execution aborted");
    expect(cancel).toHaveBeenCalledOnce();
    storage.close();
  });
});
