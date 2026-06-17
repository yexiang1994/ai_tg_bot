import type { TaskRecord } from "../types.js";

export function shortTaskId(taskId: string): string {
  return taskId.slice(-4);
}

export function formatTaskId(taskId: string): string {
  return shortTaskId(taskId);
}

export function resolveTaskByRef(tasks: TaskRecord[], ref: string | undefined): TaskRecord | null {
  if (!ref) {
    return null;
  }

  return tasks.find((task) => task.id === ref || shortTaskId(task.id) === ref) ?? null;
}
