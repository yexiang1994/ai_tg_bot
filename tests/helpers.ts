import type { OrchestratorConfig, RoleConfig } from "../src/types.js";

export const testCursorConfig: OrchestratorConfig["cursor"] = {
  apiKeyEnv: "CURSOR_API_KEY",
  defaultModel: "default",
  timeoutSeconds: 600,
  local: { settingSources: ["project", "user"] },
};

export const testSkillsConfig: OrchestratorConfig["skills"] = {
  roots: [],
  perRole: {},
};

export function testRole(overrides: Partial<RoleConfig> & Pick<RoleConfig, "roleId" | "displayName" | "triggers" | "workspace" | "systemPrompt">): RoleConfig {
  return {
    allowedChatIds: [],
    allowedUserIds: [],
    runtime: "codex",
    sessionPolicy: "per_role",
    codexThreadPolicy: "per_role",
    ...overrides,
  };
}
