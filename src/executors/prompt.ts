import type { OrchestratorConfig, RoleConfig, StandardMessage } from "../types.js";
import { formatSkillInstructions } from "../skills/index.js";

const emptySkillsConfig = {
  skills: { roots: [], perRole: {} },
} as Pick<OrchestratorConfig, "skills">;

export function buildRolePrompt(
  config: Pick<OrchestratorConfig, "skills">,
  role: RoleConfig,
  message: StandardMessage,
): string {
  const skillSection = formatSkillInstructions(config as OrchestratorConfig, role);

  return [
    role.systemPrompt.trim(),
    "",
    `角色: ${role.displayName} (${role.roleId})`,
    `运行时: ${role.runtime}`,
    `绑定 workspace: ${role.workspace}`,
    "执行策略: 允许在绑定 workspace 内修改代码；不要访问或修改其他 workspace。",
    skillSection ? "" : undefined,
    skillSection || undefined,
    "",
    "Telegram 消息上下文:",
    `- chatId: ${message.chatId}`,
    `- userId: ${message.userId ?? "unknown"}`,
    `- messageId: ${message.messageId}`,
    message.threadId === undefined ? undefined : `- threadId: ${message.threadId}`,
    "",
    "用户消息:",
    message.text,
  ]
    .filter((line): line is string => line !== undefined)
    .join("\n");
}

/** @deprecated use buildRolePrompt with full config */
export function buildCodexPrompt(role: RoleConfig, message: StandardMessage): string {
  return buildRolePrompt(emptySkillsConfig, role, message);
}
