import "dotenv/config";
import { createOrchestratorApp } from "./app/index.js";
import { loadConfig } from "./config/index.js";
import { installProcessGuards } from "./process-guards.js";

installProcessGuards();

const configPath = process.env.ORCHESTRATOR_CONFIG ?? "config/orchestrator.yaml";
const config = loadConfig(configPath);

console.log(`[orchestrator] config file: ${configPath}`);
for (const role of config.roles) {
  console.log(`[orchestrator] role ${role.roleId} -> runtime ${role.runtime}`);
}

const app = createOrchestratorApp(config);

process.once("SIGINT", () => app.stop("SIGINT"));
process.once("SIGTERM", () => app.stop("SIGTERM"));

await app.start();
