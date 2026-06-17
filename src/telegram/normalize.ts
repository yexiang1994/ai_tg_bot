import type { StandardMessage } from "../types.js";

export function normalizeTelegramUpdate(update: any): StandardMessage | null {
  const message = update.message ?? update.channel_post;
  const text = message?.text ?? message?.caption;

  if (!message || typeof text !== "string" || text.trim().length === 0) {
    return null;
  }

  return {
    updateId: update.update_id,
    chatId: message.chat.id,
    userId: message.from?.id ?? null,
    isFromBot: message.from?.is_bot === true,
    messageId: message.message_id,
    threadId: message.message_thread_id,
    text,
    raw: update,
  };
}
