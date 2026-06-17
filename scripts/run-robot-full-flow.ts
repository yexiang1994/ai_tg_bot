/**
 * Full-pipeline flow test: inject a robot_test message, then keep the
 * orchestrator alive until the entire pm -> frontend -> ptest -> project
 * -> robot_test chain completes (or times out).
 *
 * Usage:
 *   npx tsx scripts/run-robot-full-flow.ts \
 *     --chat <chatId> --marker <marker> \
 *     [--config config/orchestrator.team.yaml] \
 *     [--thread <threadId>] \
 *     [--timeout 60]
 */
import "dotenv/config";
import HttpsProxyAgent from "https-proxy-agent";
import { Telegraf } from "telegraf";
import Database from "better-sqlite3";
import { createOrchestratorApp } from "../src/app/index.js";
import { createRobotTestIngressMessage } from "../src/app/robot-test-ingress.js";
import { loadConfig } from "../src/config/index.js";

interface Args {
  chatId: number;
  marker: string;
  configPath: string;
  threadId?: number;
  timeoutMinutes: number;
}

const DEFAULT_TEXT = [
  "请设计一个很小、低风险、可本地验证的功能：在当前前端项目中新增一个流程测试状态页，页面展示标题Flow Test Smoke Page、当前时间占位文本、一个刷新状态按钮，以及一段说明文字用于验证 pm -> frontend -> ptest -> project 的自动化协作链路。",
  "要求：",
  "1. pm 必须输出完整 Product Plan，包含 Goal、User Flow、Requirements、Frontend Scope、Backend Scope、Data Flow、Acceptance Criteria、Handoff，并 handoff 给 frontend。",
  "2. frontend 必须读取 Product Plan，输出 Implementation Plan，完成实现，并输出 Self-check: PASS。",
  "3. ptest 必须读取 Product Plan 和 Implementation Plan，输出 Test Plan，执行测试，输出 Test Report。",
  "4. 成功时 ptest 输出 Verdict: PASS；失败时输出 Verdict: FAIL，并明确 Reject: pm 或 Reject: frontend。",
  "5. project 最后通过 /progress 或 /tasks 查看所有角色任务状态并总结。",
].join("\n");

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const config = loadConfig(args.configPath);
  const robotBot = config.telegram.bots?.find((bot) => bot.botId === "robot_test");
  if (!robotBot?.botToken) {
    throw new Error("robot_test bot is not configured with a Telegram token");
  }

  const text = `@sys_product_bot #需求 ${args.marker}\n${DEFAULT_TEXT}`;

  // Step 1: Post the message to Telegram via robot_test bot API
  const posted = await postTelegramMessage({
    token: robotBot.botToken,
    chatId: args.chatId,
    threadId: args.threadId,
    text,
  });

  console.log(
    JSON.stringify(
      {
        step: "telegram_posted",
        marker: args.marker,
        chatId: args.chatId,
        messageId: posted.message_id,
        date: posted.date,
      },
      null,
      2,
    ),
  );

  // Step 2: Create the orchestrator app and inject the message
  const app = createOrchestratorApp(config);

  await app.handleMessage(
    createRobotTestIngressMessage({
      chatId: args.chatId,
      threadId: args.threadId,
      text,
      botApiMessageId: posted.message_id,
      botApiDate: posted.date,
    }),
  );

  console.log(
    JSON.stringify(
      {
        step: "orchestrator_injected",
        marker: args.marker,
        sourceBotId: "robot_test",
        postedMessageId: posted.message_id,
      },
      null,
      2,
    ),
  );

  // Step 3: Keep the process alive until the pipeline completes or timeout
  const timeoutMs = args.timeoutMinutes * 60 * 1000;
  const startMs = Date.now();
  const pollIntervalMs = 30_000;

  console.log(`\n[flow-monitor] Waiting up to ${args.timeoutMinutes} minutes for pipeline completion...`);

  while (Date.now() - startMs < timeoutMs) {
    await sleep(pollIntervalMs);

    const { pipelineComplete, taskSummary } = checkPipelineStatus(
      config.storage.sqlitePath,
      args.chatId,
    );

    const elapsed = Math.round((Date.now() - startMs) / 1000);
    console.log(
      `[flow-monitor] +${elapsed}s - ${pipelineComplete ? "COMPLETE" : "IN_PROGRESS"}\n${taskSummary}`,
    );

    if (pipelineComplete) {
      console.log("\n[flow-monitor] Pipeline completed! Stopping orchestrator...");
      app.stop("flow-test-complete");
      return;
    }
  }

  console.log(`\n[flow-monitor] Timeout after ${args.timeoutMinutes} minutes!`);
  app.stop("flow-test-timeout");
  process.exitCode = 1;
}

function checkPipelineStatus(
  sqlitePath: string,
  chatId: number,
): { pipelineComplete: boolean; taskSummary: string } {
  const db = new Database(sqlitePath, { readonly: true });

  try {
    const tasks = db
      .prepare(
        `SELECT id, parent_task_id, role_id, status, stage, substr(text, 1, 60) as text
         FROM tasks
         WHERE chat_id = ? AND role_id != 'system'
         ORDER BY created_at DESC
         LIMIT 20`,
      )
      .all(chatId) as Array<{
      id: string;
      parent_task_id: string | null;
      role_id: string;
      status: string;
      stage: string;
      text: string;
    }>;

    if (tasks.length === 0) {
      return { pipelineComplete: false, taskSummary: "No tasks found yet" };
    }

    const lines: string[] = [];
    let hasRunning = false;
    let finalDone = false;

    for (const task of tasks) {
      const id8 = task.id.substring(0, 8);
      const icon =
        task.status === "succeeded"
          ? "✅"
          : task.status === "failed"
            ? "❌"
            : task.status === "running"
              ? "🔄"
              : task.status === "queued"
                ? "⏳"
                : "⚠️";
      lines.push(`  ${icon} [${task.role_id}] ${id8} status=${task.status} stage=${task.stage}`);

      if (task.status === "running" || task.status === "queued") {
        hasRunning = true;
      }

      if (
        (task.role_id === "project" && task.stage === "done" && task.status === "succeeded") ||
        (task.role_id === "robot_test" && task.status === "succeeded")
      ) {
        finalDone = true;
      }
    }

    const pipelineComplete = finalDone && !hasRunning;
    return { pipelineComplete, taskSummary: lines.join("\n") };
  } finally {
    db.close();
  }
}

function parseArgs(argv: string[]): Args {
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith("--")) {
      continue;
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new Error(`Missing value for ${arg}`);
    }
    values.set(arg.slice(2), value);
    index += 1;
  }

  const chatId = Number(values.get("chat") ?? values.get("chat-id"));
  if (!Number.isInteger(chatId)) {
    throw new Error(
      "Usage: tsx scripts/run-robot-full-flow.ts --chat <chatId> --marker <marker> [--config <path>] [--thread <threadId>] [--timeout <minutes>]",
    );
  }

  const marker = values.get("marker");
  if (!marker?.trim()) {
    throw new Error("Missing --marker");
  }

  const threadValue = values.get("thread") ?? values.get("thread-id");
  const threadId = threadValue === undefined ? undefined : Number(threadValue);
  if (threadValue !== undefined && !Number.isInteger(threadId)) {
    throw new Error("--thread must be an integer");
  }

  const timeoutMinutes = Number(values.get("timeout") ?? "60");
  if (!Number.isInteger(timeoutMinutes) || timeoutMinutes < 1) {
    throw new Error("--timeout must be a positive integer (minutes)");
  }

  return {
    chatId,
    marker,
    threadId,
    timeoutMinutes,
    configPath: values.get("config") ?? process.env.ORCHESTRATOR_CONFIG ?? "config/orchestrator.team.yaml",
  };
}

async function postTelegramMessage(input: {
  token: string;
  chatId: number;
  threadId?: number;
  text: string;
}): Promise<{ message_id: number; date?: number }> {
  const proxyUrl = process.env.HTTPS_PROXY ?? process.env.HTTP_PROXY;
  const bot = new Telegraf(input.token, {
    ...(proxyUrl ? { telegram: { agent: new HttpsProxyAgent(proxyUrl) } } : {}),
  });
  const extra: Record<string, unknown> = {};
  if (input.threadId !== undefined) {
    extra.message_thread_id = input.threadId;
  }
  const result = await bot.telegram.sendMessage(input.chatId, input.text, extra as any);
  return {
    message_id: result.message_id,
    date: result.date,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error));
  process.exitCode = 1;
});
