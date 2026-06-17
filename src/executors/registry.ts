import type { OrchestratorConfig, RoleConfig, StandardMessage } from "../types.js";
import type { Storage } from "../storage/index.js";
import { createCodexExecutor } from "./codex.js";
import { createCursorExecutor } from "./cursor.js";
import type { RoleExecutor, RoleExecutorRegistry, RoleRunOptions } from "./types.js";

export function createRoleExecutorRegistry(
  config: OrchestratorConfig,
  storage: Storage,
  env: NodeJS.ProcessEnv = process.env,
): RoleExecutorRegistry {
  const codex = createCodexExecutor(config, storage);
  const apiKey = env[config.cursor.apiKeyEnv];
  const cursor = apiKey ? createCursorExecutor(config, storage, apiKey) : null;

  return {
    async run(role: RoleConfig, message: StandardMessage, options?: RoleRunOptions) {
      return resolveExecutor(role, codex, cursor).run(role, message, options);
    },
  };
}

export function resolveExecutor(
  role: RoleConfig,
  codex: RoleExecutor,
  cursor: RoleExecutor | null,
): RoleExecutor {
  const runtime = role.runtime ?? "cursor";

  if (runtime === "cursor") {
    if (!cursor) {
      throw new Error(
        `Role ${role.roleId} requires Cursor SDK but ${role.runtime} api key env is missing. ` +
          "Set CURSOR_API_KEY from https://cursor.com/dashboard/integrations",
      );
    }
    return cursor;
  }

  if (runtime === "codex") {
    return codex;
  }

  throw new Error(`Unknown runtime for role ${role.roleId}: ${runtime}`);
}

export function assertCursorRolesConfigured(config: OrchestratorConfig, env: NodeJS.ProcessEnv = process.env): void {
  const cursorRoles = config.roles.filter((role) => role.runtime === "cursor");
  if (cursorRoles.length === 0) {
    return;
  }

  const apiKey = env[config.cursor.apiKeyEnv];
  if (!apiKey?.trim()) {
    const roleIds = cursorRoles.map((role) => role.roleId).join(", ");
    throw new Error(
      `Missing ${config.cursor.apiKeyEnv} for cursor roles (${roleIds}). ` +
        "Create a key at https://cursor.com/dashboard/integrations",
    );
  }
}
