import { parseThreadStatus, removeCleanGitWorktree } from "./server-helpers.ts";
import type { ProjectStore } from "./store.ts";
import type { ThreadRuntimeState } from "./thread-runtime.ts";
import type { ThreadRecord, ThreadStatus } from "./types.ts";
import type { ProjectsPluginContext } from "./index.ts";
import type { CleanupThreadsParams, CleanupThreadsResult } from "./tools.ts";

export interface ThreadCleanupDeps {
  readonly ctx: ProjectsPluginContext;
  readonly store: ProjectStore;
  readonly nowMs: () => number;
  readonly state: ThreadRuntimeState;
  readonly clearNotifyCooldown: (threadID: string) => void;
  readonly clearCollisionsWithThread: (
    projectID: string,
    finishedThreadIDs: readonly string[],
  ) => Promise<void>;
  readonly syncCoordinatorContext: (projectID: string) => Promise<void>;
  readonly emitChange: (
    projectID: string,
    reason: string,
    threadID?: string,
    threadPatch?: ThreadRecord | Record<string, unknown>,
  ) => Promise<void>;
  readonly drainProjectQueue: (projectID: string) => Promise<ThreadRecord[]>;
}

export function createThreadCleanupActions(deps: ThreadCleanupDeps) {
  const { ctx, store, nowMs, state } = deps;

  const resolveThread = async (input: {
    readonly threadID: string;
    readonly cleanupWorktree?: boolean;
    readonly subtitle?: string;
  }): Promise<ThreadRecord | undefined> => {
    const existing = await store.getThread(input.threadID);
    if (!existing) return undefined;

    const wasWorking = existing.status === "working";
    let removedWorktree = false;
    if (input.cleanupWorktree && existing.worktreeDirectory) {
      removedWorktree = await removeCleanGitWorktree(existing.directory, existing.worktreeDirectory);
    }

    const updated = await store.mutateThread(input.threadID, (current) => ({
      ...current,
      status: "resolved",
      subtitle: input.subtitle ?? "Resuelto",
      waitingReason: undefined,
      snoozedUntil: undefined,
      snoozeNote: undefined,
      rateLimitedUntil: undefined,
      pendingCompletion: undefined,
      collisions: undefined,
      worktreeDirectory: removedWorktree ? undefined : current.worktreeDirectory,
      updatedAt: nowMs(),
    }));
    if (!updated) return undefined;

    if (wasWorking && existing.sessionID) {
      try {
        await ctx.session.interrupt({ sessionID: existing.sessionID, resume: false });
      } catch {
        /* Best-effort interrupt if session is already gone or idle. */
      }
    }

    state.clearThreadTracking(updated.id);
    deps.clearNotifyCooldown(updated.id);
    await deps.clearCollisionsWithThread(updated.projectID, [updated.id]);
    await deps.syncCoordinatorContext(updated.projectID);
    await deps.emitChange(updated.projectID, "thread_resolved", updated.id, updated);
    await deps.drainProjectQueue(updated.projectID);
    return updated;
  };

  const cleanupThreads = async (
    input: CleanupThreadsParams,
  ): Promise<CleanupThreadsResult | undefined> => {
    const project = await store.getProject(input.projectID);
    if (!project) return undefined;
    const mode = input.mode === "delete" ? "delete" : "resolve";
    const resultWithDirty = (
      affected: number,
      threadIDs: string[],
      dirtyIDs: string[],
    ): CleanupThreadsResult => ({
      affected,
      threadIDs,
      ...(dirtyIDs.length > 0 ? { preservedThreadIDs: dirtyIDs } : {}),
    });
    const requestedIDs =
      input.threadIDs !== undefined ? new Set<string>(input.threadIDs) : undefined;
    if (requestedIDs && requestedIDs.size === 0) return resultWithDirty(0, [], []);

    const statusesRequested = input.statuses !== undefined && input.statuses.length > 0;
    const parsedStatuses: ThreadStatus[] = [];
    if (statusesRequested) {
      for (const rawStatus of input.statuses ?? []) {
        const parsed = parseThreadStatus(rawStatus);
        if (parsed) parsedStatuses.push(parsed);
      }
    }
    if (statusesRequested && parsedStatuses.length === 0) return resultWithDirty(0, [], []);
    const statusSet = statusesRequested
      ? new Set<ThreadStatus>(parsedStatuses)
      : requestedIDs === undefined
        ? new Set<ThreadStatus>(["idle"])
        : undefined;

    const cutoff =
      input.olderThanHours !== undefined &&
      Number.isFinite(input.olderThanHours) &&
      input.olderThanHours > 0
        ? nowMs() - input.olderThanHours * 60 * 60 * 1000
        : undefined;
    const threads = await store.listThreads(project.id);
    const matching = threads.filter(
      (t) =>
        (requestedIDs === undefined || requestedIDs.has(t.id)) &&
        (statusSet === undefined || statusSet.has(t.status)) &&
        (cutoff === undefined || t.updatedAt <= cutoff),
    );
    if (matching.length === 0) return resultWithDirty(0, [], []);

    const canTouchThread = async (thread: ThreadRecord): Promise<boolean> => {
      if (thread.status !== "working") return true;
      if (!thread.sessionID) return false;
      try {
        const res = await ctx.session.interrupt({ sessionID: thread.sessionID, resume: false });
        return res.interrupted === true;
      } catch {
        return false;
      }
    };

    const finishCleanup = async (ids: string[], eventReason: string): Promise<void> => {
      const idSet = new Set(ids);
      if (
        threads.some(
          (t) =>
            (idSet.has(t.id) && (t.collisions?.length ?? 0) > 0) ||
            t.collisions?.some((c) => idSet.has(c.otherThreadID)),
        )
      ) {
        await deps.clearCollisionsWithThread(project.id, ids);
      }
      await deps.syncCoordinatorContext(project.id);
      await deps.emitChange(project.id, eventReason);
      await deps.drainProjectQueue(project.id);
    };

    if (mode === "delete") {
      const deletedIDs: string[] = [];
      const dirtyIDs: string[] = [];
      for (const thread of matching) {
        if (!(await canTouchThread(thread))) continue;
        if (thread.worktreeDirectory) {
          const removed = await removeCleanGitWorktree(thread.directory, thread.worktreeDirectory);
          if (!removed) {
            dirtyIDs.push(thread.id);
            continue;
          }
        }
        if (input.removeSessions === true && thread.sessionID) {
          try {
            await ctx.session.remove({ sessionID: thread.sessionID });
          } catch {
            /* ignore */
          }
        }
        state.clearThreadTracking(thread.id);
        deps.clearNotifyCooldown(thread.id);
        deletedIDs.push(thread.id);
      }
      const affected = deletedIDs.length > 0 ? await store.deleteThreads(deletedIDs) : 0;
      if (deletedIDs.length > 0) await finishCleanup(deletedIDs, "threads_deleted");
      return resultWithDirty(affected, deletedIDs, dirtyIDs);
    }

    const eligible: ThreadRecord[] = [];
    for (const thread of matching) {
      if (await canTouchThread(thread)) eligible.push(thread);
    }
    if (eligible.length === 0) return resultWithDirty(0, [], []);
    const resolvedIDs: string[] = [];
    const subtitle = input.resolvedSubtitle ?? "Resuelto (limpieza)";
    const removedWorktreeByID = new Map<string, boolean>();
    for (const thread of eligible) {
      const removedWorktree = thread.worktreeDirectory
        ? await removeCleanGitWorktree(thread.directory, thread.worktreeDirectory)
        : false;
      removedWorktreeByID.set(thread.id, removedWorktree);
    }
    const eligibleIDs = new Set(eligible.map((thread) => thread.id));
    const resolved = await store.mutateThreads(
      eligible.map((thread) => thread.id),
      (current) => {
        const removedWorktree = removedWorktreeByID.get(current.id) ?? false;
        if (!eligibleIDs.has(current.id)) return undefined;
        if (statusSet !== undefined && !statusSet.has(current.status)) return undefined;
        if (cutoff !== undefined && current.updatedAt > cutoff) return undefined;
        return {
          ...current,
          status: "resolved",
          subtitle,
          waitingReason: undefined,
          snoozedUntil: undefined,
          snoozeNote: undefined,
          rateLimitedUntil: undefined,
          pendingCompletion: undefined,
          collisions: undefined,
          worktreeDirectory: removedWorktree ? undefined : current.worktreeDirectory,
          updatedAt: nowMs(),
        };
      },
    );
    for (const updated of resolved) {
      state.clearThreadTracking(updated.id);
      deps.clearNotifyCooldown(updated.id);
      resolvedIDs.push(updated.id);
    }
    if (resolvedIDs.length > 0) await finishCleanup(resolvedIDs, "threads_cleaned");
    return resultWithDirty(resolvedIDs.length, resolvedIDs, []);
  };

  return { resolveThread, cleanupThreads };
}
