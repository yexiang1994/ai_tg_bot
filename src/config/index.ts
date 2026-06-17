import { mkdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import YAML from "yaml";
import { z } from "zod";
import { assertCursorRolesConfigured } from "../executors/registry.js";
import type { OrchestratorConfig, RoleConfig, RoleRuntime, SessionPolicy } from "../types.js";

const cursorAgentSchema = z.object({
  description: z.string().min(1),
  prompt: z.string().min(1),
  model: z.string().min(1).optional(),
});

const roleSchema = z
  .object({
    roleId: z.string().min(1),
    displayName: z.string().min(1),
    telegramBotId: z.string().min(1).optional(),
    triggers: z.array(z.string().min(1)).min(1),
    workspace: z.string().trim().min(1, "role workspace is required"),
    allowedChatIds: z.array(z.number().int()).default([]),
    allowedUserIds: z.array(z.number().int()).default([]),
    allowedThreadIds: z.array(z.number().int()).optional(),
    runtime: z.enum(["codex", "cursor"]).default("cursor"),
    sessionPolicy: z.enum(["per_role", "per_task"]).optional(),
    codexThreadPolicy: z.enum(["per_role", "per_task"]).optional(),
    orchestratorAdmin: z.boolean().optional(),
    systemPrompt: z.string().min(1),
    codex: z
      .object({
        model: z.string().min(1).nullable().optional(),
      })
      .optional(),
    cursor: z
      .object({
        model: z.string().min(1).optional(),
        settingSources: z.array(z.string().min(1)).optional(),
        agents: z.record(cursorAgentSchema).optional(),
      })
      .optional(),
  })
  .transform((role) => normalizeRole(role));

const projectSchema = z.object({
  projectId: z.string().regex(/^[a-zA-Z0-9_-]+$/, "projectId may only contain letters, numbers, _, and -"),
  name: z.string().min(1),
  workspaces: z.record(z.string().min(1), z.string().trim().min(1)),
});

const rawConfigSchema = z.object({
  telegram: z.object({
    botTokenEnv: z.string().min(1).optional(),
    defaultBotId: z.string().min(1).optional(),
    bots: z
      .array(
        z.object({
          botId: z.string().min(1),
          botTokenEnv: z.string().min(1),
          roleIds: z.array(z.string().min(1)).default([]),
          username: z.string().min(1).optional(),
        }),
      )
      .optional(),
    ingress: z.object({
      mode: z.enum(["polling", "webhook"]).default("polling"),
      webhookUrl: z.string().url().optional(),
      secretTokenEnv: z.string().optional(),
    }),
    allowedChatIds: z.array(z.number().int()).default([]),
    allowedUserIds: z.array(z.number().int()).default([]),
    allowBotMessages: z.boolean().default(false),
  }),
  storage: z.object({
    sqlitePath: z.string().min(1),
  }),
  codex: z.object({
    defaultModel: z.string().min(1).nullable().default(null),
    maxConcurrentWorkspaces: z.number().int().positive().default(2),
  }),
  cursor: z
    .object({
      apiKeyEnv: z.string().min(1).default("CURSOR_API_KEY"),
      defaultModel: z.string().min(1).default("default"),
      localModelName: z.string().min(1).optional(),
      timeoutSeconds: z.number().int().positive().default(600),
      local: z
        .object({
          settingSources: z.array(z.string().min(1)).default(["project", "user"]),
        })
        .default({ settingSources: ["project", "user"] }),
    })
    .default({}),
  skills: z
    .object({
      roots: z.array(z.string().min(1)).default([]),
      userCodexSkillsRoot: z.string().min(1).optional(),
      perRole: z.record(z.array(z.string().min(1))).default({}),
    })
    .default({}),
  workflow: z
    .object({
      defaultIntakeRole: z.string().min(1).default("pm"),
      requireProductPlanForImplementation: z.boolean().default(true),
      requireQAAfterImplementation: z.boolean().default(false),
      requireSelfCheckBeforeQA: z.boolean().default(false),
      allowDirectRoleExecutionWithFlag: z.string().min(1).default("--direct"),
    })
    .optional(),
  monitoring: z
    .object({
      enabled: z.boolean().default(true),
      scanIntervalSeconds: z.number().int().positive().default(180),
      notifyAfterSeconds: z.number().int().positive().default(180),
    })
    .default({}),
  artifacts: z
    .object({
      root: z.string().min(1).default("./data/artifacts"),
      productPlansDir: z.string().min(1).default("product-plans"),
      implementationPlansDir: z.string().min(1).default("implementation-plans"),
      testPlansDir: z.string().min(1).default("test-plans"),
      testReportsDir: z.string().min(1).default("test-reports"),
    })
    .default({}),
  projects: z
    .object({
      root: z.string().min(1).default("./data/projects"),
      defaultProjectId: z.string().min(1).nullable().default(null),
      allowCreateFromTelegram: z.boolean().default(true),
      items: z.array(projectSchema).default([]),
    })
    .default({}),
  roles: z.array(roleSchema).min(1),
});

function normalizeRole(role: {
  roleId: string;
  displayName: string;
  telegramBotId?: string;
  triggers: string[];
  workspace: string;
  allowedChatIds: number[];
  allowedUserIds: number[];
  allowedThreadIds?: number[];
  runtime: RoleRuntime;
  sessionPolicy?: SessionPolicy;
  codexThreadPolicy?: SessionPolicy;
  orchestratorAdmin?: boolean;
  systemPrompt: string;
  codex?: RoleConfig["codex"];
  cursor?: RoleConfig["cursor"];
}): RoleConfig {
  const sessionPolicy = role.sessionPolicy ?? role.codexThreadPolicy ?? "per_role";
  return {
    ...role,
    sessionPolicy,
    codexThreadPolicy: sessionPolicy,
  };
}

export function parseConfig(raw: unknown, env: NodeJS.ProcessEnv = process.env): OrchestratorConfig {
  const parsed = rawConfigSchema.parse(raw);
  const bots = resolveBots(parsed.telegram, env);

  assertUniqueRoleIds(parsed.roles);
  assertUniqueProjectIds(parsed.projects.items);

  if (parsed.telegram.ingress.mode === "webhook" && !parsed.telegram.ingress.webhookUrl) {
    throw new Error("telegram.ingress.webhookUrl is required when ingress.mode is webhook");
  }

  const sqlitePath = parsed.storage.sqlitePath === ":memory:" ? ":memory:" : resolve(parsed.storage.sqlitePath);
  if (sqlitePath !== ":memory:") {
    mkdirSync(dirname(sqlitePath), { recursive: true });
  }
  const artifactsRoot = resolve(parsed.artifacts.root);
  mkdirSync(artifactsRoot, { recursive: true });
  const projectsRoot = resolve(parsed.projects.root);
  mkdirSync(projectsRoot, { recursive: true });

  const config: OrchestratorConfig = {
    telegram: {
      ...parsed.telegram,
      botToken: bots[0]?.botToken,
      botTokenEnv: bots[0]?.botTokenEnv,
      bots,
      defaultBotId: parsed.telegram.defaultBotId ?? bots[0]?.botId,
    },
    storage: {
      sqlitePath,
    },
    codex: parsed.codex,
    cursor: {
      apiKeyEnv: parsed.cursor.apiKeyEnv,
      defaultModel: parsed.cursor.defaultModel,
      localModelName: parsed.cursor.localModelName,
      timeoutSeconds: parsed.cursor.timeoutSeconds,
      local: {
        settingSources: parsed.cursor.local.settingSources,
      },
    },
    skills: {
      roots: parsed.skills.roots.map((root) => resolve(root)),
      userCodexSkillsRoot: parsed.skills.userCodexSkillsRoot,
      perRole: parsed.skills.perRole,
    },
    workflow: parsed.workflow,
    monitoring: parsed.monitoring,
    artifacts: {
      ...parsed.artifacts,
      root: artifactsRoot,
    },
    projects: {
      ...parsed.projects,
      root: projectsRoot,
    },
    roles: parsed.roles,
  };

  assertCursorRolesConfigured(config, env);
  return config;
}

function resolveBots(
  telegram: {
    botTokenEnv?: string;
    defaultBotId?: string;
    bots?: Array<{ botId: string; botTokenEnv: string; roleIds: string[]; username?: string }>;
  },
  env: NodeJS.ProcessEnv,
) {
  const rawBots =
    telegram.bots && telegram.bots.length > 0
      ? telegram.bots
      : [{ botId: "default", botTokenEnv: telegram.botTokenEnv ?? "TELEGRAM_BOT_TOKEN", roleIds: [] }];

  const seen = new Set<string>();
  return rawBots.map((bot) => {
    if (seen.has(bot.botId)) {
      throw new Error(`Duplicate telegram botId: ${bot.botId}`);
    }
    seen.add(bot.botId);

    const botToken = env[bot.botTokenEnv];
    if (!botToken) {
      throw new Error(`Missing Telegram bot token environment variable: ${bot.botTokenEnv}`);
    }

    return {
      ...bot,
      botToken,
    };
  });
}

export function loadConfig(path = "config/orchestrator.yaml", env: NodeJS.ProcessEnv = process.env): OrchestratorConfig {
  const rawYaml = readFileSync(path, "utf8");
  return parseConfig(YAML.parse(rawYaml), env);
}

function assertUniqueRoleIds(roles: RoleConfig[]): void {
  const seen = new Set<string>();
  for (const role of roles) {
    if (seen.has(role.roleId)) {
      throw new Error(`Duplicate roleId: ${role.roleId}`);
    }
    seen.add(role.roleId);
  }
}

function assertUniqueProjectIds(projects: Array<{ projectId: string }>): void {
  const seen = new Set<string>();
  for (const project of projects) {
    if (seen.has(project.projectId)) {
      throw new Error(`Duplicate projectId: ${project.projectId}`);
    }
    seen.add(project.projectId);
  }
}
