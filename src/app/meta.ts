import type { OrchestratorConfig, RoleConfig, TaskRecord } from "../types.js";

export function isWorkIntentMessage(text: string): boolean {
  return /#需求|#测试|#项目|#前端|#全栈|product plan|implementation plan|test plan|部署|验收|prd|--direct|\/dispatch|\/deploy|\/git|\/project\s+(set|create)|制定.{0,8}计划|开始.{0,8}开发|执行.{0,8}测试|修复|实现|开发任务/i.test(
    text,
  );
}

export function isRoleMetaQuestion(text: string): boolean {
  if (isWorkIntentMessage(text)) {
    return false;
  }

  return /你是什么模型|什么模型|哪个大?模型|用的什么模型|基于什么模型|what model|which model|你是谁|你是什么角色|你负责什么|你的职责|职责是什么|角色是什么|who are you|what are you|what.*role|responsibilit|你能做什么|你会什么|你叫什么/i.test(
    text,
  );
}

export function isRoleModelQuestion(text: string): boolean {
  return /什么模型|哪个大?模型|用的什么模型|基于什么模型|what model|which model/i.test(text);
}

export function resolveRoleModel(role: RoleConfig, config: OrchestratorConfig): string {
  if (role.runtime === "cursor") {
    return role.cursor?.model ?? config.cursor.defaultModel;
  }

  return role.codex?.model ?? config.codex.defaultModel ?? "Codex SDK default";
}

export function summarizePipeline(tasks: TaskRecord[], projectId: string | null): string | null {
  const relevant = tasks.filter((task) => !projectId || task.projectId === projectId || !task.projectId);
  if (relevant.length === 0) {
    return null;
  }

  const roleIds = ["pm", "frontend", "ptest", "project"];
  const lines = roleIds.map((roleId) => {
    const latest = relevant.filter((task) => task.roleId === roleId).at(-1);
    return latest ? `${roleId}: ${latest.stage}/${latest.status}` : null;
  }).filter((line): line is string => line !== null);

  return lines.length > 0 ? lines.join(" | ") : null;
}

export function buildRoleMetaReply(
  roles: RoleConfig[],
  messageText: string,
  config: OrchestratorConfig,
  context: {
    workspaceFor: (role: RoleConfig) => string;
    projectId: string | null;
    pipelineSummary: string | null;
  },
): string {
  const emphasizeModel = isRoleModelQuestion(messageText);

  return roles
    .map((role) => {
      const model = resolveRoleModel(role, config);
      const runtimeLabel = role.runtime === "cursor" ? "Cursor SDK (local)" : "Codex SDK";
      const lines = [
        `[${role.displayName}]`,
        `roleId: ${role.roleId}`,
        `runtime: ${role.runtime} (${runtimeLabel})`,
        `model: ${model}`,
        role.runtime === "cursor" && config.cursor.localModelName
          ? `localModel: ${config.cursor.localModelName}`
          : undefined,
        `workspace: ${context.workspaceFor(role)}`,
      ].filter((line): line is string => line !== undefined);

      if (context.projectId) {
        lines.push(`project: ${context.projectId}`);
      }

      if (context.pipelineSummary && role.orchestratorAdmin) {
        lines.push(`pipeline: ${context.pipelineSummary}`);
      }

      if (role.orchestratorAdmin) {
        lines.push("commands: /project /progress /conversation /files /dispatch /deploy /git /tasks /why");
      }

      if (emphasizeModel) {
        lines.push(
          role.runtime === "cursor"
            ? "说明: 我是绑定到该角色的 Cursor 本地 Agent，不是群里的通用聊天机器人。"
            : "说明: 我是绑定到该角色的 Codex Agent，按 Product Plan 工作。",
        );
      } else {
        const duty = role.systemPrompt.trim().split(/\n/).find((line) => line.trim()) ?? role.systemPrompt.trim();
        lines.push(`职责: ${duty.slice(0, 120)}`);
      }

      return lines.join("\n");
    })
    .join("\n\n");
}
