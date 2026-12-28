import type { Plugin } from "@opencode/plugin";
import { buildArchivedWorkingThreadPatch } from "./lifecycle.ts";
import {
  belongsToProject,
  modelSelectionToRef,
  parseAutomationTrigger,
  projectLocation,
  toProjectAutomationInfo,
} from "./plugin-helpers.ts";
import { COORDINATOR_AGENT_ID } from "./prompts.ts";
import { removeCleanGitWorktree } from "./server-helpers.ts";
import type { ProjectStore } from "./store.ts";
import type { ProjectRecord, ProjectSnapshot, SuspendedAutomation } from "./types.ts";
import type { ProjectsPluginContext } from "./index.ts";

type AutomationApi = Pick<Plugin.Context["experimental"]["automation"], "create" | "list" | "delete">;

export interface LifecycleRuntimeDeps {
  readonly ctx: ProjectsPluginContext;
  readonly store: ProjectStore;
  readonly nowMs: () => number;
  readonly emitChange: (
    projectID: string,
    reason: string,
    threadID?: string,
    threadPatch?: Record<string, unknown>,
  ) => Promise<void>;
  readonly syncCoordinatorContext: (projectID: string) => Promise<void>;
  readonly drainProjectQueue: (projectID: string) => Promise<unknown>;
  readonly automation?: AutomationApi;
}

export function createLifecycleRuntime(deps: LifecycleRuntimeDeps) {
  const { ctx, store, nowMs } = deps;

  const suspendProjectAutomations = async (project: ProjectRecord): Promise<SuspendedAutomation[]> => {
    const api = deps.automation;
    if (!api) return [];
    try {
      const all = await api.list({ directory: project.directory });
      const mine = all.filter((item) => belongsToProject(item, project));
      const suspended: SuspendedAutomation[] = [];
      for (const info of mine) {
        const summary = toProjectAutomationInfo(info, project.id);
        try {
          await api.delete({ automationID: info.id });
          suspended.push({
            name: summary.name,
            schedule: summary.schedule,
            prompt: summary.prompt,
          });
        } catch {
          /* Keep the automation if the host refuses to remove it. */
        }
      }
      return suspended;
    } catch {
      return [];
    }
  };

  const restoreProjectAutomations = async (
    project: ProjectRecord,
    items: readonly SuspendedAutomation[],
  ): Promise<SuspendedAutomation[]> => {
    const api = deps.automation;
    if (!api || items.length === 0) return [];
    const failed: SuspendedAutomation[] = [];
    for (const item of items) {
      try {
        await api.create({
          sessionID: project.coordinatorSessionID,
          directory: project.directory,
          name: item.name,
          trigger: parseAutomationTrigger(item.schedule),
          action: {
            type: "prompt",
            prompt: item.prompt,
            to: { session: project.coordinatorSessionID },
          },
          state: { source: "opencode-projects", projectID: project.id },
        });
      } catch {
        failed.push(item);
      }
    }
    return failed;
  };

  const rebindProjectAutomations = async (
    project: ProjectRecord,
    nextCoordinatorSessionID: string,
  ): Promise<void> => {
    const api = deps.automation;
    if (!api) return;
    try {
      const all = await api.list({ directory: project.directory });
      const mine = all.filter((item) => belongsToProject(item, project));
      for (const info of mine) {
        const summary = toProjectAutomationInfo(info, project.id);
        try {
          await api.create({
            sessionID: nextCoordinatorSessionID,
            directory: project.directory,
            name: summary.name,
            trigger: parseAutomationTrigger(summary.schedule),
            action: {
              type: "prompt",
              prompt: summary.prompt,
              to: { session: nextCoordinatorSessionID },
            },
            state: { source: "opencode-projects", projectID: project.id },
          });
        } catch {
          /* Keep the existing automation intact if creating the rebound copy fails. */
          continue;
        }
        try {
          await api.delete({ automationID: info.id });
        } catch {
          /* Ignore delete failure for the old automation after creating the new one. */
        }
      }
    } catch {
      /* Ignore automation listing failures. */
    }
  };

  const archiveProject = async (projectID: string): Promise<ProjectSnapshot | undefined> => {
    const project = await store.getProject(projectID);
    if (!project) return undefined;
    if (project.archived === true) return store.getSnapshot(projectID);
    const now = nowMs();
    const threads = await store.listThreads(projectID);
    const workingIDs: string[] = [];
    for (const thread of threads) {
      if (buildArchivedWorkingThreadPatch(thread, now) === undefined) continue;
      if (thread.sessionID) {
        try {
          await ctx.session.interrupt({ sessionID: thread.sessionID, resume: false });
        } catch {
          /* Session may be gone; still resolve the thread cleanly. */
        }
      }
      workingIDs.push(thread.id);
    }
    await store.mutateThreads(workingIDs, (current) => buildArchivedWorkingThreadPatch(current, now));
    const suspended = await suspendProjectAutomations(project);
    const archived = await store.mutateProject(projectID, (current) => ({
      ...current,
      archived: true,
      archivedAt: now,
      ...(suspended.length > 0
        ? { suspendedAutomations: [...(current.suspendedAutomations ?? []), ...suspended] }
        : {}),
      updatedAt: now,
    }));
    if (!archived) return undefined;
    await deps.syncCoordinatorContext(projectID);
    await deps.emitChange(projectID, "project_archived");
    return store.getSnapshot(projectID);
  };

  const unarchiveProject = async (projectID: string): Promise<ProjectSnapshot | undefined> => {
    const project = await store.getProject(projectID);
    if (!project) return undefined;
    let toRestore: SuspendedAutomation[] = [];
    let mutated = false;
    const updated = await store.mutateProject(projectID, (current) => {
      toRestore = [];
      mutated = false;
      const stillPaused = current.paused === true;
      const hasPendingToRestore = !stillPaused && (current.suspendedAutomations?.length ?? 0) > 0;
      if (current.archived !== true && !hasPendingToRestore) return undefined;
      mutated = true;
      if (hasPendingToRestore) {
        toRestore = [...(current.suspendedAutomations ?? [])];
      }
      return {
        ...current,
        archived: undefined,
        archivedAt: undefined,
        ...(stillPaused ? {} : { suspendedAutomations: undefined }),
        updatedAt: nowMs(),
      };
    });
    if (!mutated || !updated) return store.getSnapshot(projectID);
    if (toRestore.length > 0) {
      const failed = await restoreProjectAutomations(updated, toRestore);
      if (failed.length > 0) {
        await store.mutateProject(projectID, (current) => ({
          ...current,
          suspendedAutomations: [...(current.suspendedAutomations ?? []), ...failed],
          updatedAt: nowMs(),
        }));
      }
    }
    await deps.syncCoordinatorContext(projectID);
    await deps.emitChange(projectID, "project_unarchived");
    return store.getSnapshot(projectID);
  };

  const restartCoordinator = async (projectID: string): Promise<ProjectSnapshot | undefined> => {
    const project = await store.getProject(projectID);
    if (!project) return undefined;
    const coordinator = await ctx.session.create({
      title: project.name.trim() || project.name,
      agent: COORDINATOR_AGENT_ID,
      ...projectLocation({ directory: project.directory }),
      metadata: { source: "opencode-projects", role: "coordinator" },
    });
    const modelRef = modelSelectionToRef(project.coordinatorModel);
    if (modelRef) {
      try {
        await ctx.session.switchModel({ sessionID: coordinator.id, model: modelRef });
      } catch {
        /* Ignore if the new coordinator session cannot switch models yet. */
      }
    }
    await rebindProjectAutomations(project, coordinator.id);
    const updated = await store.mutateProject(projectID, (current) => ({
      ...current,
      coordinatorSessionID: coordinator.id,
      updatedAt: nowMs(),
    }));
    if (!updated) return undefined;
    await deps.syncCoordinatorContext(projectID);
    await deps.emitChange(projectID, "coordinator_restarted");
    return store.getSnapshot(projectID);
  };

  const pauseProject = async (projectID: string): Promise<ProjectSnapshot | undefined> => {
    const project = await store.getProject(projectID);
    if (!project) return undefined;
    const now = nowMs();
    const pausedProject = await store.mutateProject(projectID, (current) => ({
      ...current,
      paused: true,
      updatedAt: now,
    }));
    if (!pausedProject) return undefined;
    if (pausedProject.coordinatorSessionID) {
      try {
        await ctx.session.interrupt({ sessionID: pausedProject.coordinatorSessionID, resume: false });
      } catch {
        /* Coordinator session may be gone or idle; continue pausing cleanly. */
      }
    }
    const threads = await store.listThreads(projectID);
    const workingIDs: string[] = [];
    for (const thread of threads) {
      if (thread.status !== "working") continue;
      if (thread.sessionID) {
        try {
          await ctx.session.interrupt({ sessionID: thread.sessionID, resume: false });
        } catch {
          // Do not mark the thread idle if the running session could not be interrupted.
          continue;
        }
      }
      workingIDs.push(thread.id);
    }
    if (workingIDs.length > 0) {
      await store.mutateThreads(workingIDs, (current) =>
        current.status !== "working"
          ? undefined
          : {
              ...current,
              status: "idle",
              subtitle: "En pausa",
              waitingReason: undefined,
              rateLimitedUntil: undefined,
              collisions: undefined,
              updatedAt: now,
            },
      );
      const finishedSet = new Set(workingIDs);
      const latestThreads = await store.listThreads(projectID);
      const siblingIDs = latestThreads
        .filter(
          (thread) =>
            !finishedSet.has(thread.id) &&
            thread.collisions?.some((item) => finishedSet.has(item.otherThreadID)),
        )
        .map((thread) => thread.id);
      if (siblingIDs.length > 0) {
        const cleared = await store.mutateThreads(siblingIDs, (current) => {
          const existing = current.collisions ?? [];
          const remaining = existing.filter((item) => !finishedSet.has(item.otherThreadID));
          return remaining.length === existing.length
            ? undefined
            : {
                ...current,
                collisions: remaining.length > 0 ? remaining : undefined,
                updatedAt: now,
              };
        });
        for (const sibling of cleared) {
          await deps.emitChange(projectID, "collisions_cleared", sibling.id, { ...sibling });
        }
      }
    }
    const suspended = await suspendProjectAutomations(pausedProject);
    if (suspended.length > 0) {
      const withSuspended = await store.mutateProject(projectID, (current) => ({
        ...current,
        suspendedAutomations: [...(current.suspendedAutomations ?? []), ...suspended],
        updatedAt: now,
      }));
      if (!withSuspended) return undefined;
    }
    await deps.syncCoordinatorContext(projectID);
    await deps.emitChange(projectID, "project_paused");
    return store.getSnapshot(projectID);
  };

  const resumeProject = async (projectID: string): Promise<ProjectSnapshot | undefined> => {
    const project = await store.getProject(projectID);
    if (!project) return undefined;
    let toRestore: SuspendedAutomation[] = [];
    let mutated = false;
    const updated = await store.mutateProject(projectID, (current) => {
      toRestore = [];
      mutated = false;
      const stillArchived = current.archived === true;
      const hasPendingToRestore = !stillArchived && (current.suspendedAutomations?.length ?? 0) > 0;
      if (current.paused !== true && !hasPendingToRestore) return undefined;
      mutated = true;
      if (hasPendingToRestore) {
        toRestore = [...(current.suspendedAutomations ?? [])];
      }
      return {
        ...current,
        paused: false,
        ...(stillArchived ? {} : { suspendedAutomations: undefined }),
        updatedAt: nowMs(),
      };
    });
    if (!mutated || !updated) return store.getSnapshot(projectID);
    if (toRestore.length > 0) {
      const failed = await restoreProjectAutomations(updated, toRestore);
      if (failed.length > 0) {
        await store.mutateProject(projectID, (current) => ({
          ...current,
          suspendedAutomations: [...(current.suspendedAutomations ?? []), ...failed],
          updatedAt: nowMs(),
        }));
      }
    }
    await deps.syncCoordinatorContext(projectID);
    await deps.emitChange(projectID, "project_resumed");
    if (updated.archived !== true) {
      await deps.drainProjectQueue(projectID);
    }
    return store.getSnapshot(projectID);
  };

  const deleteProject = async (projectID: string): Promise<{ readonly deleted: boolean }> => {
    const project = await store.getProject(projectID);
    if (!project) return { deleted: false };
    const threads = await store.listThreads(projectID);
    for (const thread of threads) {
      const shouldInterrupt =
        thread.status === "working" || thread.status === "waiting_on_you" || thread.status === "snoozed";
      if (thread.sessionID && shouldInterrupt) {
        try {
          await ctx.session.interrupt({ sessionID: thread.sessionID, resume: false });
        } catch {
          /* Session may be gone; proceed with removal. */
        }
      }
      if (thread.worktreeDirectory) {
        await removeCleanGitWorktree(thread.directory, thread.worktreeDirectory);
      }
    }
    await suspendProjectAutomations(project);
    await store.deleteProject(projectID);
    await deps.emitChange(projectID, "project_deleted");
    return { deleted: true };
  };

  return { archiveProject, unarchiveProject, restartCoordinator, pauseProject, resumeProject, deleteProject };
}

export type LifecycleRuntime = ReturnType<typeof createLifecycleRuntime>;
