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
import {
  classifyProviderError,
  isLimitErrorKind,
  isProjectPausedError,
  isSessionNotFoundError,
  isTierEscalationBlockingKind,
  PROJECT_PAUSED_ERROR,
} from "./errors.ts";
import { createGitWorktree, prop, readBool, readString } from "./server-helpers.ts";
import { ProjectStore } from "./store.ts";
import type { ProjectRecord, ThreadRecord } from "./types.ts";

const execFileAsync = promisify(execFile);

type SessionInfo = Awaited<ReturnType<Plugin.Context["session"]["get"]>>;
type ContextMessages = Awaited<ReturnType<Plugin.Context["session"]["context"]>>;
type AutomationInfoItem = Awaited<
  ReturnType<Plugin.Context["experimental"]["automation"]["list"]>
>[number];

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
    goal: "Construir v0.12",
    directory: "C:\\Repos\\Alpha",
    coordinatorSessionID: "ses_coord_1",
    instructions: "Usa tests estrictos.",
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
    goal: "Implementar v0.12",
    status: "working",
    subtitle: "Iniciando",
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

function createV012Harness(directory: string, nowValue: number = 1_798_000_000_000) {
  const sessions = new Map<string, SessionInfo>();
  const contextBySession = new Map<string, ContextMessages>();
  const prompts: Array<{ sessionID: string; text: string }> = [];
  const synthetics: Array<{ sessionID: string; text: string }> = [];
  const interrupts: Array<{ sessionID: string; resume?: boolean }> = [];
  const sessionCreates: Array<{ id: string; directory?: string; metadata?: Record<string, unknown> }> = [];
  const switchedModels: Array<{ sessionID: string; model: { providerID: string; id: string; variant?: string } }> = [];
  const rpcEvents: Array<{ name: string; payload: unknown }> = [];
  const automations: AutomationInfoItem[] = [];
  const deletedAutomationIDs: string[] = [];
  const promptErrors = new Map<string, Error>();
  const rpcHandlers = new Map<
    string,
    (input: unknown, context: { signal: AbortSignal; error: (type: string, message: string, data?: unknown) => unknown }) => Promise<unknown>
  >();
  const eventQueue: MockEvent[] = [];
  let contextHook: ((event: { sessionID?: string; system: Array<{ type: string; text: string }> }) => Promise<void>) | undefined;
  let retryHook: ((event: unknown) => Promise<void>) | undefined;
  let waitingResolve: (() => void) | undefined;
  let closed = false;
  let nextCreatedSession = 1;
  let nextAutomationID = 1;
  let currentNow = nowValue;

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
          const [name, payload] = args;
          rpcEvents.push({ name: String(name), payload });
        },
      },
    };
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
        const id = `ses_created_${nextCreatedSession}`;
        nextCreatedSession += 1;
        const targetDirectory = input?.location?.directory ?? directory;
        const info = makeSessionInfo(id, targetDirectory);
        sessions.set(id, info);
        sessionCreates.push({
          id,
          directory: targetDirectory,
          metadata: input?.metadata ?? undefined,
        });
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
      switchModel: async (input) => {
        const modelRef = input.model;
        switchedModels.push({
          sessionID: input.sessionID,
          model: {
            providerID: modelRef.providerID,
            id: modelRef.id,
            ...(modelRef.variant !== undefined ? { variant: modelRef.variant } : {}),
          },
        });
      },
      prompt: async (input) => {
        const forced = promptErrors.get(input.sessionID);
        if (forced) throw forced;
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
        if (!sessions.has(input.sessionID)) throw new Error(`SessionNotFoundError: ${input.sessionID}`);
        interrupts.push({ sessionID: input.sessionID, resume: input.resume });
        return { interrupted: true };
      },
      update: async () => undefined,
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
        if (name === "retry") {
          retryHook = async (event) => {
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
        list: async (input) =>
          automations.filter((item) => !input?.directory || item.directory === input.directory),
        create: async (input) => {
          const projectID = readString(input.state, "projectID") ?? "proj_unknown";
          const id = `auto_created_${nextAutomationID}`;
          nextAutomationID += 1;
          const created = makeAutomationInfo({
            id,
            name: input.name,
            projectID,
            sessionID: input.sessionID ?? "",
            directory: input.directory ?? directory,
            prompt: input.action.type === "prompt" ? input.action.prompt : "",
          });
          automations.push(created);
          return created;
        },
        delete: async (input) => {
          deletedAutomationIDs.push(input.automationID);
          const idx = automations.findIndex((item) => item.id === input.automationID);
          if (idx !== -1) automations.splice(idx, 1);
        },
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

  const triggerRetryHook = async (input: {
    sessionID: string;
    errorType?: string;
    status?: number;
    message?: string;
    retry?: boolean;
    delayMs?: number;
  }): Promise<{ retry: boolean; delay?: number }> => {
    if (!retryHook) throw new Error("retry hook must be registered");
    const event = {
      sessionID: input.sessionID,
      error: {
        type: input.errorType ?? "rate_limit",
        message: input.message ?? "429 Too Many Requests",
        ...(input.status !== undefined ? { status: input.status } : { status: 429 }),
      },
      attempt: 1,
      decision:
        input.retry === false
          ? { retry: false }
          : { retry: true, delay: input.delayMs ?? 30_000 },
    };
    await retryHook(event);
    return event.decision;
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
    contextBySession,
    prompts,
    synthetics,
    interrupts,
    sessionCreates,
    switchedModels,
    rpcEvents,
    automations,
    deletedAutomationIDs,
    promptErrors,
    pushEvent,
    callRpc,
    triggerRetryHook,
    closeEvents,
    now: () => currentNow,
    setNow: (value: number) => {
      currentNow = value;
    },
  };
}

const FAST_INTERVALS: ProjectsPluginOptions = {
  snoozeCheckIntervalMs: 3_600_000,
  prWatcherIntervalMs: 3_600_000,
  autoResolveIntervalMs: 3_600_000,
  notificationBatchWindowMs: 0,
};

async function withTempDir(prefix: string, run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  try {
    await run(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

async function delay(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForCondition(predicate: () => Promise<boolean>, timeoutMs: number = 3000): Promise<void> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (await predicate()) return;
    await delay(20);
  }
  assert.fail("condition not met within timeout");
}

test("[v0.12] classifyProviderError reconoce formas reales del host", () => {
  assert.equal(classifyProviderError({ status: 429 }).kind, "rate_limit");
  assert.equal(classifyProviderError({ type: "FreeUsageLimitError", message: "FreeUsageLimitError" }).kind, "free_limit");
  assert.equal(classifyProviderError({ type: "provider.free-limit", message: "Free usage limit reached" }).kind, "free_limit");
  assert.equal(
    classifyProviderError({ message: "Free usage limit reached. Switch models." }).kind,
    "free_limit",
  );
  assert.equal(
    classifyProviderError({ response: { body: "FreeUsageLimitError: quota exhausted" } }).kind,
    "free_limit",
  );
  assert.equal(classifyProviderError({ type: "provider.rate-limit" }).kind, "rate_limit");
  assert.equal(classifyProviderError({ status: 402, message: "402 Payment Required" }).kind, "payment");
  assert.equal(classifyProviderError({ message: "Insufficient credits" }).kind, "payment");
  assert.equal(classifyProviderError({ type: "provider.quota" }).kind, "quota");
  assert.equal(classifyProviderError({ type: "provider.budget-limit" }).kind, "budget");
  assert.equal(classifyProviderError({ type: "provider.go-limit" }).kind, "quota");
  assert.equal(classifyProviderError({ type: "provider.auth" }).kind, "auth");
  assert.equal(classifyProviderError({ status: 403 }).kind, "auth");
  assert.equal(classifyProviderError({ message: "mystery error" }).kind, "other");

  const payment = classifyProviderError({ status: 402, message: "402 Payment Required: Insufficient credits" });
  assert.match(payment.summary, /402/);
  assert.match(payment.summary, /sin saldo/i);

  const freeLimit = classifyProviderError({ type: "provider.free-limit", message: "Free usage limit reached" });
  assert.match(freeLimit.summary, /Límite de uso gratuito/);
});

test("[v0.12] isLimitErrorKind / isTierEscalationBlockingKind / isSessionNotFoundError", () => {
  assert.equal(isLimitErrorKind("rate_limit"), true);
  assert.equal(isLimitErrorKind("quota"), true);
  assert.equal(isLimitErrorKind("free_limit"), true);
  assert.equal(isLimitErrorKind("budget"), true);
  assert.equal(isLimitErrorKind("payment"), false);
  assert.equal(isLimitErrorKind("other"), false);

  assert.equal(isTierEscalationBlockingKind("rate_limit"), true);
  assert.equal(isTierEscalationBlockingKind("free_limit"), true);
  assert.equal(isTierEscalationBlockingKind("payment"), true);
  assert.equal(isTierEscalationBlockingKind("auth"), true);
  assert.equal(isTierEscalationBlockingKind("other"), false);

  assert.equal(isSessionNotFoundError({ _tag: "SessionNotFoundError", message: "x" }), true);
  assert.equal(isSessionNotFoundError(new Error("SessionNotFoundError: ses_x")), true);
  assert.equal(isSessionNotFoundError(new Error("Session not found: ses_x")), true);
  assert.equal(isSessionNotFoundError(new Error("429 Too Many Requests")), false);
  assert.equal(isSessionNotFoundError(undefined), false);
});

test("[v0.12] execution.failed lee data.error, no escala en 402 y persiste el motivo real", async () => {
  await withTempDir("opencode-projects-v012-fail-", async (dir) => {
    const store = new ProjectStore(path.join(dir, "state.json"));
    await store.saveProject(
      makeProject({
        id: "proj_1",
        directory: dir,
        modelTiers: {
          fast: { providerID: "p", modelID: "fast-m" },
          standard: { providerID: "p", modelID: "std-m" },
        },
      }),
    );
    await store.saveThread(
      makeThread({ id: "thr_402", sessionID: "ses_402", tier: "fast", model: "p/fast-m", directory: dir }),
    );
    const harness = createV012Harness(dir);
    harness.sessions.set("ses_402", makeSessionInfo("ses_402", dir));
    const dispose = await setupProjectsPlugin(harness.ctx, store, {
      ...FAST_INTERVALS,
      now: harness.now,
    });
    try {
      harness.pushEvent({
        type: "session.execution.failed",
        data: {
          sessionID: "ses_402",
          error: { type: "provider.payment", message: "402 Payment Required: Insufficient credits", status: 402 },
        },
      });
      await waitForCondition(async () => (await store.getThread("thr_402"))?.status === "waiting_on_you");

      const thread = await store.getThread("thr_402");
      assert.ok(thread);
      assert.equal(thread.status, "waiting_on_you");
      assert.equal(thread.escalationCount, undefined, "402 must not escalate tier");
      assert.match(String(thread.waitingReason), /402/);
      assert.match(String(thread.waitingReason), /sin saldo/i);
      assert.equal(harness.switchedModels.length, 0);
      assert.equal(harness.prompts.length, 0, "no re-prompt on payment failure");
      await waitForCondition(async () => harness.synthetics.some((s) => s.sessionID === "ses_coord_1"));
      const notice = harness.synthetics.find((s) => s.sessionID === "ses_coord_1");
      assert.ok(notice, "coordinator must be notified with the real reason");
      assert.match(notice.text, /402/);
    } finally {
      harness.closeEvents();
      await dispose();
    }
  });
});

test("[v0.12] execution.failed sin data.error mantiene el escalado existente", async () => {
  await withTempDir("opencode-projects-v012-esc-", async (dir) => {
    const store = new ProjectStore(path.join(dir, "state.json"));
    await store.saveProject(
      makeProject({
        id: "proj_1",
        directory: dir,
        modelTiers: {
          fast: { providerID: "p", modelID: "fast-m" },
          standard: { providerID: "p", modelID: "std-m" },
        },
      }),
    );
    await store.saveThread(
      makeThread({ id: "thr_esc", sessionID: "ses_esc", tier: "fast", model: "p/fast-m", directory: dir }),
    );
    const harness = createV012Harness(dir);
    harness.sessions.set("ses_esc", makeSessionInfo("ses_esc", dir));
    const dispose = await setupProjectsPlugin(harness.ctx, store, {
      ...FAST_INTERVALS,
      now: harness.now,
    });
    try {
      harness.pushEvent({ type: "session.execution.failed", sessionID: "ses_esc" });
      await waitForCondition(async () => (await store.getThread("thr_esc"))?.tier === "standard");

      const thread = await store.getThread("thr_esc");
      assert.ok(thread);
      assert.equal(thread.status, "working");
      assert.equal(thread.tier, "standard");
      assert.equal(thread.escalationCount, 1);
      assert.equal(harness.switchedModels.length, 1);
    } finally {
      harness.closeEvents();
      await dispose();
    }
  });
});

test("[v0.12] autoContinueAfterLimit=false no se revierte con un execution.failed posterior", async () => {
  await withTempDir("opencode-projects-v012-limit-", async (dir) => {
    const store = new ProjectStore(path.join(dir, "state.json"));
    await store.saveProject(makeProject({ id: "proj_1", directory: dir, autoContinueAfterLimit: false }));
    await store.saveThread(makeThread({ id: "thr_lim", sessionID: "ses_lim", directory: dir }));
    const harness = createV012Harness(dir);
    harness.sessions.set("ses_lim", makeSessionInfo("ses_lim", dir));
    const dispose = await setupProjectsPlugin(harness.ctx, store, {
      ...FAST_INTERVALS,
      now: harness.now,
    });
    try {
      const decision = await harness.triggerRetryHook({ sessionID: "ses_lim", delayMs: 45_000 });
      assert.equal(decision.retry, false);

      harness.pushEvent({
        type: "session.execution.failed",
        data: {
          sessionID: "ses_lim",
          error: { type: "provider.rate-limit", message: "429 Too Many Requests", status: 429 },
        },
      });
      await delay(150);

      const thread = await store.getThread("thr_lim");
      assert.ok(thread);
      assert.equal(thread.status, "waiting_on_you", "execution.failed must not revert waiting_on_you");
      assert.equal(thread.escalationCount, undefined);
      assert.equal(harness.switchedModels.length, 0);
      assert.equal(harness.prompts.length, 0);
    } finally {
      harness.closeEvents();
      await dispose();
    }
  });
});

test("[v0.12] reconciliación: sesión ausente deja waiting_on_you, notifica y drena la cola", async () => {
  await withTempDir("opencode-projects-v012-recon-", async (dir) => {
    const store = new ProjectStore(path.join(dir, "state.json"));
    await store.saveProject(makeProject({ id: "proj_1", directory: dir, maxConcurrentThreads: 1 }));
    await store.saveThread(makeThread({ id: "thr_gone", sessionID: "ses_gone", directory: dir }));
    await store.saveThread(
      makeThread({ id: "thr_q", sessionID: "", status: "queued", subtitle: "En cola...", directory: dir }),
    );
    const harness = createV012Harness(dir);
    // ses_gone is intentionally NOT registered, so context() throws SessionNotFoundError.
    const dispose = await setupProjectsPlugin(harness.ctx, store, {
      ...FAST_INTERVALS,
      now: harness.now,
    });
    try {
      await waitForCondition(async () => (await store.getThread("thr_gone"))?.status === "waiting_on_you");

      const gone = await store.getThread("thr_gone");
      assert.ok(gone);
      assert.equal(gone.status, "waiting_on_you");
      assert.match(String(gone.waitingReason), /Sesión no encontrada/);

      await waitForCondition(async () => harness.synthetics.some((s) => s.sessionID === "ses_coord_1"));
      const notice = harness.synthetics.find((s) => s.sessionID === "ses_coord_1");
      assert.ok(notice, "coordinator must be notified about the missing session");

      // The freed concurrency slot must let the queued thread start.
      await waitForCondition(async () => (await store.getThread("thr_q"))?.status === "working");
    } finally {
      harness.closeEvents();
      await dispose();
    }
  });
});

test("[v0.12] reconciliación: outcome interrupted/failed usa el error real", async () => {
  await withTempDir("opencode-projects-v012-recon2-", async (dir) => {
    const store = new ProjectStore(path.join(dir, "state.json"));
    await store.saveProject(makeProject({ id: "proj_1", directory: dir }));
    await store.saveThread(makeThread({ id: "thr_int", sessionID: "ses_int", directory: dir }));
    const harness = createV012Harness(dir);
    harness.sessions.set("ses_int", makeSessionInfo("ses_int", dir));
    harness.contextBySession.set("ses_int", [
      {
        id: "m_idle",
        time: { created: 100 },
        type: "idle",
        outcome: "failed",
        error: { type: "provider.free-limit", message: "Free usage limit reached" },
      },
    ]);
    const dispose = await setupProjectsPlugin(harness.ctx, store, {
      ...FAST_INTERVALS,
      now: harness.now,
    });
    try {
      await waitForCondition(async () => (await store.getThread("thr_int"))?.status === "waiting_on_you");

      const thread = await store.getThread("thr_int");
      assert.ok(thread);
      assert.equal(thread.status, "waiting_on_you");
      assert.match(String(thread.waitingReason), /Límite de uso gratuito/);
    } finally {
      harness.closeEvents();
      await dispose();
    }
  });
});

test("[v0.12] promptWithSessionRecovery solo recrea la sesión ante SessionNotFoundError", async () => {
  await withTempDir("opencode-projects-v012-recover-", async (dir) => {
    const store = new ProjectStore(path.join(dir, "state.json"));
    await store.saveProject(makeProject({ id: "proj_1", directory: dir }));
    await store.saveThread(
      makeThread({ id: "thr_missing", sessionID: "ses_gone", status: "idle", directory: dir }),
    );
    await store.saveThread(
      makeThread({ id: "thr_429", sessionID: "ses_429", status: "idle", directory: dir }),
    );
    const harness = createV012Harness(dir);
    harness.sessions.set("ses_429", makeSessionInfo("ses_429", dir));
    harness.promptErrors.set("ses_429", new Error("429 Too Many Requests"));
    const dispose = await setupProjectsPlugin(harness.ctx, store, {
      ...FAST_INTERVALS,
      now: harness.now,
    });
    try {
      // Session missing -> recreates.
      const recovered = await harness.callRpc("sendToThread", { threadID: "thr_missing", message: "sigue" });
      const recoveredThread = prop(recovered, "thread");
      const newSessionID = readString(recoveredThread, "sessionID");
      assert.ok(newSessionID);
      assert.notEqual(newSessionID, "ses_gone");
      assert.equal(harness.sessionCreates.length, 1);

      // Transient error -> does NOT recreate, error propagates.
      await assert.rejects(
        () => harness.callRpc("sendToThread", { threadID: "thr_429", message: "sigue" }),
      );
      assert.equal(harness.sessionCreates.length, 1, "no new session for a non-session error");
      const thread429 = await store.getThread("thr_429");
      assert.equal(thread429?.status, "waiting_on_you");
    } finally {
      harness.closeEvents();
      await dispose();
    }
  });
});

test("[v0.12] pausa interrumpe hilos, bloquea mensajes/automatizaciones y reanuda", async () => {
  await withTempDir("opencode-projects-v012-pause-", async (dir) => {
    const store = new ProjectStore(path.join(dir, "state.json"));
    await store.saveProject(makeProject({ id: "proj_1", directory: dir }));
    await store.saveThread(makeThread({ id: "thr_work", sessionID: "ses_w", directory: dir }));
    const harness = createV012Harness(dir);
    harness.sessions.set("ses_w", makeSessionInfo("ses_w", dir));
    harness.automations.push(
      makeAutomationInfo({
        id: "auto_1",
        name: "tick",
        projectID: "proj_1",
        sessionID: "ses_coord_1",
        directory: dir,
        prompt: "ping",
      }),
    );
    const dispose = await setupProjectsPlugin(harness.ctx, store, {
      ...FAST_INTERVALS,
      now: harness.now,
    });
    try {
      const paused = await harness.callRpc("updateProject", { projectID: "proj_1", paused: true });
      assert.equal(readBool(prop(prop(paused, "snapshot"), "project"), "paused"), true);

      // Interrupted working thread -> idle "En pausa".
      const workThread = await store.getThread("thr_work");
      assert.ok(workThread);
      assert.equal(workThread.status, "idle");
      assert.equal(workThread.subtitle, "En pausa");
      assert.equal(harness.interrupts.some((i) => i.sessionID === "ses_w"), true);

      // Automation suspended.
      assert.deepEqual(harness.deletedAutomationIDs, ["auto_1"]);

      // Sending a message while paused is blocked.
      const blocked = await harness.callRpc("sendToThread", { threadID: "thr_work", message: "hola" });
      assert.equal(prop(blocked, "__rpcError"), true);
      assert.equal(prop(blocked, "type"), "unavailable");
      assert.equal(harness.prompts.length, 0);

      // Creating an automation while paused is blocked.
      const createdAuto = await harness.callRpc("createAutomation", {
        projectID: "proj_1",
        name: "n",
        prompt: "p",
        schedule: "1h",
      });
      assert.equal(prop(createdAuto, "__rpcError"), true);
      assert.equal(prop(createdAuto, "type"), "unavailable");

      // Resume restores automations and allows messaging.
      await harness.callRpc("updateProject", { projectID: "proj_1", paused: false });
      const resumed = await harness.callRpc("sendToThread", { threadID: "thr_work", message: "continúa" });
      assert.equal(readString(prop(resumed, "thread"), "status"), "working");
      assert.equal(harness.prompts.length, 1);
    } finally {
      harness.closeEvents();
      await dispose();
    }
  });
});

test("[v0.12] deleteProject interrumpe hilos, borra automatizaciones y datos", async () => {
  await withTempDir("opencode-projects-v012-delete-", async (dir) => {
    const store = new ProjectStore(path.join(dir, "state.json"));
    await store.saveProject(makeProject({ id: "proj_1", directory: dir }));
    await store.saveThread(makeThread({ id: "thr_work", sessionID: "ses_w", directory: dir }));
    await store.saveThread(
      makeThread({ id: "thr_idle", sessionID: "ses_i", status: "idle", subtitle: "Listo", directory: dir }),
    );
    const harness = createV012Harness(dir);
    harness.sessions.set("ses_w", makeSessionInfo("ses_w", dir));
    harness.sessions.set("ses_i", makeSessionInfo("ses_i", dir));
    harness.automations.push(
      makeAutomationInfo({
        id: "auto_del",
        name: "tick",
        projectID: "proj_1",
        sessionID: "ses_coord_1",
        directory: dir,
        prompt: "ping",
      }),
    );
    const dispose = await setupProjectsPlugin(harness.ctx, store, {
      ...FAST_INTERVALS,
      now: harness.now,
    });
    try {
      const result = await harness.callRpc("deleteProject", { projectID: "proj_1" });
      assert.equal(readBool(result, "deleted"), true);
      assert.equal(harness.interrupts.some((i) => i.sessionID === "ses_w"), true);
      assert.deepEqual(harness.deletedAutomationIDs, ["auto_del"]);
      assert.equal(await store.getProject("proj_1"), undefined);
      assert.equal((await store.listThreads("proj_1")).length, 0);
    } finally {
      harness.closeEvents();
      await dispose();
    }
  });
});

test("[v0.12] deleteProject elimina worktrees Loom limpios", async (t) => {
  const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), "opencode-projects-v012-wt-repo-"));
  const wtRoot = await fs.mkdtemp(path.join(os.tmpdir(), "opencode-projects-v012-wt-root-"));
  try {
    await execFileAsync("git", ["init", "-q"], { cwd: repoDir });
    await execFileAsync("git", ["config", "user.email", "t@example.com"], { cwd: repoDir });
    await execFileAsync("git", ["config", "user.name", "tester"], { cwd: repoDir });
    await fs.writeFile(path.join(repoDir, "seed.txt"), "seed");
    await execFileAsync("git", ["add", "seed.txt"], { cwd: repoDir });
    await execFileAsync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir });

    const worktreeDir = await createGitWorktree(repoDir, "wt-del", "thread/wt-del", wtRoot);
    await fs.access(worktreeDir);

    const store = new ProjectStore(path.join(wtRoot, "state.json"));
    await store.saveProject(makeProject({ id: "proj_1", directory: repoDir }));
    await store.saveThread(
      makeThread({
        id: "thr_wt",
        sessionID: "ses_w",
        status: "working",
        directory: repoDir,
        worktreeDirectory: worktreeDir,
      }),
    );
    const harness = createV012Harness(repoDir);
    harness.sessions.set("ses_w", makeSessionInfo("ses_w", repoDir));
    const dispose = await setupProjectsPlugin(harness.ctx, store, {
      ...FAST_INTERVALS,
      now: harness.now,
    });
    try {
      const result = await harness.callRpc("deleteProject", { projectID: "proj_1" });
      assert.equal(readBool(result, "deleted"), true);
      await assert.rejects(() => fs.access(worktreeDir), "worktree must be removed");
    } finally {
      harness.closeEvents();
      await dispose();
    }
  } catch (error) {
    if (error instanceof Error && /git/.test(error.message)) {
      t.skip("git unavailable in this environment");
    } else {
      throw error;
    }
  } finally {
    await fs.rm(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined);
    await fs.rm(wtRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined);
  }
});
