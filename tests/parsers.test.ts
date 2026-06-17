import { describe, expect, it } from "vitest";
import {
  extractQAVerdict,
  extractSelfCheckPassed,
  extractHandoffAssignee,
  looksLikeTestPlan,
} from "../src/workflow/parsers.js";

describe("workflow parsers", () => {
  it("extracts handoff assignee", () => {
    expect(extractHandoffAssignee("assignee: frontend")).toBe("frontend");
    expect(extractHandoffAssignee("assignee: ptest")).toBe("ptest");
  });

  it("detects self-check pass and fail", () => {
    expect(extractSelfCheckPassed("## Self-check\nlint ok\nSelf-check: PASS")).toBe(true);
    expect(extractSelfCheckPassed("Self-check: FAIL")).toBe(false);
    expect(extractSelfCheckPassed("no self check")).toBe(false);
  });

  it("extracts QA verdict", () => {
    expect(extractQAVerdict("Verdict: PASS")).toEqual({ pass: true, reason: undefined });
    expect(extractQAVerdict("Verdict: FAIL\nReject: pm\n原因: 规格不符")).toEqual({
      pass: false,
      reject: "pm",
      reason: "规格不符",
    });
  });

  it("detects test plan", () => {
    expect(looksLikeTestPlan("# Test Plan\n## Checklist")).toBe(true);
  });
});
