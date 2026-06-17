import type { StandardMessage } from "../types.js";

export interface RobotTestIngressMessageInput {
  chatId: number;
  text: string;
  botApiMessageId: number;
  botApiDate?: number;
  updateId?: number;
  threadId?: number;
  postedByBotId?: string;
}

export function createRobotTestIngressMessage(input: RobotTestIngressMessageInput): StandardMessage {
  const postedByBotId = input.postedByBotId ?? "robot_test";
  return {
    sourceBotId: postedByBotId,
    updateId: input.updateId ?? -Date.now(),
    chatId: input.chatId,
    userId: null,
    messageId: input.botApiMessageId,
    threadId: input.threadId,
    text: input.text,
    raw: {
      syntheticRobotTestIngress: {
        mode: "bot_api_bridge",
        postedByBotId,
        postedMessageId: input.botApiMessageId,
        postedDate: input.botApiDate,
        reason: "Telegram does not redeliver bot-authored messages to bot polling streams.",
      },
    },
  };
}
