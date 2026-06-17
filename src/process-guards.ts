export function installProcessGuards(): void {
  process.on("unhandledRejection", (reason) => {
    console.error("[orchestrator] unhandled rejection (process continues):", formatProcessError(reason));
  });
}

function formatProcessError(reason: unknown): string {
  if (reason instanceof Error) {
    return reason.stack ?? reason.message;
  }

  return String(reason);
}
