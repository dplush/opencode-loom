import { stripUndefinedJson } from "./rpc-sanitize.ts";
import type { ThreadRecord } from "./types.ts";

export type ThreadUpdater = (thread: ThreadRecord) => ThreadRecord | undefined;

export interface PendingSoftEntry {
  readonly seq: number;
  readonly threadID: string;
  readonly updater: ThreadUpdater;
}

export interface PendingApplyResult {
  readonly threads: Record<string, ThreadRecord>;
  readonly changed: boolean;
}

/**
 * Applies pending soft updaters in queue order over a copy of `baseThreads`.
 * Each updater receives the result of the previous one, so replaying the queue
 * over a freshly read state composes all pending light mutations without
 * storing a stale full-thread snapshot.
 */
export function applyUpdatersToThreads(
  baseThreads: Record<string, ThreadRecord>,
  entries: readonly PendingSoftEntry[],
): PendingApplyResult {
  if (entries.length === 0) return { threads: baseThreads, changed: false };
  const threads: Record<string, ThreadRecord> = { ...baseThreads };
  let changed = false;
  for (const entry of entries) {
    const current = threads[entry.threadID];
    if (current === undefined) continue;
    const next = entry.updater(stripUndefinedJson(current));
    if (next === undefined) continue;
    const clean = stripUndefinedJson(next);
    threads[entry.threadID] = clean;
    changed = true;
  }
  return { threads, changed };
}

export class PendingSoftUpdates {
  #entries: PendingSoftEntry[] = [];
  #nextSeq = 1;

  get size(): number {
    return this.#entries.length;
  }

  enqueue(threadID: string, updater: ThreadUpdater): PendingSoftEntry {
    const entry: PendingSoftEntry = { seq: this.#nextSeq, threadID, updater };
    this.#nextSeq += 1;
    this.#entries.push(entry);
    return entry;
  }

  snapshot(): readonly PendingSoftEntry[] {
    return [...this.#entries];
  }

  remove(entries: readonly PendingSoftEntry[]): void {
    if (entries.length === 0) return;
    const seqs = new Set(entries.map((entry) => entry.seq));
    this.#entries = this.#entries.filter((entry) => !seqs.has(entry.seq));
  }
}
