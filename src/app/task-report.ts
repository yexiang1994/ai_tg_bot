import type { RoleConfig, TaskRecord, TaskStatus } from "../types.js";

const STATUS_LABEL: Record<TaskStatus, string> = {
  queued: "排队中",
  running: "执行中",
  succeeded: "已完成",
  failed: "失败",
  skipped: "已跳过",
  blocked: "已阻塞",
};

export function isMeaningfulTask(task: TaskRecord, roleIds: string[]): boolean {
  if (task.roleId === "system") {
    return false;
  }

  if (task.status === "skipped") {
    return false;
  }

  if (roleIds.length === 0) {
    return true;
  }

  return roleIds.includes(task.roleId);
}

export function filterMeaningfulTasks(
  tasks: TaskRecord[],
  options: { roleIds: string[]; projectId: string | null; limit?: number },
): TaskRecord[] {
  const filtered = tasks.filter(
    (task) =>
      isMeaningfulTask(task, options.roleIds.length > 0 ? options.roleIds : tasks.map((t) => t.roleId)) &&
      (!options.projectId || task.projectId === options.projectId || !task.projectId),
  );

  return filtered.slice(-(options.limit ?? 8)).reverse();
}

export function roleDisplayName(roleId: string, roles: RoleConfig[]): string {
  return roles.find((role) => role.roleId === roleId)?.displayName ?? roleId;
}

export function formatStageLabel(stage: string): string {
  const labels: Record<string, string> = {
    intake: "接入",
    product_planning: "产品规划",
    ready_for_frontend: "待全栈开发",
    frontend_planning: "开发计划",
    frontend_implementation: "开发实施",
    frontend_self_check: "全栈自检",
    ready_for_qa: "待测试",
    qa_planning: "测试计划",
    qa_testing: "测试执行",
    qa_passed: "验收通过",
    rejected_to_pm: "打回产品",
    rejected_to_dev: "打回开发",
    done: "已完成",
    blocked: "已阻塞",
  };

  return labels[stage] ?? stage;
}

export function summarizeTaskDescription(text: string, maxLength = 72): string {
  let cleaned = text
    .replace(/@[a-zA-Z0-9_]+/g, " ")
    .replace(/^\/\w+(?:@[\w_]+)?\s*/i, "")
    .replace(/\b--direct\b/gi, "")
    .replace(/\s+/g, " ")
    .trim();

  const qaRejectIndex = cleaned.indexOf("QA 打回原因:");
  if (qaRejectIndex > 0) {
    cleaned = cleaned.slice(0, qaRejectIndex).trim();
  }

  const demandMatch = cleaned.match(/#需求\s*(.+)/i);
  if (demandMatch?.[1]) {
    cleaned = demandMatch[1].trim();
  }

  const dispatchMatch = cleaned.match(/^(?:项目总指挥已下达任务：|在 workspace 执行 git 操作: git |部署项目)/i);
  if (dispatchMatch) {
    cleaned = cleaned.replace(/^项目总指挥已下达任务：/, "").trim();
  }

  if (!cleaned) {
    return "（无文字描述）";
  }

  if (cleaned.length <= maxLength) {
    return cleaned;
  }

  return `${cleaned.slice(0, maxLength - 1)}…`;
}

function formatTaskBlock(task: TaskRecord, displayName: string): string {
  const lines = [
    `▸ ${displayName} (${task.roleId})`,
    `  任务: ${summarizeTaskDescription(task.text)}`,
    `  状态: ${STATUS_LABEL[task.status] ?? task.status}`,
    `  阶段: ${formatStageLabel(task.stage)}`,
  ];

  if (task.error) {
    lines.push(`  原因: ${task.error}`);
  }

  return lines.join("\n");
}

export function formatTaskListReply(
  tasks: TaskRecord[],
  roles: RoleConfig[],
  context: { projectId: string | null; projectName?: string | null; hiddenCount: number },
): string {
  if (tasks.length === 0) {
    return [
      "任务列表",
      context.projectId ? `项目: ${context.projectName ?? context.projectId}` : "项目: 未绑定",
      "",
      "当前没有可展示的有效任务。",
      context.hiddenCount > 0 ? `（已忽略 ${context.hiddenCount} 条系统内部记录）` : undefined,
    ]
      .filter((line): line is string => line !== undefined)
      .join("\n");
  }

  const header = [
    "任务列表",
    context.projectId ? `项目: ${context.projectName ?? context.projectId}` : "项目: 未绑定",
    `有效任务 ${tasks.length} 条`,
    "",
  ];

  const body = tasks.map((task) => formatTaskBlock(task, roleDisplayName(task.roleId, roles)));

  const footer =
    context.hiddenCount > 0
      ? ["", `已忽略 ${context.hiddenCount} 条系统跳过记录（如 @ 其他 bot 的消息）。`]
      : [];

  return [...header, ...body, ...footer].join("\n");
}

export function formatProgressReply(
  roles: RoleConfig[],
  tasks: TaskRecord[],
  context: { projectId: string | null; projectName?: string | null },
): string {
  const baseRoleOrder = ["pm", "frontend", "ptest", "project"];
  const roleOrder = [
    ...baseRoleOrder,
    ...roles.map((role) => role.roleId).filter((roleId) => !baseRoleOrder.includes(roleId)),
  ];
  const lines = [
    "项目进度",
    context.projectId ? `项目: ${context.projectName ?? context.projectId}` : "项目: 未绑定",
    "",
    "流水线:",
  ];

  for (const roleId of roleOrder) {
    const displayName = roleDisplayName(roleId, roles);
    const latest = tasks
      .filter(
        (task) =>
          task.roleId === roleId &&
          isMeaningfulTask(task, [roleId]) &&
          (!context.projectId || task.projectId === context.projectId || !task.projectId),
      )
      .at(-1);

    if (!latest) {
      lines.push(`  ${displayName}: 暂无任务`);
      continue;
    }

    lines.push(
      `  ${displayName}: ${STATUS_LABEL[latest.status] ?? latest.status} / ${formatStageLabel(latest.stage)}`,
      `    任务: ${summarizeTaskDescription(latest.text)}`,
    );
    if (latest.error) {
      lines.push(`    原因: ${latest.error}`);
    }
  }

  return lines.join("\n");
}
