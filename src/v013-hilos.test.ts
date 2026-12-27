import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import type { Plugin } from "@opencode/plugin";
import {
  setupProjectsPlugin,
  type ProjectsPluginContext,
  type ProjectsPluginOptions,
} from "./index.ts";
import { canonicalPath } from "./paths.ts";
import { maybeCreateIsolatedWorktree } from "./plugin-helpers.ts";
import { prop, readNumber, readString, readStringArray } from "./server-helpers.ts";
import { ProjectStore } from "./store.ts";
import { createThreadRuntime, createThreadRuntimeState } from "./thread-runtime.ts";
import type { ProjectRecord, ThreadRecord } from "./types.ts";

const execFileAsync = promisify(execFile);

type SessionInfo = Awaited<ReturnType<Plugin.Context["session"]["get"]>>;
type ContextMessages = Awaited<ReturnType<Plugin.Context["session"]["context"]>>;

interface MockEvent {
  readonly type: string;
  readonly sessionID?: string;
  readonly data?: Record<string, unknown>;
}

function makeSessionInfo(id: string, directory: string): SessionInfo {
  return {
    id,
    projectID: "proj_sys",
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 1000, updated: 1000 },
    location: { directory },
    metadata: { source: "opencode-projects" },
  };
}

function makeProject(overrides: Partial<ProjectRecord> = {}): ProjectRecord {
  return {
    id: "proj_1",
    name: "Alpha",
    goal: "v0.13",
    directory: "/tmp/alpha",
    coordinatorSessionID: "ses_coord_1",
    instructions: "",
    pinned: true,
    paused: false,
    contextItems: [],
    memory: [],
    artifacts: [],
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

function makeThread(overrides: Partial<ThreadRecord> = {}): ThreadRecord {
  return {
    id: "thr_1",
    projectID: "proj_1",
    sessionID: "ses_worker_1",
    title: "Worker Alpha",
    goal: "Implementar",
    status: "working",
    subtitle: "Iniciando",
    directory: "/tmp/alpha",
    createdAt: 1000,
    updatedAt: 2000,
    ...overrides,
  };
}

const FAST_INTERVALS: ProjectsPluginOptions = {
  snoozeCheckIntervalMs: 3_600_000,
  prWatcherIntervalMs: 3_600_000,
  autoResolveIntervalMs: 3_600_000,
  notificationBatchWindowMs: 0,
  firstTurnSetup: false,
};

function createHarness(directory: string, nowValue: number = 1_798_000_000_000) {
  const sessions = new Map<string, SessionInfo>();
  const contextBySession = new Map<string, ContextMessages>();
  const prompts: Array<{ sessionID: string; text: string }> = [];
  const synthetics: Array<{ sessionID: string; text: string }> = [];
  const interrupts: Array<{ sessionID: string; resume?: boolean }> = [];
  const moved: Array<{ sessionID: string; directory?: string }> = [];
  const sessionCreates: Array<{ id: string; directory?: string }> = [];
  const failInterrupt = new Set<string>();
  const falseInterrupt = new Set<string>();
  let failMove = false;
  let onCreate: ((targetDirectory: string) => Promise<void> | void) | undefined;
  const rpcHandlers = new Map<
    string,
    (
      input: unknown,
      context: { signal: AbortSignal; error: (type: string, message: string, data?: unknown) => unknown },
    ) => Promise<unknown>
  >();
  const eventQueue: MockEvent[] = [];
  let waitingResolve: (() => void) | undefined;
  let closed = false;
  let nextCreatedSession = 1;
  let currentNow = nowValue;
  let contextHook:
    | ((event: { sessionID?: string; system: Array<{ type: string; text: string }> }) => Promise<void>)
    | undefined;

  sessions.set("ses_coord_1", makeSessionInfo("ses_coord_1", directory));

  const pushEvent = (event: MockEvent): void => {
    eventQueue.push(event);
    if (waitingResolve) {
      const resolve = waitingResolve;
      waitingResolve = undefined;
      resolve();
    }
  };

  const rpcRegister: ProjectsPluginContext["rpc"]["register"] = async (_def, handlers) => {
    for (const [key, value] of Object.entries(handlers)) {
      if (typeof value === "function") {
        rpcHandlers.set(key, (input, context) =>
          Promise.resolve(Reflect.apply(value, undefined, [input, context])),
        );
      }
    }
    return {
      dispose: async () => undefined,
      events: {
        emit: async (...args) => {
          const eventName = args[0];
          if (typeof eventName === "string") continueSync(eventName);
        },
      },
    };
  };
  const emittedRpcEvents: string[] = [];
  const continueSync = (name: string): void => {
    emittedRpcEvents.push(name);
  };

  const subscribeEvents: ProjectsPluginContext["event"]["subscribe"] = (subOptions) => {
    const signal = subOptions?.signal;
    return {
      async *[Symbol.asyncIterator]() {
        while (!signal?.aborted && !closed) {
          while (eventQueue.length === 0 && !closed && !signal?.aborted) {
            await new Promise<void>((resolve) => {
              waitingResolve = resolve;
              signal?.addEventListener("abort", () => resolve(), { once: true });
            });
          }
          if (signal?.aborted || (closed && eventQueue.length === 0)) return;
          const nextEvent = eventQueue.shift();
          if (!nextEvent) continue;
          if (!subOptions?.types || subOptions.types.some((allowed) => allowed === nextEvent.type)) {
            yield nextEvent;
          }
        }
      },
    };
  };

  const ctx: ProjectsPluginContext = {
    location: { directory },
    session: {
      create: async (input) => {
        const targetDirectory = input?.location?.directory ?? directory;
        if (onCreate) await onCreate(targetDirectory);
        const id = `ses_created_${nextCreatedSession}`;
        nextCreatedSession += 1;
        const info = makeSessionInfo(id, targetDirectory);
        sessions.set(id, info);
        sessionCreates.push({ id, directory: targetDirectory });
        return info;
      },
      get: async (input) => {
        const existing = sessions.get(input.sessionID);
        if (!existing) throw new Error(`SessionNotFoundError: ${input.sessionID}`);
        return existing;
      },
      remove: async (input) => {
        sessions.delete(input.sessionID);
      },
      switchAgent: async () => undefined,
      switchModel: async () => undefined,
      prompt: async (input) => {
        if (!sessions.has(input.sessionID)) throw new Error(`SessionNotFoundError: ${input.sessionID}`);
        prompts.push({ sessionID: input.sessionID, text: input.text });
        return {
          id: "msg_user_1",
          sessionID: input.sessionID,
          time: { created: 1000 },
          type: "user",
          payload: { text: input.text },
          delivery: "queue",
        };
      },
      synthetic: async (input) => {
        synthetics.push({ sessionID: input.sessionID, text: input.text });
        return {
          id: "msg_syn_1",
          sessionID: input.sessionID,
          time: { created: 1000 },
          type: "synthetic",
          payload: { text: input.text },
          delivery: "queue",
        };
      },
      interrupt: async (input) => {
        interrupts.push({ sessionID: input.sessionID, resume: input.resume });
        if (failInterrupt.has(input.sessionID)) throw new Error("interrupt failed");
        return { interrupted: !falseInterrupt.has(input.sessionID) };
      },
      update: async () => undefined,
      move: async (input) => {
        if (failMove) throw new Error("move failed");
        moved.push({ sessionID: input.sessionID, directory: input.directory });
      },
      context: async (input) => {
        if (!sessions.has(input.sessionID)) throw new Error(`SessionNotFoundError: ${input.sessionID}`);
        return contextBySession.get(input.sessionID) ?? [];
      },
      hook: async (name, handler) => {
        if (name === "context") {
          contextHook = async (event) => {
            await Reflect.apply(handler, undefined, [event]);
          };
        }
        return { dispose: async () => undefined };
      },
      form: {
        list: async () => [],
        get: async () => {
          throw new Error("FormNotFoundError");
        },
        reply: async () => undefined,
      },
      instructions: {
        entry: {
          put: async () => undefined,
          remove: async () => undefined,
        },
      },
    },
    permission: {
      list: async () => [],
      reply: async () => undefined,
    },
    agent: {
      transform: async () => ({ dispose: async () => undefined }),
    },
    tool: {
      transform: async () => ({ dispose: async () => undefined }),
      hook: async () => ({ dispose: async () => undefined }),
    },
    rpc: { register: rpcRegister },
    event: { subscribe: subscribeEvents },
    experimental: {
      automation: {
        list: async () => [],
        create: async () => {
          throw new Error("unused");
        },
        delete: async () => undefined,
      },
    },
  };

  const callRpc = async (method: string, input: unknown): Promise<unknown> => {
    const handler = rpcHandlers.get(method);
    if (!handler) throw new Error(`RPC handler "${method}" must be registered`);
    const controller = new AbortController();
    return handler(input, {
      signal: controller.signal,
      error: (type, message, data) => ({ __rpcError: true, type, message, data }),
    });
  };

  return {
    ctx,
    sessions,
    prompts,
    synthetics,
    interrupts,
    moved,
    sessionCreates,
    failInterrupt,
    falseInterrupt,
    emittedRpcEvents,
    contextHook,
    pushEvent,
    callRpc,
    now: () => currentNow,
    setNow: (value: number) => {
      currentNow = value;
    },
    setFailMove: (value: boolean) => {
      failMove = value;
    },
    setOnCreate: (fn: ((targetDirectory: string) => Promise<void> | void) | undefined) => {
      onCreate = fn;
    },
    closeEvents: () => {
      closed = true;
      if (waitingResolve) {
        const resolve = waitingResolve;
        waitingResolve = undefined;
        resolve();
      }
    },
  };
}

async function withTempDir(prefix: string, run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  try {
    await run(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

async function withTempHome(prefix: string, run: (home: string) => Promise<void>): Promise<void> {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  const previous = process.env.HOME;
  process.env.HOME = home;
  try {
    await run(home);
  } finally {
    if (previous === undefined) delete process.env.HOME;
    else process.env.HOME = previous;
    await fs.rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

async function initGitRepo(dir: string): Promise<void> {
  await execFileAsync("git", ["init", "-q"], { cwd: dir });
  await execFileAsync("git", ["config", "user.email", "t@example.com"], { cwd: dir });
  await execFileAsync("git", ["config", "user.name", "tester"], { cwd: dir });
  await fs.writeFile(path.join(dir, "seed.txt"), "seed");
  await execFileAsync("git", ["add", "seed.txt"], { cwd: dir });
  await execFileAsync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
}

async function readDirSafe(dir: string): Promise<string[]> {
  try {
    return await fs.readdir(dir);
  } catch {
    return [];
  }
}

async function worktreeSlots(dir: string): Promise<string[]> {
  const { stdout } = await execFileAsync("git", ["worktree", "list", "--porcelain"], { cwd: dir });
  return stdout
    .split("\n")
    .filter((line) => line.startsWith("worktree "));
}

test("[v0.13] maybeCreateIsolatedWorktree falla con el motivo de git", async () => {
  await withTempHome("opencode-projects-v013-home-", async () => {
    await withTempDir("opencode-projects-v013-nogit-", async (dir) => {
      await assert.rejects(
        () => maybeCreateIsolatedWorktree(dir, "Sin git", undefined),
        /not a git repository/i,
      );
    });
    await withTempDir("opencode-projects-v013-branch-", async (repoDir) => {
      await initGitRepo(repoDir);
      await execFileAsync("git", ["branch", "feat/existing"], { cwd: repoDir });
      await assert.rejects(
        () => maybeCreateIsolatedWorktree(repoDir, "Rama repetida", "feat/existing"),
        /already exists/i,
      );
    });
  });
});

test("[v0.13] spawnThread isolate falla sin crear sesión ni hilo", async () => {
  await withTempHome("opencode-projects-v013-home-", async () => {
    await withTempDir("opencode-projects-v013-spawn-", async (repoDir) => {
      await initGitRepo(repoDir);
      await execFileAsync("git", ["branch", "feat/taken"], { cwd: repoDir });
      const store = new ProjectStore(path.join(repoDir, "state.json"));
      await store.saveProject(makeProject({ directory: repoDir }));
      const harness = createHarness(repoDir);
      const dispose = await setupProjectsPlugin(harness.ctx, store, {
        ...FAST_INTERVALS,
        now: harness.now,
      });
      try {
        await assert.rejects(
          () =>
            harness.callRpc("spawnThread", {
              projectID: "proj_1",
              title: "Aislado",
              prompt: "Haz algo",
              isolate: true,
              branch: "feat/taken",
            }),
          /already exists/i,
        );
        assert.equal((await store.listThreads("proj_1")).length, 0);
        assert.equal(harness.sessionCreates.length, 0);
        assert.equal(harness.prompts.length, 0);
      } finally {
        harness.closeEvents();
        await dispose();
      }
    });
  });
});

test("[v0.13] cola: fallo de worktree pasa a waiting_on_you, sigue con los demás y no ejecuta mensajes en la carpeta principal", async () => {
  await withTempHome("opencode-projects-v013-home-", async () => {
    await withTempDir("opencode-projects-v013-queue-", async (repoDir) => {
      await initGitRepo(repoDir);
      await execFileAsync("git", ["branch", "feat/taken"], { cwd: repoDir });
      const store = new ProjectStore(path.join(repoDir, "state.json"));
      await store.saveProject(makeProject({ directory: repoDir }));
      await store.saveThread(
        makeThread({
          id: "thr_bad",
          sessionID: "",
          status: "queued",
          isolate: true,
          branch: "feat/taken",
          directory: repoDir,
        }),
      );
      await store.saveThread(
        makeThread({
          id: "thr_good",
          sessionID: "",
          status: "queued",
          directory: repoDir,
        }),
      );
      const harness = createHarness(repoDir);
      const dispose = await setupProjectsPlugin(harness.ctx, store, {
        ...FAST_INTERVALS,
        now: harness.now,
      });
      try {
        await harness.callRpc("updateProject", { projectID: "proj_1", maxConcurrentThreads: 5 });
        const bad = await store.getThread("thr_bad");
        assert.ok(bad);
        assert.equal(bad.status, "waiting_on_you");
        assert.match(String(bad.waitingReason), /already exists/i);
        assert.equal(bad.sessionID, "");
        const good = await store.getThread("thr_good");
        assert.ok(good);
        assert.equal(good.status, "working");
        assert.equal(harness.sessionCreates.length, 1);
        assert.equal(harness.sessionCreates[0]?.directory, repoDir);
        const badSession = harness.sessionCreates.find((item) => item.directory !== repoDir);
        assert.equal(badSession, undefined);

        await assert.rejects(
          () => harness.callRpc("sendToThread", { threadID: "thr_bad", message: "intenta de nuevo" }),
          /already exists/i,
        );
        assert.equal(harness.sessionCreates.length, 1, "no debe crear sesión en la carpeta principal");
        assert.equal(harness.prompts.length, 1);
        const stillBad = await store.getThread("thr_bad");
        assert.equal(stillBad?.status, "waiting_on_you");
        assert.equal(stillBad?.sessionID, "");
      } finally {
        harness.closeEvents();
        await dispose();
      }
    });
  });
});

test("[v0.13] spawn y cola: si falla createWorkerSession se quita el worktree limpio o se guarda su ruta si está sucio", async () => {
  await withTempHome("opencode-projects-v013-home-", async () => {
    await withTempDir("opencode-projects-v013-spawnclean-", async (repoDir) => {
      await initGitRepo(repoDir);
      const store = new ProjectStore(path.join(repoDir, "state.json"));
      await store.saveProject(makeProject({ directory: repoDir }));
      const harness = createHarness(repoDir);
      harness.setOnCreate(() => {
        throw new Error("create session failed");
      });
      const dispose = await setupProjectsPlugin(harness.ctx, store, {
        ...FAST_INTERVALS,
        now: harness.now,
      });
      try {
        await assert.rejects(
          () =>
            harness.callRpc("spawnThread", {
              projectID: "proj_1",
              title: "Limpio",
              prompt: "Haz algo",
              isolate: true,
            }),
          /create session failed/,
        );
        assert.equal((await store.listThreads("proj_1")).length, 0);
        const root = path.join(
          os.homedir(),
          ".local",
          "share",
          "opencode",
          "projects-worktrees",
          path.basename(repoDir),
        );
        assert.deepEqual(await readDirSafe(root), []);
      } finally {
        harness.closeEvents();
        await dispose();
      }
    });

    await withTempDir("opencode-projects-v013-spawndirty-", async (repoDir) => {
      await initGitRepo(repoDir);
      const store = new ProjectStore(path.join(repoDir, "state.json"));
      await store.saveProject(makeProject({ directory: repoDir }));
      const harness = createHarness(repoDir);
      harness.setOnCreate(async (targetDirectory) => {
        await fs.writeFile(path.join(targetDirectory, "dirty.txt"), "cambio");
        throw new Error("create session failed");
      });
      const dispose = await setupProjectsPlugin(harness.ctx, store, {
        ...FAST_INTERVALS,
        now: harness.now,
      });
      try {
        await assert.rejects(() =>
          harness.callRpc("spawnThread", {
            projectID: "proj_1",
            title: "Sucio",
            prompt: "Haz algo",
            isolate: true,
          }),
        );
        const threads = await store.listThreads("proj_1");
        assert.equal(threads.length, 1);
        const kept = threads[0];
        assert.ok(kept);
        assert.equal(kept.status, "waiting_on_you");
        assert.ok(kept.worktreeDirectory);
        await fs.access(path.join(String(kept.worktreeDirectory), "dirty.txt"));
      } finally {
        harness.closeEvents();
        await dispose();
      }
    });

    await withTempDir("opencode-projects-v013-queueclean-", async (repoDir) => {
      await initGitRepo(repoDir);
      const store = new ProjectStore(path.join(repoDir, "state.json"));
      await store.saveProject(makeProject({ directory: repoDir }));
      await store.saveThread(
        makeThread({
          id: "thr_clean",
          sessionID: "",
          status: "queued",
          isolate: true,
          directory: repoDir,
        }),
      );
      const harness = createHarness(repoDir);
      harness.setOnCreate(() => {
        throw new Error("create session failed");
      });
      const dispose = await setupProjectsPlugin(harness.ctx, store, {
        ...FAST_INTERVALS,
        now: harness.now,
      });
      try {
        await harness.callRpc("updateProject", { projectID: "proj_1", maxConcurrentThreads: 5 });
        const thread = await store.getThread("thr_clean");
        assert.ok(thread);
        assert.equal(thread.status, "waiting_on_you");
        assert.equal(thread.worktreeDirectory, undefined);
        const root = path.join(
          os.homedir(),
          ".local",
          "share",
          "opencode",
          "projects-worktrees",
          path.basename(repoDir),
        );
        assert.deepEqual(await readDirSafe(root), []);
      } finally {
        harness.closeEvents();
        await dispose();
      }
    });

    await withTempDir("opencode-projects-v013-queuedirty-", async (repoDir) => {
      await initGitRepo(repoDir);
      const store = new ProjectStore(path.join(repoDir, "state.json"));
      await store.saveProject(makeProject({ directory: repoDir }));
      await store.saveThread(
        makeThread({
          id: "thr_dirty_queue",
          sessionID: "",
          status: "queued",
          isolate: true,
          directory: repoDir,
        }),
      );
      const harness = createHarness(repoDir);
      harness.setOnCreate(async (targetDirectory) => {
        await fs.writeFile(path.join(targetDirectory, "dirty.txt"), "cambio");
        throw new Error("create session failed");
      });
      const dispose = await setupProjectsPlugin(harness.ctx, store, {
        ...FAST_INTERVALS,
        now: harness.now,
      });
      try {
        await harness.callRpc("updateProject", { projectID: "proj_1", maxConcurrentThreads: 5 });
        const thread = await store.getThread("thr_dirty_queue");
        assert.ok(thread);
        assert.equal(thread.status, "waiting_on_you");
        assert.ok(thread.worktreeDirectory);
        await fs.access(path.join(String(thread.worktreeDirectory), "dirty.txt"));
      } finally {
        harness.closeEvents();
        await dispose();
      }
    });
  });
});

test("[v0.13] cleanupThreads respeta threadIDs y lista vacía", async () => {
  await withTempDir("opencode-projects-v013-cleanupids-", async (dir) => {
    const store = new ProjectStore(path.join(dir, "state.json"));
    await store.saveProject(makeProject({ directory: dir }));
    await store.saveThread(
      makeThread({ id: "thr_a", sessionID: "ses_a", status: "resolved", directory: dir }),
    );
    await store.saveThread(
      makeThread({ id: "thr_b", sessionID: "ses_b", status: "resolved", directory: dir }),
    );
    await store.saveThread(
      makeThread({ id: "thr_c", sessionID: "ses_c", status: "working", directory: dir }),
    );
    const harness = createHarness(dir);
    harness.sessions.set("ses_a", makeSessionInfo("ses_a", dir));
    harness.sessions.set("ses_b", makeSessionInfo("ses_b", dir));
    harness.sessions.set("ses_c", makeSessionInfo("ses_c", dir));
    const dispose = await setupProjectsPlugin(harness.ctx, store, {
      ...FAST_INTERVALS,
      now: harness.now,
    });
    try {
      const empty = await harness.callRpc("cleanupThreads", {
        projectID: "proj_1",
        threadIDs: [],
        mode: "delete",
        removeSessions: true,
      });
      assert.equal(readNumber(empty, "affected"), 0);
      assert.equal((await store.listThreads("proj_1")).length, 3);

      const one = await harness.callRpc("cleanupThreads", {
        projectID: "proj_1",
        threadIDs: ["thr_a"],
        mode: "delete",
        removeSessions: true,
      });
      assert.equal(readNumber(one, "affected"), 1);
      assert.deepEqual(readStringArray(one, "threadIDs"), ["thr_a"]);
      assert.equal(await store.getThread("thr_a"), undefined);
      assert.ok(await store.getThread("thr_b"));

      const working = await harness.callRpc("cleanupThreads", {
        projectID: "proj_1",
        threadIDs: ["thr_c"],
        mode: "resolve",
      });
      assert.equal(readNumber(working, "affected"), 1);
      const resolvedWorking = await store.getThread("thr_c");
      assert.equal(resolvedWorking?.status, "resolved");
      assert.ok(harness.interrupts.some((item) => item.sessionID === "ses_c"));
    } finally {
      harness.closeEvents();
      await dispose();
    }
  });
});

test("[v0.13] cleanupThreads interrumpe working antes de tocar el worktree y no borra si falla", async () => {
  await withTempHome("opencode-projects-v013-home-", async () => {
    await withTempDir("opencode-projects-v013-cleanup-work-", async (repoDir) => {
      await initGitRepo(repoDir);
      const wtRoot = path.join(repoDir, "wt-root");
      await fs.mkdir(wtRoot);
      const { createGitWorktree } = await import("./server-helpers.ts");
      const worktreeDir = await createGitWorktree(repoDir, "wt-work", "thread/wt-work", wtRoot);
      const store = new ProjectStore(path.join(repoDir, "state.json"));
      await store.saveProject(makeProject({ directory: repoDir }));
      await store.saveThread(
        makeThread({
          id: "thr_work",
          sessionID: "ses_work",
          status: "working",
          directory: repoDir,
          worktreeDirectory: worktreeDir,
        }),
      );
      const harness = createHarness(repoDir);
      harness.sessions.set("ses_work", makeSessionInfo("ses_work", worktreeDir));
      harness.failInterrupt.add("ses_work");
      const dispose = await setupProjectsPlugin(harness.ctx, store, {
        ...FAST_INTERVALS,
        now: harness.now,
      });
      try {
        const failed = await harness.callRpc("cleanupThreads", {
          projectID: "proj_1",
          statuses: ["working"],
          mode: "delete",
          removeSessions: true,
        });
        assert.equal(readNumber(failed, "affected"), 0);
        assert.ok(await store.getThread("thr_work"));
        await fs.access(worktreeDir);
        assert.equal(harness.interrupts.some((item) => item.sessionID === "ses_work"), true);

        harness.failInterrupt.delete("ses_work");
        const ok = await harness.callRpc("cleanupThreads", {
          projectID: "proj_1",
          statuses: ["working"],
          mode: "delete",
          removeSessions: true,
        });
        assert.equal(readNumber(ok, "affected"), 1);
        assert.equal(await store.getThread("thr_work"), undefined);
        await assert.rejects(() => fs.access(worktreeDir));
      } finally {
        harness.closeEvents();
        await dispose();
      }
    });
  });
});

test("[v0.13] cleanupThreads no borra hilo con worktree sucio y lo informa", async () => {
  await withTempHome("opencode-projects-v013-home-", async () => {
    await withTempDir("opencode-projects-v013-cleanup-dirty-", async (repoDir) => {
      await initGitRepo(repoDir);
      const wtRoot = path.join(repoDir, "wt-root");
      await fs.mkdir(wtRoot);
      const { createGitWorktree } = await import("./server-helpers.ts");
      const dirtyDir = await createGitWorktree(repoDir, "wt-dirty", "thread/wt-dirty", wtRoot);
      const cleanDir = await createGitWorktree(repoDir, "wt-clean", "thread/wt-clean", wtRoot);
      await fs.writeFile(path.join(dirtyDir, "sucio.txt"), "sin commit");
      const store = new ProjectStore(path.join(repoDir, "state.json"));
      await store.saveProject(makeProject({ directory: repoDir }));
      await store.saveThread(
        makeThread({
          id: "thr_dirty",
          sessionID: "ses_dirty",
          status: "resolved",
          directory: repoDir,
          worktreeDirectory: dirtyDir,
        }),
      );
      await store.saveThread(
        makeThread({
          id: "thr_clean",
          sessionID: "ses_clean",
          status: "resolved",
          directory: repoDir,
          worktreeDirectory: cleanDir,
        }),
      );
      const harness = createHarness(repoDir);
      harness.sessions.set("ses_dirty", makeSessionInfo("ses_dirty", dirtyDir));
      harness.sessions.set("ses_clean", makeSessionInfo("ses_clean", cleanDir));
      const dispose = await setupProjectsPlugin(harness.ctx, store, {
        ...FAST_INTERVALS,
        now: harness.now,
      });
      try {
        const result = await harness.callRpc("cleanupThreads", {
          projectID: "proj_1",
          statuses: ["resolved"],
          mode: "delete",
          removeSessions: true,
        });
        assert.equal(readNumber(result, "affected"), 1);
        assert.deepEqual(readStringArray(result, "threadIDs"), ["thr_clean"]);
        assert.ok(await store.getThread("thr_dirty"));
        assert.equal(await store.getThread("thr_clean"), undefined);
        await fs.access(path.join(dirtyDir, "sucio.txt"));
        await assert.rejects(() => fs.access(cleanDir));
        assert.deepEqual(readStringArray(result, "preservedThreadIDs"), ["thr_dirty"]);
      } finally {
        harness.closeEvents();
        await dispose();
      }
    });
  });
});

test("[v0.13] reanudar un hilo aislado ya resuelto recupera su rama y mueve la sesión al worktree nuevo", async () => {
  await withTempHome("opencode-projects-v013-resume-home-", async () => {
    await withTempDir("opencode-projects-v013-resume-", async (dir) => {
      const repoDir = path.join(dir, "repo");
      await fs.mkdir(repoDir, { recursive: true });
      await initGitRepo(repoDir);
      const store = new ProjectStore(path.join(dir, "state.json"));
      await store.saveProject(makeProject({ directory: repoDir }));
      const harness = createHarness(repoDir);
      const dispose = await setupProjectsPlugin(harness.ctx, store);
      try {
        const spawned = await harness.callRpc("spawnThread", {
          projectID: "proj_1",
          title: "Reanudable",
          prompt: "Haz algo",
          isolate: true,
        });
        const threadID = readString(prop(spawned, "thread"), "id") ?? "";
        const first = await store.getThread(threadID);
        assert.ok(first?.worktreeDirectory && first.branch);
        await fs.writeFile(path.join(first.worktreeDirectory, "avance.txt"), "avance");
        await execFileAsync("git", ["add", "."], { cwd: first.worktreeDirectory });
        await execFileAsync(
          "git",
          ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "avance"],
          { cwd: first.worktreeDirectory },
        );
        await harness.callRpc("cleanupThreads", {
          projectID: "proj_1",
          threadIDs: [threadID],
          mode: "resolve",
        });
        assert.equal((await store.getThread(threadID))?.worktreeDirectory, undefined);

        harness.setFailMove(true);
        await assert.rejects(() => harness.callRpc("sendToThread", { threadID, message: "Sigue" }));
        const afterFailure = await store.getThread(threadID);
        assert.equal(afterFailure?.status, "resolved");
        assert.equal(afterFailure?.worktreeDirectory, undefined);
        assert.equal((await worktreeSlots(repoDir)).length, 1);

        harness.setFailMove(false);
        await harness.callRpc("sendToThread", { threadID, message: "Sigue" });
        const resumed = await store.getThread(threadID);
        assert.equal(resumed?.status, "working");
        assert.equal(resumed?.branch, first.branch);
        assert.ok(resumed?.worktreeDirectory);
        await fs.access(path.join(resumed.worktreeDirectory, "avance.txt"));
        assert.deepEqual(harness.moved, [
          { sessionID: first.sessionID, directory: resumed.worktreeDirectory },
        ]);
        assert.deepEqual(harness.prompts.at(-1), { sessionID: first.sessionID, text: "Sigue" });
      } finally {
        harness.closeEvents();
        await dispose();
      }
    });
  });
});

test("[v0.13] snoozeThread interrumpe la sesión si el hilo estaba working", async () => {
  await withTempDir("opencode-projects-v013-snooze-", async (dir) => {
    const store = new ProjectStore(path.join(dir, "state.json"));
    await store.saveProject(makeProject({ directory: dir }));
    await store.saveThread(
      makeThread({ id: "thr_snooze", sessionID: "ses_snooze", status: "working", directory: dir }),
    );
    const harness = createHarness(dir);
    harness.sessions.set("ses_snooze", makeSessionInfo("ses_snooze", dir));
    const dispose = await setupProjectsPlugin(harness.ctx, store, {
      ...FAST_INTERVALS,
      now: harness.now,
    });
    try {
      const result = await harness.callRpc("snoozeThread", {
        threadID: "thr_snooze",
        durationMinutes: 30,
      });
      assert.equal(readString(prop(result, "thread"), "status"), "snoozed");
      assert.ok(
        harness.interrupts.some(
          (item) => item.sessionID === "ses_snooze" && item.resume === false,
        ),
      );
    } finally {
      harness.closeEvents();
      await dispose();
    }
  });
});

test("[v0.13] resolveCollision isolate es idempotente y revierte si falla session.move", async () => {
  await withTempHome("opencode-projects-v013-home-", async () => {
    await withTempDir("opencode-projects-v013-isolate-", async (repoDir) => {
      await initGitRepo(repoDir);
      const store = new ProjectStore(path.join(repoDir, "state.json"));
      await store.saveProject(makeProject({ directory: repoDir }));
      await store.saveThread(
        makeThread({
          id: "thr_iso",
          sessionID: "ses_iso",
          status: "waiting_on_you",
          directory: repoDir,
          collisions: [
            {
              filePath: path.join(repoDir, "seed.txt"),
              otherThreadID: "thr_other",
              otherThreadTitle: "Otro",
              detectedAt: 1000,
            },
          ],
        }),
      );
      const harness = createHarness(repoDir);
      harness.sessions.set("ses_iso", makeSessionInfo("ses_iso", repoDir));
      const dispose = await setupProjectsPlugin(harness.ctx, store, {
        ...FAST_INTERVALS,
        now: harness.now,
      });
      try {
        harness.setFailMove(true);
        const failed = await harness.callRpc("resolveCollision", {
          threadID: "thr_iso",
          action: "isolate",
        });
        assert.equal(prop(failed, "__rpcError"), true);
        const afterFail = await store.getThread("thr_iso");
        assert.ok(afterFail);
        assert.equal(afterFail.worktreeDirectory, undefined);
        assert.equal(afterFail.isolate, undefined);
        assert.equal((await worktreeSlots(repoDir)).length, 1);

        harness.setFailMove(false);
        const [first, second] = await Promise.all([
          harness.callRpc("resolveCollision", { threadID: "thr_iso", action: "isolate" }),
          harness.callRpc("resolveCollision", { threadID: "thr_iso", action: "isolate" }),
        ]);
        assert.equal(prop(first, "__rpcError"), undefined);
        assert.equal(prop(second, "__rpcError"), undefined);
        const firstThread = prop(first, "thread");
        const secondThread = prop(second, "thread");
        const firstDir = readString(firstThread, "worktreeDirectory");
        const secondDir = readString(secondThread, "worktreeDirectory");
        assert.ok(firstDir);
        assert.equal(secondDir, firstDir);
        assert.equal((await worktreeSlots(repoDir)).length, 2);
        assert.equal(harness.moved.length, 1);
      } finally {
        harness.closeEvents();
        await dispose();
      }
    });
  });
});

test("[v0.13] createProject guarda la carpeta canónica", async () => {
  await withTempDir("opencode-projects-v013-canon-", async (dir) => {
    const realDir = path.join(dir, "real-repo");
    await fs.mkdir(realDir);
    const link = path.join(dir, "alias-repo");
    await fs.symlink(realDir, link);
    const store = new ProjectStore(path.join(dir, "state.json"));
    const harness = createHarness(link);
    const dispose = await setupProjectsPlugin(harness.ctx, store, {
      ...FAST_INTERVALS,
      now: harness.now,
    });
    try {
      const result = await harness.callRpc("createProject", { name: "Canónico", directory: link });
      const project = prop(prop(prop(result, "snapshot"), "project"), "directory");
      assert.equal(project, canonicalPath(link));
      assert.notEqual(project, link);
      const projects = await store.listProjects();
      assert.equal(projects[0]?.directory, canonicalPath(link));
    } finally {
      harness.closeEvents();
      await dispose();
    }
  });
});

test("[v0.13] drainProjectQueue no pierde una petición llegada tras salir del bucle", async () => {
  await withTempDir("opencode-projects-v013-drain-", async (dir) => {
    const store = new ProjectStore(path.join(dir, "state.json"));
    await store.saveProject(makeProject({ directory: dir }));
    await store.saveThread(
      makeThread({
        id: "thr_one",
        sessionID: "",
        status: "queued",
        directory: dir,
      }),
    );
    const harness = createHarness(dir);
    const events: string[] = [];
    let runtime:
      | ReturnType<typeof createThreadRuntime>
      | undefined;
    let triggered = false;
    let secondDrain: Promise<ThreadRecord[]> | undefined;
    runtime = createThreadRuntime({
      ctx: harness.ctx,
      store,
      nowMs: harness.now,
      state: createThreadRuntimeState(harness.now),
      signal: new AbortController().signal,
      emitChange: async (_projectID, reason) => {
        events.push(reason);
      },
      syncCoordinatorContext: async (projectID) => {
        if (triggered) return;
        triggered = true;
        await store.saveThread(
          makeThread({
            id: "thr_two",
            sessionID: "",
            status: "queued",
            directory: dir,
            createdAt: 1001,
            updatedAt: 1001,
          }),
        );
        if (runtime) secondDrain = runtime.drainProjectQueue(projectID);
      },
      syncWorkerContext: async () => undefined,
      notifyCoordinator: async () => true,
      clearNotifyCooldown: () => undefined,
    });
    const firstDrain = runtime.drainProjectQueue("proj_1");
    await firstDrain;
    if (secondDrain) await secondDrain;
    const one = await store.getThread("thr_one");
    const two = await store.getThread("thr_two");
    assert.equal(one?.status, "working");
    assert.equal(two?.status, "working");
    assert.equal(harness.prompts.length, 2);
    assert.ok(events.includes("thread_dequeued"));
  });
});
