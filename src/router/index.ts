import type { RoleConfig, StandardMessage } from "../types.js";

export function routeMessageToRoles(message: StandardMessage, roles: RoleConfig[]): RoleConfig[] {
  const text = message.text.toLocaleLowerCase();

  return roles.filter((role) =>
    role.triggers.some((trigger) => text.includes(trigger.toLocaleLowerCase())),
  );
}

export function isMessageAllowedForRole(message: StandardMessage, role: RoleConfig): boolean {
  return (
    listAllows(role.allowedChatIds, message.chatId) &&
    listAllows(role.allowedUserIds, message.userId) &&
    (role.allowedThreadIds === undefined || role.allowedThreadIds.length === 0 || listAllows(role.allowedThreadIds, message.threadId))
  );
}

export function isMessageAllowedGlobally(
  message: StandardMessage,
  allowedChatIds: number[],
  allowedUserIds: number[],
): boolean {
  return listAllows(allowedChatIds, message.chatId) && listAllows(allowedUserIds, message.userId);
}

function listAllows(list: number[], value: number | null | undefined): boolean {
  if (list.length === 0) {
    return true;
  }

  if (value === null || value === undefined) {
    return false;
  }

  return list.includes(value);
}
