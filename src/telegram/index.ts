import { Telegraf } from "telegraf";
import _HttpsProxyAgent from "https-proxy-agent";
import { mkdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { OrchestratorConfig, StandardMessage } from "../types.js";
import { normalizeTelegramUpdate } from "./normalize.js";

export interface TelegramDocument {
  path: string;
  filename?: string;
}

export interface TelegramReplyOptions {
  threadId?: number;
  replyToMessageId?: number;
  botId?: string;
  document?: TelegramDocument;
}

export interface PreparedTelegramReply {
  text: string;
  document?: TelegramDocument;
}

export interface TelegramGateway {
  start(onMessage: (message: StandardMessage) => Promise<void>): Promise<void>;
  reply(chatId: number, text: string, options?: TelegramReplyOptions): Promise<void>;
  stop(reason?: string): void;
}

export function createTelegramGateway(config: OrchestratorConfig): TelegramGateway {
  const botConfigs =
    config.telegram.bots && config.telegram.bots.length > 0
      ? config.telegram.bots
      : [
          {
            botId: config.telegram.defaultBotId ?? "default",
            botToken: config.telegram.botToken ?? "",
            botTokenEnv: config.telegram.botTokenEnv ?? "TELEGRAM_BOT_TOKEN",
            roleIds: [],
          },
        ];
  const proxyAgent = createProxyAgent();
  const bots = new Map(
    botConfigs.map((botConfig) => [
      botConfig.botId,
      new Telegraf(botConfig.botToken, {
        handlerTimeout: 30 * 60 * 1000,
        ...(proxyAgent ? { telegram: { agent: proxyAgent } } : {}),
      }),
    ]),
  );

  return {
    async start(onMessage) {
      for (const [botId, bot] of bots) {
        console.log(`[telegram:${botId}] starting ${config.telegram.ingress.mode}`);

        // Pre-launch health check: verify the bot token works
        try {
          const me = await bot.telegram.getMe();
          console.log(`[telegram:${botId}] connected as @${me.username} (id=${me.id})`);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          console.error(`[telegram:${botId}] health check failed: ${message}; will retry during launch`);
        }

        bot.on("message", async (ctx) => {
          const message = normalizeTelegramUpdate(ctx.update);
          if (message) {
            console.log(
              `[telegram:${botId}] update=${message.updateId} chat=${message.chatId} user=${message.userId ?? "unknown"} text=${JSON.stringify(message.text)}`,
            );
            dispatchTelegramMessage(onMessage, { ...message, sourceBotId: botId });
          }
        });

        if (config.telegram.ingress.mode === "webhook") {
          void launchTelegramBotWithRetry(botId, () =>
            bot.launch({
              webhook: {
                domain: config.telegram.ingress.webhookUrl ?? "",
                secretToken: config.telegram.ingress.secretTokenEnv
                  ? process.env[config.telegram.ingress.secretTokenEnv]
                  : undefined,
              },
            }),
          ).then(() => {
            console.log(`[telegram:${botId}] webhook launched successfully`);
          }).catch((error) => {
            console.error(`[telegram:${botId}] startup stopped: ${error instanceof Error ? error.message : String(error)}`);
          });
        } else {
          void launchTelegramBotWithRetry(botId, () => bot.launch()).then(() => {
            console.log(`[telegram:${botId}] polling launched successfully`);
          }).catch((error) => {
            console.error(`[telegram:${botId}] startup stopped: ${error instanceof Error ? error.message : String(error)}`);
          });
        }
      }
    },

    async reply(chatId, text, options) {
      const botId = options?.botId ?? config.telegram.defaultBotId ?? botConfigs[0]?.botId;
      const bot = botId ? bots.get(botId) : undefined;
      if (!bot) {
        throw new Error(`Telegram bot not found: ${botId ?? "unknown"}`);
      }

      const prepared = prepareTelegramReply(text, {
        attachmentsDir: telegramRepliesDir(config),
        document: options?.document,
      });

      const extra: Record<string, unknown> = {};
      if (options?.threadId !== undefined) {
        extra.message_thread_id = options.threadId;
      }
      if (options?.replyToMessageId !== undefined) {
        extra.reply_parameters = { message_id: options.replyToMessageId };
      }

      console.log(`[telegram:${botId}] reply chat=${chatId} text=${JSON.stringify(prepared.text.slice(0, 120))}`);
      try {
        await bot.telegram.sendMessage(chatId, prepared.text, extra as any);
      } catch (error) {
        if (options?.replyToMessageId !== undefined && isReplyTargetMissingError(error)) {
          console.warn(`[telegram:${botId}] reply target missing; retrying without reply_parameters`);
          const fallbackExtra = { ...extra };
          delete fallbackExtra.reply_parameters;
          await bot.telegram.sendMessage(chatId, prepared.text, fallbackExtra as any);
          await sendDocumentIfPresent(bot, chatId, prepared.document, fallbackExtra);
          return;
        }
        throw error;
      }
      await sendDocumentIfPresent(bot, chatId, prepared.document, extra);
    },

    stop(reason) {
      for (const bot of bots.values()) {
        bot.stop(reason);
      }
    },
  };
}

async function launchTelegramBotWithRetry(botId: string, launch: () => Promise<void>): Promise<void> {
  for (;;) {
    try {
      await launch();
      return;
    } catch (error) {
      const retryDelayMs = getTelegramLaunchRetryDelayMs(error);
      if (retryDelayMs === null) {
        throw error;
      }

      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[telegram:${botId}] startup failed: ${message}; retrying in ${Math.ceil(retryDelayMs / 1000)}s`);
      await sleep(retryDelayMs);
    }
  }
}

export function getTelegramLaunchRetryDelayMs(error: unknown): number | null {
  const response = typeof error === "object" && error !== null ? (error as { response?: unknown }).response : undefined;
  const responseObject = typeof response === "object" && response !== null ? response : undefined;
  const errorCode = Number((responseObject as { error_code?: unknown } | undefined)?.error_code);

  if (errorCode === 429) {
    const parameters = (responseObject as { parameters?: unknown } | undefined)?.parameters;
    const retryAfter = Number(
      typeof parameters === "object" && parameters !== null
        ? (parameters as { retry_after?: unknown }).retry_after
        : undefined,
    );
    return Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 5000;
  }

  if (errorCode >= 500 && errorCode < 600) {
    return 5000;
  }

  const message = error instanceof Error ? error.message : String(error);
  return /fetch failed|etimedout|econnreset|socket disconnected|bad gateway/i.test(message) ? 5000 : null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function dispatchTelegramMessage(
  onMessage: (message: StandardMessage) => Promise<void>,
  message: StandardMessage,
): void {
  void onMessage(message).catch((error) => {
    console.error(
      `[telegram:${message.sourceBotId ?? "unknown"}] message handler failed update=${message.updateId}: ${
        error instanceof Error ? error.stack ?? error.message : String(error)
      }`,
    );
  });
}

export function prepareTelegramReply(
  text: string,
  options: { attachmentsDir: string; document?: TelegramDocument },
): PreparedTelegramReply {
  const maxInlineLength = 500;

  if (options.document) {
    return {
      text: text.length > maxInlineLength ? formatMarkdownAttachmentNotice(options.document) : text,
      document: options.document,
    };
  }

  if (text.length <= maxInlineLength) {
    return { text };
  }

  mkdirSync(options.attachmentsDir, { recursive: true });
  const fileName = `telegram-reply-${Date.now()}.md`;
  const path = join(options.attachmentsDir, fileName);
  writeFileSync(path, `# Telegram Reply\n\n${text}\n`, "utf8");
  const document = { path, filename: fileName };

  return {
    text: formatMarkdownAttachmentNotice(document),
    document,
  };
}

function formatMarkdownAttachmentNotice(document: TelegramDocument): string {
  return `内容较长，完整 Markdown 见附件：${document.filename ?? basename(document.path)}`;
}

async function sendDocumentIfPresent(
  bot: Telegraf,
  chatId: number,
  document: TelegramDocument | undefined,
  extra: Record<string, unknown>,
): Promise<void> {
  if (!document) {
    return;
  }

  const documentExtra = { ...extra };
  delete documentExtra.reply_parameters;

  try {
    await bot.telegram.sendDocument(
      chatId,
      { source: document.path, filename: document.filename ?? basename(document.path) },
      documentExtra as any,
    );
  } catch (error) {
    console.warn(`[telegram] failed to send document ${document.path}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function telegramRepliesDir(config: OrchestratorConfig): string {
  return config.storage.sqlitePath === ":memory:"
    ? join(process.cwd(), "data", "telegram-replies")
    : join(dirname(config.storage.sqlitePath), "telegram-replies");
}

// https-proxy-agent@5 is an untyped CJS module; import its constructor via default export.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const HttpsProxyAgent = _HttpsProxyAgent as any;

function createProxyAgent() {
  const proxyUrl = process.env.HTTPS_PROXY ?? process.env.HTTP_PROXY ?? process.env.https_proxy ?? process.env.http_proxy;
  return proxyUrl ? new HttpsProxyAgent(proxyUrl) : undefined;
}

function isReplyTargetMissingError(error: unknown): boolean {
  return error instanceof Error && error.message.includes("message to be replied not found");
}
