import { findNextConfiguredEscalationTier, formatModelRefValue } from "./plugin-helpers.ts";
import {
  DEFAULT_VERIFY_TIMEOUT_MS,
  extractSessionID,
  isSameDir,
  prop,
  runVerifyCommand,
} from "./server-helpers.ts";
import { classifyProviderError, isTierEscalationBlockingKind } from "./errors.ts";
import { extractSessionTokenUsage } from "./server-timeline.ts";
import { shouldRunVerifyCommand } from "./v012-verify-command.ts";
import type { ProjectStore } from "./store.ts";
import type { ThreadRuntimeState } from "./thread-runtime.ts";
import type { ProjectRecord, ThreadRecord, ThreadStatus, TokenCostSummary } from "./types.ts";
import type { ProjectsPluginContext } from "./index.ts";

export interface SessionEvent {
  readonly type: string;
  readonly sessionID?: string;
}

export interface SessionEventQueue {
  readonly dispatch: (event: SessionEvent) => Promise<void>;
  readonly drain: (timeoutMs: number) => Promise<void>;
  readonly pendingCount: () => number;
  readonly pendingSessionCount: () => number;
}

export function createSessionEventQueue(options: {
  readonly run: (event: SessionEvent) => Promise<void>;
  readonly sessionIDFor: (event: SessionEvent) => string | undefined;
  readonly isStopped: () => boolean;
}): SessionEventQueue {
  const ANONYMOUS_KEY = "\u0000anonymous";
  const tails = new Map<string, Promise<void>>();
  const inFlight = new Set<Promise<void>>();

  const dispatch = (event: SessionEvent): Promise<void> => {
    if (options.isStopped()) return Promise.resolve();
    const key = options.sessionIDFor(event) ?? ANONYMOUS_KEY;
    const previous = tails.get(key) ?? Promise.resolve();
    const task = previous.then(async () => {
      if (options.isStopped()) return;
      try {
        await options.run(event);
      } catch {
        /* Isolate per-event errors so the session queue keeps draining. */
      }
    });
    tails.set(key, task);
    inFlight.add(task);
    void task.finally(() => {
      inFlight.delete(task);
      if (tails.get(key) === task) tails.delete(key);
    });
    return task;
  };

  const drain = async (timeoutMs: number): Promise<void> => {
    const pending = [...inFlight];
    if (pending.length === 0) return;
    const effectiveTimeoutMs = Number.isFinite(timeoutMs) ? Math.max(0, Math.floor(timeoutMs)) : 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.allSettled(pending).then(() => undefined),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, effectiveTimeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };

  return {
    dispatch,
    drain,
    pendingCount: () => inFlight.size,
    pendingSessionCount: () => tails.size,
  };
}

export interface EventHandlerDeps {
  readonly ctx: ProjectsPluginContext;
  readonly store: ProjectStore;
  readonly nowMs: () => number;
  readonly state: ThreadRuntimeState;
  readonly locationDirectory: string;
  readonly emitChange: (
    projectID: string,
    reason: string,
    threadID?: string,
    threadPatch?: ThreadRecord | Record<string, unknown>,
  ) => Promise<void>;
  readonly syncCoordinatorContext: (projectID: string) => Promise<void>;
  readonly syncWorkerContext: (project: ProjectRecord, thread: ThreadRecord) => Promise<void>;
  readonly notifyCoordinator: (
    project: ProjectRecord,
    thread: ThreadRecord,
    headline: string,
    details?: string,
    notifyOptions?: { deduplicate?: boolean; otherThreadID?: string },
  ) => Promise<boolean>;
  readonly afterThreadStopped: (
    thread: ThreadRecord,
    reason: string,
    notify?: {
      readonly project: ProjectRecord | undefined;
      readonly headline: string;
      readonly details?: string;
      readonly deduplicate?: boolean;
    },
  ) => Promise<void>;
  readonly promptWithSessionRecovery: (
    thread: ThreadRecord,
    text: string,
    project?: ProjectRecord,
  ) => Promise<ThreadRecord>;
  readonly clearNotifyThread?: (threadID: string) => void;
}

function summarizeContextUsage(
  contextMessages: Awaited<ReturnType<ProjectsPluginContext["session"]["context"]>>,
): TokenCostSummary {
  const usage = extractSessionTokenUsage(contextMessages);
  return {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    costUsd: usage.costUsd,
  };
}

export function createEventController(deps: EventHandlerDeps) {
  const { ctx, store, nowMs, state } = deps;
  const verifyInFlight = new Set<string>();
  const turnTokenByThread = new Map<string, number>();
  const settledTurnByThread = new Map<string, { readonly token: number; readonly eventType: string }>();
  let nextTurnToken = 1;
  const beginTurn = (threadID: string): void => {
    turnTokenByThread.set(threadID, nextTurnToken);
    nextTurnToken += 1;
    settledTurnByThread.delete(threadID);
  };

  const finalizeWorkerTurn = async (threadID: string, eventType: string): Promise<void> => {
    const turnToken = turnTokenByThread.get(threadID) ?? 0;
    const settledTurn = settledTurnByThread.get(threadID);
    if (
      settledTurn !== undefined &&
      settledTurn.token === turnToken &&
      settledTurn.eventType !== eventType
    ) {
      return;
    }
    if (verifyInFlight.has(threadID)) return;
    const freshBeforeVerify = await store.getThread(threadID);
    if (!freshBeforeVerify || freshBeforeVerify.status !== "working") return;

    let latestUsage: TokenCostSummary | undefined;
    try {
      latestUsage = summarizeContextUsage(await ctx.session.context({ sessionID: freshBeforeVerify.sessionID }));
    } catch {
      /* ignore */
    }

    const project = await store.getProject(freshBeforeVerify.projectID);
    const verifyCommand = project?.verifyCommand?.trim();
    let verificationPassed = false;

    // F6: only auto-run verifyCommand when it has been user-approved. A
    // command changed via updateProject (RPC/tool) stays pending until the
    // user confirms it, and must not execute automatically.
    if (project && verifyCommand && shouldRunVerifyCommand(project) && (freshBeforeVerify.touchedFiles?.length ?? 0) > 0) {
      verifyInFlight.add(freshBeforeVerify.id);
      try {
        const timeoutMs =
          project.verifyTimeoutMs !== undefined &&
          Number.isFinite(project.verifyTimeoutMs) &&
          project.verifyTimeoutMs > 0
            ? project.verifyTimeoutMs
            : DEFAULT_VERIFY_TIMEOUT_MS;
        const result = await runVerifyCommand(
          verifyCommand,
          freshBeforeVerify.worktreeDirectory ?? freshBeforeVerify.directory,
          timeoutMs,
        );
        if (!result.ok) {
          const latestProject = await store.getProject(project.id);
          const attempts = freshBeforeVerify.verifyAttempts ?? 0;
          let recordedAttempts = attempts;
          if (attempts < 2 && !latestProject?.paused) {
            const now = nowMs();
            const retried = await store.mutateThread(freshBeforeVerify.id, (current) =>
              current.status !== "working"
                ? undefined
                : {
                    ...current,
                    status: "working",
                    verifyAttempts: attempts + 1,
                    subtitle: `Verificación fallida (${attempts + 1}/2)`,
                    rateLimitedUntil: undefined,
                    ...(latestUsage ? { usage: latestUsage } : {}),
                    updatedAt: now,
                  },
            );
            if (!retried) return;
            recordedAttempts = retried.verifyAttempts ?? attempts + 1;
            settledTurnByThread.set(freshBeforeVerify.id, { token: turnToken, eventType });
            state.markTurnStarted(retried.id, now);
            await deps.emitChange(project.id, "thread_verify_failed", retried.id, retried);
            const retryText = `El comando de verificación \`${verifyCommand}\` falló (intento ${attempts + 1}/2). Corrige los errores antes de finalizar:\n\n\`\`\`\n${result.output}\n\`\`\``;
            try {
              await deps.promptWithSessionRecovery(retried, retryText, latestProject ?? project);
              return;
            } catch {
              /* fall through */
            }
          }
          const reason = `verifyCommand "${verifyCommand}" falló tras ${recordedAttempts} reintentos`;
          const exhausted = await store.mutateThread(freshBeforeVerify.id, (current) =>
            current.status !== "working"
              ? undefined
              : {
                  ...current,
                  status: "waiting_on_you",
                  waitingReason: reason,
                  subtitle: "Verificación fallida",
                  rateLimitedUntil: undefined,
                  pendingCompletion: undefined,
                  ...(latestUsage ? { usage: latestUsage } : {}),
                  updatedAt: nowMs(),
                },
          );
          if (exhausted) {
            await deps.afterThreadStopped(exhausted, "thread_verify_exhausted", {
              project,
              headline: reason,
              details: result.output,
            });
          }
          return;
        }
        verificationPassed = true;
      } finally {
        verifyInFlight.delete(freshBeforeVerify.id);
      }
    }

    let appliedNotifyPreference: boolean | undefined;
    const updated = await store.mutateThread(threadID, (current) => {
      if (current.status !== "working") return undefined;
      const pending = current.pendingCompletion;
      appliedNotifyPreference = pending?.notifyCoordinator;
      const nextStatus: ThreadStatus = pending
        ? pending.status
        : current.prUrl
          ? "ready_for_review"
          : "idle";
      const nextSubtitle = pending
        ? pending.subtitle
        : nextStatus === "ready_for_review"
          ? "PR lista para revisar"
          : "Turno terminado";
      const nextSummary = pending?.summary ?? current.lastReportedSummary;
      const nextPrUrl = pending?.prUrl ?? current.prUrl;
      const nextPrNumber = pending?.prNumber ?? current.prNumber;
      return {
        ...current,
        status: nextStatus,
        subtitle: nextSubtitle,
        ...(nextPrUrl !== undefined ? { prUrl: nextPrUrl } : {}),
        ...(nextPrNumber !== undefined ? { prNumber: nextPrNumber } : {}),
        ...(nextSummary !== undefined ? { lastReportedSummary: nextSummary } : {}),
        ...(nextStatus === "resolved"
          ? {
              waitingReason: undefined,
              snoozedUntil: undefined,
              snoozeNote: undefined,
              collisions: undefined,
            }
          : {}),
        pendingCompletion: undefined,
        rateLimitedUntil: undefined,
        ...(verificationPassed ? { verifyAttempts: undefined } : {}),
        ...(latestUsage ? { usage: latestUsage } : {}),
        updatedAt: nowMs(),
      };
    });
    if (!updated) return;

    if (updated.status === "resolved") {
      state.clearThreadTracking(updated.id);
      deps.clearNotifyThread?.(updated.id);
      await deps.afterThreadStopped(updated, "thread_resolved");
      return;
    }

    const shouldNotify = appliedNotifyPreference !== false;
    await deps.afterThreadStopped(
      updated,
      "thread_idle",
      shouldNotify
        ? {
            project,
            headline: updated.subtitle,
            details: updated.lastReportedSummary,
            deduplicate: true,
          }
        : undefined,
    );
  };

  const handleEvent = async (event: { readonly type: string }): Promise<void> => {
    const sessionID = extractSessionID(event);
    if (!sessionID) return;
    const located = await store.findThreadBySession(sessionID);
    if (!located || !isSameDir(deps.locationDirectory, located.worktreeDirectory ?? located.directory)) {
      return;
    }
    const found = await store.getThread(located.id);
    if (!found || found.status === "resolved") return;

    if (event.type === "session.execution.started") {
      const project = await store.getProject(found.projectID);
      if (project?.paused === true) return;
      beginTurn(found.id);
      const now = nowMs();
      state.markTurnStarted(found.id, now);
      const updated = await store.mutateThread(found.id, (current) =>
        current.status === "working" && current.rateLimitedUntil === undefined
          ? undefined
          : { ...current, status: "working", waitingReason: undefined, rateLimitedUntil: undefined, updatedAt: now },
      );
      if (updated) await deps.emitChange(updated.projectID, "thread_started", updated.id, updated);
      return;
    }

    if (event.type === "permission.asked" || event.type === "form.created") {
      const reason =
        event.type === "permission.asked"
          ? "Esperando aprobación de permiso"
          : "Esperando tu respuesta a una pregunta";
      const updated = await store.mutateThread(found.id, (current) => ({
        ...current,
        status: "waiting_on_you",
        waitingReason: reason,
        subtitle: reason,
        updatedAt: nowMs(),
      }));
      if (!updated) return;
      await deps.syncCoordinatorContext(updated.projectID);
      await deps.emitChange(updated.projectID, "thread_waiting", updated.id, updated);
      const project = await store.getProject(updated.projectID);
      if (project) await deps.notifyCoordinator(project, updated, reason);
      return;
    }

    if (event.type === "permission.replied" || event.type === "form.replied" || event.type === "form.cancelled") {
      const project = await store.getProject(found.projectID);
      if (project?.paused === true) return;
      const now = nowMs();
      const updated = await store.mutateThread(found.id, (current) =>
        current.status !== "waiting_on_you"
          ? undefined
          : { ...current, status: "working", waitingReason: undefined, subtitle: "Continuando trabajo", updatedAt: now },
      );
      if (updated) {
        beginTurn(updated.id);
        state.markTurnStarted(updated.id, now);
        await deps.emitChange(updated.projectID, "thread_resumed", updated.id, updated);
      }
      return;
    }

    if (event.type === "session.execution.failed") {
      state.setWaitingBackground(found.id, false);
      const freshFailed = await store.getThread(found.id);
      if (
        freshFailed === undefined ||
        freshFailed.status === "resolved" ||
        freshFailed.status === "queued" ||
        freshFailed.status === "snoozed"
      ) {
        return;
      }
      // With autoContinueAfterLimit=false the retry hook already parked the
      // thread in waiting_on_you; a trailing execution.failed must not revert
      // it nor re-prompt it.
      if (freshFailed.status === "waiting_on_you") return;

      const project = await store.getProject(freshFailed.projectID);
      const error = prop(prop(event, "data"), "error");
      const errorInfo = classifyProviderError(error);
      const shouldEscalate =
        project !== undefined &&
        !project.paused &&
        project.autoEscalateTier !== false &&
        (freshFailed.escalationCount ?? 0) < 2 &&
        !isTierEscalationBlockingKind(errorInfo.kind);
      const nextConfig = shouldEscalate
        ? findNextConfiguredEscalationTier(project, freshFailed.tier)
        : undefined;

      if (project !== undefined && nextConfig !== undefined) {
        const canonicalModel = formatModelRefValue(nextConfig.model);
        try {
          await ctx.session.switchModel({ sessionID: freshFailed.sessionID, model: nextConfig.model });
          const now = nowMs();
          const escalated = await store.mutateThread(freshFailed.id, (current) =>
            current.status === "resolved" ||
            current.status === "queued" ||
            current.status === "snoozed" ||
            (current.escalationCount ?? 0) >= 2 ||
            current.tier !== freshFailed.tier
              ? undefined
              : {
                  ...current,
                  status: "working",
                  tier: nextConfig.tier,
                  model: canonicalModel ?? current.model,
                  escalationCount: (current.escalationCount ?? 0) + 1,
                  subtitle: `Escalado a tier ${nextConfig.tier}`,
                  waitingReason: undefined,
                  rateLimitedUntil: undefined,
                  updatedAt: now,
                },
          );
          if (escalated) {
            state.markTurnStarted(escalated.id, now);
            await deps.syncWorkerContext(project, escalated);
            await deps.syncCoordinatorContext(project.id);
            await deps.emitChange(project.id, "thread_escalated", escalated.id, escalated);
            await ctx.session.prompt({
              sessionID: escalated.sessionID,
              text: `La ejecución anterior falló y el hilo ha sido escalado automáticamente al tier "${nextConfig.tier}" (${canonicalModel ?? nextConfig.tier}). Reintenta completar el objetivo:\n\n${escalated.goal}`,
            });
            return;
          }
        } catch {
          /* Fall through to mark thread failed. */
        }
      }

      const waitingReason = errorInfo.summary;
      const subtitle = errorInfo.kind === "other" ? "Error en la ejecución" : "Error del proveedor";
      const updated = await store.mutateThread(freshFailed.id, (current) =>
        current.status === "resolved" || current.status === "queued" || current.status === "snoozed"
          ? undefined
          : {
              ...current,
              status: "waiting_on_you",
              waitingReason,
              subtitle,
              lastError: errorInfo.summary,
              rateLimitedUntil: undefined,
              updatedAt: nowMs(),
            },
      );
      if (updated) {
        await deps.afterThreadStopped(updated, "thread_failed", {
          project,
          headline: `El hilo ha fallado: ${waitingReason}`,
          details: errorInfo.summary,
        });
      }
      return;
    }

    if (event.type === "session.execution.interrupted") {
      state.setWaitingBackground(found.id, false);
      const updated = await store.mutateThread(found.id, (current) =>
        current.status !== "working"
          ? undefined
          : { ...current, status: "idle", subtitle: "Interrumpido", rateLimitedUntil: undefined, updatedAt: nowMs() },
      );
      if (updated) await deps.afterThreadStopped(updated, "thread_interrupted");
      return;
    }

    if (event.type === "session.execution.succeeded" || event.type === "session.idle") {
      if (state.isWaitingBackground(found.id)) return;
      await finalizeWorkerTurn(found.id, event.type);
    }
  };

  return { handleEvent, finalizeWorkerTurn };
}

export function createEventHandler(deps: EventHandlerDeps) {
  return createEventController(deps).handleEvent;
}
