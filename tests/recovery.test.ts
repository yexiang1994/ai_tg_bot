import { describe, expect, it } from "vitest";
import { interruptedTaskWhereClause } from "../src/storage/recovery.js";

describe("task recovery helpers", () => {
  it("recovers all active tasks on startup by default", () => {
    expect(interruptedTaskWhereClause()).toEqual({
      sql: "status IN ('running', 'queued')",
      params: [],
    });
  });

  it("supports stale threshold for manual recovery", () => {
    expect(interruptedTaskWhereClause({ olderThanMinutes: 10 })).toEqual({
      sql: "status IN ('running', 'queued') AND datetime(updated_at) < datetime('now', ?)",
      params: ["-10 minutes"],
    });
  });
});
