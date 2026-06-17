import { beforeEach, describe, expect, it, vi } from "vitest";
import { createCodexExecutor } from "../src/executors/codex.js";
import { createStorage } from "../src/storage/index.js";
import type { OrchestratorConfig, StandardMessage } from "../src/types.js";
import { testCursorConfig, testRole, testSkillsConfig } from "./helpers.js";

const codexSdkMock = vi.hoisted(() => {
  const run = vi.fn();
  const startThread = vi.fn(() => ({ id: "thread-1", run }));
  const resumeThread = vi.fn(() => ({ id: "thread-1", run }));
  const Codex = vi.fn(() => ({ startThread, resumeThread }));
  return { Codex, run, startThread, resumeThread };
});

vi.mock("@openai/codex-sdk", () => ({
  Codex: codexSdkMock.Codex,
}));

const config = {
  codex: { defaultModel: null, maxConcurrentWorkspaces: 1 },
  cursor: testCursorConfig,
  skills: testSkillsConfig,
} as OrchestratorConfig;

const role = testRole({
  roleId: "pm",
  displayName: "pm",
  triggers: ["@pm"],
  workspace: "D:/repo",
  systemPrompt: "pm",
  runtime: "codex",
});

const message: StandardMessage = {
  updateId: 1,
  chatId: 100,
  userId: 200,
  messageId: 300,
  text: "@pm write plan",
  raw: {},
};

describe("createCodexExecutor", () => {
  beforeEach(() => {
    codexSdkMock.run.mockReset();
    codexSdkMock.startThread.mockClear();
    codexSdkMock.resumeThread.mockClear();
    codexSdkMock.Codex.mockClear();
    codexSdkMock.run.mockResolvedValue({ finalResponse: "done", threadId: "thread-1" });
  });

  it("passes the executor AbortSignal to Codex thread.run", async () => {
    const storage = createStorage(":memory:");
    const abort = new AbortController();
    const executor = createCodexExecutor(config, storage);

    const result = await executor.run(role, message, { signal: abort.signal });

    expect(result.text).toBe("done");
    expect(codexSdkMock.run).toHaveBeenCalledWith(expect.any(String), { signal: abort.signal });
    storage.close();
  });
});
