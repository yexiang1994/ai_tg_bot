import { describe, expect, it } from "vitest";
import {
  isCursorAuthError,
  isCursorConnectError,
  normalizeCursorExecutorError,
} from "../src/executors/cursor-errors.js";

describe("cursor-errors", () => {
  it("detects cursor auth errors", () => {
    expect(isCursorAuthError(new Error("ConnectError: [unauthenticated] ERROR_NOT_LOGGED_IN"))).toBe(true);
    expect(isCursorAuthError({ code: "ERROR_NOT_LOGGED_IN", message: "failed" })).toBe(true);
    expect(isCursorAuthError(new Error("network timeout"))).toBe(false);
  });

  it("detects connect errors", () => {
    const error = new Error("connect failed");
    error.name = "ConnectError";
    expect(isCursorConnectError(error)).toBe(true);
    expect(isCursorConnectError(new Error("ConnectError: refused"))).toBe(true);
  });

  it("normalizes auth errors to actionable messages", () => {
    const normalized = normalizeCursorExecutorError(
      new Error("ConnectError: [unauthenticated] ERROR_NOT_LOGGED_IN"),
    );
    expect(normalized.message).toContain("CURSOR_API_KEY");
    expect(normalized.message).toContain("ERROR_NOT_LOGGED_IN");
  });

  it("detects Cursor auth errors from ConnectError details", () => {
    const error = {
      name: "ConnectError",
      code: 16,
      message: "[unauthenticated] Error",
      stack: "raw stack should not leak",
      details: [
        {
          debug: {
            error: "ERROR_NOT_LOGGED_IN",
            details: {
              title: "Authentication error",
            },
          },
        },
      ],
    };

    expect(isCursorAuthError(error)).toBe(true);
    const normalized = normalizeCursorExecutorError(error);
    expect(normalized.message).toContain("CURSOR_API_KEY");
    expect(normalized.message).toContain("ERROR_NOT_LOGGED_IN");
    expect(normalized.message).not.toContain("raw stack should not leak");
  });
});
