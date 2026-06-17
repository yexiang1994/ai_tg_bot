import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { normalizeTelegramUpdate } from "../src/telegram/normalize.js";
import { dispatchTelegramMessage, getTelegramLaunchRetryDelayMs, prepareTelegramReply } from "../src/telegram/index.js";

describe("normalizeTelegramUpdate", () => {
  it("extracts a text message from a Telegram update", () => {
    const normalized = normalizeTelegramUpdate({
      update_id: 10,
      message: {
        message_id: 20,
        text: "@frontend hello",
        chat: { id: 30 },
        from: { id: 40 },
      },
    });

    expect(normalized).toMatchObject({
      updateId: 10,
      messageId: 20,
      chatId: 30,
      userId: 40,
      text: "@frontend hello",
    });
  });

  it("returns null for an update without text", () => {
    expect(
      normalizeTelegramUpdate({
        update_id: 10,
        message: {
          message_id: 20,
          chat: { id: 30 },
          from: { id: 40 },
        },
      }),
    ).toBeNull();
  });
});

describe("prepareTelegramReply", () => {
  it("keeps short replies as text only", () => {
    const prepared = prepareTelegramReply("short reply", { attachmentsDir: tmpdir() });

    expect(prepared.text).toBe("short reply");
    expect(prepared.document).toBeUndefined();
  });

  it("turns long non-plan replies into a one-sentence markdown attachment notice", () => {
    const dir = mkdtempSync(join(tmpdir(), "tg-reply-"));
    const longText = "a".repeat(501);

    const prepared = prepareTelegramReply(longText, { attachmentsDir: dir });

    expect(prepared.text.split(/\r?\n/)).toHaveLength(1);
    expect(prepared.text).toContain("Markdown");
    expect(prepared.document?.path.endsWith(".md")).toBe(true);
    expect(readFileSync(prepared.document!.path, "utf8")).toContain(longText);

    rmSync(dir, { recursive: true, force: true });
  });

  it("summarizes long replies to one sentence when a markdown document is already attached", () => {
    const prepared = prepareTelegramReply("b".repeat(501), {
      attachmentsDir: tmpdir(),
      document: { path: join(tmpdir(), "report.md") },
    });

    expect(prepared.text.split(/\r?\n/)).toHaveLength(1);
    expect(prepared.text).toContain("Markdown");
    expect(prepared.document?.path.endsWith("report.md")).toBe(true);
  });
});

describe("dispatchTelegramMessage", () => {
  it("does not wait for long-running message handlers", async () => {
    let release!: () => void;
    const onMessage = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );

    dispatchTelegramMessage(onMessage, {
      updateId: 1,
      chatId: 2,
      userId: 3,
      messageId: 4,
      text: "long task",
      raw: {},
    });

    expect(onMessage).toHaveBeenCalledOnce();
    release();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
});

describe("getTelegramLaunchRetryDelayMs", () => {
  it("retries Telegram startup for 429 retry_after and 5xx errors", () => {
    expect(
      getTelegramLaunchRetryDelayMs({
        response: { error_code: 429, parameters: { retry_after: 5 } },
      }),
    ).toBe(5000);
    expect(getTelegramLaunchRetryDelayMs({ response: { error_code: 502 } })).toBe(5000);
    expect(getTelegramLaunchRetryDelayMs({ response: { error_code: 401 } })).toBeNull();
  });
});
