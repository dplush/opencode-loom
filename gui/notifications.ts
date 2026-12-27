export type NotificationLevelValue = "all" | "important" | "off";

export function normalizeNotificationSetting(
  value: NotificationLevelValue | undefined,
): NotificationLevelValue {
  if (value === "all" || value === "important" || value === "off") return value;
  return "important";
}

export function shouldNotifyThreadTransition(
  setting: NotificationLevelValue | undefined,
  becameWaiting: boolean,
  finishedAfterWorking: boolean,
): boolean {
  const level = normalizeNotificationSetting(setting);
  if (level === "off") return false;
  if (!becameWaiting && !finishedAfterWorking) return false;
  if (finishedAfterWorking && !becameWaiting && level !== "all") return false;
  return true;
}

export function shouldCountWaitingBadge(
  setting: NotificationLevelValue | undefined,
  archived?: boolean,
): boolean {
  return archived !== true && normalizeNotificationSetting(setting) !== "off";
}

export interface DesktopNotificationGate {
  readonly notifiedProjectID: string;
  readonly openProjectID: string | null;
  readonly windowVisible: boolean;
  readonly windowFocused: boolean;
}

/**
 * Silences a desktop notification only while the user is looking at the
 * project that triggered it (window visible, app focused, same project open).
 * The host already skips notifications when the window is not in front, so
 * other projects and background windows still notify.
 */
export function shouldSuppressDesktopNotification(gate: DesktopNotificationGate): boolean {
  if (!gate.windowVisible || !gate.windowFocused) return false;
  return gate.openProjectID !== null && gate.openProjectID === gate.notifiedProjectID;
}
