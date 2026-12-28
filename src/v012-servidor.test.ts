import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Plugin } from "@opencode/plugin";
import { setupProjectsPlugin, type ProjectsPluginContext } from "./index.ts";
import { ProjectsRpc } from "./rpc.ts";
import { acquireFileLock } from "./store-lock.ts";
import { ProjectStore } from "./store.ts";
import type { ProjectRecord, ThreadPrInfo, ThreadRecord } from "./types.ts";

type SessionInfo = Awaited<ReturnType<Plugin.Context["session"]["get"]>>;

type RpcHandlerMap = Record<
  string,
  (
    input: unknown,
    context: {
      signal: AbortSignal;
      error: (
        type: string,
        message: string,
        data?: unknown,
      ) => { __rpcError: true; type: string; message: string; data?: unknown };
    },
  ) => Promise<unknown>
>;

function makeProject(overrides: Partial<ProjectRecord> = {}): ProjectRecord {
  return {
    id: "proj_1",
    name: "Alpha",
    goal: "Coordinar hilos",
    directory: "C:\\Repos\\Alpha",
    coordinatorSessionID: "ses_coord_1",
    instructions: "Reglas estrictas.",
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
    goal: "Implementar cambio",
    status: "working",
    subtitle: "Editando",
    directory: "C:\\Repos\\Alpha",
    createdAt: 1000,
    updatedAt: 2000,
    ...overrides,
  };
}

function makePrInfo(overrides: Partial<ThreadPrInfo> = {}): ThreadPrInfo {
  return {
    state: "OPEN",
    checkStatus: "passing",
    mergeQueue: false,
    checkedAt: 1000,
    ...overrides,
  };
}

function makeSessionInfo(id: string, directory: string): SessionInfo {
  return {
    id,
    projectID: "proj_sys",
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 1000, updated: 1000 },
    location: { directory },
  };
}

async function withTempDir(prefix: string, run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  try {
    await run(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

test("v0.12 H2: soft pendiente se fusiona y persiste en la siguiente mutación durable sin esperar al timer", async () => {
  await withTempDir("opencode-projects-v012-h2-", async (dir) => {
    const filePath = path.join(dir, "state.json");
    const store = new ProjectStore(filePath);
    await store.saveProject(makeProject());
    await store.saveThread(makeThread({ id: "thr_a", sessionID: "ses_a" }));
    await store.saveThread(makeThread({ id: "thr_b", sessionID: "ses_b" }));

    // 100s flush delay → the soft update would never be written by the timer alone.
    await store.mutateThreadSoft(
      "thr_a",
      (current) => ({ ...current, subtitle: "soft-A" }),
      100_000,
    );
    await store.mutateThread("thr_b", (current) => ({ ...current, subtitle: "durable-B" }));

    // A fresh store instance reads straight from disk: soft-A must already be there
    // (it was merged into the single durable write, not left waiting on its timer).
    const fresh = new ProjectStore(filePath);
    assert.equal((await fresh.getThread("thr_a"))?.subtitle, "soft-A");
    assert.equal((await fresh.getThread("thr_b"))?.subtitle, "durable-B");
  });
});

test("v0.12 H2: la mutación durable tiene prioridad sobre el soft del mismo hilo y no se pierde el soft de otros hilos", async () => {
  await withTempDir("opencode-projects-v012-h2-prio-", async (dir) => {
    const store = new ProjectStore(path.join(dir, "state.json"));
    await store.saveProject(makeProject());
    await store.saveThread(makeThread({ id: "thr_a", sessionID: "ses_a" }));
    await store.saveThread(makeThread({ id: "thr_b", sessionID: "ses_b" }));

    await store.mutateThreadSoft(
      "thr_a",
      (current) => ({ ...current, subtitle: "soft-A" }),
      100_000,
    );
    await store.mutateThreadSoft(
      "thr_b",
      (current) => ({ ...current, subtitle: "soft-B" }),
      100_000,
    );
    // Durable update wins over the pending soft for the same thread.
    await store.mutateThread("thr_a", (current) => ({ ...current, subtitle: "durable-A" }));

    const a = await store.getThread("thr_a");
    const b = await store.getThread("thr_b");
    assert.equal(a?.subtitle, "durable-A");
    assert.equal(b?.subtitle, "soft-B");

    await store.flush();
    assert.equal((await store.getThread("thr_a"))?.subtitle, "durable-A");
    assert.equal((await store.getThread("thr_b"))?.subtitle, "soft-B");
  });
});

test("v0.12 H3: mutateThreads aplica N cambios de lote y devuelve los hilos actualizados", async () => {
  await withTempDir("opencode-projects-v012-h3-", async (dir) => {
    const store = new ProjectStore(path.join(dir, "state.json"));
    await store.saveProject(makeProject());
    const ids: string[] = [];
    for (let i = 0; i < 20; i += 1) {
      const id = `thr_${String(i).padStart(2, "0")}`;
      ids.push(id);
      await store.saveThread(makeThread({ id, sessionID: `ses_${id}`, status: "idle" }));
    }

    const updated = await store.mutateThreads(ids, (current) => ({
      ...current,
      status: "resolved",
      subtitle: "Resuelto (lote)",
      updatedAt: 9000,
    }));

    assert.equal(updated.length, 20);
    const persisted = await store.listThreads("proj_1");
    assert.equal(persisted.length, 20);
    for (const thread of persisted) {
      assert.equal(thread.status, "resolved");
      assert.equal(thread.subtitle, "Resuelto (lote)");
    }
  });
});

test("v0.12 H3: mutateThreads no escribe nada cuando ningún hilo cambia (no-op)", async () => {
  await withTempDir("opencode-projects-v012-h3-noop-", async (dir) => {
    const filePath = path.join(dir, "state.json");
    const store = new ProjectStore(filePath);
    await store.saveProject(makeProject());
    await store.saveThread(makeThread({ id: "thr_a", sessionID: "ses_a", status: "idle" }));

    const before = await fs.stat(filePath);
    const result = await store.mutateThreads(["thr_a"], () => undefined);

    assert.deepEqual(result, []);
    const after = await fs.stat(filePath);
    assert.equal(after.mtimeMs, before.mtimeMs);
  });
});

test("v0.12 H5: listWorkspaceThreads proyecta campos ligeros y descarta los pesados", async () => {
  await withTempDir("opencode-projects-v012-h5-", async (dir) => {
    const store = new ProjectStore(path.join(dir, "state.json"));
    await store.saveProject(makeProject());
    await store.saveThread(
      makeThread({
        id: "thr_heavy",
        sessionID: "ses_heavy",
        status: "waiting_on_you",
        waitingReason: "Revisar PR",
        prUrl: "https://github.com/rechedev9/x/pull/1",
        prNumber: 1,
        prInfo: makePrInfo({ checkStatus: "failing" }),
        branch: "feat/x",
        touchedFiles: Array.from({ length: 60 }, (_, i) => `src/file-${i}.ts`),
        usage: { inputTokens: 5000, outputTokens: 1000, costUsd: 0.05 },
        dependsOn: ["thr_other"],
        model: "deepseek/deepseek-v4-pro",
        isolate: true,
        lastReportedSummary: "Resumen del hilo",
      }),
    );

    const projected = await store.listWorkspaceThreads();
    assert.equal(projected.length, 1);
    const thread = projected[0];
    assert.equal(thread.id, "thr_heavy");
    assert.equal(thread.status, "waiting_on_you");
    assert.equal(thread.waitingReason, "Revisar PR");
    assert.equal(thread.prNumber, 1);
    assert.equal(thread.branch, "feat/x");
    // Heavy fields are absent from the projection.
    assert.equal(Object.hasOwn(thread, "touchedFiles"), false);
    assert.equal(Object.hasOwn(thread, "usage"), false);
    assert.equal(Object.hasOwn(thread, "dependsOn"), false);
    assert.equal(Object.hasOwn(thread, "model"), false);
    assert.equal(Object.hasOwn(thread, "isolate"), false);
  });
});

test("v0.12 I4: un lock huérfano (pid muerto o antiguo) se rompe y se libera al cerrar", async () => {
  await withTempDir("opencode-projects-v012-lock-stale-", async (dir) => {
    const filePath = path.join(dir, "state.json");
    const lockPath = `${filePath}.lock`;
    // Dead pid → stale.
    await fs.writeFile(lockPath, JSON.stringify({ pid: 999_999_999, createdAt: Date.now() }), "utf8");
    const release = await acquireFileLock(filePath);
    await release();
    await assert.rejects(fs.access(lockPath));

    // Lock de otro host más antiguo que el TTL → caducado (su PID no se puede comprobar aquí).
    await fs.writeFile(
      lockPath,
      JSON.stringify({ pid: process.pid, createdAt: Date.now() - 60_000, host: "otro-equipo" }),
      "utf8",
    );
    const release2 = await acquireFileLock(filePath);
    await release2();
    await assert.rejects(fs.access(lockPath));
  });
});

test("v0.12 I4: un lock recién creado y aún vacío pertenece a un escritor vivo y no se rompe", async () => {
  await withTempDir("opencode-projects-v012-lock-fresh-", async (dir) => {
    const filePath = path.join(dir, "state.json");
    const lockPath = `${filePath}.lock`;
    await fs.writeFile(lockPath, "", "utf8");

    let acquired = false;
    const pending = acquireFileLock(filePath).then((release) => {
      acquired = true;
      return release;
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(acquired, false, "a fresh empty lock must not be treated as orphaned");
    assert.equal(await fs.readFile(lockPath, "utf8"), "");

    await fs.rm(lockPath, { force: true });
    const release = await pending;
    assert.equal(acquired, true);
    await release();
    await assert.rejects(fs.access(lockPath));
  });
});

test("v0.12 I4: dos procesos escribiendo state.json no pierden ninguna escritura", async () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const storePath = path.join(repoRoot, "src", "store.ts");
  const storeUrl = pathToFileURL(storePath).href;

  await withTempDir("opencode-projects-v012-lock-race-", async (dir) => {
    const statePath = path.join(dir, "state.json");
    const readyPath = path.join(dir, "ready.txt");

    const baseThreads: Record<string, unknown> = {};
    for (let i = 0; i < 200; i += 1) {
      baseThreads[`thr_base_${i}`] = {
        id: `thr_base_${i}`,
        projectID: "proj_1",
        sessionID: `ses_base_${i}`,
        title: `base-${i}`,
        goal: "g",
        status: "idle",
        subtitle: "s",
        directory: "X",
        createdAt: 1,
        updatedAt: 1,
      };
    }
    await fs.writeFile(
      statePath,
      JSON.stringify(
        {
          version: 1,
          projects: {
            proj_1: {
              id: "proj_1",
              name: "Alpha",
              goal: "g",
              directory: "X",
              coordinatorSessionID: "ses_coord_1",
              instructions: "",
              pinned: true,
              paused: false,
              contextItems: [],
              memory: [],
              artifacts: [],
              createdAt: 1000,
              updatedAt: 1000,
            },
          },
          threads: baseThreads,
        },
        null,
        2,
      ),
      "utf8",
    );

    const workerSource = `import { ProjectStore } from ${JSON.stringify(storeUrl)};
import fs from "node:fs/promises";
const statePath = process.argv[2];
const prefix = process.argv[3];
const count = Number(process.argv[4] ?? "15");
const readyPath = process.argv[5];
await fs.appendFile(readyPath, prefix + "\\n");
for (let i = 0; i < 500; i += 1) {
  const content = await fs.readFile(readyPath, "utf8");
  if (content.split("\\n").filter(Boolean).length >= 2) break;
  await new Promise((r) => setTimeout(r, 5));
}
const store = new ProjectStore(statePath);
for (let i = 0; i < count; i += 1) {
  const id = \`thr_\${prefix}_\${i}\`;
  await store.saveThread({
    id, projectID: "proj_1", sessionID: \`ses_\${prefix}_\${i}\`,
    title: \`\${prefix}-\${i}\`, goal: "g", status: "idle", subtitle: "s",
    directory: "X", createdAt: 5000 + i, updatedAt: 5000 + i,
  });
}
console.log(JSON.stringify({ prefix, done: count }));
`;

    const workerPath = path.join(dir, "worker.ts");
    await fs.writeFile(workerPath, workerSource, "utf8");

    const perWorker = 15;
    const runWorker = (prefix: string): Promise<string> =>
      new Promise((resolve, reject) => {
        const child = spawn(
          process.execPath,
          ["--experimental-strip-types", workerPath, statePath, prefix, String(perWorker), readyPath],
          { stdio: ["ignore", "pipe", "pipe"] },
        );
        let out = "";
        let err = "";
        child.stdout.on("data", (chunk) => {
          out += String(chunk);
        });
        child.stderr.on("data", (chunk) => {
          err += String(chunk);
        });
        child.on("exit", (code) => {
          if (code === 0) resolve(out.trim());
          else reject(new Error(`worker ${prefix} exit ${code}: ${err}`));
        });
      });

    await Promise.all([runWorker("a"), runWorker("b")]);

    const finalRaw = await fs.readFile(statePath, "utf8");
    const final = JSON.parse(finalRaw);
    const savedIDs = Object.keys(final.threads);
    const aCount = savedIDs.filter((id) => id.startsWith("thr_a_")).length;
    const bCount = savedIDs.filter((id) => id.startsWith("thr_b_")).length;
    const baseCount = savedIDs.filter((id) => id.startsWith("thr_base_")).length;

    assert.equal(aCount, perWorker, `esperaba ${perWorker} hilos del worker a`);
    assert.equal(bCount, perWorker, `esperaba ${perWorker} hilos del worker b`);
    assert.equal(baseCount, 200, "los hilos base deben conservarse");

    const leftovers = (await fs.readdir(dir)).filter(
      (name) => name.endsWith(".lock") || name.endsWith(".tmp"),
    );
    assert.deepEqual(leftovers, []);
  });
});

function createMockHarness(directory: string) {
  const sessions = new Map<string, SessionInfo>();
  const handlers: RpcHandlerMap = {};
  const rpcEvents: Array<{ name: string; payload: unknown }> = [];

  let closed = false;
  let waitingResolve: (() => void) | undefined;

  const ctx: ProjectsPluginContext = {
    location: { directory },
    session: {
      create: async () => makeSessionInfo("ses_created_1", directory),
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
        if (!sessions.has(input.sessionID)) {
          throw new Error(`SessionNotFoundError: ${input.sessionID}`);
        }
        return {
          id: "msg_user_1",
          sessionID: input.sessionID,
          time: { created: Date.now() },
          type: "user",
          payload: { text: input.text },
          delivery: "queue",
        };
      },
      synthetic: async (input) => ({
        id: "msg_syn_1",
        sessionID: input.sessionID,
        time: { created: Date.now() },
        type: "synthetic",
        payload: { text: input.text },
        delivery: "queue",
      }),
      interrupt: async () => ({ interrupted: true }),
      update: async () => undefined,
      context: async () => [],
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
      transform: async (transform) => {
        await transform({
          list: () => [],
          get: () => undefined,
          namespace: () => undefined,
          add: () => undefined,
          update: () => undefined,
          remove: () => undefined,
        });
        return { dispose: async () => undefined };
      },
      hook: async () => ({ dispose: async () => undefined }),
    },
    rpc: {
      register: async (definition, registeredHandlers) => {
        if (definition.id === ProjectsRpc.id) {
          for (const [name, fn] of Object.entries(registeredHandlers)) {
            if (typeof fn === "function") {
              handlers[name] = (input, context) =>
                Promise.resolve(Reflect.apply(fn, undefined, [input, context]));
            }
          }
        }
        return {
          dispose: async () => undefined,
          events: {
            emit: async (...args) => {
              const [name, payload] = args;
              rpcEvents.push({ name: String(name), payload });
            },
          },
        };
      },
    },
    event: {
      subscribe: (subOptions) => {
        const signal = subOptions?.signal;
        return {
          async *[Symbol.asyncIterator]() {
            while (!signal?.aborted && !closed) {
              await new Promise<void>((resolve) => {
                waitingResolve = resolve;
                signal?.addEventListener("abort", () => resolve(), { once: true });
              });
            }
          },
        };
      },
    },
  };

  const callRpc = async (method: string, input: unknown): Promise<unknown> => {
    const handler = handlers[method];
    assert.ok(handler, `RPC handler "${method}" must be registered`);
    const controller = new AbortController();
    return handler(input, {
      signal: controller.signal,
      error: (type, message, data) => ({ __rpcError: true, type, message, data }),
    });
  };

  const closeEvents = () => {
    closed = true;
    if (waitingResolve) {
      const resolve = waitingResolve;
      waitingResolve = undefined;
      resolve();
    }
  };

  return { ctx, sessions, rpcEvents, callRpc, closeEvents };
}

test("v0.12 H1: refreshPrStatus no escribe cuando el PR no cambia y sí cuando cambia", async () => {
  await withTempDir("opencode-projects-v012-h1-", async (dir) => {
    const store = new ProjectStore(path.join(dir, "state.json"));
    await store.saveProject(makeProject({ directory: dir }));
    await store.saveThread(
      makeThread({
        id: "thr_pr",
        sessionID: "ses_worker_pr",
        directory: dir,
        status: "working",
        prUrl: "https://github.com/rechedev9/opencode-loom/pull/77",
        prNumber: 77,
        prInfo: makePrInfo({ state: "OPEN", checkStatus: "passing", checkedAt: 1000 }),
      }),
    );

    let returnedState: ThreadPrInfo["state"] = "OPEN";
    let returnedCheckStatus: ThreadPrInfo["checkStatus"] = "passing";
    const harness = createMockHarness(dir);
    const dispose = await setupProjectsPlugin(harness.ctx, store, {
      now: () => 5000,
      prWatcherIntervalMs: 3_600_000,
      autoResolveIntervalMs: 3_600_000,
      snoozeCheckIntervalMs: 3_600_000,
      notificationBatchWindowMs: 0,
      fetchPrInfo: async () =>
        makePrInfo({
          state: returnedState,
          checkStatus: returnedCheckStatus,
          checkedAt: 2000,
        }),
    });
    try {
      // Idle poll: identical PR state → no write, prInfo.checkedAt stays at 1000.
      const noChange = await harness.callRpc("refreshPrStatus", { projectID: "proj_1" });
      assert.deepEqual(noChange, { updated: 0, threads: [] });
      const unchanged = await store.getThread("thr_pr");
      assert.equal(unchanged?.prInfo?.checkedAt, 1000);
      assert.equal(unchanged?.status, "working");

      // Real change: check status flips to failing → transition to waiting_on_you.
      returnedState = "OPEN";
      returnedCheckStatus = "failing";
      const changed = await harness.callRpc("refreshPrStatus", { projectID: "proj_1" });
      assert.ok(typeof changed === "object" && changed !== null);
      assert.equal(Reflect.get(changed, "updated"), 1);
      const changedThreads = Reflect.get(changed, "threads");
      assert.ok(Array.isArray(changedThreads));
      assert.equal(changedThreads.length, 1);
      assert.equal(Reflect.get(changedThreads[0], "status"), "waiting_on_you");
      const updated = await store.getThread("thr_pr");
      assert.equal(updated?.status, "waiting_on_you");
      assert.equal(updated?.prInfo?.checkStatus, "failing");
    } finally {
      harness.closeEvents();
      await dispose();
    }
  });
});
