import type { RoleConfig, RoleRunResult, RoleRuntime, StandardMessage } from "../types.js";

export interface RoleRunOptions {
  signal?: AbortSignal;
}

export interface RoleExecutor {
  readonly runtime: RoleRuntime;
  run(role: RoleConfig, message: StandardMessage, options?: RoleRunOptions): Promise<RoleRunResult>;
}

export interface RoleExecutorRegistry {
  run(role: RoleConfig, message: StandardMessage, options?: RoleRunOptions): Promise<RoleRunResult>;
}
