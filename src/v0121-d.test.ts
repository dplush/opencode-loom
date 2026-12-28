import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import ts from "typescript";
import {
  cachedMessagesSignature,
  createMessagesSignatureCache,
  detailBannersKey,
  messagesSignature,
  shouldRunLiveTicker,
  threadPatchIsVisible,
  threadRowDigest,
  type MessageLike,
  type ThreadLike,
} from "../gui/memo-keys.ts";
import { mergeStreamingAfterReload } from "../gui/streaming-merge.ts";
import {
  applySessionLifecycleToTimeline,
  applyStepEventToTimeline,
  classifySessionLifecycleEvent,
  classifyStepEvent,
  timelineChanged,
  type TimelineStateLike,
} from "../gui/timeline-diff.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const guiDir = path.join(repoRoot, "gui");
const readGui = (name: string): string =>
  fs.readFileSync(path.join(guiDir, name), "utf8").replaceAll("\r\n", "\n");

function loadGuiModule(
  relName: string,
  cache = new Map<string, Record<string, unknown>>(),
): Record<string, unknown> {
  const fullPath = path.join(guiDir, relName.endsWith(".ts") ? relName : `${relName}.ts`);
  const cached = cache.get(fullPath);
  if (cached) return cached;
  const source = fs.readFileSync(fullPath, "utf8");
  const transpiled = ts.transpileModule(source, {
    fileName: fullPath,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2021,
      esModuleInterop: true,
    },
  });
  const mod: { exports: Record<string, unknown> } = { exports: {} };
  cache.set(fullPath, mod.exports);
  const localRequire = (specifier: string): unknown => {
    if (specifier.startsWith(".")) {
      const target = path.resolve(path.dirname(fullPath), specifier);
      return loadGuiModule(path.relative(guiDir, target), cache);
    }
    throw new Error(`Unexpected external import in GUI module ${relName}: ${specifier}`);
  };
  const fn = vm.runInThisContext(
    `(function (exports, require, module) { ${transpiled.outputText}\n})`,
    { filename: fullPath },
  );
  if (typeof fn === "function") {
    fn(mod.exports, localRequire, mod);
  }
  cache.set(fullPath, mod.exports);
  return mod.exports;
}

function getExportedFn(
  mod: Record<string, unknown>,
  name: string,
): (...args: unknown[]) => unknown {
  const value = mod[name];
  if (typeof value !== "function") {
    throw new Error(`Expected exported function ${name}`);
  }
  return (...args: unknown[]) => Reflect.apply(value, undefined, args);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

const parsersThreadsMod = loadGuiModule("parsers-threads.ts");
const parseThreadRecord = getExportedFn(parsersThreadsMod, "parseThreadRecord");
const mergeThreadFromPayload = getExportedFn(parsersThreadsMod, "mergeThreadFromPayload");

function makeTimelineState(overrides: Partial<TimelineStateLike> = {}): TimelineStateLike {
  return {
    loading: false,
    loaded: true,
    error: null,
    sessionMissing: false,
    messages: [{ id: "m1", role: "user", text: "Fix bug", tools: [], createdAt: 100 }],
    todos: [],
    activeStep: { label: "Running tests", tool: "shell", startedAt: 100 },
    pendingPermissions: [],
    pendingForms: [],
    model: "google-ai-plan/gemini-helium",
    updatedAt: 1000,
    streamingText: "",
    ...overrides,
  };
}

function makeThreadLike(overrides: Partial<ThreadLike> = {}): ThreadLike {
  return {
    id: "thr_1",
    sessionID: "ses_1",
    status: "waiting_on_you",
    title: "Form test",
    subtitle: "Esperando respuesta",
    updatedAt: 60_000,
    ...overrides,
  };
}

// ---------- 1. Real host step/turn lifecycle events & non-working reload ----------

test("v0.12.1-d step/turn events: real host names and two consecutive turns reset tool label and timer", () => {
  assert.equal(classifyStepEvent("session.step.started"), "start");
  assert.equal(classifyStepEvent("session.step.streamed"), "other");
  assert.equal(classifyStepEvent("session.step.first-token"), "other");
  assert.equal(classifyStepEvent("session.step.ended"), "end");
  assert.equal(classifyStepEvent("session.step.failed"), "end");
  for (const alias of [
    "session.step.finish",
    "session.step.finished",
    "session.step.done",
    "session.step.completed",
    "session.step.end",
    "session.step.stop",
  ]) {
    assert.equal(classifyStepEvent(alias), "end", `expected end for alias ${alias}`);
  }

  assert.equal(classifySessionLifecycleEvent("session.execution.started"), "turn_start");
  assert.equal(classifySessionLifecycleEvent("session.idle"), "turn_end");
  assert.equal(classifySessionLifecycleEvent("session.execution.succeeded"), "turn_end");
  assert.equal(classifySessionLifecycleEvent("session.execution.failed"), "turn_end");
  assert.equal(classifySessionLifecycleEvent("session.execution.interrupted"), "turn_end");
  assert.equal(classifySessionLifecycleEvent("session.updated"), "other");

  // Turn 1
  let timeline = makeTimelineState({
    streamingText: "",
    activeToolLabel: undefined,
    streamingStartedAt: undefined,
  });
  timeline = applySessionLifecycleToTimeline(timeline, "session.execution.started").next;
  assert.equal(timeline.activeToolLabel, undefined);
  assert.equal(timeline.streamingStartedAt, undefined);

  timeline = applyStepEventToTimeline(timeline, {
    eventType: "session.step.started",
    toolName: "shell",
    tool: "shell",
    nowMs: 1000,
  });
  assert.equal(timeline.activeToolLabel, "shell");
  assert.equal(timeline.streamingStartedAt, 1000);

  timeline = { ...timeline, streamingText: "Respuesta 1" };

  // session.step.ended clears activeToolLabel while keeping timer and streamed text.
  timeline = applyStepEventToTimeline(timeline, {
    eventType: "session.step.ended",
    nowMs: 1500,
  });
  assert.equal(timeline.activeToolLabel, undefined);
  assert.equal(timeline.streamingStartedAt, 1000);
  assert.equal(timeline.streamingText, "Respuesta 1");

  // Second step fails -> clears activeToolLabel too.
  timeline = applyStepEventToTimeline(timeline, {
    eventType: "session.step.started",
    toolName: "read",
    tool: "read",
    nowMs: 1800,
  });
  assert.equal(timeline.activeToolLabel, "read");
  timeline = applyStepEventToTimeline(timeline, {
    eventType: "session.step.failed",
    nowMs: 2000,
  });
  assert.equal(timeline.activeToolLabel, undefined);
  assert.equal(timeline.streamingStartedAt, 1000);

  // Turn 1 end clears activeToolLabel and streamingStartedAt, keeps streamingText until reload.
  const turn1End = applySessionLifecycleToTimeline(timeline, "session.execution.succeeded");
  assert.equal(turn1End.cleared, true);
  assert.equal(turn1End.next.activeToolLabel, undefined);
  assert.equal(turn1End.next.streamingStartedAt, undefined);
  assert.equal(turn1End.next.streamingText, "Respuesta 1");

  // v0.13.0 mergeStreamingAfterReload clears text once response already contains it.
  const turn1FinalMessages = [
    ...timeline.messages,
    { id: "m2", role: "assistant", text: "Respuesta 1", tools: ["shell"], createdAt: 2100 },
  ];
  assert.equal(
    mergeStreamingAfterReload("Respuesta 1", turn1End.next.streamingText ?? "", turn1FinalMessages),
    "",
  );
  timeline = { ...turn1End.next, messages: turn1FinalMessages, streamingText: "" };

  // Turn 2 starts fresh: new streamingStartedAt (5000), not turn 1's (1000).
  timeline = applySessionLifecycleToTimeline(
    { ...timeline, activeToolLabel: "stale", streamingStartedAt: 1000 },
    "session.execution.started",
  ).next;
  assert.equal(timeline.activeToolLabel, undefined);
  assert.equal(timeline.streamingStartedAt, undefined);

  timeline = applyStepEventToTimeline(timeline, {
    eventType: "session.step.started",
    toolName: "edit",
    tool: "edit",
    nowMs: 5000,
  });
  assert.equal(timeline.activeToolLabel, "edit");
  assert.equal(timeline.streamingStartedAt, 5000);

  for (const endEvent of ["session.idle", "session.execution.failed", "session.execution.interrupted"]) {
    const ended = applySessionLifecycleToTimeline(
      { ...timeline, streamingText: "En curso" },
      endEvent,
    );
    assert.equal(ended.cleared, true, endEvent);
    assert.equal(ended.next.activeToolLabel, undefined, endEvent);
    assert.equal(ended.next.streamingStartedAt, undefined, endEvent);
    assert.equal(ended.next.streamingText, "En curso", endEvent);
  }
});

test("v0.12.1-d timelineChanged: ignoreStreaming skips identical silent polls but repaints stale cleanup", () => {
  const current = makeTimelineState({
    streamingText: "Hello world!",
    activeToolLabel: "shell",
    streamingStartedAt: 1000,
  });
  const nextSamePayload = makeTimelineState({
    streamingText: "",
    updatedAt: 1500,
  });

  assert.equal(timelineChanged(current, nextSamePayload), true);
  assert.equal(timelineChanged(current, nextSamePayload, { ignoreStreaming: true }), false);
  assert.equal(timelineChanged(current, nextSamePayload, { ignoreStreaming: false }), true);

  const nextWithMsg = makeTimelineState({
    messages: [
      ...current.messages,
      { id: "m2", role: "assistant", text: "Done", tools: [], createdAt: 200 },
    ],
  });
  assert.equal(timelineChanged(current, nextWithMsg, { ignoreStreaming: true }), true);

  const eventsSrc = readGui("init-events.ts");
  assert.ok(eventsSrc.includes("classifyStepEvent(event.type)"));
  assert.ok(eventsSrc.includes("applyStepEventToTimeline(existing,"));
  assert.ok(eventsSrc.includes("applySessionLifecycleToTimeline(existing, event.type)"));

  const bridgeSrc = readGui("rpc-bridge.ts");
  assert.ok(bridgeSrc.includes("mergeStreamingAfterReload("));
  assert.ok(bridgeSrc.includes("isWorking === false"));
  assert.ok(bridgeSrc.includes("timelineChanged(current, nextTimeline, { ignoreStreaming: isWorking !== false })"));
});

// ---------- 2. Mission Control refresh on incremental patches ----------

test("v0.12.1-d H10: Mission Control refreshes throttled on incremental patches when loaded", () => {
  const eventsSrc = readGui("init-events.ts");
  const patchIdx = eventsSrc.indexOf("if (applyIncrementalThreadPatch(");
  assert.ok(patchIdx > 0);
  const patchBlock = eventsSrc.slice(patchIdx, patchIdx + 180);
  assert.ok(patchBlock.includes("scheduleMissionControlRefresh();"));
  assert.ok(eventsSrc.includes("if (state.missionControlOverview === null) return;"));
  assert.ok(eventsSrc.includes("missionControlDebounceTask.cancel()"));
});

// ---------- 3. Quota countdown in detailBannersKey & live ticker ----------

test("v0.12.1-d H10: detailBannersKey ticks during active rate-limit and settles on expiry", () => {
  const base = {
    threadId: "thr_1",
    sessionId: "ses_1",
    status: "waiting_on_you",
    waitingReason: "",
    collisionsDigest: "0",
    rateLimitedUntil: 50_000,
    snoozedUntil: 0,
    snoozeNote: "",
    queuedLabel: "",
    todosDigest: "0",
    permissionsCount: 0,
    formsCount: 0,
    actionBusy: "00000",
  };

  const t0 = detailBannersKey({ ...base, liveElapsedTick: 0, nowMs: 10_000 });
  const t1 = detailBannersKey({ ...base, liveElapsedTick: 1, nowMs: 11_000 });
  const expiredAt50 = detailBannersKey({ ...base, liveElapsedTick: 40, nowMs: 50_000 });
  const expiredAt55 = detailBannersKey({ ...base, liveElapsedTick: 45, nowMs: 55_000 });

  assert.notEqual(t0, t1, "countdown must advance every second while rate limit is active");
  assert.notEqual(t1, expiredAt50, "banner key must change when rate limit expires");
  assert.equal(expiredAt50, expiredAt55, "expired banner key must stay stable after disappearing");

  assert.equal(
    detailBannersKey({ ...base, rateLimitedUntil: 0, liveElapsedTick: 0, nowMs: 10_000 }),
    detailBannersKey({ ...base, rateLimitedUntil: 0, liveElapsedTick: 99, nowMs: 99_000 }),
  );

  assert.equal(shouldRunLiveTicker("working", undefined, 10_000), true);
  assert.equal(shouldRunLiveTicker("waiting_on_you", 50_000, 10_000), true);
  assert.equal(shouldRunLiveTicker("waiting_on_you", 50_000, 50_000), false);
  assert.equal(shouldRunLiveTicker("idle", 0, 10_000), false);

  const patchesSrc = readGui("snapshot-patches.ts");
  assert.ok(patchesSrc.includes("shouldRunLiveTicker(activeThread.status, activeThread.rateLimitedUntil"));
  const zonesSrc = readGui("thread-detail-zones.ts");
  assert.ok(zonesSrc.includes("ctx.nowMs ?? Date.now()"));
});

// ---------- 4. pendingForms & pendingForm in threadRowDigest ----------

test("v0.12.1-d H10: pendingForms and pendingForm enter threadRowDigest and threadPatchIsVisible", () => {
  const withoutForm = makeThreadLike();
  const withForms = makeThreadLike({
    pendingForms: [{ formID: "frm_1", title: "Pick option", options: ["A", "B"] }],
  });
  const withForm = makeThreadLike({
    pendingForm: { formID: "frm_2", title: "Single form" },
  });

  assert.notEqual(threadRowDigest(withoutForm), threadRowDigest(withForms));
  assert.notEqual(threadRowDigest(withoutForm), threadRowDigest(withForm));
  assert.equal(threadPatchIsVisible(withoutForm, withForms), true);
  assert.equal(threadPatchIsVisible(withoutForm, withForm), true);
  assert.equal(threadPatchIsVisible(withForms, { ...withForms, pendingForms: [] }), true);
});

// ---------- 5. messagesSignature cache ----------

test("v0.12.1-d H10: createMessagesSignatureCache avoids rehashing unchanged message arrays", () => {
  let computeCalls = 0;
  const cache = createMessagesSignatureCache((msgs) => {
    computeCalls += 1;
    return messagesSignature(msgs);
  }, 2);

  const msgs: MessageLike[] = [
    { id: "m1", role: "user", text: "hola", tools: [], createdAt: 1000 },
    { id: "m2", role: "assistant", text: "respuesta", tools: ["shell"], createdAt: 2000 },
  ];

  const first = cache.get("thr_1", msgs);
  assert.equal(computeCalls, 1);

  for (let i = 0; i < 30; i += 1) {
    assert.equal(cache.get("thr_1", msgs), first);
  }
  assert.equal(computeCalls, 1, "unchanged array reference must hit cache");

  const nextMsgs = [...msgs, { id: "m3", role: "assistant", text: "fin", tools: [], createdAt: 3000 }];
  const second = cache.get("thr_1", nextMsgs);
  assert.notEqual(second, first);
  assert.equal(computeCalls, 2);

  nextMsgs.push({ id: "m4", role: "user", text: "otro", tools: [], createdAt: 4000 });
  const third = cache.get("thr_1", nextMsgs);
  assert.notEqual(third, second);
  assert.equal(computeCalls, 3);

  cache.get("thr_2", msgs);
  cache.get("thr_3", msgs);
  assert.equal(computeCalls, 5);
  cache.get("thr_1", nextMsgs);
  assert.equal(computeCalls, 6, "oldest entry should have been evicted");

  assert.equal(cachedMessagesSignature("thr_detail_test", msgs), messagesSignature(msgs));
  const detailSrc = readGui("thread-detail.ts");
  assert.ok(detailSrc.includes("cachedMessagesSignature(thread.id, timeline.messages)"));
  assert.ok(detailSrc.includes("liveElapsedTick,"));
  assert.ok(detailSrc.includes("nowMs,"));
});

// ---------- 6. lastError field parity in ThreadRecord parser ----------

test("v0.12.1-d 07-H3: parseThreadRecord and mergeThreadFromPayload preserve and clear lastError", () => {
  const parsed = parseThreadRecord({
    id: "thr_err",
    projectID: "proj_1",
    sessionID: "ses_1",
    title: "Fallo",
    goal: "Fix",
    status: "waiting_on_you",
    subtitle: "Error en la ejecución",
    directory: "C:/repo",
    lastError: "Exit code 1",
    createdAt: 100,
    updatedAt: 200,
  });
  assert.ok(isPlainObject(parsed));
  assert.equal(parsed.lastError, "Exit code 1");

  const withoutError = parseThreadRecord({
    id: "thr_ok",
    projectID: "proj_1",
    status: "idle",
  });
  assert.ok(isPlainObject(withoutError));
  assert.equal(withoutError.lastError, undefined);

  const kept = mergeThreadFromPayload(parsed, { subtitle: "Nuevo subtítulo" });
  assert.ok(isPlainObject(kept));
  assert.equal(kept.lastError, "Exit code 1");

  const clearedNull = mergeThreadFromPayload(parsed, { lastError: null });
  assert.ok(isPlainObject(clearedNull));
  assert.equal(clearedNull.lastError, undefined);

  const resumed = mergeThreadFromPayload(parsed, { status: "working" });
  assert.ok(isPlainObject(resumed));
  assert.equal(resumed.lastError, undefined);
  const resolved = mergeThreadFromPayload(parsed, { status: "resolved" });
  assert.ok(isPlainObject(resolved));
  assert.equal(resolved.lastError, undefined);

  const replaced = mergeThreadFromPayload(parsed, { lastError: "Timeout" });
  assert.ok(isPlainObject(replaced));
  assert.equal(replaced.lastError, "Timeout");
});
