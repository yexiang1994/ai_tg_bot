import { describe, it, expect } from "vitest";
import {
  checkRetryLimit,
  classifyProblemType,
  extractRetryEventsFromTasks,
  type RetryEvent,
  type RetryProblemType,
} from "../src/app/retry-guard.js";

describe("retry-guard", () => {
  describe("classifyProblemType", () => {
    it("classifies rejected_to_dev as qa_reject_dev", () => {
      expect(classifyProblemType("rejected_to_dev")).toBe("qa_reject_dev");
    });

    it("classifies rejected_to_pm as qa_reject_pm", () => {
      expect(classifyProblemType("rejected_to_pm")).toBe("qa_reject_pm");
    });

    it("classifies frontend_self_check as self_check_fail", () => {
      expect(classifyProblemType("frontend_self_check")).toBe("self_check_fail");
    });

    it("classifies error with 'Project acceptance' as project_reject", () => {
      expect(classifyProblemType("blocked", undefined, "Project acceptance failed")).toBe("project_reject");
    });

    it("classifies error with 'Self-check' as self_check_fail", () => {
      expect(classifyProblemType("blocked", undefined, "Self-check missing or failed")).toBe("self_check_fail");
    });

    it("defaults to execution_failed for unknown cases", () => {
      expect(classifyProblemType("blocked", undefined, "Something else")).toBe("execution_failed");
    });
  });

  describe("checkRetryLimit", () => {
    it("does not stop when there are fewer than 3 events", () => {
      const events: RetryEvent[] = [
        { taskId: "task-1", parentTaskId: "parent-1", problemType: "qa_reject_dev", reason: "bug", roleId: "ptest", timestamp: "2024-01-01T00:00:00Z" },
        { taskId: "task-2", parentTaskId: "parent-1", problemType: "qa_reject_dev", reason: "bug", roleId: "ptest", timestamp: "2024-01-01T00:01:00Z" },
      ];
      const result = checkRetryLimit(events, "qa_reject_dev", "parent-1");
      expect(result.shouldStop).toBe(false);
      expect(result.count).toBe(2);
    });

    it("stops when there are 3 or more related events", () => {
      const events: RetryEvent[] = [
        { taskId: "task-1", parentTaskId: "parent-1", problemType: "qa_reject_dev", reason: "bug A", roleId: "ptest", timestamp: "2024-01-01T00:00:00Z" },
        { taskId: "task-2", parentTaskId: "parent-1", problemType: "qa_reject_dev", reason: "bug B", roleId: "ptest", timestamp: "2024-01-01T00:01:00Z" },
        { taskId: "task-3", parentTaskId: "parent-1", problemType: "qa_reject_dev", reason: "bug C", roleId: "ptest", timestamp: "2024-01-01T00:02:00Z" },
      ];
      const result = checkRetryLimit(events, "qa_reject_dev", "parent-1");
      expect(result.shouldStop).toBe(true);
      expect(result.count).toBe(3);
      expect(result.message).toContain("叫停");
    });

    it("does not mix different problem types", () => {
      const events: RetryEvent[] = [
        { taskId: "task-1", parentTaskId: "parent-1", problemType: "qa_reject_dev", reason: "bug", roleId: "ptest", timestamp: "2024-01-01T00:00:00Z" },
        { taskId: "task-2", parentTaskId: "parent-1", problemType: "qa_reject_pm", reason: "spec", roleId: "ptest", timestamp: "2024-01-01T00:01:00Z" },
        { taskId: "task-3", parentTaskId: "parent-1", problemType: "qa_reject_pm", reason: "spec", roleId: "ptest", timestamp: "2024-01-01T00:02:00Z" },
      ];
      const result = checkRetryLimit(events, "qa_reject_dev", "parent-1");
      expect(result.shouldStop).toBe(false);
      expect(result.count).toBe(1);
    });

    it("traces along parentTaskId chain", () => {
      const events: RetryEvent[] = [
        { taskId: "root", problemType: "qa_reject_dev", reason: "bug", roleId: "ptest", timestamp: "2024-01-01T00:00:00Z" },
        { taskId: "child-1", parentTaskId: "root", problemType: "qa_reject_dev", reason: "bug", roleId: "ptest", timestamp: "2024-01-01T00:01:00Z" },
        { taskId: "child-2", parentTaskId: "child-1", problemType: "qa_reject_dev", reason: "bug", roleId: "ptest", timestamp: "2024-01-01T00:02:00Z" },
      ];
      // 检查以 root 为 parent 的链
      const result = checkRetryLimit(events, "qa_reject_dev", "child-1");
      expect(result.shouldStop).toBe(true);
      expect(result.count).toBe(3);
    });

    it("traces to root task when rootTaskId is provided", () => {
      const events: RetryEvent[] = [
        { taskId: "pm-root", problemType: "execution_failed", reason: "", roleId: "pm", timestamp: "2024-01-01T00:00:00Z" },
        { taskId: "fe-1", parentTaskId: "pm-root", problemType: "execution_failed", reason: "", roleId: "frontend", timestamp: "2024-01-01T00:01:00Z" },
        { taskId: "qa-1", parentTaskId: "fe-1", problemType: "qa_reject_dev", reason: "bug A", roleId: "ptest", timestamp: "2024-01-01T00:02:00Z" },
        { taskId: "fe-2", parentTaskId: "qa-1", problemType: "execution_failed", reason: "", roleId: "frontend", timestamp: "2024-01-01T00:03:00Z" },
        { taskId: "qa-2", parentTaskId: "fe-2", problemType: "qa_reject_dev", reason: "bug A again", roleId: "ptest", timestamp: "2024-01-01T00:04:00Z" },
        { taskId: "fe-3", parentTaskId: "qa-2", problemType: "execution_failed", reason: "", roleId: "frontend", timestamp: "2024-01-01T00:05:00Z" },
        { taskId: "qa-3", parentTaskId: "fe-3", problemType: "qa_reject_dev", reason: "bug A 3rd time", roleId: "ptest", timestamp: "2024-01-01T00:06:00Z" },
      ];
      // With rootTaskId="pm-root", should count all qa_reject_dev in the tree
      const result = checkRetryLimit(events, "qa_reject_dev", "qa-2", "pm-root");
      expect(result.shouldStop).toBe(true);
      expect(result.count).toBe(3);
    });
  });

  describe("extractRetryEventsFromTasks", () => {
    it("extracts events from failed tasks", () => {
      const tasks = [
        { id: "task-1", parentTaskId: undefined, roleId: "frontend", status: "failed", stage: "rejected_to_dev", error: "BUG-001", updatedAt: "2024-01-01T00:00:00Z" },
        { id: "task-2", parentTaskId: "task-1", roleId: "ptest", status: "succeeded", stage: "qa_passed", error: null, updatedAt: "2024-01-01T00:01:00Z" },
      ];
      const events = extractRetryEventsFromTasks(tasks);
      // v2: both failed and succeeded tasks are included (succeeded as chain nodes)
      expect(events).toHaveLength(2);
      const failedEvents = events.filter(e => e.problemType === "qa_reject_dev");
      expect(failedEvents).toHaveLength(1);
      expect(failedEvents[0].taskId).toBe("task-1");
    });

    it("extracts events from blocked tasks", () => {
      const tasks = [
        { id: "task-1", parentTaskId: undefined, roleId: "frontend", status: "blocked", stage: "blocked", error: "Self-check missing", updatedAt: "2024-01-01T00:00:00Z" },
      ];
      const events = extractRetryEventsFromTasks(tasks);
      expect(events).toHaveLength(1);
      expect(events[0].problemType).toBe("self_check_fail");
    });

    it("includes succeeded tasks as chain nodes for link tracing", () => {
      const tasks = [
        { id: "task-1", parentTaskId: undefined, roleId: "pm", status: "succeeded", stage: "ready_for_frontend", error: null, updatedAt: "2024-01-01T00:00:00Z" },
      ];
      const events = extractRetryEventsFromTasks(tasks);
      // v2: succeeded tasks are included as chain nodes (they won't match real problem types in checkRetryLimit)
      expect(events).toHaveLength(1);
      expect(events[0].taskId).toBe("task-1");
      // Their problemType is a placeholder that won't match any real problem
      expect(events[0].problemType).toBe("execution_failed");
      expect(events[0].reason).toBe("");
    });
  });
});
