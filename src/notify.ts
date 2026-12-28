import { NotifyCooldownGuard, quoteWorkerData, redactSensitiveText } from "./security.ts";
import {
  formatBatchedCoordinatorNotification,
  ThreadNotificationBatcher,
  type QueuedThreadNotification,
} from "./server-usage.ts";
import type { ProjectStore } from "./store.ts";
import type { ThreadRuntimeState } from "./thread-runtime.ts";
import type { ProjectRecord, ThreadRecord, ThreadStatus } from "./types.ts";
import type { ProjectsPluginContext } from "./index.ts";

// Word-bounded urgency patterns. They must not fire on free-text worker activity
// such as "fallback", "sin colisiones", "bloque de estilos", "src/errors.ts"
// or "Corregido error de tipado".
const URGENT_NOTIFICATION_PATTERNS: readonly RegExp[] = [
  /⚠/u,
  /\bcolisi[oó]n(?![\p{L}\p{N}])/iu,
  /\bfall(?:o|ó|ada|ado|ando|idas?|idos?)(?![\p{L}\p{N}])/iu,
  /(?:^|[.!?]\s*)error(?![\p{L}\p{N}])/iu,
  /\bexcepci[oó]n(?![\p{L}\p{N}])/iu,
  /\bbloque(?:ad[oa]|ado)(?![\p{L}\p{N}])/iu,
  /\bfailed(?![\p{L}\p{N}])/iu,
];
const COLLISION_OTHER_THREAD_PATTERN = /colisi[oó]n.*\((thr_[A-Za-z0-9_]+)\)\s*$/i;
const MAX_PASSIVE_PER_PROJECT = 50;
// A Coordinator that ran a step this recently is treated as busy; older marks are stale.
const COORDINATOR_BUSY_TTL_MS = 10 * 60 * 1000;

export function isUrgentNotificationHeadline(headline: string): boolean {
  return URGENT_NOTIFICATION_PATTERNS.some((pattern) => pattern.test(headline));
}

export function isImmediateNotificationStatus(status: ThreadStatus): boolean {
  return status === "waiting_on_you";
}

/**
 * Whether this notification should wake the Coordinator (`resume: true`).
 * Routine turn completions (`idle` without a PR or question) do not wake it one
 * by one: they stay in cancellable memory until the Coordinator runs a step, or
 * until the last active thread settles (see `wakeIfSettled`).
 */
export function shouldResumeCoordinator(status: ThreadStatus, urgent: boolean): boolean {
  if (status === "waiting_on_you" || status === "ready_for_review" || status === "landing") {
    return true;
  }
  if (status === "idle" || status === "resolved" || status === "queued" || status === "snoozed") {
    return false;
  }
  return urgent;
}

function isImmediateNotification(thread: ThreadRecord, headline: string): boolean {
  if (isImmediateNotificationStatus(thread.status)) return true;
  if (thread.status === "idle" || thread.status === "resolved" || thread.status === "queued" || thread.status === "snoozed") {
    return false;
  }
  return isUrgentNotificationHeadline(headline);
}

export interface PassiveNotificationDigest {
  readonly description: string;
  readonly text: string;
  readonly metadata: Record<string, string | number | string[]>;
  readonly items: readonly QueuedThreadNotification[];
}

export interface CoordinatorNotifierDeps {
  readonly ctx: ProjectsPluginContext;
  readonly store: ProjectStore;
  readonly nowMs: () => number;
  readonly state: ThreadRuntimeState;
  readonly notificationBatchWindowMs: number;
}

export function createCoordinatorNotifier(deps: CoordinatorNotifierDeps) {
  const { ctx, store, nowMs, state } = deps;
  const notifyCooldownGuard = new NotifyCooldownGuard();
  // Non-urgent notices (resume: false) stay here instead of entering the host's
  // non-cancellable inbox, so resolved threads can never leak stale updates.
  const passiveByProject = new Map<string, Map<string, QueuedThreadNotification>>();
  const coordinatorBusySince = new Map<string, number>();
  const wakeTimers = new Map<string, ReturnType<typeof setTimeout>>();

  const isLiveThread = async (threadID: string): Promise<ThreadRecord | undefined> => {
    const fresh = await store.getThread(threadID);
    if (!fresh || fresh.status === "resolved") return undefined;
    return fresh;
  };

  const relatedThreadIDFor = (
    headline: string,
    explicitOtherThreadID: string | undefined,
  ): string | undefined => {
    if (explicitOtherThreadID) return explicitOtherThreadID;
    const match = headline.match(COLLISION_OTHER_THREAD_PATTERN);
    return match ? match[1] : undefined;
  };

  const isDeliverable = async (
    threadID: string,
    headline: string,
    explicitOtherThreadID?: string,
  ): Promise<boolean> => {
    const fresh = await isLiveThread(threadID);
    if (!fresh) return false;
    const project = await store.getProject(fresh.projectID);
    if (!project || project.paused || project.archived === true || project.notifications === "off") {
      return false;
    }
    const relatedThreadID = relatedThreadIDFor(headline, explicitOtherThreadID);
    if (relatedThreadID) {
      const other = await store.getThread(relatedThreadID);
      if (!other || other.status === "resolved") return false;
    }
    return true;
  };

  // Reads a single snapshot per project to avoid TOCTOU windows between items.
  const filterItemsWithSnapshot = async (
    projectID: string,
    candidates: readonly QueuedThreadNotification[],
  ): Promise<{ readonly project: ProjectRecord | undefined; readonly items: QueuedThreadNotification[] }> => {
    const snapshot = await store.getSnapshot(projectID);
    if (
      !snapshot ||
      snapshot.project.paused ||
      snapshot.project.archived === true ||
      snapshot.project.notifications === "off"
    ) {
      return { project: undefined, items: [] };
    }
    const threadsByID = new Map(snapshot.threads.map((thread) => [thread.id, thread]));
    const deliverable: QueuedThreadNotification[] = [];
    for (const item of candidates) {
      const thread = threadsByID.get(item.threadID);
      if (!thread || thread.status === "resolved") continue;
      const relatedThreadID = relatedThreadIDFor(item.headline, item.otherThreadID);
      if (relatedThreadID) {
        const other =
          threadsByID.get(relatedThreadID) ?? (await store.getThread(relatedThreadID));
        if (!other || other.status === "resolved") continue;
      }
      deliverable.push(item);
    }
    return { project: snapshot.project, items: deliverable };
  };

  const markThreadNotified = async (threadID: string): Promise<void> => {
    const notifiedAt = nowMs();
    state.markNotifiedInCurrentTurn(threadID);
    await store.mutateThread(threadID, (current) => ({ ...current, lastNotifiedAt: notifiedAt }));
  };

  const notificationBatcher =
    deps.notificationBatchWindowMs > 0
      ? new ThreadNotificationBatcher({
          windowMs: deps.notificationBatchWindowMs,
          wrapWorkerData: true,
          now: nowMs,
          filterBatch: async (projectID, candidates) =>
            (await filterItemsWithSnapshot(projectID, candidates)).items,
          onFlush: async (batch) => {
            // Re-read the project at delivery time so restartCoordinator updates the target session.
            const project = await store.getProject(batch.projectID);
            if (
              !project ||
              project.paused ||
              project.archived === true ||
              project.notifications === "off"
            ) {
              return;
            }
            const single = batch.items.length === 1 ? batch.items[0] : undefined;
            const resume = batch.items.some((item) =>
              shouldResumeCoordinator(item.status, isUrgentNotificationHeadline(item.headline)),
            );
            try {
              await ctx.session.synthetic({
                sessionID: project.coordinatorSessionID,
                description: batch.description,
                text: batch.text,
                metadata: {
                  source: "opencode-projects",
                  kind: "thread_report",
                  projectID: batch.projectID,
                  ...(single !== undefined
                    ? { threadID: single.threadID, status: single.status }
                    : {}),
                  threadIDs: batch.items.map((item) => item.threadID),
                  batchSize: batch.items.length,
                },
                delivery: "queue",
                resume,
              });
              await Promise.all(batch.items.map((item) => markThreadNotified(item.threadID)));
            } catch {
              /* Ignore coordinator notification failures. */
            }
          },
        })
      : undefined;

  const enqueuePassive = (item: QueuedThreadNotification): void => {
    let bucket = passiveByProject.get(item.projectID);
    if (!bucket) {
      bucket = new Map();
      passiveByProject.set(item.projectID, bucket);
    }
    const existing = bucket.get(item.threadID);
    const merged: QueuedThreadNotification = {
      ...item,
      branch: item.branch ?? existing?.branch,
      prUrl: item.prUrl ?? existing?.prUrl,
      queuedAt: item.queuedAt ?? existing?.queuedAt ?? nowMs(),
    };
    bucket.delete(item.threadID);
    bucket.set(item.threadID, merged);
    while (bucket.size > MAX_PASSIVE_PER_PROJECT) {
      const oldestKey = bucket.keys().next().value;
      if (oldestKey === undefined) break;
      bucket.delete(oldestKey);
    }
  };

  const removeThreadFromPassive = (threadID: string): void => {
    for (const [projectID, bucket] of passiveByProject) {
      for (const [entryThreadID, item] of bucket) {
        if (entryThreadID === threadID || item.otherThreadID === threadID) {
          bucket.delete(entryThreadID);
        }
      }
      if (bucket.size === 0) {
        passiveByProject.delete(projectID);
      }
    }
  };

  const drainPassiveForProject = async (
    projectID: string,
  ): Promise<PassiveNotificationDigest | undefined> => {
    const bucket = passiveByProject.get(projectID);
    if (!bucket || bucket.size === 0) return undefined;
    passiveByProject.delete(projectID);

    const { project, items } = await filterItemsWithSnapshot(projectID, [...bucket.values()]);
    if (!project || items.length === 0) return undefined;

    const batch = formatBatchedCoordinatorNotification(
      projectID,
      project.coordinatorSessionID,
      items,
      { wrapWorkerData: true },
    );
    const single = items.length === 1 ? items[0] : undefined;
    await Promise.all(items.map((item) => markThreadNotified(item.threadID)));
    return {
      description: batch.description,
      text: batch.text,
      metadata: {
        source: "opencode-projects",
        kind: "thread_report",
        projectID,
        ...(single !== undefined ? { threadID: single.threadID, status: single.status } : {}),
        threadIDs: items.map((item) => item.threadID),
        batchSize: items.length,
      },
      items,
    };
  };

  const markCoordinatorBusy = (projectID: string): void => {
    coordinatorBusySince.set(projectID, nowMs());
  };

  const isCoordinatorBusy = (projectID: string): boolean => {
    const since = coordinatorBusySince.get(projectID);
    return since !== undefined && nowMs() - since < COORDINATOR_BUSY_TTL_MS;
  };

  // Wakes the Coordinator once with every pending completion when no thread is
  // left running, so finished work never waits for the user to write first.
  const wakeIfSettled = async (projectID: string): Promise<boolean> => {
    if (isCoordinatorBusy(projectID)) return false;
    const hasCompletion = [...(passiveByProject.get(projectID)?.values() ?? [])].some(
      (item) => item.status === "idle",
    );
    if (!hasCompletion) return false;
    const threads = await store.listThreads(projectID);
    if (threads.some((thread) => thread.status === "working" || thread.status === "queued")) return false;
    const digest = await drainPassiveForProject(projectID);
    if (!digest) return false;
    const project = await store.getProject(projectID);
    try {
      if (!project) return false;
      await ctx.session.synthetic({
        sessionID: project.coordinatorSessionID,
        description: digest.description,
        text: digest.text,
        metadata: digest.metadata,
        delivery: "queue",
        resume: true,
      });
      return true;
    } catch {
      for (const item of digest.items) enqueuePassive(item);
      return false;
    }
  };

  // Threads that finish almost together share the batch window and wake it once.
  const scheduleWake = async (projectID: string): Promise<void> => {
    if (deps.notificationBatchWindowMs <= 0) {
      await wakeIfSettled(projectID);
      return;
    }
    clearTimeout(wakeTimers.get(projectID));
    const timer = setTimeout(() => {
      wakeTimers.delete(projectID);
      wakeIfSettled(projectID).catch(() => undefined);
    }, deps.notificationBatchWindowMs);
    timer.unref?.();
    wakeTimers.set(projectID, timer);
  };

  const markCoordinatorIdle = async (projectID: string): Promise<void> => {
    coordinatorBusySince.delete(projectID);
    await wakeIfSettled(projectID);
  };

  const notifyCoordinator = async (
    project: ProjectRecord,
    thread: ThreadRecord,
    headline: string,
    details?: string,
    notifyOptions?: { deduplicate?: boolean; otherThreadID?: string },
  ): Promise<boolean> => {
    if (project.paused || project.archived === true || project.notifications === "off") {
      return false;
    }
    const freshThread = await isLiveThread(thread.id);
    if (!freshThread) return false;
    if (!(await isDeliverable(freshThread.id, headline, notifyOptions?.otherThreadID))) return false;
    if (notifyOptions?.deduplicate && state.wasNotifiedInCurrentTurn(freshThread)) return false;
    if (!notifyCooldownGuard.checkAndRecord(freshThread.id, freshThread.status, nowMs()).allowed) {
      return false;
    }

    const urgent = isUrgentNotificationHeadline(headline);
    const resume = shouldResumeCoordinator(freshThread.status, urgent);
    const relatedThreadID = relatedThreadIDFor(headline, notifyOptions?.otherThreadID);
    // Redact before wrapping in <worker-data> so trailing secrets cannot eat the closing tag.
    const redactedHeadline = redactSensitiveText(headline);
    const redactedDetails = details !== undefined ? redactSensitiveText(details) : undefined;

    if (!resume) {
      enqueuePassive({
        projectID: project.id,
        coordinatorSessionID: project.coordinatorSessionID,
        threadID: freshThread.id,
        threadTitle: freshThread.title,
        status: freshThread.status,
        headline: redactedHeadline,
        ...(redactedDetails !== undefined ? { details: redactedDetails } : {}),
        ...(freshThread.branch ? { branch: freshThread.branch } : {}),
        ...(freshThread.prUrl ? { prUrl: freshThread.prUrl } : {}),
        ...(relatedThreadID !== undefined ? { otherThreadID: relatedThreadID } : {}),
      });
      await scheduleWake(project.id);
      return true;
    }

    if (notificationBatcher !== undefined && !isImmediateNotification(freshThread, headline)) {
      notificationBatcher.enqueue({
        projectID: project.id,
        coordinatorSessionID: project.coordinatorSessionID,
        threadID: freshThread.id,
        threadTitle: freshThread.title,
        status: freshThread.status,
        headline: redactedHeadline,
        ...(redactedDetails !== undefined ? { details: redactedDetails } : {}),
        ...(freshThread.branch ? { branch: freshThread.branch } : {}),
        ...(freshThread.prUrl ? { prUrl: freshThread.prUrl } : {}),
        ...(relatedThreadID !== undefined ? { otherThreadID: relatedThreadID } : {}),
      });
      return true;
    }

    const lines = [
      `↩ Thread update: "${freshThread.title}" (${freshThread.id})`,
      `Status: ${freshThread.status}`,
      quoteWorkerData(redactedHeadline),
    ];
    if (freshThread.branch) lines.push(`Branch: ${freshThread.branch}`);
    if (freshThread.prUrl) lines.push(`PR: ${freshThread.prUrl}`);
    if (redactedDetails !== undefined) lines.push("", quoteWorkerData(redactedDetails));

    try {
      await ctx.session.synthetic({
        sessionID: project.coordinatorSessionID,
        description: `↩ ${freshThread.title}`,
        text: lines.join("\n"),
        metadata: {
          source: "opencode-projects",
          kind: "thread_report",
          projectID: project.id,
          threadID: freshThread.id,
          threadSessionID: freshThread.sessionID,
          status: freshThread.status,
        },
        delivery: "queue",
        resume: true,
      });
      await markThreadNotified(freshThread.id);
      return true;
    } catch {
      return false;
    }
  };

  const flushProject = async (projectID: string): Promise<boolean> => {
    if (notificationBatcher === undefined) return false;
    return notificationBatcher.flushProject(projectID);
  };

  const pendingPassiveCount = (projectID?: string): number => {
    if (projectID !== undefined) return passiveByProject.get(projectID)?.size ?? 0;
    let total = 0;
    for (const bucket of passiveByProject.values()) {
      total += bucket.size;
    }
    return total;
  };

  const clearThread = (threadID: string): void => {
    notifyCooldownGuard.clear(threadID);
    notificationBatcher?.removeThread(threadID);
    removeThreadFromPassive(threadID);
  };

  const dispose = async (): Promise<void> => {
    const pendingWakes = [...wakeTimers.keys()];
    for (const timer of wakeTimers.values()) clearTimeout(timer);
    wakeTimers.clear();
    await Promise.allSettled(pendingWakes.map((projectID) => wakeIfSettled(projectID)));
    passiveByProject.clear();
    coordinatorBusySince.clear();
    if (notificationBatcher !== undefined) await notificationBatcher.dispose();
  };

  return {
    notifyCoordinator,
    flushProject,
    drainPassiveForProject,
    markCoordinatorBusy,
    markCoordinatorIdle,
    pendingPassiveCount,
    clearThread,
    dispose,
  };
}

export type CoordinatorNotifier = ReturnType<typeof createCoordinatorNotifier>;
