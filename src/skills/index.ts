import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { OrchestratorConfig, RoleConfig } from "../types.js";

export interface ResolvedSkill {
  name: string;
  path: string;
  namespace?: string;
}

export function expandHomePath(path: string): string {
  return path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
}

export function discoverSkills(roots: string[]): Map<string, ResolvedSkill> {
  const skills = new Map<string, ResolvedSkill>();

  for (const root of roots) {
    const absoluteRoot = resolve(expandHomePath(root));
    if (!existsSync(absoluteRoot)) {
      continue;
    }

    for (const entry of readdirSync(absoluteRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) {
        continue;
      }

      const skillPath = join(absoluteRoot, entry.name, "SKILL.md");
      if (!existsSync(skillPath)) {
        continue;
      }

      skills.set(entry.name, {
        name: entry.name,
        path: skillPath,
      });
    }
  }

  return skills;
}

export function resolveSkillsForRole(config: OrchestratorConfig, role: RoleConfig): ResolvedSkill[] {
  const names = config.skills.perRole[role.roleId] ?? [];
  const discovered = discoverSkills(config.skills.roots);
  const resolved: ResolvedSkill[] = [];
  const userRoot = config.skills.userCodexSkillsRoot
    ? resolve(expandHomePath(config.skills.userCodexSkillsRoot))
    : null;

  for (const name of names) {
    if (name.startsWith("superpowers:")) {
      const skillName = name.slice("superpowers:".length);
      const skillPath = userRoot ? join(userRoot, skillName, "SKILL.md") : null;
      if (skillPath && existsSync(skillPath)) {
        resolved.push({ name, path: skillPath, namespace: "superpowers" });
      } else {
        resolved.push({ name, path: name, namespace: "superpowers" });
      }
      continue;
    }

    const skill = discovered.get(name);
    if (skill) {
      resolved.push(skill);
    }
  }

  return resolved;
}

export function findSuperpowersPlans(workspace: string): string[] {
  const plansDir = join(workspace, "docs", "superpowers", "plans");
  if (!existsSync(plansDir)) {
    return [];
  }

  return readdirSync(plansDir)
    .filter((file) => file.endsWith(".md"))
    .map((file) => join(plansDir, file));
}

export function formatSkillInstructions(config: OrchestratorConfig, role: RoleConfig): string {
  const lines: string[] = [];
  const skills = resolveSkillsForRole(config, role);

  const agentsPath = join(role.workspace, "AGENTS.md");
  if (existsSync(agentsPath)) {
    lines.push(`- 读取 workspace 角色约定: ${agentsPath}`);
  }

  const plans = findSuperpowersPlans(role.workspace);
  for (const plan of plans) {
    lines.push(`- 若存在实施计划，优先读取: ${plan}`);
  }

  for (const skill of skills) {
    if (skill.namespace === "superpowers" && skill.path === skill.name) {
      lines.push(`- REQUIRED SUB-SKILL: ${skill.name}`);
    } else {
      lines.push(`- 使用 skill: ${skill.name}（路径: ${skill.path}）`);
    }
  }

  if (lines.length === 0) {
    return "";
  }

  return ["## Required Skills", ...lines].join("\n");
}
