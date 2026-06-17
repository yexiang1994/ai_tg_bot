import type { Storage } from "../storage/index.js";
import type { RoleConfig } from "../types.js";
import type { TelegramGateway } from "../telegram/index.js";
import {
  formatTaskProgressReport,
  listActiveRoleTasks,
  PROGRESS_REPORT_EVENT,
  shouldReportTaskProgress,
  type TaskMonitorConfig,
} from "./task-monitor.js";

export interface TaskMonitorDependencies {
  storage: Storage;
  telegram: TelegramGateway;
  roles: RoleConfig[];
  config: TaskMonitorConfig;
  enabled?: boolean;
  botIdForRole: (role: RoleConfig) => string | undefined;
  log?: (message: string) => void;
}

export interface TaskMonitor {
  start(): void;
  stop(): void;
  tick(): Promise<void>;
}

export function createTaskMonitor(deps: TaskMonitorDependencies): TaskMonitor {
  const enabled = deps.enabled ?? true;
  let timer: NodeJS.Timeout | null = null;
  let ticking = false;

  async function tick(): Promise<void> {
    if (!enabled || ticking) {
      return;
    }

    ticking = true;
    try {
      const activeTasks = listActiveRoleTasks(deps.storage.listTasks());
      if (activeTasks.length === 0) {
        return;
      }

      deps.log?.(`[task-monitor] scanning ${activeTasks.length} active task(s)`);

      for (const task of activeTasks) {
        const events = deps.storage.getTaskEvents(task.id);
        if (!shouldReportTaskProgress(task, events, deps.config)) {
          continue;
        }

        const role = deps.roles.find((candidate) => candidate.roleId === task.roleId);
        if (!role) {
          continue;
        }

        const text = formatTaskProgressReport(task, deps.roles, events);
        try {
          await deps.telegram.reply(task.chatId, text, {
            threadId: task.threadId,
            replyToMessageId: task.messageId,
            botId: deps.botIdForRole(role),
          });
          deps.storage.addTaskEvent(task.id, PROGRESS_REPORT_EVENT, {
            status: task.status,
            stage: task.stage,
          });
          deps.log?.(`[task-monitor] progress reported task=${task.id} role=${task.roleId}`);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          deps.log?.(`[task-monitor] failed to report task=${task.id}: ${message}`);
        }
      }
    } finally {
      ticking = false;
    }
  }

  return {
    start() {
      if (!enabled || timer) {
        return;
      }

      deps.log?.(
        `[task-monitor] started interval=${deps.config.scanIntervalMs / 1000}s notifyAfter=${deps.config.notifyAfterMs / 1000}s`,
      );
      timer = setInterval(() => {
        void tick();
      }, deps.config.scanIntervalMs);
      timer.unref?.();
    },
    stop() {
      if (timer) {
        clearInterval(timer);
        timer = null;
        deps.log?.("[task-monitor] stopped");
      }
    },
    tick,
  };
}
