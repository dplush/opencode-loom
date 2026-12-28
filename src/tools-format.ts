import { redactSensitiveText } from "./security.ts";
import { prop, readString } from "./server-helpers.ts";

export interface ParsedDecisionOption {
  readonly value: string;
  readonly label: string;
  readonly description?: string;
}

export function parseDecisionOptions(raw: unknown): ParsedDecisionOption[] {
  if (!Array.isArray(raw)) return [];
  const options: ParsedDecisionOption[] = [];
  for (const item of raw) {
    if (typeof item === "string") {
      const trimmed = item.trim();
      if (trimmed) {
        options.push({ value: trimmed, label: trimmed });
      }
      continue;
    }
    if (typeof item === "object" && item !== null) {
      const label = readString(item, "label")?.trim();
      if (!label) continue;
      const value = readString(item, "value")?.trim() || label;
      const description = readString(item, "description")?.trim();
      options.push(description ? { value, label, description } : { value, label });
    }
  }
  return options;
}

const READ_THREAD_MAX_CONTENT_CHARS = 20_000;
const READ_THREAD_STRING_LIMITS: readonly number[] = [4000, 2000, 1000, 500, 200, 80, 20];

export function redactUnknownStrings(value: unknown): unknown {
  if (typeof value === "string") return redactSensitiveText(value);
  if (Array.isArray(value)) return value.map((item) => redactUnknownStrings(item));
  if (typeof value === "object" && value !== null) {
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      result[key] = redactUnknownStrings(prop(value, key));
    }
    return result;
  }
  return value;
}

function truncateUnknownStrings(value: unknown, maxChars: number): unknown {
  if (typeof value === "string") {
    if (value.length <= maxChars) return value;
    return maxChars <= 1 ? "…" : `${value.slice(0, maxChars - 1)}…`;
  }
  if (Array.isArray(value)) return value.map((item) => truncateUnknownStrings(item, maxChars));
  if (typeof value === "object" && value !== null) {
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      result[key] = truncateUnknownStrings(prop(value, key), maxChars);
    }
    return result;
  }
  return value;
}

export function serializeReadThreadPayload(payload: {
  readonly thread: unknown;
  readonly sessionMissing: boolean;
  readonly recentMessageCount: number;
  readonly recent: unknown;
}): string {
  const direct = JSON.stringify(payload, null, 2);
  if (direct.length <= READ_THREAD_MAX_CONTENT_CHARS) return direct;
  for (const maxChars of READ_THREAD_STRING_LIMITS) {
    const bounded = JSON.stringify(
      {
        thread: truncateUnknownStrings(payload.thread, maxChars),
        sessionMissing: payload.sessionMissing,
        recentMessageCount: payload.recentMessageCount,
        recent: truncateUnknownStrings(payload.recent, maxChars),
        truncated: true,
      },
      null,
      2,
    );
    if (bounded.length <= READ_THREAD_MAX_CONTENT_CHARS) return bounded;
  }
  return JSON.stringify(
    {
      thread: truncateUnknownStrings(payload.thread, 80),
      sessionMissing: payload.sessionMissing,
      recentMessageCount: payload.recentMessageCount,
      recent: [],
      truncated: true,
      note: "Thread output was truncated to fit the size limit.",
    },
    null,
    2,
  ).slice(0, READ_THREAD_MAX_CONTENT_CHARS);
}
