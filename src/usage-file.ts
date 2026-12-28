import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { prop, readNumber, readString } from "./server-helpers.ts";
import type { AssistantUsageRecord, UsageBucket } from "./usage-ledger.ts";

const MAX_READ_ATTEMPTS = 6;
const READ_RETRY_BASE_MS = 15;
const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export interface SessionMark {
  readonly at: number;
  readonly id: string;
}

export interface PendingRecord extends AssistantUsageRecord {
  readonly sessionID: string;
  readonly day: string;
  readonly projectID: string;
  readonly threadID: string | null;
}

export interface LedgerFileState {
  readonly version: 1;
  readonly startedAt: number;
  readonly buckets: UsageBucket[];
  readonly marks: Record<string, SessionMark>;
  readonly freeLimits: Record<string, number>;
}

export type DiskRead =
  | { readonly kind: "missing" }
  | { readonly kind: "corrupt" }
  | { readonly kind: "io_error" }
  | { readonly kind: "ok"; readonly state: LedgerFileState };

type FileTextRead =
  | { readonly kind: "missing" }
  | { readonly kind: "io_error" }
  | { readonly kind: "ok"; readonly text: string };

export function emptyFileState(startedAt: number): LedgerFileState {
  return { version: 1, startedAt, buckets: [], marks: {}, freeLimits: {} };
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const code = Reflect.get(error, "code");
  return typeof code === "string" ? code : undefined;
}

function isRetryableReadError(code: string | undefined): boolean {
  return code === "EPERM" || code === "EACCES" || code === "EBUSY";
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseBucket(raw: unknown): UsageBucket | null {
  if (!isRecord(raw)) return null;
  const day = readString(raw, "day") ?? "";
  const projectID = readString(raw, "projectID")?.trim() ?? "";
  const threadRaw = prop(raw, "threadID");
  const providerID = readString(raw, "providerID")?.trim() ?? "";
  const modelID = readString(raw, "modelID")?.trim() ?? "";
  if (!DAY_PATTERN.test(day) || !projectID || !providerID || !modelID) return null;
  if (threadRaw !== null && typeof threadRaw !== "string") return null;
  const inputTokens = prop(raw, "inputTokens");
  const outputTokens = prop(raw, "outputTokens");
  const reasoningTokens = prop(raw, "reasoningTokens");
  const cacheReadTokens = prop(raw, "cacheReadTokens");
  const cacheWriteTokens = prop(raw, "cacheWriteTokens");
  const costUsd = prop(raw, "costUsd");
  const messages = prop(raw, "messages");
  if (
    !isFiniteNonNegative(inputTokens) ||
    !isFiniteNonNegative(outputTokens) ||
    !isFiniteNonNegative(reasoningTokens) ||
    !isFiniteNonNegative(cacheReadTokens) ||
    !isFiniteNonNegative(cacheWriteTokens) ||
    !isFiniteNonNegative(costUsd) ||
    !isFiniteNonNegative(messages)
  ) {
    return null;
  }
  return {
    day,
    projectID,
    threadID: threadRaw,
    providerID,
    modelID,
    inputTokens,
    outputTokens,
    reasoningTokens,
    cacheReadTokens,
    cacheWriteTokens,
    costUsd,
    messages,
  };
}

function parseMark(raw: unknown): SessionMark | null {
  if (!isRecord(raw)) return null;
  const at = readNumber(raw, "at");
  const id = readString(raw, "id")?.trim() ?? "";
  if (at === undefined || !Number.isFinite(at) || at < 0 || !id) return null;
  return { at, id };
}

function parseLedgerState(raw: unknown): LedgerFileState | null {
  if (!isRecord(raw)) return null;
  if (prop(raw, "version") !== 1) return null;
  const startedAt = readNumber(raw, "startedAt");
  if (startedAt === undefined || !Number.isFinite(startedAt) || startedAt < 0) return null;
  const bucketsRaw = prop(raw, "buckets");
  if (!Array.isArray(bucketsRaw)) return null;
  const buckets: UsageBucket[] = [];
  for (const item of bucketsRaw) {
    const bucket = parseBucket(item);
    if (!bucket) return null;
    buckets.push(bucket);
  }
  const marksRaw = prop(raw, "marks");
  if (!isRecord(marksRaw)) return null;
  const marks: Record<string, SessionMark> = {};
  for (const [sessionID, value] of Object.entries(marksRaw)) {
    const mark = parseMark(value);
    if (!sessionID || !mark) return null;
    marks[sessionID] = mark;
  }
  const freeRaw = prop(raw, "freeLimits");
  if (!isRecord(freeRaw)) return null;
  const freeLimits: Record<string, number> = {};
  for (const [key, value] of Object.entries(freeRaw)) {
    if (!key || typeof value !== "number" || !Number.isFinite(value)) return null;
    freeLimits[key] = value;
  }
  return { version: 1, startedAt, buckets, marks, freeLimits };
}

export async function quarantineCorruptFile(filePath: string, nowMs: () => number): Promise<void> {
  const target = `${filePath}.corrupt-${nowMs()}-${crypto.randomBytes(3).toString("hex")}`;
  try {
    await fs.rename(filePath, target);
  } catch {
    // Best effort: if the file cannot be moved, leave it untouched for the user.
  }
}

async function renameWithRetry(src: string, dest: string): Promise<void> {
  let attempt = 0;
  while (true) {
    try {
      await fs.rename(src, dest);
      return;
    } catch (error) {
      const code = errorCode(error);
      if (isRetryableReadError(code) && attempt < 6) {
        attempt += 1;
        await delay(attempt * READ_RETRY_BASE_MS);
        continue;
      }
      await fs.rm(src, { force: true }).catch(() => undefined);
      throw error;
    }
  }
}

export async function writeStateAtomic(filePath: string, state: LedgerFileState): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  try {
    await fs.writeFile(tmp, JSON.stringify(state), "utf8");
    await renameWithRetry(tmp, filePath);
  } catch (error) {
    await fs.rm(tmp, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function readTextWithRetry(filePath: string): Promise<FileTextRead> {
  let attempt = 0;
  while (true) {
    try {
      return { kind: "ok", text: await fs.readFile(filePath, "utf8") };
    } catch (error) {
      const code = errorCode(error);
      if (code === "ENOENT") return { kind: "missing" };
      if (isRetryableReadError(code) && attempt + 1 < MAX_READ_ATTEMPTS) {
        attempt += 1;
        await delay(attempt * READ_RETRY_BASE_MS);
        continue;
      }
      return { kind: "io_error" };
    }
  }
}

export async function readDiskState(filePath: string): Promise<DiskRead> {
  const raw = await readTextWithRetry(filePath);
  if (raw.kind === "missing") return { kind: "missing" };
  if (raw.kind === "io_error") return { kind: "io_error" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.text.replace(/^\uFEFF/, ""));
  } catch {
    return { kind: "corrupt" };
  }
  const state = parseLedgerState(parsed);
  return state ? { kind: "ok", state } : { kind: "corrupt" };
}
