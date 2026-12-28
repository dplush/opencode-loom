import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createSessionArchiver, type SessionArchiverDeps } from "./session-archive.ts";
import { ProjectStore } from "./store.ts";
import type { ProjectRecord, ThreadRecord } from "./types.ts";

type Session = SessionArchiverDeps["session"];
type SessionInfo = Awaited<ReturnType<Session["get"]>>;

const NOW = 100_000_000;
const WORKER = { source: "opencode-projects", role: "worker" };

function makeProject(directory: string, id = "proj_1"): ProjectRecord {
  return {
    id,
    name: "Alpha",
    goal: "",
    directory,
    coordinatorSessionID: "ses_coord",
    instructions: "",
    pinned: true,
    paused: false,
    contextItems: [],
    memory: [],
    artifacts: [],
    createdAt: 1000,
    updatedAt: 1000,
  };
}

function makeThread(directory: string, id: string, status: ThreadRecord["status"]): ThreadRecord {
  return {
    id,
    projectID: "proj_1",
    sessionID: `ses_${id}`,
    title: id,
    goal: "",
    status,
    subtitle: "",
    directory,
    createdAt: 1000,
    updatedAt: 1000,
  };
}

const unused = async (): Promise<never> => {
  throw new Error("unused");
};

function createHost(directory: string) {
  const sessions = new Map<string, SessionInfo>();
  const updates: Array<{ sessionID: string; archived?: boolean }> = [];
  const add = (id: string, options: { metadata?: SessionInfo["metadata"]; created?: number; archived?: number } = {}) => {
    sessions.set(id, {
      id,
      projectID: "proj_sys",
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      time: {
        created: options.created ?? 1000,
        updated: 1000,
        ...(options.archived !== undefined ? { archived: options.archived } : {}),
      },
      location: { directory },
      metadata: options.metadata ?? WORKER,
    });
  };
  const session: Session = {
    create: unused,
    remove: unused,
    switchAgent: unused,
    switchModel: unused,
    prompt: unused,
    synthetic: unused,
    interrupt: unused,
    context: unused,
    form: { list: unused, get: unused, reply: unused },
    instructions: { entry: { put: unused } },
    get: async ({ sessionID }) => {
      const info = sessions.get(sessionID);
      if (!info) throw new Error("SessionNotFoundError");
      return info;
    },
    update: async ({ sessionID, archived, metadata }) => {
      const info = sessions.get(sessionID);
      if (!info) throw new Error("SessionNotFoundError");
      updates.push({ sessionID, archived });
      const { archived: _previous, ...time } = info.time;
      sessions.set(sessionID, {
        ...info,
        time: archived ? { ...time, archived: NOW } : time,
        ...(metadata !== undefined ? { metadata } : {}),
      });
    },
    list: async (input) => {
      const live = [...sessions.values()].filter((info) => info.time.archived === undefined);
      const start = input?.cursor === undefined ? 0 : Number(input.cursor);
      const next = start + 2;
      return { data: live.slice(start, next), cursor: next < live.length ? { next: String(next) } : {} };
    },
  };
  return { session, sessions, updates, add };
}

async function withStore(run: (dir: string, store: ProjectStore) => Promise<void>): Promise<void> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "loom-archive-"));
  try {
    await run(dir, new ProjectStore(path.join(dir, "state.json")));
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

test("[archive] el hilo sale de la lista desde que nace, una sola vez y sin perder metadatos", async () => {
  await withStore(async (dir, store) => {
    await store.saveProject(makeProject(dir));
    await store.saveThread(makeThread(dir, "a", "working"));
    const host = createHost(dir);
    const archiver = createSessionArchiver({ session: host.session, store, nowMs: () => NOW });
    await archiver.hideThread("a");
    assert.deepEqual(host.updates, [], "la sesión aún no existe");

    host.add("ses_a", { metadata: { ...WORKER, keep: "me" } });
    await Promise.all([archiver.hideThread("a"), archiver.hideThread("a")]);
    await archiver.hideThread("missing");
    assert.deepEqual(host.updates, [{ sessionID: "ses_a", archived: true }]);
    assert.deepEqual(host.sessions.get("ses_a")?.metadata, { ...WORKER, keep: "me", archivedByLoom: true });
  });
});

test("[archive] el barrido oculta hilos y huérfanos de todas las páginas, y respeta lo demás", async () => {
  await withStore(async (dir, store) => {
    await store.saveProject(makeProject(dir));
    await store.saveThread(makeThread(dir, "done", "resolved"));
    await store.saveThread(makeThread(dir, "live", "idle"));
    await store.saveThread(makeThread(dir, "gone", "idle"));
    await store.saveThread(makeThread(dir, "old", "resolved"));
    const host = createHost(dir);
    host.add("ses_user", { metadata: {} });
    host.add("ses_coord", { metadata: { source: "opencode-projects", role: "coordinator" } });
    host.add("ses_live");
    host.add("ses_done");
    host.add("ses_old", { archived: 5 });
    host.add("ses_new", { created: NOW - 1000 });
    host.add("ses_orphan_1");
    host.add("ses_orphan_2");
    host.add("ses_restored", { metadata: { ...WORKER, archivedByLoom: true } });
    const archiver = createSessionArchiver({ session: host.session, store, nowMs: () => NOW });
    await archiver.sweep(dir, new AbortController().signal);
    assert.deepEqual(
      host.updates.map((item) => item.sessionID).toSorted(),
      ["ses_done", "ses_live", "ses_orphan_1", "ses_orphan_2"],
    );
  });
});

test("[archive] el barrido no toca nada con el estado vacío ni los hilos de otra carpeta", async () => {
  await withStore(async (dir, store) => {
    const host = createHost(dir);
    host.add("ses_orphan");
    host.add("ses_other");
    const archiver = createSessionArchiver({ session: host.session, store, nowMs: () => NOW });
    const signal = new AbortController().signal;
    await archiver.sweep(dir, signal);
    assert.deepEqual(host.updates, [], "estado vacío");

    await store.saveProject(makeProject(path.join(dir, "other")));
    await store.saveThread(makeThread(path.join(dir, "other"), "other", "resolved"));
    await archiver.sweep(dir, signal);
    assert.deepEqual(host.updates, [{ sessionID: "ses_orphan", archived: true }]);
  });
});
