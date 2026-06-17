import type { RoleConfig, StandardMessage, TaskRecord, TelegramBotConfig } from "../types.js";
import { formatStageLabel, roleDisplayName, summarizeTaskDescription } from "./task-report.js";
import { formatTaskId } from "./task-ids.js";

export type NoReplyReason =
  | "addressed_other_bot"
  | "global_denied"
  | "no_trigger"
  | "role_denied"
  | "task_running"
  | "task_queued"
  | "task_failed"
  | "task_interrupted"
  | "wrong_bot_hint"
  | "awaiting_pipeline"
  | "completed"
  | "no_record";

export type SkipReason = "global_denied" | "no_trigger" | "role_denied";

export interface NoReplyDiagnosis {
  reason: NoReplyReason;
  summary: string;
  suggestion: string;
  relatedTask?: TaskRecord;
}

export interface DiagnoseNoReplyContext {
  message: StandardMessage;
  roles: RoleConfig[];
  bots: TelegramBotConfig[];
  sourceRoleIds: string[];
  tasks: TaskRecord[];
  addressedToAnotherBot: boolean;
  addressedToCurrentBot: boolean;
  staleRunningMinutes?: number;
}

const STALE_RUNNING_MINUTES = 10;

export function isNoReplyQuestion(text: string): boolean {
  return /怎么(没|没有)回复|为何(没|没有)回复|为什么(没|没有)回复|怎么不回|没有反应|没反应|是不是卡(住|了)|为什么卡住|卡在哪里|还在(跑|执行)吗|处理完了吗|怎么没动静|why.*no.*reply|no.*reply/i.test(
    text,
  );
}

export function shouldExplainSkippedReply(
  message: StandardMessage,
  skipReason: SkipReason,
  addressedToCurrentBot: boolean,
): boolean {
  if (skipReason === "global_denied") {
    return addressedToCurrentBot || message.text.trim().startsWith("/");
  }

  return addressedToCurrentBot;
}

export function formatSkipExplanation(skipReason: SkipReason, message: StandardMessage, roles: RoleConfig[]): string {
  const lines = ["未处理此消息", ""];

  switch (skipReason) {
    case "global_denied":
      lines.push("原因: 当前群或用户不在 orchestrator 白名单（allowedChatIds / allowedUserIds）。");
      lines.push(`chatId: ${message.chatId}`, `userId: ${message.userId ?? "unknown"}`);
      lines.push("建议: 在配置中加入该群/用户，或使用 /id 查看 ID 后更新配置。");
      break;
    case "no_trigger":
      lines.push("原因: 消息未匹配本 bot 的角色触发词。");
      lines.push(`本 bot 可用触发词: ${formatTriggerHints(roles)}`);
      lines.push("建议: @ 本 bot 并说明任务，或使用正确 bot（#需求 → @sys_product_bot）。");
      break;
    case "role_denied":
      lines.push("原因: 消息匹配了角色，但该角色的 allowedChatIds / allowedUserIds 拒绝了此消息。");
      lines.push("建议: 检查 orchestrator 配置中的角色白名单。");
      break;
  }

  return lines.join("\n");
}

export function diagnoseNoReply(context: DiagnoseNoReplyContext): NoReplyDiagnosis {
  if (context.addressedToAnotherBot) {
    return {
      reason: "addressed_other_bot",
      summary: "此消息 @ 了其他 bot，当前 bot 按设计不会回复。",
      suggestion: "请向被 @ 的 bot 追问，或改 @ 当前 bot 重新发送。",
    };
  }

  const wrongBot = detectWrongBotHint(context.message.text, context.sourceRoleIds, context.bots);
  if (wrongBot) {
    return {
      reason: "wrong_bot_hint",
      summary: `消息类型更适合由 ${wrongBot.botLabel} 处理。`,
      suggestion: `请改用 ${wrongBot.mention} 发送，例如：${wrongBot.example}`,
    };
  }

  const relatedTasks = findRelatedTasks(context);
  const relatedTask = relatedTasks[0];

  if (relatedTask) {
    return diagnoseFromTask(relatedTask, context.staleRunningMinutes ?? STALE_RUNNING_MINUTES);
  }

  if (!context.addressedToCurrentBot && context.sourceRoleIds.length > 0) {
    const mention = botMentionForRoleIds(context.bots, context.sourceRoleIds);
    return {
      reason: "no_trigger",
      summary: "群消息未 @ 本 bot，且未匹配触发词，因此不会回复。",
      suggestion: mention
        ? `请使用 ${mention} 并描述任务，或发送带触发词的消息（如 #需求、#项目）。`
        : "请 @ 本 bot 并描述任务。",
    };
  }

  return {
    reason: "no_record",
    summary: "未找到与这条消息关联的任务记录。",
    suggestion: "可发送 /tasks 查看最近任务，或重新 @ 本 bot 发送需求。",
  };
}

export function formatNoReplyDiagnosis(diagnosis: NoReplyDiagnosis, roles: RoleConfig[]): string {
  const lines = ["无回复诊断", "", diagnosis.summary];

  if (diagnosis.relatedTask) {
    const task = diagnosis.relatedTask;
    lines.push(
      "",
      "关联任务:",
      `  角色: ${roleDisplayName(task.roleId, roles)} (${task.roleId})`,
      `  描述: ${summarizeTaskDescription(task.text)}`,
      `  状态: ${task.status}`,
      `  阶段: ${formatStageLabel(task.stage)}`,
    );
    if (task.error) {
      lines.push(`  错误: ${task.error}`);
    }
    lines.push(`  taskId: ${formatTaskId(task.id)}`);
  }

  lines.push("", `建议: ${diagnosis.suggestion}`);
  return lines.join("\n");
}

function diagnoseFromTask(task: TaskRecord, staleRunningMinutes: number): NoReplyDiagnosis {
  if (task.status === "running") {
    const ageMinutes = taskAgeMinutes(task.updatedAt);
    if (ageMinutes >= staleRunningMinutes) {
      const interrupted = task.error?.includes("进程重启中断");
      if (interrupted) {
        return {
          reason: "task_interrupted",
          summary: "任务因 orchestrator 重启被中断，状态已标为失败。",
          suggestion: "请重新发送同一条需求。",
          relatedTask: task,
        };
      }

      return {
        reason: "task_running",
        summary: `任务仍在执行中，已运行约 ${ageMinutes} 分钟，可能卡住或 Cursor/Codex 较慢。`,
        suggestion: "发送 /progress 或 /tasks 查看；若长时间无进展，可重启 orchestrator 后重发。",
        relatedTask: task,
      };
    }

    return {
      reason: "task_running",
      summary: `任务正在执行中（约 ${Math.max(ageMinutes, 1)} 分钟），完成后会回复。`,
      suggestion: "若已收到「已收到任务」提示，请耐心等待；可用 /tasks 查看状态。",
      relatedTask: task,
    };
  }

  if (task.status === "queued") {
    return {
      reason: "task_queued",
      summary: "任务已入队，等待同 workspace 的前序任务完成（串行执行）。",
      suggestion: "请稍候；可用 /tasks 查看排队情况。",
      relatedTask: task,
    };
  }

  if (task.status === "failed" || task.status === "blocked") {
    const interrupted = task.error?.includes("进程重启中断");
    return {
      reason: interrupted ? "task_interrupted" : "task_failed",
      summary: interrupted ? "任务因进程重启中断而失败。" : `任务已失败：${task.error ?? "未知错误"}`,
      suggestion: interrupted ? "请重新发送需求。" : "请根据错误信息修复后重新发送，或 /tasks 查看详情。",
      relatedTask: task,
    };
  }

  if (task.status === "skipped") {
    return diagnoseFromSkippedTask(task);
  }

  if (task.status === "succeeded") {
    const awaiting = isAwaitingPipelineStage(task.stage);
    if (awaiting) {
      return {
        reason: "awaiting_pipeline",
        summary: `本角色步骤已完成（${formatStageLabel(task.stage)}），流水线等待下一角色接手。`,
        suggestion: "发送 /progress 查看全链路；若长时间无后续，检查下一角色 bot 是否正常。",
        relatedTask: task,
      };
    }

    return {
      reason: "completed",
      summary: "关联任务已完成，回复应已在上方消息中。",
      suggestion: "若未看到结果，向上滚动查找带 Path/Git 的回复，或发送 /tasks。",
      relatedTask: task,
    };
  }

  return {
    reason: "no_record",
    summary: "找到任务但状态无法判断。",
    suggestion: "发送 /status <taskId> 查看详情。",
    relatedTask: task,
  };
}

function diagnoseFromSkippedTask(task: TaskRecord): NoReplyDiagnosis {
  const error = task.error ?? "";

  if (error.includes("another Telegram bot")) {
    return {
      reason: "addressed_other_bot",
      summary: "消息 @ 了其他 bot，本 bot 未处理。",
      suggestion: "请向被 @ 的 bot 发送，或使用 /why 让目标 bot 诊断。",
      relatedTask: task,
    };
  }

  if (error.includes("global Telegram allow list")) {
    return {
      reason: "global_denied",
      summary: "消息被全局白名单拒绝。",
      suggestion: "联系管理员将 chatId/userId 加入配置白名单。",
      relatedTask: task,
    };
  }

  if (error.includes("role allow list")) {
    return {
      reason: "role_denied",
      summary: "消息被角色级白名单拒绝。",
      suggestion: "检查 orchestrator 配置中该角色的 allowedChatIds / allowedUserIds。",
      relatedTask: task,
    };
  }

  if (error.includes("no role triggers")) {
    return {
      reason: "no_trigger",
      summary: "消息未匹配任何角色触发词。",
      suggestion: "请 @ 正确的 bot 或使用 #需求、#项目 等触发词。",
      relatedTask: task,
    };
  }

  return {
    reason: "no_record",
    summary: `消息被跳过：${error || "未知原因"}`,
    suggestion: "请调整消息后重试，或 /tasks 查看记录。",
    relatedTask: task,
  };
}

function findRelatedTasks(context: DiagnoseNoReplyContext): TaskRecord[] {
  const { message, tasks, sourceRoleIds } = context;
  const sameMessage = tasks.filter(
    (task) => task.chatId === message.chatId && task.messageId === message.messageId,
  );
  if (sameMessage.length > 0) {
    return [...sameMessage].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  const chatScoped = tasks
    .filter(
      (task) =>
        task.chatId === message.chatId &&
        task.roleId !== "system" &&
        (sourceRoleIds.length === 0 || sourceRoleIds.includes(task.roleId)),
    )
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

  return chatScoped.slice(0, 3);
}

function detectWrongBotHint(
  text: string,
  sourceRoleIds: string[],
  bots: TelegramBotConfig[],
): { botLabel: string; mention: string; example: string } | null {
  const lower = text.toLowerCase();

  if (/(?:^|\s)#需求|\bprd\b|产品设计/.test(lower) && !sourceRoleIds.includes("pm")) {
    const mention = botMentionForRoleIds(bots, ["pm"]);
    if (mention) {
      return { botLabel: "产品经理 bot", mention, example: `${mention} #需求 ...` };
    }
  }

  if (/(?:^|\s)#测试|验收|\bqa\b|测试计划/.test(lower) && !sourceRoleIds.includes("ptest")) {
    const mention = botMentionForRoleIds(bots, ["ptest"]);
    if (mention) {
      return { botLabel: "测试 bot", mention, example: `${mention} #测试 ...` };
    }
  }

  if (/(?:^|\s)#前端|(?:^|\s)#全栈|\/deploy|\/git\b/.test(lower) && !sourceRoleIds.includes("frontend")) {
    const mention = botMentionForRoleIds(bots, ["frontend"]);
    if (mention) {
      return { botLabel: "全栈 bot", mention, example: `${mention} #全栈 ...` };
    }
  }

  return null;
}

function botMentionForRoleIds(bots: TelegramBotConfig[], roleIds: string[]): string | null {
  const bot = bots.find((candidate) => candidate.roleIds.some((roleId) => roleIds.includes(roleId)) && candidate.username);
  return bot?.username ? `@${bot.username}` : null;
}

function formatTriggerHints(roles: RoleConfig[]): string {
  const triggers = [...new Set(roles.flatMap((role) => role.triggers))];
  return triggers.length > 0 ? triggers.join("、") : "（无）";
}

function taskAgeMinutes(updatedAt: string): number {
  const delta = Date.now() - Date.parse(updatedAt);
  if (!Number.isFinite(delta) || delta < 0) {
    return 0;
  }

  return Math.floor(delta / 60_000);
}

function isAwaitingPipelineStage(stage: string): boolean {
  return stage === "ready_for_frontend" || stage === "ready_for_qa";
}
