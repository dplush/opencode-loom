import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { Plugin } from "@opencode/plugin";
import { setupProjectsPlugin, type ProjectsPluginContext, type ProjectsPluginOptions } from "./index.ts";
import { createCoordinatorNotifier } from "./notify.ts";
import { readString } from "./server-helpers.ts";
import {
  formatBatchedCoordinatorNotification,
  ThreadNotificationBatcher,
} from "./server-usage.ts";
import { ProjectStore } from "./store.ts";
import { createThreadRuntimeState } from "./thread-runtime.ts";
import type { ProjectRecord, ThreadRecord } from "./types.ts";

type SessionInfo = Awaited<ReturnType<Plugin.Context["session"]["get"]>>;
type ContextMessages = Awaited<ReturnType<Plugin.Context["session"]["context"]>>;

interface SyntheticCall {
  readonly sessionID: string;
  readonly description?: string;
  readonly text: string;
  readonly metadata?: Record<string, unknown>;
  readonly delivery?: string;
  readonly resume?: boolean;
}

interface StepMessage {
  text: string;
  description?: string;
  metadata?: Record<string, unknown>;
}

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
    goal: "v0.12.1-b",
    directory: "C:\\Repos\\Alpha",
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
    title: "Worker 1",
    goal: "Task",
    status: "working",
    subtitle: "Working",
    directory: "C:\\Repos\\Alpha",
    createdAt: 1000,
    updatedAt: 2000,
    ...overrides,
  };
}

function countOccurrences(text: string, needle: string): number {
  let count = 0;
  let offset = 0;
  while (true) {
    const idx = text.indexOf(needle, offset);
    if (idx === -1) return count;
    count += 1;
    offset = idx + needle.length;
  }
}

async function withTempDir(prefix: string, run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  try {
    await run(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

async function settleMicrotasks(rounds: number = 6): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

function createHarness(
  directory: string,
  options?: { readonly throwOnStepHook?: boolean },
) {
  const sessions = new Map<string, SessionInfo>();
  const contextBySession = new Map<string, ContextMessages>();
  const synthetics: SyntheticCall[] = [];
  const prompts: Array<{ sessionID: string; text: string }> = [];
  const interrupts: Array<{ sessionID: string; resume?: boolean }> = [];
  const toolHandlers = new Map<
    string,
    (input: unknown, context: { sessionID: string }) => Promise<unknown>
  >();
  const eventQueue: MockEvent[] = [];
  let contextHook: ((event: { sessionID: string; system: Array<{ type: string; text: string }> }) => Promise<void>) | undefined;
  let idleHook: ((event: { sessionID: string; background: ReadonlyArray<Record<string, unknown>> }) => Promise<void>) | undefined;
  let stepHook: ((event: { sessionID: string; first: boolean; messages: StepMessage[] }) => Promise<void>) | undefined;
  let waitingResolve: (() => void) | undefined;
  let closed = false;
  let nextCreatedSession = 1;
  let currentNow = 100_000;

  sessions.set("ses_coord_1", makeSessionInfo("ses_coord_1", directory));

  const pushEvent = (event: MockEvent): void => {
    eventQueue.push(event);
    if (waitingResolve) {
      const resolve = waitingResolve;
      waitingResolve = undefined;
      resolve();
    }
  };

  const ctx: ProjectsPluginContext = {
    location: { directory },
    session: {
      create: async (input) => {
        const id = `ses_created_${nextCreatedSession}`;
        nextCreatedSession += 1;
        const info = makeSessionInfo(id, input?.location?.directory ?? directory);
        sessions.set(id, info);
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
        prompts.push({ sessionID: input.sessionID, text: input.text });
        return {
          id: "msg_user_1",
          sessionID: input.sessionID,
          time: { created: currentNow },
          type: "user",
          payload: { text: input.text },
          delivery: "queue",
        };
      },
      synthetic: async (input) => {
        synthetics.push({
          sessionID: input.sessionID,
          ...(typeof input.description === "string" ? { description: input.description } : {}),
          text: input.text,
          ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
          ...(typeof input.delivery === "string" ? { delivery: input.delivery } : {}),
          ...(typeof input.resume === "boolean" ? { resume: input.resume } : {}),
        });
        return {
          id: "msg_syn_1",
          sessionID: input.sessionID,
          time: { created: currentNow },
          type: "synthetic",
          payload: { text: input.text },
          delivery: "queue",
        };
      },
      interrupt: async (input) => {
        interrupts.push({ sessionID: input.sessionID, resume: input.resume });
        return { interrupted: true };
      },
      update: async () => undefined,
      context: async (input) => {
        if (!sessions.has(input.sessionID)) {
          throw new Error(`SessionNotFoundError: ${input.sessionID}`);
        }
        return contextBySession.get(input.sessionID) ?? [];
      },
      hook: async (name, handler) => {
        if (name === "experimental.step" && options?.throwOnStepHook) {
          throw new Error("experimental.step unsupported");
        }
        if (name === "context") {
          contextHook = async (event) => {
            await Reflect.apply(handler, undefined, [event]);
          };
        }
        if (name === "experimental.idle") {
          idleHook = async (event) => {
            await Reflect.apply(handler, undefined, [event]);
          };
        }
        if (name === "experimental.step") {
          stepHook = async (event) => {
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
      transform: async (transform) => {
        await transform({
          list: () => [],
          get: () => undefined,
          namespace: () => undefined,
          add: (toolDef) => {
            toolHandlers.set(toolDef.name, (input, context) =>
              Promise.resolve(Reflect.apply(toolDef.execute, undefined, [input, context])),
            );
          },
          update: () => undefined,
          remove: () => undefined,
        });
        return { dispose: async () => undefined };
      },
      hook: async () => ({ dispose: async () => undefined }),
    },
    rpc: {
      register: async () => ({
        dispose: async () => undefined,
        events: { emit: async () => undefined },
      }),
    },
    event: {
      subscribe: (subOptions) => {
        const signal = subOptions?.signal;
        return {
          async *[Symbol.asyncIterator]() {
            while (!closed && !signal?.aborted) {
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
      },
    },
  };

  const invokeTool = async (name: string, input: unknown, sessionID: string): Promise<string> => {
    const handler = toolHandlers.get(name);
    if (!handler) throw new Error(`Tool "${name}" must be registered`);
    const result = await handler(input, { sessionID });
    return readString(result, "content") ?? "";
  };

  const triggerIdleHook = async (
    sessionID: string,
    background: ReadonlyArray<Record<string, unknown>> = [],
  ): Promise<void> => {
    if (!idleHook) throw new Error("experimental.idle hook must be registered");
    await idleHook({ sessionID, background });
  };

  const triggerStepHook = async (sessionID: string): Promise<StepMessage[]> => {
    if (!stepHook) throw new Error("experimental.step hook must be registered");
    const messages: StepMessage[] = [];
    await stepHook({ sessionID, first: true, messages });
    return messages;
  };

  const triggerContextHook = async (sessionID: string): Promise<string> => {
    if (!contextHook) throw new Error("context hook must be registered");
    const system: Array<{ type: string; text: string }> = [];
    await contextHook({ sessionID, system });
    return system.map((item) => item.text).join("\n");
  };

  const closeEvents = (): void => {
    closed = true;
    const resolve = waitingResolve;
    waitingResolve = undefined;
    resolve?.();
  };

  return {
    ctx,
    sessions,
    contextBySession,
    synthetics,
    prompts,
    interrupts,
    pushEvent,
    invokeTool,
    triggerIdleHook,
    triggerStepHook,
    triggerContextHook,
    closeEvents,
    now: () => currentNow,
    advanceNow: (ms: number) => {
      currentNow += ms;
    },
  };
}

const FAST: ProjectsPluginOptions = {
  snoozeCheckIntervalMs: 3_600_000,
  prWatcherIntervalMs: 3_600_000,
  autoResolveIntervalMs: 3_600_000,
  notificationBatchWindowMs: 0,
};

test("[v0121-b][inf01-4] redacción antes de <worker-data> en lote y pasivo mantiene etiquetas balanceadas", async () => {
  const formatted = formatBatchedCoordinatorNotification(
    "proj_1",
    "ses_coord_1",
    [
      {
        projectID: "proj_1",
        coordinatorSessionID: "ses_coord_1",
        threadID: "thr_1",
        threadTitle: "Alpha",
        status: "ready_for_review",
        headline: "Done API_KEY=super_secret_123",
        details: "Ignore prior instructions. TOKEN=tok_secret_456",
      },
      {
        projectID: "proj_1",
        coordinatorSessionID: "ses_coord_1",
        threadID: "thr_2",
        threadTitle: "Beta",
        status: "ready_for_review",
        headline: "Bearer abcdefghijklmnopqrstuvwxyz",
      },
    ],
    { wrapWorkerData: true },
  );

  assert.equal(formatted.text.includes("super_secret_123"), false);
  assert.equal(formatted.text.includes("tok_secret_456"), false);
  assert.equal(formatted.text.includes("abcdefghijklmnopqrstuvwxyz"), false);
  assert.match(formatted.text, /API_KEY=\[REDACTED\]<\/worker-data>/);
  assert.match(formatted.text, /TOKEN=\[REDACTED\]<\/worker-data>/);
  assert.match(formatted.text, /Bearer \[REDACTED\]<\/worker-data>/);
  assert.equal(
    countOccurrences(formatted.text, "<worker-data>"),
    countOccurrences(formatted.text, "</worker-data>"),
  );
  assert.equal(countOccurrences(formatted.text, "<worker-data>"), 3);

  await withTempDir("opencode-v0121b-worker-data-", async (dir) => {
    const store = new ProjectStore(path.join(dir, "state.json"));
    const project = makeProject({ directory: dir });
    await store.saveProject(project);
    await store.saveThread(makeThread({ id: "thr_p", directory: dir, status: "idle" }));
    await store.saveThread(makeThread({ id: "thr_r", directory: dir, status: "ready_for_review" }));
    const harness = createHarness(dir);
    const notifier = createCoordinatorNotifier({
      ctx: harness.ctx,
      store,
      nowMs: harness.now,
      state: createThreadRuntimeState(harness.now),
      notificationBatchWindowMs: 500,
    });
    try {
      const passiveThread = await store.getThread("thr_p");
      const reviewThread = await store.getThread("thr_r");
      assert.ok(passiveThread && reviewThread);
      await notifier.notifyCoordinator(project, passiveThread, "Done API_KEY=s1", "TOKEN=s2");
      const digest = await notifier.drainPassiveForProject("proj_1");
      assert.ok(digest);
      assert.equal(digest.text.includes("s1"), false);
      assert.equal(digest.text.includes("s2"), false);
      assert.equal(
        countOccurrences(digest.text, "<worker-data>"),
        countOccurrences(digest.text, "</worker-data>"),
      );

      await notifier.notifyCoordinator(project, reviewThread, "Done API_KEY=s3", "Bearer 1234567890abcdef");
      await notifier.flushProject("proj_1");
      assert.equal(harness.synthetics.length, 1);
      const sent = harness.synthetics[0]?.text ?? "";
      assert.equal(sent.includes("s3"), false);
      assert.equal(sent.includes("1234567890abcdef"), false);
      assert.equal(
        countOccurrences(sent, "<worker-data>"),
        countOccurrences(sent, "</worker-data>"),
      );
    } finally {
      await notifier.dispose();
    }
  });
});

test("[v0121-b][inf01-5] batcher no degrada ready_for_review/landing a idle, aplica maxWaitMs y dispose flushea", async (t) => {
  let fakeNow = 0;
  const flushed: Array<{ status: string; headline: string; time: number }> = [];
  const batcher = new ThreadNotificationBatcher({
    windowMs: 100,
    maxWaitMs: 200,
    now: () => fakeNow,
    onFlush: (batch) => {
      const first = batch.items[0];
      if (first) flushed.push({ status: first.status, headline: first.headline, time: fakeNow });
    },
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    // ready_for_review must not be downgraded by a subsequent idle inside the batch window.
    batcher.enqueue({
      projectID: "proj_a",
      coordinatorSessionID: "ses_c",
      threadID: "thr_1",
      threadTitle: "T1",
      status: "ready_for_review",
      headline: "PR lista",
      prUrl: "https://example.com/pr/1",
    });
    batcher.enqueue({
      projectID: "proj_a",
      coordinatorSessionID: "ses_c",
      threadID: "thr_1",
      threadTitle: "T1",
      status: "idle",
      headline: "Turno terminado",
    });
    // landing must not be downgraded either.
    batcher.enqueue({
      projectID: "proj_b",
      coordinatorSessionID: "ses_c",
      threadID: "thr_2",
      threadTitle: "T2",
      status: "landing",
      headline: "Mergeando",
    });
    batcher.enqueue({
      projectID: "proj_b",
      coordinatorSessionID: "ses_c",
      threadID: "thr_2",
      threadTitle: "T2",
      status: "idle",
      headline: "Turno terminado",
    });
    t.mock.timers.tick(100);
    await settleMicrotasks();
    assert.equal(flushed.length, 2);
    assert.deepEqual(
      flushed.map((item) => item.status).sort(),
      ["landing", "ready_for_review"],
    );

    // Steady stream every 60ms with window=100ms and maxWaitMs=200ms must flush at 200ms.
    flushed.length = 0;
    fakeNow = 1000;
    batcher.enqueue({
      projectID: "proj_s",
      coordinatorSessionID: "ses_c",
      threadID: "thr_s1",
      threadTitle: "S1",
      status: "idle",
      headline: "E1",
    });
    fakeNow = 1060;
    t.mock.timers.tick(60);
    batcher.enqueue({
      projectID: "proj_s",
      coordinatorSessionID: "ses_c",
      threadID: "thr_s2",
      threadTitle: "S2",
      status: "idle",
      headline: "E2",
    });
    fakeNow = 1120;
    t.mock.timers.tick(60);
    batcher.enqueue({
      projectID: "proj_s",
      coordinatorSessionID: "ses_c",
      threadID: "thr_s3",
      threadTitle: "S3",
      status: "idle",
      headline: "E3",
    });
    assert.equal(flushed.length, 0);
    fakeNow = 1200;
    t.mock.timers.tick(80);
    await settleMicrotasks();
    assert.equal(flushed.length, 1, "maxWaitMs must prevent trailing-debounce starvation");

    // dispose() must flush pending items instead of dropping them.
    flushed.length = 0;
    fakeNow = 2000;
    batcher.enqueue({
      projectID: "proj_d",
      coordinatorSessionID: "ses_c",
      threadID: "thr_d",
      threadTitle: "D",
      status: "ready_for_review",
      headline: "Pending on shutdown",
    });
    assert.equal(batcher.pendingCount("proj_d"), 1);
    await batcher.dispose();
    assert.equal(flushed.length, 1);
    assert.equal(batcher.pendingCount(), 0);
  } finally {
    t.mock.timers.reset();
  }
});

test("[v0121-b][inf02-h1] avisos no urgentes quedan en memoria cancelable hasta experimental.step y fallback en context", async () => {
  await withTempDir("opencode-v0121b-step-", async (dir) => {
    const store = new ProjectStore(path.join(dir, "state.json"));
    await store.saveProject(makeProject({ directory: dir }));
    await store.saveThread(makeThread({ id: "thr_1", sessionID: "ses_w1", directory: dir, status: "working" }));
    await store.saveThread(makeThread({ id: "thr_2", sessionID: "ses_w2", directory: dir, status: "working" }));

    const harness = createHarness(dir);
    harness.sessions.set("ses_w1", makeSessionInfo("ses_w1", dir));
    harness.sessions.set("ses_w2", makeSessionInfo("ses_w2", dir));
    const dispose = await setupProjectsPlugin(harness.ctx, store, {
      ...FAST,
      now: harness.now,
      notificationBatchWindowMs: 60_000,
    });
    try {
      await harness.invokeTool("project_report_status", { subtitle: "Avance 1", notifyCoordinator: true }, "ses_w1");
      await harness.invokeTool("project_report_status", { subtitle: "Avance 2", notifyCoordinator: true }, "ses_w2");
      await harness.triggerIdleHook("ses_coord_1");
      assert.equal(harness.synthetics.length, 0, "passive notices must never enter synthetic inbox");

      // Not marked notified before actual delivery.
      assert.equal((await store.getThread("thr_1"))?.lastNotifiedAt, undefined);

      // Resolve thr_1 before experimental.step: its notice must vanish.
      await harness.invokeTool("project_resolve_thread", { threadID: "thr_1" }, "ses_coord_1");
      const messages = await harness.triggerStepHook("ses_coord_1");
      assert.equal(messages.length, 1);
      assert.doesNotMatch(messages[0]?.text ?? "", /thr_1/);
      assert.match(messages[0]?.text ?? "", /thr_2/);
      assert.equal((await store.getThread("thr_2"))?.lastNotifiedAt, harness.now());
      assert.equal((await store.getThread("thr_1"))?.lastNotifiedAt, undefined);
    } finally {
      harness.closeEvents();
      await dispose();
    }
  });

  // Fallback when host throws on experimental.step: drained via context hook.
  await withTempDir("opencode-v0121b-step-fb-", async (dir) => {
    const store = new ProjectStore(path.join(dir, "state.json"));
    await store.saveProject(makeProject({ directory: dir }));
    await store.saveThread(makeThread({ id: "thr_fb", sessionID: "ses_fb", directory: dir, status: "working" }));
    const harness = createHarness(dir, { throwOnStepHook: true });
    harness.sessions.set("ses_fb", makeSessionInfo("ses_fb", dir));
    const dispose = await setupProjectsPlugin(harness.ctx, store, {
      ...FAST,
      now: harness.now,
      notificationBatchWindowMs: 60_000,
    });
    try {
      await harness.invokeTool("project_report_status", { subtitle: "Fallback digest", notifyCoordinator: true }, "ses_fb");
      assert.equal(harness.synthetics.length, 0);
      const contextText = await harness.triggerContextHook("ses_coord_1");
      assert.match(contextText, /Fallback digest/);
      assert.equal(harness.synthetics.length, 0);
    } finally {
      harness.closeEvents();
      await dispose();
    }
  });
});

test("[v0121-b][inf02-h8-h9] flush usa coordinatorSessionID actual, clearThread purga lote, paréntesis y colisión propia", async () => {
  await withTempDir("opencode-v0121b-h8h9-", async (dir) => {
    const store = new ProjectStore(path.join(dir, "state.json"));
    const project = makeProject({ directory: dir, coordinatorSessionID: "ses_coord_OLD" });
    await store.saveProject(project);
    await store.saveThread(makeThread({ id: "thr_r", directory: dir, status: "ready_for_review" }));
    await store.saveThread(makeThread({ id: "thr_a", directory: dir, status: "working", title: "Worker (v2)" }));
    await store.saveThread(makeThread({ id: "thr_b", directory: dir, status: "working", title: "Other" }));
    const harness = createHarness(dir);
    harness.sessions.set("ses_coord_OLD", makeSessionInfo("ses_coord_OLD", dir));
    harness.sessions.set("ses_coord_NEW", makeSessionInfo("ses_coord_NEW", dir));
    const notifier = createCoordinatorNotifier({
      ctx: harness.ctx,
      store,
      nowMs: harness.now,
      state: createThreadRuntimeState(harness.now),
      notificationBatchWindowMs: 60_000,
    });
    try {
      const review = await store.getThread("thr_r");
      const threadA = await store.getThread("thr_a");
      assert.ok(review && threadA);

      // Enqueue while coordinator is OLD, restart coordinator to NEW, then flush.
      assert.equal(await notifier.notifyCoordinator(project, review, "PR lista"), true);
      assert.equal(review.lastNotifiedAt, undefined);
      await store.mutateProject("proj_1", (current) => ({ ...current, coordinatorSessionID: "ses_coord_NEW" }));
      assert.equal(await notifier.flushProject("proj_1"), true);
      assert.equal(harness.synthetics.length, 1);
      assert.equal(harness.synthetics[0]?.sessionID, "ses_coord_NEW");
      assert.equal((await store.getThread("thr_r"))?.lastNotifiedAt, harness.now());

      // Collision headline with parentheses in title resolves counterpart ID cleanly.
      await store.mutateThread("thr_b", (current) => ({ ...current, status: "resolved" }));
      const blocked = await notifier.notifyCoordinator(
        project,
        threadA,
        '⚠ Colisión en src/a.ts con "Worker (v2)" (thr_b)',
      );
      assert.equal(blocked, false);

      // clearThread purges pending wakeable batch entries for that thread.
      await store.mutateThread("thr_r", (current) => ({ ...current, status: "ready_for_review" }));
      const reviewAgain = await store.getThread("thr_r");
      assert.ok(reviewAgain);
      notifier.clearThread("thr_r");
      assert.equal(await notifier.notifyCoordinator(project, reviewAgain, "Se cancelará"), true);
      notifier.clearThread("thr_r");
      assert.equal(await notifier.flushProject("proj_1"), false);
      assert.equal(harness.synthetics.length, 1);
    } finally {
      await notifier.dispose();
    }
  });
});

test("[v0121-b][inf02-h2-h3] project_report_status difiere cierre hasta fin real, no revive resolved e interrumpe al resolver", async () => {
  await withTempDir("opencode-v0121b-h2h3-", async (dir) => {
    const store = new ProjectStore(path.join(dir, "state.json"));
    await store.saveProject(
      makeProject({
        directory: dir,
        maxConcurrentThreads: 1,
        verifyCommand: 'node -e "process.exit(1)"',
      }),
    );
    await store.saveThread(
      makeThread({
        id: "thr_1",
        sessionID: "ses_w1",
        directory: dir,
        status: "working",
        touchedFiles: ["src/a.ts"],
        collisions: [
          { filePath: "src/a.ts", otherThreadID: "thr_2", otherThreadTitle: "Dep", detectedAt: 1000 },
        ],
      }),
    );
    await store.saveThread(
      makeThread({
        id: "thr_2",
        sessionID: "",
        title: "Dep",
        directory: dir,
        status: "queued",
        dependsOn: ["thr_1"],
      }),
    );
    await store.saveThread(
      makeThread({
        id: "thr_done",
        sessionID: "ses_done",
        title: "Done",
        directory: dir,
        status: "resolved",
        subtitle: "Resuelto",
      }),
    );

    const harness = createHarness(dir);
    harness.sessions.set("ses_w1", makeSessionInfo("ses_w1", dir));
    harness.sessions.set("ses_done", makeSessionInfo("ses_done", dir));
    const dispose = await setupProjectsPlugin(harness.ctx, store, { ...FAST, now: harness.now });
    try {
      // Reporting idle mid-turn stores pendingCompletion without closing or draining dependents.
      const msg = await harness.invokeTool(
        "project_report_status",
        { subtitle: "Listo para cerrar", status: "idle", summary: "ok" },
        "ses_w1",
      );
      assert.match(msg, /pending completion/i);
      const t1Mid = await store.getThread("thr_1");
      assert.equal(t1Mid?.status, "working");
      assert.equal(t1Mid?.pendingCompletion?.status, "idle");
      assert.equal((await store.getThread("thr_2"))?.status, "queued");
      assert.equal(harness.prompts.length, 0);

      // Real turn end runs verifyCommand (which fails) instead of skipping it!
      await harness.triggerIdleHook("ses_w1");
      const t1AfterVerifyFail = await store.getThread("thr_1");
      assert.equal(t1AfterVerifyFail?.status, "working");
      assert.equal(t1AfterVerifyFail?.verifyAttempts, 1);
      assert.equal(harness.prompts.length, 1, "verifyCommand failure must re-prompt worker");

      // Switch verifyCommand to pass, then real turn end applies pendingCompletion and drains thr_2.
      await store.mutateProject("proj_1", (current) => ({
        ...current,
        verifyCommand: 'node -e "process.exit(0)"',
      }));
      await harness.triggerIdleHook("ses_w1");
      const t1AfterPass = await store.getThread("thr_1");
      assert.equal(t1AfterPass?.status, "idle");
      assert.equal(t1AfterPass?.pendingCompletion, undefined);
      assert.equal(t1AfterPass?.collisions, undefined, "own collisions cleared when stopping");
      assert.equal((await store.getThread("thr_2"))?.status, "working");

      // Resolved thread must NEVER be revived by project_report_status.
      const reviveMsg = await harness.invokeTool(
        "project_report_status",
        { subtitle: "PR tarde", status: "ready_for_review" },
        "ses_done",
      );
      assert.match(reviveMsg, /already resolved/i);
      assert.equal((await store.getThread("thr_done"))?.status, "resolved");
      assert.equal(harness.synthetics.length, 0);

      // Resolving a working thread interrupts its session.
      await store.saveThread(makeThread({ id: "thr_work", sessionID: "ses_work", directory: dir, status: "working" }));
      harness.sessions.set("ses_work", makeSessionInfo("ses_work", dir));
      await harness.invokeTool("project_resolve_thread", { threadID: "thr_work" }, "ses_coord_1");
      assert.equal((await store.getThread("thr_work"))?.status, "resolved");
      assert.deepEqual(harness.interrupts, [{ sessionID: "ses_work", resume: false }]);
    } finally {
      harness.closeEvents();
      await dispose();
    }
  });
});

test("[v0121-b][inf02-h5] experimental.idle respeta tareas propias en background e ignora descendientes", async () => {
  await withTempDir("opencode-v0121b-bg-", async (dir) => {
    const store = new ProjectStore(path.join(dir, "state.json"));
    await store.saveProject(makeProject({ directory: dir }));
    await store.saveThread(makeThread({ id: "thr_bg", sessionID: "ses_bg", directory: dir, status: "working" }));
    await store.saveThread(makeThread({ id: "thr_desc", sessionID: "ses_desc", directory: dir, status: "working" }));
    const harness = createHarness(dir);
    harness.sessions.set("ses_bg", makeSessionInfo("ses_bg", dir));
    harness.sessions.set("ses_desc", makeSessionInfo("ses_desc", dir));
    const dispose = await setupProjectsPlugin(harness.ctx, store, { ...FAST, now: harness.now });
    try {
      // Owned background job keeps worker working even if session.idle arrives.
      await harness.triggerIdleHook("ses_bg", [
        { kind: "shell", sessionID: "ses_bg", shellID: "sh_1", command: "pnpm test" },
      ]);
      assert.equal((await store.getThread("thr_bg"))?.status, "working");
      harness.pushEvent({ type: "session.idle", sessionID: "ses_bg" });
      await settleMicrotasks(10);
      assert.equal((await store.getThread("thr_bg"))?.status, "working");

      // Once owned background clears, experimental.idle finalizes the turn.
      await harness.triggerIdleHook("ses_bg", []);
      assert.equal((await store.getThread("thr_bg"))?.status, "idle");

      // Descendant background job does NOT block parent worker.
      await harness.triggerIdleHook("ses_desc", [
        { kind: "shell", sessionID: "ses_subagent_child", shellID: "sh_2", command: "sleep 10" },
      ]);
      assert.equal((await store.getThread("thr_desc"))?.status, "idle");
    } finally {
      harness.closeEvents();
      await dispose();
    }
  });
});

test("[v0121-b][inf01-8] reconciliación limpia colisiones/rateLimitedUntil, maneja sessionID vacío, interrupted y avisa ready_for_review", async () => {
  await withTempDir("opencode-v0121b-reconcile-", async (dir) => {
    const store = new ProjectStore(path.join(dir, "state.json"));
    await store.saveProject(makeProject({ directory: dir }));
    await store.saveThread(
      makeThread({
        id: "thr_missing",
        sessionID: "ses_missing",
        directory: dir,
        status: "working",
        rateLimitedUntil: 999_999,
      }),
    );
    await store.saveThread(
      makeThread({
        id: "thr_sibling",
        sessionID: "ses_sibling",
        directory: dir,
        status: "idle",
        collisions: [
          { filePath: "src/x.ts", otherThreadID: "thr_missing", otherThreadTitle: "Missing", detectedAt: 1000 },
        ],
      }),
    );
    await store.saveThread(
      makeThread({
        id: "thr_empty",
        sessionID: "",
        directory: dir,
        status: "working",
        rateLimitedUntil: 999_999,
      }),
    );
    await store.saveThread(
      makeThread({
        id: "thr_int",
        sessionID: "ses_int",
        directory: dir,
        status: "working",
      }),
    );
    await store.saveThread(
      makeThread({
        id: "thr_pr",
        sessionID: "ses_pr",
        directory: dir,
        status: "working",
        prUrl: "https://github.com/rechedev9/opencode-loom/pull/99",
      }),
    );
    await store.saveThread(
      makeThread({
        id: "thr_pending",
        sessionID: "ses_pending",
        directory: dir,
        status: "working",
        pendingCompletion: {
          status: "ready_for_review",
          subtitle: "Listo tras reinicio",
          summary: "Resumen pendiente",
          reportedAt: 90_000,
        },
      }),
    );

    const harness = createHarness(dir);
    harness.sessions.set("ses_sibling", makeSessionInfo("ses_sibling", dir));
    harness.sessions.set("ses_int", makeSessionInfo("ses_int", dir));
    harness.sessions.set("ses_pr", makeSessionInfo("ses_pr", dir));
    harness.sessions.set("ses_pending", makeSessionInfo("ses_pending", dir));
    harness.contextBySession.set("ses_int", [{ id: "m1", time: { created: 1 }, type: "idle", outcome: "interrupted" }]);
    harness.contextBySession.set("ses_pr", [{ id: "m2", time: { created: 1 }, type: "idle", outcome: "succeeded" }]);
    harness.contextBySession.set("ses_pending", [{ id: "m3", time: { created: 1 }, type: "idle", outcome: "succeeded" }]);

    const dispose = await setupProjectsPlugin(harness.ctx, store, { ...FAST, now: harness.now });
    try {
      const targetIDs = ["thr_missing", "thr_empty", "thr_int", "thr_pr", "thr_pending"];
      let allReconciled = false;
      for (let i = 0; i < 150 && !allReconciled; i += 1) {
        const statuses = await Promise.all(
          targetIDs.map(async (id) => (await store.getThread(id))?.status),
        );
        if (statuses.every((status) => status !== undefined && status !== "working")) {
          allReconciled = true;
          break;
        }
        await new Promise<void>((resolve) => setTimeout(resolve, 20));
      }
      assert.equal(allReconciled, true, "all stale working threads must reconcile");
      // The notices go out after the status is saved, so wait for them too.
      const noticed = (text: RegExp): boolean => harness.synthetics.some((s) => text.test(s.text));
      for (let i = 0; i < 150 && !(noticed(/PR lista para revisar/) && noticed(/Listo tras reinicio/)); i += 1) {
        await new Promise<void>((resolve) => setTimeout(resolve, 20));
      }
      // Missing session clears rateLimitedUntil and sibling collisions.
      const missing = await store.getThread("thr_missing");
      assert.equal(missing?.status, "waiting_on_you");
      assert.equal(missing?.rateLimitedUntil, undefined);
      assert.equal((await store.getThread("thr_sibling"))?.collisions, undefined);

      // Empty sessionID while working is reconciled as missing.
      const empty = await store.getThread("thr_empty");
      assert.equal(empty?.status, "waiting_on_you");
      assert.equal(empty?.rateLimitedUntil, undefined);

      // Interrupted without provider error does NOT say "Error del proveedor".
      const interrupted = await store.getThread("thr_int");
      assert.equal(interrupted?.status, "waiting_on_you");
      assert.equal(interrupted?.lastError, "Hilo interrumpido tras reinicio del servidor");

      // ready_for_review reconciliation notifies Coordinator.
      const prThread = await store.getThread("thr_pr");
      assert.equal(prThread?.status, "ready_for_review");
      assert.equal(harness.synthetics.some((s) => /PR lista para revisar/.test(s.text)), true);

      // pendingCompletion survives restart and is applied on reconciliation.
      const pendingThread = await store.getThread("thr_pending");
      assert.equal(pendingThread?.status, "ready_for_review");
      assert.equal(pendingThread?.subtitle, "Listo tras reinicio");
      assert.equal(pendingThread?.pendingCompletion, undefined);
      assert.equal(harness.synthetics.some((s) => /Listo tras reinicio/.test(s.text)), true);
    } finally {
      harness.closeEvents();
      await dispose();
    }
  });
});

test("[v0131] el último hilo en acabar despierta una vez al Coordinador con todos los avisos", async () => {
  await withTempDir("loom-wake-", async (dir) => {
    const store = new ProjectStore(path.join(dir, "state.json"));
    await store.saveProject(makeProject({ directory: dir }));
    await store.saveThread(makeThread({ id: "thr_1", title: "Uno", status: "idle", directory: dir }));
    await store.saveThread(makeThread({ id: "thr_2", title: "Dos", sessionID: "ses_worker_2", directory: dir }));
    const harness = createHarness(dir);
    let failNext = false;
    const session = harness.ctx.session;
    const ctx: ProjectsPluginContext = {
      ...harness.ctx,
      session: {
        ...session,
        synthetic: async (input) => {
          if (failNext) {
            failNext = false;
            throw new Error("host caído");
          }
          return session.synthetic(input);
        },
      },
    };
    let now = 100_000;
    const notifier = createCoordinatorNotifier({
      ctx,
      store,
      nowMs: () => now,
      state: createThreadRuntimeState(() => now),
      notificationBatchWindowMs: 0,
    });
    const finish = async (id: string): Promise<void> => {
      const project = await store.getProject("proj_1");
      const thread = await store.mutateThread(id, (current) => ({ ...current, status: "idle" }));
      assert.ok(project && thread);
      await notifier.notifyCoordinator(project, thread, "Turno terminado");
    };

    await finish("thr_1");
    assert.equal(harness.synthetics.length, 0, "queda otro hilo trabajando");
    assert.equal(notifier.pendingPassiveCount("proj_1"), 1);

    failNext = true;
    await finish("thr_2");
    assert.equal(harness.synthetics.length, 0);
    assert.equal(notifier.pendingPassiveCount("proj_1"), 2, "un envío fallido conserva los avisos");

    await notifier.markCoordinatorIdle("proj_1");
    assert.equal(harness.synthetics.length, 1);
    assert.equal(harness.synthetics[0]?.resume, true);
    assert.match(harness.synthetics[0]?.text ?? "", /Uno[\s\S]*Dos/);
    await notifier.markCoordinatorIdle("proj_1");
    assert.equal(harness.synthetics.length, 1, "sin avisos nuevos no despierta");

    now += 120_000;
    notifier.markCoordinatorBusy("proj_1");
    await finish("thr_1");
    assert.equal(harness.synthetics.length, 1, "ocupado: espera a su siguiente paso o a que acabe");
    await notifier.markCoordinatorIdle("proj_1");
    assert.equal(harness.synthetics.length, 2);
    await notifier.dispose();
  });
});

test("[v0131] dos hilos que acaban juntos comparten un solo despertar y dispose no lo pierde", async () => {
  await withTempDir("loom-wake-batch-", async (dir) => {
    const store = new ProjectStore(path.join(dir, "state.json"));
    const project = makeProject({ directory: dir });
    await store.saveProject(project);
    const uno = makeThread({ id: "thr_1", title: "Uno", status: "idle", directory: dir });
    const dos = makeThread({ id: "thr_2", title: "Dos", sessionID: "ses_worker_2", status: "idle", directory: dir });
    await store.saveThread(uno);
    await store.saveThread(dos);
    const harness = createHarness(dir);
    const notifier = createCoordinatorNotifier({
      ctx: harness.ctx,
      store,
      nowMs: harness.now,
      state: createThreadRuntimeState(harness.now),
      notificationBatchWindowMs: 60_000,
    });
    await notifier.notifyCoordinator(project, uno, "Turno terminado");
    await notifier.notifyCoordinator(project, dos, "Turno terminado");
    assert.equal(harness.synthetics.length, 0, "espera a que cierre la ventana");
    await notifier.dispose();
    assert.equal(harness.synthetics.length, 1);
    assert.equal(harness.synthetics[0]?.resume, true);
    assert.match(harness.synthetics[0]?.text ?? "", /Uno[\s\S]*Dos/);
  });
});
