export type ThreadQuickAction = "stop" | "resolve" | "reopen" | "snooze" | "unsnooze";

export function threadActionBusyKey(threadID: string, action: ThreadQuickAction): string {
  return `thread-action:${action}:${threadID}`;
}
