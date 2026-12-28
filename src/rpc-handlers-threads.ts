import crypto from "node:crypto";
import { hasDependencyCycle } from "./fsm.ts";
import { buildPendingFormInfo } from "./forms.ts";
import {
  parseFormAnswer,
  parsePermissionDecision,
  type ProjectsRpcContext,
  type ProjectsRpcDeps,
} from "./rpc-handlers-deps.ts";
import {
  createGitWorktree,
  formatModelRef,
  parseModelRef,
  parseModelTier,
  parseThreadStatus,
  prop,
  readBool,
  readNumber,
  readString,
  readStringArray,
  removeCleanGitWorktree,
  slugify,
} from "./server-helpers.ts";
import { buildActiveStep, extractTimelineAndTodos } from "./server-timeline.ts";
import { isProjectPausedError, PROJECT_PAUSED_ERROR } from "./errors.ts";
import type { PendingFormInfo, PendingPermissionInfo, ThreadRecord } from "./types.ts";

export function createThreadRpcHandlers(deps: ProjectsRpcDeps) {
  const { store, nowMs } = deps;
  const threadLocks = new Map<string, Promise<void>>();
  const withThreadLock = async <T>(threadID: string, fn: () => Promise<T>): Promise<T> => {
    const previous = threadLocks.get(threadID) ?? Promise.resolve();
    let release: (() => void) | undefined;
    const tail = previous.then(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    threadLocks.set(threadID, tail);
    await previous;
    try {
      return await fn();
    } finally {
      if (threadLocks.get(threadID) === tail) threadLocks.delete(threadID);
      release?.();
    }
  };
  return {
    spawnThread: async (rawInput: unknown, context: ProjectsRpcContext<"spawnThread">) => {
      const projectID = readString(rawInput, "projectID") ?? "";
      const title = readString(rawInput, "title") ?? "";
      const prompt = readString(rawInput, "prompt") ?? "";
      const thread = await deps.spawnThread({
        projectID,
        title,
        prompt,
        isolate: readBool(rawInput, "isolate"),
        branch: readString(rawInput, "branch"),
        model: readString(rawInput, "model"),
        tier: parseModelTier(readString(rawInput, "tier")),
        dependsOn: readStringArray(rawInput, "dependsOn"),
      });
      if (!thread) {
        return context.error("not_found", "Project not found", { projectID });
      }
      return { thread: { ...thread } };
    },
    sendToThread: async (rawInput: unknown, context: ProjectsRpcContext<"sendToThread">) => {
      const threadID = readString(rawInput, "threadID") ?? "";
      const message = readString(rawInput, "message") ?? "";
      let updated;
      try {
        updated = await deps.deliverMessageToThread(threadID, message, "Recibiendo mensaje");
      } catch (error) {
        if (isProjectPausedError(error)) {
          return context.error("unavailable", PROJECT_PAUSED_ERROR, { reason: "project_paused" });
        }
        throw error;
      }
      if (!updated) {
        return context.error("not_found", "Thread not found", { threadID });
      }
      return { thread: { ...updated } };
    },
    stopThread: async (rawInput: unknown, context: ProjectsRpcContext<"stopThread">) => {
      const threadID = readString(rawInput, "threadID") ?? "";
      const thread = await store.getThread(threadID);
      if (!thread) {
        return context.error("not_found", "Thread not found", { threadID });
      }
      let interrupted = false;
      if (thread.sessionID) {
        try {
          const res = await deps.session.interrupt({ sessionID: thread.sessionID, resume: false });
          interrupted = res.interrupted;
        } catch {
          // Session may no longer exist; still mark thread idle cleanly.
        }
      }
      const updated = await store.mutateThread(threadID, (current) => ({
        ...current,
        status: "idle",
        subtitle: "Detenido",
        waitingReason: undefined,
        snoozedUntil: undefined,
        snoozeNote: undefined,
        rateLimitedUntil: undefined,
        updatedAt: nowMs(),
      }));
      if (updated) {
        await deps.clearCollisionsWithThread(updated.projectID, [updated.id]);
        await deps.syncCoordinatorContext(updated.projectID);
        await deps.emitChange(updated.projectID, "thread_stopped", updated.id, updated);
        await deps.drainProjectQueue(updated.projectID);
      }
      return { interrupted };
    },
    setThreadStatus: async (rawInput: unknown, context: ProjectsRpcContext<"setThreadStatus">) => {
      const threadID = readString(rawInput, "threadID") ?? "";
      const requestedStatus = parseThreadStatus(readString(rawInput, "status"));
      const subtitle = readString(rawInput, "subtitle");
      const updated = await store.mutateThread(threadID, (current) => {
        const status = requestedStatus ?? current.status;
        return {
          ...current,
          status,
          subtitle: subtitle?.trim() || current.subtitle,
          waitingReason: status === "waiting_on_you" ? current.waitingReason : undefined,
          ...(status !== "snoozed" ? { snoozedUntil: undefined, snoozeNote: undefined } : {}),
          ...(status !== "working" ? { rateLimitedUntil: undefined } : {}),
          updatedAt: nowMs(),
        };
      });
      if (!updated) {
        return context.error("not_found", "Thread not found", { threadID });
      }
      if (updated.status === "working") {
        deps.setStepStartedAt(updated.id, updated.updatedAt);
      } else {
        await deps.clearCollisionsWithThread(updated.projectID, [updated.id]);
      }
      await deps.syncCoordinatorContext(updated.projectID);
      await deps.emitChange(updated.projectID, "thread_status_changed", updated.id, updated);
      if (updated.status !== "working") {
        await deps.drainProjectQueue(updated.projectID);
      }
      return { thread: { ...updated } };
    },
    setThreadModel: async (rawInput: unknown, context: ProjectsRpcContext<"setThreadModel">) => {
      const threadID = readString(rawInput, "threadID") ?? "";
      const rawModel = readString(rawInput, "model") ?? "";
      const thread = await store.getThread(threadID);
      if (!thread) {
        return context.error("not_found", "Thread not found", { threadID });
      }

      const trimmed = rawModel.trim();
      if (!trimmed) {
        const cleared = await store.mutateThread(thread.id, (current) => ({
          ...current,
          model: undefined,
          updatedAt: nowMs(),
        }));
        if (!cleared) {
          return context.error("not_found", "Thread not found", { threadID });
        }
        await deps.syncCoordinatorContext(cleared.projectID);
        await deps.emitChange(cleared.projectID, "thread_model_changed", cleared.id, cleared);
        return { thread: { ...cleared }, model: null };
      }

      const parsed = parseModelRef(trimmed);
      if (!parsed) {
        return context.error(
          "invalid_input",
          "Invalid model reference; expected providerID/modelID or providerID/modelID#variant",
          { reason: "invalid_model_ref" },
        );
      }

      const canonicalModel = formatModelRef(parsed) ?? trimmed;
      if (thread.sessionID) {
        try {
          await deps.session.switchModel({ sessionID: thread.sessionID, model: parsed });
        } catch {
          // Persist model selection on the thread even if session switch fails.
        }
      }

      const updated = await store.mutateThread(thread.id, (current) => ({
        ...current,
        model: canonicalModel,
        updatedAt: nowMs(),
      }));
      if (!updated) {
        return context.error("not_found", "Thread not found", { threadID });
      }
      await deps.syncCoordinatorContext(updated.projectID);
      await deps.emitChange(updated.projectID, "thread_model_changed", updated.id, updated);
      return { thread: { ...updated }, model: canonicalModel };
    },
    getThreadTimeline: async (rawInput: unknown, context: ProjectsRpcContext<"getThreadTimeline">) => {
      const threadID = readString(rawInput, "threadID") ?? "";
      const thread = await store.getThread(threadID);
      if (!thread) {
        return context.error("not_found", "Thread not found", { threadID });
      }

      const rawLimit = readNumber(rawInput, "limit");
      const safeRawLimit = rawLimit !== undefined && Number.isFinite(rawLimit) ? rawLimit : 20;
      const limit = Math.max(1, Math.min(100, Math.floor(safeRawLimit)));

      let sessionInfo =
        thread.sessionID
          ? await deps.session.get({ sessionID: thread.sessionID }).catch(() => undefined)
          : undefined;
      const sessionMissing = sessionInfo === undefined;
      if (sessionMissing) {
        return {
          thread: { ...thread },
          messages: [],
          todos: [],
          activeStep: null,
          pendingPermissions: [],
          pendingForms: [],
          model: thread.model ?? null,
          sessionMissing: true,
        };
      }

      const [contextMessages, permissionList, formList] = await Promise.all([
        deps.session.context({ sessionID: thread.sessionID }).catch(() => []),
        deps.permission.list({ sessionID: thread.sessionID }).catch(() => []),
        deps.session.form.list({ sessionID: thread.sessionID }).catch(() => []),
      ]);

      const extracted = extractTimelineAndTodos(contextMessages);
      const pendingPermissions: PendingPermissionInfo[] = permissionList.map((req) => ({
        requestID: req.id,
        action: req.action,
        resources: [...req.resources],
        ...(req.message !== undefined ? { message: req.message } : {}),
      }));
      const pendingForms: PendingFormInfo[] = await Promise.all(
        formList.map(async (form) => {
          const inlineFields = prop(form, "fields");
          if (Array.isArray(inlineFields) && inlineFields.length > 0) {
            return buildPendingFormInfo(form.id, form.title, inlineFields);
          }
          try {
            const detail = await deps.session.form.get({
              sessionID: thread.sessionID,
              formID: form.id,
            });
            return buildPendingFormInfo(form.id, form.title, prop(detail, "fields"));
          } catch {
            return { formID: form.id, title: form.title };
          }
        }),
      );
      const activeStep = buildActiveStep(thread, deps.getStepStartedAt(thread.id));
      const model =
        formatModelRef(sessionInfo?.model) ?? extracted.latestModel ?? thread.model ?? null;

      return {
        thread: { ...thread },
        messages: extracted.messages.slice(-limit).map((item) => ({ ...item })),
        todos: extracted.todos.map((item) => ({ ...item })),
        activeStep: activeStep ? { ...activeStep } : null,
        pendingPermissions: pendingPermissions.map((item) => ({ ...item })),
        pendingForms: pendingForms.map((item) => ({ ...item })),
        model,
        sessionMissing: false,
      };
    },
    replyPermission: async (rawInput: unknown, context: ProjectsRpcContext<"replyPermission">) => {
      const threadID = readString(rawInput, "threadID") ?? "";
      const requestID = readString(rawInput, "requestID") ?? "";
      const decision = parsePermissionDecision(readString(rawInput, "decision"));
      const message = readString(rawInput, "message");
      if (!requestID.trim() || !decision) {
        return context.error("invalid_input", "requestID and valid decision are required", {
          reason: "invalid_permission_reply",
        });
      }
      const thread = await store.getThread(threadID);
      if (!thread) return context.error("not_found", "Thread not found", { threadID });
      const project = await store.getProject(thread.projectID);
      if (project?.paused === true) {
        return context.error("invalid_input", PROJECT_PAUSED_ERROR, { reason: "project_paused" });
      }

      try {
        await deps.permission.reply({
          sessionID: thread.sessionID,
          requestID,
          decision,
          ...(message !== undefined ? { message } : {}),
        });
      } catch {
        return { replied: false };
      }

      if ((await store.getProject(thread.projectID))?.paused === true) {
        return { replied: true };
      }

      const now = nowMs();
      const updated = await store.mutateThread(thread.id, (current) => {
        if (current.status !== "waiting_on_you") return undefined;
        return {
          ...current,
          status: "working",
          waitingReason: undefined,
          subtitle: "Permiso respondido",
          updatedAt: now,
        };
      });
      if (updated) {
        deps.markTurnStarted(updated.id, now);
        await deps.syncCoordinatorContext(updated.projectID);
        await deps.emitChange(updated.projectID, "permission_replied", updated.id, updated);
      }
      return { replied: true };
    },
    replyForm: async (rawInput: unknown, context: ProjectsRpcContext<"replyForm">) => {
      const threadID = readString(rawInput, "threadID") ?? "";
      const formID = readString(rawInput, "formID") ?? "";
      const rawAnswer = prop(rawInput, "answer");
      if (!formID.trim()) {
        return context.error("invalid_input", "formID is required", { reason: "empty_form_id" });
      }
      const thread = await store.getThread(threadID);
      if (!thread) return context.error("not_found", "Thread not found", { threadID });
      const project = await store.getProject(thread.projectID);
      if (project?.paused === true) {
        return context.error("invalid_input", PROJECT_PAUSED_ERROR, { reason: "project_paused" });
      }

      let answer = parseFormAnswer(rawAnswer);
      if (!answer && typeof rawAnswer === "string") {
        try {
          const detail = await deps.session.form.get({ sessionID: thread.sessionID, formID });
          const firstField = detail.fields[0];
          if (firstField) answer = { [firstField.key]: rawAnswer };
        } catch {
          return { replied: false };
        }
      }
      if (!answer) {
        return context.error("invalid_input", "answer must be a valid form answer object", {
          reason: "invalid_answer",
        });
      }

      try {
        await deps.session.form.reply({ sessionID: thread.sessionID, formID, answer });
      } catch {
        return { replied: false };
      }

      if ((await store.getProject(thread.projectID))?.paused === true) {
        return { replied: true };
      }

      const now = nowMs();
      const updated = await store.mutateThread(thread.id, (current) => {
        if (current.status !== "waiting_on_you") return undefined;
        return {
          ...current,
          status: "working",
          waitingReason: undefined,
          subtitle: "Formulario respondido",
          updatedAt: now,
        };
      });
      if (updated) {
        deps.markTurnStarted(updated.id, now);
        await deps.syncCoordinatorContext(updated.projectID);
        await deps.emitChange(updated.projectID, "form_replied", updated.id, updated);
      }
      return { replied: true };
    },
    cleanupThreads: async (rawInput: unknown, context: ProjectsRpcContext<"cleanupThreads">) => {
      const projectID = readString(rawInput, "projectID") ?? "";
      const rawMode = readString(rawInput, "mode");
      const threadIDs = readStringArray(rawInput, "threadIDs");
      const result = await deps.cleanupThreads({
        projectID,
        statuses: readStringArray(rawInput, "statuses"),
        ...(threadIDs !== undefined ? { threadIDs } : {}),
        mode: rawMode === "delete" ? "delete" : "resolve",
        olderThanHours: readNumber(rawInput, "olderThanHours"),
        removeSessions: readBool(rawInput, "removeSessions"),
      });
      if (!result) return context.error("not_found", "Project not found", { projectID });
      return result;
    },
    snoozeThread: async (rawInput: unknown, context: ProjectsRpcContext<"snoozeThread">) => {
      const threadID = readString(rawInput, "threadID") ?? "";
      const durationMinutes = readNumber(rawInput, "durationMinutes");
      const note = readString(rawInput, "note");
      if (durationMinutes === undefined || !Number.isFinite(durationMinutes) || durationMinutes <= 0) {
        return context.error("invalid_input", "durationMinutes must be a positive number", {
          reason: "invalid_duration",
        });
      }
      const updated = await deps.snoozeThread({ threadID, durationMinutes, note });
      if (!updated) return context.error("not_found", "Thread not found", { threadID });
      return { thread: { ...updated } };
    },
    unsnoozeThread: async (rawInput: unknown, context: ProjectsRpcContext<"unsnoozeThread">) => {
      const threadID = readString(rawInput, "threadID") ?? "";
      const updated = await deps.unsnoozeThread(threadID);
      if (!updated) return context.error("not_found", "Thread not found", { threadID });
      return { thread: { ...updated } };
    },
    resolveCollision: async (rawInput: unknown, context: ProjectsRpcContext<"resolveCollision">) => {
      const threadID = readString(rawInput, "threadID")?.trim() ?? "";
      const action = readString(rawInput, "action")?.trim();
      const otherThreadID = readString(rawInput, "otherThreadID")?.trim() || undefined;
      const thread = await store.getThread(threadID);
      if (!thread) return context.error("not_found", "Thread not found", { threadID });
      if (action !== "wait" && action !== "isolate" && action !== "dismiss") {
        return context.error("invalid_input", "action must be wait, isolate, or dismiss", {
          reason: "invalid_action",
        });
      }

      if (action === "dismiss") {
        const updated = await store.mutateThread(thread.id, (current) => {
          const remaining = otherThreadID
            ? (current.collisions ?? []).filter((item) => item.otherThreadID !== otherThreadID)
            : [];
          return {
            ...current,
            collisions: remaining.length > 0 ? remaining : undefined,
            updatedAt: nowMs(),
          };
        });
        if (!updated) return context.error("not_found", "Thread not found", { threadID });
        await deps.syncCoordinatorContext(updated.projectID);
        await deps.emitChange(updated.projectID, "collision_resolved", updated.id, updated);
        return { thread: { ...updated } };
      }

      if (action === "wait") {
        const depID = otherThreadID ?? thread.collisions?.[0]?.otherThreadID;
        if (!depID) {
          return context.error(
            "invalid_input",
            "otherThreadID is required for wait action when thread has no active collision",
            { reason: "missing_other_thread" },
          );
        }
        if (depID === thread.id) {
          return context.error("invalid_input", "Thread cannot wait on itself", {
            reason: "self_dependency",
          });
        }
        const projectThreads = await store.listThreads(thread.projectID);
        if (hasDependencyCycle(projectThreads, thread.id, [...(thread.dependsOn ?? []), depID])) {
          return context.error(
            "invalid_input",
            "Adding this dependency would create a dependency cycle",
            { reason: "dependency_cycle" },
          );
        }
        if (thread.sessionID) {
          try {
            await deps.session.interrupt({ sessionID: thread.sessionID, resume: false });
          } catch {
            // Session may not be active or may be missing.
          }
        }
        const updated = await store.mutateThread(thread.id, (current) => {
          const nextDeps = new Set<string>(current.dependsOn ?? []);
          nextDeps.add(depID);
          const remaining = (current.collisions ?? []).filter(
            (item) => item.otherThreadID !== depID,
          );
          return {
            ...current,
            status: "queued",
            subtitle: "Esperando fin de hilo en colisión",
            waitingReason: undefined,
            rateLimitedUntil: undefined,
            dependsOn: [...nextDeps],
            collisions: remaining.length > 0 ? remaining : undefined,
            updatedAt: nowMs(),
          };
        });
        if (!updated) return context.error("not_found", "Thread not found", { threadID });
        await deps.clearCollisionsWithThread(updated.projectID, [updated.id]);
        await deps.syncCoordinatorContext(updated.projectID);
        await deps.emitChange(updated.projectID, "collision_resolved", updated.id, updated);
        await deps.drainProjectQueue(updated.projectID);
        const latest = (await store.getThread(updated.id)) ?? updated;
        return { thread: { ...latest } };
      }

      return withThreadLock(thread.id, async () => {
        const currentThread = await store.getThread(thread.id);
        if (!currentThread) return context.error("not_found", "Thread not found", { threadID });
        if (currentThread.worktreeDirectory) {
          return { thread: { ...currentThread } };
        }
        const project = await store.getProject(currentThread.projectID);
        const repoDir = project?.directory ?? currentThread.directory;
        const worktreeName = `${slugify(currentThread.title)}-${crypto.randomBytes(2).toString("hex")}`;
        const worktreeBranch = currentThread.branch?.trim() || `thread/${worktreeName}`;
        let worktreeDirectory: string;
        try {
          worktreeDirectory = await createGitWorktree(repoDir, worktreeName, worktreeBranch);
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          return context.error("invalid_input", `Failed to create git worktree: ${reason}`, {
            reason: "worktree_create_failed",
          });
        }

        if (currentThread.sessionID && deps.session.move) {
          try {
            await deps.session.move({
              sessionID: currentThread.sessionID,
              directory: worktreeDirectory,
            });
          } catch (error) {
            await removeCleanGitWorktree(repoDir, worktreeDirectory);
            const reason = error instanceof Error ? error.message : String(error);
            return context.error("invalid_input", `Failed to move session to worktree: ${reason}`, {
              reason: "worktree_move_failed",
            });
          }
        }

        let updated: ThreadRecord | undefined;
        try {
          updated = await store.mutateThread(currentThread.id, (current) => ({
            ...current,
            worktreeDirectory,
            branch: worktreeBranch,
            isolate: true,
            collisions: undefined,
            subtitle: "Aislado en worktree",
            updatedAt: nowMs(),
          }));
        } catch (error) {
          await removeCleanGitWorktree(repoDir, worktreeDirectory);
          if (currentThread.sessionID && deps.session.move) {
            try {
              await deps.session.move({
                sessionID: currentThread.sessionID,
                directory: currentThread.directory,
              });
            } catch {
              /* Best-effort rollback of the session location. */
            }
          }
          const reason = error instanceof Error ? error.message : String(error);
          return context.error("invalid_input", `Failed to persist worktree: ${reason}`, {
            reason: "worktree_persist_failed",
          });
        }
        if (!updated) {
          await removeCleanGitWorktree(repoDir, worktreeDirectory);
          if (currentThread.sessionID && deps.session.move) {
            try {
              await deps.session.move({
                sessionID: currentThread.sessionID,
                directory: currentThread.directory,
              });
            } catch {
              /* Best-effort rollback of the session location. */
            }
          }
          return context.error("not_found", "Thread not found", { threadID });
        }

        if (updated.sessionID) {
          if (project) await deps.syncWorkerContext(project, updated);
          try {
            await deps.session.synthetic({
              sessionID: updated.sessionID,
              description: "Worktree aislado",
              text: `Este hilo se ha aislado en un nuevo git worktree para resolver una colisión de archivos:\n- Directorio: ${worktreeDirectory}\n- Rama: ${worktreeBranch}\nContinúa tus ediciones dentro de ese directorio.`,
              delivery: "queue",
              resume: false,
            });
          } catch {
            // Ignore if session cannot receive synthetic notice.
          }
        }

        await deps.clearCollisionsWithThread(updated.projectID, [updated.id]);
        await deps.syncCoordinatorContext(updated.projectID);
        await deps.emitChange(updated.projectID, "collision_resolved", updated.id, updated);
        return { thread: { ...updated } };
      });
    },
  };
}

export type ThreadRpcHandlers = ReturnType<typeof createThreadRpcHandlers>;
