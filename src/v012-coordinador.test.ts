import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { Plugin } from "@opencode/plugin";
import { setupProjectsPlugin, type ProjectsPluginContext, type ProjectsPluginOptions } from "./index.ts";
import { prop, readNumber, readString } from "./server-helpers.ts";
import {
  COORDINATOR_SYSTEM_PROMPT,
  WORKER_SYSTEM_PROMPT,
  buildCoordinatorContextBlock,
  buildWorkerContextBlock,
} from "./prompts.ts";
import {
  isUrgentNotificationHeadline,
  shouldResumeCoordinator,
} from "./notify.ts";
import { ThreadNotificationBatcher } from "./server-usage.ts";
import { pruneSessionTools } from "./tool-policy.ts";
import {
  CONTEXT_MEMORY_ENTRY_MAX_CHARS,
  isMemoryEntryDuplicateOfInstructions,
} from "./memory-context.ts";
import { ProjectStore } from "./store.ts";
import type { ProjectRecord, ThreadRecord } from "./types.ts";

type SessionInfo = Awaited<ReturnType<Plugin.Context["session"]["get"]>>;

interface SyntheticRecord {
  readonly sessionID: string;
  readonly description?: string;
  readonly text: string;
  readonly metadata?: Record<string, unknown>;
  readonly delivery?: string;
  readonly resume?: boolean;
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

function createHarness(directory: string) {
  const sessions = new Map<string, SessionInfo>();
  const synthetics: SyntheticRecord[] = [];
  const prompts: Array<{ sessionID: string; text: string }> = [];
  const toolHandlers = new Map<
    string,
    (input: unknown, context: { sessionID: string }) => Promise<unknown>
  >();
  const toolSchemas = new Map<string, { description: string; input: unknown }>();
  let contextHook: ((event: unknown) => Promise<void>) | undefined;
  let idleHook: ((event: unknown) => Promise<void>) | undefined;
  let stepHook: ((event: { sessionID: string; first: boolean; messages: Array<{ text: string; description?: string; metadata?: Record<string, unknown> }> }) => Promise<void>) | undefined;
  let waitingResolve: (() => void) | undefined;
  let closed = false;

  sessions.set("ses_coord_1", makeSessionInfo("ses_coord_1", directory));

  const subscribeEvents: ProjectsPluginContext["event"]["subscribe"] = (subOptions) => {
    const signal = subOptions?.signal;
    return {
      async *[Symbol.asyncIterator]() {
        while (!closed && !signal?.aborted) {
          await new Promise<void>((resolve) => {
            waitingResolve = resolve;
            signal?.addEventListener("abort", () => resolve(), { once: true });
          });
        }
      },
    };
  };

  const ctx: ProjectsPluginContext = {
    location: { directory },
    session: {
      create: async (input) => {
        const id = `ses_created_${sessions.size + 1}`;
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
          time: { created: 1000 },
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
          time: { created: 1000 },
          type: "synthetic",
          payload: { text: input.text },
          delivery: "queue",
        };
      },
      interrupt: async () => ({ interrupted: true }),
      update: async () => undefined,
      context: async () => [],
      hook: async (name, handler) => {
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
            toolSchemas.set(toolDef.name, {
              description: toolDef.description,
              input: toolDef.input,
            });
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
        events: {
          emit: async () => undefined,
        },
      }),
    },
    event: {
      subscribe: subscribeEvents,
    },
  };

  const triggerContextHook = async (event: {
    sessionID: string;
    system: Array<{ type: string; text: string }>;
    tools?: Record<string, unknown>;
  }): Promise<string> => {
    if (!contextHook) throw new Error("context hook must be registered");
    await contextHook(event);
    return event.system.map((part) => part.text).join("\n");
  };

  const triggerIdleHook = async (sessionID: string): Promise<void> => {
    if (!idleHook) throw new Error("experimental.idle hook must be registered");
    await idleHook({ sessionID, background: [] });
  };

  const triggerStepHook = async (
    sessionID: string,
  ): Promise<Array<{ text: string; description?: string; metadata?: Record<string, unknown> }>> => {
    if (!stepHook) throw new Error("experimental.step hook must be registered");
    const messages: Array<{ text: string; description?: string; metadata?: Record<string, unknown> }> = [];
    await stepHook({ sessionID, first: true, messages });
    return messages;
  };

  const invokeTool = async (
    name: string,
    input: unknown,
    sessionID: string,
  ): Promise<unknown> => {
    const handler = toolHandlers.get(name);
    if (!handler) throw new Error(`Tool "${name}" must be registered`);
    return handler(input, { sessionID });
  };

  const freshToolSchemas = (): Record<string, unknown> => {
    const copy: Record<string, unknown> = {};
    for (const [name, schema] of toolSchemas) {
      copy[name] = { ...schema };
    }
    return copy;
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
    synthetics,
    prompts,
    toolSchemas,
    freshToolSchemas,
    triggerContextHook,
    triggerIdleHook,
    triggerStepHook,
    invokeTool,
    closeEvents,
  };
}

const FAST: ProjectsPluginOptions = {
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

async function waitForCondition(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs: number = 3000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail(`Timed out after ${timeoutMs}ms waiting for condition`);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function toolContent(result: unknown): string {
  return readString(result, "content") ?? "";
}

test("v0.12 Top 1: pruneSessionTools quita tools coordinator-only a workers y tools de worker al coordinador", () => {
  const baseTools: Record<string, unknown> = {
    project_spawn_thread: { description: "spawn", input: {} },
    project_suggest_threads: { description: "suggest", input: {} },
    project_send_to_thread: { description: "send", input: {} },
    project_resolve_thread: { description: "resolve", input: {} },
    project_cleanup_threads: { description: "cleanup", input: {} },
    project_message_project: { description: "message", input: {} },
    project_read_project: { description: "read project", input: {} },
    project_manage_external_thread: { description: "manage", input: {} },
    project_schedule_task: { description: "schedule", input: {} },
    project_snooze_thread: { description: "snooze", input: {} },
    project_propose_setup: { description: "setup", input: {} },
    project_read_thread: { description: "read thread", input: {} },
    project_report_status: { description: "report", input: {} },
    project_memory_write: { description: "memory write", input: {} },
    project_memory_read: { description: "memory read", input: {} },
    project_save_artifact: { description: "artifact", input: {} },
    project_ask_decision: { description: "ask", input: {} },
    project_workspace_overview: { description: "overview", input: {} },
  };

  const workerTools: Record<string, unknown> = { ...baseTools };
  const workerResult = pruneSessionTools(workerTools, "worker");
  assert.equal(workerResult.removed.length, 13);
  assert.ok(workerResult.removedChars > 0);
  assert.deepEqual(Object.keys(workerTools).sort(), [
    "project_ask_decision",
    "project_memory_read",
    "project_memory_write",
    "project_report_status",
    "project_save_artifact",
  ]);

  const coordinatorTools: Record<string, unknown> = { ...baseTools };
  const coordinatorResult = pruneSessionTools(coordinatorTools, "coordinator");
  assert.deepEqual([...coordinatorResult.removed].sort(), [
    "project_report_status",
    "project_save_artifact",
  ]);
  assert.equal(Object.hasOwn(coordinatorTools, "project_spawn_thread"), true);
  assert.equal(Object.hasOwn(coordinatorTools, "project_memory_read"), true);
  assert.equal(coordinatorResult.removedChars > 0, true);

  const missing = pruneSessionTools(undefined, "worker");
  assert.deepEqual(missing.removed, []);
  assert.equal(missing.removedChars, 0);
});

test("v0.12 Top 1: el hook context poda event.tools por rol y mide el ahorro real de schemas", async () => {
  await withTempDir("opencode-projects-v012-tools-", async (dir) => {
    const store = new ProjectStore(path.join(dir, "state.json"));
    await store.saveProject(makeProject({ directory: dir }));
    await store.saveThread(makeThread({ directory: dir }));

    const harness = createHarness(dir);
    harness.sessions.set("ses_worker_1", makeSessionInfo("ses_worker_1", dir));
    const dispose = await setupProjectsPlugin(harness.ctx, store, FAST);
    try {
      assert.equal(harness.toolSchemas.size >= 18, true, "expected all project_* tools registered");

      const workerTools = harness.freshToolSchemas();
      const workerSystem: Array<{ type: string; text: string }> = [];
      const workerContext = await harness.triggerContextHook({
        sessionID: "ses_worker_1",
        system: workerSystem,
        tools: workerTools,
      });
      assert.match(workerContext, /# Project: Alpha/);
      assert.equal(Object.keys(workerTools).length, 5);
      assert.equal(Object.hasOwn(workerTools, "project_spawn_thread"), false);
      assert.equal(Object.hasOwn(workerTools, "project_propose_setup"), false);
      assert.equal(Object.hasOwn(workerTools, "project_memory_read"), true);
      assert.equal(Object.hasOwn(workerTools, "project_report_status"), true);

      const coordinatorTools = harness.freshToolSchemas();
      const coordinatorSystem: Array<{ type: string; text: string }> = [];
      const coordinatorContext = await harness.triggerContextHook({
        sessionID: "ses_coord_1",
        system: coordinatorSystem,
        tools: coordinatorTools,
      });
      assert.match(coordinatorContext, /# Project: Alpha/);
      assert.equal(Object.hasOwn(coordinatorTools, "project_report_status"), false);
      assert.equal(Object.hasOwn(coordinatorTools, "project_save_artifact"), false);
      assert.equal(Object.hasOwn(coordinatorTools, "project_spawn_thread"), true);

      // Measure savings over the real registered schemas.
      const measuredWorker = pruneSessionTools(harness.freshToolSchemas(), "worker");
      const measuredCoordinator = pruneSessionTools(harness.freshToolSchemas(), "coordinator");
      assert.equal(measuredWorker.removed.length, 13);
      assert.ok(measuredWorker.removedChars > 7000, `worker schema savings too small: ${measuredWorker.removedChars}`);
      assert.ok(measuredCoordinator.removedChars > 900, `coordinator schema savings too small: ${measuredCoordinator.removedChars}`);

      // Event without tools (legacy hosts/mocks) must not break context injection.
      const legacyContext = await harness.triggerContextHook({
        sessionID: "ses_worker_1",
        system: [],
      });
      assert.match(legacyContext, /# Project: Alpha/);
    } finally {
      harness.closeEvents();
      await dispose();
    }
  });
});

test("v0.12 Top 2: regex urgente con límites de palabra elimina falsos positivos y detecta fallos reales", () => {
  const falsePositives = [
    "Revisando fallback de caché",
    "Corregido error de tipado",
    "Sin colisiones detectadas",
    "Actualizando bloque de estilos",
    "Implementando manejo de errores",
    "Editando src/errors.ts",
    "Buscando \"fallback\"",
    "Turno terminado",
    "PR lista para revisar",
  ];
  for (const headline of falsePositives) {
    assert.equal(isUrgentNotificationHeadline(headline), false, `should not be urgent: ${headline}`);
  }

  const urgentHeadlines = [
    "⚠ Colisión en src/x.ts con \"Beta\" (thr_b)",
    "Colisión en src/shared.ts",
    "Verificación fallida",
    "La ejecución falló",
    "El hilo ha fallado durante su ejecución.",
    "Error en la ejecución",
    "Error al iniciar el hilo",
    "verifyCommand \"pnpm test\" falló tras 2 reintentos",
    "CI fallando en PR #12",
    "failed to start",
    "Excepción no controlada",
    "Hilo bloqueado esperando recurso",
  ];
  for (const headline of urgentHeadlines) {
    assert.equal(isUrgentNotificationHeadline(headline), true, `should be urgent: ${headline}`);
  }

  assert.equal(shouldResumeCoordinator("idle", false), false);
  assert.equal(shouldResumeCoordinator("idle", true), false);
  assert.equal(shouldResumeCoordinator("working", false), false);
  assert.equal(shouldResumeCoordinator("working", true), true);
  assert.equal(shouldResumeCoordinator("waiting_on_you", false), true);
  assert.equal(shouldResumeCoordinator("ready_for_review", false), true);
  assert.equal(shouldResumeCoordinator("landing", false), true);
  assert.equal(shouldResumeCoordinator("resolved", false), false);
  assert.equal(shouldResumeCoordinator("queued", true), false);
  assert.equal(shouldResumeCoordinator("snoozed", true), false);
});

test("v0.12 Top 2: notifications=off no envia synthetic y idle sin PR no despierta al Coordinador", async () => {
  await withTempDir("opencode-projects-v012-wake-", async (dir) => {
    const store = new ProjectStore(path.join(dir, "state.json"));
    await store.saveProject(makeProject({ directory: dir, notifications: "off" }));
    await store.saveThread(makeThread({ directory: dir }));
    await store.saveThread(
      makeThread({ id: "thr_2", sessionID: "ses_worker_2", title: "Worker Beta", directory: dir }),
    );

    const harness = createHarness(dir);
    harness.sessions.set("ses_worker_1", makeSessionInfo("ses_worker_1", dir));
    harness.sessions.set("ses_worker_2", makeSessionInfo("ses_worker_2", dir));
    const dispose = await setupProjectsPlugin(harness.ctx, store, {
      ...FAST,
      notificationBatchWindowMs: 60_000,
    });
    try {
      await harness.invokeTool(
        "project_report_status",
        { subtitle: "Necesito decisión", status: "waiting_on_you", summary: "esperando" },
        "ses_worker_1",
      );
      await delay(40);
      assert.equal(harness.synthetics.length, 0, "notifications=off must suppress server notifications");

      // Turn notifications on: waiting_on_you is still immediate.
      await store.mutateProject("proj_1", (current) => ({ ...current, notifications: "all" }));
      const thread = await store.getThread("thr_1");
      assert.ok(thread);
      assert.equal(thread.status, "waiting_on_you");
      await store.mutateThread("thr_1", (current) => ({
        ...current,
        status: "working",
        subtitle: "Trabajando",
        waitingReason: undefined,
      }));
      await harness.invokeTool(
        "project_report_status",
        { subtitle: "Necesito decisión", status: "waiting_on_you", summary: "esperando" },
        "ses_worker_1",
      );
      assert.equal(harness.synthetics.length, 1, "waiting_on_you must be immediate");
      assert.equal(harness.synthetics[0]?.resume, true);

      // Non-urgent report stays in cancellable memory until experimental.step on the Coordinator.
      await store.mutateProject("proj_1", (current) => ({ ...current, notifications: "important" }));
      await harness.invokeTool(
        "project_report_status",
        { subtitle: "Avance parcial", notifyCoordinator: true, summary: "avance" },
        "ses_worker_2",
      );
      await delay(60);
      assert.equal(harness.synthetics.length, 1, "non-urgent report must not enter synthetic inbox");
      await harness.triggerIdleHook("ses_worker_1");
      await harness.triggerIdleHook("ses_coord_1");
      assert.equal(harness.synthetics.length, 1, "coordinator idle must not push passive notice to inbox");
      const stepMessages = await harness.triggerStepHook("ses_coord_1");
      assert.equal(stepMessages.length, 1);
      const flushed = stepMessages[0];
      assert.ok(flushed);
      assert.equal(readNumber(flushed.metadata, "batchSize"), 1);
      assert.match(flushed.text, /Avance parcial/);
    } finally {
      harness.closeEvents();
      await dispose();
    }
  });
});

test("v0.12 Top 2: reporte working no urgente se agrupa y no despierta; colisión sigue inmediata", async () => {
  await withTempDir("opencode-projects-v012-batch-", async (dir) => {
    const store = new ProjectStore(path.join(dir, "state.json"));
    await store.saveProject(makeProject({ directory: dir }));
    await store.saveThread(makeThread({ directory: dir }));

    const harness = createHarness(dir);
    harness.sessions.set("ses_worker_1", makeSessionInfo("ses_worker_1", dir));
    const dispose = await setupProjectsPlugin(harness.ctx, store, {
      ...FAST,
      notificationBatchWindowMs: 2_000,
    });
    try {
      await harness.invokeTool(
        "project_report_status",
        { subtitle: "Revisando fallback de caché", notifyCoordinator: true, summary: "en curso" },
        "ses_worker_1",
      );
      assert.equal(harness.synthetics.length, 0, "fallback is not urgent");
      const stepMessages = await harness.triggerStepHook("ses_coord_1");
      assert.equal(stepMessages.length, 1);
      assert.match(stepMessages[0]?.text ?? "", /Revisando fallback de caché/);
      assert.equal(harness.synthetics.length, 0);
    } finally {
      harness.closeEvents();
      await dispose();
    }
  });
});

test("v0.12 Top 3: ThreadNotificationBatcher usa debounce final y flushProject fuerza el digest", async () => {
  const flushed: Array<{ items: number }> = [];
  const batcher = new ThreadNotificationBatcher({
    windowMs: 300,
    onFlush: (batch) => {
      flushed.push({ items: batch.items.length });
    },
  });
  try {
    batcher.enqueue({
      projectID: "proj_a",
      coordinatorSessionID: "ses_coord_a",
      threadID: "thr_1",
      threadTitle: "Hilo 1",
      status: "idle",
      headline: "Turno terminado",
    });
    await delay(150);
    batcher.enqueue({
      projectID: "proj_a",
      coordinatorSessionID: "ses_coord_a",
      threadID: "thr_2",
      threadTitle: "Hilo 2",
      status: "idle",
      headline: "Turno terminado",
    });
    // 350ms since the first enqueue (> original 300ms window), but only 200ms since the second.
    await delay(200);
    assert.equal(flushed.length, 0, "trailing debounce should have postponed the flush");
    assert.equal(batcher.pendingCount("proj_a"), 2);
    await waitForCondition(() => flushed.length === 1, 2000);
    assert.equal(flushed[0]?.items, 2);

    batcher.enqueue({
      projectID: "proj_b",
      coordinatorSessionID: "ses_coord_b",
      threadID: "thr_3",
      threadTitle: "Hilo 3",
      status: "ready_for_review",
      headline: "PR lista para revisar",
    });
    assert.equal(batcher.pendingCount("proj_b"), 1);
    const didFlush = await batcher.flushProject("proj_b");
    assert.equal(didFlush, true);
    assert.equal(batcher.pendingCount("proj_b"), 0);
    assert.equal(flushed.length, 2);
  } finally {
    await batcher.dispose();
  }
});

test("v0.12 Top 3: digest con ready_for_review despierta y digest solo de idle no", async () => {
  await withTempDir("opencode-projects-v012-digest-", async (dir) => {
    const store = new ProjectStore(path.join(dir, "state.json"));
    await store.saveProject(makeProject({ directory: dir }));
    await store.saveThread(
      makeThread({
        directory: dir,
        id: "thr_review",
        sessionID: "ses_review",
        title: "Hilo review",
        status: "working",
        prUrl: "https://github.com/rechedev9/opencode-loom/pull/5",
      }),
    );
    const harness = createHarness(dir);
    harness.sessions.set("ses_review", makeSessionInfo("ses_review", dir));
    const dispose = await setupProjectsPlugin(harness.ctx, store, {
      ...FAST,
      notificationBatchWindowMs: 60_000,
    });
    try {
      await harness.invokeTool(
        "project_report_status",
        { subtitle: "PR lista para revisar", status: "ready_for_review", summary: "listo" },
        "ses_review",
      );
      // Pending completion applies when the worker turn actually ends.
      assert.equal(harness.synthetics.length, 0);
      await harness.triggerIdleHook("ses_review");
      await harness.triggerIdleHook("ses_coord_1");
      assert.equal(harness.synthetics.length, 1);
      assert.equal(harness.synthetics[0]?.resume, true, "ready_for_review is actionable");
    } finally {
      harness.closeEvents();
      await dispose();
    }
  });
});

test("v0.12 Top 2: un aviso encolado se descarta si notifications pasa a off antes del flush", async () => {
  await withTempDir("opencode-projects-v012-off-", async (dir) => {
    const store = new ProjectStore(path.join(dir, "state.json"));
    await store.saveProject(makeProject({ directory: dir }));
    await store.saveThread(makeThread({ directory: dir }));
    const harness = createHarness(dir);
    harness.sessions.set("ses_worker_1", makeSessionInfo("ses_worker_1", dir));
    const dispose = await setupProjectsPlugin(harness.ctx, store, {
      ...FAST,
      notificationBatchWindowMs: 60_000,
    });
    try {
      await harness.invokeTool(
        "project_report_status",
        { subtitle: "Avance parcial", notifyCoordinator: true, summary: "avance" },
        "ses_worker_1",
      );
      await store.mutateProject("proj_1", (current) => ({ ...current, notifications: "off" }));
      await harness.triggerIdleHook("ses_coord_1");
      assert.equal(harness.synthetics.length, 0, "queued notice must respect notifications=off at flush time");
    } finally {
      harness.closeEvents();
      await dispose();
    }
  });
});

test("v0.12 Top 4: memoria acotada a 160 chars en contexto, dedupe contra instrucciones y lectura completa por tool", async () => {
  const longContent = `Memoria extensa ${"detalle ".repeat(40)}FIN`.trim();
  assert.ok(longContent.length > CONTEXT_MEMORY_ENTRY_MAX_CHARS);
  const instructions =
    "Trabaja siempre en el directorio compartido con ownership disjunto de archivos y ejecuta pnpm run check antes de terminar.";
  const duplicateContent =
    "Trabaja siempre en el directorio compartido con ownership disjunto de archivos y ejecuta pnpm run check antes de terminar.";
  assert.equal(isMemoryEntryDuplicateOfInstructions(duplicateContent, instructions), true);
  assert.equal(
    isMemoryEntryDuplicateOfInstructions("Los tests de mutación exigen un 90% mínimo.", instructions),
    false,
  );

  const project = makeProject({
    instructions,
    memory: [
      { key: "long-entry", content: longContent, updatedAt: 1 },
      { key: "dup-instructions", content: duplicateContent, updatedAt: 2 },
      { key: "short-entry", content: "Preferir commits pequeños", updatedAt: 3 },
    ],
  });
  const threads = [makeThread()];

  for (const block of [
    buildCoordinatorContextBlock(project, threads),
    buildWorkerContextBlock(project, threads[0] ?? makeThread()),
  ]) {
    assert.match(block, /## Shared Project Memory \(MEMORY\.md\)/);
    assert.match(block, /- <worker-data>\*\*short-entry\*\*: Preferir commits pequeños<\/worker-data>/);
    assert.doesNotMatch(block, /dup-instructions/, "entries duplicating instructions are not injected");
    assert.doesNotMatch(block, /FIN/, "full long entry must not be injected");
    assert.match(block, /project_memory_read/);
    const memoryPrefix = "- <worker-data>**long-entry**: ";
    const memoryLine = block.split("\n").find((line) => line.startsWith(memoryPrefix));
    assert.ok(memoryLine);
    const rendered = memoryLine.slice(memoryPrefix.length).replace(/<\/worker-data>$/, "");
    assert.ok(
      rendered.length <= CONTEXT_MEMORY_ENTRY_MAX_CHARS,
      `rendered memory entry too long: ${rendered.length}`,
    );
    assert.equal(rendered.endsWith("…"), true);
  }

  const onlyDuplicate = buildWorkerContextBlock(
    makeProject({
      instructions,
      memory: [{ key: "dup-instructions", content: duplicateContent, updatedAt: 1 }],
    }),
    threads[0] ?? makeThread(),
  );
  assert.doesNotMatch(onlyDuplicate, /## Shared Project Memory/);
  assert.doesNotMatch(onlyDuplicate, /dup-instructions/);

  await withTempDir("opencode-projects-v012-memory-", async (dir) => {
    const store = new ProjectStore(path.join(dir, "state.json"));
    await store.saveProject(makeProject({ directory: dir, instructions: "" }));
    await store.saveThread(makeThread({ directory: dir }));
    const harness = createHarness(dir);
    harness.sessions.set("ses_worker_1", makeSessionInfo("ses_worker_1", dir));
    const dispose = await setupProjectsPlugin(harness.ctx, store, FAST);
    try {
      await harness.invokeTool(
        "project_memory_write",
        { key: "long-entry", content: longContent },
        "ses_worker_1",
      );
      const contextBlock = await harness.triggerContextHook({
        sessionID: "ses_worker_1",
        system: [],
      });
      assert.match(contextBlock, /## Shared Project Memory/);
      assert.doesNotMatch(contextBlock, /FIN/);
      assert.match(contextBlock, /project_memory_read/);

      const readResult = await harness.invokeTool("project_memory_read", {}, "ses_worker_1");
      const parsed: unknown = JSON.parse(toolContent(readResult));
      const memory: unknown = prop(parsed, "memory");
      assert.ok(Array.isArray(memory));
      assert.equal(memory.length, 1);
      assert.equal(readString(memory[0], "key"), "<worker-data>long-entry</worker-data>");
      assert.equal(readString(memory[0], "content"), `<worker-data>${longContent}</worker-data>`);

      const missing = await harness.invokeTool("project_memory_read", { key: "nope" }, "ses_worker_1");
      assert.match(toolContent(missing), /not found/);
    } finally {
      harness.closeEvents();
      await dispose();
    }
  });
});

test("v0.12 Top 5: contexto de hilos compacto (sin sessionID, estable en working, subtítulo acotado)", () => {
  const baseThreads: ThreadRecord[] = [
    makeThread({ id: "thr_a", sessionID: "ses_a", title: "Activo", status: "working", subtitle: "Ejecutando pnpm test" }),
    makeThread({
      id: "thr_b",
      sessionID: "ses_b",
      title: "Revisión",
      status: "ready_for_review",
      subtitle: `PR lista para revisar ${"con detalle ".repeat(15)}`,
    }),
    makeThread({ id: "thr_c", sessionID: "ses_c", title: "Espera", status: "waiting_on_you", subtitle: "Esperando decisión" }),
  ];
  const blockA = buildCoordinatorContextBlock(makeProject(), baseThreads);
  const blockB = buildCoordinatorContextBlock(
    makeProject(),
    baseThreads.map((thread) =>
      thread.id === "thr_a" ? { ...thread, subtitle: "Editando otro archivo distinto" } : thread,
    ),
  );

  assert.doesNotMatch(blockA, /sessionID:/);
  assert.equal(blockA, blockB, "working subtitles must not change the injected context");
  assert.doesNotMatch(blockA, /Ejecutando pnpm test/);

  const reviewLine = blockA.split("\n").find((line) => line.includes("threadID: thr_b"));
  assert.ok(reviewLine);
  const subtitle = reviewLine.slice(reviewLine.indexOf(" — ") + 3);
  const unwrappedSubtitle = subtitle.replace(/^<worker-data>/, "").replace(/<\/worker-data>$/, "");
  assert.ok(unwrappedSubtitle.length <= 80, `subtitle too long: ${unwrappedSubtitle.length}`);
  assert.equal(unwrappedSubtitle.endsWith("…"), true);
  assert.match(reviewLine, /threadID: thr_b/);
  assert.match(blockA, /Esperando decisión/);

  const manyThreads = Array.from({ length: 35 }, (_, index) =>
    makeThread({
      id: `thr_${String(index).padStart(2, "0")}`,
      sessionID: `ses_${index}`,
      title: `Hilo ${String(index).padStart(2, "0")}`,
    }),
  );
  const manyBlock = buildCoordinatorContextBlock(makeProject(), manyThreads);
  assert.match(manyBlock, /- … y 5 hilos activos más \(omitidos por límite\)/);
  assert.equal(manyBlock.split("\n").filter((line) => line.startsWith("- [")).length, 30);
});

test("v0.12 Top 5: los system prompts eliminan texto duplicado con contexto y schemas", () => {
  // Start mode is injected by the context block on every call; first-turn setup arrives as synthetic.
  assert.doesNotMatch(COORDINATOR_SYSTEM_PROMPT, /Thread start mode/);
  assert.doesNotMatch(COORDINATOR_SYSTEM_PROMPT, /brand-new git-repository project/);
  assert.doesNotMatch(COORDINATOR_SYSTEM_PROMPT, /project_suggest_threads`, `project_send_to_thread/);
  assert.match(COORDINATOR_SYSTEM_PROMPT, /Coordinator-only orchestration tools are enforced by role/);
  // Worker no longer enumerates the coordinator-only tool list.
  assert.doesNotMatch(WORKER_SYSTEM_PROMPT, /project_spawn_thread/);
  assert.doesNotMatch(WORKER_SYSTEM_PROMPT, /project_suggest_threads/);
  assert.match(WORKER_SYSTEM_PROMPT, /Coordinator-only orchestration tools are not available/);
  assert.match(WORKER_SYSTEM_PROMPT, /project_memory_write/);
  // Measured truncation of the prompts (was ~3973 / ~1597 chars in v0.11).
  assert.ok(COORDINATOR_SYSTEM_PROMPT.length < 2400, `coordinator prompt still ${COORDINATOR_SYSTEM_PROMPT.length} chars`);
  assert.ok(WORKER_SYSTEM_PROMPT.length < 1400, `worker prompt still ${WORKER_SYSTEM_PROMPT.length} chars`);
});
