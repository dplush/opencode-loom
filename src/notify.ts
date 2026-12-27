import { NotifyCooldownGuard, quoteWorkerData, redactSensitiveText } from "./security.ts";
import { ThreadNotificationBatcher, type QueuedThreadNotification } from "./server-usage.ts";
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
const COLLISION_OTHER_THREAD_PATTERN = /colisi[oó]n[^()]*\((thr_[A-Za-z0-9_]+)\)/i;

export function isUrgentNotificationHeadline(headline: string): boolean {
  return URGENT_NOTIFICATION_PATTERNS.some((pattern) => pattern.test(headline));
}

export function isImmediateNotificationStatus(status: ThreadStatus): boolean {
  return status === "waiting_on_you";
}

/**
 * Whether this notification should wake the Coordinator (`resume: true`).
 * Routine turn completions (`idle` without a PR or question) never wake it;
 * they are queued so the Coordinator sees them on its next turn.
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

  const notificationBatcher =
    deps.notificationBatchWindowMs > 0
      ? new ThreadNotificationBatcher({
          windowMs: deps.notificationBatchWindowMs,
          now: nowMs,
          shouldDeliver: (item: QueuedThreadNotification) =>
            isDeliverable(item.threadID, item.headline, item.otherThreadID),
          onFlush: async (batch) => {
            const single = batch.items.length === 1 ? batch.items[0] : undefined;
            const resume = batch.items.some((item) =>
              shouldResumeCoordinator(item.status, isUrgentNotificationHeadline(item.headline)),
            );
            try {
              await ctx.session.synthetic({
                sessionID: batch.coordinatorSessionID,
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
            } catch {
              /* Ignore coordinator notification failures. */
            }
          },
        })
      : undefined;

  const markThreadNotified = async (threadID: string): Promise<void> => {
    const notifiedAt = nowMs();
    state.markNotifiedInCurrentTurn(threadID);
    await store.mutateThread(threadID, (current) => ({ ...current, lastNotifiedAt: notifiedAt }));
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

    if (notificationBatcher !== undefined && !isImmediateNotification(freshThread, headline)) {
      const relatedThreadID = relatedThreadIDFor(headline, notifyOptions?.otherThreadID);
      notificationBatcher.enqueue({
        projectID: project.id,
        coordinatorSessionID: project.coordinatorSessionID,
        threadID: freshThread.id,
        threadTitle: freshThread.title,
        status: freshThread.status,
        headline: quoteWorkerData(headline),
        ...(details !== undefined ? { details: quoteWorkerData(details) } : {}),
        ...(freshThread.branch ? { branch: freshThread.branch } : {}),
        ...(freshThread.prUrl ? { prUrl: freshThread.prUrl } : {}),
        ...(relatedThreadID !== undefined ? { otherThreadID: relatedThreadID } : {}),
      });
      await markThreadNotified(freshThread.id);
      return true;
    }

    const lines = [
      `↩ Thread update: "${freshThread.title}" (${freshThread.id})`,
      `Status: ${freshThread.status}`,
      quoteWorkerData(redactSensitiveText(headline)),
    ];
    if (freshThread.branch) lines.push(`Branch: ${freshThread.branch}`);
    if (freshThread.prUrl) lines.push(`PR: ${freshThread.prUrl}`);
    if (details !== undefined) lines.push("", quoteWorkerData(redactSensitiveText(details)));

    const urgent = isUrgentNotificationHeadline(headline);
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
        resume: shouldResumeCoordinator(freshThread.status, urgent),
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

  const clearThread = (threadID: string): void => {
    notifyCooldownGuard.clear(threadID);
  };

  const dispose = async (): Promise<void> => {
    if (notificationBatcher !== undefined) await notificationBatcher.dispose();
  };

  return { notifyCoordinator, flushProject, clearThread, dispose };
}

export type CoordinatorNotifier = ReturnType<typeof createCoordinatorNotifier>;
