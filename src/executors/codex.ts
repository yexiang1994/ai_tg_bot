import type { CodexConfig, OrchestratorConfig, RoleConfig, RoleRunResult, StandardMessage } from "../types.js";
import type { Storage } from "../storage/index.js";
import { buildRolePrompt } from "./prompt.js";
import type { RoleExecutor, RoleRunOptions } from "./types.js";

export function createCodexExecutor(
  config: OrchestratorConfig,
  storage: Storage,
): RoleExecutor {
  return {
    runtime: "codex",
    async run(role, message, options?: RoleRunOptions): Promise<RoleRunResult> {
      console.log(`[executor:codex] role=${role.roleId} workspace=${role.workspace}`);
      const prompt = buildRolePrompt(config, role, message);
      const sdk = await import("@openai/codex-sdk");
      const Client = (sdk as any).Codex ?? (sdk as any).CodexClient ?? (sdk as any).default;

      if (!Client) {
        throw new Error("Unable to find Codex client export from @openai/codex-sdk");
      }

      const client = new Client();
      const runtime = "codex" as const;
      const existingThread =
        role.sessionPolicy === "per_role" ? storage.getRoleThread(role.roleId, runtime) : null;
      const threadOptions = buildCodexThreadOptions(config.codex, role);
      const thread = await openThread(client, threadOptions, existingThread?.sessionId ?? null);
      const result = await runThread(thread, prompt, options);
      const text = extractResultText(result);
      const sessionId = extractThreadId(thread, result);

      if (sessionId && role.sessionPolicy === "per_role") {
        storage.setRoleThread(role.roleId, runtime, sessionId, role.workspace);
      }

      return {
        text,
        sessionId,
        runtime,
        raw: result,
      };
    },
  };
}

export function buildCodexThreadOptions(config: CodexConfig, role: RoleConfig): Record<string, unknown> {
  const model = role.codex?.model ?? config.defaultModel ?? undefined;
  return {
    workingDirectory: role.workspace,
    skipGitRepoCheck: true,
    sandboxMode: "workspace-write",
    approvalPolicy: "never",
    model: model ?? undefined,
  };
}

async function openThread(client: any, threadOptions: Record<string, unknown>, threadId: string | null): Promise<any> {
  if (threadId && typeof client.resumeThread === "function") {
    return client.resumeThread(threadId, threadOptions);
  }

  if (threadId && typeof client.thread === "function") {
    return client.thread(threadId, threadOptions);
  }

  if (typeof client.startThread === "function") {
    return client.startThread(threadOptions);
  }

  if (typeof client.createThread === "function") {
    return client.createThread(threadOptions);
  }

  if (typeof client.run === "function") {
    return client;
  }

  throw new Error("Codex SDK client does not expose a supported thread API");
}

async function runThread(thread: any, prompt: string, options?: RoleRunOptions): Promise<unknown> {
  if (typeof thread.run === "function") {
    return options?.signal ? thread.run(prompt, { signal: options.signal }) : thread.run(prompt);
  }

  if (typeof thread.prompt === "function") {
    return thread.prompt(prompt);
  }

  throw new Error("Codex SDK thread does not expose a supported run API");
}

function extractResultText(result: any): string {
  if (typeof result === "string") {
    return result;
  }

  return (
    result?.finalResponse ??
    result?.text ??
    result?.message ??
    result?.output_text ??
    JSON.stringify(result)
  );
}

function extractThreadId(thread: any, result: any): string | undefined {
  return result?.threadId ?? result?.thread_id ?? thread?.id ?? thread?.threadId ?? thread?.thread_id;
}
