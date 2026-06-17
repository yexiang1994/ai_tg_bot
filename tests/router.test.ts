import { describe, expect, it } from "vitest";
import { routeMessageToRoles } from "../src/router/index.js";
import type { StandardMessage } from "../src/types.js";
import { testRole } from "./helpers.js";

const roles = [
  testRole({
    roleId: "frontend",
    displayName: "前端工程师",
    triggers: ["@frontend", "UI"],
    workspace: "D:/work/ai/frontend",
    systemPrompt: "frontend",
  }),
  testRole({
    roleId: "backend",
    displayName: "后端工程师",
    triggers: ["@backend", "API"],
    workspace: "D:/work/ai/backend",
    systemPrompt: "backend",
  }),
];

function message(text: string): StandardMessage {
  return {
    updateId: 1,
    chatId: 100,
    userId: 200,
    messageId: 300,
    text,
    raw: { update_id: 1 },
  };
}

describe("routeMessageToRoles", () => {
  it("matches a role by explicit mention trigger", () => {
    expect(routeMessageToRoles(message("@frontend 帮我改页面"), roles).map((role) => role.roleId)).toEqual([
      "frontend",
    ]);
  });

  it("matches multiple roles when a message contains multiple triggers", () => {
    expect(routeMessageToRoles(message("UI 调整后同步 API"), roles).map((role) => role.roleId)).toEqual([
      "frontend",
      "backend",
    ]);
  });

  it("returns no roles for unrelated text", () => {
    expect(routeMessageToRoles(message("今天先讨论排期"), roles)).toEqual([]);
  });
});
