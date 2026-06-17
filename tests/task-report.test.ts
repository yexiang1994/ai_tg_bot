import { describe, expect, it } from "vitest";
import { filterMeaningfulTasks, formatProgressReply, formatTaskListReply, isMeaningfulTask, summarizeTaskDescription } from "../src/app/task-report.js";
import type { TaskRecord } from "../src/types.js";

function task(overrides: Partial<TaskRecord> & Pick<TaskRecord, "id" | "roleId" | "status" | "stage">): TaskRecord {
  return {
    updateId: 1,
    workspace: "w",
    chatId: 1,
    userId: 1,
    messageId: 1,
    text: "t",
    attempts: 0,
    createdAt: "2026-01-01",
    updatedAt: "2026-01-01",
    ...overrides,
  };
}

describe("task report", () => {
  it("filters system skipped noise", () => {
    const tasks = [
      task({ id: "s1", roleId: "system", status: "skipped", stage: "intake", error: "message addressed to another Telegram bot" }),
      task({ id: "p1", roleId: "pm", status: "succeeded", stage: "product_planning" }),
      task({ id: "q1", roleId: "ptest", status: "failed", stage: "rejected_to_pm", error: "QA verdict failed" }),
    ];

    expect(isMeaningfulTask(tasks[0], ["pm", "ptest"])).toBe(false);
    expect(filterMeaningfulTasks(tasks, { roleIds: ["pm", "ptest", "frontend", "project"], projectId: null })).toHaveLength(2);
  });

  it("formats structured task list in Chinese", () => {
    const text = formatTaskListReply(
      [
        task({
          id: "4ec996d7-4160-4fdd-a411-d92b2654daec",
          roleId: "pm",
          status: "succeeded",
          stage: "product_planning",
          text: "@sys_product_bot #需求 做一个财经新闻采集器",
        }),
      ],
      [{ roleId: "pm", displayName: "产品经理" } as any],
      { projectId: "demo", projectName: "Demo", hiddenCount: 7 },
    );

    expect(text).toContain("任务列表");
    expect(text).toContain("项目: Demo");
    expect(text).toContain("产品经理");
    expect(text).toContain("任务: 做一个财经新闻采集器");
    expect(text).toContain("产品规划");
    expect(text).toContain("已完成");
    expect(text).not.toContain("Recent tasks");
    expect(text).not.toContain("role=system");
    expect(text).not.toContain("4ec996d7");
    expect(text).toContain("已忽略 7 条");
  });

  it("summarizes task text for display", () => {
    expect(summarizeTaskDescription("@sys_project_bot #需求 做一个登录页")).toBe("做一个登录页");
    expect(summarizeTaskDescription("项目总指挥已下达任务：修复首页样式")).toBe("修复首页样式");
  });
  it("includes robot_test in project progress when the role is configured", () => {
    const text = formatProgressReply(
      [
        { roleId: "pm", displayName: "PM" } as any,
        { roleId: "frontend", displayName: "Frontend" } as any,
        { roleId: "ptest", displayName: "QA" } as any,
        { roleId: "project", displayName: "Project" } as any,
        { roleId: "robot_test", displayName: "Flow Test" } as any,
      ],
      [
        task({ id: "r1", roleId: "robot_test", status: "succeeded", stage: "done", text: "@sys_robot_test_bot E2E run flow" }),
      ],
      { projectId: null },
    );

    expect(text).toContain("Flow Test");
    expect(text).toContain("E2E run flow");
  });
});
