import { classifyProviderError, isSessionNotFoundError } from "./errors.ts";
import { isSameDir, prop, readNumber, readString } from "./server-helpers.ts";
import type { ProjectStore } from "./store.ts";
import type { ThreadRuntimeState } from "./thread-runtime.ts";
import type { ProjectRecord, ThreadRecord, ThreadStatus } from "./types.ts";
import type { ProjectsPluginContext } from "./index.ts";

export interface ReconcileRuntimeDeps {
  readonly ctx: ProjectsPluginContext;
  readonly store: ProjectStore;
  readonly nowMs: () => number;
  readonly state: ThreadRuntimeState;
  readonly locationDirectory: string;
  readonly signal: AbortSignal;
  readonly emitChange: (
    projectID: string,
    reason: string,
    threadID?: string,
    threadPatch?: ThreadRecord | Record<string, unknown>,
  ) => Promise<void>;
  readonly syncCoordinatorContext: (projectID: string) => Promise<void>;
  readonly notifyCoordinator: (
    project: ProjectRecord,
    thread: ThreadRecord,
    headline: string,
    details?: string,
    notifyOptions?: { deduplicate?: boolean; otherThreadID?: string },
  ) => Promise<boolean>;
  readonly drainProjectQueue: (projectID: string) => Promise<unknown>;
}

function idleMessageTimestamp(message: unknown): number | undefined {
  return (
    readNumber(message, "createdAt") ??
    readNumber(prop(message, "time"), "created") ??
    readNumber(prop(message, "time"), "updated")
  );
}

export function createReconcileRuntime(deps: ReconcileRuntimeDeps) {
  const { ctx, store, state, nowMs } = deps;
  let activeReconcile: Promise<void> | undefined;
  let rerunRequested = false;

  const reconcileProject = async (project: ProjectRecord): Promise<void> => {
    let changedAny = false;
    for (const thread of await store.listThreads(project.id)) {
      if (deps.signal.aborted) return;
      if (thread.status !== "working" || !thread.sessionID) continue;

      let messages;
      let sessionMissing = false;
      try {
        messages = await ctx.session.context({ sessionID: thread.sessionID });
      } catch (error) {
        if (isSessionNotFoundError(error)) sessionMissing = true;
        else continue;
      }

      if (sessionMissing) {
        const updated = await store.mutateThread(thread.id, (current) =>
          current.status !== "working"
            ? undefined
            : {
                ...current,
                status: "waiting_on_you",
                waitingReason: "Sesión no encontrada tras reinicio: escribe un mensaje para recuperar el hilo",
                subtitle: "Sesión ausente",
                updatedAt: nowMs(),
              },
        );
        if (updated && updated.status !== "working") {
          changedAny = true;
          await deps.emitChange(project.id, "thread_reconciled", updated.id, updated);
          await deps.notifyCoordinator(
            project,
            updated,
            "La sesión del hilo ya no existe y quedó a la espera de tu mensaje.",
          );
        }
        continue;
      }

      if (!messages || messages.length === 0) continue;
      const last = messages[messages.length - 1];
      if (!last || last.type !== "idle") continue;

      const turnStartedAt = state.getStepStartedAt(thread.id);
      if (turnStartedAt !== undefined) {
        const idleAt = idleMessageTimestamp(last);
        if (idleAt === undefined || idleAt < turnStartedAt) continue;
      }

      const outcome = readString(last, "outcome");
      if (outcome === "failed" || outcome === "interrupted") {
        const errorInfo = classifyProviderError(prop(last, "error"));
        const reason =
          outcome === "interrupted" || errorInfo.kind === "other"
            ? "Hilo interrumpido tras reinicio del servidor"
            : errorInfo.summary;
        const updated = await store.mutateThread(thread.id, (current) =>
          current.status !== "working"
            ? undefined
            : {
                ...current,
                status: "waiting_on_you",
                subtitle: "Interrumpido (reinicio)",
                waitingReason: reason,
                lastError: errorInfo.summary,
                updatedAt: nowMs(),
              },
        );
        if (updated && updated.status !== "working") {
          changedAny = true;
          await deps.emitChange(project.id, "thread_reconciled", updated.id, updated);
          await deps.notifyCoordinator(project, updated, reason);
        }
        continue;
      }

      const nextStatus: ThreadStatus = thread.prUrl ? "ready_for_review" : "idle";
      const updated = await store.mutateThread(thread.id, (current) =>
        current.status !== "working"
          ? undefined
          : {
              ...current,
              status: nextStatus,
              subtitle: nextStatus === "ready_for_review" ? "PR lista para revisar" : "Turno terminado",
              waitingReason: undefined,
              updatedAt: nowMs(),
            },
      );
      if (updated && updated.status !== "working") {
        changedAny = true;
        await deps.emitChange(project.id, "thread_reconciled", updated.id, updated);
      }
    }
    if (changedAny) {
      await deps.syncCoordinatorContext(project.id);
    }
    if (project.paused !== true) {
      await deps.drainProjectQueue(project.id);
    }
  };

  const reconcilePass = async (): Promise<void> => {
    let projects: ProjectRecord[];
    try {
      projects = await store.listProjects();
    } catch {
      return;
    }
    for (const project of projects) {
      if (deps.signal.aborted) return;
      if (project.archived === true) continue;
      if (!isSameDir(deps.locationDirectory, project.directory)) continue;
      try {
        await reconcileProject(project);
      } catch {
        /* Continue reconciling remaining projects. */
      }
    }
  };

  const reconcileStaleWorkingThreads = (): Promise<void> => {
    if (activeReconcile !== undefined) {
      rerunRequested = true;
      return activeReconcile;
    }
    const run = async (): Promise<void> => {
      do {
        rerunRequested = false;
        await reconcilePass();
      } while (rerunRequested && !deps.signal.aborted);
    };
    const promise = run().finally(() => {
      if (activeReconcile === promise) activeReconcile = undefined;
    });
    activeReconcile = promise;
    return promise;
  };

  return { reconcileStaleWorkingThreads };
}

export type ReconcileRuntime = ReturnType<typeof createReconcileRuntime>;
