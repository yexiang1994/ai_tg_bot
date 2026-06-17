/**
 * Inject-only flow test: starts one orchestrator, injects a robot_test message,
 * and monitors the pipeline until completion. Does NOT call app.start() so no
 * Telegram polling conflicts.
 *
 * Usage:
 *   npx tsx scripts/inject-flow-test.ts --chat <chatId> --marker <marker> [--config path] [--timeout 60]
 */
import "dotenv/config";
import HttpsProxyAgent from "https-proxy-agent";
import { Telegraf } from "telegraf";
import { createOrchestratorApp } from "../src/app/index.js";
import { createRobotTestIngressMessage } from "../src/app/robot-test-ingress.js";
import { loadConfig } from "../src/config/index.js";

const DEFAULT_TEXT = [
  "请设计一个很小、低风险、可本地验证的功能：在当前前端项目中新增一个流程测试状态页，页面展示标题Flow Test Smoke Page、当前时间占位文本、一个刷新状态按钮，以及一段说明文字用于验证 pm -> frontend -> ptest -> project 的自动化协作链路。",
  "要求：",
  "1. pm 必须输出完整 Product Plan，包含 Goal、User Flow、Requirements、Frontend Scope、Backend Scope、Data Flow、Acceptance Criteria、Handoff，并 handoff 给 frontend。",
  "2. frontend 必须读取 Product Plan，输出 Implementation Plan，完成实现，并输出 Self-check: PASS。",
  "3. ptest 必须读取 Product Plan 和 Implementation Plan，输出 Test Plan，执行测试，输出 Test Report。",
  "4. 成功时 ptest 输出 Verdict: PASS；失败时输出 Verdict: FAIL，并明确 Reject: pm 或 Reject: frontend。",
  "5. project 最后通过 /progress 或 /tasks 查看所有角色任务状态并总结。",
].join("\n");

function parseArgs(argv: string[]): Record<string, string> {
  const values = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith("--")) continue;
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new Error("Missing value for " + arg);
    }
    values.set(arg.slice(2), value);
    i++;
  }
  return Object.fromEntries(values);
}

async function postTelegramMessage(
  token: string,
  chatId: number,
  threadId: number | undefined,
  text: string,
): Promise<{ message_id: number; date?: number }> {
  const proxyUrl = process.env.HTTPS_PROXY ?? process.env.HTTP_PROXY;
  const bot = new Telegraf(token, {
    ...(proxyUrl ? { telegram: { agent: new HttpsProxyAgent(proxyUrl) } } : {}),
  });
  const extra: Record<string, unknown> = {};
  if (threadId !== undefined) extra.message_thread_id = threadId;
  const result = await bot.telegram.sendMessage(chatId, text, extra as any);
  return { message_id: result.message_id, date: result.date };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const chatId = Number(args.chat ?? args["chat-id"]);
  if (!Number.isInteger(chatId)) {
    throw new Error("--chat <chatId> is required");
  }
  const marker = args.marker ?? "inject-" + Date.now();
  const configPath = args.config ?? process.env.ORCHESTRATOR_CONFIG ?? "config/orchestrator.team.yaml";
  const threadId = args.thread !== undefined ? Number(args.thread) : undefined;
  const timeoutMinutes = Number(args.timeout ?? "60");

  const config = loadConfig(configPath);
  const robotBot = config.telegram.bots?.find((bot) => bot.botId === "robot_test");
  if (!robotBot?.botToken) {
    throw new Error("robot_test bot not configured");
  }

  const text = "@sys_product_bot #需求 " + marker + "\n" + DEFAULT_TEXT;

  // Step 1: Post to Telegram
  console.log("[inject] Posting message with marker: " + marker);
  const posted = await postTelegramMessage(robotBot.botToken, chatId, threadId, text);
  console.log("[inject] Posted: messageId=" + posted.message_id + " date=" + posted.date);

  // Step 2: Create orchestrator and inject the message directly
  const app = createOrchestratorApp(config);

  console.log("[inject] Calling handleMessage with robot_test ingress...");
  await app.handleMessage(
    createRobotTestIngressMessage({
      chatId,
      threadId,
      text,
      botApiMessageId: posted.message_id,
      botApiDate: posted.date,
    }),
  );
  console.log("[inject] handleMessage returned");

  // Step 3: Monitor the database for pipeline completion
  console.log("\n[monitor] Waiting up to " + timeoutMinutes + "min for pipeline...");
  const startMs = Date.now();
  const timeoutMs = timeoutMinutes * 60_000;
  const pollMs = 30_000;

  while (Date.now() - startMs < timeoutMs) {
    await sleep(pollMs);
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { default: Database } = await import("better-sqlite3");
    const db = new Database(config.storage.sqlitePath, { readonly: true });

    const tasks = db
      .prepare(
        "SELECT id, role_id, status, stage, created_at FROM tasks WHERE chat_id = ? AND role_id != 'system' AND created_at > datetime('now', '-2 hours') ORDER BY created_at ASC",
      )
      .all(chatId) as Array<{
      id: string;
      role_id: string;
      status: string;
      stage: string;
      created_at: string;
    }>;

    db.close();

    const elapsed = Math.round((Date.now() - startMs) / 1000);
    if (tasks.length === 0) {
      console.log("[monitor] +" + elapsed + "s — no tasks yet");
      continue;
    }

    let hasActive = false;
    let finalDone = false;
    const lines: string[] = [];
    for (const t of tasks) {
      const id8 = t.id.substring(0, 8);
      const icon =
        t.status === "succeeded"
          ? "OK"
          : t.status === "failed"
            ? "FAIL"
            : t.status === "running"
              ? "RUN"
              : t.status === "queued"
                ? "Q"
                : "??";
      lines.push("  " + icon + " [" + t.role_id + "] " + id8 + " " + t.status + "/" + t.stage);
      if (t.status === "running" || t.status === "queued") hasActive = true;
      if (
        (t.role_id === "project" && t.stage === "done" && t.status === "succeeded") ||
        (t.role_id === "robot_test" && t.status === "succeeded")
      ) {
        finalDone = true;
      }
    }

    const status = finalDone && !hasActive ? "COMPLETE" : "IN_PROGRESS";
    console.log("[monitor] +" + elapsed + "s — " + status + "\n" + lines.join("\n"));

    if (finalDone && !hasActive) {
      console.log("\n[monitor] Pipeline complete!");
      return;
    }
  }

  console.log("\n[monitor] Timeout after " + timeoutMinutes + "min!");
  process.exitCode = 1;
}

main().catch((err) => {
  console.error(err instanceof Error ? err.stack ?? err.message : String(err));
  process.exitCode = 1;
});
