import { describe, expect, it, vi } from "vitest";
import { createStorage } from "../src/storage/index.js";
import { resolveExecutor } from "../src/executors/registry.js";
import { createCodexExecutor } from "../src/executors/codex.js";
import { testRole } from "./helpers.js";
import type { OrchestratorConfig } from "../src/types.js";
import { testCursorConfig, testSkillsConfig } from "./helpers.js";

const orchestratorConfig = {
  codex: { defaultModel: null, maxConcurrentWorkspaces: 1 },
  cursor: testCursorConfig,
  skills: testSkillsConfig,
} as OrchestratorConfig;

describe("resolveExecutor", () => {
  it("routes codex roles to the codex executor", () => {
    const storage = createStorage(":memory:");
    const codex = createCodexExecutor(orchestratorConfig, storage);
    const role = testRole({
      roleId: "pm",
      displayName: "产品经理",
      triggers: ["@pm"],
      workspace: "D:/work/ai/product-plans",
      systemPrompt: "pm",
      runtime: "codex",
    });

    expect(resolveExecutor(role, codex, null)).toBe(codex);
    storage.close();
  });

  it("routes cursor roles to the cursor executor when configured", () => {
    const storage = createStorage(":memory:");
    const codex = createCodexExecutor(orchestratorConfig, storage);
    const cursor = { runtime: "cursor" as const, run: vi.fn() };
    const role = testRole({
      roleId: "frontend",
      displayName: "前端工程师",
      triggers: ["@frontend"],
      workspace: "D:/work/ai/frontend-app",
      systemPrompt: "frontend",
      runtime: "cursor",
    });

    expect(resolveExecutor(role, codex, cursor)).toBe(cursor);
    storage.close();
  });
});
