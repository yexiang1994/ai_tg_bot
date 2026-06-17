import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import Database from "better-sqlite3";
import { schemaSql } from "./schema.js";
import {
  type RecoverInterruptedTasksOptions,
  interruptedTaskErrorMessage,
  interruptedTaskWhereClause,
} from "./recovery.js";
import type {
  ArtifactRecord,
  ArtifactType,
  CreateTaskInput,
  ProjectConfig,
  RoleThreadRecord,
  StandardMessage,
  TaskEventRecord,
  TaskRecord,
  TaskStage,
  TaskStatus,
} from "../types.js";

export interface Storage {
  saveTelegramUpdate(message: StandardMessage): void;
  listTelegramUpdates(options: { chatId: number; threadId?: number; limit?: number }): StandardMessage[];
  createTask(input: CreateTaskInput): TaskRecord;
  getTask(id: string): TaskRecord | null;
  listTasks(): TaskRecord[];
  updateTaskStatus(id: string, status: TaskStatus, error?: string | null): void;
  updateTaskStage(id: string, stage: TaskStage): void;
  attachArtifactToTask(id: string, artifactId: string): void;
  incrementTaskAttempts(id: string): void;
  addTaskEvent(taskId: string, eventType: string, payload: unknown): TaskEventRecord;
  getTaskEvents(taskId: string): TaskEventRecord[];
  createArtifact(input: {
    taskId: string;
    type: ArtifactType;
    path: string;
    createdByRoleId: string;
    gitCommit?: string;
    gitUrl?: string;
  }): ArtifactRecord;
  listArtifacts(): ArtifactRecord[];
  getArtifact(id: string): ArtifactRecord | null;
  upsertProject(project: ProjectConfig): void;
  getProject(projectId: string): ProjectConfig | null;
  listProjects(): ProjectConfig[];
  setConversationProject(chatId: number, threadId: number | undefined, projectId: string): void;
  getConversationProject(chatId: number, threadId: number | undefined): string | null;
  getRoleThread(roleId: string, runtime: string): RoleThreadRecord | null;
  setRoleThread(roleId: string, runtime: string, sessionId: string, workspace?: string): void;
  clearRoleThread(roleId: string, runtime: string): void;
  recoverInterruptedTasks(options?: RecoverInterruptedTasksOptions): TaskRecord[];
  close(): void;
}

export function createStorage(sqlitePath: string): Storage {
  if (sqlitePath !== ":memory:") {
    mkdirSync(dirname(sqlitePath), { recursive: true });
  }

  const db = new Database(sqlitePath);
  db.exec(schemaSql);
  ensureMigrations(db);

  return {
    saveTelegramUpdate(message) {
      db.prepare(`
        INSERT OR REPLACE INTO telegram_updates
          (update_id, source_bot_id, chat_id, user_id, is_from_bot, message_id, thread_id, text, raw_json, created_at)
        VALUES
          (@updateId, @sourceBotId, @chatId, @userId, @isFromBot, @messageId, @threadId, @text, @rawJson, @createdAt)
      `).run({
        ...message,
        sourceBotId: message.sourceBotId ?? null,
        isFromBot: message.isFromBot ? 1 : 0,
        threadId: message.threadId ?? null,
        rawJson: JSON.stringify(message.raw),
        createdAt: now(),
      });
    },

    listTelegramUpdates(options) {
      const limit = Math.max(1, Math.min(options.limit ?? 12, 50));
      const rows = db
        .prepare(
          options.threadId === undefined
            ? `SELECT * FROM telegram_updates WHERE chat_id = ? AND thread_id IS NULL ORDER BY update_id DESC LIMIT ?`
            : `SELECT * FROM telegram_updates WHERE chat_id = ? AND thread_id = ? ORDER BY update_id DESC LIMIT ?`,
        )
        .all(
          ...(options.threadId === undefined
            ? [options.chatId, limit]
            : [options.chatId, options.threadId, limit]),
        ) as any[];
      return rows.reverse().map(mapTelegramUpdateRow);
    },

    createTask(input) {
      const task: TaskRecord = {
        id: randomUUID(),
        parentTaskId: input.parentTaskId,
        projectId: input.projectId,
        updateId: input.updateId,
        roleId: input.roleId,
        assignedRoleId: input.assignedRoleId ?? input.roleId,
        workspace: input.workspace,
        chatId: input.chatId,
        userId: input.userId,
        messageId: input.messageId,
        threadId: input.threadId,
        text: input.text,
        status: input.status ?? "queued",
        stage: input.stage ?? "intake",
        artifactId: input.artifactId,
        attempts: 0,
        error: input.error ?? null,
        createdAt: now(),
        updatedAt: now(),
      };

      db.prepare(`
        INSERT INTO tasks
          (id, parent_task_id, project_id, update_id, role_id, assigned_role_id, workspace, chat_id, user_id, message_id, thread_id, text, status, stage, artifact_id, attempts, error, created_at, updated_at)
        VALUES
          (@id, @parentTaskId, @projectId, @updateId, @roleId, @assignedRoleId, @workspace, @chatId, @userId, @messageId, @threadId, @text, @status, @stage, @artifactId, @attempts, @error, @createdAt, @updatedAt)
      `).run({
        ...task,
        parentTaskId: task.parentTaskId ?? null,
        projectId: task.projectId ?? null,
        threadId: task.threadId ?? null,
        artifactId: task.artifactId ?? null,
      });

      return task;
    },

    getTask(id) {
      const row = db.prepare("SELECT * FROM tasks WHERE id = ?").get(id);
      return row ? mapTaskRow(row) : null;
    },

    listTasks() {
      const rows = db.prepare("SELECT * FROM tasks ORDER BY created_at ASC").all() as any[];
      return rows.map(mapTaskRow);
    },

    updateTaskStatus(id, status, error = null) {
      db.prepare("UPDATE tasks SET status = ?, error = ?, updated_at = ? WHERE id = ?").run(status, error, now(), id);
    },

    updateTaskStage(id, stage) {
      db.prepare("UPDATE tasks SET stage = ?, updated_at = ? WHERE id = ?").run(stage, now(), id);
    },

    attachArtifactToTask(id, artifactId) {
      db.prepare("UPDATE tasks SET artifact_id = ?, updated_at = ? WHERE id = ?").run(artifactId, now(), id);
    },

    incrementTaskAttempts(id) {
      db.prepare("UPDATE tasks SET attempts = attempts + 1, updated_at = ? WHERE id = ?").run(now(), id);
    },

    addTaskEvent(taskId, eventType, payload) {
      const event: TaskEventRecord = {
        id: randomUUID(),
        taskId,
        eventType,
        payload,
        createdAt: now(),
      };

      db.prepare(`
        INSERT INTO task_events (id, task_id, event_type, payload_json, created_at)
        VALUES (@id, @taskId, @eventType, @payloadJson, @createdAt)
      `).run({
        ...event,
        payloadJson: JSON.stringify(payload),
      });

      return event;
    },

    getTaskEvents(taskId) {
      const rows = db
        .prepare("SELECT * FROM task_events WHERE task_id = ? ORDER BY created_at ASC")
        .all(taskId) as any[];
      return rows.map(mapTaskEventRow);
    },

    createArtifact(input) {
      const artifact: ArtifactRecord = {
        id: randomUUID(),
        taskId: input.taskId,
        type: input.type,
        path: input.path,
        createdByRoleId: input.createdByRoleId,
        gitCommit: input.gitCommit,
        gitUrl: input.gitUrl,
        createdAt: now(),
      };

      db.prepare(`
        INSERT INTO artifacts (id, task_id, type, path, created_by_role_id, git_commit, git_url, created_at)
        VALUES (@id, @taskId, @type, @path, @createdByRoleId, @gitCommit, @gitUrl, @createdAt)
      `).run({
        ...artifact,
        gitCommit: artifact.gitCommit ?? null,
        gitUrl: artifact.gitUrl ?? null,
      });

      return artifact;
    },

    listArtifacts() {
      const rows = db.prepare("SELECT * FROM artifacts ORDER BY created_at ASC").all() as any[];
      return rows.map(mapArtifactRow);
    },

    getArtifact(id) {
      const row = db.prepare("SELECT * FROM artifacts WHERE id = ?").get(id);
      return row ? mapArtifactRow(row) : null;
    },

    upsertProject(project) {
      db.prepare(`
        INSERT INTO projects (project_id, name, workspaces_json, created_at, updated_at)
        VALUES (@projectId, @name, @workspacesJson, @now, @now)
        ON CONFLICT(project_id) DO UPDATE SET
          name = excluded.name,
          workspaces_json = excluded.workspaces_json,
          updated_at = excluded.updated_at
      `).run({
        projectId: project.projectId,
        name: project.name,
        workspacesJson: JSON.stringify(project.workspaces),
        now: now(),
      });
    },

    getProject(projectId) {
      const row = db.prepare("SELECT * FROM projects WHERE project_id = ?").get(projectId);
      return row ? mapProjectRow(row) : null;
    },

    listProjects() {
      const rows = db.prepare("SELECT * FROM projects ORDER BY project_id ASC").all() as any[];
      return rows.map(mapProjectRow);
    },

    setConversationProject(chatId, threadId, projectId) {
      db.prepare(`
        INSERT INTO conversation_projects (chat_id, thread_key, project_id, updated_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(chat_id, thread_key) DO UPDATE SET
          project_id = excluded.project_id,
          updated_at = excluded.updated_at
      `).run(chatId, threadKey(threadId), projectId, now());
    },

    getConversationProject(chatId, threadId) {
      const row = db
        .prepare("SELECT project_id FROM conversation_projects WHERE chat_id = ? AND thread_key = ?")
        .get(chatId, threadKey(threadId)) as { project_id: string } | undefined;
      return row?.project_id ?? null;
    },

    getRoleThread(roleId, runtime) {
      const row = db
        .prepare("SELECT session_id, workspace FROM role_threads WHERE role_id = ? AND runtime = ?")
        .get(roleId, runtime) as { session_id: string; workspace?: string | null } | undefined;
      return row ? { sessionId: row.session_id, workspace: row.workspace ?? undefined } : null;
    },

    setRoleThread(roleId, runtime, sessionId, workspace) {
      db.prepare(`
        INSERT INTO role_threads (role_id, runtime, session_id, workspace, updated_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(role_id, runtime) DO UPDATE SET
          session_id = excluded.session_id,
          workspace = excluded.workspace,
          updated_at = excluded.updated_at
      `).run(roleId, runtime, sessionId, workspace ?? null, now());
    },

    clearRoleThread(roleId, runtime) {
      db.prepare("DELETE FROM role_threads WHERE role_id = ? AND runtime = ?").run(roleId, runtime);
    },

    recoverInterruptedTasks(options = {}) {
      const reason = interruptedTaskErrorMessage(options.reason);
      const { sql, params } = interruptedTaskWhereClause(options);
      const rows = db.prepare(`SELECT * FROM tasks WHERE ${sql}`).all(...params) as any[];
      const recovered: TaskRecord[] = [];

      for (const row of rows) {
        const task = mapTaskRow(row);
        db.prepare("UPDATE tasks SET status = 'failed', stage = 'blocked', error = ?, updated_at = ? WHERE id = ?").run(
          reason,
          now(),
          task.id,
        );
        db.prepare(`
          INSERT INTO task_events (id, task_id, event_type, payload_json, created_at)
          VALUES (?, ?, 'interrupted', ?, ?)
        `).run(randomUUID(), task.id, JSON.stringify({ reason }), now());
        recovered.push({
          ...task,
          status: "failed",
          stage: "blocked",
          error: reason,
          updatedAt: now(),
        });
      }

      return recovered;
    },

    close() {
      db.close();
    },
  };
}

export function initializeDatabase(sqlitePath: string): void {
  const storage = createStorage(sqlitePath);
  storage.close();
}

function mapTaskRow(row: any): TaskRecord {
  return {
    id: row.id,
    parentTaskId: row.parent_task_id ?? undefined,
    projectId: row.project_id ?? undefined,
    updateId: row.update_id,
    roleId: row.role_id,
    assignedRoleId: row.assigned_role_id ?? undefined,
    workspace: row.workspace,
    chatId: row.chat_id,
    userId: row.user_id,
    messageId: row.message_id,
    threadId: row.thread_id ?? undefined,
    text: row.text,
    status: row.status as TaskStatus,
    stage: row.stage as TaskStage,
    artifactId: row.artifact_id ?? undefined,
    attempts: row.attempts,
    error: row.error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapTelegramUpdateRow(row: any): StandardMessage {
  return {
    sourceBotId: row.source_bot_id ?? undefined,
    updateId: row.update_id,
    chatId: row.chat_id,
    userId: row.user_id ?? null,
    isFromBot: row.is_from_bot === 1,
    messageId: row.message_id,
    threadId: row.thread_id ?? undefined,
    text: row.text,
    raw: JSON.parse(row.raw_json),
  };
}

function mapTaskEventRow(row: any): TaskEventRecord {
  return {
    id: row.id,
    taskId: row.task_id,
    eventType: row.event_type,
    payload: JSON.parse(row.payload_json),
    createdAt: row.created_at,
  };
}

function now(): string {
  return new Date().toISOString();
}

function mapArtifactRow(row: any): ArtifactRecord {
  return {
    id: row.id,
    taskId: row.task_id,
    type: row.type as ArtifactType,
    path: row.path,
    createdByRoleId: row.created_by_role_id,
    gitCommit: row.git_commit ?? undefined,
    gitUrl: row.git_url ?? undefined,
    createdAt: row.created_at,
  };
}

function mapProjectRow(row: any): ProjectConfig {
  return {
    projectId: row.project_id,
    name: row.name,
    workspaces: JSON.parse(row.workspaces_json),
  };
}

function threadKey(threadId: number | undefined): string {
  return threadId === undefined ? "main" : String(threadId);
}

function ensureMigrations(db: Database.Database): void {
  const taskColumns = new Set(
    (db.prepare("PRAGMA table_info(tasks)").all() as Array<{ name: string }>).map((column) => column.name),
  );

  const taskMigrations: Array<[string, string]> = [
    ["parent_task_id", "ALTER TABLE tasks ADD COLUMN parent_task_id TEXT"],
    ["assigned_role_id", "ALTER TABLE tasks ADD COLUMN assigned_role_id TEXT"],
    ["stage", "ALTER TABLE tasks ADD COLUMN stage TEXT NOT NULL DEFAULT 'intake'"],
    ["artifact_id", "ALTER TABLE tasks ADD COLUMN artifact_id TEXT"],
    ["project_id", "ALTER TABLE tasks ADD COLUMN project_id TEXT"],
  ];

  for (const [column, sql] of taskMigrations) {
    if (!taskColumns.has(column)) {
      db.exec(sql);
    }
  }

  const telegramUpdateColumns = new Set(
    (db.prepare("PRAGMA table_info(telegram_updates)").all() as Array<{ name: string }>).map((column) => column.name),
  );

  const telegramUpdateMigrations: Array<[string, string]> = [
    ["source_bot_id", "ALTER TABLE telegram_updates ADD COLUMN source_bot_id TEXT"],
    ["is_from_bot", "ALTER TABLE telegram_updates ADD COLUMN is_from_bot INTEGER NOT NULL DEFAULT 0"],
  ];

  for (const [column, sql] of telegramUpdateMigrations) {
    if (!telegramUpdateColumns.has(column)) {
      db.exec(sql);
    }
  }

  const artifactColumns = new Set(
    (db.prepare("PRAGMA table_info(artifacts)").all() as Array<{ name: string }>).map((column) => column.name),
  );

  const artifactMigrations: Array<[string, string]> = [
    ["git_commit", "ALTER TABLE artifacts ADD COLUMN git_commit TEXT"],
    ["git_url", "ALTER TABLE artifacts ADD COLUMN git_url TEXT"],
  ];

  for (const [column, sql] of artifactMigrations) {
    if (!artifactColumns.has(column)) {
      db.exec(sql);
    }
  }

  migrateRoleThreadsTable(db);

  const roleThreadColumns = new Set(
    (db.prepare("PRAGMA table_info(role_threads)").all() as Array<{ name: string }>).map((column) => column.name),
  );
  if (roleThreadColumns.size > 0 && !roleThreadColumns.has("workspace")) {
    db.exec("ALTER TABLE role_threads ADD COLUMN workspace TEXT");
  }
}

function migrateRoleThreadsTable(db: Database.Database): void {
  const roleThreadColumns = new Set(
    (db.prepare("PRAGMA table_info(role_threads)").all() as Array<{ name: string }>).map((column) => column.name),
  );

  if (roleThreadColumns.size === 0) {
    return;
  }

  if (roleThreadColumns.has("runtime") && roleThreadColumns.has("session_id")) {
    return;
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS role_threads_v2 (
      role_id TEXT NOT NULL,
      runtime TEXT NOT NULL DEFAULT 'codex',
      session_id TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (role_id, runtime)
    );
  `);

  if (roleThreadColumns.has("thread_id")) {
    db.exec(`
      INSERT OR REPLACE INTO role_threads_v2 (role_id, runtime, session_id, updated_at)
      SELECT role_id, 'codex', thread_id, updated_at FROM role_threads;
    `);
  }

  db.exec("DROP TABLE role_threads;");
  db.exec("ALTER TABLE role_threads_v2 RENAME TO role_threads;");
}
