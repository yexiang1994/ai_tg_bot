export type SessionPolicy = "per_role" | "per_task";

/** @deprecated use SessionPolicy */
export type CodexThreadPolicy = SessionPolicy;

export type RoleRuntime = "codex" | "cursor";

export interface RoleThreadRecord {
  sessionId: string;
  workspace?: string;
}

export type TaskStatus = "queued" | "running" | "succeeded" | "failed" | "skipped" | "blocked";

export type TaskStage =
  | "intake"
  | "product_planning"
  | "ready_for_frontend"
  | "frontend_planning"
  | "frontend_implementation"
  | "frontend_self_check"
  | "ready_for_qa"
  | "qa_planning"
  | "qa_testing"
  | "qa_passed"
  | "project_review"
  | "rejected_to_pm"
  | "rejected_to_dev"
  | "done"
  | "blocked";

export type ArtifactType = "product_plan" | "implementation_plan" | "test_plan" | "test_report";

export interface CursorAgentDefinitionConfig {
  description: string;
  prompt: string;
  model?: string;
}

export interface RoleCursorConfig {
  model?: string;
  settingSources?: string[];
  agents?: Record<string, CursorAgentDefinitionConfig>;
}

export interface RoleCodexConfig {
  model?: string | null;
}

export interface CursorConfig {
  apiKeyEnv: string;
  defaultModel: string;
  localModelName?: string;
  timeoutSeconds: number;
  local: {
    settingSources: string[];
  };
}

export interface SkillsConfig {
  roots: string[];
  userCodexSkillsRoot?: string;
  perRole: Record<string, string[]>;
}

export interface TelegramIngressConfig {
  mode: "polling" | "webhook";
  webhookUrl?: string;
  secretTokenEnv?: string;
}

export interface TelegramConfig {
  botToken?: string;
  botTokenEnv?: string;
  bots?: TelegramBotConfig[];
  defaultBotId?: string;
  ingress: TelegramIngressConfig;
  allowedChatIds: number[];
  allowedUserIds: number[];
  allowBotMessages?: boolean;
}

export interface TelegramBotConfig {
  botId: string;
  botToken: string;
  botTokenEnv: string;
  roleIds: string[];
  username?: string;
}

export interface StorageConfig {
  sqlitePath: string;
}

export interface CodexConfig {
  defaultModel: string | null;
  maxConcurrentWorkspaces: number;
}

export interface WorkflowConfig {
  defaultIntakeRole: string;
  requireProductPlanForImplementation: boolean;
  requireQAAfterImplementation?: boolean;
  requireSelfCheckBeforeQA?: boolean;
  allowDirectRoleExecutionWithFlag: string;
}

export interface MonitoringConfig {
  enabled: boolean;
  scanIntervalSeconds: number;
  notifyAfterSeconds: number;
}

export interface ArtifactsConfig {
  root: string;
  productPlansDir: string;
  implementationPlansDir: string;
  testPlansDir: string;
  testReportsDir: string;
}

export interface ProjectConfig {
  projectId: string;
  name: string;
  workspaces: Record<string, string>;
}

export interface ProjectsConfig {
  root: string;
  defaultProjectId: string | null;
  allowCreateFromTelegram: boolean;
  items: ProjectConfig[];
}

export interface RoleConfig {
  roleId: string;
  displayName: string;
  telegramBotId?: string;
  triggers: string[];
  workspace: string;
  allowedChatIds: number[];
  allowedUserIds: number[];
  allowedThreadIds?: number[];
  runtime: RoleRuntime;
  sessionPolicy: SessionPolicy;
  /** @deprecated use sessionPolicy */
  codexThreadPolicy: SessionPolicy;
  systemPrompt: string;
  codex?: RoleCodexConfig;
  cursor?: RoleCursorConfig;
  orchestratorAdmin?: boolean;
}

export interface OrchestratorConfig {
  telegram: TelegramConfig;
  storage: StorageConfig;
  codex: CodexConfig;
  cursor: CursorConfig;
  skills: SkillsConfig;
  workflow?: WorkflowConfig;
  monitoring?: MonitoringConfig;
  artifacts: ArtifactsConfig;
  projects: ProjectsConfig;
  roles: RoleConfig[];
}

export interface StandardMessage {
  sourceBotId?: string;
  updateId: number;
  chatId: number;
  userId: number | null;
  /** True when the Telegram message was sent by a Bot account (from.is_bot). */
  isFromBot?: boolean;
  messageId: number;
  threadId?: number;
  text: string;
  raw: unknown;
}

export interface TaskRecord {
  id: string;
  parentTaskId?: string;
  projectId?: string;
  updateId: number;
  roleId: string;
  assignedRoleId?: string;
  workspace: string;
  chatId: number;
  userId: number | null;
  messageId: number;
  threadId?: number;
  text: string;
  status: TaskStatus;
  stage: TaskStage;
  artifactId?: string;
  attempts: number;
  error?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateTaskInput {
  parentTaskId?: string;
  projectId?: string;
  updateId: number;
  roleId: string;
  assignedRoleId?: string;
  workspace: string;
  chatId: number;
  userId: number | null;
  messageId: number;
  threadId?: number;
  text: string;
  status?: TaskStatus;
  stage?: TaskStage;
  artifactId?: string;
  error?: string | null;
}

export interface TaskEventRecord {
  id: string;
  taskId: string;
  eventType: string;
  payload: unknown;
  createdAt: string;
}

export interface ArtifactRecord {
  id: string;
  taskId: string;
  type: ArtifactType;
  path: string;
  createdByRoleId: string;
  gitCommit?: string;
  gitUrl?: string;
  createdAt: string;
}

export interface RoleRunResult {
  text: string;
  sessionId?: string;
  runtime: RoleRuntime;
  raw?: unknown;
}

/** @deprecated use RoleRunResult */
export type CodexRunResult = RoleRunResult;
