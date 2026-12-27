export interface SettingsDraftFields {
  name: string;
  goal: string;
  instructions: string;
  coordinatorModel: string;
  threadModel: string;
  tierFast: string;
  tierStandard: string;
  tierHeavy: string;
  maxConcurrent: string;
  verifyCommand: string;
  threadStartMode: string;
}

const DRAFT_FIELD_KEYS: readonly (keyof SettingsDraftFields)[] = [
  "name",
  "goal",
  "instructions",
  "coordinatorModel",
  "threadModel",
  "tierFast",
  "tierStandard",
  "tierHeavy",
  "maxConcurrent",
  "verifyCommand",
  "threadStartMode",
];

function normalizeDraftField(value: string): string {
  return value.trim();
}

export function isSettingsDraftDirty(draft: SettingsDraftFields, saved: SettingsDraftFields): boolean {
  for (const key of DRAFT_FIELD_KEYS) {
    if (normalizeDraftField(draft[key]) !== normalizeDraftField(saved[key])) return true;
  }
  return false;
}
