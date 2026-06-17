export const schemaSql = `
CREATE TABLE IF NOT EXISTS telegram_updates (
  update_id INTEGER PRIMARY KEY,
  source_bot_id TEXT,
  chat_id INTEGER NOT NULL,
  user_id INTEGER,
  message_id INTEGER NOT NULL,
  thread_id INTEGER,
  text TEXT NOT NULL,
  raw_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  parent_task_id TEXT,
  update_id INTEGER NOT NULL,
  role_id TEXT NOT NULL,
  assigned_role_id TEXT,
  workspace TEXT NOT NULL,
  chat_id INTEGER NOT NULL,
  user_id INTEGER,
  message_id INTEGER NOT NULL,
  thread_id INTEGER,
  text TEXT NOT NULL,
  status TEXT NOT NULL,
  stage TEXT NOT NULL DEFAULT 'intake',
  artifact_id TEXT,
  project_id TEXT,
  attempts INTEGER NOT NULL,
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
CREATE INDEX IF NOT EXISTS idx_tasks_workspace ON tasks(workspace);

CREATE TABLE IF NOT EXISTS task_events (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY(task_id) REFERENCES tasks(id)
);

CREATE TABLE IF NOT EXISTS role_threads (
  role_id TEXT NOT NULL,
  runtime TEXT NOT NULL DEFAULT 'codex',
  session_id TEXT NOT NULL,
  workspace TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (role_id, runtime)
);

CREATE TABLE IF NOT EXISTS artifacts (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  type TEXT NOT NULL,
  path TEXT NOT NULL,
  created_by_role_id TEXT NOT NULL,
  git_commit TEXT,
  git_url TEXT,
  created_at TEXT NOT NULL,
  FOREIGN KEY(task_id) REFERENCES tasks(id)
);

CREATE TABLE IF NOT EXISTS projects (
  project_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  workspaces_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS conversation_projects (
  chat_id INTEGER NOT NULL,
  thread_key TEXT NOT NULL,
  project_id TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(chat_id, thread_key)
);
`;
