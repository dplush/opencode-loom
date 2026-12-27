import { hasDependencyCycle } from "./fsm.ts";
import { buildWorkerContextBlock } from "./prompts.ts";
import { areDependenciesSatisfied, buildFanInContext, pickRunnableQueuedThreads } from "./queue.ts";
import { isSessionNotFoundError, PROJECT_PAUSED_ERROR } from "./errors.ts";
import {
  cleanDependsOn,
  countActiveWorkingThreads,
  formatModelRefValue,
  maybeCreateIsolatedWorktree,
  resolveThreadModelRef,
  threadLocation,
} from "./plugin-helpers.ts";
import {
  makeId,
  parseThreadStatus,
  removeCleanGitWorktree,
} from "./server-helpers.ts";
import type { ProjectStore } from "./store.ts";
import type {
  ModelTier,
  ProjectRecord,
  ThreadRecord,
  ThreadStatus,
} from "./types.ts";
import type { ProjectsPluginContext } from "./index.ts";
import type { CleanupThreadsParams, CleanupThreadsResult } from "./tools.ts";

const PROJECT_CONTEXT_KEY = "opencode-projects.state";

export interface ThreadRuntimeState {
  markTurnStarted(threadID: string, timestamp?: number): void;
  wasNotifiedInCurrentTurn(thread: ThreadRecord): boolean;
  markNotifiedInCurrentTurn(threadID: string): void;
  setStepStartedAt(threadID: string, timestamp: number): void;
  getStepStartedAt(threadID: string): number | undefined;
  clearThreadTracking(threadID: string): void;
}

export function createThreadRuntimeState(nowMs: () => number): ThreadRuntimeState {
  const notifiedInCurrentTurn = new Set<string>();
  const turnStartedAtByThread = new Map<string, number>();
  const stepStartedAtByThread = new Map<string, number>();
  const NOTIFY_FALLBACK_DEDUP_MS = 30000;

  return {
    markTurnStarted(threadID: string, timestamp: number = nowMs()): void {
      notifiedInCurrentTurn.delete(threadID);
      turnStartedAtByThread.set(threadID, timestamp);
      stepStartedAtByThread.set(threadID, timestamp);
    },
    wasNotifiedInCurrentTurn(thread: ThreadRecord): boolean {
      if (notifiedInCurrentTurn.has(thread.id)) return true;
      if (thread.lastNotifiedAt === undefined) return false;
      const turnStartedAt = turnStartedAtByThread.get(thread.id);
      return turnStartedAt !== undefined
        ? thread.lastNotifiedAt >= turnStartedAt
        : nowMs() - thread.lastNotifiedAt < NOTIFY_FALLBACK_DEDUP_MS;
    },
    markNotifiedInCurrentTurn(threadID: string): void {
      notifiedInCurrentTurn.add(threadID);
    },
    setStepStartedAt(threadID: string, timestamp: number): void {
      stepStartedAtByThread.set(threadID, timestamp);
    },
    getStepStartedAt(threadID: string): number | undefined {
      return stepStartedAtByThread.get(threadID) ?? turnStartedAtByThread.get(threadID);
    },
    clearThreadTracking(threadID: string): void {
      notifiedInCurrentTurn.delete(threadID);
      turnStartedAtByThread.delete(threadID);
      stepStartedAtByThread.delete(threadID);
    },
  };
}

export interface ThreadRuntimeDeps {
  readonly ctx: ProjectsPluginContext;
  readonly store: ProjectStore;
  readonly nowMs: () => number;
  readonly state: ThreadRuntimeState;
  readonly signal: AbortSignal;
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
  readonly clearNotifyCooldown: (threadID: string) => void;
}

export function createThreadRuntime(deps: ThreadRuntimeDeps) {
  const { ctx, store, nowMs, state, signal } = deps;

  const createWorkerSession = (
    projectID: string,
    title: string,
    model: ReturnType<typeof resolveThreadModelRef>,
    directory: string,
    worktreeDirectory?: string,
    recoveredFromSessionID?: string,
  ) =>
    ctx.session.create({
      title,
      agent: "project-worker",
      model,
      ...threadLocation({ directory, worktreeDirectory }),
      metadata: {
        source: "opencode-projects",
        role: "worker",
        projectID,
        ...(recoveredFromSessionID !== undefined ? { recoveredFromSessionID } : {}),
      },
    });

  const prepareIsolatedWorktree = async (
    thread: ThreadRecord,
    project: ProjectRecord | undefined,
  ): Promise<ThreadRecord> => {
    if (thread.isolate !== true || thread.worktreeDirectory) return thread;
    const repoDir = project?.directory ?? thread.directory;
    // A thread that already had a session owns its branch: cleanup removes the worktree, never the branch.
    const created = await maybeCreateIsolatedWorktree(repoDir, thread.title, thread.branch, Boolean(thread.sessionID));
    if (thread.sessionID) {
      try {
        if (!ctx.session.move) throw new Error("This host cannot move the session to its new worktree");
        await ctx.session.move({ sessionID: thread.sessionID, directory: created.worktreeDirectory });
      } catch (error) {
        // A missing session is recreated inside the worktree by the caller.
        if (!isSessionNotFoundError(error)) {
          await removeCleanGitWorktree(repoDir, created.worktreeDirectory);
          throw error;
        }
      }
    }
    const updated = await store.mutateThread(thread.id, (current) => ({
      ...current,
      worktreeDirectory: created.worktreeDirectory,
      branch: created.branch,
    }));
    if (!updated) {
      await removeCleanGitWorktree(repoDir, created.worktreeDirectory);
      throw new Error("Thread not found");
    }
    return updated;
  };

  const recreateWorkerSession = async (
    thread: ThreadRecord,
    project: ProjectRecord | undefined,
  ): Promise<ThreadRecord> => {
    const parsedModel = resolveThreadModelRef(project, thread.model);
    const modelLabel = formatModelRefValue(parsedModel) ?? thread.model;
    const prepared = await prepareIsolatedWorktree(thread, project);
    let usedWorktree = prepared.worktreeDirectory;
    let branch = prepared.branch;
    let workerSession;
    try {
      workerSession = await createWorkerSession(
        prepared.projectID,
        prepared.title,
        parsedModel,
        prepared.directory,
        usedWorktree,
        prepared.sessionID,
      );
    } catch (error) {
      if (!usedWorktree || prepared.isolate === true) throw error;
      usedWorktree = undefined;
      branch = prepared.branch;
      workerSession = await createWorkerSession(
        prepared.projectID,
        prepared.title,
        parsedModel,
        prepared.directory,
        undefined,
        prepared.sessionID,
      );
    }

    const recoveredAt = nowMs();
    const updated = await store.mutateThread(thread.id, (current) => ({
      ...current,
      sessionID: workerSession.id,
      worktreeDirectory: usedWorktree,
      branch,
      model: modelLabel,
      updatedAt: recoveredAt,
    }));
    const recovered: ThreadRecord =
      updated ?? {
        ...prepared,
        sessionID: workerSession.id,
        worktreeDirectory: usedWorktree,
        branch,
        model: modelLabel,
        updatedAt: recoveredAt,
      };

    const sections: string[] = [];
    if (project) sections.push(buildWorkerContextBlock(project, recovered));
    if (recovered.goal.trim()) sections.push(`## Original Thread Goal\n${recovered.goal.trim()}`);
    if (recovered.lastReportedSummary?.trim()) {
      sections.push(
        `## Last Reported Summary (from previous session)\n${recovered.lastReportedSummary.trim()}`,
      );
    }
    if (sections.length > 0) {
      try {
        await ctx.session.instructions.entry.put({
          sessionID: recovered.sessionID,
          key: PROJECT_CONTEXT_KEY,
          value: sections.join("\n\n"),
        });
      } catch {
        /* Ignore if instructions entry injection fails. */
      }
    }
    return recovered;
  };

  const promptWithSessionRecovery = async (
    thread: ThreadRecord,
    text: string,
    project?: ProjectRecord,
  ): Promise<ThreadRecord> => {
    if (!thread.sessionID) {
      const recovered = await recreateWorkerSession(
        thread,
        project ?? (await store.getProject(thread.projectID)),
      );
      await ctx.session.prompt({ sessionID: recovered.sessionID, text });
      return recovered;
    }
    try {
      await ctx.session.prompt({ sessionID: thread.sessionID, text });
      return thread;
    } catch (error) {
      if (!isSessionNotFoundError(error)) throw error;
      const recovered = await recreateWorkerSession(
        thread,
        project ?? (await store.getProject(thread.projectID)),
      );
      await ctx.session.prompt({ sessionID: recovered.sessionID, text });
      return recovered;
    }
  };

  const markThreadWaitingError = (
    threadID: string,
    waitingReason: string,
    subtitle: string,
    onlyIfStatus?: ThreadStatus,
    worktreePatch?: { readonly worktreeDirectory?: string; readonly branch?: string },
  ) =>
    store.mutateThread(threadID, (current) =>
      onlyIfStatus && current.status !== onlyIfStatus
        ? undefined
        : {
            ...current,
            status: "waiting_on_you",
            waitingReason,
            subtitle,
            rateLimitedUntil: undefined,
            ...(worktreePatch?.worktreeDirectory !== undefined
              ? {
                  worktreeDirectory: worktreePatch.worktreeDirectory,
                  ...(worktreePatch.branch !== undefined ? { branch: worktreePatch.branch } : {}),
                }
              : {}),
            updatedAt: nowMs(),
          },
    );

  const clearCollisionsWithThread = async (
    projectID: string,
    finishedThreadIDs: readonly string[],
  ): Promise<void> => {
    if (signal.aborted || finishedThreadIDs.length === 0) return;
    const finishedSet = new Set(finishedThreadIDs);
    const threads = await store.listThreads(projectID);
    if (signal.aborted) return;
    const siblingIDs: string[] = [];
    for (const sibling of threads) {
      if (signal.aborted) return;
      if (!sibling.collisions?.some((item) => finishedSet.has(item.otherThreadID))) continue;
      siblingIDs.push(sibling.id);
    }
    if (siblingIDs.length === 0) return;
    const cleared = await store.mutateThreads(siblingIDs, (current) => {
      const existing = current.collisions ?? [];
      const remaining = existing.filter((item) => !finishedSet.has(item.otherThreadID));
      return remaining.length === existing.length
        ? undefined
        : {
            ...current,
            collisions: remaining.length > 0 ? remaining : undefined,
            updatedAt: nowMs(),
          };
    });
    if (cleared.length === 0) return;
    for (const updated of cleared) {
      await deps.emitChange(projectID, "collisions_cleared", updated.id, updated);
    }
    await deps.syncCoordinatorContext(projectID);
  };

  const activeDrains = new Map<string, Promise<ThreadRecord[]>>();
  const rerunDrain = new Set<string>();
  const projectScheduleLocks = new Map<string, Promise<void>>();

  const withProjectScheduleLock = async <T>(projectID: string, fn: () => Promise<T>): Promise<T> => {
    const previous = projectScheduleLocks.get(projectID) ?? Promise.resolve();
    let release: (() => void) | undefined;
    const tail = previous.then(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    projectScheduleLocks.set(projectID, tail);
    await previous;
    try {
      return await fn();
    } finally {
      if (projectScheduleLocks.get(projectID) === tail) projectScheduleLocks.delete(projectID);
      release?.();
    }
  };

  const runDrainPass = async (projectID: string): Promise<ThreadRecord[]> => {
    type Claimed =
      | { readonly kind: "empty" }
      | { readonly kind: "failed"; readonly projectID: string; readonly threadID: string }
      | {
          readonly kind: "started";
          readonly project: ProjectRecord;
          readonly thread: ThreadRecord;
          readonly fanInContext: string;
        };

    const startedAll: ThreadRecord[] = [];
    let changedAny = false;
    try {
      while (true) {
        while (true) {
          rerunDrain.delete(projectID);
          const claimed = await withProjectScheduleLock<Claimed>(projectID, async () => {
            const snapshot = await store.getSnapshot(projectID);
            if (!snapshot || snapshot.project.archived === true) return { kind: "empty" };
            const candidate = pickRunnableQueuedThreads(snapshot.project, snapshot.threads, nowMs())[0];
            if (!candidate) return { kind: "empty" };

            let worktreeDirectory = candidate.worktreeDirectory;
            let branch = candidate.branch;
            let createdWorktree = false;
            if (candidate.isolate && !worktreeDirectory) {
              try {
                const created = await maybeCreateIsolatedWorktree(
                  snapshot.project.directory,
                  candidate.title,
                  branch,
                );
                worktreeDirectory = created.worktreeDirectory;
                branch = created.branch;
                createdWorktree = true;
              } catch (error) {
                const reason = error instanceof Error ? error.message : String(error);
                const failed = await markThreadWaitingError(
                  candidate.id,
                  `Error al crear worktree aislado: ${reason}`,
                  "Error al crear worktree",
                  "queued",
                );
                return failed
                  ? { kind: "failed", projectID: snapshot.project.id, threadID: failed.id }
                  : { kind: "empty" };
              }
            }

            const parsedModel = resolveThreadModelRef(snapshot.project, candidate.model, candidate.tier);
            const modelLabel = formatModelRefValue(parsedModel) ?? candidate.model;
            let sessionID = candidate.sessionID;
            let started: ThreadRecord | undefined;
            try {
              if (!sessionID) {
                sessionID = (
                  await createWorkerSession(
                    snapshot.project.id,
                    candidate.title,
                    parsedModel,
                    candidate.directory,
                    worktreeDirectory,
                  )
                ).id;
              }

              const now = nowMs();
              started = await store.mutateThread(candidate.id, (current) =>
                current.status !== "queued"
                  ? undefined
                  : {
                      ...current,
                      sessionID,
                      status: "working",
                      subtitle: "Iniciando tarea",
                      worktreeDirectory,
                      branch,
                      model: modelLabel,
                      rateLimitedUntil: undefined,
                      updatedAt: now,
                    },
              );
              if (started) state.markTurnStarted(started.id, now);
            } catch {
              let preservedWorktree:
                | { readonly worktreeDirectory: string; readonly branch?: string }
                | undefined;
              if (createdWorktree && worktreeDirectory) {
                const removed = await removeCleanGitWorktree(
                  snapshot.project.directory,
                  worktreeDirectory,
                );
                if (!removed) {
                  preservedWorktree = {
                    worktreeDirectory,
                    ...(branch !== undefined ? { branch } : {}),
                  };
                }
              }
              const failed = await markThreadWaitingError(
                candidate.id,
                "Error al iniciar el hilo en cola",
                "Error al iniciar tarea",
                "queued",
                preservedWorktree,
              );
              return failed
                ? { kind: "failed", projectID: snapshot.project.id, threadID: failed.id }
                : { kind: "empty" };
            }
            if (!started) {
              if (createdWorktree && worktreeDirectory) {
                const removed = await removeCleanGitWorktree(
                  snapshot.project.directory,
                  worktreeDirectory,
                );
                if (!removed) {
                  await store.mutateThread(candidate.id, (current) => ({
                    ...current,
                    worktreeDirectory,
                    ...(branch !== undefined ? { branch } : {}),
                  }));
                }
              }
              return { kind: "empty" };
            }

            const fanInContext =
              started.dependsOn && started.dependsOn.length > 0
                ? buildFanInContext(started, snapshot.threads, snapshot.project.artifacts)
                : "";
            return { kind: "started", project: snapshot.project, thread: started, fanInContext };
          });

          if (claimed.kind === "empty") {
            if (rerunDrain.has(projectID)) continue;
            break;
          }
          if (claimed.kind === "failed") {
            changedAny = true;
            await deps.emitChange(claimed.projectID, "thread_failed", claimed.threadID);
            continue;
          }

          await deps.syncWorkerContext(claimed.project, claimed.thread);
          const initialPrompt = claimed.fanInContext
            ? `${claimed.fanInContext}\n\n${claimed.thread.goal}`
            : claimed.thread.goal;
          try {
            const activeThread = await promptWithSessionRecovery(
              claimed.thread,
              initialPrompt,
              claimed.project,
            );
            changedAny = true;
            startedAll.push(activeThread);
            await deps.emitChange(
              claimed.project.id,
              "thread_dequeued",
              activeThread.id,
              activeThread,
            );
          } catch {
            const failed = await markThreadWaitingError(
              claimed.thread.id,
              "Error al iniciar el hilo en cola",
              "Error al iniciar tarea",
            );
            if (failed) {
              changedAny = true;
              await deps.emitChange(claimed.project.id, "thread_failed", failed.id, failed);
            }
          }
        }
        if (changedAny) {
          await deps.syncCoordinatorContext(projectID);
          changedAny = false;
        }
        if (rerunDrain.has(projectID)) continue;
        break;
      }
    } finally {
      activeDrains.delete(projectID);
    }
    return startedAll;
  };

  const drainProjectQueue = async (projectID: string): Promise<ThreadRecord[]> => {
    const existing = activeDrains.get(projectID);
    if (existing) {
      rerunDrain.add(projectID);
      return existing;
    }
    const promise = runDrainPass(projectID);
    activeDrains.set(projectID, promise);
    return promise;
  };

  const afterThreadStopped = async (
    thread: ThreadRecord,
    reason: string,
    notify?: {
      readonly project: ProjectRecord | undefined;
      readonly headline: string;
      readonly details?: string;
      readonly deduplicate?: boolean;
    },
  ): Promise<void> => {
    await clearCollisionsWithThread(thread.projectID, [thread.id]);
    await deps.syncCoordinatorContext(thread.projectID);
    await deps.emitChange(thread.projectID, reason, thread.id, thread);
    if (notify?.project) {
      await deps.notifyCoordinator(
        notify.project,
        thread,
        notify.headline,
        notify.details,
        notify.deduplicate ? { deduplicate: true } : undefined,
      );
    }
    await drainProjectQueue(thread.projectID);
  };

  const spawnThread = async (input: {
    readonly projectID: string;
    readonly title: string;
    readonly prompt: string;
    readonly isolate?: boolean;
    readonly branch?: string;
    readonly model?: string;
    readonly tier?: ModelTier;
    readonly dependsOn?: readonly string[];
    readonly launchedByMessageID?: string;
  }): Promise<ThreadRecord | undefined> => {
    const cleanedDeps = cleanDependsOn(input.dependsOn);
    const requestedBranch = input.branch?.trim() || undefined;
    type Scheduled =
      | { readonly kind: "queued"; readonly project: ProjectRecord; readonly thread: ThreadRecord }
      | {
          readonly kind: "working";
          readonly project: ProjectRecord;
          readonly thread: ThreadRecord;
          readonly fanInContext: string;
        };

    const scheduled = await withProjectScheduleLock<Scheduled | undefined>(
      input.projectID,
      async () => {
        const project = await store.getProject(input.projectID);
        if (!project || project.archived === true) return undefined;

        const existingThreads = await store.listThreads(project.id);
        const threadID = makeId("thr");
        if (cleanedDeps.length > 0 && hasDependencyCycle(existingThreads, threadID, cleanedDeps)) {
          throw new Error("Dependency cycle detected in dependsOn");
        }

        const parsedModel = resolveThreadModelRef(project, input.model, input.tier);
        const modelLabel = formatModelRefValue(parsedModel);
        const now = nowMs();
        const hasPendingDeps =
          cleanedDeps.length > 0 &&
          !areDependenciesSatisfied({ id: threadID, dependsOn: cleanedDeps }, existingThreads);
        const maxConcurrent =
          project.maxConcurrentThreads !== undefined &&
          Number.isFinite(project.maxConcurrentThreads) &&
          project.maxConcurrentThreads > 0
            ? Math.floor(project.maxConcurrentThreads)
            : undefined;
        const reachedMaxConcurrency =
          maxConcurrent !== undefined &&
          countActiveWorkingThreads(existingThreads, now) >= maxConcurrent;

        const sharedFields = {
          id: threadID,
          projectID: project.id,
          title: input.title.trim(),
          goal: input.prompt.trim(),
          directory: project.directory,
          ...(input.isolate ? { isolate: true } : {}),
          ...(cleanedDeps.length > 0 ? { dependsOn: cleanedDeps } : {}),
          ...(modelLabel ? { model: modelLabel } : {}),
          ...(input.tier ? { tier: input.tier } : {}),
          ...(input.launchedByMessageID ? { launchedByMessageID: input.launchedByMessageID } : {}),
        };

        if (project.paused || hasPendingDeps || reachedMaxConcurrency) {
          const queuedThread: ThreadRecord = {
            ...sharedFields,
            sessionID: "",
            status: "queued",
            subtitle: project.paused
              ? "Proyecto en pausa"
              : hasPendingDeps
                ? "Esperando dependencias..."
                : "En cola...",
            ...(requestedBranch ? { branch: requestedBranch } : {}),
            createdAt: now,
            updatedAt: now,
          };
          await store.saveThread(queuedThread);
          await store.mutateProject(project.id, (current) => ({ ...current, updatedAt: now }));
          return { kind: "queued", project, thread: queuedThread };
        }

        const isolated: { readonly worktreeDirectory?: string; readonly branch?: string } =
          input.isolate
            ? await maybeCreateIsolatedWorktree(project.directory, input.title, requestedBranch)
            : { worktreeDirectory: undefined, branch: requestedBranch };
        const startedAt = nowMs();
        let thread: ThreadRecord;
        try {
          const workerSession = await createWorkerSession(
            project.id,
            input.title.trim(),
            parsedModel,
            project.directory,
            isolated.worktreeDirectory,
          );
          thread = {
            ...sharedFields,
            sessionID: workerSession.id,
            status: "working",
            subtitle: "Iniciando tarea",
            ...(isolated.worktreeDirectory ? { worktreeDirectory: isolated.worktreeDirectory } : {}),
            ...(isolated.branch ? { branch: isolated.branch } : {}),
            createdAt: startedAt,
            updatedAt: startedAt,
          };
          await store.saveThread(thread);
        } catch (error) {
          if (isolated.worktreeDirectory) {
            const removed = await removeCleanGitWorktree(project.directory, isolated.worktreeDirectory);
            if (!removed) {
              const reason = error instanceof Error ? error.message : String(error);
              const preserved: ThreadRecord = {
                ...sharedFields,
                sessionID: "",
                status: "waiting_on_you",
                subtitle: "Error al iniciar tarea",
                waitingReason: `Error al iniciar el hilo: ${reason}`,
                worktreeDirectory: isolated.worktreeDirectory,
                ...(isolated.branch ? { branch: isolated.branch } : {}),
                createdAt: startedAt,
                updatedAt: startedAt,
              };
              try {
                await store.saveThread(preserved);
              } catch {
                /* The store failure that triggered cleanup may persist. */
              }
            }
          }
          throw error;
        }
        state.markTurnStarted(thread.id, startedAt);
        await store.mutateProject(project.id, (current) => ({ ...current, updatedAt: startedAt }));
        const fanInContext =
          cleanedDeps.length > 0 ? buildFanInContext(thread, existingThreads, project.artifacts) : "";
        return { kind: "working", project, thread, fanInContext };
      },
    );

    if (!scheduled) return undefined;
    if (scheduled.kind === "queued") {
      await deps.syncCoordinatorContext(scheduled.project.id);
      await deps.emitChange(scheduled.project.id, "thread_queued", scheduled.thread.id, scheduled.thread);
      return scheduled.thread;
    }

    let activeThread = scheduled.thread;
    await deps.syncWorkerContext(scheduled.project, activeThread);
    await deps.syncCoordinatorContext(scheduled.project.id);
    const initialPrompt = scheduled.fanInContext
      ? `${scheduled.fanInContext}\n\n${activeThread.goal}`
      : activeThread.goal;
    try {
      activeThread = await promptWithSessionRecovery(activeThread, initialPrompt, scheduled.project);
    } catch {
      const failed = await markThreadWaitingError(
        activeThread.id,
        "Error al iniciar el hilo",
        "Error al iniciar tarea",
      );
      if (failed) {
        activeThread = failed;
        await deps.syncCoordinatorContext(scheduled.project.id);
        await deps.emitChange(scheduled.project.id, "thread_failed", failed.id, failed);
        await drainProjectQueue(scheduled.project.id);
      }
      return activeThread;
    }
    await deps.emitChange(scheduled.project.id, "thread_spawned", activeThread.id, activeThread);
    return activeThread;
  };

  const deliverMessageToThread = async (
    threadID: string,
    message: string,
    workingSubtitle: string,
  ): Promise<ThreadRecord | undefined> => {
    const existingThread = await store.getThread(threadID);
    if (!existingThread) return undefined;
    const project = await store.getProject(existingThread.projectID);
    if (project?.archived === true) return undefined;
    if (project?.paused === true) throw new Error(PROJECT_PAUSED_ERROR);
    const prepared = await prepareIsolatedWorktree(existingThread, project);
    const now = nowMs();
    const updated = await store.mutateThread(threadID, (current) => ({
      ...current,
      ...(prepared.worktreeDirectory !== undefined
        ? { worktreeDirectory: prepared.worktreeDirectory }
        : {}),
      ...(prepared.branch !== undefined ? { branch: prepared.branch } : {}),
      status: "working",
      subtitle: workingSubtitle,
      waitingReason: undefined,
      snoozedUntil: undefined,
      snoozeNote: undefined,
      rateLimitedUntil: undefined,
      verifyAttempts: undefined,
      updatedAt: now,
    }));
    if (!updated) return undefined;
    state.markTurnStarted(updated.id, now);
    try {
      const activeThread = await promptWithSessionRecovery(updated, message, project);
      await deps.syncCoordinatorContext(activeThread.projectID);
      await deps.emitChange(activeThread.projectID, "thread_messaged", activeThread.id, activeThread);
      return activeThread;
    } catch (error) {
      const failed = await markThreadWaitingError(
        updated.id,
        "Error al enviar mensaje al hilo",
        "Error al entregar mensaje",
      );
      if (failed) {
        await deps.syncCoordinatorContext(failed.projectID);
        await deps.emitChange(failed.projectID, "thread_failed", failed.id, failed);
        await drainProjectQueue(failed.projectID);
      }
      throw error;
    }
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
    const statusSet =
      statusesRequested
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
      if (threads.some((t) => t.collisions?.some((c) => idSet.has(c.otherThreadID)))) {
        await clearCollisionsWithThread(project.id, ids);
      }
      await deps.syncCoordinatorContext(project.id);
      await deps.emitChange(project.id, eventReason);
      await drainProjectQueue(project.id);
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
          worktreeDirectory: removedWorktree ? undefined : current.worktreeDirectory,
          updatedAt: nowMs(),
        };
      },
    );
    for (const updated of resolved) resolvedIDs.push(updated.id);
    if (resolvedIDs.length > 0) await finishCleanup(resolvedIDs, "threads_cleaned");
    return resultWithDirty(resolvedIDs.length, resolvedIDs, []);
  };

  const snoozeThread = async (input: {
    threadID: string;
    durationMinutes: number;
    note?: string;
  }): Promise<ThreadRecord | undefined> => {
    const existing = await store.getThread(input.threadID);
    if (!existing) return undefined;
    if (existing.status === "working" && existing.sessionID) {
      try {
        await ctx.session.interrupt({ sessionID: existing.sessionID, resume: false });
      } catch {
        /* Session may already be gone; snooze state still applies. */
      }
    }
    const now = nowMs();
    const note = input.note?.trim() || undefined;
    const subtitle = note
      ? `Pospuesto: ${note}`.slice(0, 120)
      : `Pospuesto (${Math.round(input.durationMinutes)}m)`;
    const updated = await store.mutateThread(input.threadID, (current) => ({
      ...current,
      status: "snoozed",
      snoozedUntil: now + input.durationMinutes * 60 * 1000,
      snoozeNote: note,
      waitingReason: undefined,
      subtitle,
      updatedAt: now,
    }));
    if (!updated) return undefined;
    await afterThreadStopped(updated, "thread_snoozed");
    return updated;
  };

  const unsnoozeThread = async (threadID: string): Promise<ThreadRecord | undefined> => {
    const updated = await store.mutateThread(threadID, (current) => {
      const wasSnoozed = current.status === "snoozed";
      return {
        ...current,
        status: wasSnoozed ? "idle" : current.status,
        subtitle: wasSnoozed ? "Recordatorio cancelado" : current.subtitle,
        snoozedUntil: undefined,
        snoozeNote: undefined,
        waitingReason: wasSnoozed ? undefined : current.waitingReason,
        updatedAt: nowMs(),
      };
    });
    if (!updated) return undefined;
    await deps.syncCoordinatorContext(updated.projectID);
    await deps.emitChange(updated.projectID, "thread_unsnoozed", updated.id, updated);
    await drainProjectQueue(updated.projectID);
    return updated;
  };

  return {
    spawnThread,
    deliverMessageToThread,
    cleanupThreads,
    snoozeThread,
    unsnoozeThread,
    clearCollisionsWithThread,
    afterThreadStopped,
    drainProjectQueue,
    promptWithSessionRecovery,
    markThreadWaitingError,
  };
}

export type ThreadRuntime = ReturnType<typeof createThreadRuntime>;
