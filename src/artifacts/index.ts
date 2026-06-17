import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import type { ArtifactType, ArtifactsConfig } from "../types.js";

export interface WriteArtifactInput {
  taskId: string;
  type: ArtifactType;
  title: string;
  content: string;
}

export interface WrittenArtifact {
  type: ArtifactType;
  path: string;
  gitCommit: string;
  gitUrl: string;
}

export interface ArtifactStore {
  writeArtifact(input: WriteArtifactInput): WrittenArtifact;
}

export function createArtifactStore(config: ArtifactsConfig): ArtifactStore {
  return {
    writeArtifact(input) {
      const dir = join(config.root, artifactDirForType(config, input.type));
      mkdirSync(dir, { recursive: true });

      const safeTitle = input.title
        .toLowerCase()
        .replace(/[^a-z0-9\u4e00-\u9fa5]+/gi, "-")
        .replace(/^-|-$/g, "")
        .slice(0, 80);
      const fileName = `${input.taskId}-${safeTitle || input.type}.md`;
      const path = join(dir, fileName);
      writeFileSync(path, input.content, "utf8");
      const git = commitArtifact(config.root, path, input.type);

      return { type: input.type, path, gitCommit: git.commit, gitUrl: git.url };
    },
  };
}

function commitArtifact(root: string, path: string, type: ArtifactType): { commit: string; url: string } {
  ensureGitRepo(root);

  const relativePath = toPosix(relative(root, path));
  runGit(root, ["add", "--", relativePath]);
  runGit(root, ["commit", "-m", `Add ${type} artifact`, "--", relativePath]);

  const commit = runGit(root, ["rev-parse", "HEAD"]).trim();
  return {
    commit,
    url: buildGitUrl(root, relativePath, commit),
  };
}

function ensureGitRepo(root: string): void {
  mkdirSync(root, { recursive: true });
  if (!existsSync(join(root, ".git"))) {
    runGit(root, ["init"]);
  }
  runGit(root, ["config", "user.email", "tg-codex-orchestrator@example.local"]);
  runGit(root, ["config", "user.name", "tg-codex-orchestrator"]);
}

function buildGitUrl(root: string, relativePath: string, commit: string): string {
  const remote = getGitRemote(root);
  if (remote) {
    const githubHttps = remote.match(/^https:\/\/github\.com\/(.+?)(?:\.git)?$/);
    if (githubHttps) {
      return `https://github.com/${githubHttps[1]}/blob/${commit}/${relativePath}`;
    }

    const githubSsh = remote.match(/^git@github\.com:(.+?)(?:\.git)?$/);
    if (githubSsh) {
      return `https://github.com/${githubSsh[1]}/blob/${commit}/${relativePath}`;
    }

    return `${remote}#${commit}:${relativePath}`;
  }

  return `file:///${toPosix(join(root, relativePath))}#${commit}`;
}

function getGitRemote(root: string): string | null {
  try {
    return runGit(root, ["config", "--get", "remote.origin.url"]).trim() || null;
  } catch {
    return null;
  }
}

function runGit(root: string, args: string[]): string {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function toPosix(path: string): string {
  return path.replace(/\\/g, "/");
}

function artifactDirForType(config: ArtifactsConfig, type: ArtifactType): string {
  switch (type) {
    case "product_plan":
      return config.productPlansDir;
    case "implementation_plan":
      return config.implementationPlansDir;
    case "test_plan":
      return config.testPlansDir;
    case "test_report":
      return config.testReportsDir;
    default:
      return config.implementationPlansDir;
  }
}
