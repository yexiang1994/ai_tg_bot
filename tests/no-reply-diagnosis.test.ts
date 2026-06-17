import { describe, expect, it } from "vitest";
import {
  diagnoseNoReply,
  formatNoReplyDiagnosis,
  formatSkipExplanation,
  isNoReplyQuestion,
  shouldExplainSkippedReply,
} from "../src/app/no-reply-diagnosis.js";
import type { StandardMessage, TaskRecord } from "../src/types.js";
import { testRole } from "./helpers.js";

function message(overrides: Partial<StandardMessage> = {}): StandardMessage {
  return {
    updateId: 1,
    chatId: 100,
    userId: 200,
    messageId: 300,
    text: "@sys_project_bot why no reply",
    sourceBotId: "project",
    raw: { update_id: 1 },
    ...overrides,
  };
}

function task(overrides: Partial<TaskRecord> = {}): TaskRecord {
  return {
    id: "task-1",
    updateId: 1,
    roleId: "project",
    workspace: "D:/repo",
    chatId: 100,
    userId: 200,
    messageId: 299,
    text: "analyze github project",
    status: "running",
    stage: "intake",
    attempts: 1,
    error: null,
    createdAt: "2026-06-15T10:00:00.000Z",
    updatedAt: "2026-06-15T10:00:00.000Z",
    ...overrides,
  };
}

const projectRole = testRole({
  roleId: "project",
  displayName: "project",
  triggers: ["@project"],
  workspace: "D:/repo",
  systemPrompt: "project",
});

describe("no-reply diagnosis", () => {
  it("detects no-reply questions", () => {
    expect(isNoReplyQuestion("why no reply")).toBe(true);
    expect(isNoReplyQuestion("no reply")).toBe(true);
    expect(isNoReplyQuestion("#demand build a login page")).toBe(false);
  });

  it("explains skip only when user addressed current bot", () => {
    expect(shouldExplainSkippedReply(message(), "no_trigger", true)).toBe(true);
    expect(shouldExplainSkippedReply(message({ text: "hello" }), "no_trigger", false)).toBe(false);
    expect(shouldExplainSkippedReply(message({ text: "/tasks" }), "global_denied", false)).toBe(true);
  });

  it("diagnoses running tasks", () => {
    const stale = task({
      updatedAt: new Date(Date.now() - 15 * 60_000).toISOString(),
    });
    const diagnosis = diagnoseNoReply({
      message: message(),
      roles: [projectRole],
      bots: [{ botId: "project", botToken: "x", botTokenEnv: "X", roleIds: ["project"], username: "sys_project_bot" }],
      sourceRoleIds: ["project"],
      tasks: [stale],
      addressedToAnotherBot: false,
      addressedToCurrentBot: true,
    });

    expect(diagnosis.reason).toBe("task_running");
    expect(formatNoReplyDiagnosis(diagnosis, [])).toContain("taskId: sk-1");
  });

  it("suggests the correct bot for mismatched demand messages", () => {
    const diagnosis = diagnoseNoReply({
      message: message({ text: "#需求 build a login page", sourceBotId: "project" }),
      roles: [],
      bots: [
        { botId: "product", botToken: "x", botTokenEnv: "X", roleIds: ["pm"], username: "sys_product_bot" },
        { botId: "project", botToken: "y", botTokenEnv: "Y", roleIds: ["project"], username: "sys_project_bot" },
      ],
      sourceRoleIds: ["project"],
      tasks: [],
      addressedToAnotherBot: false,
      addressedToCurrentBot: false,
    });

    expect(diagnosis.reason).toBe("wrong_bot_hint");
    expect(diagnosis.suggestion).toContain("@sys_product_bot");
  });

  it("formats skip explanations", () => {
    const text = formatSkipExplanation(
      "no_trigger",
      message({ text: "@sys_project_bot hello" }),
      [
        testRole({
          ...projectRole,
          triggers: ["@project", "#project"],
        }),
      ],
    );

    expect(text).toContain("@project");
  });
});
