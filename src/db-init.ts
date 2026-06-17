import { loadConfig } from "./config/index.js";
import { initializeDatabase } from "./storage/index.js";

const configPath = process.env.ORCHESTRATOR_CONFIG ?? "config/orchestrator.yaml";
const config = loadConfig(configPath);

initializeDatabase(config.storage.sqlitePath);
console.log(`Initialized SQLite database at ${config.storage.sqlitePath}`);
