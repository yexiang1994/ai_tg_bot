import type { OrchestratorConfig, RoleConfig, RoleCursorConfig } from "../types.js";
import type { Storage } from "../storage/index.js";
import { normalizeCursorExecutorError } from "./cursor-errors.js";
import { buildRolePrompt } from "./prompt.js";
import type { RoleExecutor, RoleRunOptions } from "./types.js";

type CursorAgentDefinition = {
  description: string;
  prompt: string;
  model?: "inherit" | { id: string };
};

type CursorAgentHandle = {
  agentId: string;
  send(prompt: string, options?: unknown): Promise<CursorRunHandle>;
  [Symbol.asyncDispose](): Promise<void>;
};

type CursorRunHandle = {
  wait(): Promise<{ status: string; id: string; result?: string | null }>;
  cancel?: () => Promise<void>;
};

export function createCursorExecutor(
  config: OrchestratorConfig,
  storage: Storage,
  apiKey: string,
): RoleExecutor {
  return {
    runtime: "cursor",
    async run(role, message, options?: RoleRunOptions) {
      try {
        console.log(`[executor:cursor] role=${role.roleId} workspace=${role.workspace}`);
        const { Agent, CursorAgentError } = await import("@cursor/sdk");
        const prompt = buildRolePrompt(config, role, message);
        const runtime = "cursor" as const;
        const cursorRole = resolveCursorRoleConfig(config, role);
        const agentOptions = buildCursorAgentOptions(config, role, cursorRole, apiKey);
        const existingThread =
          role.sessionPolicy === "per_role" ? storage.getRoleThread(role.roleId, runtime) : null;
        const existingAgentId =
          existingThread && existingThread.workspace === role.workspace ? existingThread.sessionId : null;

        let agent: CursorAgentHandle;
        try {
          agent = await openCursorAgent(Agent, existingAgentId, agentOptions, role.roleId);
        } catch (error) {
          if (error instanceof CursorAgentError) {
            throw new Error(`Cursor agent startup failed: ${error.message}`);
          }
          throw error;
        }

        try {
          let result: { status: string; id: string; result?: string | null };

          try {
            result = await runCursorAgent(agent, prompt, options?.signal);
          } catch (error) {
            if (!existingAgentId || role.sessionPolicy !== "per_role" || !isCursorRunTurnConflictError(error)) {
              throw error;
            }

            console.warn(
              `[executor:cursor] cursor run turn conflict for role=${role.roleId}; recreating local agent (${error instanceof Error ? error.message : String(error)})`,
            );
            storage.clearRoleThread(role.roleId, runtime);
            await disposeCursorAgent(agent);
            agent = await Agent.create(agentOptions);
            result = await runCursorAgent(agent, prompt, options?.signal);
          }

          if (result.status === "error") {
            throw new Error(`Cursor run failed: ${result.id}`);
          }

          const sessionId = agent.agentId;
          if (sessionId && role.sessionPolicy === "per_role") {
            storage.setRoleThread(role.roleId, runtime, sessionId, role.workspace);
          }

          return {
            text: extractCursorResultText(result),
            sessionId,
            runtime,
            raw: result,
          };
        } finally {
          if (role.sessionPolicy === "per_task") {
            await disposeCursorAgent(agent);
          }
        }
      } catch (error) {
        throw normalizeCursorExecutorError(error);
      }
    },
  };
}

async function openCursorAgent(
  Agent: {
    create(options: unknown): Promise<CursorAgentHandle>;
    resume(agentId: string, options: unknown): Promise<CursorAgentHandle>;
  },
  existingAgentId: string | null,
  agentOptions: unknown,
  roleId: string,
): Promise<CursorAgentHandle> {
  if (!existingAgentId) {
    return Agent.create(agentOptions);
  }

  try {
    return await Agent.resume(existingAgentId, agentOptions);
  } catch (error) {
    if (!isStaleCursorAgentError(error)) {
      throw error;
    }

    console.warn(
      `[executor:cursor] stale cursor session for role=${roleId}, creating new agent (${error instanceof Error ? error.message : String(error)})`,
    );
    return Agent.create(agentOptions);
  }
}

export function isStaleCursorAgentError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /not found/i.test(message) || /invalid agent/i.test(message);
}

export function isCursorActiveRunError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /already has active run/i.test(message);
}

export function isCursorRunTurnConflictError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /SQLITE_CONSTRAINT/i.test(message) && /UNIQUE constraint failed:\s*runs\.agent_id,\s*runs\.turn_num/i.test(message);
}

async function runCursorAgent(
  agent: CursorAgentHandle,
  prompt: string,
  signal: AbortSignal | undefined,
): Promise<{ status: string; id: string; result?: string | null }> {
  const run = await sendPromptWithRecovery(agent, prompt);
  return waitForCursorRun(run, signal);
}

async function sendPromptWithRecovery(agent: CursorAgentHandle, prompt: string): Promise<CursorRunHandle> {
  try {
    return await agent.send(prompt);
  } catch (error) {
    if (!isCursorActiveRunError(error)) {
      throw error;
    }

    console.warn(
      `[executor:cursor] active cursor run detected for agent=${agent.agentId}; forcing a new local run`,
    );
    return agent.send(prompt, { local: { force: true } });
  }
}

async function disposeCursorAgent(agent: CursorAgentHandle): Promise<void> {
  try {
    await agent[Symbol.asyncDispose]();
  } catch (error) {
    console.warn(
      `[executor:cursor] failed to dispose agent=${agent.agentId}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

async function waitForCursorRun(
  run: CursorRunHandle,
  signal: AbortSignal | undefined,
): Promise<{ status: string; id: string; result?: string | null }> {
  if (!signal) {
    return run.wait();
  }

  if (signal.aborted) {
    await cancelCursorRun(run);
    throw new Error("Cursor execution aborted");
  }

  return await new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      signal.removeEventListener("abort", onAbort);
    };
    const settle = (callback: () => void) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      callback();
    };
    const onAbort = () => {
      void cancelCursorRun(run).finally(() => {
        settle(() => reject(new Error("Cursor execution aborted")));
      });
    };

    signal.addEventListener("abort", onAbort, { once: true });
    run
      .wait()
      .then((result) => {
        settle(() => resolve(result));
      })
      .catch((error) => {
        settle(() => reject(error));
      });
  });
}

async function cancelCursorRun(run: CursorRunHandle): Promise<void> {
  if (!run.cancel) {
    return;
  }

  try {
    await run.cancel();
  } catch (error) {
    console.warn(
      `[executor:cursor] failed to cancel run: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function resolveCursorRoleConfig(config: OrchestratorConfig, role: RoleConfig): RoleCursorConfig {
  return {
    model: role.cursor?.model ?? config.cursor.defaultModel,
    settingSources: role.cursor?.settingSources ?? config.cursor.local.settingSources,
    agents: role.cursor?.agents,
  };
}

function buildCursorAgentOptions(
  config: OrchestratorConfig,
  role: RoleConfig,
  cursorRole: RoleCursorConfig,
  apiKey: string,
) {
  const modelId = cursorRole.model ?? config.cursor.defaultModel;
  const agents = mapCursorAgents(cursorRole.agents);
  const settingSources = (cursorRole.settingSources ?? config.cursor.local.settingSources) as Array<
    "project" | "user" | "team" | "mdm" | "plugins" | "all"
  >;

  return {
    apiKey,
    model: { id: modelId },
    local: {
      cwd: role.workspace,
      settingSources,
    },
    ...(agents ? { agents } : {}),
  };
}

function mapCursorAgents(
  agents: RoleCursorConfig["agents"],
): Record<string, { description: string; prompt: string; model?: "inherit" | { id: string } }> | undefined {
  if (!agents || Object.keys(agents).length === 0) {
    return undefined;
  }

  return Object.fromEntries(
    Object.entries(agents).map(([name, definition]) => [
      name,
      {
        description: definition.description,
        prompt: definition.prompt,
        model: (definition.model ?? "inherit") as "inherit" | { id: string },
      },
    ]),
  );
}

function extractCursorResultText(result: { result?: string | null }): string {
  return result.result?.trim() ?? "";
}
