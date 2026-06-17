const Database = require("better-sqlite3");
const db = new Database("./data/orchestrator.sqlite");
const chatProject = db.prepare("SELECT project_id FROM conversation_projects WHERE chat_id = ?").get("-1004466451496");
console.log("Chat project:", chatProject);

const active = db
  .prepare(
    "SELECT id, role_id, assigned_role_id, status, stage, project_id, substr(text, 1, 80) as text FROM tasks WHERE status IN ('queued', 'running') ORDER BY created_at DESC LIMIT 30",
  )
  .all();
console.log("Active tasks count:", active.length);
active.forEach((t) => console.log(JSON.stringify(t)));

const byRole = db
  .prepare(
    "SELECT role_id, status, COUNT(*) as cnt FROM tasks WHERE status IN ('queued', 'running') GROUP BY role_id, status",
  )
  .all();
console.log("By role:", byRole);

const byStatus = db.prepare("SELECT status, COUNT(*) as cnt FROM tasks GROUP BY status").all();
console.log("Status summary:", byStatus);
