import type { RoleConfig, TaskEventRecord, TaskRecord } from "../types.js";
import { formatStageLabel, roleDisplayName, summarizeTaskDescription } from "./task-report.js";
import { formatTaskId } from "./task-ids.js";

export const PROGRESS_REPORT_EVENT = "progress_reported";

export interface TaskMonitorConfig {
  scanIntervalMs: number;
  notifyAfterMs: number;
}

export function listActiveRoleTasks(tasks: TaskRecord[]): TaskRecord[] {
  return tasks.filter(
    (task) => task.roleId !== "system" && (task.status === "running" || task.status === "queued"),
  );
}

export function taskActiveSince(task: TaskRecord, events: TaskEventRecord[]): string {
  const started = events.find((event) => event.eventType === "started");
  if (started) {
    return started.createdAt;
  }

  const queued = events.find((event) => event.eventType === "queued");
  if (queued) {
    return queued.createdAt;
  }

  return task.createdAt;
}

export function lastProgressReportAt(events: TaskEventRecord[]): string | null {
  const reports = events
    .filter((event) => event.eventType === PROGRESS_REPORT_EVENT)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  return reports.at(-1)?.createdAt ?? null;
}

export function shouldReportTaskProgress(
  task: TaskRecord,
  events: TaskEventRecord[],
  options: TaskMonitorConfig,
  now = Date.now(),
): boolean {
  if (task.roleId === "system" || (task.status !== "running" && task.status !== "queued")) {
    return false;
  }

  const activeSinceMs = Date.parse(taskActiveSince(task, events));
  if (!Number.isFinite(activeSinceMs) || now - activeSinceMs < options.notifyAfterMs) {
    return false;
  }

  const lastReportAt = lastProgressReportAt(events);
  if (!lastReportAt) {
    return true;
  }

  const lastReportMs = Date.parse(lastReportAt);
  if (!Number.isFinite(lastReportMs)) {
    return true;
  }

  return now - lastReportMs >= options.scanIntervalMs;
}

export function formatDurationLabel(durationMs: number): string {
  const totalMinutes = Math.max(1, Math.floor(durationMs / 60_000));
  if (totalMinutes < 60) {
    return `${totalMinutes} 分钟`;
  }

  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes > 0 ? `${hours} 小时 ${minutes} 分钟` : `${hours} 小时`;
}

export function formatTaskProgressReport(
  task: TaskRecord,
  roles: RoleConfig[],
  events: TaskEventRecord[],
  now = Date.now(),
): string {
  const activeSinceMs = Date.parse(taskActiveSince(task, events));
  const elapsedMs = Number.isFinite(activeSinceMs) ? Math.max(0, now - activeSinceMs) : 0;
  const statusLabel = task.status === "queued" ? "排队中" : "执行中";
  const role = roles.find((candidate) => candidate.roleId === task.roleId);

  return [
    "[执行进度播报]",
    `角色: ${roleDisplayName(task.roleId, roles)}`,
    `任务: ${summarizeTaskDescription(task.text)}`,
    `状态: ${statusLabel}`,
    `阶段: ${formatStageLabel(task.stage)}`,
    `已耗时: ${formatDurationLabel(elapsedMs)}`,
    task.status === "queued"
      ? "说明: 任务在队列中等待，同 workspace 任务串行执行。"
      : "说明: 任务仍在执行，完成后会推送结果。可用 /why 或 /tasks 查看详情。",
    `taskId: ${formatTaskId(task.id)}`,
    role?.runtime ? `runtime: ${role.runtime}` : undefined,
  ]
    .filter((line): line is string => line !== undefined)
    .join("\n");
}
