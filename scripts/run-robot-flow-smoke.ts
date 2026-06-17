import "dotenv/config";
import HttpsProxyAgent from "https-proxy-agent";
import { Telegraf } from "telegraf";
import { createOrchestratorApp } from "../src/app/index.js";
import { createRobotTestIngressMessage } from "../src/app/robot-test-ingress.js";
import { loadConfig } from "../src/config/index.js";

interface Args {
  chatId: number;
  marker: string;
  configPath: string;
  threadId?: number;
}

const DEFAULT_TEXT = [
  "请设计一个很小、低风险、可本地验证的功能：在当前前端项目中新增一个“流程测试状态页”，页面展示标题“Flow Test Smoke Page”、当前时间占位文本、一个“刷新状态”按钮，以及一段说明文字“用于验证 pm -> frontend -> ptest -> project 的自动化协作链路”。",
  "要求：",
  "1. pm 必须输出完整 Product Plan，包含 Goal、User Flow、Requirements、Frontend Scope、Backend Scope、Data Flow、Acceptance Criteria、Handoff，并 handoff 给 frontend。",
  "2. frontend 必须读取 Product Plan，输出 Implementation Plan，完成实现，并输出 Self-check: PASS。",
  "3. ptest 必须读取 Product Plan 和 Implementation Plan，输出 Test Plan，执行测试，输出 Test Report。",
  "4. 成功时 ptest 输出 Verdict: PASS；失败时输出 Verdict: FAIL，并明确 Reject: pm 或 Reject: frontend。",
  "5. project 最后通过 /progress 或 /tasks 查看所有角色任务状态并总结。",
  "6. robot_test 最终输出 Flow Test Report，记录 bot、role、taskId 后四位、状态、artifact/output、PASS/FAIL 结论。",
].join("\n");

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const config = loadConfig(args.configPath);
  const robotBot = config.telegram.bots?.find((bot) => bot.botId === "robot_test");
  if (!robotBot?.botToken) {
    throw new Error("robot_test bot is not configured with a Telegram token");
  }

  const text = `@sys_product_bot #需求 ${args.marker}\n${DEFAULT_TEXT}`;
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

  const app = createOrchestratorApp(config);
  try {
    await app.handleMessage(
      createRobotTestIngressMessage({
        chatId: args.chatId,
        threadId: args.threadId,
        text,
        botApiMessageId: posted.message_id,
        botApiDate: posted.date,
      }),
    );
  } finally {
    app.stop("robot-flow-smoke-complete");
  }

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
    throw new Error("Usage: tsx scripts/run-robot-flow-smoke.ts --chat <chatId> --marker <marker> [--config <path>] [--thread <threadId>]");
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

  return {
    chatId,
    marker,
    threadId,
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

main().catch((error) => {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error));
  process.exitCode = 1;
});
