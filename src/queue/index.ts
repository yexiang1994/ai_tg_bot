import type { TaskRecord } from "../types.js";

export interface WorkspaceTaskQueueOptions {
  maxConcurrentWorkspaces: number;
}

export class WorkspaceTaskQueue {
  private readonly pending: TaskRecord[] = [];
  private readonly runningWorkspaces = new Set<string>();
  private readonly idleResolvers: Array<() => void> = [];
  private runningCount = 0;
  private processor: ((task: TaskRecord) => Promise<void>) | null = null;

  constructor(private readonly options: WorkspaceTaskQueueOptions) {}

  enqueue(task: TaskRecord): void {
    this.pending.push(task);
    this.pump();
  }

  async drain(processor: (task: TaskRecord) => Promise<void>): Promise<void> {
    this.processor ??= processor;
    this.pump();

    await new Promise<void>((resolve) => {
      if (this.isIdle()) {
        resolve();
        return;
      }

      this.idleResolvers.push(resolve);
    });
  }

  private pump(): void {
    if (!this.processor) {
      return;
    }

    while (this.runningCount < this.options.maxConcurrentWorkspaces) {
      const nextIndex = this.pending.findIndex((task) => !this.runningWorkspaces.has(task.workspace));
      if (nextIndex === -1) {
        break;
      }

      const [task] = this.pending.splice(nextIndex, 1);
      this.runningCount += 1;
      this.runningWorkspaces.add(task.workspace);

      void this.processor(task)
        .then(() => {
          this.finishTask(task);
        })
        .catch((error) => {
          console.error(
            `[queue] task ${task.id} processor failed (continuing queue): ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
          this.finishTask(task);
        });
    }

    this.resolveIdleIfNeeded();
  }

  private finishTask(task: TaskRecord): void {
    this.runningCount -= 1;
    this.runningWorkspaces.delete(task.workspace);
    this.pump();
  }

  private isIdle(): boolean {
    return this.pending.length === 0 && this.runningCount === 0;
  }

  private resolveIdleIfNeeded(): void {
    if (!this.isIdle()) {
      return;
    }

    this.processor = null;
    const resolvers = this.idleResolvers.splice(0);
    for (const resolve of resolvers) {
      resolve();
    }
  }
}
