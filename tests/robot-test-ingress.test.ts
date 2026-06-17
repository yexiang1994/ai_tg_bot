import { describe, expect, it } from "vitest";
import { createRobotTestIngressMessage } from "../src/app/robot-test-ingress.js";

describe("robot_test ingress bridge", () => {
  it("creates an auditable robot_test message from a Telegram Bot API send result", () => {
    const message = createRobotTestIngressMessage({
      chatId: -5491355738,
      text: "@sys_product_bot #需求 FLOW_SMOKE_TEST run",
      botApiMessageId: 7,
      botApiDate: 1781667416,
      updateId: -12345,
    });

    expect(message).toMatchObject({
      sourceBotId: "robot_test",
      updateId: -12345,
      chatId: -5491355738,
      userId: null,
      messageId: 7,
      text: "@sys_product_bot #需求 FLOW_SMOKE_TEST run",
    });
    expect(message.raw).toMatchObject({
      syntheticRobotTestIngress: {
        mode: "bot_api_bridge",
        postedByBotId: "robot_test",
        postedMessageId: 7,
        postedDate: 1781667416,
        reason: expect.stringContaining("does not redeliver bot-authored messages"),
      },
    });
  });
});
