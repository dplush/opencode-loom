export type ThreadQuickAction = "stop" | "resolve" | "reopen" | "snooze" | "unsnooze";

export function threadActionBusyKey(threadID: string, action: ThreadQuickAction): string {
  return `thread-action:${action}:${threadID}`;
}

export type CollisionAction = "wait" | "isolate" | "dismiss";

export function collisionBusyKey(threadID: string, action: CollisionAction): string {
  return `collision:${action}:${threadID}`;
}

function readProp(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null) return undefined;
  for (const [entryKey, entryValue] of Object.entries(value)) {
    if (entryKey === key) return entryValue;
  }
  return undefined;
}

export function isolationConfirmedByServer(rawThread: unknown): boolean {
  if (readProp(rawThread, "isolate") === true) return true;
  const worktreeDirectory = readProp(rawThread, "worktreeDirectory");
  return typeof worktreeDirectory === "string" && worktreeDirectory.trim().length > 0;
}
