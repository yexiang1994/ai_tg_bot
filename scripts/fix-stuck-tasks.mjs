import Database from "better-sqlite3";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const sqlitePath = process.env.ORCHESTRATOR_SQLITE ?? join(root, "data", "orchestrator.sqlite");
const minutesArg = process.argv.find((arg) => arg.startsWith("--minutes="));
const minutes = minutesArg ? Number(minutesArg.split("=")[1]) : 10;
const reason =
  "Manually cleared: stale running task (use fix-stuck-tasks.mjs or restart orchestrator recovery)";

const db = new Database(sqlitePath);
const where =
  Number.isFinite(minutes) && minutes > 0
    ? "status = 'running' AND datetime(updated_at) < datetime('now', ?)"
    : "status = 'running'";
const params = Number.isFinite(minutes) && minutes > 0 ? [`-${minutes} minutes`] : [];

const stuck = db.prepare(`SELECT id, role_id, updated_at, substr(text, 1, 80) AS text FROM tasks WHERE ${where}`).all(...params);
const result = db
  .prepare(
    `UPDATE tasks SET status = 'failed', stage = 'blocked', error = ?, updated_at = datetime('now') WHERE ${where}`,
  )
  .run(reason, ...params);

console.log(`sqlite: ${sqlitePath}`);
console.log(`threshold: ${minutes > 0 ? `older than ${minutes} minutes` : "all running"}`);
console.log(`cleared: ${result.changes}`);
if (stuck.length > 0) {
  console.log(JSON.stringify(stuck, null, 2));
}
