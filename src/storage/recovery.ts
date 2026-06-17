export const DEFAULT_INTERRUPTED_TASK_ERROR =
  "进程重启中断：任务在执行中被 orchestrator 停止，请重新发送消息重试";

export interface RecoverInterruptedTasksOptions {
  reason?: string;
  /** When set, only tasks older than this many minutes are recovered. Omit to recover all active tasks. */
  olderThanMinutes?: number;
}

export function interruptedTaskWhereClause(options: RecoverInterruptedTasksOptions = {}): {
  sql: string;
  params: Array<string | number>;
} {
  const reason = options.reason ?? DEFAULT_INTERRUPTED_TASK_ERROR;

  if (options.olderThanMinutes === undefined) {
    return {
      sql: "status IN ('running', 'queued')",
      params: [],
    };
  }

  return {
    sql: "status IN ('running', 'queued') AND datetime(updated_at) < datetime('now', ?)",
    params: [`-${options.olderThanMinutes} minutes`],
  };
}

export function interruptedTaskErrorMessage(reason?: string): string {
  return reason ?? DEFAULT_INTERRUPTED_TASK_ERROR;
}
