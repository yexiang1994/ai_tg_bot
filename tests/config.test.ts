import { describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { loadConfig, parseConfig } from "../src/config/index.js";

import { testCursorConfig, testRole, testSkillsConfig } from "./helpers.js";

const baseConfig = {
  telegram: {
    botTokenEnv: "TELEGRAM_BOT_TOKEN",
    ingress: { mode: "polling" },
    allowedChatIds: [],
    allowedUserIds: [],
  },
  storage: { sqlitePath: "./data/test.sqlite" },
  codex: { defaultModel: null, maxConcurrentWorkspaces: 2 },
  cursor: testCursorConfig,
  skills: testSkillsConfig,
  roles: [
    testRole({
      roleId: "frontend",
      displayName: "前端工程师",
      triggers: ["@frontend", "UI"],
      workspace: "D:/work/ai/product",
      systemPrompt: "你是前端工程师。",
      runtime: "codex",
    }),
  ],
};

describe("parseConfig", () => {
  it("rejects a missing Telegram bot token environment variable", () => {
    expect(() => parseConfig(baseConfig, {})).toThrow(/TELEGRAM_BOT_TOKEN/);
  });

  it("rejects roles without a workspace", () => {
    expect(() =>
      parseConfig(
        {
          ...baseConfig,
          roles: [{ ...baseConfig.roles[0], workspace: "" }],
        },
        { TELEGRAM_BOT_TOKEN: "token" },
      ),
    ).toThrow(/workspace/);
  });

  it("rejects duplicate role ids", () => {
    expect(() =>
      parseConfig(
        {
          ...baseConfig,
          roles: [baseConfig.roles[0], { ...baseConfig.roles[0] }],
        },
        { TELEGRAM_BOT_TOKEN: "token" },
      ),
    ).toThrow(/Duplicate roleId/);
  });

  it("loads multiple Telegram bots from environment variables", () => {
    const config = parseConfig(
      {
        ...baseConfig,
        telegram: {
          ingress: { mode: "polling" },
          allowedChatIds: [],
          allowedUserIds: [],
          defaultBotId: "product",
          bots: [
            { botId: "product", botTokenEnv: "TELEGRAM_PRODUCT_BOT_TOKEN", roleIds: ["pm"] },
            { botId: "frontend", botTokenEnv: "TELEGRAM_FRONTEND_BOT_TOKEN", roleIds: ["frontend"] },
          ],
        },
      },
      {
        TELEGRAM_PRODUCT_BOT_TOKEN: "product-token",
        TELEGRAM_FRONTEND_BOT_TOKEN: "frontend-token",
      },
    );

    expect(config.telegram.bots?.map((bot) => [bot.botId, bot.botToken])).toEqual([
      ["product", "product-token"],
      ["frontend", "frontend-token"],
    ]);
    expect(config.telegram.defaultBotId).toBe("product");
  });

  it("defaults Cursor SDK calls to Cursor's local default model", () => {
    const config = parseConfig(
      {
        ...baseConfig,
        cursor: undefined,
      },
      { TELEGRAM_BOT_TOKEN: "token" },
    );

    expect(config.cursor.defaultModel).toBe("default");
  });

  it("loads project allowlist workspaces", () => {
    const config = parseConfig(
      {
        ...baseConfig,
        projects: {
          root: "D:/work/ai/projects",
          defaultProjectId: "resume",
          allowCreateFromTelegram: true,
          items: [
            {
              projectId: "resume",
              name: "Resume",
              workspaces: {
                pm: "D:/work/ai/product-plans/resume",
                frontend: "D:/work/ai/resume-interface",
              },
            },
          ],
        },
      },
      { TELEGRAM_BOT_TOKEN: "token" },
    );

    expect(config.projects.defaultProjectId).toBe("resume");
    expect(config.projects.items[0].workspaces.frontend).toBe("D:/work/ai/resume-interface");
  });

  it("requires CURSOR_API_KEY when a role uses cursor runtime", () => {
    expect(() =>
      parseConfig(
        {
          ...baseConfig,
          roles: [
            testRole({
              roleId: "frontend",
              displayName: "前端工程师",
              triggers: ["@frontend"],
              workspace: "D:/work/ai/product",
              systemPrompt: "你是前端工程师。",
              runtime: "cursor",
            }),
          ],
        },
        { TELEGRAM_BOT_TOKEN: "token" },
      ),
    ).toThrow(/CURSOR_API_KEY/);
  });

  it("keeps team Cursor roles on the local GLM default model", () => {
    const config = loadConfig("config/orchestrator.team.yaml", {
      TELEGRAM_PRODUCT_BOT_TOKEN: "product-token",
      TELEGRAM_FRONTEND_BOT_TOKEN: "frontend-token",
      TELEGRAM_PROJECT_BOT_TOKEN: "project-token",
      TELEGRAM_PTEST_BOT_TOKEN: "ptest-token",
      TELEGRAM_ROBOT_TEST_BOT_TOKEN: "robot-test-token",
      CURSOR_API_KEY: "cursor-key",
    });

    expect(config.cursor.defaultModel).toBe("default");
    expect(config.cursor.localModelName).toBe("Pro/zai-org/GLM-5.1");
    expect(config.telegram.bots?.find((bot) => bot.botId === "robot_test")).toMatchObject({
      botToken: "robot-test-token",
      roleIds: ["robot_test"],
      username: "sys_robot_test_bot",
    });
    expect(
      Object.fromEntries(
        config.roles
          .filter((role) => ["frontend", "project", "ptest", "robot_test"].includes(role.roleId))
          .map((role) => [role.roleId, { runtime: role.runtime, model: role.cursor?.model }]),
      ),
    ).toEqual({
      frontend: { runtime: "cursor", model: "default" },
      project: { runtime: "cursor", model: "default" },
      ptest: { runtime: "cursor", model: "default" },
      robot_test: { runtime: "cursor", model: "default" },
    });
  });

  it("configures robot_test with the full flow test contract", () => {
    const config = loadConfig("config/orchestrator.team.yaml", {
      TELEGRAM_PRODUCT_BOT_TOKEN: "product-token",
      TELEGRAM_FRONTEND_BOT_TOKEN: "frontend-token",
      TELEGRAM_PROJECT_BOT_TOKEN: "project-token",
      TELEGRAM_PTEST_BOT_TOKEN: "ptest-token",
      TELEGRAM_ROBOT_TEST_BOT_TOKEN: "robot-test-token",
      CURSOR_API_KEY: "cursor-key",
    });

    const role = config.roles.find((candidate) => candidate.roleId === "robot_test");
    expect(role?.systemPrompt).toEqual(expect.stringContaining("Flow Test Plan"));
    expect(role?.systemPrompt).toEqual(expect.stringContaining("Execution Steps"));
    expect(role?.systemPrompt).toEqual(expect.stringContaining("Observations"));
    expect(role?.systemPrompt).toEqual(expect.stringContaining("Failure Analysis"));
    expect(role?.systemPrompt).toEqual(expect.stringContaining("@sys_product_bot"));
    expect(role?.systemPrompt).toEqual(expect.stringContaining("@sys_project_bot /dispatch"));
    expect(role?.systemPrompt).toEqual(expect.stringContaining("@sys_project_bot /progress"));
    expect(role?.systemPrompt).toEqual(expect.stringContaining("@sys_project_bot /tasks"));
    expect(role?.systemPrompt).toEqual(expect.stringContaining("Product Plan"));
    expect(role?.systemPrompt).toEqual(expect.stringContaining("Implementation Plan"));
    expect(role?.systemPrompt).toEqual(expect.stringContaining("Self-check: PASS"));
    expect(role?.systemPrompt).toEqual(expect.stringContaining("Test Plan"));
    expect(role?.systemPrompt).toEqual(expect.stringContaining("Test Report"));
    expect(role?.systemPrompt).toEqual(expect.stringContaining("Verdict: PASS"));
    expect(role?.systemPrompt).toEqual(expect.stringContaining("Verdict: FAIL"));
    expect(role?.systemPrompt).toEqual(expect.stringContaining("Reject: pm"));
    expect(role?.systemPrompt).toEqual(expect.stringContaining("Reject: frontend"));
    expect(role?.systemPrompt).toEqual(expect.stringContaining("taskId"));
  });

  it("team config points every role and project workspace at an existing folder", () => {
    const config = loadConfig("config/orchestrator.team.yaml", {
      TELEGRAM_PRODUCT_BOT_TOKEN: "product-token",
      TELEGRAM_FRONTEND_BOT_TOKEN: "frontend-token",
      TELEGRAM_PROJECT_BOT_TOKEN: "project-token",
      TELEGRAM_PTEST_BOT_TOKEN: "ptest-token",
      TELEGRAM_ROBOT_TEST_BOT_TOKEN: "robot-test-token",
      CURSOR_API_KEY: "cursor-key",
    });
    const workspaces = [
      ...config.roles.map((role) => [`role:${role.roleId}`, role.workspace] as const),
      ...config.projects.items.flatMap((project) =>
        Object.entries(project.workspaces).map(([roleId, workspace]) => [
          `project:${project.projectId}:${roleId}`,
          workspace,
        ] as const),
      ),
    ];

    expect(workspaces.filter(([, workspace]) => !existsSync(workspace))).toEqual([]);
  });
});
