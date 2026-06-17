import { execSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const binding = join(root, "node_modules", "better-sqlite3", "build", "Release", "better_sqlite3.node");

if (existsSync(binding)) {
  process.exit(0);
}

const sqliteDir = join(root, "node_modules", "better-sqlite3");
if (!existsSync(join(sqliteDir, "package.json"))) {
  console.warn("[postinstall] better-sqlite3 not installed, skip native binding check");
  process.exit(0);
}

const target = process.version.slice(1);
const platform = process.platform;
const arch = process.arch;

console.log(`[postinstall] downloading better-sqlite3 prebuild for node ${target} ${platform} ${arch}`);
execSync(
  `npx --yes prebuild-install --target ${target} --runtime node --arch ${arch} --platform ${platform}`,
  { cwd: sqliteDir, stdio: "inherit" },
);

if (!existsSync(binding)) {
  console.error("[postinstall] better-sqlite3 native binding still missing after prebuild-install");
  process.exit(1);
}
