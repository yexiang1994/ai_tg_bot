import { describe, expect, it } from "vitest";
import { buildCodexThreadOptions } from "../src/codex/index.js";
import { buildCodexPrompt } from "../src/codex/prompt.js";
import type { StandardMessage } from "../src/types.js";
import { testRole } from "./helpers.js";

describe("buildCodexPrompt", () => {
  it("includes role, workspace, and Telegram message context", () => {
    const role = testRole({
      roleId: "frontend",
      displayName: "前端工程师",
      triggers: ["@frontend"],
      workspace: "D:/work/ai/app",
      systemPrompt: "你是前端工程师。",
    });
    const message: StandardMessage = {
      updateId: 1,
      chatId: 2,
      userId: 3,
      messageId: 4,
      text: "@frontend 修复按钮",
      raw: {},
    };

    const prompt = buildCodexPrompt(role, message);

    expect(prompt).toContain("你是前端工程师。");
    expect(prompt).toContain("D:/work/ai/app");
    expect(prompt).toContain("@frontend 修复按钮");
    expect(prompt).toContain("允许在绑定 workspace 内修改代码");
  });
});

describe("buildCodexThreadOptions", () => {
  it("binds Codex execution to the role workspace with write sandbox defaults", () => {
    const role = testRole({
      roleId: "frontend",
      displayName: "前端工程师",
      triggers: ["@frontend"],
      workspace: "D:/work/ai/app",
      systemPrompt: "frontend",
    });

    expect(
      buildCodexThreadOptions(
        { defaultModel: "gpt-test", maxConcurrentWorkspaces: 2 },
        role,
      ),
    ).toEqual({
      workingDirectory: "D:/work/ai/app",
      skipGitRepoCheck: true,
      sandboxMode: "workspace-write",
      approvalPolicy: "never",
      model: "gpt-test",
    });
  });
});
