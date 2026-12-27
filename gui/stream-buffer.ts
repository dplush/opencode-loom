// Pure per-frame coalescer for streaming text deltas (no Rune dependencies).

export interface CancelableTask {
  cancel(): void;
}

export interface StreamCoalescerOptions {
  schedule: (callback: () => void) => CancelableTask;
  onFlush: (threadID: string, appendedText: string, startedAt: number) => void;
  now?: () => number;
}

export interface StreamCoalescer {
  hasPending(threadID?: string): boolean;
  pendingChunkCount(threadID: string): number;
  enqueue(threadID: string, delta: string, startedAt?: number): void;
  flush(): void;
  clear(): void;
}

interface PendingChunk {
  chunks: string[];
  startedAt: number;
}

export function createStreamCoalescer(options: StreamCoalescerOptions): StreamCoalescer {
  const pending = new Map<string, PendingChunk>();
  let scheduledTask: CancelableTask | null = null;
  const now = (): number => (options.now ? options.now() : Date.now());

  function hasPending(threadID?: string): boolean {
    if (threadID === undefined) return pending.size > 0;
    const entry = pending.get(threadID);
    return entry !== undefined && entry.chunks.length > 0;
  }

  function pendingChunkCount(threadID: string): number {
    const entry = pending.get(threadID);
    return entry ? entry.chunks.length : 0;
  }

  // Accumulates chunks in a list (O(1) per delta) and schedules a single flush.
  function enqueue(threadID: string, delta: string, startedAt?: number): void {
    if (!delta) return;
    const existing = pending.get(threadID);
    if (existing) {
      existing.chunks.push(delta);
    } else {
      pending.set(threadID, {
        chunks: [delta],
        startedAt: startedAt ?? now(),
      });
    }
    if (scheduledTask) return;
    scheduledTask = options.schedule(() => {
      scheduledTask = null;
      flush();
    });
  }

  // Flushes every pending thread with a single join per thread.
  function flush(): void {
    if (pending.size === 0) return;
    const entries = Array.from(pending.entries());
    pending.clear();
    for (const [threadID, entry] of entries) {
      if (entry.chunks.length === 0) continue;
      options.onFlush(threadID, entry.chunks.join(""), entry.startedAt);
    }
  }

  // Cancels the scheduled task and discards pending text (used on dispose).
  function clear(): void {
    if (scheduledTask) {
      scheduledTask.cancel();
      scheduledTask = null;
    }
    pending.clear();
  }

  return { hasPending, pendingChunkCount, enqueue, flush, clear };
}
