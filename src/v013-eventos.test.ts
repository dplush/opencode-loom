import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { Plugin } from "@opencode/plugin";
import { normalizeRepoFilePath } from "./queue.ts";
import { createSessionEventQueue } from "./events.ts";
import {
  setupProjectsPlugin,
  type ProjectsPluginContext,
  type ProjectsPluginOptions,
} from "./index.ts";
import { prop, readBool } from "./server-helpers.ts";
import { ProjectStore } from "./store.ts";
import type { ProjectRecord, ThreadRecord } from "./types.ts";

type SessionInfo = Awaited<ReturnType<Plugin.Context["session"]["get"]>>;
type ContextMessages = Awaited<ReturnType<Plugin.Context["session"]["context"]>>;

interface MockEvent {
  readonly type: string;
  readonly sessionID?: string;
  readonly data?: Record<string, unknown>;
}

interface RpcEventRecord {
  readonly name: string;
  readonly payload: unknown;
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => undefined;
  let reject: (reason: unknown) => void = () => undefined;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function withTempDir(prefix: string, run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  try {
    await run(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

async function settleTicks(count = 30): Promise<void> {
  for (let index = 0; index < count; index += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

async function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function waitForFile(filePath: string, timeoutMs = 3000): Promise<void> {
  const startedAt = Date.now();
  while (true) {
    try {
      await fs.access(filePath);
      return;
    } catch {
      /* keep waiting */
    }
    if (Date.now() - startedAt > timeoutMs) throw new Error(`Timed out waiting for ${filePath}`);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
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

function makeProject(overrides: Partial<ProjectRecord> = {}): ProjectRecord {
  return {
    id: "proj_1",
    name: "Alpha",
    goal: "Objetivo",
    directory: "C:\\Repos\\Alpha",
    coordinatorSessionID: "ses_coord_1",
    instructions: "Instrucciones",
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
    title: "Worker",
    goal: "Trabajo",
    status: "working",
    subtitle: "En curso",
    directory: "C:\\Repos\\Alpha",
    createdAt: 1000,
    updatedAt: 2000,
    ...overrides,
  };
}

interface Channel {
  readonly queue: MockEvent[];
  ended: boolean;
  wake: (() => void) | undefined;
}

function createChannel(): Channel {
  return {
    queue: [],
    ended: false,
    wake: undefined,
  };
}

function createHarness(directory: string, initialNow = 20_000) {
  const sessions = new Map<string, SessionInfo>();
  const contextBySession = new Map<string, ContextMessages>();
  const prompts: Array<{ readonly sessionID: string; readonly text: string }> = [];
  const interrupts: Array<{ readonly sessionID: string; readonly resume?: boolean | null }> = [];
  const createdSessions: SessionInfo[] = [];
  const rpcHandlers = new Map<
    string,
    (
      input: unknown,
      context: {
        readonly signal: AbortSignal;
        readonly error: (type: string, message: string, data?: unknown) => unknown;
      },
    ) => Promise<unknown>
  >();
  const rpcEvents: RpcEventRecord[] = [];
  const rpcWaiters: Array<{
    readonly predicate: (event: RpcEventRecord) => boolean;
    readonly resolve: (event: RpcEventRecord) => void;
  }> = [];
  const failInterruptSessions = new Set<string>();
  const contextCallCounts = new Map<string, number>();
  const contextWaiters: Array<{
    readonly sessionID: string;
    readonly count: number;
    readonly resolve: () => void;
  }> = [];
  const createdWaiters: Array<(info: SessionInfo) => void> = [];
  const promptWaiters: Array<{ readonly count: number; readonly resolve: () => void }> = [];
  let customContext:
    | ((sessionID: string) => Promise<ContextMessages | undefined> | ContextMessages | undefined)
    | undefined;
  let toolBeforeHandler: ((event: Record<string, unknown>) => Promise<void>) | undefined;
  let currentChannel: Channel | undefined;
  let subscriptionCount = 0;
  const subscriptionWaiters: Array<{ readonly count: number; readonly resolve: () => void }> = [];
  let currentNow = initialNow;
  let createdConsumed = 0;

  const notifyContextWaiters = (): void => {
    for (let index = contextWaiters.length - 1; index >= 0; index -= 1) {
      const waiter = contextWaiters[index];
      if (!waiter) continue;
      const calls = contextCallCounts.get(waiter.sessionID) ?? 0;
      if (calls >= waiter.count) {
        contextWaiters.splice(index, 1);
        waiter.resolve();
      }
    }
  };

  const notifySubscriptionWaiters = (): void => {
    for (let index = subscriptionWaiters.length - 1; index >= 0; index -= 1) {
      const waiter = subscriptionWaiters[index];
      if (!waiter) continue;
      if (subscriptionCount >= waiter.count) {
        subscriptionWaiters.splice(index, 1);
        waiter.resolve();
      }
    }
  };

  const subscribeEvents: ProjectsPluginContext["event"]["subscribe"] = (subOptions) => {
    const signal = subOptions?.signal;
    const channel = createChannel();
    currentChannel = channel;
    subscriptionCount += 1;
    notifySubscriptionWaiters();
    return {
      async *[Symbol.asyncIterator]() {
        while (!signal?.aborted && !channel.ended) {
          if (channel.queue.length === 0) {
            await new Promise<void>((resolve) => {
              channel.wake = resolve;
              signal?.addEventListener("abort", () => resolve(), { once: true });
            });
            channel.wake = undefined;
            continue;
          }
          const next = channel.queue.shift();
          if (!next) continue;
          if (!subOptions?.types || subOptions.types.some((allowed) => allowed === next.type)) {
            yield next;
          }
        }
      },
    };
  };

  const rpcRegister: ProjectsPluginContext["rpc"]["register"] = async (_definition, handlers) => {
    for (const [name, fn] of Object.entries(handlers)) {
      if (typeof fn === "function") {
        rpcHandlers.set(name, (input, context) =>
          Promise.resolve(Reflect.apply(fn, undefined, [input, context])),
        );
      }
    }
    return {
      dispose: async () => undefined,
      events: {
        emit: async (...args) => {
          const [name, payload] = args;
          const record: RpcEventRecord = { name: String(name), payload };
          rpcEvents.push(record);
          for (let index = rpcWaiters.length - 1; index >= 0; index -= 1) {
            const waiter = rpcWaiters[index];
            if (!waiter) continue;
            if (waiter.predicate(record)) {
              rpcWaiters.splice(index, 1);
              waiter.resolve(record);
            }
          }
        },
      },
    };
  };

  const ctx: ProjectsPluginContext = {
    location: { directory },
    session: {
      create: async (input) => {
        const targetDir = input?.location?.directory ?? directory;
        const id = `ses_created_${createdSessions.length + 1}`;
        const info = makeSessionInfo(id, targetDir);
        sessions.set(id, info);
        createdSessions.push(info);
        if (createdWaiters.length > 0) {
          const waiter = createdWaiters.shift();
          createdConsumed += 1;
          if (waiter) waiter(info);
        }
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
        for (let index = promptWaiters.length - 1; index >= 0; index -= 1) {
          const waiter = promptWaiters[index];
          if (!waiter) continue;
          if (prompts.length >= waiter.count) {
            promptWaiters.splice(index, 1);
            waiter.resolve();
          }
        }
        return {
          id: `msg_user_${prompts.length}`,
          sessionID: input.sessionID,
          time: { created: 1000 },
          type: "user",
          payload: { text: input.text },
          delivery: "queue",
        };
      },
      synthetic: async (input) => {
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
        if (failInterruptSessions.has(input.sessionID)) throw new Error("interrupt failed");
        return { interrupted: true };
      },
      update: async () => undefined,
      context: async (input) => {
        const previous = contextCallCounts.get(input.sessionID) ?? 0;
        contextCallCounts.set(input.sessionID, previous + 1);
        notifyContextWaiters();
        const custom = customContext ? await customContext(input.sessionID) : undefined;
        if (custom !== undefined) return custom;
        if (!sessions.has(input.sessionID)) throw new Error(`SessionNotFoundError: ${input.sessionID}`);
        return contextBySession.get(input.sessionID) ?? [];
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
      hook: async (name, handler) => {
        if (name === "execute.before") {
          toolBeforeHandler = async (event) => {
            await Reflect.apply(handler, undefined, [event]);
          };
        }
        return { dispose: async () => undefined };
      },
    },
    rpc: {
      register: rpcRegister,
    },
    event: {
      subscribe: subscribeEvents,
    },
  };

  const pushEvent = (event: MockEvent): void => {
    if (!currentChannel || currentChannel.ended) throw new Error("No active event subscription");
    currentChannel.queue.push(event);
    const wake = currentChannel.wake;
    if (wake) wake();
  };

  const disconnectEvents = (): void => {
    if (!currentChannel) throw new Error("No active event subscription");
    currentChannel.ended = true;
    const wake = currentChannel.wake;
    if (wake) wake();
    currentChannel = undefined;
  };

  const waitForRpc = (predicate: (event: RpcEventRecord) => boolean): Promise<RpcEventRecord> => {
    const existing = rpcEvents.find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve) => {
      rpcWaiters.push({ predicate, resolve });
    });
  };

  const waitForContextCalls = (sessionID: string, count: number): Promise<void> => {
    const current = contextCallCounts.get(sessionID) ?? 0;
    if (current >= count) return Promise.resolve();
    return new Promise((resolve) => {
      contextWaiters.push({ sessionID, count, resolve });
    });
  };

  const waitForSubscriptionCount = (count: number): Promise<void> => {
    if (subscriptionCount >= count) return Promise.resolve();
    return new Promise((resolve) => {
      subscriptionWaiters.push({ count, resolve });
    });
  };

  const waitForCreatedSession = (): Promise<SessionInfo> => {
    if (createdConsumed < createdSessions.length) {
      const info = createdSessions[createdConsumed];
      createdConsumed += 1;
      if (info) return Promise.resolve(info);
    }
    return new Promise((resolve) => {
      createdWaiters.push(resolve);
    });
  };

  const waitForPromptCount = (count: number): Promise<void> => {
    if (prompts.length >= count) return Promise.resolve();
    return new Promise((resolve) => {
      promptWaiters.push({ count, resolve });
    });
  };

  const triggerToolBefore = async (input: {
    readonly tool: string;
    readonly sessionID: string;
    readonly input: unknown;
  }): Promise<void> => {
    if (!toolBeforeHandler) throw new Error("execute.before hook not registered");
    await toolBeforeHandler({
      tool: input.tool,
      sessionID: input.sessionID,
      input: input.input,
      codemode: false,
      agent: "project-worker",
      messageID: "msg_1",
      id: "call_1",
    });
  };

  const callRpc = async (method: string, input: unknown): Promise<unknown> => {
    const handler = rpcHandlers.get(method);
    if (!handler) throw new Error(`RPC handler "${method}" not registered`);
    const controller = new AbortController();
    return handler(input, {
      signal: controller.signal,
      error: (type, message, data) => ({ __rpcError: true, type, message, data }),
    });
  };

  const baseOptions = (overrides: Partial<ProjectsPluginOptions> = {}): ProjectsPluginOptions => ({
    now: () => currentNow,
    snoozeCheckIntervalMs: 3_600_000,
    prWatcherIntervalMs: 3_600_000,
    autoResolveIntervalMs: 3_600_000,
    notificationBatchWindowMs: 0,
    firstTurnSetup: false,
    reconnectBackoffMs: 0,
    reconnectMaxBackoffMs: 0,
    ...overrides,
  });

  return {
    ctx,
    sessions,
    contextBySession,
    prompts,
    interrupts,
    createdSessions,
    rpcEvents,
    failInterruptSessions,
    pushEvent,
    disconnectEvents,
    waitForRpc,
    waitForContextCalls,
    waitForSubscriptionCount,
    waitForCreatedSession,
    waitForPromptCount,
    triggerToolBefore,
    callRpc,
    setCustomContext: (
      handler:
        | ((sessionID: string) => Promise<ContextMessages | undefined> | ContextMessages | undefined)
        | undefined,
    ): void => {
      customContext = handler;
    },
    setNow: (value: number): void => {
      currentNow = value;
    },
    subscriptionCount: (): number => subscriptionCount,
    baseOptions,
  };
}

/* ---------------------------------------------------------------------------------------------
 * 1. Startup reconciliation always drains queues of owned, non-paused, non-archived projects.
 * ------------------------------------------------------------------------------------------- */

test("[v013][reconcile] arranque drena la cola aunque ningún hilo cambie", async () => {
  await withTempDir("opencode-projects-v013-drain-", async (dir) => {
    const store = new ProjectStore(path.join(dir, "state.json"));
    await store.saveProject(makeProject({ id: "proj_paused", directory: dir, paused: true }));
    await store.saveProject(makeProject({ id: "proj_arch", directory: dir, archived: true }));
    await store.saveProject(makeProject({ id: "proj_active", directory: dir }));
    await store.saveThread(
      makeThread({
        id: "thr_paused",
        projectID: "proj_paused",
        sessionID: "",
        status: "queued",
        subtitle: "En cola...",
        directory: dir,
      }),
    );
    await store.saveThread(
      makeThread({
        id: "thr_arch",
        projectID: "proj_arch",
        sessionID: "",
        status: "queued",
        subtitle: "En cola...",
        directory: dir,
      }),
    );
    await store.saveThread(
      makeThread({
        id: "thr_active",
        projectID: "proj_active",
        sessionID: "",
        status: "queued",
        subtitle: "En cola...",
        directory: dir,
      }),
    );
    const harness = createHarness(dir);
    const dispose = await setupProjectsPlugin(harness.ctx, store, harness.baseOptions());
    try {
      const started = await withTimeout(
        harness.waitForCreatedSession().then(() => true),
        400,
        "the queued thread must be drained at startup",
      );
      assert.equal(started, true);
      // The session exists before the state is saved, and saving waits on the disk.
      const deadline = Date.now() + 3000;
      while ((await store.getThread("thr_active"))?.status !== "working" && Date.now() < deadline) {
        await settleTicks(1);
      }
      assert.equal((await store.getThread("thr_active"))?.status, "working");
      assert.equal((await store.getThread("thr_paused"))?.status, "queued");
      assert.equal((await store.getThread("thr_arch"))?.status, "queued");
    } finally {
      await dispose();
    }
  });
});

/* ---------------------------------------------------------------------------------------------
 * 2. Reconnect triggers serialized reconciliation that ignores idle messages from older turns.
 * ------------------------------------------------------------------------------------------- */

test("[v013][reconnect] reconcilia tras reconexión y solo acepta idle posterior al inicio del turno", async () => {
  await withTempDir("opencode-projects-v013-reconnect-", async (dir) => {
    const store = new ProjectStore(path.join(dir, "state.json"));
    await store.saveProject(makeProject({ id: "proj_1", directory: dir }));
    await store.saveThread(
      makeThread({
        id: "thr_1",
        projectID: "proj_1",
        sessionID: "ses_w",
        status: "working",
        subtitle: "Trabajando",
        rateLimitedUntil: 1000,
        directory: dir,
      }),
    );
    const harness = createHarness(dir, 20_000);
    harness.sessions.set("ses_w", makeSessionInfo("ses_w", dir));
    harness.contextBySession.set("ses_w", []);
    const dispose = await setupProjectsPlugin(harness.ctx, store, harness.baseOptions());
    try {
      await withTimeout(
        harness.waitForContextCalls("ses_w", 1),
        500,
        "startup reconcile must inspect working threads",
      );
      await settleTicks();

      harness.pushEvent({ type: "session.execution.started", sessionID: "ses_w" });
      await withTimeout(
        harness.waitForRpc(
          (event) =>
            event.name === "updated" &&
            prop(event.payload, "reason") === "thread_started" &&
            prop(event.payload, "threadID") === "thr_1",
        ),
        500,
        "turn start must be recorded before reconnecting",
      );
      assert.equal((await store.getThread("thr_1"))?.status, "working");

      // Stale idle from a previous turn (5000 < turn start 20000) must not finish the thread.
      harness.contextBySession.set("ses_w", [
        { id: "m_old_idle", type: "idle", outcome: "succeeded", time: { created: 5000 } },
      ]);
      harness.disconnectEvents();
      await withTimeout(
        harness.waitForSubscriptionCount(2),
        500,
        "plugin must resubscribe after the stream closes",
      );
      await withTimeout(
        harness.waitForContextCalls("ses_w", 2),
        500,
        "reconnect must trigger reconciliation",
      );
      await settleTicks();
      assert.equal(
        (await store.getThread("thr_1"))?.status,
        "working",
        "an idle message older than the turn start must not terminate the thread",
      );
      assert.equal(
        harness.rpcEvents.some(
          (event) =>
            event.name === "updated" &&
            prop(event.payload, "reason") === "thread_reconciled" &&
            prop(event.payload, "threadID") === "thr_1",
        ),
        false,
      );

      // A final idle after the turn start does finish the thread.
      harness.contextBySession.set("ses_w", [
        { id: "m_new_idle", type: "idle", outcome: "succeeded", time: { created: 25_000 } },
      ]);
      harness.disconnectEvents();
      await withTimeout(
        harness.waitForSubscriptionCount(3),
        500,
        "plugin must resubscribe again",
      );
      await withTimeout(
        harness.waitForRpc(
          (event) =>
            event.name === "updated" &&
            prop(event.payload, "reason") === "thread_reconciled" &&
            prop(event.payload, "threadID") === "thr_1",
        ),
        800,
        "reconnect reconciliation must finish the thread on a fresh idle message",
      );
      const finished = await store.getThread("thr_1");
      assert.ok(finished);
      assert.equal(finished.status, "idle");
      assert.equal(finished.subtitle, "Turno terminado");
    } finally {
      await dispose();
    }
  });
});

test("[v013][reconnect] las reconciliaciones no se solapan", async () => {
  await withTempDir("opencode-projects-v013-overlap-", async (dir) => {
    const store = new ProjectStore(path.join(dir, "state.json"));
    await store.saveProject(makeProject({ id: "proj_1", directory: dir }));
    await store.saveThread(
      makeThread({ id: "thr_1", projectID: "proj_1", sessionID: "ses_w", directory: dir }),
    );
    const harness = createHarness(dir);
    harness.sessions.set("ses_w", makeSessionInfo("ses_w", dir));
    const gate = createDeferred<void>();
    const entered = createDeferred<void>();
    let activeContextCalls = 0;
    let maxActiveContextCalls = 0;
    let totalContextCalls = 0;
    harness.setCustomContext(async () => {
      totalContextCalls += 1;
      if (totalContextCalls === 1) return [];
      activeContextCalls += 1;
      maxActiveContextCalls = Math.max(maxActiveContextCalls, activeContextCalls);
      entered.resolve(undefined);
      await gate.promise;
      activeContextCalls -= 1;
      return [];
    });
    const dispose = await setupProjectsPlugin(harness.ctx, store, harness.baseOptions());
    try {
      await settleTicks();
      harness.disconnectEvents();
      await withTimeout(harness.waitForSubscriptionCount(2), 500, "first reconnect");
      await settleTicks();
      harness.disconnectEvents();
      await withTimeout(harness.waitForSubscriptionCount(3), 500, "second reconnect");
      await settleTicks();
      await withTimeout(entered.promise, 5000, "first reconcile pass");
      await settleTicks();
      assert.equal(maxActiveContextCalls, 1, "reconcile passes must never overlap");
      gate.resolve(undefined);
      await settleTicks();
    } finally {
      gate.resolve(undefined);
      await dispose();
    }
  });
});

/* ---------------------------------------------------------------------------------------------
 * 3. Per-session serial queue, cross-session parallelism, cleanup, isolated errors and drain.
 * ------------------------------------------------------------------------------------------- */

test("[v013][queue] en serie por sesión, en paralelo entre sesiones, errores aislados y sin fugas", async () => {
  const gates = new Map<string, Deferred<void>>();
  const started: string[] = [];
  const queue = createSessionEventQueue({
    run: async (event) => {
      started.push(event.type);
      const gate = gates.get(event.type);
      if (gate) await gate.promise;
      if (event.type === "boom") throw new Error("handler failed");
    },
    sessionIDFor: (event) => event.sessionID,
    isStopped: () => false,
  });
  const gateA1 = createDeferred<void>();
  const gateB1 = createDeferred<void>();
  gates.set("A1", gateA1);
  gates.set("B1", gateB1);

  const eventA1 = { type: "A1", sessionID: "a" };
  const eventA2 = { type: "A2", sessionID: "a" };
  const eventB1 = { type: "B1", sessionID: "b" };
  const taskA1 = queue.dispatch(eventA1);
  const taskA2 = queue.dispatch(eventA2);
  const taskB1 = queue.dispatch(eventB1);
  await settleTicks(5);
  assert.deepEqual(started, ["A1", "B1"], "second event of session a waits while session b runs");

  gateA1.resolve(undefined);
  await taskA1;
  await settleTicks(5);
  assert.deepEqual(started, ["A1", "B1", "A2"]);
  gateB1.resolve(undefined);
  await Promise.all([taskA2, taskB1]);
  await settleTicks(3);
  assert.equal(queue.pendingCount(), 0);
  assert.equal(queue.pendingSessionCount(), 0);

  const boomTask = queue.dispatch({ type: "boom", sessionID: "c" });
  const afterBoomTask = queue.dispatch({ type: "ok", sessionID: "c" });
  await Promise.all([boomTask, afterBoomTask]);
  await settleTicks(3);
  assert.equal(started.includes("ok"), true, "a failing event must not break its session queue");
  assert.equal(queue.pendingCount(), 0);
  assert.equal(queue.pendingSessionCount(), 0);

  const slowGate = createDeferred<void>();
  gates.set("slow", slowGate);
  const slowTask = queue.dispatch({ type: "slow", sessionID: "d" });
  await settleTicks(3);
  let drained = false;
  const drainWait = queue.drain(1000).then(() => {
    drained = true;
  });
  await settleTicks(3);
  assert.equal(drained, false, "drain must wait for in-flight events");
  slowGate.resolve(undefined);
  await slowTask;
  await drainWait;
  assert.equal(drained, true);

  const stuckGate = createDeferred<void>();
  gates.set("stuck", stuckGate);
  const stuckTask = queue.dispatch({ type: "stuck", sessionID: "e" });
  await settleTicks(3);
  await withTimeout(queue.drain(20), 400, "drain must be bounded by its timeout");
  assert.equal(queue.pendingCount(), 1);
  stuckGate.resolve(undefined);
  await stuckTask;
  await settleTicks(3);
  assert.equal(queue.pendingCount(), 0);
  assert.equal(queue.pendingSessionCount(), 0);
});

test("[v013][queue] eventos de sesiones distintas avanzan en paralelo con verify largo", async () => {
  await withTempDir("opencode-projects-v013-parallel-", async (dir) => {
    const store = new ProjectStore(path.join(dir, "state.json"));
    await store.saveProject(
      makeProject({
        id: "proj_1",
        directory: dir,
        verifyCommand:
          "node -e \"const fs=require('fs');fs.writeFileSync('verify-started','1');setInterval(()=>{if(fs.existsSync('release-verify'))process.exit(0)},20)\"",
      }),
    );
    await store.saveThread(
      makeThread({
        id: "thr_a",
        projectID: "proj_1",
        sessionID: "ses_a",
        status: "working",
        directory: dir,
        touchedFiles: [path.join(dir, "src", "a.ts")],
      }),
    );
    await store.saveThread(
      makeThread({
        id: "thr_b",
        projectID: "proj_1",
        sessionID: "ses_b",
        status: "working",
        directory: dir,
      }),
    );
    const harness = createHarness(dir);
    harness.sessions.set("ses_a", makeSessionInfo("ses_a", dir));
    harness.sessions.set("ses_b", makeSessionInfo("ses_b", dir));
    const releasePath = path.join(dir, "release-verify");
    const dispose = await setupProjectsPlugin(harness.ctx, store, harness.baseOptions());
    try {
      harness.pushEvent({ type: "session.execution.succeeded", sessionID: "ses_a" });
      await waitForFile(path.join(dir, "verify-started"));
      harness.pushEvent({ type: "permission.asked", sessionID: "ses_b" });
      await withTimeout(
        harness.waitForRpc(
          (event) =>
            event.name === "updated" &&
            prop(event.payload, "reason") === "thread_waiting" &&
            prop(event.payload, "threadID") === "thr_b",
        ),
        400,
        "session b must not wait for session a's long verify",
      );
      await fs.writeFile(releasePath, "go");
      await withTimeout(
        harness.waitForRpc(
          (event) =>
            event.name === "updated" &&
            prop(event.payload, "reason") === "thread_idle" &&
            prop(event.payload, "threadID") === "thr_a",
        ),
        2000,
        "session a must finish once verify succeeds",
      );
    } finally {
      await fs.writeFile(releasePath, "go").catch(() => undefined);
      await dispose();
    }
  });
});

test("[v013][queue] dispose espera eventos en vuelo pero acota un verify largo", async () => {
  await withTempDir("opencode-projects-v013-dispose-", async (dir) => {
    const store = new ProjectStore(path.join(dir, "state.json"));
    await store.saveProject(
      makeProject({
        id: "proj_1",
        directory: dir,
        verifyCommand:
          "node -e \"const fs=require('fs');fs.writeFileSync('dispose-verify-started','1');setInterval(()=>{if(fs.existsSync('release-dispose'))process.exit(0)},20)\"",
      }),
    );
    await store.saveThread(
      makeThread({
        id: "thr_slow",
        projectID: "proj_1",
        sessionID: "ses_slow",
        status: "working",
        directory: dir,
        touchedFiles: [path.join(dir, "src", "slow.ts")],
      }),
    );
    const harness = createHarness(dir);
    harness.sessions.set("ses_slow", makeSessionInfo("ses_slow", dir));
    const releasePath = path.join(dir, "release-dispose");
    const dispose = await setupProjectsPlugin(
      harness.ctx,
      store,
      harness.baseOptions({ disposeEventTimeoutMs: 40 }),
    );
    try {
      harness.pushEvent({ type: "session.execution.succeeded", sessionID: "ses_slow" });
      await waitForFile(path.join(dir, "dispose-verify-started"));
      await withTimeout(
        dispose(),
        500,
        "dispose must not wait indefinitely for a long verify",
      );
    } finally {
      await fs.writeFile(releasePath, "go").catch(() => undefined);
      await withTimeout(
        harness.waitForRpc(
          (event) =>
            event.name === "updated" &&
            prop(event.payload, "reason") === "thread_idle" &&
            prop(event.payload, "threadID") === "thr_slow",
        ),
        2000,
        "verify finishes after release",
      ).catch(() => undefined);
      await dispose();
    }
  });
});

/* ---------------------------------------------------------------------------------------------
 * 4. Double terminal events after a failed verify must not re-verify in the same turn.
 * ------------------------------------------------------------------------------------------- */

test("[v013][verify] succeeded + idle del mismo turno no re-verifican tras fallo", async () => {
  await withTempDir("opencode-projects-v013-double-", async (dir) => {
    const store = new ProjectStore(path.join(dir, "state.json"));
    await store.saveProject(
      makeProject({
        id: "proj_1",
        directory: dir,
        verifyCommand:
          "node -e \"require('fs').appendFileSync('verify-count.txt','x'); process.exit(1)\"",
      }),
    );
    await store.saveThread(
      makeThread({
        id: "thr_v",
        projectID: "proj_1",
        sessionID: "ses_v",
        status: "working",
        directory: dir,
        touchedFiles: [path.join(dir, "src", "v.ts")],
      }),
    );
    const harness = createHarness(dir);
    harness.sessions.set("ses_v", makeSessionInfo("ses_v", dir));
    const dispose = await setupProjectsPlugin(harness.ctx, store, harness.baseOptions());
    try {
      harness.pushEvent({ type: "session.execution.succeeded", sessionID: "ses_v" });
      await withTimeout(
        harness.waitForRpc(
          (event) =>
            event.name === "updated" &&
            prop(event.payload, "reason") === "thread_verify_failed" &&
            prop(event.payload, "threadID") === "thr_v",
        ),
        2000,
        "first verify failure must be recorded",
      );
      await withTimeout(harness.waitForPromptCount(1), 1000, "retry prompt must be sent");
      const afterFirst = await store.getThread("thr_v");
      assert.ok(afterFirst);
      assert.equal(afterFirst.status, "working");
      assert.equal(afterFirst.verifyAttempts, 1);

      harness.pushEvent({ type: "session.idle", sessionID: "ses_v" });
      harness.pushEvent({ type: "permission.asked", sessionID: "ses_v" });
      await withTimeout(
        harness.waitForRpc(
          (event) =>
            event.name === "updated" &&
            prop(event.payload, "reason") === "thread_waiting" &&
            prop(event.payload, "threadID") === "thr_v",
        ),
        1000,
        "barrier event must be processed after idle",
      );
      const afterSecond = await store.getThread("thr_v");
      assert.ok(afterSecond);
      assert.equal(afterSecond.verifyAttempts, 1, "same turn must not spend another verify attempt");
      assert.equal(harness.prompts.length, 1, "same turn must not send another retry prompt");
      const countFile = await fs.readFile(path.join(dir, "verify-count.txt"), "utf8");
      assert.equal(countFile.length, 1, "verify command must run exactly once in the turn");
    } finally {
      await dispose();
    }
  });
});

/* ---------------------------------------------------------------------------------------------
 * 5. Pause: failed interrupt does not park the thread; paused events do not resume to working.
 * ------------------------------------------------------------------------------------------- */

test("[v013][pause] si falla interrupt el hilo no se marca como parado", async () => {
  await withTempDir("opencode-projects-v013-pause-fail-", async (dir) => {
    const store = new ProjectStore(path.join(dir, "state.json"));
    await store.saveProject(makeProject({ id: "proj_1", directory: dir }));
    await store.saveThread(
      makeThread({ id: "thr_p", projectID: "proj_1", sessionID: "ses_p", status: "working", directory: dir }),
    );
    const harness = createHarness(dir);
    harness.sessions.set("ses_p", makeSessionInfo("ses_p", dir));
    harness.failInterruptSessions.add("ses_p");
    const dispose = await setupProjectsPlugin(harness.ctx, store, harness.baseOptions());
    try {
      const paused = await harness.callRpc("updateProject", { projectID: "proj_1", paused: true });
      assert.equal(prop(prop(paused, "snapshot"), "project") !== undefined, true);
      assert.equal(readBool(prop(prop(paused, "snapshot"), "project"), "paused"), true);
      const thread = await store.getThread("thr_p");
      assert.ok(thread);
      assert.equal(thread.status, "working", "failed interrupt must keep the thread working");
      assert.equal(thread.subtitle, "En curso");
      assert.equal(harness.interrupts.some((item) => item.sessionID === "ses_p"), true);
    } finally {
      await dispose();
    }
  });
});

test("[v013][pause] started, permission.replied y form.replied no dejan el hilo working en pausa", async () => {
  await withTempDir("opencode-projects-v013-pause-events-", async (dir) => {
    const store = new ProjectStore(path.join(dir, "state.json"));
    await store.saveProject(makeProject({ id: "proj_1", directory: dir, paused: true }));
    await store.saveThread(
      makeThread({
        id: "thr_pause",
        projectID: "proj_1",
        sessionID: "ses_pause",
        status: "waiting_on_you",
        waitingReason: "Esperando respuesta",
        subtitle: "Esperando respuesta",
        directory: dir,
      }),
    );
    const harness = createHarness(dir);
    harness.sessions.set("ses_pause", makeSessionInfo("ses_pause", dir));
    const dispose = await setupProjectsPlugin(harness.ctx, store, harness.baseOptions());
    try {
      harness.pushEvent({ type: "session.execution.started", sessionID: "ses_pause" });
      harness.pushEvent({ type: "permission.replied", sessionID: "ses_pause" });
      harness.pushEvent({ type: "form.replied", sessionID: "ses_pause" });
      harness.pushEvent({ type: "permission.asked", sessionID: "ses_pause" });
      await withTimeout(
        harness.waitForRpc(
          (event) =>
            event.name === "updated" &&
            prop(event.payload, "reason") === "thread_waiting" &&
            prop(event.payload, "threadID") === "thr_pause",
        ),
        1000,
        "barrier event must be processed",
      );
      const resumedEvents = harness.rpcEvents.filter(
        (event) =>
          event.name === "updated" &&
          prop(event.payload, "threadID") === "thr_pause" &&
          (prop(event.payload, "reason") === "thread_started" ||
            prop(event.payload, "reason") === "thread_resumed"),
      );
      assert.deepEqual(resumedEvents, [], "paused events must not revive the thread to working");
      assert.equal((await store.getThread("thr_pause"))?.status, "waiting_on_you");
    } finally {
      await dispose();
    }
  });
});

/* ---------------------------------------------------------------------------------------------
 * 6. deleteProject interrupts threads waiting for an answer or snoozed too.
 * ------------------------------------------------------------------------------------------- */

test("[v013][delete] deleteProject interrumpe working, waiting_on_you y snoozed con sesión", async () => {
  await withTempDir("opencode-projects-v013-delete-", async (dir) => {
    const store = new ProjectStore(path.join(dir, "state.json"));
    await store.saveProject(makeProject({ id: "proj_1", directory: dir }));
    await store.saveThread(
      makeThread({ id: "thr_w", projectID: "proj_1", sessionID: "ses_w", status: "working", directory: dir }),
    );
    await store.saveThread(
      makeThread({
        id: "thr_wait",
        projectID: "proj_1",
        sessionID: "ses_wait",
        status: "waiting_on_you",
        directory: dir,
      }),
    );
    await store.saveThread(
      makeThread({
        id: "thr_snooze",
        projectID: "proj_1",
        sessionID: "ses_snooze",
        status: "snoozed",
        snoozedUntil: 999_999,
        directory: dir,
      }),
    );
    const harness = createHarness(dir);
    harness.sessions.set("ses_w", makeSessionInfo("ses_w", dir));
    harness.sessions.set("ses_wait", makeSessionInfo("ses_wait", dir));
    harness.sessions.set("ses_snooze", makeSessionInfo("ses_snooze", dir));
    const dispose = await setupProjectsPlugin(harness.ctx, store, harness.baseOptions());
    try {
      const result = await harness.callRpc("deleteProject", { projectID: "proj_1" });
      assert.equal(readBool(result, "deleted"), true);
      const interrupted = new Set(harness.interrupts.map((item) => item.sessionID));
      assert.equal(interrupted.has("ses_w"), true);
      assert.equal(interrupted.has("ses_wait"), true);
      assert.equal(interrupted.has("ses_snooze"), true);
      assert.equal(await store.getProject("proj_1"), undefined);
    } finally {
      await dispose();
    }
  });
});

/* ---------------------------------------------------------------------------------------------
 * 7. Soft activity updater only touches activity fields and never revives a stale state.
 * ------------------------------------------------------------------------------------------- */

test("[v013][activity] updater suave solo toca campos de actividad y no revive un hilo no-working", async () => {
  await withTempDir("opencode-projects-v013-activity-", async (dir) => {
    const store = new ProjectStore(path.join(dir, "state.json"));
    await store.saveProject(makeProject({ id: "proj_1", directory: dir }));
    await store.saveThread(
      makeThread({
        id: "thr_1",
        projectID: "proj_1",
        sessionID: "ses_worker_1",
        status: "working",
        subtitle: "En curso",
        directory: dir,
        rateLimitedUntil: 50_000,
      }),
    );
    const harness = createHarness(dir, 20_000);
    harness.sessions.set("ses_worker_1", makeSessionInfo("ses_worker_1", dir));
    const dispose = await setupProjectsPlugin(harness.ctx, store, harness.baseOptions());
    try {
      await harness.triggerToolBefore({
        tool: "edit",
        sessionID: "ses_worker_1",
        input: { path: "src/a.ts" },
      });
      const afterWorking = await store.getThread("thr_1");
      assert.ok(afterWorking);
      assert.equal(afterWorking.status, "working");
      assert.equal(afterWorking.subtitle, "Editando src/a.ts");
      assert.deepEqual(afterWorking.touchedFiles, [normalizeRepoFilePath("src/a.ts", dir)]);
      assert.equal(afterWorking.rateLimitedUntil, 50_000, "activity must not clear rateLimitedUntil");
      assert.equal(afterWorking.updatedAt, 20_000);

      const originalSoft = store.mutateThreadSoft.bind(store);
      store.mutateThreadSoft = async (threadID, updater, flushDelayMs) => {
        await store.mutateThread(threadID, (current) => ({
          ...current,
          status: "idle",
          subtitle: "Turno terminado",
          rateLimitedUntil: 99_000,
          updatedAt: 21_000,
        }));
        harness.setNow(22_000);
        return originalSoft(threadID, updater, flushDelayMs);
      };
      try {
        await harness.triggerToolBefore({
          tool: "edit",
          sessionID: "ses_worker_1",
          input: { path: "src/b.ts" },
        });
      } finally {
        store.mutateThreadSoft = originalSoft;
      }
      const afterStale = await store.getThread("thr_1");
      assert.ok(afterStale);
      assert.equal(afterStale.status, "idle", "stale updater must not revive status to working");
      assert.equal(afterStale.subtitle, "Turno terminado", "stale updater must not change subtitle");
      assert.deepEqual(afterStale.touchedFiles, [
        normalizeRepoFilePath("src/a.ts", dir),
        normalizeRepoFilePath("src/b.ts", dir),
      ]);
      assert.equal(afterStale.rateLimitedUntil, 99_000);
      assert.equal(afterStale.updatedAt, 22_000);

      await store.mutateProject("proj_1", (project) => ({ ...project, paused: true }));
      const eventsBefore = harness.rpcEvents.length;
      await harness.triggerToolBefore({
        tool: "read",
        sessionID: "ses_worker_1",
        input: { path: "src/c.ts" },
      });
      const afterRead = await store.getThread("thr_1");
      assert.ok(afterRead);
      assert.equal(afterRead.status, "idle");
      assert.equal(afterRead.subtitle, "Turno terminado");
      assert.equal(afterRead.updatedAt, 22_000);
      assert.equal(harness.rpcEvents.length, eventsBefore);

      await store.mutateProject("proj_1", (project) => ({ ...project, paused: false }));
      await harness.triggerToolBefore({
        tool: "read",
        sessionID: "ses_worker_1",
        input: { path: "src/c.ts" },
      });
      assert.equal((await store.getThread("thr_1"))?.status, "working");
    } finally {
      await dispose();
    }
  });
});
