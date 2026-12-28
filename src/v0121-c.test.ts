import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { Plugin } from "@opencode/plugin";
import { PROJECT_PAUSED_ERROR } from "./errors.ts";
import { setupProjectsPlugin, type ProjectsPluginContext } from "./index.ts";
import { createLifecycleRuntime } from "./lifecycle-runtime.ts";
import { createProjectRuntime } from "./project-runtime.ts";
import { prop, readString } from "./server-helpers.ts";
import { ProjectStore } from "./store.ts";
import { createThreadRuntimeState } from "./thread-runtime.ts";
import type { ProjectRecord, ThreadPrInfo, ThreadRecord } from "./types.ts";

type SessionInfo = Awaited<ReturnType<Plugin.Context["session"]["get"]>>;
type AutomationInfoItem = Awaited<
  ReturnType<Plugin.Context["experimental"]["automation"]["list"]>
>[number];

interface RpcErrorLike {
  readonly __rpcError: true;
  readonly type: string;
  readonly message: string;
  readonly data?: unknown;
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
    goal: "v0.12.1",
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
    title: "Worker",
    goal: "Goal",
    status: "working",
    subtitle: "En curso",
    directory: "C:\\Repos\\Alpha",
    createdAt: 1000,
    updatedAt: 2000,
    ...overrides,
  };
}

function makeAutomationInfo(input: {
  id: string;
  name: string;
  projectID: string;
  sessionID: string;
  directory: string;
  prompt: string;
}): AutomationInfoItem {
  return {
    id: input.id,
    name: input.name,
    projectID: input.projectID,
    sessionID: input.sessionID,
    directory: input.directory,
    trigger: { type: "every", every: "1h" },
    tz: "UTC",
    action: { type: "prompt", prompt: input.prompt, to: { session: input.sessionID } },
    status: "active",
    runCount: 0,
    time: { created: 1, updated: 1 },
    state: { source: "opencode-projects", projectID: input.projectID },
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

interface HarnessOptions {
  readonly onInterrupt?: (sessionID: string) => Promise<void>;
  readonly onPermissionReply?: (sessionID: string, requestID: string) => Promise<void>;
  readonly onFormReply?: (sessionID: string, formID: string) => Promise<void>;
  readonly onAutomationCreate?: (input: { name: string; sessionID: string }) => Promise<void>;
  readonly onAutomationDelete?: (automationID: string) => Promise<void>;
}

function createTestContext(directory: string, options: HarnessOptions = {}) {
  const sessions = new Map<string, SessionInfo>();
  const automations: AutomationInfoItem[] = [];
  const automationOps: Array<{ op: "create" | "delete"; id?: string; name?: string; sessionID?: string }> = [];
  const interrupts: Array<{ sessionID: string; resume?: boolean }> = [];
  const permissionReplies: Array<{ sessionID: string; requestID: string; decision: string }> = [];
  const formReplies: Array<{ sessionID: string; formID: string }> = [];
  const formGets: Array<{ sessionID: string; formID: string }> = [];
  const rpcHandlers = new Map<
    string,
    (
      input: unknown,
      context: {
        signal: AbortSignal;
        error: (type: string, message: string, data?: unknown) => RpcErrorLike;
      },
    ) => Promise<unknown>
  >();
  const rpcEvents: Array<{ name: string; payload: unknown }> = [];
  let closed = false;
  let waitingResolve: (() => void) | undefined;
  let nextCreatedSession = 1;
  let nextAutomationID = 1;

  sessions.set("ses_coord_1", makeSessionInfo("ses_coord_1", directory));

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
      prompt: async (input) => ({
        id: "msg_user_1",
        sessionID: input.sessionID,
        time: { created: 1000 },
        type: "user",
        payload: { text: input.text },
        delivery: "queue",
      }),
      synthetic: async (input) => ({
        id: "msg_syn_1",
        sessionID: input.sessionID,
        time: { created: 1000 },
        type: "synthetic",
        payload: { text: input.text },
        delivery: "queue",
      }),
      interrupt: async (input) => {
        interrupts.push({ sessionID: input.sessionID, resume: input.resume });
        if (options.onInterrupt) await options.onInterrupt(input.sessionID);
        return { interrupted: true };
      },
      update: async () => undefined,
      context: async () => [],
      form: {
        list: async () => [],
        get: async (input) => {
          formGets.push({ sessionID: input.sessionID, formID: input.formID });
          return {
            id: input.formID,
            sessionID: input.sessionID,
            title: "Pregunta",
            state: { status: "pending" },
            fields: [{ key: "choice", title: "Choice", type: "string" }],
          };
        },
        reply: async (input) => {
          formReplies.push({ sessionID: input.sessionID, formID: input.formID });
          if (options.onFormReply) await options.onFormReply(input.sessionID, input.formID);
        },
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
      reply: async (input) => {
        permissionReplies.push({
          sessionID: input.sessionID,
          requestID: input.requestID,
          decision: input.decision,
        });
        if (options.onPermissionReply) {
          await options.onPermissionReply(input.sessionID, input.requestID);
        }
      },
    },
    agent: {
      transform: async () => ({ dispose: async () => undefined }),
    },
    tool: {
      transform: async () => ({ dispose: async () => undefined }),
      hook: async () => ({ dispose: async () => undefined }),
    },
    rpc: {
      register: async (_def, handlers) => {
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
    experimental: {
      automation: {
        list: async (input) =>
          automations.filter((item) => !input?.directory || item.directory === input.directory),
        create: async (input) => {
          const projectID = readString(input.state, "projectID") ?? "proj_unknown";
          const sessionID = input.sessionID ?? "";
          automationOps.push({ op: "create", name: input.name, sessionID });
          if (options.onAutomationCreate) {
            await options.onAutomationCreate({ name: input.name, sessionID });
          }
          const id = `auto_created_${nextAutomationID}`;
          nextAutomationID += 1;
          const created = makeAutomationInfo({
            id,
            name: input.name,
            projectID,
            sessionID,
            directory: input.directory ?? directory,
            prompt: input.action.type === "prompt" ? input.action.prompt : "",
          });
          automations.push(created);
          return created;
        },
        delete: async (input) => {
          automationOps.push({ op: "delete", id: input.automationID });
          if (options.onAutomationDelete) {
            await options.onAutomationDelete(input.automationID);
          }
          const idx = automations.findIndex((item) => item.id === input.automationID);
          if (idx !== -1) automations.splice(idx, 1);
        },
      },
    },
  };

  const callRpc = async (method: string, input: unknown): Promise<unknown> => {
    const handler = rpcHandlers.get(method);
    assert.ok(handler, `RPC handler "${method}" must be registered`);
    return handler(input, {
      signal: new AbortController().signal,
      error: (type, message, data) => ({ __rpcError: true, type, message, data }),
    });
  };

  const closeEvents = (): void => {
    closed = true;
    if (waitingResolve) {
      const resolve = waitingResolve;
      waitingResolve = undefined;
      resolve();
    }
  };

  return {
    ctx,
    sessions,
    automations,
    automationOps,
    interrupts,
    permissionReplies,
    formReplies,
    formGets,
    rpcEvents,
    callRpc,
    closeEvents,
  };
}

test("[v0.12.1-c] autoFixCi no actúa en proyectos pausados ni si se pausa durante fetchPrInfo", async () => {
  await withTempDir("opencode-loom-v0121c-ci-", async (dir) => {
    const store = new ProjectStore(path.join(dir, "state.json"));
    const harness = createTestContext(dir);
    const prompts: Array<{ sessionID: string; text: string }> = [];
    let pauseDuringFetch = false;

    const projRuntime = createProjectRuntime({
      ctx: harness.ctx,
      store,
      nowMs: () => 2000,
      state: createThreadRuntimeState(() => 2000),
      emitChange: async () => undefined,
      syncCoordinatorContext: async () => undefined,
      notifyCoordinator: async () => false,
      clearCollisionsWithThread: async () => undefined,
      drainProjectQueue: async () => [],
      promptWithSessionRecovery: async (thread, text) => {
        prompts.push({ sessionID: thread.sessionID, text });
        return thread;
      },
      markThreadWaitingError: async () => undefined,
      fetchPrInfo: async (): Promise<ThreadPrInfo> => {
        if (pauseDuringFetch) {
          await store.mutateProject("proj_race", (current) => ({ ...current, paused: true }));
        }
        return {
          state: "OPEN",
          checkStatus: "failing",
          headSha: "abcdef1234567890",
          failingChecks: ["ci / test"],
          checkedAt: 2000,
        };
      },
      setupFirstTurnEnabled: false,
    });

    // Case 1: already paused project.
    await store.saveProject(makeProject({ id: "proj_paused", directory: dir, paused: true, autoFixCi: true }));
    await store.saveThread(
      makeThread({
        id: "thr_paused",
        projectID: "proj_paused",
        sessionID: "ses_pr_1",
        status: "idle",
        subtitle: "En pausa",
        directory: dir,
        prUrl: "https://example.com/pr/10",
        prNumber: 10,
      }),
    );

    await projRuntime.refreshProjectPrStatus("proj_paused");
    const afterPaused = await store.getThread("thr_paused");
    assert.ok(afterPaused);
    assert.notEqual(afterPaused.status, "working");
    assert.equal(afterPaused.status, "waiting_on_you");
    assert.equal(afterPaused.ciAutoFixAttempts, undefined);
    assert.equal(prompts.length, 0);

    // Case 2: paused while fetchPrInfo is in flight.
    await store.saveProject(makeProject({ id: "proj_race", directory: dir, paused: false, autoFixCi: true }));
    await store.saveThread(
      makeThread({
        id: "thr_race",
        projectID: "proj_race",
        sessionID: "ses_pr_2",
        status: "idle",
        subtitle: "Listo",
        directory: dir,
        prUrl: "https://example.com/pr/11",
        prNumber: 11,
      }),
    );
    pauseDuringFetch = true;

    await projRuntime.refreshProjectPrStatus("proj_race");
    const afterRace = await store.getThread("thr_race");
    assert.ok(afterRace);
    assert.notEqual(afterRace.status, "working");
    assert.equal(afterRace.status, "waiting_on_you");
    assert.equal(afterRace.ciAutoFixAttempts, undefined);
    assert.equal(prompts.length, 0);
  });
});

test("[v0.12.1-c] pauseProject fija paused antes de interrumpir, interrumpe al Coordinador (best-effort) y limpia colisiones", async () => {
  await withTempDir("opencode-loom-v0121c-pause-", async (dir) => {
    const store = new ProjectStore(path.join(dir, "state.json"));
    const observedPausedDuringInterrupt: Array<{ sessionID: string; paused: boolean | undefined }> = [];
    const events: Array<{ reason: string; threadID?: string }> = [];

    const harness = createTestContext(dir, {
      onInterrupt: async (sessionID) => {
        const current = await store.getProject("proj_1");
        observedPausedDuringInterrupt.push({ sessionID, paused: current?.paused });
        if (sessionID === "ses_coord_1") {
          throw new Error("coordinator interrupt failed");
        }
      },
    });

    await store.saveProject(
      makeProject({ id: "proj_1", directory: dir, coordinatorSessionID: "ses_coord_1", paused: false }),
    );
    await store.saveThread(
      makeThread({
        id: "thr_a",
        projectID: "proj_1",
        sessionID: "ses_a",
        status: "working",
        directory: dir,
        collisions: [
          { filePath: "src/x.ts", otherThreadID: "thr_b", otherThreadTitle: "B", detectedAt: 1 },
        ],
      }),
    );
    await store.saveThread(
      makeThread({
        id: "thr_b",
        projectID: "proj_1",
        sessionID: "ses_b",
        status: "working",
        directory: dir,
        collisions: [
          { filePath: "src/x.ts", otherThreadID: "thr_a", otherThreadTitle: "A", detectedAt: 1 },
        ],
      }),
    );
    await store.saveThread(
      makeThread({
        id: "thr_sib",
        projectID: "proj_1",
        sessionID: "ses_sib",
        status: "waiting_on_you",
        waitingReason: "Permiso pendiente",
        directory: dir,
        collisions: [
          { filePath: "src/y.ts", otherThreadID: "thr_a", otherThreadTitle: "A", detectedAt: 1 },
        ],
      }),
    );

    const lifecycle = createLifecycleRuntime({
      ctx: harness.ctx,
      store,
      nowMs: () => 3000,
      emitChange: async (_projectID, reason, threadID) => {
        events.push({ reason, ...(threadID !== undefined ? { threadID } : {}) });
      },
      syncCoordinatorContext: async () => undefined,
      drainProjectQueue: async () => [],
      automation: harness.ctx.experimental?.automation,
    });

    const snapshot = await lifecycle.pauseProject("proj_1");
    assert.ok(snapshot);
    assert.equal(snapshot.project.paused, true);

    assert.deepEqual(
      observedPausedDuringInterrupt.map((entry) => entry.sessionID),
      ["ses_coord_1", "ses_a", "ses_b"],
    );
    assert.equal(
      observedPausedDuringInterrupt.every((entry) => entry.paused === true),
      true,
      "project.paused must be true before any interrupt() runs",
    );

    const thrA = await store.getThread("thr_a");
    const thrB = await store.getThread("thr_b");
    const thrSib = await store.getThread("thr_sib");
    assert.equal(thrA?.status, "idle");
    assert.equal(thrA?.subtitle, "En pausa");
    assert.equal(thrA?.collisions, undefined);
    assert.equal(thrB?.status, "idle");
    assert.equal(thrB?.collisions, undefined);
    assert.equal(thrSib?.status, "waiting_on_you");
    assert.equal(thrSib?.collisions, undefined);
    assert.equal(
      events.some((event) => event.reason === "collisions_cleared" && event.threadID === "thr_sib"),
      true,
    );
    assert.equal(events.some((event) => event.reason === "project_paused"), true);
  });
});

test("[v0.12.1-c] unarchive y resume no restauran automatizaciones cruzadas, y no pierden ni duplican al salir", async () => {
  await withTempDir("opencode-loom-v0121c-cross-", async (dir) => {
    const store = new ProjectStore(path.join(dir, "state.json"));
    const drainCalls: string[] = [];
    const failOnceNames = new Set<string>();
    const harness = createTestContext(dir, {
      onAutomationCreate: async ({ name }) => {
        if (failOnceNames.has(name)) {
          failOnceNames.delete(name);
          throw new Error(`create failed for ${name}`);
        }
      },
    });

    const lifecycle = createLifecycleRuntime({
      ctx: harness.ctx,
      store,
      nowMs: () => 4000,
      emitChange: async () => undefined,
      syncCoordinatorContext: async () => undefined,
      drainProjectQueue: async (projectID) => {
        drainCalls.push(projectID);
        return [];
      },
      automation: harness.ctx.experimental?.automation,
    });

    const suspended = [{ name: "daily", schedule: "every 1h", prompt: "ping" }];

    // Path 1: unarchive first (still paused -> keep suspended), then resume (restore once).
    await store.saveProject(
      makeProject({
        id: "proj_u_first",
        directory: dir,
        paused: true,
        archived: true,
        archivedAt: 1000,
        suspendedAutomations: suspended,
      }),
    );
    await lifecycle.unarchiveProject("proj_u_first");
    assert.equal(harness.automations.length, 0);
    const afterUnarchive = await store.getProject("proj_u_first");
    assert.equal(afterUnarchive?.archived, undefined);
    assert.equal(afterUnarchive?.paused, true);
    assert.deepEqual(afterUnarchive?.suspendedAutomations, suspended);

    await Promise.all([
      lifecycle.resumeProject("proj_u_first"),
      lifecycle.resumeProject("proj_u_first"),
    ]);
    assert.equal(harness.automations.filter((item) => item.projectID === "proj_u_first").length, 1);
    const afterResume = await store.getProject("proj_u_first");
    assert.equal(afterResume?.paused, false);
    assert.equal(afterResume?.suspendedAutomations, undefined);

    // Path 2: resume first (still archived -> keep suspended and do not drain), then unarchive (restore once).
    drainCalls.length = 0;
    await store.saveProject(
      makeProject({
        id: "proj_r_first",
        directory: dir,
        paused: true,
        archived: true,
        archivedAt: 1000,
        suspendedAutomations: suspended,
      }),
    );
    await lifecycle.resumeProject("proj_r_first");
    assert.equal(harness.automations.filter((item) => item.projectID === "proj_r_first").length, 0);
    assert.equal(drainCalls.length, 0);
    const afterResumeArchived = await store.getProject("proj_r_first");
    assert.equal(afterResumeArchived?.paused, false);
    assert.equal(afterResumeArchived?.archived, true);
    assert.deepEqual(afterResumeArchived?.suspendedAutomations, suspended);

    await Promise.all([
      lifecycle.unarchiveProject("proj_r_first"),
      lifecycle.unarchiveProject("proj_r_first"),
    ]);
    assert.equal(harness.automations.filter((item) => item.projectID === "proj_r_first").length, 1);
    const afterBoth = await store.getProject("proj_r_first");
    assert.equal(afterBoth?.archived, undefined);
    assert.equal(afterBoth?.suspendedAutomations, undefined);

    // Path 3: partial create failure keeps only the failed automation and retries cleanly without duplicates.
    failOnceNames.add("job-b");
    await store.saveProject(
      makeProject({
        id: "proj_partial",
        directory: dir,
        paused: true,
        suspendedAutomations: [
          { name: "job-a", schedule: "every 1h", prompt: "a" },
          { name: "job-b", schedule: "every 2h", prompt: "b" },
        ],
      }),
    );
    await lifecycle.resumeProject("proj_partial");
    assert.deepEqual(
      harness.automations.filter((item) => item.projectID === "proj_partial").map((item) => item.name),
      ["job-a"],
    );
    assert.deepEqual(
      (await store.getProject("proj_partial"))?.suspendedAutomations?.map((item) => item.name),
      ["job-b"],
    );

    await lifecycle.resumeProject("proj_partial");
    assert.deepEqual(
      harness.automations
        .filter((item) => item.projectID === "proj_partial")
        .map((item) => item.name)
        .sort(),
      ["job-a", "job-b"],
    );
    assert.equal((await store.getProject("proj_partial"))?.suspendedAutomations, undefined);
  });
});

test("[v0.12.1-c] replyPermission y replyForm rechazan proyectos pausados con PROJECT_PAUSED_ERROR y no reactivan tras pausa concurrente", async () => {
  await withTempDir("opencode-loom-v0121c-reply-", async (dir) => {
    const store = new ProjectStore(path.join(dir, "state.json"));
    let pauseOnReply = false;

    const harness = createTestContext(dir, {
      onPermissionReply: async () => {
        if (pauseOnReply) {
          await store.mutateProject("proj_1", (current) => ({ ...current, paused: true }));
        }
      },
      onFormReply: async () => {
        if (pauseOnReply) {
          await store.mutateProject("proj_1", (current) => ({ ...current, paused: true }));
        }
      },
    });
    harness.sessions.set("ses_w", makeSessionInfo("ses_w", dir));

    await store.saveProject(makeProject({ id: "proj_1", directory: dir, paused: true }));
    await store.saveThread(
      makeThread({
        id: "thr_wait",
        projectID: "proj_1",
        sessionID: "ses_w",
        status: "waiting_on_you",
        waitingReason: "Permiso",
        directory: dir,
      }),
    );

    const dispose = await setupProjectsPlugin(harness.ctx, store, {
      now: () => 5000,
      snoozeCheckIntervalMs: 3_600_000,
      prWatcherIntervalMs: 3_600_000,
      autoResolveIntervalMs: 3_600_000,
      notificationBatchWindowMs: 0,
      firstTurnSetup: false,
    });

    try {
      // Blocked when already paused.
      const permErr = await harness.callRpc("replyPermission", {
        threadID: "thr_wait",
        requestID: "req_1",
        decision: "once",
      });
      assert.equal(prop(permErr, "__rpcError"), true);
      assert.equal(prop(permErr, "message"), PROJECT_PAUSED_ERROR);
      assert.equal(prop(prop(permErr, "data"), "reason"), "project_paused");
      assert.equal(harness.permissionReplies.length, 0);

      const formErr = await harness.callRpc("replyForm", {
        threadID: "thr_wait",
        formID: "form_1",
        answer: "ok",
      });
      assert.equal(prop(formErr, "__rpcError"), true);
      assert.equal(prop(formErr, "message"), PROJECT_PAUSED_ERROR);
      assert.equal(prop(prop(formErr, "data"), "reason"), "project_paused");
      assert.equal(harness.formGets.length, 0);
      assert.equal(harness.formReplies.length, 0);
      assert.equal((await store.getThread("thr_wait"))?.status, "waiting_on_you");

      // Concurrent pause while permission.reply is in flight: does not reactivate thread.
      await store.mutateProject("proj_1", (current) => ({ ...current, paused: false }));
      pauseOnReply = true;
      const permRace = await harness.callRpc("replyPermission", {
        threadID: "thr_wait",
        requestID: "req_2",
        decision: "once",
      });
      assert.equal(prop(permRace, "replied"), true);
      assert.equal((await store.getThread("thr_wait"))?.status, "waiting_on_you");

      // Concurrent pause while form.reply is in flight: does not reactivate thread.
      await store.mutateProject("proj_1", (current) => ({ ...current, paused: false }));
      const formRace = await harness.callRpc("replyForm", {
        threadID: "thr_wait",
        formID: "form_2",
        answer: { choice: "yes" },
      });
      assert.equal(prop(formRace, "replied"), true);
      assert.equal((await store.getThread("thr_wait"))?.status, "waiting_on_you");
    } finally {
      harness.closeEvents();
      await dispose();
    }
  });
});

test("[v0.12.1-c] rebindProjectAutomations crea la nueva antes de borrar la antigua y no la pierde si create falla", async () => {
  await withTempDir("opencode-loom-v0121c-rebind-", async (dir) => {
    const store = new ProjectStore(path.join(dir, "state.json"));
    let failCreateName: string | undefined;
    let failDeleteID: string | undefined;
    const harness = createTestContext(dir, {
      onAutomationCreate: async ({ name }) => {
        if (name === failCreateName) throw new Error("create boom");
      },
      onAutomationDelete: async (id) => {
        if (id === failDeleteID) throw new Error("delete boom");
      },
    });

    await store.saveProject(makeProject({ id: "proj_1", directory: dir, coordinatorSessionID: "ses_coord_1" }));
    harness.automations.push(
      makeAutomationInfo({
        id: "auto_1",
        name: "Alpha diaria",
        projectID: "proj_1",
        sessionID: "ses_coord_1",
        directory: dir,
        prompt: "p1",
      }),
    );

    const lifecycle = createLifecycleRuntime({
      ctx: harness.ctx,
      store,
      nowMs: () => 6000,
      emitChange: async () => undefined,
      syncCoordinatorContext: async () => undefined,
      drainProjectQueue: async () => [],
      automation: harness.ctx.experimental?.automation,
    });

    // Case 1: create fails -> old automation is NOT deleted.
    failCreateName = "Alpha diaria";
    const afterFailedRebind = await lifecycle.restartCoordinator("proj_1");
    assert.ok(afterFailedRebind);
    assert.deepEqual(
      harness.automationOps.map((item) => item.op),
      ["create"],
    );
    assert.equal(harness.automations.length, 1);
    assert.equal(harness.automations[0]?.id, "auto_1");

    // Case 2: create succeeds before delete -> order is ["create", "delete"].
    failCreateName = undefined;
    harness.automationOps.length = 0;
    const coordBefore = afterFailedRebind.project.coordinatorSessionID;
    harness.automations[0] = makeAutomationInfo({
      id: "auto_1",
      name: "Alpha diaria",
      projectID: "proj_1",
      sessionID: coordBefore,
      directory: dir,
      prompt: "p1",
    });
    harness.automations.push(
      makeAutomationInfo({
        id: "auto_2",
        name: "Alpha semanal",
        projectID: "proj_1",
        sessionID: coordBefore,
        directory: dir,
        prompt: "p2",
      }),
    );
    failDeleteID = "auto_1";

    const afterRebind = await lifecycle.restartCoordinator("proj_1");
    assert.ok(afterRebind);
    const nextCoord = afterRebind.project.coordinatorSessionID;
    assert.deepEqual(
      harness.automationOps.map((item) => item.op),
      ["create", "delete", "create", "delete"],
    );
    assert.equal(
      harness.automations.some((item) => item.name === "Alpha diaria" && item.sessionID === nextCoord),
      true,
    );
    assert.equal(
      harness.automations.some((item) => item.name === "Alpha semanal" && item.sessionID === nextCoord),
      true,
    );
    assert.equal(
      harness.automations.some((item) => item.id === "auto_2"),
      false,
    );
  });
});
