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

/** A field the user has not touched follows the project; an edited one keeps the user's text. */
export function rebaseDraftField(draft: string, previousSaved: string, nextSaved: string): string {
  return normalizeDraftField(draft) === normalizeDraftField(previousSaved) ? nextSaved : draft;
}

export function isSettingsDraftDirty(draft: SettingsDraftFields, saved: SettingsDraftFields): boolean {
  for (const key of DRAFT_FIELD_KEYS) {
    if (normalizeDraftField(draft[key]) !== normalizeDraftField(saved[key])) return true;
  }
  return false;
}
