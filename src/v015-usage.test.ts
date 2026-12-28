import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { Plugin } from "@opencode/plugin";
import {
  buildUsageBreakdown,
  createUsageCapture,
  createUsageLedger,
  createUsageService,
  extractAssistantUsage,
  localDay,
  localDayWithOffset,
  type UsageBucket,
} from "./usage-ledger.ts";
import {
  formatUsageCost,
  freeLimitLines,
  parseUsageBreakdown,
  usageSinceNote,
  type UsageBreakdownView,
} from "../gui/quota-model.ts";
import { setupProjectsPlugin, type ProjectsPluginContext } from "./index.ts";
import { prop } from "./server-helpers.ts";
import { ProjectStore } from "./store.ts";
import type { ProjectRecord, ThreadRecord } from "./types.ts";

type SessionInfo = Awaited<ReturnType<Plugin.Context["session"]["get"]>>;
type ContextMessages = Awaited<ReturnType<Plugin.Context["session"]["context"]>>;
type ContextMessage = ContextMessages[number];

interface MockEvent {
  readonly type: string;
  readonly sessionID?: string;
  readonly data?: Record<string, unknown>;
}

async function withTempDir(prefix: string, run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  try {
    await run(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

async function waitFor(check: () => Promise<boolean> | boolean, timeoutMs = 4000): Promise<void> {
  const startedAt = Date.now();
  while (true) {
    if (await check()) return;
    if (Date.now() - startedAt > timeoutMs) throw new Error("Timed out waiting for condition");
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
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
    title: "Worker Alpha",
    goal: "Trabajo",
    status: "working",
    subtitle: "En curso",
    directory: "C:\\Repos\\Alpha",
    createdAt: 1000,
    updatedAt: 2000,
    ...overrides,
  };
}

function assistantMessage(input: {
  readonly id: string;
  readonly at: number;
  readonly completed?: number;
  readonly providerID: string;
  readonly modelID: string;
  readonly input?: number;
  readonly output?: number;
  readonly reasoning?: number;
  readonly cacheRead?: number;
  readonly cacheWrite?: number;
  readonly cost?: number;
}): ContextMessage {
  const time = input.completed === undefined ? { created: input.at } : { created: input.at, completed: input.completed };
  return {
    id: input.id,
    type: "assistant",
    agent: "project-worker",
    model: { providerID: input.providerID, id: input.modelID },
    time,
    content: [],
    tokens: {
      input: input.input ?? 0,
      output: input.output ?? 0,
      reasoning: input.reasoning ?? 0,
      cache: { read: input.cacheRead ?? 0, write: input.cacheWrite ?? 0 },
    },
    cost: input.cost ?? 0,
  };
}

function makeBucket(overrides: Partial<UsageBucket> & { readonly day: string; readonly id?: string }): UsageBucket {
  return {
    day: overrides.day,
    projectID: overrides.projectID ?? "proj_1",
    threadID: overrides.threadID === undefined ? "thr_1" : overrides.threadID,
    providerID: overrides.providerID ?? "deepseek",
    modelID: overrides.modelID ?? "deepseek-flash",
    inputTokens: overrides.inputTokens ?? 100,
    outputTokens: overrides.outputTokens ?? 20,
    reasoningTokens: overrides.reasoningTokens ?? 5,
    cacheReadTokens: overrides.cacheReadTokens ?? 10,
    cacheWriteTokens: overrides.cacheWriteTokens ?? 2,
    costUsd: overrides.costUsd ?? 0.01,
    messages: overrides.messages ?? 1,
  };
}

function createV015Harness(directory: string) {
  const sessions = new Map<string, SessionInfo>();
  const contextBySession = new Map<string, ContextMessages>();
  const contextCalls = new Map<string, number>();
  const contextOverrides = new Map<string, (sessionID: string) => Promise<ContextMessages>>();
  const events: MockEvent[] = [];
  const handlers = new Map<
    string,
    (
      input: unknown,
      context: { readonly signal: AbortSignal; readonly error: (...args: unknown[]) => unknown },
    ) => Promise<unknown>
  >();
  let retryInvoker: ((event: unknown) => Promise<void>) | undefined;
  let closed = false;
  let wake: (() => void) | undefined;

  const pushWake = (): void => {
    if (wake) {
      const resolve = wake;
      wake = undefined;
      resolve();
    }
  };

  const subscribeEvents: ProjectsPluginContext["event"]["subscribe"] = (options) => {
    const signal = options?.signal;
    return {
      async *[Symbol.asyncIterator]() {
        while (!signal?.aborted && !closed) {
          while (events.length === 0 && !closed && !signal?.aborted) {
            await new Promise<void>((resolve) => {
              wake = resolve;
              signal?.addEventListener("abort", () => resolve(), { once: true });
            });
            wake = undefined;
          }
          if (signal?.aborted || (closed && events.length === 0)) return;
          const next = events.shift();
          if (!next) continue;
          if (!options?.types || options.types.some((allowed) => allowed === next.type)) yield next;
        }
      },
    };
  };

  const ctx: ProjectsPluginContext = {
    location: { directory },
    session: {
      create: async (input) => {
        const info = makeSessionInfo(`ses_created_${sessions.size + 1}`, input?.location?.directory ?? directory);
        sessions.set(info.id, info);
        return info;
      },
      get: async (input) => {
        const found = sessions.get(input.sessionID);
        if (!found) throw new Error(`SessionNotFoundError: ${input.sessionID}`);
        return found;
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
      interrupt: async () => ({ interrupted: true }),
      update: async () => undefined,
      context: async (input) => {
        contextCalls.set(input.sessionID, (contextCalls.get(input.sessionID) ?? 0) + 1);
        const override = contextOverrides.get(input.sessionID);
        if (override) return override(input.sessionID);
        return contextBySession.get(input.sessionID) ?? [];
      },
      hook: async (name, handler) => {
        if (name === "retry") {
          retryInvoker = async (event) => {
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
    rpc: {
      register: async (_definition, registered) => {
        for (const [name, fn] of Object.entries(registered)) {
          if (typeof fn === "function") {
            handlers.set(name, (input, context) => Promise.resolve(Reflect.apply(fn, undefined, [input, context])));
          }
        }
        return {
          dispose: async () => undefined,
          events: { emit: async () => undefined },
        };
      },
    },
    event: { subscribe: subscribeEvents },
  };

  return {
    ctx,
    contextBySession,
    contextCalls,
    contextOverrides,
    pushEvent: (event: MockEvent): void => {
      events.push(event);
      pushWake();
    },
    retry: async (event: unknown): Promise<void> => {
      assert.ok(retryInvoker, "retry hook must be registered");
      await retryInvoker(event);
    },
    callRpc: async (method: string, input: unknown): Promise<unknown> => {
      const handler = handlers.get(method);
      assert.ok(handler, `RPC handler ${method} must be registered`);
      return handler(input, {
        signal: new AbortController().signal,
        error: (...args: unknown[]) => ({ __rpcError: true, args }),
      });
    },
    close: (): void => {
      closed = true;
      pushWake();
    },
  };
}

function readBreakdownResult(result: unknown): { readonly today?: unknown; readonly windows?: unknown } {
  return {
    today: prop(result, "today"),
    windows: prop(result, "windows"),
  };
}

function usageTodayMessages(result: unknown): number {
  const parsed = readBreakdownResult(result);
  const totals = prop(prop(parsed.windows, "today"), "totals");
  const messages = prop(totals, "messages");
  return typeof messages === "number" ? messages : -1;
}

test("[v0.15] día local: un turno pasada la medianoche locales cae en el día local nuevo", () => {
  const beforeMidnight = new Date(2026, 11, 28, 23, 59).getTime();
  const afterMidnight = new Date(2026, 11, 29, 0, 1).getTime();
  assert.equal(localDay(beforeMidnight), "2026-12-28");
  assert.equal(localDay(afterMidnight), "2026-12-29");
  assert.equal(localDayWithOffset(beforeMidnight, 0), "2026-12-28");
  assert.equal(localDayWithOffset(beforeMidnight, -6), "2026-12-22");
  assert.equal(localDayWithOffset(beforeMidnight, -29), "2026-11-29");
  assert.equal(localDay(new Date(2026, 9, 10, 8, 0).getTime()), "2026-10-10");
  assert.equal(localDay(new Date(2026, 0, 9, 8, 0).getTime()), "2026-01-09");
});

test("[v0.15] extracción: solo assistant terminados con tokens y coste válidos", () => {
  const at = new Date(2026, 11, 28, 11, 0).getTime();
  const messages: ContextMessages = [
    assistantMessage({
      id: "m_ok",
      at,
      completed: at + 500,
      providerID: "claude-agent",
      modelID: "opus",
      input: 1000,
      output: 200,
      reasoning: 50,
      cacheRead: 300,
      cacheWrite: 40,
      cost: 0.5,
    }),
    assistantMessage({ id: "m_unfinished", at, providerID: "claude-agent", modelID: "opus", input: 10, cost: 0.2 }),
    assistantMessage({
      id: "m_nan",
      at,
      completed: at + 10,
      providerID: "claude-agent",
      modelID: "opus",
      input: Number.NaN,
      cost: 0.2,
    }),
    assistantMessage({
      id: "m_negative",
      at,
      completed: at + 10,
      providerID: "deepseek",
      modelID: "deepseek-flash",
      output: 10,
      cacheWrite: -1,
      cost: 0.2,
    }),
    assistantMessage({
      id: "m_infinite",
      at,
      completed: at + 10,
      providerID: "deepseek",
      modelID: "deepseek-flash",
      input: 10,
      cost: Number.POSITIVE_INFINITY,
    }),
    { id: "m_user", type: "user", time: { created: at }, text: "hola" },
    assistantMessage({ id: "m_zero", at: 0, completed: 1, providerID: "deepseek", modelID: "deepseek-flash" }),
  ];
  const records = extractAssistantUsage(messages);
  assert.equal(records.length, 2);
  assert.deepEqual(records[0], {
    id: "m_ok",
    at,
    providerID: "claude-agent",
    modelID: "opus",
    inputTokens: 1000,
    outputTokens: 200,
    reasoningTokens: 50,
    cacheReadTokens: 300,
    cacheWriteTokens: 40,
    costUsd: 0.5,
  });
  assert.equal(records[1]?.id, "m_zero");

  const base = {
    type: "assistant",
    agent: "project-worker",
    model: { providerID: "deepseek", id: "deepseek-flash" },
    content: [],
    cost: 0,
  };
  const malformed: unknown[] = [
    { ...base, id: "m_bad_created_negative", time: { created: -1, completed: 5 } },
    { ...base, id: "m_bad_created_nan", time: { created: Number.NaN, completed: 5 } },
    { ...base, id: "m_bad_completed_zero", time: { created: 5, completed: 0 } },
    { ...base, id: "m_bad_completed_nan", time: { created: 5, completed: Number.NaN } },
    { ...base, id: "m_no_provider", model: { providerID: "", id: "deepseek-flash" }, time: { created: 5, completed: 6 } },
    { ...base, id: "m_no_model", model: { providerID: "deepseek", id: "" }, time: { created: 5, completed: 6 } },
    { ...base, id: "m_bad_tokens", time: { created: 5, completed: 6 }, tokens: "bad" },
    { ...base, id: "m_bad_cache", time: { created: 5, completed: 6 }, tokens: { input: 1, output: 0, reasoning: 0, cache: "bad" } },
  ];
  assert.equal(extractAssistantUsage(malformed).length, 0);
});

test("[v0.15] mensaje antiguo que sigue en el contexto tras miles de otros no se cuenta dos veces", async () => {
  await withTempDir("loom-usage-marks-", async (dir) => {
    const filePath = path.join(dir, "usage.json");
    const now = new Date(2026, 11, 28, 12, 0).getTime();
    const ledger = createUsageLedger({ filePath, nowMs: () => now, writeDelayMs: 60_000 });
    const owner = { projectID: "proj_1", threadID: "thr_1", sessionID: "ses_1" };
    const first: ContextMessages = [
      assistantMessage({ id: "m_old", at: now + 100, completed: now + 101, providerID: "deepseek", modelID: "deepseek-flash", input: 10 }),
    ];
    assert.equal(await ledger.recordMessages(first, owner), 1);
    assert.equal(await ledger.recordMessages(first, owner), 0);
    await ledger.flush();

    const many: ContextMessages = [
      assistantMessage({ id: "m_old", at: now + 100, completed: now + 101, providerID: "deepseek", modelID: "deepseek-flash", input: 10 }),
    ];
    for (let index = 1; index <= 2500; index += 1) {
      many.push(
        assistantMessage({
          id: `m_${String(index).padStart(5, "0")}`,
          at: now + 1000 + index,
          completed: now + 1001 + index,
          providerID: "deepseek",
          modelID: "deepseek-flash",
          input: 1,
        }),
      );
    }
    assert.equal(await ledger.recordMessages(many, owner), 2500);
    const snapshot = await ledger.snapshot();
    assert.equal(snapshot.buckets.reduce((sum, bucket) => sum + bucket.messages, 0), 2501);

    // Same timestamp: the id breaks the tie in lexical order.
    const tieOwner = { projectID: "proj_1", threadID: "thr_2", sessionID: "ses_tie" };
    assert.equal(
      await ledger.recordMessages(
        [assistantMessage({ id: "b", at: now + 5000, completed: now + 5001, providerID: "deepseek", modelID: "deepseek-flash" })],
        tieOwner,
      ),
      1,
    );
    assert.equal(
      await ledger.recordMessages(
        [assistantMessage({ id: "a", at: now + 5000, completed: now + 5001, providerID: "deepseek", modelID: "deepseek-flash" })],
        tieOwner,
      ),
      0,
    );
    assert.equal(
      await ledger.recordMessages(
        [assistantMessage({ id: "c", at: now + 5000, completed: now + 5001, providerID: "deepseek", modelID: "deepseek-flash" })],
        tieOwner,
      ),
      1,
    );
    await ledger.dispose();
  });
});

test("[v0.15] dos instancias volcando a la vez no pierden ni duplican mensajes", async () => {
  await withTempDir("loom-usage-instances-", async (dir) => {
    const filePath = path.join(dir, "usage.json");
    const now = new Date(2026, 11, 28, 12, 0).getTime();
    const shared = assistantMessage({
      id: "m_shared",
      at: now + 10,
      completed: now + 11,
      providerID: "deepseek",
      modelID: "deepseek-flash",
      input: 100,
    });
    const onlyA = assistantMessage({
      id: "m_a",
      at: now + 20,
      completed: now + 21,
      providerID: "deepseek",
      modelID: "deepseek-flash",
      input: 200,
    });
    const onlyB = assistantMessage({
      id: "m_b",
      at: now + 30,
      completed: now + 31,
      providerID: "deepseek",
      modelID: "deepseek-flash",
      input: 300,
    });
    const ledgerA = createUsageLedger({ filePath, nowMs: () => now, writeDelayMs: 60_000 });
    const ledgerB = createUsageLedger({ filePath, nowMs: () => now, writeDelayMs: 60_000 });
    await ledgerA.recordMessages([shared], { projectID: "proj_1", threadID: "thr_shared", sessionID: "ses_shared" });
    await ledgerA.recordMessages([onlyA], { projectID: "proj_1", threadID: "thr_a", sessionID: "ses_a" });
    await ledgerB.recordMessages([shared], { projectID: "proj_1", threadID: "thr_shared", sessionID: "ses_shared" });
    await ledgerB.recordMessages([onlyB], { projectID: "proj_1", threadID: "thr_b", sessionID: "ses_b" });
    await Promise.all([ledgerA.flush(), ledgerB.flush()]);
    await ledgerA.dispose();
    await ledgerB.dispose();

    const fresh = createUsageLedger({ filePath, nowMs: () => now, writeDelayMs: 60_000 });
    const snapshot = await fresh.snapshot();
    assert.equal(snapshot.buckets.reduce((sum, bucket) => sum + bucket.messages, 0), 3);
    assert.equal(snapshot.buckets.reduce((sum, bucket) => sum + bucket.inputTokens, 0), 600);
    const files = await fs.readdir(dir);
    assert.equal(files.some((name) => name.endsWith(".tmp")), false);
    await fresh.dispose();
  });
});

test("[v0.15] error de lectura (EBUSY/EPERM/EISDIR) no aparta el archivo y conserva lo pendiente", async () => {
  await withTempDir("loom-usage-read-error-", async (dir) => {
    const filePath = path.join(dir, "usage.json");
    await fs.mkdir(filePath);
    const marker = path.join(filePath, "sano.txt");
    await fs.writeFile(marker, "no tocar", "utf8");
    const now = new Date(2026, 11, 28, 12, 0).getTime();
    const ledger = createUsageLedger({ filePath, nowMs: () => now, writeDelayMs: 60_000 });
    assert.equal(
      await ledger.recordMessages(
        [assistantMessage({ id: "m_1", at: now, completed: now + 1, providerID: "deepseek", modelID: "deepseek-flash" })],
        { projectID: "proj_1", threadID: "thr_1", sessionID: "ses_1" },
      ),
      1,
    );
    await ledger.flush();
    const snapshotWhileFailing = await ledger.snapshot();
    assert.equal(snapshotWhileFailing.buckets.reduce((sum, bucket) => sum + bucket.messages, 0), 1);
    const filesWhileFailing = await fs.readdir(dir);
    assert.equal(filesWhileFailing.some((name) => name.includes(".corrupt-")), false);
    assert.equal(await fs.readFile(marker, "utf8"), "no tocar");

    await fs.rm(filePath, { recursive: true, force: true });
    await ledger.flush();
    const filesAfter = await fs.readdir(dir);
    assert.equal(filesAfter.includes("usage.json"), true);
    assert.equal(filesAfter.some((name) => name.includes(".corrupt-")), false);
    const parsed: unknown = JSON.parse(await fs.readFile(filePath, "utf8"));
    const buckets = prop(parsed, "buckets");
    assert.ok(Array.isArray(buckets));
    assert.equal(buckets.length, 1);
    await ledger.dispose();
  });
});

test("[v0.15] mensajes anteriores a startedAt quedan fuera y sinceDay sale de startedAt", async () => {
  await withTempDir("loom-usage-started-", async (dir) => {
    const filePath = path.join(dir, "usage.json");
    const now = new Date(2026, 11, 28, 12, 0).getTime();
    const ledger = createUsageLedger({ filePath, nowMs: () => now, writeDelayMs: 60_000 });
    const owner = { projectID: "proj_1", threadID: "thr_1", sessionID: "ses_1" };
    const oldMessage = assistantMessage({
      id: "m_old_install",
      at: now - 60_000,
      completed: now - 59_000,
      providerID: "deepseek",
      modelID: "deepseek-flash",
      input: 500,
    });
    assert.equal(await ledger.recordMessages([oldMessage], owner), 0);
    const newMessage = assistantMessage({
      id: "m_new",
      at: now + 100,
      completed: now + 101,
      providerID: "deepseek",
      modelID: "deepseek-flash",
      input: 50,
    });
    assert.equal(await ledger.recordMessages([newMessage], owner), 1);
    const snapshot = await ledger.snapshot();
    assert.equal(snapshot.startedAt, now);
    assert.equal(snapshot.buckets.reduce((sum, bucket) => sum + bucket.messages, 0), 1);
    const breakdown = buildUsageBreakdown({ buckets: snapshot.buckets, startedAt: snapshot.startedAt, nowMs: now });
    assert.equal(breakdown.sinceDay, localDay(now));
    await ledger.flush();
    await ledger.dispose();

    const later = now + 1;
    const restarted = createUsageLedger({ filePath, nowMs: () => later, writeDelayMs: 60_000 });
    const parsed: unknown = JSON.parse(await fs.readFile(filePath, "utf8"));
    assert.equal(prop(parsed, "startedAt"), now);
    assert.equal(await restarted.recordMessages([oldMessage], owner), 0);
    // The persisted mark still deduplicates messages created after startedAt.
    assert.equal(await restarted.recordMessages([newMessage], owner), 0);
    await restarted.dispose();
  });
});

test("[v0.15] retención de 90 días y marcas antiguas fuera", async () => {
  await withTempDir("loom-usage-retention-", async (dir) => {
    const filePath = path.join(dir, "usage.json");
    const start = new Date(2026, 11, 28, 12, 0).getTime();
    let now = start;
    const ledger = createUsageLedger({ filePath, nowMs: () => now, writeDelayMs: 60_000 });
    const oldOwner = { projectID: "proj_1", threadID: "thr_old", sessionID: "ses_old" };
    assert.equal(
      await ledger.recordMessages(
        [assistantMessage({ id: "m_old", at: start + 10, completed: start + 11, providerID: "deepseek", modelID: "deepseek-flash" })],
        oldOwner,
      ),
      1,
    );
    await ledger.flush();
    now = new Date(2026, 11, 28 + 100, 12, 0).getTime();
    const cutoff = localDayWithOffset(now, -89);
    const beforeCutoff = localDayWithOffset(now, -90);
    const beforeCutoffAt = new Date(2026, 11, 28 + 10, 12, 0).getTime();
    const newOwner = { projectID: "proj_1", threadID: "thr_new", sessionID: "ses_new" };
    const newMessage = assistantMessage({
      id: "m_new",
      at: now + 10,
      completed: now + 11,
      providerID: "deepseek",
      modelID: "deepseek-flash",
    });
    assert.equal(await ledger.recordMessages([newMessage], newOwner), 1);
    // A message that is after startedAt but before the retention cutoff never enters.
    const tooOldForRetention = assistantMessage({
      id: "m_before_cutoff",
      at: beforeCutoffAt,
      completed: beforeCutoffAt + 1,
      providerID: "deepseek",
      modelID: "deepseek-flash",
    });
    assert.equal(localDay(beforeCutoffAt), beforeCutoff);
    assert.equal(
      await ledger.recordMessages([tooOldForRetention], {
        projectID: "proj_1",
        threadID: "thr_retention",
        sessionID: "ses_retention",
      }),
      0,
    );
    // The exact cutoff day is kept in both buckets and marks.
    const boundaryAt = new Date(2026, 11, 28 + 11, 12, 0).getTime();
    assert.equal(localDay(boundaryAt), cutoff);
    assert.equal(
      await ledger.recordMessages(
        [
          assistantMessage({
            id: "m_boundary",
            at: boundaryAt,
            completed: boundaryAt + 1,
            providerID: "deepseek",
            modelID: "deepseek-flash",
          }),
        ],
        { projectID: "proj_1", threadID: "thr_boundary", sessionID: "ses_boundary" },
      ),
      1,
    );
    await ledger.flush();
    await ledger.dispose();

    const parsed: unknown = JSON.parse(await fs.readFile(filePath, "utf8"));
    const buckets = prop(parsed, "buckets");
    assert.ok(Array.isArray(buckets));
    assert.equal(buckets.length, 2);
    assert.equal(
      buckets.some((bucket) => prop(bucket, "day") === localDay(now + 10) && prop(bucket, "messages") === 1),
      true,
    );
    assert.equal(
      buckets.some((bucket) => prop(bucket, "day") === cutoff && prop(bucket, "messages") === 1),
      true,
    );
    const marks = prop(parsed, "marks");
    assert.ok(typeof marks === "object" && marks !== null);
    assert.equal(prop(marks, "ses_old"), undefined);
    assert.ok(prop(marks, "ses_new") !== undefined);
    assert.ok(prop(marks, "ses_boundary") !== undefined);
  });
});

test("[v0.15] archivo corrupto: la lectura RPC no escribe y el volcado lo aparta sin borrarlo", async () => {
  await withTempDir("loom-usage-corrupt-", async (dir) => {
    const filePath = path.join(dir, "usage.json");
    const corruptText = '{"version":1,"buckets":[';
    await fs.writeFile(filePath, corruptText, "utf8");
    const now = new Date(2026, 11, 28, 12, 0).getTime();
    const ledger = createUsageLedger({ filePath, nowMs: () => now, writeDelayMs: 60_000 });
    const before = await ledger.snapshot();
    assert.equal(before.buckets.length, 0);
    assert.equal(await fs.readFile(filePath, "utf8"), corruptText);
    const filesBefore = await fs.readdir(dir);
    assert.equal(filesBefore.some((name) => name.includes(".corrupt-")), false);

    assert.equal(
      await ledger.recordMessages(
        [assistantMessage({ id: "m_new", at: now, completed: now + 1, providerID: "deepseek", modelID: "deepseek-flash" })],
        { projectID: "proj_1", threadID: "thr_1", sessionID: "ses_1" },
      ),
      1,
    );
    await ledger.flush();
    await ledger.dispose();
    const files = await fs.readdir(dir);
    const quarantined = files.find((name) => name.startsWith("usage.json.corrupt-"));
    assert.ok(quarantined, "corrupt file must be set aside, not deleted");
    assert.equal(await fs.readFile(path.join(dir, quarantined), "utf8"), corruptText);
    const healed: unknown = JSON.parse(await fs.readFile(filePath, "utf8"));
    const healedBuckets = prop(healed, "buckets");
    assert.ok(Array.isArray(healedBuckets));
    assert.equal(healedBuckets.length, 1);
  });
});

test("[v0.15] fallo de volcado conserva lo pendiente y se reintenta solo", async () => {
  await withTempDir("loom-usage-retry-", async (dir) => {
    const filePath = path.join(dir, "usage.json");
    await fs.mkdir(filePath);
    const now = new Date(2026, 11, 28, 12, 0).getTime();
    const ledger = createUsageLedger({ filePath, nowMs: () => now, writeDelayMs: 25 });
    assert.equal(
      await ledger.recordMessages(
        [assistantMessage({ id: "m_retry", at: now, completed: now + 1, providerID: "deepseek", modelID: "deepseek-flash" })],
        { projectID: "proj_1", threadID: "thr_1", sessionID: "ses_1" },
      ),
      1,
    );
    await ledger.flush();
    const pendingSnapshot = await ledger.snapshot();
    assert.equal(pendingSnapshot.buckets.reduce((sum, bucket) => sum + bucket.messages, 0), 1);
    await fs.rm(filePath, { recursive: true, force: true });
    await waitFor(async () => {
      try {
        const stat = await fs.stat(filePath);
        return stat.isFile();
      } catch {
        return false;
      }
    }, 3000);
    const parsed: unknown = JSON.parse(await fs.readFile(filePath, "utf8"));
    const buckets = prop(parsed, "buckets");
    assert.ok(Array.isArray(buckets));
    assert.equal(buckets.length, 1);
    assert.equal(prop(buckets[0], "messages"), 1);
    await ledger.dispose();
  });
});

test("[v0.15] agregación: saldo y suscripción separados, ventanas y límites gratis por modelo", () => {
  const now = new Date(2026, 11, 28, 12, 0).getTime();
  const today = localDayWithOffset(now, 0);
  const threeDaysAgo = localDayWithOffset(now, -3);
  const tenDaysAgo = localDayWithOffset(now, -10);
  const fortyDaysAgo = localDayWithOffset(now, -40);
  const buckets: UsageBucket[] = [
    makeBucket({
      day: today,
      threadID: "thr_1",
      providerID: "claude-agent",
      modelID: "opus",
      inputTokens: 1000,
      outputTokens: 200,
      reasoningTokens: 50,
      cacheReadTokens: 300,
      cacheWriteTokens: 40,
      costUsd: 0.5,
    }),
    makeBucket({
      day: today,
      threadID: "thr_1",
      providerID: "deepseek",
      modelID: "deepseek-flash",
      inputTokens: 500,
      outputTokens: 100,
      reasoningTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 0.1,
    }),
    makeBucket({
      day: today,
      threadID: null,
      providerID: "google-ai-plan",
      modelID: "gemini-helium",
      inputTokens: 200,
      outputTokens: 50,
      reasoningTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 0.05,
    }),
    makeBucket({
      day: threeDaysAgo,
      threadID: "thr_2",
      providerID: "opencode-go",
      modelID: "big-pickle",
      inputTokens: 400,
      outputTokens: 100,
      reasoningTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 0.2,
    }),
    makeBucket({
      day: tenDaysAgo,
      threadID: "thr_1",
      providerID: "deepseek",
      modelID: "deepseek-v4-pro",
      inputTokens: 300,
      outputTokens: 100,
      reasoningTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 0.3,
    }),
    makeBucket({
      day: fortyDaysAgo,
      threadID: "thr_1",
      providerID: "antigravity-acp",
      modelID: "gemini-helium",
      inputTokens: 100,
      outputTokens: 10,
      reasoningTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 0.01,
    }),
  ];
  const startedAt = new Date(2026, 11, 20, 9, 0).getTime();
  const breakdown = buildUsageBreakdown({
    buckets,
    freeLimits: {
      "opencode/big-pickle": now + 3_600_000,
      "opencode/second": now + 7_200_000,
      "opencode/old": now - 10,
      "opencode/equal": now,
      "opencode": now + 3_600_000,
      "/no-provider": now + 3_600_000,
      "opencode/": now + 3_600_000,
      "deepseek/deepseek-flash": now + 3_600_000,
      "opencode/nan": Number.NaN,
    },
    startedAt,
    nowMs: now,
    projectNames: new Map([["proj_1", "Alpha"]]),
    threadTitles: new Map([
      ["thr_1", "Worker Alpha"],
      ["thr_2", "Worker Beta"],
    ]),
  });

  assert.equal(breakdown.today, today);
  assert.equal(breakdown.sinceDay, localDay(startedAt));
  assert.deepEqual(breakdown.freeLimits, [
    { modelID: "big-pickle", until: now + 3_600_000 },
    { modelID: "second", until: now + 7_200_000 },
  ]);
  assert.equal(breakdown.windows.today.totals.messages, 3);
  assert.equal(breakdown.windows.today.totals.inputTokens, 1700);
  assert.equal(breakdown.windows.today.totals.totalTokens, 1590 + 600 + 250);
  assert.ok(Math.abs(breakdown.windows.today.totals.chargedUsd - 0.1) < 1e-9);
  assert.ok(Math.abs(breakdown.windows.today.totals.equivalentUsd - 0.55) < 1e-9);
  assert.equal(breakdown.windows.days7.totals.messages, 4);
  assert.equal(breakdown.windows.days30.totals.messages, 5);
  assert.ok(Math.abs(breakdown.windows.days30.totals.chargedUsd - 0.4) < 1e-9);
  assert.ok(Math.abs(breakdown.windows.days30.totals.equivalentUsd - 0.75) < 1e-9);

  const claude = breakdown.windows.today.models.find((row) => row.id === "claude-agent/opus");
  assert.ok(claude);
  assert.equal(claude.equivalentUsd, 0.5);
  assert.equal(claude.chargedUsd, 0);
  const deepseek = breakdown.windows.today.models.find((row) => row.id === "deepseek/deepseek-flash");
  assert.ok(deepseek);
  assert.equal(deepseek.chargedUsd, 0.1);
  assert.equal(deepseek.equivalentUsd, 0);

  assert.equal(breakdown.windows.today.projects[0]?.label, "Alpha");
  const mixedThread = breakdown.windows.today.threads.find((row) => row.id === "thr_1");
  assert.ok(mixedThread);
  assert.equal(mixedThread.label, "Worker Alpha");
  assert.ok(Math.abs(mixedThread.chargedUsd - 0.1) < 1e-9);
  assert.ok(Math.abs(mixedThread.equivalentUsd - 0.5) < 1e-9);
  const coordinator = breakdown.windows.today.threads.find((row) => row.id === "coordinator:proj_1");
  assert.ok(coordinator);
  assert.equal(coordinator.label, "Coordinador · Alpha");
  assert.equal(coordinator.equivalentUsd, 0.05);

  const days30Model = breakdown.windows.days30.models.find((row) => row.id === "opencode-go/big-pickle");
  assert.ok(days30Model);
  assert.equal(days30Model.equivalentUsd, 0.2);

  const fallbackNow = buildUsageBreakdown({ buckets: [], startedAt: Number.NaN, nowMs: now });
  assert.equal(fallbackNow.sinceDay, localDay(now));
  const fallbackNegative = buildUsageBreakdown({ buckets: [], startedAt: -5, nowMs: now });
  assert.equal(fallbackNegative.sinceDay, localDay(now));
  const epoch = buildUsageBreakdown({ buckets: [], startedAt: 0, nowMs: now });
  assert.equal(epoch.sinceDay, localDay(0));

  const sorted = buildUsageBreakdown({
    buckets: [
      makeBucket({ day: today, providerID: "z-provider", modelID: "z-model", inputTokens: 90 }),
      makeBucket({ day: today, providerID: "a-provider", modelID: "a-model", inputTokens: 90 }),
      makeBucket({ day: today, providerID: "m-provider", modelID: "m-model", inputTokens: 500 }),
    ],
    startedAt,
    nowMs: now,
  });
  assert.deepEqual(
    sorted.windows.today.models.map((row) => row.id),
    ["m-provider/m-model", "a-provider/a-model", "z-provider/z-model"],
  );
});

test("[v0.15] límites gratis: por modelo, máximos, ignorados y caducados", async () => {
  await withTempDir("loom-usage-free-", async (dir) => {
    const now = new Date(2026, 11, 28, 12, 0).getTime();
    const emptyFile = path.join(dir, "empty.json");
    const emptyLedger = createUsageLedger({ filePath: emptyFile, nowMs: () => now, writeDelayMs: 60_000 });
    await emptyLedger.markFreeLimit("opencode/x", now);
    await emptyLedger.markFreeLimit("opencode/x", now - 100);
    await emptyLedger.markFreeLimit("opencode/x", 0);
    await emptyLedger.markFreeLimit("", now + 1000);
    await emptyLedger.markFreeLimit("opencode/y", Number.NaN);
    await emptyLedger.dispose();
    const emptyFiles = await fs.readdir(dir);
    assert.equal(emptyFiles.includes("empty.json"), false);

    const filePath = path.join(dir, "usage.json");
    const ledger = createUsageLedger({ filePath, nowMs: () => now, writeDelayMs: 60_000 });
    await ledger.markFreeLimit("opencode/a", now + 1000);
    await ledger.markFreeLimit("opencode/a", now + 500);
    await ledger.markFreeLimit("opencode/a", now + 1000);
    let snapshot = await ledger.snapshot();
    assert.deepEqual(snapshot.freeLimits, { "opencode/a": now + 1000 });
    await ledger.markFreeLimit("opencode/b", now + 2000);
    await ledger.markFreeLimit("opencode/c", now + 900);
    snapshot = await ledger.snapshot();
    assert.deepEqual(snapshot.freeLimits, {
      "opencode/a": now + 1000,
      "opencode/b": now + 2000,
      "opencode/c": now + 900,
    });
    await ledger.flush();
    const advanced = now + 1000;
    const later = createUsageLedger({ filePath, nowMs: () => advanced, writeDelayMs: 60_000 });
    const laterSnapshot = await later.snapshot();
    assert.deepEqual(laterSnapshot.freeLimits, { "opencode/b": now + 2000 });
    await later.dispose();
    await ledger.dispose();
  });
});

test("[v0.15] captura directa: drain vacío, sesión no coordinadora y parada", async () => {
  await withTempDir("loom-usage-capture-", async (dir) => {
    const now = new Date(2026, 11, 28, 12, 0).getTime();
    const ledger = createUsageLedger({
      filePath: path.join(dir, "usage.json"),
      nowMs: () => now,
      writeDelayMs: 60_000,
    });
    let contextCount = 0;
    const capture = createUsageCapture({
      ctx: {
        session: {
          context: async () => {
            contextCount += 1;
            return [];
          },
        },
      },
      store: {
        findThreadBySession: async () => undefined,
        findProjectBySession: async (sessionID) => {
          if (sessionID === "ses_valid") return makeProject({ directory: dir, coordinatorSessionID: "ses_valid" });
          if (sessionID === "ses_other") return makeProject({ directory: dir, coordinatorSessionID: "ses_valid" });
          return undefined;
        },
      },
      ledger,
      locationDirectory: dir,
    });
    const startedAt = Date.now();
    await capture.drain(1000);
    assert.ok(Date.now() - startedAt < 200, "drain with nothing in flight must return at once");

    capture.schedule("");
    capture.schedule("ses_other");
    await capture.drain(1000);
    assert.equal(contextCount, 0);

    capture.schedule("ses_valid");
    await capture.drain(1000);
    assert.equal(contextCount, 1);

    capture.schedule("ses_missing");
    await capture.drain(1000);
    assert.equal(contextCount, 1);

    await capture.dispose(1000);
    capture.schedule("ses_valid");
    await capture.drain(100);
    assert.equal(contextCount, 1);
    await ledger.dispose();
  });
});

test("[v0.15] servicio y JSON estricto: getUsageBreakdown con nombres reales y sin campos viejos", async () => {
  await withTempDir("loom-usage-service-", async (dir) => {
    const store = new ProjectStore(path.join(dir, "state.json"));
    const now = new Date(2026, 11, 28, 12, 0).getTime();
    await store.saveProject(makeProject({ directory: dir }));
    await store.saveThread(makeThread({ directory: dir }));
    const filePath = path.join(dir, "usage.json");
    const ledger = createUsageLedger({ filePath, nowMs: () => now, writeDelayMs: 60_000 });
    await ledger.recordMessages(
      [
        assistantMessage({
          id: "m_1",
          at: now,
          completed: now + 10,
          providerID: "claude-agent",
          modelID: "opus",
          input: 100,
          output: 20,
          cost: 0.25,
        }),
      ],
      { projectID: "proj_1", threadID: "thr_1", sessionID: "ses_1" },
    );
    const service = createUsageService({ ledger, store, nowMs: () => now });
    const breakdown = await service.breakdown();
    const window = breakdown.windows.today;
    assert.equal(breakdown.sinceDay, localDay(now));
    assert.equal(window.totals.messages, 1);
    assert.equal(window.threads[0]?.label, "Worker Alpha");
    assert.equal(window.projects[0]?.label, "Alpha");
    assert.equal(window.models[0]?.label, "opus · claude-agent");
    assert.equal(window.models[0]?.equivalentUsd, 0.25);
    const json = JSON.stringify(breakdown);
    assert.equal(json.includes("undefined"), false);
    assert.equal(json.includes("costKind"), false);
    assert.equal(json.includes("\"costUsd\""), false);
    await ledger.dispose();
  });
});

test("[v0.15] parser GUI y textos de gasto, saldo/equivalente y límites por modelo", () => {
  const now = new Date(2026, 11, 28, 12, 0).getTime();
  const startedAt = new Date(2026, 11, 20, 9, 0).getTime();
  const serverBreakdown = buildUsageBreakdown({
    buckets: [
      makeBucket({
        day: localDayWithOffset(now, 0),
        providerID: "claude-agent",
        modelID: "opus",
        costUsd: 0.5,
      }),
      makeBucket({
        day: localDayWithOffset(now, 0),
        providerID: "deepseek",
        modelID: "deepseek-flash",
        costUsd: 0.12,
      }),
    ],
    freeLimits: {
      "opencode/big-pickle": now + 90 * 60_000,
      "opencode/other": now + 120 * 60_000,
    },
    startedAt,
    nowMs: now,
    projectNames: new Map([["proj_1", "Alpha"]]),
    threadTitles: new Map([["thr_1", "Worker Alpha"]]),
  });
  const parsed = parseUsageBreakdown({ output: serverBreakdown });
  assert.ok(parsed);
  assert.equal(parsed.today, localDayWithOffset(now, 0));
  assert.equal(parsed.sinceDay, localDay(startedAt));
  assert.equal(parsed.freeLimits.length, 2);
  const paidModel = parsed.windows.today.models.find((row) => row.id === "deepseek/deepseek-flash");
  const subscriptionModel = parsed.windows.today.models.find((row) => row.id === "claude-agent/opus");
  assert.ok(paidModel);
  assert.ok(subscriptionModel);
  assert.equal(paidModel.chargedUsd, 0.12);
  assert.equal(paidModel.equivalentUsd, 0);
  assert.equal(subscriptionModel.chargedUsd, 0);
  assert.equal(subscriptionModel.equivalentUsd, 0.5);
  assert.equal(parsed.windows.today.threads[0]?.label, "Worker Alpha");

  const direct = parseUsageBreakdown(serverBreakdown);
  assert.ok(direct);
  assert.equal(direct.windows.today.totals.totalTokens, serverBreakdown.windows.today.totals.totalTokens);

  const sanitized = parseUsageBreakdown({
    today: "2026-12-28",
    sinceDay: "",
    freeLimits: [
      { modelID: "ok", until: now + 1000 },
      { modelID: "", until: now + 1000 },
      { modelID: "bad", until: -1 },
    ],
    windows: {
      today: {
        totals: { inputTokens: -5, outputTokens: Number.NaN, chargedUsd: -1, messages: 2.9 },
        models: [{ id: "m1", label: "M1", inputTokens: 10, totalTokens: 10, chargedUsd: 1 }, { label: "sin id" }],
        projects: [],
        threads: [],
      },
      days7: { totals: {}, models: [], projects: [], threads: [] },
      days30: { totals: {}, models: [], projects: [], threads: [] },
    },
  });
  assert.ok(sanitized);
  assert.equal(sanitized.sinceDay, "");
  assert.equal(sanitized.freeLimits.length, 1);
  assert.equal(sanitized.windows.today.totals.inputTokens, 0);
  assert.equal(sanitized.windows.today.totals.outputTokens, 0);
  assert.equal(sanitized.windows.today.totals.chargedUsd, 0);
  assert.equal(sanitized.windows.today.totals.messages, 2);
  assert.equal(sanitized.windows.today.models.length, 1);

  assert.equal(parseUsageBreakdown(null), null);
  assert.equal(parseUsageBreakdown({ today: "2026-12-28" }), null);
  assert.equal(parseUsageBreakdown({ today: "2026-12-28", windows: { today: {}, days7: {}, days30: {} } }), null);

  assert.equal(
    formatUsageCost(1.2, 14.5),
    "1,20 $ de saldo · 14,50 $ equivalente en suscripciones",
  );
  assert.equal(formatUsageCost(1.2, 0), "1,20 $ de saldo");
  assert.equal(formatUsageCost(0, 14.5), "14,50 $ equivalente en suscripciones");
  assert.equal(formatUsageCost(0, 0), "Sin importe");
  assert.equal(formatUsageCost(0.001, 0), "0,0010 $ de saldo");
  assert.deepEqual(freeLimitLines([], now), ["OpenCode gratis: sin avisos de límite"]);
  assert.deepEqual(
    freeLimitLines(
      [
        { modelID: "big-pickle", until: now + 90 * 60_000 },
        { modelID: "old", until: now - 1 },
      ],
      now,
    ),
    ["OpenCode gratis: big-pickle agotado hasta 13:30"],
  );
  const view: UsageBreakdownView = parsed;
  assert.equal(
    usageSinceNote(view),
    `El registro empezó el ${localDay(startedAt).split("-").reverse().join("/")}; no hay historial anterior.`,
  );
});

test("[v0.15] eventos del plugin: turno fallido, repetido, coordinador, free_limit y compactación", async () => {
  await withTempDir("loom-usage-plugin-", async (dir) => {
    const statePath = path.join(dir, "state.json");
    const store = new ProjectStore(statePath);
    const now = new Date(2026, 11, 28, 12, 0).getTime();
    await store.saveProject(makeProject({ directory: dir, coordinatorSessionID: "ses_coord_1" }));
    await store.saveThread(makeThread({ directory: dir, sessionID: "ses_worker_1", status: "working" }));
    const harness = createV015Harness(dir);
    harness.contextBySession.set("ses_worker_1", [
      assistantMessage({
        id: "m_worker_done",
        at: now,
        completed: now + 100,
        providerID: "claude-agent",
        modelID: "opus",
        input: 1000,
        output: 200,
        reasoning: 50,
        cacheRead: 300,
        cacheWrite: 40,
        cost: 0.5,
      }),
      assistantMessage({
        id: "m_worker_open",
        at: now,
        providerID: "deepseek",
        modelID: "deepseek-flash",
        input: 999,
        cost: 9,
      }),
    ]);
    harness.contextBySession.set("ses_coord_1", [
      assistantMessage({
        id: "m_coord_done",
        at: now,
        completed: now + 200,
        providerID: "deepseek",
        modelID: "deepseek-flash",
        input: 500,
        output: 100,
        cost: 0.1,
      }),
    ]);

    const dispose = await setupProjectsPlugin(harness.ctx, store, {
      now: () => now,
      prWatcherIntervalMs: 3_600_000,
      autoResolveIntervalMs: 3_600_000,
      snoozeCheckIntervalMs: 3_600_000,
      notificationBatchWindowMs: 0,
    });
    try {
      harness.pushEvent({
        type: "session.execution.failed",
        sessionID: "ses_worker_1",
        data: { error: { type: "rate-limit", message: "429" } },
      });
      await waitFor(async () => usageTodayMessages(await harness.callRpc("getUsageBreakdown", {})) === 1);
      const first = await harness.callRpc("getUsageBreakdown", {});
      const firstToday = prop(prop(readBreakdownResult(first).windows, "today"), "totals");
      assert.equal(prop(firstToday, "equivalentUsd"), 0.5);
      assert.equal(prop(firstToday, "chargedUsd"), 0);

      const callsBeforeRepeat = harness.contextCalls.get("ses_worker_1") ?? 0;
      harness.pushEvent({ type: "session.execution.succeeded", sessionID: "ses_worker_1" });
      await waitFor(() => (harness.contextCalls.get("ses_worker_1") ?? 0) > callsBeforeRepeat);
      await new Promise<void>((resolve) => setTimeout(resolve, 30));
      assert.equal(usageTodayMessages(await harness.callRpc("getUsageBreakdown", {})), 1);

      harness.pushEvent({ type: "session.idle", sessionID: "ses_coord_1" });
      await waitFor(async () => usageTodayMessages(await harness.callRpc("getUsageBreakdown", {})) === 2);
      const withCoordinator = await harness.callRpc("getUsageBreakdown", {});
      const threads = prop(prop(readBreakdownResult(withCoordinator).windows, "today"), "threads");
      assert.ok(Array.isArray(threads));
      assert.equal(
        threads.some((row) => prop(row, "label") === "Coordinador · Alpha"),
        true,
      );

      await harness.retry({
        sessionID: "ses_coord_1",
        model: { providerID: "deepseek", id: "ignored-not-opencode" },
        error: { type: "free-limit", message: "free limit", retryAfterMs: 3_600_000 },
        decision: { retry: false },
      });
      await harness.retry({
        sessionID: "ses_coord_1",
        model: { providerID: "opencode", id: "big-pickle" },
        error: { type: "free-limit", message: "free limit", retryAfterMs: 3_600_000 },
        decision: { retry: false },
      });
      const limited = await harness.callRpc("getUsageBreakdown", {});
      assert.deepEqual(prop(limited, "freeLimits"), [{ modelID: "big-pickle", until: now + 3_600_000 }]);

      // Compaction mid-turn records what the context still has without touching the thread.
      harness.contextBySession.set("ses_worker_1", [
        ...(harness.contextBySession.get("ses_worker_1") ?? []),
        assistantMessage({
          id: "m_before_compaction",
          at: now + 300,
          completed: now + 301,
          providerID: "deepseek",
          modelID: "deepseek-flash",
          input: 50,
          cost: 0.02,
        }),
      ]);
      harness.pushEvent({ type: "session.compaction.started", sessionID: "ses_worker_1" });
      await waitFor(async () => usageTodayMessages(await harness.callRpc("getUsageBreakdown", {})) === 3);
      const thread = await store.getThread("thr_1");
      assert.equal(thread?.status, "waiting_on_you");
    } finally {
      harness.close();
      await dispose();
    }
    const ledgerFiles = await fs.readdir(dir);
    assert.equal(ledgerFiles.includes("opencode-projects-usage.json"), true);
  });
});

test("[v0.15] session.context colgado no retrasa el fin de turno y dispose acota la espera", async () => {
  await withTempDir("loom-usage-hanging-", async (dir) => {
    const store = new ProjectStore(path.join(dir, "state.json"));
    const now = new Date(2026, 11, 28, 12, 0).getTime();
    await store.saveProject(makeProject({ directory: dir, coordinatorSessionID: "ses_coord_1" }));
    await store.saveThread(makeThread({ directory: dir, sessionID: "ses_worker_1", status: "idle" }));
    const harness = createV015Harness(dir);
    let resolveContext: (messages: ContextMessages) => void = () => undefined;
    harness.contextOverrides.set(
      "ses_worker_1",
      () =>
        new Promise<ContextMessages>((resolve) => {
          resolveContext = resolve;
        }),
    );
    const dispose = await setupProjectsPlugin(harness.ctx, store, {
      now: () => now,
      prWatcherIntervalMs: 3_600_000,
      autoResolveIntervalMs: 3_600_000,
      snoozeCheckIntervalMs: 3_600_000,
      notificationBatchWindowMs: 0,
      disposeEventTimeoutMs: 40,
    });
    try {
      harness.pushEvent({ type: "session.execution.started", sessionID: "ses_worker_1" });
      await waitFor(async () => (await store.getThread("thr_1"))?.status === "working", 1000);
      harness.pushEvent({
        type: "session.execution.failed",
        sessionID: "ses_worker_1",
        data: { error: { type: "rate-limit", message: "429" } },
      });
      await waitFor(async () => (await store.getThread("thr_1"))?.status === "waiting_on_you", 1000);
      await waitFor(() => (harness.contextCalls.get("ses_worker_1") ?? 0) === 1, 1000);
      // A second event while the first capture is in flight is coalesced into one rerun.
      const callsBefore = harness.contextCalls.get("ses_worker_1") ?? 0;
      harness.pushEvent({ type: "session.idle", sessionID: "ses_worker_1" });
      await new Promise<void>((resolve) => setTimeout(resolve, 30));
      assert.equal(harness.contextCalls.get("ses_worker_1") ?? 0, callsBefore);
      resolveContext([]);
      await waitFor(() => (harness.contextCalls.get("ses_worker_1") ?? 0) === callsBefore + 1);
    } finally {
      harness.contextOverrides.set("ses_worker_1", () => new Promise<ContextMessages>(() => undefined));
      harness.close();
      const startedAt = Date.now();
      await dispose();
      assert.ok(Date.now() - startedAt < 1500, "dispose must wait at most the configured timeout");
    }
  });
});
