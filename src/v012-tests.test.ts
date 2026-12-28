import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { Plugin } from "@opencode/plugin";
import {
  createCrossProjectService,
  type CrossProjectService,
  type CrossProjectServiceDeps,
} from "./cross-project.ts";
import { setupProjectsPlugin, type ProjectsPluginContext } from "./index.ts";
import { createCoordinatorNotifier } from "./notify.ts";
import { ProjectsRpc } from "./rpc.ts";
import { assertStrictJsonValue } from "./rpc-sanitize.ts";
import { CrossProjectLoopGuard, resolveSafeArtifactPath } from "./security.ts";
import { prop, readNumber, readString } from "./server-helpers.ts";
import {
  aggregateProjectUsage,
  formatBatchedCoordinatorNotification,
  ThreadNotificationBatcher,
  type QueuedThreadNotification,
} from "./server-usage.ts";
import { ProjectStore } from "./store.ts";
import {
  applySetupRecommendationsToProject,
  buildSuggestedThreadRecords,
  parseSetupRecommendations,
  parseSuggestedThreads,
  type SetupRecommendationInput,
} from "./suggestions.ts";
import { extractFormOptions, normalizeOptionalText } from "./forms.ts";
import { stripUndefinedJson } from "./rpc-sanitize.ts";
import { createSuggestionRuntime } from "./suggestions-runtime.ts";
import { createThreadRuntimeState } from "./thread-runtime.ts";
import type {
  CrossProjectApproval,
  ProjectRecord,
  SetupRecommendation,
  ThreadPrInfo,
  ThreadRecord,
} from "./types.ts";

type SessionInfo = Awaited<ReturnType<Plugin.Context["session"]["get"]>>;

interface SyntheticRecord {
  readonly sessionID: string;
  readonly description?: string | null;
  readonly text: string;
  readonly metadata?: Record<string, unknown>;
  readonly delivery?: string | null;
  readonly resume?: boolean | null;
}

interface PromptRecord {
  readonly sessionID: string;
  readonly text: string;
}

interface RpcErrorRecord {
  readonly __rpcError: true;
  readonly type: string;
  readonly message: string;
  readonly data?: unknown;
}

type RpcHandler = (
  input: unknown,
  context: {
    signal: AbortSignal;
    error: (type: string, message: string, data?: unknown) => RpcErrorRecord;
  },
) => Promise<unknown>;

interface RpcEventRecord {
  readonly name: string;
  readonly payload: unknown;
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
    goal: "Objetivo base",
    directory: "C:\\Repos\\Alpha",
    coordinatorSessionID: "ses_coord_1",
    instructions: "Instrucciones base",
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

function makePrInfo(overrides: Partial<ThreadPrInfo> = {}): ThreadPrInfo {
  return {
    state: "OPEN",
    checkStatus: "passing",
    checkedAt: 5000,
    ...overrides,
  };
}

function makeApproval(overrides: Partial<CrossProjectApproval> = {}): CrossProjectApproval {
  return {
    id: "xreq_1",
    kind: "read",
    sourceProjectID: "proj_src",
    sourceProjectName: "Source",
    targetProjectID: "proj_dst",
    targetProjectName: "Target",
    createdAt: 1000,
    ...overrides,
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

function readToolContent(result: unknown): string {
  const content = prop(result, "content");
  assert.equal(typeof content, "string");
  return String(content);
}

function readRpcError(result: unknown): RpcErrorRecord {
  assert.equal(prop(result, "__rpcError"), true);
  const type = prop(result, "type");
  const message = prop(result, "message");
  assert.equal(typeof type, "string");
  assert.equal(typeof message, "string");
  return {
    __rpcError: true,
    type: String(type),
    message: String(message),
    data: prop(result, "data"),
  };
}

function arrayProp(value: unknown, key: string): readonly unknown[] {
  const raw = prop(value, key);
  return Array.isArray(raw) ? raw : [];
}

function createV012Harness(directory: string) {
  const sessions = new Map<string, SessionInfo>();
  const createdSessionInputs: Array<{
    readonly title?: string | null;
    readonly agent?: string | null;
    readonly directory?: string;
    readonly metadata?: Record<string, unknown>;
  }> = [];
  const synthetics: SyntheticRecord[] = [];
  const prompts: PromptRecord[] = [];
  const interrupts: Array<{ readonly sessionID: string; readonly resume?: boolean | null }> = [];
  const rpcEvents: RpcEventRecord[] = [];
  const handlers: Record<string, RpcHandler> = {};
  const toolHandlers = new Map<
    string,
    (input: unknown, context: Record<string, unknown>) => Promise<unknown>
  >();
  const failSyntheticSessions = new Set<string>();
  const failPromptSessions = new Set<string>();
  let failCreate = false;
  let failNextCreatedSynthetic = false;

  let closed = false;
  let waitingResolve: (() => void) | undefined;
  let nextSessionSeq = 1;

  const rpcRegister: ProjectsPluginContext["rpc"]["register"] = async (
    definition,
    registeredHandlers,
  ) => {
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
  };

  const subscribeEvents: ProjectsPluginContext["event"]["subscribe"] = (subOptions) => {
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
  };

  const ctx: ProjectsPluginContext = {
    location: { directory },
    session: {
      create: async (input) => {
        if (failCreate) throw new Error("session create failed");
        const targetDir = input?.location?.directory ?? directory;
        const id = `ses_created_${nextSessionSeq}`;
        nextSessionSeq += 1;
        const info = makeSessionInfo(id, targetDir);
        sessions.set(id, info);
        const metadataRaw = input?.metadata;
        const metadata =
          typeof metadataRaw === "object" && metadataRaw !== null
            ? Object.fromEntries(Object.entries(metadataRaw))
            : undefined;
        createdSessionInputs.push({
          title: input?.title,
          agent: input?.agent,
          directory: targetDir,
          metadata,
        });
        if (failNextCreatedSynthetic) {
          failNextCreatedSynthetic = false;
          failSyntheticSessions.add(id);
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
        if (failPromptSessions.has(input.sessionID)) {
          throw new Error("prompt failed");
        }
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
        if (failSyntheticSessions.has(input.sessionID)) {
          throw new Error("synthetic boom");
        }
        synthetics.push({
          sessionID: input.sessionID,
          description: input.description,
          text: input.text,
          metadata: input.metadata,
          delivery: input.delivery,
          resume: input.resume,
        });
        return {
          id: `msg_syn_${synthetics.length}`,
          sessionID: input.sessionID,
          time: { created: 1000 },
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
      register: rpcRegister,
    },
    event: {
      subscribe: subscribeEvents,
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

  const invokeTool = async (
    name: string,
    input: unknown,
    sessionID: string,
  ): Promise<unknown> => {
    const fn = toolHandlers.get(name);
    assert.ok(fn, `Tool "${name}" must be registered`);
    const controller = new AbortController();
    return fn(input, {
      sessionID,
      agent: "project-coordinator",
      messageID: "msg_default_1",
      id: "call_default_1",
      signal: controller.signal,
      progress: async () => undefined,
      tool: {
        call: async () => {
          throw new Error("Nested tool call not mocked");
        },
      },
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
    createdSessionInputs,
    synthetics,
    prompts,
    interrupts,
    rpcEvents,
    failSyntheticSessions,
    failPromptSessions,
    callRpc,
    invokeTool,
    closeEvents,
    setFailCreate: (value: boolean): void => {
      failCreate = value;
    },
    failNextCreatedSynthetic: (): void => {
      failNextCreatedSynthetic = true;
    },
  };
}

function hasEvent(
  events: readonly RpcEventRecord[],
  projectID: string,
  reason: string,
): boolean {
  return events.some(
    (evt) =>
      evt.name === "updated" &&
      prop(evt.payload, "projectID") === projectID &&
      prop(evt.payload, "reason") === reason,
  );
}

function createCrossHarness(
  store: ProjectStore,
  options?: { readonly failSynthetic?: boolean; readonly failInterrupt?: boolean },
) {
  const synthetics: Array<{
    readonly sessionID: string;
    readonly description?: string | null;
    readonly text: string;
    readonly metadata?: Record<string, unknown>;
  }> = [];
  const events: Array<{ readonly projectID: string; readonly reason: string; readonly threadID?: string }> = [];
  const clearCalls: Array<{ readonly projectID: string; readonly ids: readonly string[] }> = [];
  const drainCalls: string[] = [];
  let now = 10_000;
  let createdAtSeq = 0;

  const deps: CrossProjectServiceDeps = {
    store,
    nowMs: () => now,
    loopGuard: new CrossProjectLoopGuard(),
    session: {
      synthetic: async (input) => {
        if (options?.failSynthetic) throw new Error("synthetic failed");
        synthetics.push({
          sessionID: input.sessionID,
          description: input.description,
          text: input.text,
          metadata: input.metadata,
        });
        return {
          id: `msg_syn_${synthetics.length}`,
          sessionID: input.sessionID,
          time: { created: 1000 },
          type: "synthetic",
          payload: { text: input.text },
          delivery: "queue",
        };
      },
      interrupt: async (input) => {
        if (options?.failInterrupt) throw new Error("interrupt failed");
        return { interrupted: true };
      },
    },
    syncCoordinatorContext: async () => undefined,
    emitChange: async (projectID, reason, threadID) => {
      events.push({ projectID, reason, ...(threadID !== undefined ? { threadID } : {}) });
    },
    clearCollisionsWithThread: async (projectID, ids) => {
      clearCalls.push({ projectID, ids: [...ids] });
    },
    drainProjectQueue: async (projectID) => {
      drainCalls.push(projectID);
      return [];
    },
  };
  // `synthetic` receives a generated id from the runtime; creation order is deterministic per test.
  const service: CrossProjectService = createCrossProjectService(deps);
  return {
    service,
    synthetics,
    events,
    clearCalls,
    drainCalls,
    advanceNow: (ms: number): void => {
      now += ms;
    },
    nextNow: (): number => {
      createdAtSeq += 1;
      return now + createdAtSeq;
    },
  };
}

/* ---------------------------------------------------------------------------------------------
 * Suggestions (v0.11): tools, RPC, runtime branches, pure parsing and first-turn setup notice.
 * ------------------------------------------------------------------------------------------- */

test("[v012][suggestions] tools project_suggest_threads y project_propose_setup validan rol, entrada vacía e inválida, append/replace y fallo del store", async () => {
  await withTempDir("opencode-projects-v012-tools-", async (dir) => {
    const store = new ProjectStore(path.join(dir, "state.json"));
    await store.saveProject(makeProject({ id: "proj_1", directory: dir, coordinatorSessionID: "ses_coord_1" }));
    await store.saveThread(
      makeThread({ id: "thr_worker", projectID: "proj_1", sessionID: "ses_worker_1", directory: dir }),
    );
    const harness = createV012Harness(dir);
    harness.sessions.set("ses_coord_1", makeSessionInfo("ses_coord_1", dir));
    harness.sessions.set("ses_worker_1", makeSessionInfo("ses_worker_1", dir));
    const dispose = await setupProjectsPlugin(harness.ctx, store, {
      now: () => 10_000,
      snoozeCheckIntervalMs: 3_600_000,
      prWatcherIntervalMs: 3_600_000,
      autoResolveIntervalMs: 3_600_000,
      notificationBatchWindowMs: 0,
      firstTurnSetup: false,
    });
    try {
      // Worker sessions are rejected by coordinator-only tools.
      const deniedSuggest = readToolContent(
        await harness.invokeTool(
          "project_suggest_threads",
          { suggestions: [{ title: "T", prompt: "P" }] },
          "ses_worker_1",
        ),
      );
      assert.match(deniedSuggest, /restricted to the Project Coordinator/);
      const deniedSetup = readToolContent(
        await harness.invokeTool(
          "project_propose_setup",
          { recommendations: [{ kind: "verifyCommand", label: "Check", value: "pnpm test" }] },
          "ses_worker_1",
        ),
      );
      assert.match(deniedSetup, /restricted to the Project Coordinator/);

      // Invalid payloads.
      assert.equal(
        readToolContent(
          await harness.invokeTool("project_suggest_threads", { suggestions: [{ title: "only" }] }, "ses_coord_1"),
        ),
        "each suggestion requires a non-empty title and prompt",
      );
      assert.equal(
        readToolContent(await harness.invokeTool("project_suggest_threads", { suggestions: [] }, "ses_coord_1")),
        "suggestions must not be empty.",
      );
      assert.equal(
        readToolContent(
          await harness.invokeTool(
            "project_suggest_threads",
            { suggestions: [{ title: "T", prompt: "P" }] },
            "ses_unknown",
          ),
        ),
        "Current session does not belong to a project.",
      );

      // Success replaces unless append=true.
      const first = readToolContent(
        await harness.invokeTool(
          "project_suggest_threads",
          {
            suggestions: [
              { title: "Task A", prompt: "Do A", tier: "fast", reason: "why" },
              { title: "Task B", prompt: "Do B" },
            ],
          },
          "ses_coord_1",
        ),
      );
      const firstJson: unknown = JSON.parse(first);
      assert.equal(readString(firstJson, "projectID"), "proj_1");
      assert.equal(readNumber(firstJson, "pendingSuggestions"), 2);
      assert.match(readString(firstJson, "message") ?? "", /Suggested 2 thread\(s\)/);
      assert.equal((await store.getProject("proj_1"))?.suggestedThreads?.length, 2);

      const appended = readToolContent(
        await harness.invokeTool(
          "project_suggest_threads",
          { suggestions: [{ title: "Task C", prompt: "Do C" }], append: true },
          "ses_coord_1",
        ),
      );
      assert.equal(readNumber(JSON.parse(appended), "pendingSuggestions"), 3);

      const replaced = readToolContent(
        await harness.invokeTool(
          "project_suggest_threads",
          { suggestions: [{ title: "Task D", prompt: "Do D" }], append: false },
          "ses_coord_1",
        ),
      );
      assert.equal(readNumber(JSON.parse(replaced), "pendingSuggestions"), 1);
      assert.ok(hasEvent(harness.rpcEvents, "proj_1", "threads_suggested"));

      // Store mutation failure while the session still resolves to a project.
      const originalMutateProject = store.mutateProject.bind(store);
      store.mutateProject = async () => undefined;
      try {
        assert.equal(
          readToolContent(
            await harness.invokeTool(
              "project_suggest_threads",
              { suggestions: [{ title: "Lost", prompt: "Lost" }] },
              "ses_coord_1",
            ),
          ),
          "Project proj_1 not found.",
        );
      } finally {
        store.mutateProject = originalMutateProject;
      }

      // project_propose_setup validations and success.
      assert.equal(
        readToolContent(await harness.invokeTool("project_propose_setup", { recommendations: "nope" }, "ses_coord_1")),
        "recommendations must be an array",
      );
      assert.match(
        readToolContent(
          await harness.invokeTool(
            "project_propose_setup",
            { recommendations: [{ kind: "bogus", label: "x", value: "y" }] },
            "ses_coord_1",
          ),
        ),
        /unsupported recommendation kind/,
      );
      assert.equal(
        readToolContent(await harness.invokeTool("project_propose_setup", { recommendations: [] }, "ses_coord_1")),
        "recommendations must not be empty.",
      );
      assert.equal(
        readToolContent(
          await harness.invokeTool(
            "project_propose_setup",
            { recommendations: [{ kind: "verifyCommand", label: "Check", value: "pnpm test" }] },
            "ses_unknown",
          ),
        ),
        "Current session does not belong to a project.",
      );

      const proposed = readToolContent(
        await harness.invokeTool(
          "project_propose_setup",
          {
            recommendations: [
              { kind: "verifyCommand", label: "Check", value: "pnpm run check" },
              { kind: "threadStartMode", label: "Mode", value: "propose", enabled: false },
            ],
          },
          "ses_coord_1",
        ),
      );
      const proposedJson: unknown = JSON.parse(proposed);
      assert.equal(readString(proposedJson, "projectID"), "proj_1");
      assert.equal(readNumber(proposedJson, "recommendations"), 2);
      assert.match(readString(proposedJson, "message") ?? "", /Proposed 2 configuration recommendation\(s\)/);
      assert.equal((await store.getProject("proj_1"))?.setupRecommendations?.length, 2);
      assert.ok(hasEvent(harness.rpcEvents, "proj_1", "setup_proposed"));

      store.mutateProject = async () => undefined;
      try {
        assert.equal(
          readToolContent(
            await harness.invokeTool(
              "project_propose_setup",
              { recommendations: [{ kind: "verifyCommand", label: "Check", value: "pnpm run check" }] },
              "ses_coord_1",
            ),
          ),
          "Project proj_1 not found.",
        );
      } finally {
        store.mutateProject = originalMutateProject;
      }
    } finally {
      harness.closeEvents();
      await dispose();
    }
  });
});

test("[v012][suggestions] RPC de sugerencias y setup de extremo a extremo con estrict JSON, eventos y spawn real", async () => {
  await withTempDir("opencode-projects-v012-rpc-", async (dir) => {
    const store = new ProjectStore(path.join(dir, "state.json"));
    await store.saveProject(makeProject({ id: "proj_1", directory: dir, coordinatorSessionID: "ses_coord_1" }));
    const harness = createV012Harness(dir);
    harness.sessions.set("ses_coord_1", makeSessionInfo("ses_coord_1", dir));
    const dispose = await setupProjectsPlugin(harness.ctx, store, {
      now: () => 20_000,
      snoozeCheckIntervalMs: 3_600_000,
      prWatcherIntervalMs: 3_600_000,
      autoResolveIntervalMs: 3_600_000,
      notificationBatchWindowMs: 0,
      firstTurnSetup: false,
    });
    try {
      // --- suggestThreads ---
      const invalid = readRpcError(await harness.callRpc("suggestThreads", { projectID: "proj_1", suggestions: "x" }));
      assert.equal(invalid.type, "invalid_input");
      assert.equal(prop(invalid.data, "reason"), "suggestions must be an array");
      const empty = readRpcError(await harness.callRpc("suggestThreads", { projectID: "proj_1", suggestions: [] }));
      assert.equal(prop(empty.data, "reason"), "empty_suggestions");
      const missing = readRpcError(
        await harness.callRpc("suggestThreads", {
          projectID: "proj_missing",
          suggestions: [{ title: "T", prompt: "P" }],
        }),
      );
      assert.equal(missing.type, "not_found");
      assert.equal(prop(missing.data, "projectID"), "proj_missing");

      const suggested = await harness.callRpc("suggestThreads", {
        projectID: "proj_1",
        suggestions: [
          { title: "Task A", prompt: "Do A", tier: "fast", model: "anthropic/claude-haiku-4" },
          { title: "Task B", prompt: "Do B", reason: "extra" },
        ],
      });
      assertStrictJsonValue(suggested);
      const suggestedSnap = prop(suggested, "snapshot");
      const listA = arrayProp(prop(suggestedSnap, "project"), "suggestedThreads");
      assert.equal(listA.length, 2);
      const firstSuggestion = listA[0];
      assert.equal(prop(firstSuggestion, "title"), "Task A");
      const firstSuggestionID = readString(firstSuggestion, "id");
      assert.ok(firstSuggestionID);

      // append=true keeps existing suggestions.
      const appended = await harness.callRpc("suggestThreads", {
        projectID: "proj_1",
        append: true,
        suggestions: [{ title: "Task C", prompt: "Do C" }],
      });
      assertStrictJsonValue(appended);
      assert.equal(arrayProp(prop(prop(appended, "snapshot"), "project"), "suggestedThreads").length, 3);

      // --- dismissSuggestedThread (specific id, unknown id, and dismiss all) ---
      const dismissedOne = await harness.callRpc("dismissSuggestedThread", {
        projectID: "proj_1",
        suggestionID: firstSuggestionID,
      });
      assertStrictJsonValue(dismissedOne);
      assert.equal(arrayProp(prop(prop(dismissedOne, "snapshot"), "project"), "suggestedThreads").length, 2);
      const dismissedUnknown = await harness.callRpc("dismissSuggestedThread", {
        projectID: "proj_1",
        suggestionID: "sug_missing",
      });
      assertStrictJsonValue(dismissedUnknown);
      assert.equal(arrayProp(prop(prop(dismissedUnknown, "snapshot"), "project"), "suggestedThreads").length, 2);
      const dismissMissingProject = readRpcError(
        await harness.callRpc("dismissSuggestedThread", { projectID: "proj_missing" }),
      );
      assert.equal(dismissMissingProject.type, "not_found");
      const dismissedAll = await harness.callRpc("dismissSuggestedThread", {
        projectID: "proj_1",
        suggestionID: "   ",
      });
      assertStrictJsonValue(dismissedAll);
      assert.equal(arrayProp(prop(prop(dismissedAll, "snapshot"), "project"), "suggestedThreads").length, 0);

      // --- startSuggestedThread ---
      const startMissingFields = readRpcError(
        await harness.callRpc("startSuggestedThread", { projectID: "proj_1", suggestionID: "  " }),
      );
      assert.equal(startMissingFields.type, "invalid_input");
      assert.equal(prop(startMissingFields.data, "reason"), "missing_required_fields");
      const startMissingProject = readRpcError(
        await harness.callRpc("startSuggestedThread", { projectID: "proj_missing", suggestionID: "sug_1" }),
      );
      assert.equal(startMissingProject.type, "not_found");

      await store.mutateProject("proj_1", (project) => ({
        ...project,
        suggestedThreads: [
          {
            id: "sug_start_1",
            title: "Start me",
            prompt: "Implement the feature",
            tier: "fast",
            model: "anthropic/claude-haiku-4",
            reason: "r",
            createdAt: 1000,
          },
        ],
      }));
      const missingSuggestion = await harness.callRpc("startSuggestedThread", {
        projectID: "proj_1",
        suggestionID: "sug_nope",
      });
      assertStrictJsonValue(missingSuggestion);
      assert.equal(prop(missingSuggestion, "thread"), undefined);
      assert.ok(Object.hasOwn(Object(missingSuggestion), "snapshot"));

      const started = await harness.callRpc("startSuggestedThread", {
        projectID: "proj_1",
        suggestionID: "sug_start_1",
      });
      assertStrictJsonValue(started);
      const startedThread = prop(started, "thread");
      assert.ok(startedThread);
      assert.equal(prop(startedThread, "title"), "Start me");
      assert.equal(prop(startedThread, "goal"), "Implement the feature");
      assert.equal(prop(startedThread, "tier"), "fast");
      assert.equal(prop(startedThread, "model"), "anthropic/claude-haiku-4");
      assert.equal(prop(startedThread, "status"), "working");
      assert.equal(harness.prompts.length, 1);
      assert.equal(harness.prompts[0]?.text, "Implement the feature");
      assert.equal(harness.prompts[0]?.sessionID, prop(startedThread, "sessionID"));
      assert.equal(arrayProp(prop(prop(started, "snapshot"), "project"), "suggestedThreads").length, 0);
      const startedEvent = harness.rpcEvents.find(
        (evt) => evt.name === "updated" && prop(evt.payload, "reason") === "suggestion_started",
      );
      assert.ok(startedEvent);
      assert.equal(prop(startedEvent.payload, "threadID"), prop(startedThread, "id"));
      assert.ok(prop(startedEvent.payload, "thread"));
      assert.ok(harness.createdSessionInputs.some((item) => item.agent === "project-worker"));

      // --- startAllSuggestedThreads ---
      const startAllMissing = readRpcError(
        await harness.callRpc("startAllSuggestedThreads", { projectID: "proj_missing" }),
      );
      assert.equal(startAllMissing.type, "not_found");

      // --- proposeSetup / applySetupRecommendations / dismissSetupRecommendations ---
      const badRecs = readRpcError(await harness.callRpc("proposeSetup", { projectID: "proj_1", recommendations: {} }));
      assert.equal(prop(badRecs.data, "reason"), "recommendations must be an array");
      const emptyRecs = readRpcError(await harness.callRpc("proposeSetup", { projectID: "proj_1", recommendations: [] }));
      assert.equal(prop(emptyRecs.data, "reason"), "empty_recommendations");
      const proposeMissing = readRpcError(
        await harness.callRpc("proposeSetup", {
          projectID: "proj_missing",
          recommendations: [{ kind: "verifyCommand", label: "Check", value: "pnpm test" }],
        }),
      );
      assert.equal(proposeMissing.type, "not_found");

      const proposed = await harness.callRpc("proposeSetup", {
        projectID: "proj_1",
        recommendations: [
          { kind: "verifyCommand", label: "Check", value: "pnpm run check" },
          { kind: "threadStartMode", label: "Mode", value: "propose" },
          { kind: "maxConcurrentThreads", label: "Max", value: "3" },
        ],
      });
      assertStrictJsonValue(proposed);
      assert.equal(arrayProp(prop(prop(proposed, "snapshot"), "project"), "setupRecommendations").length, 3);

      // Non-array enabledIndices falls back to defaults (all enabled).
      const appliedDefault = await harness.callRpc("applySetupRecommendations", {
        projectID: "proj_1",
        enabledIndices: "nope",
      });
      assertStrictJsonValue(appliedDefault);
      const appliedProject = prop(prop(appliedDefault, "snapshot"), "project");
      assert.equal(prop(appliedProject, "verifyCommand"), "pnpm run check");
      assert.equal(prop(appliedProject, "threadStartMode"), "propose");
      assert.equal(prop(appliedProject, "maxConcurrentThreads"), 3);
      assert.equal(prop(appliedProject, "setupRecommendations"), undefined);
      assert.ok(hasEvent(harness.rpcEvents, "proj_1", "setup_applied"));

      // Applying with no pending recommendations is a no-op snapshot.
      const appliedNoop = await harness.callRpc("applySetupRecommendations", { projectID: "proj_1" });
      assertStrictJsonValue(appliedNoop);
      assert.equal(prop(prop(prop(appliedNoop, "snapshot"), "project"), "verifyCommand"), "pnpm run check");
      const applyMissing = readRpcError(
        await harness.callRpc("applySetupRecommendations", { projectID: "proj_missing" }),
      );
      assert.equal(applyMissing.type, "not_found");

      // enabledIndices filters out non-finite / non-number entries and applies only valid indices.
      await harness.callRpc("proposeSetup", {
        projectID: "proj_1",
        recommendations: [
          { kind: "verifyCommand", label: "Check", value: "pnpm changed" },
          { kind: "autoFixCi", label: "CI", value: "true" },
          { kind: "instructions", label: "Rules", value: "Nuevo" },
        ],
      });
      const appliedSubset = await harness.callRpc("applySetupRecommendations", {
        projectID: "proj_1",
        enabledIndices: ["bad", 0, Number.NaN, 2],
      });
      assertStrictJsonValue(appliedSubset);
      const subsetProject = prop(prop(appliedSubset, "snapshot"), "project");
      assert.equal(prop(subsetProject, "verifyCommand"), "pnpm changed");
      assert.equal(prop(subsetProject, "autoFixCi"), undefined);
      assert.match(String(prop(subsetProject, "instructions")), /Nuevo/);

      await harness.callRpc("proposeSetup", {
        projectID: "proj_1",
        recommendations: [{ kind: "autoFixCi", label: "CI", value: "false" }],
      });
      const dismissedSetup = await harness.callRpc("dismissSetupRecommendations", { projectID: "proj_1" });
      assertStrictJsonValue(dismissedSetup);
      assert.equal(prop(prop(prop(dismissedSetup, "snapshot"), "project"), "setupRecommendations"), undefined);
      assert.ok(hasEvent(harness.rpcEvents, "proj_1", "setup_dismissed"));
      const dismissMissing = readRpcError(
        await harness.callRpc("dismissSetupRecommendations", { projectID: "proj_missing" }),
      );
      assert.equal(dismissMissing.type, "not_found");

      // startAllSuggestedThreads with two suggestions starts both.
      await harness.callRpc("suggestThreads", {
        projectID: "proj_1",
        suggestions: [
          { title: "All A", prompt: "Do A" },
          { title: "All B", prompt: "Do B" },
        ],
      });
      const startedAll = await harness.callRpc("startAllSuggestedThreads", { projectID: "proj_1" });
      assertStrictJsonValue(startedAll);
      assert.equal(prop(startedAll, "startedCount"), 2);
      assert.equal(arrayProp(prop(prop(startedAll, "snapshot"), "project"), "suggestedThreads").length, 0);
      assert.equal(harness.prompts.length, 3);
    } finally {
      harness.closeEvents();
      await dispose();
    }
  });
});

test("[v012][suggestions] runtime: guardia starting, sugerencia inexistente, fallo de spawn, dismiss sin id, setup vacío y parseo puro", async () => {
  await withTempDir("opencode-projects-v012-runtime-", async (dir) => {
    const store = new ProjectStore(path.join(dir, "state.json"));
    await store.saveProject(makeProject({ id: "proj_1", directory: dir }));
    const events: string[] = [];
    const snapshot = () => store.getSnapshot("proj_1");

    // Deferred spawn to exercise the in-flight `starting` guard and spawn failure.
    let deferSpawn = true;
    let releaseSpawn: ((thread: ThreadRecord | undefined) => void) | undefined;
    const runtime = createSuggestionRuntime({
      store,
      nowMs: () => 4000,
      spawnThread: (input) => {
        if (!deferSpawn) return Promise.resolve(undefined);
        return new Promise<ThreadRecord | undefined>((resolve) => {
          releaseSpawn = (thread) => {
            if (thread) {
              void store.saveThread({
                ...thread,
                id: `thr_${input.title.replace(/\s+/g, "_")}`,
                projectID: input.projectID,
              });
            }
            resolve(thread);
          };
        });
      },
      syncCoordinatorContext: async () => undefined,
      emitChange: async (_projectID, reason) => {
        events.push(reason);
      },
    });

    const saved = await runtime.suggestThreads("proj_1", [{ title: "Task", prompt: "Do" }]);
    assert.ok(saved);
    const suggestionID = saved.suggestedThreads?.[0]?.id ?? "";
    assert.ok(suggestionID);

    const firstStart = runtime.startSuggestedThread("proj_1", suggestionID);
    // Wait until spawnThread is actually in flight.
    for (let i = 0; i < 100 && !releaseSpawn; i += 1) {
      await new Promise<void>((resolve) => setTimeout(resolve, 5));
    }
    assert.ok(releaseSpawn, "spawnThread should be in flight");
    const concurrentStart = await runtime.startSuggestedThread("proj_1", suggestionID);
    assert.ok(concurrentStart);
    assert.equal(concurrentStart.thread, undefined);
    assert.equal(arrayProp(concurrentStart.snapshot.project, "suggestedThreads").length, 1);

    // Spawn failure (undefined) leaves the suggestion pending and returns the snapshot only.
    releaseSpawn(undefined);
    const failedStart = await firstStart;
    assert.ok(failedStart);
    assert.equal(failedStart.thread, undefined);
    assert.equal((await store.getProject("proj_1"))?.suggestedThreads?.length, 1);

    // Unknown suggestion / unknown project.
    const missingSuggestion = await runtime.startSuggestedThread("proj_1", "sug_missing");
    assert.ok(missingSuggestion);
    assert.equal(missingSuggestion.thread, undefined);
    assert.equal(await runtime.startSuggestedThread("proj_missing", suggestionID), undefined);
    assert.equal(await runtime.startAllSuggestedThreads("proj_missing"), undefined);
    assert.equal(await runtime.suggestThreads("proj_missing", [{ title: "X", prompt: "Y" }]), undefined);
    assert.deepEqual(await runtime.suggestThreads("proj_1", []), await store.getProject("proj_1"));
    assert.equal(await runtime.proposeSetup("proj_missing", [{ kind: "autoFixCi", label: "CI", value: "true" }]), undefined);
    assert.equal(await runtime.applySetupRecommendations("proj_missing"), undefined);
    assert.equal(await runtime.dismissSetupRecommendations("proj_missing"), undefined);
    assert.equal(await runtime.dismissSuggestedThreads("proj_missing"), undefined);

    // startAll with failing spawns counts zero.
    deferSpawn = false;
    const allFailed = await runtime.startAllSuggestedThreads("proj_1");
    assert.ok(allFailed);
    assert.equal(allFailed.startedCount, 0);

    // dismiss without id clears all pending suggestions.
    await runtime.suggestThreads("proj_1", [
      { title: "A", prompt: "A" },
      { title: "B", prompt: "B" },
    ]);
    const dismissed = await runtime.dismissSuggestedThreads("proj_1");
    assert.ok(dismissed);
    assert.equal(dismissed.suggestedThreads?.length, 0);
    assert.deepEqual(await runtime.dismissSuggestedThreads("proj_1"), await store.getProject("proj_1"));

    // Dismiss/apply when there are no setup recommendations is a no-op.
    assert.ok(await runtime.dismissSetupRecommendations("proj_1"));
    assert.ok(await runtime.applySetupRecommendations("proj_1", [0]));
    assert.ok(events.includes("suggestion_dismissed"));

    // Pure parsing and apply branches.
    assert.equal(parseSuggestedThreads("nope").ok, false);
    assert.equal(parseSuggestedThreads(undefined).ok, false);
    const parsed = parseSuggestedThreads([{ title: " T ", prompt: " P ", tier: "bogus", dependsOn: ["", "thr_1"] }]);
    assert.equal(parsed.ok, true);
    if (parsed.ok) {
      assert.equal(parsed.value[0]?.tier, undefined);
      assert.deepEqual(parsed.value[0]?.dependsOn, ["thr_1"]);
    }
    const parsedTiers = parseSuggestedThreads([
      { title: "Standard", prompt: "P", tier: "standard", dependsOn: [] },
      { title: "Heavy", prompt: "P", tier: "heavy" },
    ]);
    assert.equal(parsedTiers.ok, true);
    if (parsedTiers.ok) {
      assert.equal(parsedTiers.value[0]?.tier, "standard");
      assert.equal(Object.hasOwn(parsedTiers.value[0] ?? {}, "dependsOn"), false);
      assert.equal(parsedTiers.value[1]?.tier, "heavy");
    }
    const builtRecords = buildSuggestedThreadRecords(
      [{ title: "A", prompt: "B", dependsOn: [] }],
      () => "sug_built_1",
      500,
    );
    assert.equal(Object.hasOwn(builtRecords[0] ?? {}, "dependsOn"), false);
    assert.equal(parseSetupRecommendations(undefined).ok, false);
    assert.equal(parseSetupRecommendations([{ kind: "verifyCommand", label: "", value: "x" }]).ok, false);

    const baseProject = makeProject({ id: "proj_pure", instructions: "Base" });
    const recommendations: SetupRecommendation[] = [
      { kind: "autoFixCi", label: "CI", value: "maybe" },
      { kind: "autoEscalateTier", label: "Esc", value: "quizá" },
      { kind: "allowCrossProjectMessaging", label: "Cross", value: "" },
      { kind: "maxConcurrentThreads", label: "Max invalid", value: "abc" },
      { kind: "maxConcurrentThreads", label: "Max negative", value: "-2" },
      { kind: "threadStartMode", label: "Mode invalid", value: "bogus" },
      { kind: "verifyCommand", label: "Verify empty", value: "   " },
      { kind: "instructions", label: "Empty instructions", value: "   " },
    ];
    const untouched = applySetupRecommendationsToProject(baseProject, recommendations);
    assert.equal(untouched.autoFixCi, undefined);
    assert.equal(untouched.autoEscalateTier, undefined);
    assert.equal(untouched.allowCrossProjectMessaging, undefined);
    assert.equal(untouched.maxConcurrentThreads, undefined);
    assert.equal(untouched.threadStartMode, undefined);
    assert.equal(untouched.verifyCommand, undefined);
    assert.equal(untouched.instructions, "Base");

    const clearedAndBoolean = applySetupRecommendationsToProject(
      makeProject({ maxConcurrentThreads: 2 }),
      [
        { kind: "maxConcurrentThreads", label: "Max zero", value: "0" },
        { kind: "autoFixCi", label: "CI", value: "sí" },
        { kind: "allowCrossProjectMessaging", label: "Cross", value: "no" },
        { kind: "verifyCommand", label: "Verify", value: "/bin/check" },
      ],
    );
    assert.equal(clearedAndBoolean.maxConcurrentThreads, undefined);
    assert.equal(clearedAndBoolean.autoFixCi, true);
    assert.equal(clearedAndBoolean.allowCrossProjectMessaging, false);
    assert.equal(clearedAndBoolean.verifyCommand, "/bin/check");

    const zeroOnUnset = applySetupRecommendationsToProject(
      baseProject,
      [{ kind: "maxConcurrentThreads", label: "Max zero", value: "0" }],
    );
    assert.equal(zeroOnUnset.maxConcurrentThreads, undefined);

    const instructionsFromEmpty = applySetupRecommendationsToProject(
      makeProject({ instructions: "  " }),
      [{ kind: "instructions", label: "Rules", value: "Solo tests" }],
    );
    assert.equal(instructionsFromEmpty.instructions, "Solo tests");

    const typedRecommendations: SetupRecommendationInput[] = [
      { kind: "maxConcurrentThreads", label: "Max two", value: "2" },
      { kind: "autoEscalateTier", label: "Esc", value: "yes" },
      { kind: "instructions", label: "Rules", value: "Sigue el plan" },
    ];
    const built = await runtime.proposeSetup("proj_1", typedRecommendations);
    assert.ok(built);
    assert.equal(built.setupRecommendations?.length, 3);
    const appliedOnly = await runtime.applySetupRecommendations("proj_1", [1, 99, -1]);
    assert.ok(appliedOnly);
    assert.equal(appliedOnly.autoEscalateTier, true);
    assert.equal(appliedOnly.maxConcurrentThreads, undefined);
    const appliedAll = await runtime.applySetupRecommendations("proj_1");
    assert.ok(appliedAll);
    assert.equal(appliedAll.setupRecommendations, undefined);
  });
});

test("[v012][suggestions] primer turno de proyecto git: synthetic de setup, sin .git, desactivado y fallo tolerado", async () => {
  await withTempDir("opencode-projects-v012-firstturn-", async (dir) => {
    const store = new ProjectStore(path.join(dir, "state.json"));
    const gitDir = path.join(dir, "git-repo");
    const plainDir = path.join(dir, "plain-repo");
    await fs.mkdir(path.join(gitDir, ".git"), { recursive: true });
    await fs.mkdir(plainDir, { recursive: true });
    const harness = createV012Harness(dir);
    const dispose = await setupProjectsPlugin(harness.ctx, store, {
      now: () => 30_000,
      snoozeCheckIntervalMs: 3_600_000,
      prWatcherIntervalMs: 3_600_000,
      autoResolveIntervalMs: 3_600_000,
      notificationBatchWindowMs: 0,
      firstTurnSetup: true,
    });
    try {
      const createdGit = await harness.callRpc("createProject", {
        name: "Git Project",
        directory: gitDir,
      });
      assertStrictJsonValue(createdGit);
      const gitProject = prop(prop(createdGit, "snapshot"), "project");
      const gitCoordinator = readString(gitProject, "coordinatorSessionID");
      assert.ok(gitCoordinator);
      const firstTurn = harness.synthetics.find(
        (item) => item.description === "Recomendaciones de configuración inicial",
      );
      assert.ok(firstTurn, "expected first-turn setup synthetic for a git repository");
      assert.equal(firstTurn.sessionID, gitCoordinator);
      assert.match(firstTurn.text, /project_propose_setup/);
      assert.match(firstTurn.text, /Recomendaciones de configuración/);
      assert.equal(firstTurn.delivery, "queue");
      assert.equal(firstTurn.resume, false);

      const beforePlain = harness.synthetics.length;
      await harness.callRpc("createProject", { name: "Plain Project", directory: plainDir });
      assert.equal(harness.synthetics.length, beforePlain, "non-git directories must not receive first-turn setup");

      // Best-effort: synthetic failure does not break project creation.
      harness.failNextCreatedSynthetic();
      const failedNotice = await harness.callRpc("createProject", {
        name: "Git Project 2",
        directory: gitDir,
      });
      assertStrictJsonValue(failedNotice);
      assert.ok(readString(prop(prop(failedNotice, "snapshot"), "project"), "id"));
      assert.equal(
        harness.synthetics.filter((item) => item.description === "Recomendaciones de configuración inicial").length,
        1,
      );
    } finally {
      harness.closeEvents();
      await dispose();
    }

    // firstTurnSetup=false suppresses the synthetic even for a git directory.
    const storeOff = new ProjectStore(path.join(dir, "state-off.json"));
    const harnessOff = createV012Harness(dir);
    const disposeOff = await setupProjectsPlugin(harnessOff.ctx, storeOff, {
      now: () => 30_000,
      snoozeCheckIntervalMs: 3_600_000,
      prWatcherIntervalMs: 3_600_000,
      autoResolveIntervalMs: 3_600_000,
      notificationBatchWindowMs: 0,
      firstTurnSetup: false,
    });
    try {
      await harnessOff.callRpc("createProject", { name: "No first turn", directory: gitDir });
      assert.equal(harnessOff.synthetics.length, 0);
    } finally {
      harnessOff.closeEvents();
      await disposeOff();
    }
  });
});

/* ---------------------------------------------------------------------------------------------
 * PR refresh / CI auto-fix.
 * ------------------------------------------------------------------------------------------- */

test("[v012][pr] refreshPrStatus auto-fix: prompt con checks, mismo SHA no re-nudgea, segundo intento con fallback y tope de 2", async () => {
  await withTempDir("opencode-projects-v012-pr-", async (dir) => {
    const store = new ProjectStore(path.join(dir, "state.json"));
    const worktreeDir = path.join(dir, "wt");
    await store.saveProject(
      makeProject({
        id: "proj_1",
        directory: dir,
        coordinatorSessionID: "ses_coord_1",
        autoFixCi: true,
      }),
    );
    await store.saveThread(
      makeThread({
        id: "thr_pr",
        projectID: "proj_1",
        sessionID: "ses_worker_1",
        directory: dir,
        worktreeDirectory: worktreeDir,
        status: "ready_for_review",
        subtitle: "Listo",
        prUrl: "https://github.com/rechedev9/opencode-loom/pull/42",
        prNumber: 42,
        prInfo: makePrInfo({ state: "OPEN", checkStatus: "passing" }),
      }),
    );
    const harness = createV012Harness(dir);
    harness.sessions.set("ses_coord_1", makeSessionInfo("ses_coord_1", dir));
    harness.sessions.set("ses_worker_1", makeSessionInfo("ses_worker_1", worktreeDir));
    const prCalls: Array<{ readonly dir: string; readonly ref: string }> = [];
    let currentPrInfo: ThreadPrInfo | undefined = undefined;
    const dispose = await setupProjectsPlugin(harness.ctx, store, {
      now: () => 50_000,
      snoozeCheckIntervalMs: 3_600_000,
      prWatcherIntervalMs: 3_600_000,
      autoResolveIntervalMs: 3_600_000,
      notificationBatchWindowMs: 0,
      firstTurnSetup: false,
      fetchPrInfo: async (repoDir, prRef) => {
        prCalls.push({ dir: repoDir, ref: prRef });
        return currentPrInfo;
      },
    });
    try {
      // 1. Failing CI with a fresh head SHA triggers the first auto-fix nudge.
      currentPrInfo = makePrInfo({
        state: "OPEN",
        checkStatus: "failing",
        checkedAt: 60_000,
        headSha: "abcdef1234567890",
        failingChecks: ["unit", "lint"],
      });
      const first = await harness.callRpc("refreshPrStatus", { projectID: "proj_1" });
      assertStrictJsonValue(first);
      assert.equal(prop(first, "updated"), 1);
      const firstThreads = arrayProp(first, "threads");
      const firstThread = firstThreads[0];
      assert.equal(prop(firstThread, "status"), "working");
      assert.equal(prop(firstThread, "subtitle"), "Auto-fix de CI en curso");
      assert.equal(prop(firstThread, "ciAutoFixAttempts"), 1);
      assert.equal(prop(firstThread, "lastCiAutoFixSha"), "abcdef1234567890");
      assert.equal(prop(firstThread, "waitingReason"), undefined);
      assert.equal(prCalls.length, 1);
      assert.equal(prCalls[0]?.dir, worktreeDir);
      assert.equal(prCalls[0]?.ref, "https://github.com/rechedev9/opencode-loom/pull/42");
      assert.equal(harness.prompts.length, 1);
      const fixPrompt = harness.prompts[0]?.text ?? "";
      assert.match(fixPrompt, /Los checks de CI están fallando en PR #42 \(commit abcdef1\)/);
      assert.match(fixPrompt, /- unit\n- lint/);
      assert.match(fixPrompt, /haz push a la rama/);
      assert.equal(harness.prompts[0]?.sessionID, "ses_worker_1");
      assert.ok(hasEvent(harness.rpcEvents, "proj_1", "pr_status_refreshed"));

      // 2. Same head SHA: no new nudge, thread moves to waiting_on_you via failing transition.
      const second = await harness.callRpc("refreshPrStatus", { projectID: "proj_1" });
      assertStrictJsonValue(second);
      const secondThread = arrayProp(second, "threads")[0];
      assert.equal(prop(secondThread, "status"), "waiting_on_you");
      assert.equal(prop(secondThread, "subtitle"), "CI fallando");
      assert.equal(prop(secondThread, "waitingReason"), "CI fallando en PR #42");
      assert.equal(prop(secondThread, "ciAutoFixAttempts"), 1);
      assert.equal(prop(secondThread, "lastCiAutoFixSha"), "abcdef1234567890");
      assert.equal(harness.prompts.length, 1);

      // 3. New head SHA with a second attempt uses the fallback checks text when names are missing.
      currentPrInfo = makePrInfo({
        state: "OPEN",
        checkStatus: "failing",
        checkedAt: 61_000,
        headSha: "9999999aaaa",
      });
      const third = await harness.callRpc("refreshPrStatus", { projectID: "proj_1" });
      assertStrictJsonValue(third);
      const thirdThread = arrayProp(third, "threads")[0];
      assert.equal(prop(thirdThread, "status"), "working");
      assert.equal(prop(thirdThread, "subtitle"), "Auto-fix de CI en curso");
      assert.equal(prop(thirdThread, "ciAutoFixAttempts"), 2);
      assert.equal(prop(thirdThread, "lastCiAutoFixSha"), "9999999aaaa");
      assert.equal(harness.prompts.length, 2);
      const secondPrompt = harness.prompts[1]?.text ?? "";
      assert.match(secondPrompt, /\(commit 9999999\)/);
      assert.match(secondPrompt, /sin nombres de checks disponibles/);

      // 4. Third distinct SHA exceeds the attempt cap: no nudge, stays waiting_on_you.
      currentPrInfo = makePrInfo({
        state: "OPEN",
        checkStatus: "failing",
        checkedAt: 62_000,
        headSha: "zzzzzzz",
        failingChecks: ["e2e"],
      });
      const fourth = await harness.callRpc("refreshPrStatus", { projectID: "proj_1", threadID: "thr_pr" });
      assertStrictJsonValue(fourth);
      const fourthThread = arrayProp(fourth, "threads")[0];
      assert.equal(prop(fourthThread, "status"), "waiting_on_you");
      assert.equal(prop(fourthThread, "ciAutoFixAttempts"), 2);
      assert.equal(prop(fourthThread, "lastCiAutoFixSha"), "9999999aaaa");
      assert.equal(harness.prompts.length, 2);

      // 5. fetchPrInfo returning undefined leaves the thread untouched and returns updated 0.
      currentPrInfo = undefined;
      const missingPr = await harness.callRpc("refreshPrStatus", { projectID: "proj_1" });
      assertStrictJsonValue(missingPr);
      assert.equal(prop(missingPr, "updated"), 0);
      assert.equal(arrayProp(missingPr, "threads").length, 0);
    } finally {
      harness.closeEvents();
      await dispose();
    }
  });
});

test("[v012][pr] refreshPrStatus notifica CI fallando una vez, resuelve MERGED limpiando colisiones, y cubre archived/autoFixCi off", async () => {
  await withTempDir("opencode-projects-v012-pr2-", async (dir) => {
    const store = new ProjectStore(path.join(dir, "state.json"));
    await store.saveProject(
      makeProject({ id: "proj_1", directory: dir, coordinatorSessionID: "ses_coord_1" }),
    );
    await store.saveThread(
      makeThread({
        id: "thr_ci",
        title: "CI thread",
        projectID: "proj_1",
        sessionID: "ses_worker_ci",
        directory: dir,
        status: "ready_for_review",
        subtitle: "Listo",
        prNumber: 9,
        prInfo: makePrInfo({ state: "OPEN", checkStatus: "passing" }),
      }),
    );
    await store.saveThread(
      makeThread({
        id: "thr_merged",
        title: "Merged thread",
        projectID: "proj_1",
        sessionID: "ses_worker_m",
        directory: dir,
        status: "ready_for_review",
        subtitle: "Listo",
        prUrl: "https://github.com/rechedev9/opencode-loom/pull/10",
        prNumber: 10,
        prInfo: makePrInfo({ state: "OPEN", checkStatus: "passing" }),
      }),
    );
    await store.saveThread(
      makeThread({
        id: "thr_other",
        title: "Sibling",
        projectID: "proj_1",
        sessionID: "ses_worker_o",
        directory: dir,
        status: "working",
        collisions: [
          {
            filePath: "src/a.ts",
            otherThreadID: "thr_merged",
            otherThreadTitle: "Merged thread",
            detectedAt: 1000,
          },
        ],
      }),
    );
    const harness = createV012Harness(dir);
    harness.sessions.set("ses_coord_1", makeSessionInfo("ses_coord_1", dir));
    harness.sessions.set("ses_worker_ci", makeSessionInfo("ses_worker_ci", dir));
    harness.sessions.set("ses_worker_m", makeSessionInfo("ses_worker_m", dir));
    harness.sessions.set("ses_worker_o", makeSessionInfo("ses_worker_o", dir));
    const dispose = await setupProjectsPlugin(harness.ctx, store, {
      now: () => 70_000,
      snoozeCheckIntervalMs: 3_600_000,
      prWatcherIntervalMs: 3_600_000,
      autoResolveIntervalMs: 3_600_000,
      notificationBatchWindowMs: 0,
      firstTurnSetup: false,
      fetchPrInfo: async (_repoDir, prRef) => {
        if (prRef === "9") {
          return makePrInfo({ state: "OPEN", checkStatus: "failing", checkedAt: 70_000, failingChecks: ["test"] });
        }
        if (prRef === "10" || prRef.endsWith("/pull/10")) {
          return makePrInfo({ state: "MERGED", checkStatus: "passing", checkedAt: 70_000, title: "Merged title" });
        }
        return undefined;
      },
    });
    try {
      // CI failing (autoFixCi off): transition to waiting_on_you and immediate notification.
      const first = await harness.callRpc("refreshPrStatus", { projectID: "proj_1", threadID: "thr_ci" });
      assertStrictJsonValue(first);
      const ciThread = arrayProp(first, "threads")[0];
      assert.equal(prop(ciThread, "status"), "waiting_on_you");
      assert.equal(prop(ciThread, "waitingReason"), "CI fallando en PR #9");
      assert.equal(prop(ciThread, "subtitle"), "CI fallando");
      assert.equal(harness.prompts.length, 0);
      const ciNotice = harness.synthetics.find((item) => /CI fallando en PR #9/.test(item.text));
      assert.ok(ciNotice, "expected immediate CI failing notification");
      assert.equal(ciNotice.sessionID, "ses_coord_1");
      assert.equal(prop(ciNotice.metadata, "kind"), "thread_report");

      // Same failing state again: no duplicate notification (prev check status already failing).
      const noticeCount = harness.synthetics.length;
      await harness.callRpc("refreshPrStatus", { projectID: "proj_1", threadID: "thr_ci" });
      assert.equal(harness.synthetics.length, noticeCount);

      // MERGED: resolved, subtitle updated, sibling collision cleared, single-thread event patch.
      const merged = await harness.callRpc("refreshPrStatus", { projectID: "proj_1", threadID: "thr_merged" });
      assertStrictJsonValue(merged);
      assert.equal(prop(merged, "updated"), 1);
      const mergedThread = arrayProp(merged, "threads")[0];
      assert.equal(prop(mergedThread, "status"), "resolved");
      assert.equal(prop(mergedThread, "subtitle"), "PR fusionada");
      assert.equal(prop(mergedThread, "prNumber"), 10);
      assert.equal(prop(prop(mergedThread, "prInfo"), "title"), "Merged title");
      const storedMerged = await store.getThread("thr_merged");
      assert.equal(storedMerged?.status, "resolved");
      const storedSibling = await store.getThread("thr_other");
      assert.equal(storedSibling?.collisions, undefined);
      assert.ok(hasEvent(harness.rpcEvents, "proj_1", "collisions_cleared"));
      const refreshEvent = harness.rpcEvents.find(
        (evt) =>
          evt.name === "updated" &&
          prop(evt.payload, "reason") === "pr_status_refreshed" &&
          prop(evt.payload, "threadID") === "thr_merged",
      );
      assert.ok(refreshEvent);
      assert.equal(prop(prop(refreshEvent.payload, "thread"), "status"), "resolved");

      // Archived projects report not_found via RPC.
      await store.mutateProject("proj_1", (project) => ({ ...project, archived: true }));
      const archived = readRpcError(await harness.callRpc("refreshPrStatus", { projectID: "proj_1" }));
      assert.equal(archived.type, "not_found");
    } finally {
      harness.closeEvents();
      await dispose();
    }
  });
});

test("[v012][pr] refreshPrStatus tolera fallo del prompt de auto-fix marcando waiting_on_you y resuelve solo con PR número", async () => {
  await withTempDir("opencode-projects-v012-pr3-", async (dir) => {
    const store = new ProjectStore(path.join(dir, "state.json"));
    await store.saveProject(
      makeProject({ id: "proj_1", directory: dir, coordinatorSessionID: "ses_coord_1", autoFixCi: true }),
    );
    await store.saveThread(
      makeThread({
        id: "thr_err",
        title: "Broken prompt",
        projectID: "proj_1",
        sessionID: "ses_worker_err",
        directory: dir,
        status: "ready_for_review",
        subtitle: "Listo",
        prNumber: 3,
        prInfo: makePrInfo({ state: "OPEN", checkStatus: "passing" }),
      }),
    );
    await store.saveThread(
      makeThread({
        id: "thr_ok",
        title: "Healthy",
        projectID: "proj_1",
        sessionID: "ses_worker_ok",
        directory: dir,
        status: "working",
        subtitle: "En curso",
        prNumber: 4,
      }),
    );
    const harness = createV012Harness(dir);
    harness.sessions.set("ses_coord_1", makeSessionInfo("ses_coord_1", dir));
    harness.sessions.set("ses_worker_err", makeSessionInfo("ses_worker_err", dir));
    harness.sessions.set("ses_worker_ok", makeSessionInfo("ses_worker_ok", dir));
    harness.failPromptSessions.add("ses_worker_err");
    const dispose = await setupProjectsPlugin(harness.ctx, store, {
      now: () => 80_000,
      snoozeCheckIntervalMs: 3_600_000,
      prWatcherIntervalMs: 3_600_000,
      autoResolveIntervalMs: 3_600_000,
      notificationBatchWindowMs: 0,
      firstTurnSetup: false,
      fetchPrInfo: async (_repoDir, prRef) => {
        if (prRef === "3") {
          return makePrInfo({ state: "OPEN", checkStatus: "failing", checkedAt: 80_000, headSha: "shaerr" });
        }
        return makePrInfo({ state: "OPEN", checkStatus: "pending", checkedAt: 80_000 });
      },
    });
    try {
      // Prompt fails and session recovery creation also fails -> markThreadWaitingError.
      harness.setFailCreate(true);
      const failed = await harness.callRpc("refreshPrStatus", { projectID: "proj_1", threadID: "thr_err" });
      assertStrictJsonValue(failed);
      const failedThread = arrayProp(failed, "threads")[0];
      assert.equal(prop(failedThread, "status"), "waiting_on_you");
      assert.equal(prop(failedThread, "waitingReason"), "CI fallando en PR #3");
      assert.equal(prop(failedThread, "subtitle"), "CI fallando");
      assert.equal(prop(failedThread, "ciAutoFixAttempts"), 1);
      assert.equal(prop(failedThread, "lastCiAutoFixSha"), "shaerr");
      harness.setFailCreate(false);

      // Thread with only prNumber (no prUrl) still refreshes and keeps working status.
      const okResult = await harness.callRpc("refreshPrStatus", { projectID: "proj_1", threadID: "thr_ok" });
      assertStrictJsonValue(okResult);
      const okThread = arrayProp(okResult, "threads")[0];
      assert.equal(prop(okThread, "status"), "working");
      assert.equal(prop(prop(okThread, "prInfo"), "checkStatus"), "pending");
    } finally {
      harness.closeEvents();
      await dispose();
    }
  });
});

/* ---------------------------------------------------------------------------------------------
 * Cross-project error branches.
 * ------------------------------------------------------------------------------------------- */

test("[v012][cross] MAX_PENDING_APPROVALS retiene las últimas 50, deduplica y usa fallback sin proyecto origen", async () => {
  await withTempDir("opencode-projects-v012-cross-limits-", async (dir) => {
    const store = new ProjectStore(path.join(dir, "state.json"));
    const source = makeProject({ id: "proj_src", name: "Source", directory: dir, coordinatorSessionID: "ses_coord_src" });
    await store.saveProject(source);
    const harness = createCrossHarness(store);

    const approvalIDs: string[] = [];
    for (let index = 0; index < 52; index += 1) {
      const target = makeProject({
        id: `proj_t${String(index).padStart(2, "0")}`,
        name: `Target ${index}`,
        directory: dir,
      });
      const outcome = await harness.service.requestRead({ source, target });
      assert.equal(outcome.status, "pending");
      if (outcome.status === "pending") {
        approvalIDs.push(outcome.approvalID);
        if (index === 0) {
          assert.match(outcome.content, /Cross-project read of "Target 0" awaits user approval/);
        }
      }
    }
    assert.equal(approvalIDs.length, 52);
    assert.equal(new Set(approvalIDs).size, 52);
    const pending = (await store.getProject("proj_src"))?.pendingCrossProjectApprovals ?? [];
    assert.equal(pending.length, 50, "MAX_PENDING_APPROVALS caps the queue at 50");
    assert.equal(pending[0]?.id, approvalIDs[2]);
    assert.equal(pending[49]?.id, approvalIDs[51]);
    assert.deepEqual(
      pending.map((item) => item.id),
      approvalIDs.slice(-50),
    );

    // Duplicate request for the same pair/details returns the existing approval.
    const duplicateTarget = makeProject({ id: "proj_t51", name: "Target 51", directory: dir });
    const duplicate = await harness.service.requestRead({ source, target: duplicateTarget });
    assert.equal(duplicate.status, "pending");
    if (duplicate.status === "pending") assert.equal(duplicate.approvalID, approvalIDs[51]);
    assert.equal((await store.getProject("proj_src"))?.pendingCrossProjectApprovals?.length, 50);
    assert.ok(harness.events.filter((item) => item.reason === "cross_project_approval_requested").length >= 53);

    // Fallback when the source project disappears before the store mutation runs.
    const ghostSource = makeProject({ id: "proj_ghost", name: "Ghost", directory: dir });
    const ghostOutcome = await harness.service.requestRead({
      source: ghostSource,
      target: makeProject({ id: "proj_elsewhere", name: "Elsewhere", directory: dir }),
    });
    assert.equal(ghostOutcome.status, "pending");
    if (ghostOutcome.status === "pending") {
      assert.ok(ghostOutcome.approvalID.length > 0);
      assert.match(ghostOutcome.content, /awaits user approval/);
    }
    assert.equal(await store.getProject("proj_ghost"), undefined);

    // readSummary works for a project with no threads/memory/artifacts.
    const summary = await harness.service.readSummary(
      makeProject({ id: "proj_empty", name: "Empty", goal: "", instructions: "", directory: dir }),
    );
    assert.equal(summary.projectID, "proj_empty");
    assert.deepEqual(summary.memory, []);
    assert.deepEqual(summary.threads, []);
    assert.deepEqual(summary.artifacts, []);

    // Pending message approval content names the target project as a message request.
    const pendingMessage = await harness.service.requestMessage({
      source,
      target: makeProject({ id: "proj_msg_target", name: "Msg Target", directory: dir }),
      message: "hola",
      fromSessionID: "ses_coord_src",
    });
    assert.equal(pendingMessage.status, "pending");
    if (pendingMessage.status === "pending") {
      assert.match(pendingMessage.content, /Cross-project message to "Msg Target" awaits user approval/);
    }

    // Empty/unknown approval ids.
    assert.deepEqual(await harness.service.decideApproval("  ", "once"), {
      resolved: false,
      decision: "once",
      reason: "invalid_approval_id",
    });
    assert.deepEqual(await harness.service.decideApproval("xreq_missing", "once"), {
      resolved: false,
      decision: "once",
      reason: "not_found",
    });
  });
});

test("[v012][cross] decideApproval cubre missing_message, invalid_manage_request, carrera not_found, thread_not_found y missing_project", async () => {
  await withTempDir("opencode-projects-v012-cross-decide-", async (dir) => {
    const store = new ProjectStore(path.join(dir, "state.json"));
    const source = makeProject({ id: "proj_src", name: "Source", directory: dir, coordinatorSessionID: "ses_coord_src" });
    const target = makeProject({ id: "proj_dst", name: "Target", directory: dir, coordinatorSessionID: "ses_coord_dst" });
    await store.saveProject(source);
    await store.saveProject(target);
    await store.saveThread(
      makeThread({
        id: "thr_x",
        projectID: "proj_dst",
        sessionID: "ses_x",
        title: "X thread",
        directory: dir,
        status: "working",
      }),
    );
    const harness = createCrossHarness(store);

    const seeded: CrossProjectApproval[] = [
      makeApproval({ id: "xreq_missing_msg", kind: "message" }),
      makeApproval({ id: "xreq_invalid_manage", kind: "manage", threadID: "thr_x" }),
      makeApproval({ id: "xreq_invalid_manage_thread", kind: "manage", action: "resolve" }),
      makeApproval({ id: "xreq_race", kind: "read" }),
      makeApproval({ id: "xreq_missing_thread", kind: "manage", action: "resolve", threadID: "thr_gone" }),
      makeApproval({ id: "xreq_missing_project", kind: "read", targetProjectID: "proj_gone" }),
      makeApproval({ id: "xreq_deny", kind: "read" }),
    ];
    await store.mutateProject("proj_src", (project) => ({
      ...project,
      pendingCrossProjectApprovals: seeded,
    }));

    const missingMessage = await harness.service.decideApproval("xreq_missing_msg", "once");
    assert.deepEqual(missingMessage, {
      resolved: true,
      decision: "once",
      kind: "message",
      delivered: false,
      reason: "missing_message",
    });

    const invalidManage = await harness.service.decideApproval("xreq_invalid_manage", "once");
    assert.equal(invalidManage.reason, "invalid_manage_request");
    assert.equal(invalidManage.resolved, true);
    const invalidManageThread = await harness.service.decideApproval("xreq_invalid_manage_thread", "once");
    assert.equal(invalidManageThread.reason, "invalid_manage_request");

    // Race: the approval is found in listProjects but removeApproval's mutation sees nothing.
    const originalMutateProject = store.mutateProject.bind(store);
    store.mutateProject = async () => undefined;
    try {
      const raced = await harness.service.decideApproval("xreq_race", "once");
      assert.deepEqual(raced, {
        resolved: false,
        decision: "once",
        kind: "read",
        reason: "not_found",
      });
    } finally {
      store.mutateProject = originalMutateProject;
    }
    // Retrying after the race now resolves the read approval and delivers the summary.
    const racedRetry = await harness.service.decideApproval("xreq_race", "once");
    assert.equal(racedRetry.resolved, true);
    assert.equal(racedRetry.delivered, true);

    const missingThread = await harness.service.decideApproval("xreq_missing_thread", "once");
    assert.deepEqual(missingThread, {
      resolved: true,
      decision: "once",
      kind: "manage",
      delivered: false,
      reason: "thread_not_found",
    });
    const blockedFeedback = harness.synthetics.find(
      (item) => prop(item.metadata, "kind") === "cross_project_manage_blocked",
    );
    assert.ok(blockedFeedback, "expected cross_project_manage_blocked feedback");
    assert.equal(blockedFeedback.sessionID, "ses_coord_src");
    assert.equal(prop(blockedFeedback.metadata, "threadID"), "thr_gone");
    assert.equal(prop(blockedFeedback.metadata, "action"), "resolve");

    const missingProject = await harness.service.decideApproval("xreq_missing_project", "once");
    assert.equal(missingProject.resolved, false);
    assert.equal(missingProject.reason, "missing_project");

    const denied = await harness.service.decideApproval("xreq_deny", "deny");
    assert.equal(denied.resolved, true);
    assert.equal(denied.reason, "denied");
    const deniedFeedback = harness.synthetics.find(
      (item) => prop(item.metadata, "kind") === "cross_project_approval_denied",
    );
    assert.ok(deniedFeedback);
    assert.match(deniedFeedback.text, /denegó/);
    assert.match(deniedFeedback.text, /la lectura de "Target"/);
    assert.ok(harness.events.some((item) => item.reason === "cross_project_approval_resolved"));
    // Removing every approval clears the pending list property.
    assert.equal((await store.getProject("proj_src"))?.pendingCrossProjectApprovals, undefined);

    // Pending message approval: deny feedback names the target ("el mensaje a ...").
    const currentSource = (await store.getProject("proj_src")) ?? source;
    const messageOutcome = await harness.service.requestMessage({
      source: currentSource,
      target,
      message: "Hola desde Source",
      fromSessionID: "ses_initiator",
    });
    assert.equal(messageOutcome.status, "pending");
    if (messageOutcome.status !== "pending") return;
    assert.match(messageOutcome.content, /Cross-project message to "Target" awaits user approval/);
    const deniedMessage = await harness.service.decideApproval(messageOutcome.approvalID, "deny");
    assert.equal(deniedMessage.reason, "denied");
    const messageDeniedFeedback = [...harness.synthetics]
      .reverse()
      .find((item) => prop(item.metadata, "kind") === "cross_project_approval_denied");
    assert.ok(messageDeniedFeedback);
    assert.match(messageDeniedFeedback.text, /el mensaje a "Target"/);

    // Approving a message once delivers it with the originating sourceSessionID in metadata.
    const approvedMessageOutcome = await harness.service.requestMessage({
      source: (await store.getProject("proj_src")) ?? source,
      target,
      message: "Mensaje aprobado",
      fromSessionID: "ses_initiator",
    });
    assert.equal(approvedMessageOutcome.status, "pending");
    if (approvedMessageOutcome.status !== "pending") return;
    const deliveredMessage = await harness.service.decideApproval(approvedMessageOutcome.approvalID, "once");
    assert.equal(deliveredMessage.delivered, true);
    const deliveredNotice = harness.synthetics.find((item) =>
      item.text.includes("Mensaje aprobado"),
    );
    assert.ok(deliveredNotice);
    assert.equal(deliveredNotice.sessionID, "ses_coord_dst");
    assert.equal(prop(deliveredNotice.metadata, "fromSessionID"), "ses_initiator");

    // Manage approval with decision "once" does not save a permission; "always" saves per-origin manage permission.
    const execSource = (await store.getProject("proj_src")) ?? source;
    const manageOnce = await harness.service.requestManage({
      source: execSource,
      target,
      threadID: "thr_x",
      action: "resolve",
    });
    assert.equal(manageOnce.status, "pending");
    if (manageOnce.status !== "pending") return;
    const externalEventsBefore = harness.events.filter(
      (item) => item.reason === "cross_project_external_access",
    ).length;
    const onceResult = await harness.service.decideApproval(manageOnce.approvalID, "once");
    assert.equal(onceResult.delivered, true);
    assert.equal((await store.getProject("proj_dst"))?.allowExternalAccess, undefined);
    assert.equal(
      harness.events.filter((item) => item.reason === "cross_project_external_access").length,
      externalEventsBefore,
    );
    assert.equal((await store.getThread("thr_x"))?.status, "resolved");

    const manageAlways = await harness.service.requestManage({
      source: execSource,
      target: (await store.getProject("proj_dst")) ?? target,
      threadID: "thr_x",
      action: "reopen",
    });
    assert.equal(manageAlways.status, "pending");
    if (manageAlways.status !== "pending") return;
    const alwaysResult = await harness.service.decideApproval(manageAlways.approvalID, "always");
    assert.equal(alwaysResult.delivered, true);
    const dstAfterManageAlways = await store.getProject("proj_dst");
    assert.notEqual(dstAfterManageAlways?.allowExternalAccess, true);
    assert.deepEqual(dstAfterManageAlways?.crossProjectManageAllowList, ["proj_src"]);
    assert.ok(harness.events.some((item) => item.reason === "cross_project_external_access"));
    assert.equal((await store.getThread("thr_x"))?.status, "idle");
  });
});

test("[v012][cross] requestManage: rename sin título, applyManage indefinido con allowExternalAccess, stop con interrupt fallido y acciones directas", async () => {
  await withTempDir("opencode-projects-v012-cross-manage-", async (dir) => {
    const store = new ProjectStore(path.join(dir, "state.json"));
    const source = makeProject({ id: "proj_src", name: "Source", directory: dir, coordinatorSessionID: "ses_coord_src" });
    const target = makeProject({ id: "proj_dst", name: "Target", directory: dir, coordinatorSessionID: "ses_coord_dst" });
    await store.saveProject(source);
    await store.saveProject(target);
    await store.saveThread(
      makeThread({
        id: "thr_x",
        projectID: "proj_dst",
        sessionID: "ses_x",
        title: "X thread",
        directory: dir,
        status: "working",
      }),
    );
    const harness = createCrossHarness(store, { failInterrupt: true });

    // rename without a title is rejected at the service level.
    const renameRejected = await harness.service.requestManage({
      source,
      target,
      threadID: "thr_x",
      action: "rename",
      title: "   ",
    });
    assert.equal(renameRejected.status, "rejected");
    assert.match(renameRejected.content, /title is required for rename action/);

    // Unknown thread is rejected before any approval is queued.
    const missingThread = await harness.service.requestManage({
      source,
      target,
      threadID: "thr_nope",
      action: "resolve",
    });
    assert.equal(missingThread.status, "rejected");
    assert.match(missingThread.content, /Thread thr_nope not found/);

    // Empty message is rejected.
    const emptyMessage = await harness.service.requestMessage({
      source,
      target,
      message: "   ",
      fromSessionID: "ses_coord_src",
    });
    assert.equal(emptyMessage.status, "rejected");
    assert.match(emptyMessage.content, /message is required/);

    // allowExternalAccess=true: applyManage returns undefined if the thread vanishes between
    // listThreads and getThread.
    const targetWithAccess = { ...target, allowExternalAccess: true };
    await store.mutateProject("proj_dst", (project) => ({ ...project, allowExternalAccess: true }));
    const originalGetThread = store.getThread.bind(store);
    store.getThread = async () => undefined;
    try {
      const vanished = await harness.service.requestManage({
        source,
        target: targetWithAccess,
        threadID: "thr_x",
        action: "resolve",
      });
      assert.equal(vanished.status, "rejected");
      assert.match(vanished.content, /Thread thr_x not found/);
    } finally {
      store.getThread = originalGetThread;
    }

    // stop with a failing interrupt still marks the thread idle ("Detenido").
    const stopped = await harness.service.requestManage({
      source,
      target: targetWithAccess,
      threadID: "thr_x",
      action: "stop",
    });
    assert.equal(stopped.status, "sent");
    if (stopped.status === "sent") {
      const payload: unknown = JSON.parse(stopped.content);
      assert.equal(readString(payload, "action"), "stop");
      assert.equal(prop(payload, "interrupted"), false);
      const thread = prop(payload, "thread");
      assert.equal(prop(thread, "status"), "idle");
      assert.equal(prop(thread, "subtitle"), "Detenido");
    }
    const afterStop = await store.getThread("thr_x");
    assert.equal(afterStop?.status, "idle");
    assert.equal(afterStop?.subtitle, "Detenido");
    assert.ok(harness.events.some((item) => item.reason === "thread_stopped" && item.threadID === "thr_x"));
    assert.ok(harness.clearCalls.some((item) => item.projectID === "proj_dst" && item.ids.includes("thr_x")));
    assert.ok(harness.drainCalls.includes("proj_dst"));

    // A thread without a sessionID is stopped without calling session.interrupt.
    await store.saveThread(
      makeThread({
        id: "thr_nosession",
        projectID: "proj_dst",
        sessionID: "",
        title: "No session",
        directory: dir,
        status: "working",
      }),
    );
    const stoppedNoSession = await harness.service.requestManage({
      source,
      target: targetWithAccess,
      threadID: "thr_nosession",
      action: "stop",
    });
    assert.equal(stoppedNoSession.status, "sent");
    if (stoppedNoSession.status === "sent") {
      const payload: unknown = JSON.parse(stoppedNoSession.content);
      assert.equal(prop(payload, "interrupted"), false);
    }

    // Same check with a working interrupt implementation: an empty sessionID must still skip it.
    const okHarness = createCrossHarness(store);
    await store.saveThread(
      makeThread({
        id: "thr_nosession_ok",
        projectID: "proj_dst",
        sessionID: "",
        title: "No session ok",
        directory: dir,
        status: "working",
      }),
    );
    const stoppedNoSessionOk = await okHarness.service.requestManage({
      source,
      target: targetWithAccess,
      threadID: "thr_nosession_ok",
      action: "stop",
    });
    assert.equal(stoppedNoSessionOk.status, "sent");
    if (stoppedNoSessionOk.status === "sent") {
      const payload: unknown = JSON.parse(stoppedNoSessionOk.content);
      assert.equal(prop(payload, "interrupted"), false);
    }

    // Direct rename, resolve and reopen.
    const renamed = await harness.service.requestManage({
      source,
      target: targetWithAccess,
      threadID: "thr_x",
      action: "rename",
      title: "  Nuevo título  ",
    });
    assert.equal(renamed.status, "sent");
    assert.equal((await store.getThread("thr_x"))?.title, "Nuevo título");

    const resolved = await harness.service.requestManage({
      source,
      target: targetWithAccess,
      threadID: "thr_x",
      action: "resolve",
    });
    assert.equal(resolved.status, "sent");
    const afterResolve = await store.getThread("thr_x");
    assert.equal(afterResolve?.status, "resolved");
    assert.equal(afterResolve?.subtitle, "Resuelto");

    const reopened = await harness.service.requestManage({
      source,
      target: targetWithAccess,
      threadID: "thr_x",
      action: "reopen",
    });
    assert.equal(reopened.status, "sent");
    const afterReopen = await store.getThread("thr_x");
    assert.equal(afterReopen?.status, "idle");
    assert.equal(afterReopen?.subtitle, "Reabierto");

    // Direct read with allowExternalAccess returns the redacted summary.
    const read = await harness.service.requestRead({ source, target: targetWithAccess });
    assert.equal(read.status, "sent");
    if (read.status === "sent") {
      const summary: unknown = JSON.parse(read.content);
      assert.equal(readString(summary, "projectID"), "proj_dst");
      assert.equal(arrayProp(summary, "threads").length, 3);
    }
  });
});

/* ---------------------------------------------------------------------------------------------
 * Notify / server-usage pure branches and security hardening.
 * ------------------------------------------------------------------------------------------- */

test("[v012][notify] createCoordinatorNotifier: cooldown, clearThread, filtros y fallo de synthetic", async () => {
  await withTempDir("opencode-projects-v012-notify-", async (dir) => {
    const store = new ProjectStore(path.join(dir, "state.json"));
    const project = makeProject({
      id: "proj_1",
      directory: dir,
      coordinatorSessionID: "ses_coord_1",
    });
    await store.saveProject(project);
    await store.saveThread(makeThread({ id: "thr_live", projectID: "proj_1", title: "Live", directory: dir, status: "working" }));
    await store.saveThread(makeThread({ id: "thr_other", projectID: "proj_1", title: "Other", directory: dir, status: "working", sessionID: "ses_other" }));
    await store.saveThread(makeThread({ id: "thr_resolved", projectID: "proj_1", title: "Done", directory: dir, status: "resolved", sessionID: "ses_done" }));
    const harness = createV012Harness(dir);
    harness.sessions.set("ses_coord_1", makeSessionInfo("ses_coord_1", dir));
    const state = createThreadRuntimeState(() => 10_000);
    const notifier = createCoordinatorNotifier({
      ctx: harness.ctx,
      store,
      nowMs: () => 10_000,
      state,
      notificationBatchWindowMs: 0,
    });
    const live = await store.getThread("thr_live");
    assert.ok(live);
    const other = await store.getThread("thr_other");
    assert.ok(other);

    assert.equal(await notifier.notifyCoordinator(project, live, "Avance normal"), true);
    assert.equal(harness.synthetics.length, 0, "non-urgent working notices stay in passive memory");
    const firstDigest = await notifier.drainPassiveForProject("proj_1");
    assert.ok(firstDigest);
    assert.match(firstDigest.text, /Avance normal/);
    assert.match(firstDigest.text, /<worker-data>Avance normal<\/worker-data>$/);
    assert.equal(firstDigest.text.endsWith("\n"), false);

    // Details are redacted and wrapped for passive notices too.
    await store.saveThread(makeThread({ id: "thr_detail", projectID: "proj_1", title: "Detail", directory: dir, status: "working", sessionID: "ses_detail" }));
    const detailThread = await store.getThread("thr_detail");
    assert.ok(detailThread);
    assert.equal(
      await notifier.notifyCoordinator(project, detailThread, "Con detalle", "TOKEN=secret_detail"),
      true,
    );
    const detailDigest = await notifier.drainPassiveForProject("proj_1");
    assert.ok(detailDigest);
    assert.match(detailDigest.text, /TOKEN=\[REDACTED\]/);
    assert.ok(!detailDigest.text.includes("secret_detail"));

    // Same thread/status inside cooldown is dropped.
    assert.equal(await notifier.notifyCoordinator(project, live, "Avance normal"), false);
    assert.equal(notifier.pendingPassiveCount("proj_1"), 0);

    // clearThread resets the cooldown so the next notification is accepted.
    notifier.clearThread("thr_live");
    assert.equal(await notifier.notifyCoordinator(project, live, "Tras limpiar cooldown"), true);
    assert.equal(notifier.pendingPassiveCount("proj_1"), 1);

    // Deduplicate option rejects threads already notified in the current turn.
    state.markNotifiedInCurrentTurn("thr_live");
    notifier.clearThread("thr_live");
    assert.equal(
      await notifier.notifyCoordinator(project, live, "Duplicado", undefined, { deduplicate: true }),
      false,
    );
    notifier.clearThread("thr_live");

    // Paused and archived projects are skipped.
    assert.equal(await notifier.notifyCoordinator({ ...project, paused: true }, live, "Pausado"), false);
    assert.equal(await notifier.notifyCoordinator({ ...project, archived: true }, live, "Archivado"), false);

    // Resolved target thread or resolved collision counterpart is skipped.
    const resolvedThread = await store.getThread("thr_resolved");
    assert.ok(resolvedThread);
    assert.equal(await notifier.notifyCoordinator(project, resolvedThread, "Resuelto"), false);
    await store.mutateThread("thr_other", (current) => ({ ...current, status: "resolved" }));
    notifier.clearThread("thr_live");
    assert.equal(
      await notifier.notifyCoordinator(project, live, '⚠ Colisión en src/a.ts con "Other" (thr_other)'),
      false,
    );
    await store.mutateThread("thr_other", (current) => ({ ...current, status: "working" }));
    notifier.clearThread("thr_live");
    assert.equal(
      await notifier.notifyCoordinator(project, live, '⚠ Colisión en src/a.ts con "Other" (thr_other)'),
      true,
    );
    assert.equal(harness.synthetics.length, 1);

    // Synthetic failure returns false without throwing.
    harness.failSyntheticSessions.add("ses_coord_1");
    await store.saveThread(makeThread({ id: "thr_fail", projectID: "proj_1", title: "Fail", directory: dir, status: "ready_for_review" }));
    const failing = await store.getThread("thr_fail");
    assert.ok(failing);
    assert.equal(await notifier.notifyCoordinator(project, failing, "Falla synthetic"), false);
    harness.failSyntheticSessions.delete("ses_coord_1");
    await notifier.dispose();
  });
});

test("[v012][notify] notifier con ventana 0 entrega de inmediato sin temporizador", async (t) => {
  await withTempDir("opencode-projects-v012-notify-zero-", async (dir) => {
    const store = new ProjectStore(path.join(dir, "state.json"));
    const project = makeProject({ id: "proj_1", directory: dir, coordinatorSessionID: "ses_coord_1" });
    await store.saveProject(project);
    await store.saveThread(makeThread({ id: "thr_zero", projectID: "proj_1", title: "Zero", directory: dir, status: "ready_for_review" }));
    const harness = createV012Harness(dir);
    const notifier = createCoordinatorNotifier({
      ctx: harness.ctx,
      store,
      nowMs: () => 10_000,
      state: createThreadRuntimeState(() => 10_000),
      notificationBatchWindowMs: 0,
    });
    t.mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const thread = await store.getThread("thr_zero");
      assert.ok(thread);
      assert.equal(await notifier.flushProject("proj_1"), false);
      assert.equal(notifier.pendingPassiveCount(), 0);
      assert.equal(await notifier.notifyCoordinator(project, thread, "Entrega directa"), true);
      // With window 0 there is no batcher: wakeable notices are delivered without ticking any timer.
      assert.equal(harness.synthetics.length, 1);
      assert.match(harness.synthetics[0]?.text ?? "", /Entrega directa/);
    } finally {
      await notifier.dispose();
      t.mock.timers.reset();
    }
  });
});

test("[v012][notify] notifier con ventana de batch: onFlush tolera fallo de synthetic, metadatos de lote y waiting_on_you inmediato", async (t) => {
  const realSetTimeout = globalThis.setTimeout.bind(globalThis);
  await withTempDir("opencode-projects-v012-notify-batch-", async (dir) => {
    const store = new ProjectStore(path.join(dir, "state.json"));
    const project = makeProject({ id: "proj_1", directory: dir, coordinatorSessionID: "ses_coord_1" });
    await store.saveProject(project);
    await store.saveThread(makeThread({ id: "thr_b", projectID: "proj_1", title: "Batch", directory: dir, status: "ready_for_review" }));
    await store.saveThread(makeThread({ id: "thr_second", projectID: "proj_1", title: "Second", directory: dir, status: "ready_for_review", sessionID: "ses_second" }));
    await store.saveThread(makeThread({ id: "thr_wait", projectID: "proj_1", title: "Waiting", directory: dir, status: "waiting_on_you", waitingReason: "revisar", sessionID: "ses_wait" }));
    const harness = createV012Harness(dir);
    const notifier = createCoordinatorNotifier({
      ctx: harness.ctx,
      store,
      nowMs: () => 10_000,
      state: createThreadRuntimeState(() => 10_000),
      notificationBatchWindowMs: 60,
    });
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const waitForSynthetics = async (count: number): Promise<void> => {
      const deadline = Date.now() + 3000;
      while (harness.synthetics.length < count && Date.now() < deadline) {
        await new Promise<void>((resolve) => realSetTimeout(resolve, 10));
      }
    };
    try {
      const thread = await store.getThread("thr_b");
      assert.ok(thread);
      const second = await store.getThread("thr_second");
      assert.ok(second);
      const waiting = await store.getThread("thr_wait");
      assert.ok(waiting);
      harness.failSyntheticSessions.add("ses_coord_1");
      assert.equal(await notifier.notifyCoordinator(project, thread, "Reporte batch uno"), true);
      t.mock.timers.tick(60);
      await new Promise<void>((resolve) => realSetTimeout(resolve, 40));
      assert.equal(harness.synthetics.length, 0);

      // After the failure, another batched report succeeds with single-item metadata.
      harness.failSyntheticSessions.delete("ses_coord_1");
      notifier.clearThread("thr_b");
      assert.equal(await notifier.notifyCoordinator(project, thread, "Reporte batch dos"), true);
      t.mock.timers.tick(60);
      await waitForSynthetics(1);
      assert.equal(harness.synthetics.length, 1);
      assert.match(harness.synthetics[0]?.text ?? "", /Reporte batch dos/);
      assert.equal(prop(harness.synthetics[0]?.metadata, "threadID"), "thr_b");
      assert.equal(prop(harness.synthetics[0]?.metadata, "status"), "ready_for_review");
      assert.equal(prop(harness.synthetics[0]?.metadata, "batchSize"), 1);

      // Two threads in one window produce a batch notice with threadIDs and no single-thread fields.
      notifier.clearThread("thr_b");
      assert.equal(await notifier.notifyCoordinator(project, thread, "Reporte lote A"), true);
      assert.equal(await notifier.notifyCoordinator(project, second, "Reporte lote C"), true);
      t.mock.timers.tick(60);
      await waitForSynthetics(2);
      assert.equal(harness.synthetics.length, 2);
      const batchNotice = harness.synthetics[1];
      assert.ok(batchNotice);
      assert.equal(prop(batchNotice.metadata, "batchSize"), 2);
      assert.deepEqual(arrayProp(batchNotice.metadata, "threadIDs"), ["thr_b", "thr_second"]);
      assert.equal(prop(batchNotice.metadata, "threadID"), undefined);
      assert.equal(prop(batchNotice.metadata, "status"), undefined);
      assert.equal(Object.hasOwn(Object(batchNotice.metadata), "threadID"), false);
      assert.match(batchNotice.text, /Thread updates \(2\)/);

      // waiting_on_you is delivered immediately (not batched) even with a non-urgent headline.
      assert.equal(await notifier.notifyCoordinator(project, waiting, "Necesita tu revisión"), true);
      assert.equal(harness.synthetics.length, 3);
      assert.match(harness.synthetics[2]?.text ?? "", /Necesita tu revisión/);
    } finally {
      await notifier.dispose();
      t.mock.timers.reset();
    }
  });
});

test("[v012][server-usage] agregación pura tolera métricas inválidas y formatea lotes con truncado de detalles", async () => {
  const breakdown = aggregateProjectUsage({
    projectID: "proj_bad",
    coordinator: {
      inputTokens: Number.NaN,
      outputTokens: -5,
      costUsd: Number.POSITIVE_INFINITY,
    },
    threads: [
      {
        threadID: "thr_bad",
        title: "Bad metrics",
        model: undefined,
        usage: { inputTokens: Number.NEGATIVE_INFINITY, outputTokens: 7, costUsd: -1 },
      },
    ],
  });
  assert.deepEqual(breakdown.coordinator, { inputTokens: 0, outputTokens: 0, costUsd: 0 });
  assert.equal(breakdown.totalInputTokens, 0);
  assert.equal(breakdown.totalOutputTokens, 7);
  assert.equal(breakdown.totalCostUsd, 0);
  assert.equal(breakdown.threads[0]?.model, null);

  const items: QueuedThreadNotification[] = [
    {
      projectID: "proj_1",
      coordinatorSessionID: "ses_coord_1",
      threadID: "thr_1",
      threadTitle: "Uno",
      status: "working",
      headline: "Avance con TOKEN=secret_abc",
      details: `Detalle ${"x".repeat(500)}`,
      branch: "feat/uno",
      prUrl: "https://example.invalid/pr/1",
    },
    {
      projectID: "proj_1",
      coordinatorSessionID: "ses_coord_1",
      threadID: "thr_2",
      threadTitle: "Dos",
      status: "idle",
      headline: "Listo",
      details: "   ",
    },
  ];
  const single = formatBatchedCoordinatorNotification("proj_1", "ses_coord_1", [items[0]]);
  assert.match(single.text, /Thread update: "Uno" \(thr_1\)/);
  assert.match(single.text, /TOKEN=\[REDACTED\]/);
  assert.ok(!single.text.includes("secret_abc"));
  assert.match(single.text, /Branch: feat\/uno/);
  assert.match(single.text, /PR: https:\/\/example\.invalid\/pr\/1/);
  assert.ok(single.text.includes("Detalle "), "single notification keeps its redacted details");

  const noDetailsItem: QueuedThreadNotification = { ...items[1], details: undefined };
  const singleNoDetails = formatBatchedCoordinatorNotification("proj_1", "ses_coord_1", [noDetailsItem]);
  assert.match(singleNoDetails.text, /Thread update: "Dos" \(thr_2\)/);

  // Details exactly at the 400-char boundary are not truncated in a multi-item batch.
  const exactDetails = "D".repeat(400);
  const exactBatch = formatBatchedCoordinatorNotification("proj_1", "ses_coord_1", [
    { ...items[0], details: exactDetails },
    items[1],
  ]);
  const exactLine = exactBatch.text.split("\n").find((line) => line.startsWith("  DDDD"));
  assert.ok(exactLine);
  assert.equal(exactLine.endsWith("..."), false);
  assert.equal(exactLine, `  ${exactDetails}`);

  const batch = formatBatchedCoordinatorNotification("proj_1", "ses_coord_1", items);
  assert.equal(batch.description, "↩ 2 thread updates");
  assert.match(batch.text, /^↩ Thread updates \(2\):/);
  assert.ok(batch.text.length < single.text.length + 600);
  const detailLine = batch.text.split("\n").find((line) => line.startsWith("  Detalle "));
  assert.ok(detailLine);
  assert.ok(detailLine.endsWith("..."));
  assert.ok(detailLine.length < 420);

  // A details value that is only whitespace is omitted from the batch.
  const emptyDetails = formatBatchedCoordinatorNotification("proj_1", "ses_coord_1", [items[1]]);
  assert.equal(emptyDetails.text.includes("undefined"), false);
  assert.match(emptyDetails.text, /Thread update: "Dos" \(thr_2\)/);

  // Batcher: flushAll returns number of flushed projects and clear drops pending items.
  const flushed: string[] = [];
  const batcher = new ThreadNotificationBatcher({
    windowMs: 600_000,
    onFlush: (batch) => {
      flushed.push(batch.projectID);
    },
  });
  batcher.enqueue({ ...items[0], projectID: "proj_a" });
  batcher.enqueue({ ...items[1], projectID: "proj_b" });
  assert.equal(batcher.pendingCount("proj_a"), 1);
  assert.equal(batcher.pendingCount(), 2);
  batcher.clear();
  assert.equal(batcher.pendingCount(), 0);
  const secondItem = items[1];
  assert.ok(secondItem);
  batcher.enqueue({ ...secondItem, projectID: "proj_a" });
  assert.equal(batcher.pendingCount(), 1);
  assert.equal(flushed.length, 0);
  await batcher.dispose();
});

test("[v012][server-usage] ThreadNotificationBatcher: flushProject booleanos, shouldDeliver, maxBatchSize=1 y ventanas 0/NaN/negativas", async (t) => {
  const item = (projectID: string): QueuedThreadNotification => ({
    projectID,
    coordinatorSessionID: "ses_coord_1",
    threadID: `thr_${projectID}`,
    threadTitle: `Title ${projectID}`,
    status: "working",
    headline: "Avance",
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const settle = async (): Promise<void> => {
    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => setImmediate(resolve));
  };
  try {
    // Direct flushProject return values and shouldDeliver filtering.
    const batcher = new ThreadNotificationBatcher({
      windowMs: 60,
      onFlush: () => undefined,
    });
    assert.equal(await batcher.flushProject("proj_missing"), false);
    batcher.enqueue(item("proj_direct"));
    assert.equal(await batcher.flushProject("proj_direct"), true);
    assert.equal(await batcher.flushProject("proj_direct"), false);

    const filteredFlush: string[] = [];
    const filtering = new ThreadNotificationBatcher({
      windowMs: 60,
      shouldDeliver: () => false,
      onFlush: (batch) => {
        filteredFlush.push(batch.projectID);
      },
    });
    filtering.enqueue(item("proj_filtered"));
    assert.equal(await filtering.flushProject("proj_filtered"), false);
    assert.deepEqual(filteredFlush, []);

    const deliveringFlush: string[] = [];
    const delivering = new ThreadNotificationBatcher({
      windowMs: 60,
      shouldDeliver: async (notification) => notification.projectID === "proj_keep",
      onFlush: (batch) => {
        deliveringFlush.push(batch.projectID);
      },
    });
    delivering.enqueue(item("proj_keep"));
    assert.equal(await delivering.flushProject("proj_keep"), true);
    assert.deepEqual(deliveringFlush, ["proj_keep"]);

    // maxBatchSize=1 flushes immediately on enqueue without waiting for the window.
    const cappedFlushes: number[] = [];
    const capped = new ThreadNotificationBatcher({
      windowMs: 5000,
      maxBatchSize: 1,
      onFlush: (batch) => {
        cappedFlushes.push(batch.items.length);
      },
    });
    capped.enqueue(item("proj_cap1"));
    await settle();
    assert.deepEqual(cappedFlushes, [1]);
    assert.equal(capped.pendingCount(), 0);

    // windowMs=0 is honoured: flushing happens only once the mocked 0ms timer is ticked.
    const zeroFlushes: string[] = [];
    const zeroWindow = new ThreadNotificationBatcher({
      windowMs: 0,
      onFlush: (batch) => {
        zeroFlushes.push(batch.projectID);
      },
    });
    zeroWindow.enqueue(item("proj_zero"));
    await settle();
    assert.equal(zeroFlushes.length, 0);
    t.mock.timers.tick(0);
    await settle();
    assert.deepEqual(zeroFlushes, ["proj_zero"]);

    // Invalid windows (NaN, negative) fall back to the 1500ms default.
    for (const invalidWindow of [Number.NaN, -5]) {
      const invalidFlushes: string[] = [];
      const invalid = new ThreadNotificationBatcher({
        windowMs: invalidWindow,
        onFlush: (batch) => {
          invalidFlushes.push(batch.projectID);
        },
      });
      const projectID = `proj_invalid_${String(invalidWindow)}`;
      invalid.enqueue(item(projectID));
      t.mock.timers.tick(0);
      await settle();
      assert.equal(invalidFlushes.length, 0, "invalid window must not flush at 0ms");
      t.mock.timers.tick(1500);
      await settle();
      assert.deepEqual(invalidFlushes, [projectID]);
    }

    // Wake-status preservation, maxWaitMs=0, wrapWorkerData, and removeThread.
    const wrappedFlushes: Array<{ text: string; status: string }> = [];
    const wrapped = new ThreadNotificationBatcher({
      windowMs: 100,
      maxWaitMs: 0,
      wrapWorkerData: true,
      onFlush: (batch) => {
        const first = batch.items[0];
        if (first) wrappedFlushes.push({ text: batch.text, status: first.status });
      },
    });
    wrapped.enqueue({ ...item("proj_w"), status: "waiting_on_you", headline: "API_KEY=secret1" });
    await settle();
    assert.equal(wrappedFlushes.length, 1);
    assert.match(wrappedFlushes[0]?.text ?? "", /<worker-data>API_KEY=\[REDACTED\]<\/worker-data>/);

    const noDowngradeFlushes: string[] = [];
    const noDowngrade = new ThreadNotificationBatcher({
      windowMs: 50,
      maxWaitMs: 200,
      onFlush: (batch) => {
        const first = batch.items[0];
        if (first) noDowngradeFlushes.push(first.status);
      },
    });
    noDowngrade.enqueue({ ...item("proj_r"), status: "ready_for_review" });
    noDowngrade.enqueue({ ...item("proj_r"), status: "idle" });
    noDowngrade.enqueue({ ...item("proj_l"), status: "landing" });
    noDowngrade.enqueue({ ...item("proj_l"), status: "idle" });
    noDowngrade.enqueue({ ...item("proj_rm"), otherThreadID: "thr_other_rm" });
    assert.equal(noDowngrade.removeThread("thr_other_rm"), 1);
    assert.equal(noDowngrade.pendingCount("proj_rm"), 0);
    t.mock.timers.tick(50);
    await settle();
    assert.deepEqual(noDowngradeFlushes.sort(), ["landing", "ready_for_review"]);

    // Non-empty removeThread leaving another item keeps bucket; negative maxWaitMs defaults to 2x windowMs.
    const partial = new ThreadNotificationBatcher({
      windowMs: 100,
      maxWaitMs: -1,
      onFlush: () => undefined,
    });
    partial.enqueue({ ...item("proj_p"), threadID: "thr_keep" });
    partial.enqueue({ ...item("proj_p"), threadID: "thr_drop" });
    assert.equal(partial.removeThread("thr_drop"), 1);
    assert.equal(partial.pendingCount("proj_p"), 1);
    assert.equal(partial.removeThread("thr_keep"), 1);
    assert.equal(partial.pendingCount("proj_p"), 0);
    await partial.dispose();
  } finally {
    t.mock.timers.reset();
  }
});

test("[v012][forms] extractFormOptions descarta etiquetas vacías en objetos y normalizeOptionalText recorta espacios", () => {
  assert.equal(extractFormOptions([{ label: "   " }, "  ", { title: 7 }]), undefined);
  assert.deepEqual(extractFormOptions([{ label: "   " }, { title: "  Opción  " }, "Otra"]), [
    "Opción",
    "Otra",
  ]);
  assert.equal(normalizeOptionalText("  x "), "x");
  assert.equal(normalizeOptionalText("   "), undefined);
  assert.equal(normalizeOptionalText(undefined), undefined);
});

test("[v012][rpc-sanitize] preserva números, omite claves no JSON, protege __proto__ y valida constructores raros", () => {
  assert.deepEqual(
    stripUndefinedJson({ a: 5, b: -0, c: Number.NaN, d: Number.POSITIVE_INFINITY }),
    { a: 5, b: 0, c: 0, d: 0 },
  );
  assert.deepEqual(
    stripUndefinedJson({ undef: undefined, fn: () => 1, sym: Symbol("s"), keep: "ok" }),
    { keep: "ok" },
  );

  const withProto: unknown = JSON.parse('{"__proto__":{"polluted":true},"ok":1}');
  const cleaned = stripUndefinedJson(withProto);
  assert.ok(typeof cleaned === "object" && cleaned !== null);
  assert.equal(Object.getPrototypeOf(cleaned), Object.prototype);
  assert.equal(Object.hasOwn(cleaned, "__proto__"), true);
  assert.equal(Reflect.get(Object(cleaned), "polluted"), undefined);
  assert.equal(Reflect.get(Object(cleaned), "ok"), 1);

  // An enumerable own "undefined" key is valid JSON and must not be mistaken for a symbol.
  assert.doesNotThrow(() => assertStrictJsonValue({ undefined: "ok" }));

  // Non-plain objects report "non-plain object" when the constructor name is empty or unusable.
  assert.throws(() => assertStrictJsonValue(new (class {})()), /non-plain object/);
  assert.throws(() => assertStrictJsonValue(Object.create({ constructor: 5 })), /non-plain object/);
  assert.throws(
    () => assertStrictJsonValue(Object.create({ constructor: { name: "Fake" } })),
    /non-plain object/,
  );
});

test("[v012][security] normalizeForCompare no permite escapes por mayúsculas en POSIX (rechazo por contención) y sigue siendo insensible a mayúsculas en Windows", async () => {
  await withTempDir("opencode-projects-v012-sec-", async (dir) => {
    const upper = path.join(dir, "Repo");
    const lower = path.join(dir, "repo");
    await fs.mkdir(upper, { recursive: true });
    await fs.mkdir(lower, { recursive: true });
    await fs.writeFile(path.join(lower, "secret.txt"), "secret\n", "utf8");
    const candidate = path.join(lower, "secret.txt");
    const result = await resolveSafeArtifactPath(upper, candidate);
    const upperStat = await fs.stat(upper);
    const lowerStat = await fs.stat(lower);
    const sameDirOnDisk = upperStat.dev === lowerStat.dev && upperStat.ino === lowerStat.ino;
    if (process.platform === "win32" || sameDirOnDisk) {
      // On a case-insensitive filesystem both spellings point to the same directory.
      assert.ok("resolvedPath" in result);
    } else {
      assert.ok("error" in result, "case-different sibling directory must not be treated as inside base");
      assert.match(result.error, /outside the project directory/i);
    }

    // Same-case artifact inside the project still resolves on every platform.
    await fs.mkdir(path.join(upper, "docs"), { recursive: true });
    await fs.writeFile(path.join(upper, "docs", "plan.md"), "ok\n", "utf8");
    const inside = await resolveSafeArtifactPath(upper, "docs/plan.md");
    assert.ok("resolvedPath" in inside);
  });
});
