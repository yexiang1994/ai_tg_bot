export function isCursorAuthError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  const code = typeof error === "object" && error !== null && "code" in error ? String(error.code) : "";
  const detailErrors = cursorDetailDebugErrors(error);

  return (
    /ERROR_NOT_LOGGED_IN/i.test(message) ||
    /ERROR_NOT_LOGGED_IN/i.test(code) ||
    detailErrors.some((detailError) => /ERROR_NOT_LOGGED_IN/i.test(detailError)) ||
    (code === "16" && /unauthenticated/i.test(message)) ||
    /unauthenticated/i.test(message) ||
    /not logged in/i.test(message)
  );
}

export function isCursorConnectError(error: unknown): boolean {
  if (error instanceof Error && error.name === "ConnectError") {
    return true;
  }

  const message = error instanceof Error ? error.message : String(error);
  return /ConnectError/i.test(message);
}

export function normalizeCursorExecutorError(error: unknown): Error {
  if (error instanceof Error && /^Cursor (agent startup failed|认证失败|执行失败):/i.test(error.message)) {
    return error;
  }

  if (isCursorAuthError(error)) {
    return new Error(
      "Cursor 认证失败：请检查 CURSOR_API_KEY 或本机 cursor login 状态 (ERROR_NOT_LOGGED_IN)",
    );
  }

  if (error instanceof Error) {
    return new Error(`Cursor 执行失败: ${error.message}`);
  }

  return new Error(`Cursor 执行失败: ${String(error)}`);
}

function cursorDetailDebugErrors(error: unknown): string[] {
  if (typeof error !== "object" || error === null || !("details" in error) || !Array.isArray(error.details)) {
    return [];
  }

  return error.details
    .map((detail) => {
      if (typeof detail !== "object" || detail === null || !("debug" in detail)) {
        return "";
      }
      const debug = detail.debug;
      if (typeof debug !== "object" || debug === null || !("error" in debug)) {
        return "";
      }
      return String(debug.error);
    })
    .filter(Boolean);
}
