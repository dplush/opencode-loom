import type { ProjectsPluginContext } from "./index.ts";
import { isSameDir } from "./server-helpers.ts";
import type { ProjectStore } from "./store.ts";

const ARCHIVE_MARK = "archivedByLoom";
const ORPHAN_MIN_AGE_MS = 10 * 60 * 1000;
const SWEEP_PAGE_SIZE = 100;
const SWEEP_MAX_PAGES = 20;

export interface SessionArchiverDeps {
  readonly session: ProjectsPluginContext["session"];
  readonly store: ProjectStore;
  readonly nowMs: () => number;
}

type SessionInfo = Awaited<ReturnType<ProjectsPluginContext["session"]["get"]>>;

function isWorkerSession(info: SessionInfo): boolean {
  return info.metadata?.source === "opencode-projects" && info.metadata.role === "worker";
}

/**
 * Thread sessions live inside their project, so they stay out of the host's session list.
 * Archiving is only a flag there: an archived session still runs, takes prompts and opens.
 */
export function createSessionArchiver(deps: SessionArchiverDeps) {
  const { session, store, nowMs } = deps;
  const hidden = new Set<string>();

  const hide = async (sessionID: string): Promise<void> => {
    if (!sessionID || hidden.has(sessionID)) return;
    hidden.add(sessionID);
    try {
      const info = await session.get({ sessionID });
      // The mark on a visible session means the user brought it back on purpose.
      if (info.time.archived !== undefined || info.metadata?.[ARCHIVE_MARK] === true) return;
      await session.update({
        sessionID,
        archived: true,
        metadata: { ...(info.metadata ?? {}), [ARCHIVE_MARK]: true },
      });
    } catch {
      hidden.delete(sessionID);
    }
  };

  const hideThread = async (threadID: string): Promise<void> => {
    const thread = await store.getThread(threadID);
    if (thread) await hide(thread.sessionID);
  };

  const sweepOrphans = async (directory: string, signal: AbortSignal): Promise<void> => {
    if (!session.list) return;
    const orphans: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < SWEEP_MAX_PAGES && !signal.aborted; page += 1) {
      const result = await session.list(
        cursor === undefined
          ? { directory, archived: false, parentID: null, limit: SWEEP_PAGE_SIZE }
          : { cursor, limit: SWEEP_PAGE_SIZE },
      );
      for (const info of result.data) {
        if (!isWorkerSession(info) || nowMs() - info.time.created < ORPHAN_MIN_AGE_MS) continue;
        if (!(await store.findThreadBySession(info.id))) orphans.push(info.id);
      }
      cursor = result.cursor.next ?? undefined;
      if (cursor === undefined) break;
    }
    for (const sessionID of orphans) {
      if (signal.aborted) return;
      await hide(sessionID);
    }
  };

  /** Catches up at start: existing threads, and workers whose thread or project was deleted. */
  const sweep = async (directory: string, signal: AbortSignal): Promise<void> => {
    try {
      const projects = await store.listProjects();
      // An empty state may be a failed read, and would make every worker look deleted.
      if (projects.length === 0) return;
      for (const project of projects) {
        if (!isSameDir(directory, project.directory)) continue;
        for (const thread of await store.listThreads(project.id)) {
          if (signal.aborted) return;
          await hide(thread.sessionID);
        }
      }
      await sweepOrphans(directory, signal);
    } catch {
      /* The next start tries again. */
    }
  };

  return { hideThread, sweep };
}
