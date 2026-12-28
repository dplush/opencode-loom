// Pure coalescing + sequence token helper for `refreshAll` (no Rune dependencies).

export interface RefreshRequest {
  readonly sessionId?: string;
  readonly retryAttempt?: number;
}

export interface RefreshRun {
  readonly token: number;
  readonly request: RefreshRequest;
}

export interface RefreshGate {
  // Returns a token when the caller should start a run, or null when the
  // request was coalesced into the pending slot.
  begin(request: RefreshRequest): number | null;
  // Marks the run finished. Returns the next coalesced run (with its new token)
  // when another request arrived in the meantime.
  finish(token: number): RefreshRun | null;
  // Sequence guard: false when a newer run already applied its results.
  apply(token: number): boolean;
  isInFlight(): boolean;
  activeToken(): number | null;
  pendingRequest(): RefreshRequest | null;
}

function mergeRequest(previous: RefreshRequest | null, next: RefreshRequest): RefreshRequest {
  const sessionId = next.sessionId ?? previous?.sessionId;
  const retryAttempt = next.retryAttempt ?? previous?.retryAttempt;
  return {
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(retryAttempt !== undefined ? { retryAttempt } : {}),
  };
}

export function createRefreshGate(): RefreshGate {
  let sequence = 0;
  let inFlight: number | null = null;
  let pending: RefreshRequest | null = null;
  let lastApplied = 0;

  return {
    begin(request: RefreshRequest): number | null {
      if (inFlight !== null) {
        pending = mergeRequest(pending, request);
        return null;
      }
      sequence += 1;
      inFlight = sequence;
      return inFlight;
    },
    finish(token: number): RefreshRun | null {
      if (inFlight !== token) return null;
      inFlight = null;
      if (pending === null) return null;
      const nextRequest = pending;
      pending = null;
      sequence += 1;
      inFlight = sequence;
      return { token: inFlight, request: nextRequest };
    },
    apply(token: number): boolean {
      // Only the active run may apply its results, and never behind a newer one.
      if (inFlight !== token) return false;
      if (token < lastApplied) return false;
      lastApplied = token;
      return true;
    },
    isInFlight(): boolean {
      return inFlight !== null;
    },
    activeToken(): number | null {
      return inFlight;
    },
    pendingRequest(): RefreshRequest | null {
      return pending;
    },
  };
}

export type RefreshPlan =
  | { readonly kind: "none" }
  | { readonly kind: "projects"; readonly projectIds: string[] }
  | { readonly kind: "all"; readonly projectIds: string[] };

// Event reasons that change the global project list (create/delete/adopt/move)
// and therefore need `listProjects` instead of a per-project `getProject`.
const FULL_REFRESH_REASONS = new Set<string>([
  "project_created",
  "project_deleted",
  "project_adopted",
  "thread_moved_in",
  "thread_moved_out",
]);

export interface LatestRequestGuard {
  begin(key: string): number;
  isLatest(key: string, token: number): boolean;
  forget(key: string): void;
}

// Tracks the newest in-flight request per key so slower older responses can be
// discarded instead of overwriting fresher data.
export function createLatestRequestGuard(): LatestRequestGuard {
  const latest = new Map<string, number>();
  let sequence = 0;
  return {
    begin(key: string): number {
      sequence += 1;
      latest.set(key, sequence);
      return sequence;
    },
    isLatest(key: string, token: number): boolean {
      return latest.get(key) === token;
    },
    forget(key: string): void {
      latest.delete(key);
    },
  };
}

export function refreshPlanForEvents(
  reasons: string[],
  projectIds: string[],
  knownProjectIds: Set<string>,
): RefreshPlan {
  const ids = projectIds.filter((id) => id.length > 0);
  const needsFull =
    reasons.some((reason) => FULL_REFRESH_REASONS.has(reason)) ||
    (ids.length === 0 && reasons.length > 0) ||
    ids.some((id) => !knownProjectIds.has(id));
  if (needsFull) return { kind: "all", projectIds: ids };
  if (ids.length === 0) return { kind: "none" };
  return { kind: "projects", projectIds: ids };
}
