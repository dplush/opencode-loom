import path from "node:path";
import { isSameDir, prop, readNumber, readString } from "./server-helpers.ts";
import { acquireFileLock } from "./store-lock.ts";
import type { ProjectStore } from "./store.ts";
import {
  emptyFileState,
  isFiniteNonNegative,
  isRecord,
  quarantineCorruptFile,
  readDiskState,
  writeStateAtomic,
  type LedgerFileState,
  type PendingRecord,
  type SessionMark,
} from "./usage-file.ts";

export const USAGE_RETENTION_DAYS = 90;
export const USAGE_WRITE_DELAY_MS = 300;

const MIN_RETRY_DELAY_MS = 25;
const SUBSCRIPTION_PROVIDERS = new Set<string>([
  "claude-agent",
  "antigravity-acp",
  "opencode-go",
  "google-ai-plan",
]);

export interface UsageBucket {
  day: string;
  projectID: string;
  threadID: string | null;
  providerID: string;
  modelID: string;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
  messages: number;
}

export interface AssistantUsageRecord {
  readonly id: string;
  readonly at: number;
  readonly providerID: string;
  readonly modelID: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly costUsd: number;
}

export interface UsageTotals {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly totalTokens: number;
  readonly chargedUsd: number;
  readonly equivalentUsd: number;
  readonly messages: number;
}

export interface UsageRow extends UsageTotals {
  readonly id: string;
  readonly label: string;
}

export interface UsageWindow {
  readonly totals: UsageTotals;
  readonly models: readonly UsageRow[];
  readonly projects: readonly UsageRow[];
  readonly threads: readonly UsageRow[];
}

export interface UsageFreeLimit {
  readonly modelID: string;
  readonly until: number;
}

export interface UsageBreakdown {
  readonly today: string;
  readonly sinceDay: string;
  readonly freeLimits: readonly UsageFreeLimit[];
  readonly windows: {
    readonly today: UsageWindow;
    readonly days7: UsageWindow;
    readonly days30: UsageWindow;
  };
}

export interface UsageLedgerSnapshot {
  readonly startedAt: number;
  readonly buckets: readonly UsageBucket[];
  readonly freeLimits: Readonly<Record<string, number>>;
}

export interface UsageLedgerOptions {
  readonly filePath: string;
  readonly nowMs?: () => number;
  readonly writeDelayMs?: number;
}

export interface UsageLedger {
  readonly filePath: string;
  recordMessages: (
    messages: readonly unknown[],
    owner: {
      readonly projectID: string;
      readonly threadID: string | null;
      readonly sessionID: string;
    },
  ) => Promise<number>;
  markFreeLimit: (modelKey: string, until: number) => Promise<void>;
  snapshot: () => Promise<UsageLedgerSnapshot>;
  flush: () => Promise<void>;
  dispose: () => Promise<void>;
}

type MutableTotals = {
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  chargedUsd: number;
  equivalentUsd: number;
  messages: number;
};

type RowAccumulator = {
  readonly id: string;
  readonly label: string;
  readonly totals: MutableTotals;
};

export function defaultUsageLedgerPath(stateFilePath: string): string {
  return path.join(path.dirname(stateFilePath), "opencode-projects-usage.json");
}

function safeAdd(a: number, b: number): number {
  const sum = a + b;
  return Number.isFinite(sum) ? sum : Number.MAX_SAFE_INTEGER;
}

function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

/** Local calendar day (`YYYY-MM-DD`), never UTC: a turn belongs to the day the user saw it. */
export function localDay(timestampMs: number): string {
  const date = new Date(timestampMs);
  if (!Number.isFinite(date.getTime())) return "";
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

/** The local day `offsetDays` from `nowMs`, using midday so DST transitions never shift the date. */
export function localDayWithOffset(nowMs: number, offsetDays: number): string {
  const base = new Date(Number.isFinite(nowMs) ? nowMs : Date.now());
  const shifted = new Date(base.getFullYear(), base.getMonth(), base.getDate() + offsetDays, 12, 0, 0, 0);
  return localDay(shifted.getTime());
}

function retentionCutoffDay(nowMs: number, retentionDays: number): string {
  return localDayWithOffset(nowMs, -(retentionDays - 1));
}

function normalizeMetric(value: unknown): number | null {
  if (value === undefined) return 0;
  return isFiniteNonNegative(value) ? value : null;
}

/** Reads completed assistant messages only, and rejects invalid token/cost figures. */
export function extractAssistantUsage(contextMessages: readonly unknown[]): AssistantUsageRecord[] {
  const records: AssistantUsageRecord[] = [];
  for (const message of contextMessages) {
    if (readString(message, "type") !== "assistant") continue;
    const id = readString(message, "id")?.trim();
    if (!id) continue;
    const time = prop(message, "time");
    const created = readNumber(time, "created");
    const completed = readNumber(time, "completed");
    if (created === undefined || !Number.isFinite(created) || created < 0) continue;
    // An unfinished assistant message has no `time.completed` yet.
    if (completed === undefined || !Number.isFinite(completed) || completed <= 0) continue;
    const model = prop(message, "model");
    const providerID = readString(model, "providerID")?.trim() ?? "";
    const modelID = readString(model, "id")?.trim() ?? "";
    if (!providerID || !modelID) continue;
    const tokens = prop(message, "tokens");
    if (tokens !== undefined && !isRecord(tokens)) continue;
    const cache = tokens !== undefined ? prop(tokens, "cache") : undefined;
    if (cache !== undefined && !isRecord(cache)) continue;
    const inputTokens = normalizeMetric(prop(tokens, "input"));
    const outputTokens = normalizeMetric(prop(tokens, "output"));
    const reasoningTokens = normalizeMetric(prop(tokens, "reasoning"));
    const cacheReadTokens = normalizeMetric(prop(cache, "read"));
    const cacheWriteTokens = normalizeMetric(prop(cache, "write"));
    const costUsd = normalizeMetric(prop(message, "cost"));
    if (
      inputTokens === null ||
      outputTokens === null ||
      reasoningTokens === null ||
      cacheReadTokens === null ||
      cacheWriteTokens === null ||
      costUsd === null
    ) {
      continue;
    }
    records.push({
      id,
      at: created,
      providerID,
      modelID,
      inputTokens,
      outputTokens,
      reasoningTokens,
      cacheReadTokens,
      cacheWriteTokens,
      costUsd,
    });
  }
  return records;
}

function compareMarkTuple(aAt: number, aID: string, bAt: number, bID: string): number {
  if (aAt !== bAt) return aAt - bAt;
  return aID.localeCompare(bID);
}

function isNewerMark(at: number, id: string, mark: SessionMark | undefined): boolean {
  if (mark === undefined) return true;
  return compareMarkTuple(at, id, mark.at, mark.id) > 0;
}

function sortPendingAscending(records: readonly PendingRecord[]): PendingRecord[] {
  return [...records].sort((a, b) => compareMarkTuple(a.at, a.id, b.at, b.id));
}

function bucketKey(
  day: string,
  projectID: string,
  threadID: string | null,
  providerID: string,
  modelID: string,
): string {
  return JSON.stringify([day, projectID, threadID, providerID, modelID]);
}

function copyBucket(bucket: UsageBucket): UsageBucket {
  return { ...bucket };
}

function bucketFromRecord(record: PendingRecord): UsageBucket {
  return {
    day: record.day,
    projectID: record.projectID,
    threadID: record.threadID,
    providerID: record.providerID,
    modelID: record.modelID,
    inputTokens: record.inputTokens,
    outputTokens: record.outputTokens,
    reasoningTokens: record.reasoningTokens,
    cacheReadTokens: record.cacheReadTokens,
    cacheWriteTokens: record.cacheWriteTokens,
    costUsd: record.costUsd,
    messages: 1,
  };
}

function accumulateIntoBucket(bucket: UsageBucket, record: PendingRecord): void {
  bucket.inputTokens = safeAdd(bucket.inputTokens, record.inputTokens);
  bucket.outputTokens = safeAdd(bucket.outputTokens, record.outputTokens);
  bucket.reasoningTokens = safeAdd(bucket.reasoningTokens, record.reasoningTokens);
  bucket.cacheReadTokens = safeAdd(bucket.cacheReadTokens, record.cacheReadTokens);
  bucket.cacheWriteTokens = safeAdd(bucket.cacheWriteTokens, record.cacheWriteTokens);
  bucket.costUsd = safeAdd(bucket.costUsd, record.costUsd);
  bucket.messages = safeAdd(bucket.messages, 1);
}

function mergePendingIntoState(
  base: LedgerFileState,
  pending: readonly PendingRecord[],
  pendingFreeLimits: ReadonlyMap<string, number>,
  nowMs: number,
  retentionDays: number,
): { readonly state: LedgerFileState; readonly changed: boolean } {
  const cutoff = retentionCutoffDay(nowMs, retentionDays);
  const buckets = new Map<string, UsageBucket>();
  for (const bucket of base.buckets) {
    buckets.set(bucketKey(bucket.day, bucket.projectID, bucket.threadID, bucket.providerID, bucket.modelID), copyBucket(bucket));
  }
  const marks: Record<string, SessionMark> = {};
  for (const [sessionID, mark] of Object.entries(base.marks)) marks[sessionID] = { ...mark };
  const freeLimits: Record<string, number> = { ...base.freeLimits };
  let changed = false;

  for (const record of sortPendingAscending(pending)) {
    if (record.at < base.startedAt) continue;
    if (record.day < cutoff) continue;
    const mark = marks[record.sessionID];
    if (!isNewerMark(record.at, record.id, mark)) continue;
    marks[record.sessionID] = { at: record.at, id: record.id };
    const key = bucketKey(record.day, record.projectID, record.threadID, record.providerID, record.modelID);
    const existing = buckets.get(key);
    if (existing === undefined) {
      buckets.set(key, bucketFromRecord(record));
    } else {
      accumulateIntoBucket(existing, record);
    }
    changed = true;
  }

  for (const [key, until] of pendingFreeLimits.entries()) {
    const current = freeLimits[key];
    const next = current === undefined ? until : Math.max(current, until);
    if (next !== current) {
      freeLimits[key] = next;
      changed = true;
    }
  }

  const retainedBuckets: UsageBucket[] = [];
  for (const bucket of buckets.values()) {
    if (bucket.day >= cutoff) retainedBuckets.push(bucket);
    else changed = true;
  }
  for (const [sessionID, mark] of Object.entries(marks)) {
    if (localDay(mark.at) < cutoff) {
      delete marks[sessionID];
      changed = true;
    }
  }
  for (const [key, until] of Object.entries(freeLimits)) {
    if (!Number.isFinite(until) || until <= nowMs) {
      delete freeLimits[key];
      changed = true;
    }
  }
  return {
    state: { version: 1, startedAt: base.startedAt, buckets: retainedBuckets, marks, freeLimits },
    changed,
  };
}

function normalizeDelay(value: number | undefined, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return fallback;
  return Math.floor(value);
}

export function createUsageLedger(options: UsageLedgerOptions): UsageLedger {
  const filePath = options.filePath;
  const nowMs = options.nowMs ?? (() => Date.now());
  const writeDelayMs = normalizeDelay(options.writeDelayMs, USAGE_WRITE_DELAY_MS);
  const retentionDays = USAGE_RETENTION_DAYS;
  const candidateStartedAt = nowMs();

  let metaLoaded = false;
  let metaStartedAt = candidateStartedAt;
  let metaMarks: Record<string, SessionMark> = {};
  let pending: PendingRecord[] = [];
  const pendingMarks = new Map<string, SessionMark>();
  const pendingFreeLimits = new Map<string, number>();
  let dirty = false;
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let queue: Promise<void> = Promise.resolve();

  const runSerial = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = queue.then(fn, fn);
    queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  const clearTimer = (): void => {
    clearTimeout(timer);
    timer = undefined;
  };

  const scheduleFlush = (delayMs: number = writeDelayMs): void => {
    if (disposed) return;
    if (timer !== undefined) return;
    timer = setTimeout(() => {
      timer = undefined;
      void flush();
    }, delayMs);
    timer.unref?.();
  };

  const ensureMetaLoaded = async (): Promise<void> => {
    if (metaLoaded) return;
    metaLoaded = true;
    const disk = await readDiskState(filePath);
    if (disk.kind === "ok") {
      metaStartedAt = disk.state.startedAt;
      metaMarks = { ...disk.state.marks };
      return;
    }
    metaStartedAt = candidateStartedAt;
    metaMarks = {};
  };

  const clearPending = (): void => {
    pending = [];
    pendingMarks.clear();
    pendingFreeLimits.clear();
    dirty = false;
  };

  const flushNowLocked = async (): Promise<void> => {
    clearTimer();
    if (pending.length === 0 && pendingFreeLimits.size === 0) {
      dirty = false;
      return;
    }
    let release: (() => Promise<void>) | undefined;
    try {
      release = await acquireFileLock(filePath, { now: nowMs });
      const disk = await readDiskState(filePath);
      if (disk.kind === "io_error") throw new Error("usage ledger read error");
      let base: LedgerFileState;
      let healedCorrupt = false;
      if (disk.kind === "ok") {
        base = disk.state;
      } else if (disk.kind === "corrupt") {
        await quarantineCorruptFile(filePath, nowMs);
        base = emptyFileState(metaStartedAt);
        healedCorrupt = true;
      } else {
        base = emptyFileState(metaStartedAt);
      }
      const merged = mergePendingIntoState(base, pending, pendingFreeLimits, nowMs(), retentionDays);
      if (!merged.changed && !healedCorrupt) {
        clearPending();
        return;
      }
      await writeStateAtomic(filePath, merged.state);
      metaLoaded = true;
      metaStartedAt = merged.state.startedAt;
      metaMarks = { ...merged.state.marks };
      clearPending();
    } finally {
      if (release !== undefined) await release().catch(() => undefined);
    }
  };

  const flushInternal = async (): Promise<void> => {
    try {
      await runSerial(flushNowLocked);
      return;
    } catch {
      /* Retry below. */
    }
    if (disposed) return;
    dirty = true;
    scheduleFlush(writeDelayMs > 0 ? writeDelayMs : MIN_RETRY_DELAY_MS);
  };

  const flush = async (): Promise<void> => {
    await flushInternal();
  };

  const recordMessagesImpl = async (
    records: readonly AssistantUsageRecord[],
    owner: { readonly projectID: string; readonly threadID: string | null; readonly sessionID: string },
  ): Promise<number> => {
    if (disposed) return 0;
    await ensureMetaLoaded();
    const now = nowMs();
    const cutoff = retentionCutoffDay(now, retentionDays);
    const sorted = [...records].sort((a, b) => compareMarkTuple(a.at, a.id, b.at, b.id));
    let accepted = 0;
    for (const record of sorted) {
      if (record.at < metaStartedAt) continue;
      const day = localDay(record.at);
      if (day < cutoff) continue;
      let currentMark = metaMarks[owner.sessionID];
      const pendingMark = pendingMarks.get(owner.sessionID);
      if (pendingMark !== undefined && isNewerMark(pendingMark.at, pendingMark.id, currentMark)) {
        currentMark = pendingMark;
      }
      if (!isNewerMark(record.at, record.id, currentMark)) continue;
      const pendingRecord: PendingRecord = {
        ...record,
        sessionID: owner.sessionID,
        day,
        projectID: owner.projectID,
        threadID: owner.threadID,
      };
      pending.push(pendingRecord);
      pendingMarks.set(owner.sessionID, { at: record.at, id: record.id });
      accepted += 1;
    }
    if (accepted === 0) return 0;
    dirty = true;
    scheduleFlush();
    return accepted;
  };

  const ledger: UsageLedger = {
    filePath,
    recordMessages: async (messages, owner) => {
      try {
        const records = extractAssistantUsage(messages);
        if (records.length === 0) return 0;
        return await runSerial(() => recordMessagesImpl(records, owner));
      } catch {
        return 0;
      }
    },
    markFreeLimit: async (modelKey, until) => {
      if (disposed) return;
      const key = typeof modelKey === "string" ? modelKey.trim() : "";
      if (!key || !Number.isFinite(until) || until <= 0) return;
      try {
        await runSerial(async () => {
          if (until <= nowMs()) return;
          const current = pendingFreeLimits.get(key);
          const next = current === undefined ? until : Math.max(current, until);
          if (next === current) return;
          pendingFreeLimits.set(key, next);
          dirty = true;
          scheduleFlush();
        });
      } catch {
        // Ignore ledger failures.
      }
    },
    snapshot: async () => {
      const fallback: UsageLedgerSnapshot = { startedAt: candidateStartedAt, buckets: [], freeLimits: {} };
      try {
        return await runSerial(async () => {
          const disk = await readDiskState(filePath);
          let base: LedgerFileState;
          if (disk.kind === "ok") base = disk.state;
          else base = emptyFileState(metaLoaded ? metaStartedAt : candidateStartedAt);
          const merged = mergePendingIntoState(base, pending, pendingFreeLimits, nowMs(), retentionDays);
          return {
            startedAt: merged.state.startedAt,
            buckets: merged.state.buckets.map(copyBucket),
            freeLimits: { ...merged.state.freeLimits },
          };
        });
      } catch {
        return fallback;
      }
    },
    flush,
    dispose: async () => {
      if (disposed) return;
      disposed = true;
      clearTimer();
      await flush();
    },
  };
  return ledger;
}

function createMutableTotals(): MutableTotals {
  return {
    inputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    chargedUsd: 0,
    equivalentUsd: 0,
    messages: 0,
  };
}

function addBucketTo(totals: MutableTotals, bucket: UsageBucket): void {
  totals.inputTokens = safeAdd(totals.inputTokens, bucket.inputTokens);
  totals.outputTokens = safeAdd(totals.outputTokens, bucket.outputTokens);
  totals.reasoningTokens = safeAdd(totals.reasoningTokens, bucket.reasoningTokens);
  totals.cacheReadTokens = safeAdd(totals.cacheReadTokens, bucket.cacheReadTokens);
  totals.cacheWriteTokens = safeAdd(totals.cacheWriteTokens, bucket.cacheWriteTokens);
  totals.messages = safeAdd(totals.messages, bucket.messages);
  if (SUBSCRIPTION_PROVIDERS.has(bucket.providerID)) {
    totals.equivalentUsd = safeAdd(totals.equivalentUsd, bucket.costUsd);
  } else {
    totals.chargedUsd = safeAdd(totals.chargedUsd, bucket.costUsd);
  }
}

function totalsOf(acc: MutableTotals): UsageTotals {
  let totalTokens = safeAdd(acc.inputTokens, acc.outputTokens);
  totalTokens = safeAdd(totalTokens, acc.reasoningTokens);
  totalTokens = safeAdd(totalTokens, acc.cacheReadTokens);
  totalTokens = safeAdd(totalTokens, acc.cacheWriteTokens);
  return {
    inputTokens: acc.inputTokens,
    outputTokens: acc.outputTokens,
    reasoningTokens: acc.reasoningTokens,
    cacheReadTokens: acc.cacheReadTokens,
    cacheWriteTokens: acc.cacheWriteTokens,
    totalTokens,
    chargedUsd: acc.chargedUsd,
    equivalentUsd: acc.equivalentUsd,
    messages: acc.messages,
  };
}

function getOrCreateRow(
  rows: Map<string, RowAccumulator>,
  id: string,
  label: () => string,
): RowAccumulator {
  const existing = rows.get(id);
  if (existing) return existing;
  const created: RowAccumulator = { id, label: label(), totals: createMutableTotals() };
  rows.set(id, created);
  return created;
}

function rowsOf(rows: Map<string, RowAccumulator>): UsageRow[] {
  const list = [...rows.values()].map((row) => ({
    id: row.id,
    label: row.label,
    ...totalsOf(row.totals),
  }));
  return list.sort((a, b) => {
    const byTokens = b.totalTokens - a.totalTokens;
    return byTokens === 0 ? a.label.localeCompare(b.label) : byTokens;
  });
}

function summarizeWindow(
  buckets: readonly UsageBucket[],
  fromDay: string,
  toDay: string,
  projectNames: ReadonlyMap<string, string>,
  threadTitles: ReadonlyMap<string, string>,
): UsageWindow {
  const totalAcc = createMutableTotals();
  const models = new Map<string, RowAccumulator>();
  const projects = new Map<string, RowAccumulator>();
  const threads = new Map<string, RowAccumulator>();

  for (const bucket of buckets) {
    if (bucket.day < fromDay || bucket.day > toDay) continue;
    addBucketTo(totalAcc, bucket);
    const modelKey = `${bucket.providerID}/${bucket.modelID}`;
    addBucketTo(
      getOrCreateRow(models, modelKey, () => `${bucket.modelID} · ${bucket.providerID}`).totals,
      bucket,
    );
    addBucketTo(
      getOrCreateRow(projects, bucket.projectID, () => projectNames.get(bucket.projectID) ?? bucket.projectID).totals,
      bucket,
    );
    const projectName = projectNames.get(bucket.projectID) ?? bucket.projectID;
    if (bucket.threadID === null) {
      addBucketTo(
        getOrCreateRow(threads, `coordinator:${bucket.projectID}`, () => `Coordinador · ${projectName}`).totals,
        bucket,
      );
    } else {
      const threadID = bucket.threadID;
      addBucketTo(
        getOrCreateRow(threads, threadID, () => threadTitles.get(threadID) ?? threadID).totals,
        bucket,
      );
    }
  }

  return {
    totals: totalsOf(totalAcc),
    models: rowsOf(models),
    projects: rowsOf(projects),
    threads: rowsOf(threads),
  };
}

function buildFreeLimits(
  freeLimits: Readonly<Record<string, number>>,
  nowMs: number,
): UsageFreeLimit[] {
  const byModel = new Map<string, number>();
  for (const [key, until] of Object.entries(freeLimits)) {
    if (!Number.isFinite(until) || until <= nowMs) continue;
    const slash = key.indexOf("/");
    if (slash <= 0 || slash === key.length - 1) continue;
    const providerID = key.slice(0, slash);
    const modelID = key.slice(slash + 1);
    if (providerID !== "opencode") continue;
    const current = byModel.get(modelID);
    if (current === undefined || until > current) byModel.set(modelID, until);
  }
  return [...byModel.entries()]
    .map(([modelID, until]) => ({ modelID, until }))
    .sort((a, b) => a.modelID.localeCompare(b.modelID));
}

export function buildUsageBreakdown(input: {
  readonly buckets: readonly UsageBucket[];
  readonly freeLimits?: Readonly<Record<string, number>>;
  readonly startedAt: number;
  readonly nowMs: number;
  readonly projectNames?: ReadonlyMap<string, string>;
  readonly threadTitles?: ReadonlyMap<string, string>;
}): UsageBreakdown {
  const now = Number.isFinite(input.nowMs) ? input.nowMs : Date.now();
  const today = localDayWithOffset(now, 0);
  const startedAt = Number.isFinite(input.startedAt) && input.startedAt >= 0 ? input.startedAt : now;
  const projectNames = input.projectNames ?? new Map<string, string>();
  const threadTitles = input.threadTitles ?? new Map<string, string>();
  return {
    today,
    sinceDay: localDay(startedAt),
    freeLimits: buildFreeLimits(input.freeLimits ?? {}, now),
    windows: {
      today: summarizeWindow(input.buckets, today, today, projectNames, threadTitles),
      days7: summarizeWindow(input.buckets, localDayWithOffset(now, -6), today, projectNames, threadTitles),
      days30: summarizeWindow(input.buckets, localDayWithOffset(now, -29), today, projectNames, threadTitles),
    },
  };
}

export interface UsageService {
  readonly breakdown: () => Promise<UsageBreakdown>;
}

export function createUsageService(deps: {
  readonly ledger: UsageLedger;
  readonly store: Pick<ProjectStore, "listProjects" | "listAllThreads">;
  readonly nowMs: () => number;
}): UsageService {
  return {
    breakdown: async () => {
      try {
        const snapshot = await deps.ledger.snapshot();
        const projects = await deps.store.listProjects().catch(() => []);
        const threads = await deps.store.listAllThreads().catch(() => []);
        const projectNames = new Map<string, string>();
        for (const project of projects) projectNames.set(project.id, project.name);
        const threadTitles = new Map<string, string>();
        for (const thread of threads) threadTitles.set(thread.id, thread.title);
        return buildUsageBreakdown({
          buckets: snapshot.buckets,
          freeLimits: snapshot.freeLimits,
          startedAt: snapshot.startedAt,
          nowMs: deps.nowMs(),
          projectNames,
          threadTitles,
        });
      } catch {
        return buildUsageBreakdown({ buckets: [], startedAt: deps.nowMs(), nowMs: deps.nowMs() });
      }
    },
  };
}

export interface UsageCaptureContext {
  readonly session: {
    readonly context: (input: { readonly sessionID: string }) => Promise<readonly unknown[]>;
  };
}

export interface UsageCapture {
  readonly captureSession: (sessionID: string) => Promise<number>;
  readonly schedule: (sessionID: string) => void;
  readonly drain: (timeoutMs: number) => Promise<void>;
  readonly dispose: (timeoutMs: number) => Promise<void>;
}

export function createUsageCapture(deps: {
  readonly ctx: UsageCaptureContext;
  readonly store: Pick<ProjectStore, "findThreadBySession" | "findProjectBySession">;
  readonly ledger: UsageLedger;
  readonly locationDirectory: string;
}): UsageCapture {
  const inFlight = new Map<string, Promise<void>>();
  const rerun = new Set<string>();
  let stopped = false;

  const runOnce = async (sessionID: string): Promise<number> => {
    if (!sessionID) return 0;
    try {
      const thread = await deps.store.findThreadBySession(sessionID);
      if (thread) {
        if (!isSameDir(deps.locationDirectory, thread.worktreeDirectory ?? thread.directory)) return 0;
        const messages = await deps.ctx.session.context({ sessionID });
        return await deps.ledger.recordMessages(messages, {
          projectID: thread.projectID,
          threadID: thread.id,
          sessionID,
        });
      }
      const project = await deps.store.findProjectBySession(sessionID);
      if (!project) return 0;
      if (project.coordinatorSessionID !== sessionID) return 0;
      if (!isSameDir(deps.locationDirectory, project.directory)) return 0;
      const messages = await deps.ctx.session.context({ sessionID });
      return await deps.ledger.recordMessages(messages, {
        projectID: project.id,
        threadID: null,
        sessionID,
      });
    } catch {
      return 0;
    }
  };

  const schedule = (sessionID: string): void => {
    if (!sessionID) return;
    if (stopped) return;
    if (inFlight.has(sessionID)) {
      rerun.add(sessionID);
      return;
    }
    const task = runOnce(sessionID)
      .then(() => undefined)
      .finally(() => {
        inFlight.delete(sessionID);
        const shouldRerun = rerun.delete(sessionID);
        if (!shouldRerun) return;
        if (stopped) return;
        schedule(sessionID);
      });
    inFlight.set(sessionID, task);
  };

  const drain = async (timeoutMs: number): Promise<void> => {
    const effectiveTimeout = Number.isFinite(timeoutMs) ? Math.max(0, Math.floor(timeoutMs)) : 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        (async () => {
          while (inFlight.size > 0) {
            const current = [...inFlight.values()];
            await Promise.allSettled(current);
          }
        })(),
        new Promise<void>((resolve) => {
          // Not unref'd: the caller awaits it, and the finally below clears it.
          timer = setTimeout(resolve, effectiveTimeout);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };

  return {
    captureSession: async (sessionID) => runOnce(sessionID),
    schedule,
    drain,
    dispose: async (timeoutMs) => {
      stopped = true;
      await drain(timeoutMs);
    },
  };
}
