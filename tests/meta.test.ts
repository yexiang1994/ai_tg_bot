import { describe, expect, it } from "vitest";
import { isRoleMetaQuestion, isWorkIntentMessage, buildRoleMetaReply } from "../src/app/meta.js";
import { testCursorConfig, testRole } from "./helpers.js";

describe("role meta questions", () => {
  it("detects model questions but not work tasks", () => {
    expect(isRoleMetaQuestion("@sys_ptest_bot 你是什么模型")).toBe(true);
    expect(isRoleMetaQuestion("@sys_web_bot 你是哪个大模型")).toBe(true);
    expect(isRoleMetaQuestion("@sys_project_bot 你是什么角色")).toBe(true);
    expect(isWorkIntentMessage("#需求 做一个登录页")).toBe(true);
    expect(isRoleMetaQuestion("#需求 做一个登录页")).toBe(false);
    expect(isRoleMetaQuestion("@sys_ptest_bot 执行测试计划")).toBe(false);
  });

  it("builds runtime-aware reply", () => {
    const text = buildRoleMetaReply(
      [
        testRole({
          roleId: "ptest",
          displayName: "测试工程师",
          runtime: "cursor",
          cursor: { model: "default" },
          triggers: ["@ptest"],
          workspace: "D:/qa",
          systemPrompt: "你是测试工程师，负责验收。",
        }),
      ],
      "你是什么模型",
      {
        codex: { defaultModel: null, maxConcurrentWorkspaces: 1 },
        cursor: { ...testCursorConfig, localModelName: "Pro/zai-org/GLM-5.1" },
      } as any,
      {
        workspaceFor: (role) => role.workspace,
        projectId: "demo-app",
        pipelineSummary: "pm: product_planning/succeeded",
      },
    );

    expect(text).toContain("测试工程师");
    expect(text).toContain("runtime: cursor");
    expect(text).toContain("model: default");
    expect(text).toContain("Pro/zai-org/GLM-5.1");
    expect(text).toContain("project: demo-app");
    expect(text).toContain("Cursor 本地 Agent");
  });
});
