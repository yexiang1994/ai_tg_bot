import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { createArtifactStore } from "../src/artifacts/index.js";

describe("artifact store", () => {
  it("writes product and implementation plans to markdown files", () => {
    const root = join(tmpdir(), `tg-codex-artifact-store-${Date.now()}`);
    mkdirSync(root, { recursive: true });
    const store = createArtifactStore({
      root,
      productPlansDir: "product-plans",
      implementationPlansDir: "implementation-plans",
      testPlansDir: "test-plans",
      testReportsDir: "test-reports",
    });

    const productPlan = store.writeArtifact({
      taskId: "task-1",
      type: "product_plan",
      title: "登录优化",
      content: "# Product Plan: 登录优化",
    });
    const implementationPlan = store.writeArtifact({
      taskId: "task-2",
      type: "implementation_plan",
      title: "登录优化",
      content: "# Frontend Implementation Plan: 登录优化",
    });

    expect(existsSync(productPlan.path)).toBe(true);
    expect(existsSync(implementationPlan.path)).toBe(true);
    expect(productPlan.gitCommit).toMatch(/[a-f0-9]{40}/);
    expect(productPlan.gitUrl).toContain("product-plans");
    expect(readFileSync(productPlan.path, "utf8")).toContain("# Product Plan");
    expect(readFileSync(implementationPlan.path, "utf8")).toContain("# Frontend Implementation Plan");
    expect(execFileSync("git", ["-C", root, "log", "--oneline", "--", productPlan.path], { encoding: "utf8" })).toContain(
      "Add product_plan artifact",
    );

    rmSync(root, { recursive: true, force: true });
  });
});
