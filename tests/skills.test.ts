import { describe, expect, it } from "vitest";
import { discoverSkills, formatSkillInstructions } from "../src/skills/index.js";
import { testRole, testSkillsConfig } from "./helpers.js";
import type { OrchestratorConfig } from "../src/types.js";

const config = {
  skills: {
    ...testSkillsConfig,
    roots: ["D:/work/ai/skill"],
    perRole: {
      frontend: ["wix-resume-style"],
    },
  },
} as unknown as OrchestratorConfig;

describe("skills", () => {
  it("discovers local project skills", () => {
    const skills = discoverSkills(["D:/work/ai/skill"]);
    expect(skills.has("wix-resume-style")).toBe(true);
  });

  it("injects skill paths into role prompts", () => {
    const role = testRole({
      roleId: "frontend",
      displayName: "前端工程师",
      triggers: ["@frontend"],
      workspace: "D:/work/ai/frontend-app",
      systemPrompt: "frontend",
    });

    const section = formatSkillInstructions(config, role);
    expect(section).toContain("wix-resume-style");
    expect(section).toContain("SKILL.md");
  });
});
