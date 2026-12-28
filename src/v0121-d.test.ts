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
import {
  createRefreshGate,
  decideRefreshCompletion,
  shouldRefreshMissionControlOnPatch,
} from "../gui/refresh-gate.ts";
import {
  applySessionLifecycleToTimeline,
  applyStepEventToTimeline,
  classifySessionLifecycleEvent,
  classifyStepEvent,
  mergeTimelineStreamState,
  timelineChanged,
  type TimelineStateLike,
} from "../gui/timeline-diff.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const guiDir = path.join(repoRoot, "gui");
const readGui = (name: string): string => fs.readFileSync(path.join(guiDir, name), "utf8");

function loadGuiModule(relName: string, cache = new Map<string, Record<string, unknown>>()): Record<string, unknown> {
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

function getExportedFn(mod: Record<string, unknown>, name: string): (...args: unknown[]) => unknown {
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
const parsersProjectsMod = loadGuiModule("parsers-projects.ts");
const parseThreadRecord = getExportedFn(parsersThreadsMod, "parseThreadRecord");
const mergeThreadFromPayload = getExportedFn(parsersThreadsMod, "mergeThreadFromPayload");
const parseVerifyCommandPendingConfirmation = getExportedFn(
  parsersProjectsMod,
  "parseVerifyCommandPendingConfirmation",
);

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

// ---------- 1. refreshAll deadlock on transient failure with coalesced request ----------

test("v0.12.1-d H1: decideRefreshCompletion runs coalesced nextRun and clears stuck loading", () => {
  const gate = createRefreshGate();
  const t1 = gate.begin({ sessionId: "ses_1" });
  assert.equal(t1, 1);

  // Coalesce a second request while ses_1 is in flight.
  assert.equal(gate.begin({ sessionId: "ses_2" }), null);

  // Transient failure on run 1 must still consume nextRun and cancel stale retry.
  const nextRun = gate.finish(t1);
  const withNext = decideRefreshCompletion(nextRun, true);
  assert.ok(withNext.startNextRun !== null);
  assert.equal(withNext.startNextRun?.token, 2);
  assert.deepEqual(withNext.startNextRun?.request, { sessionId: "ses_2" });
  assert.equal(withNext.loading, true);
  assert.equal(withNext.flushDeferred, false);
  assert.equal(withNext.cancelRetry, true);

  // Finishing run 2 cleanly releases the gate and clears loading.
  const doneRun = gate.finish(withNext.startNextRun.token);
  const afterDone = decideRefreshCompletion(doneRun, false);
  assert.equal(afterDone.startNextRun, null);
  assert.equal(afterDone.loading, false);
  assert.equal(afterDone.flushDeferred, true);
  assert.equal(afterDone.cancelRetry, false);
  assert.equal(gate.isInFlight(), false);

  // Subsequent manual refresh is no longer deadlocked.
  const t3 = gate.begin({ sessionId: "ses_3" });
  assert.equal(t3, 3);
  const transientNoPending = decideRefreshCompletion(gate.finish(t3), true);
  assert.equal(transientNoPending.startNextRun, null);
  assert.equal(transientNoPending.loading, false, "loading must not stay stuck while waiting for retry");
  assert.equal(transientNoPending.flushDeferred, false);
  assert.equal(transientNoPending.cancelRetry, false);
  assert.equal(gate.isInFlight(), false);
});

test("v0.12.1-d H1: mergeRequest does not drag retryAttempt onto a clean manual refresh", () => {
  const gate = createRefreshGate();
  const t1 = gate.begin({ sessionId: "ses_1" });
  assert.notEqual(t1, null);
  assert.equal(gate.begin({ sessionId: "ses_1", retryAttempt: 1 }), null);
  assert.deepEqual(gate.pendingRequest(), { sessionId: "ses_1", retryAttempt: 1 });

  // Clean manual refresh (retryAttempt undefined) clears the stale retryAttempt.
  assert.equal(gate.begin({ sessionId: "ses_3" }), null);
  assert.deepEqual(gate.pendingRequest(), { sessionId: "ses_3" });
  gate.finish(Number(t1));

  // Coalescing a retry onto a session-only pending request still preserves retryAttempt.
  const gate2 = createRefreshGate();
  const g1 = gate2.begin({ sessionId: "s1" });
  assert.equal(gate2.begin({ sessionId: "s2" }), null);
  assert.equal(gate2.begin({ retryAttempt: 1 }), null);
  assert.deepEqual(gate2.pendingRequest(), { sessionId: "s2", retryAttempt: 1 });
  gate2.finish(Number(g1));
});

test("v0.12.1-d H1 wiring: rpc-bridge uses decideRefreshCompletion and always executes nextRun", () => {
  const bridgeSrc = readGui("rpc-bridge.ts");
  assert.ok(bridgeSrc.includes("decideRefreshCompletion(nextRun, scheduledTransientRetry)"));
  assert.ok(!bridgeSrc.includes("if (scheduledTransientRetry) {\n          refreshGate.finish(token);\n          return;"));
  assert.ok(!bridgeSrc.includes("if (scheduledTransientRetry) {\r\n          refreshGate.finish(token);\r\n          return;"));
  assert.ok(bridgeSrc.includes("state.loading = completion.loading;"));
  assert.ok(bridgeSrc.includes("if (completion.startNextRun) runRefresh(completion.startNextRun);"));
});

// ---------- 2. startTimelineLoad preserves streaming deltas without duplication ----------

test("v0.12.1-d H7: mergeTimelineStreamState preserves in-flight stream fields when messages did not advance", () => {
  const startMessages = [{ id: "m1", role: "user", text: "Fix bug", tools: [], createdAt: 100 }];
  const current = makeTimelineState({
    messages: startMessages,
    streamingText: "Hello world!",
    activeToolLabel: "shell",
    streamingStartedAt: 1000,
  });

  const merged = mergeTimelineStreamState({
    startMessages,
    startStreamingText: "Hello",
    current,
    nextMessages: [{ id: "m1", role: "user", text: "Fix bug", tools: [], createdAt: 100 }],
  });

  assert.equal(merged.streamingText, "Hello world!");
  assert.equal(merged.activeToolLabel, "shell");
  assert.equal(merged.streamingStartedAt, 1000);

  // If step finished during flight, activeToolLabel stays undefined.
  const afterStepEnd = mergeTimelineStreamState({
    startMessages,
    startStreamingText: "Hello",
    current: makeTimelineState({
      messages: startMessages,
      streamingText: "Hello world!",
      activeToolLabel: undefined,
      streamingStartedAt: 1000,
    }),
    nextMessages: [{ id: "m1", role: "user", text: "Fix bug", tools: [], createdAt: 100 }],
  });
  assert.equal(afterStepEnd.activeToolLabel, undefined);
  assert.equal(afterStepEnd.streamingStartedAt, 1000);
});

test("v0.12.1-d H7: mergeTimelineStreamState avoids duplicating finalized assistant text", () => {
  const startMessages = [{ id: "m1", role: "user", text: "Fix bug", tools: [], createdAt: 100 }];
  const current = makeTimelineState({
    messages: startMessages,
    streamingText: "Hello world!",
    activeToolLabel: "shell",
    streamingStartedAt: 1000,
  });

  // Exact final message arrived -> streamingText clears to "".
  const exactFinal = mergeTimelineStreamState({
    startMessages,
    startStreamingText: "Hello world!",
    current,
    nextMessages: [
      ...startMessages,
      { id: "m2", role: "assistant", text: "Hello world!", tools: [], createdAt: 200 },
    ],
  });
  assert.equal(exactFinal.streamingText, "");

  // Final message covers prefix only -> keep only the unconfirmed suffix.
  const prefixFinal = mergeTimelineStreamState({
    startMessages,
    startStreamingText: "Hello",
    current,
    nextMessages: [
      ...startMessages,
      { id: "m2", role: "assistant", text: "Hello", tools: [], createdAt: 200 },
    ],
  });
  assert.equal(prefixFinal.streamingText, " world!");

  // Delta started for a NEW turn while RPC returned the previous completed message.
  const newTurnDelta = mergeTimelineStreamState({
    startMessages,
    startStreamingText: "",
    current: makeTimelineState({
      messages: startMessages,
      streamingText: "New reply in flight",
    }),
    nextMessages: [
      ...startMessages,
      { id: "m2", role: "assistant", text: "Previous completed reply", tools: [], createdAt: 200 },
    ],
  });
  assert.equal(newTurnDelta.streamingText, "New reply in flight");

  // No delta during flight and assistant message advanced to different final text -> clear stale stream.
  const staleCleared = mergeTimelineStreamState({
    startMessages,
    startStreamingText: "Draft text",
    current: makeTimelineState({
      messages: startMessages,
      streamingText: "Draft text",
    }),
    nextMessages: [
      ...startMessages,
      { id: "m2", role: "assistant", text: "Reformatted final text", tools: [], createdAt: 200 },
    ],
  });
  assert.equal(staleCleared.streamingText, "");
});

test("v0.12.1-d H7: timelineChanged with ignoreStreaming skips identical silent polls", () => {
  const current = makeTimelineState({
    streamingText: "Hello world!",
    activeToolLabel: "shell",
    streamingStartedAt: 1000,
  });
  const nextSamePayload = makeTimelineState({
    streamingText: "",
    updatedAt: 1500,
  });

  // Default behavior still flags streaming diffs.
  assert.equal(timelineChanged(current, nextSamePayload), true);
  // Silent poll diff ignores streaming-only fields.
  assert.equal(timelineChanged(current, nextSamePayload, { ignoreStreaming: true }), false);
  // Real message changes still trigger a repaint even with ignoreStreaming.
  const nextWithMsg = makeTimelineState({
    messages: [
      ...current.messages,
      { id: "m2", role: "assistant", text: "Done", tools: [], createdAt: 200 },
    ],
  });
  assert.equal(timelineChanged(current, nextWithMsg, { ignoreStreaming: true }), true);

  const bridgeSrc = readGui("rpc-bridge.ts");
  assert.ok(bridgeSrc.includes("mergeTimelineStreamState({"));
  assert.ok(bridgeSrc.includes("timelineChanged(current, nextTimeline, { ignoreStreaming: isWorking !== false })"));
  assert.ok(bridgeSrc.includes("isWorking,"));
});

test("v0.12.1-d step/turn events: real host names and two consecutive turns reset tool label and timer", () => {
  // Real host names from @opencode/client types.d.ts
  assert.equal(classifyStepEvent("session.step.started"), "start");
  assert.equal(classifyStepEvent("session.step.streamed"), "other");
  assert.equal(classifyStepEvent("session.step.first-token"), "other");
  assert.equal(classifyStepEvent("session.step.ended"), "end");
  assert.equal(classifyStepEvent("session.step.failed"), "end");
  // Existing aliases stay recognized.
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
  let timeline = makeTimelineState({ streamingText: "", activeToolLabel: undefined, streamingStartedAt: undefined });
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

  // Delta arrives during turn 1.
  timeline = { ...timeline, streamingText: "Respuesta 1" };

  // session.step.ended clears activeToolLabel while keeping timer and stream text.
  timeline = applyStepEventToTimeline(timeline, {
    eventType: "session.step.ended",
    nowMs: 1500,
  });
  assert.equal(timeline.activeToolLabel, undefined);
  assert.equal(timeline.streamingStartedAt, 1000);
  assert.equal(timeline.streamingText, "Respuesta 1");

  // Second step in turn 1 fails -> clears activeToolLabel too.
  timeline = applyStepEventToTimeline(timeline, {
    eventType: "session.step.started",
    toolName: "read",
    tool: "read",
    nowMs: 1800,
  });
  assert.equal(timeline.activeToolLabel, "read");
  assert.equal(timeline.streamingStartedAt, 1000);
  timeline = applyStepEventToTimeline(timeline, {
    eventType: "session.step.failed",
    nowMs: 2000,
  });
  assert.equal(timeline.activeToolLabel, undefined);
  assert.equal(timeline.streamingStartedAt, 1000);

  // End of turn 1 clears activeToolLabel and streamingStartedAt, keeps streamingText until reload.
  const turn1End = applySessionLifecycleToTimeline(timeline, "session.execution.succeeded");
  assert.equal(turn1End.cleared, true);
  assert.equal(turn1End.next.activeToolLabel, undefined);
  assert.equal(turn1End.next.streamingStartedAt, undefined);
  assert.equal(turn1End.next.streamingText, "Respuesta 1");

  // Reload confirms turn 1 final message with isWorking=false -> no duplication, clean stream state.
  const turn1FinalMessages = [
    ...timeline.messages,
    { id: "m2", role: "assistant", text: "Respuesta 1", tools: ["shell"], createdAt: 2100 },
  ];
  const afterTurn1Reload = mergeTimelineStreamState({
    startMessages: timeline.messages,
    startStreamingText: "Respuesta 1",
    current: turn1End.next,
    nextMessages: turn1FinalMessages,
    isWorking: false,
  });
  assert.equal(afterTurn1Reload.streamingText, "");
  assert.equal(afterTurn1Reload.activeToolLabel, undefined);
  assert.equal(afterTurn1Reload.streamingStartedAt, undefined);
  timeline = { ...turn1End.next, messages: turn1FinalMessages, ...afterTurn1Reload };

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

  // All turn-end events (idle, failed, interrupted) clear both fields without dropping streamingText.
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

  // Background thread finished while viewing another thread: reload with isWorking=false clears all stale state.
  const staleBackground = makeTimelineState({
    streamingText: "Texto pendiente",
    activeToolLabel: "shell",
    streamingStartedAt: 1000,
  });
  const bgReload = mergeTimelineStreamState({
    startMessages: staleBackground.messages,
    startStreamingText: "Texto pendiente",
    current: staleBackground,
    nextMessages: staleBackground.messages,
    isWorking: false,
  });
  assert.equal(bgReload.streamingText, "");
  assert.equal(bgReload.activeToolLabel, undefined);
  assert.equal(bgReload.streamingStartedAt, undefined);
  assert.equal(
    timelineChanged(staleBackground, { ...staleBackground, ...bgReload }, { ignoreStreaming: false }),
    true,
    "non-working reload must repaint to remove stale tool label and timer",
  );

  const eventsSrc = readGui("init-events.ts");
  assert.ok(eventsSrc.includes("classifyStepEvent(event.type)"));
  assert.ok(eventsSrc.includes("applyStepEventToTimeline(existing,"));
  assert.ok(eventsSrc.includes("applySessionLifecycleToTimeline(existing, event.type)"));
});

// ---------- 3. Mission Control, rate-limit countdown, pendingForms digest, messagesSignature cache ----------

test("v0.12.1-d H10: Mission Control refreshes on incremental patches only when loaded", () => {
  assert.equal(shouldRefreshMissionControlOnPatch(true), true);
  assert.equal(shouldRefreshMissionControlOnPatch(false), false);

  const eventsSrc = readGui("init-events.ts");
  const patchIdx = eventsSrc.indexOf("if (applyIncrementalThreadPatch(");
  assert.ok(patchIdx > 0);
  const patchBlock = eventsSrc.slice(patchIdx, patchIdx + 180);
  assert.ok(patchBlock.includes("scheduleMissionControlRefresh();"));
  assert.ok(eventsSrc.includes("shouldRefreshMissionControlOnPatch(state.missionControlOverview !== null)"));
  assert.ok(eventsSrc.includes("missionControlDebounceTask.cancel()"));
});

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

  // Threads without rate limit never invalidate banners on tick changes.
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

  // New array ref recomputes.
  const nextMsgs = [...msgs, { id: "m3", role: "assistant", text: "fin", tools: [], createdAt: 3000 }];
  const second = cache.get("thr_1", nextMsgs);
  assert.notEqual(second, first);
  assert.equal(computeCalls, 2);

  // In-place push invalidates cache via length/lastId check.
  nextMsgs.push({ id: "m4", role: "user", text: "otro", tools: [], createdAt: 4000 });
  const third = cache.get("thr_1", nextMsgs);
  assert.notEqual(third, second);
  assert.equal(computeCalls, 3);

  // Eviction keeps cache bounded at maxEntries=2.
  cache.get("thr_2", msgs);
  cache.get("thr_3", msgs);
  assert.equal(computeCalls, 5);
  cache.get("thr_1", nextMsgs);
  assert.equal(computeCalls, 6, "oldest entry should have been evicted");

  // Exported default helper works and thread-detail uses it.
  assert.equal(cachedMessagesSignature("thr_detail_test", msgs), messagesSignature(msgs));
  const detailSrc = readGui("thread-detail.ts");
  assert.ok(detailSrc.includes("cachedMessagesSignature(thread.id, timeline.messages)"));
  assert.ok(detailSrc.includes("liveElapsedTick,"));
  assert.ok(detailSrc.includes("nowMs,"));
});

// ---------- 4. Lost fields (lastError, verifyCommandPendingConfirmation) and Settings UI ----------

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

  // Partial patch keeps lastError on waiting_on_you.
  const kept = mergeThreadFromPayload(parsed, { subtitle: "Nuevo subtítulo" });
  assert.ok(isPlainObject(kept));
  assert.equal(kept.lastError, "Exit code 1");

  // Explicit null clears lastError.
  const clearedNull = mergeThreadFromPayload(parsed, { lastError: null });
  assert.ok(isPlainObject(clearedNull));
  assert.equal(clearedNull.lastError, undefined);

  // Transition to working or resolved clears stale lastError.
  const resumed = mergeThreadFromPayload(parsed, { status: "working" });
  assert.ok(isPlainObject(resumed));
  assert.equal(resumed.lastError, undefined);
  const resolved = mergeThreadFromPayload(parsed, { status: "resolved" });
  assert.ok(isPlainObject(resolved));
  assert.equal(resolved.lastError, undefined);

  // New lastError value replaces previous value.
  const replaced = mergeThreadFromPayload(parsed, { lastError: "Timeout" });
  assert.ok(isPlainObject(replaced));
  assert.equal(replaced.lastError, "Timeout");
});

test("v0.12.1-d 06-H1/07-H3: parseVerifyCommandPendingConfirmation handles all states", () => {
  assert.equal(
    parseVerifyCommandPendingConfirmation({
      verifyCommand: "pnpm run check",
      verifyCommandPendingConfirmation: true,
    }),
    true,
  );
  assert.equal(
    parseVerifyCommandPendingConfirmation({
      verifyCommand: "pnpm run check",
      verifyCommandPendingConfirmation: false,
    }),
    false,
  );
  assert.equal(
    parseVerifyCommandPendingConfirmation({
      verifyCommand: "pnpm run check",
    }),
    false,
  );
  assert.equal(
    parseVerifyCommandPendingConfirmation({
      verifyCommand: "   ",
      verifyCommandPendingConfirmation: true,
    }),
    false,
  );
  assert.equal(parseVerifyCommandPendingConfirmation(null), false);
  assert.equal(parseVerifyCommandPendingConfirmation(undefined), false);
});

test("v0.12.1-d 06-H1 wiring: Settings extracts usage section and calls confirmVerifyCommand", () => {
  const settingsSrc = readGui("settings.ts");
  const settingsUsageSrc = readGui("settings-usage.ts");
  const settingsActionsSrc = readGui("rpc-actions-settings.ts");
  const initSrc = readGui("init.ts");
  const typesSrc = readGui("types.ts");

  assert.ok(settingsSrc.includes("renderSettingsUsageSection("));
  assert.ok(settingsUsageSrc.includes("export function renderSettingsUsageSection("));
  assert.ok(settingsSrc.includes("parseVerifyCommandPendingConfirmation("));
  assert.ok(settingsSrc.includes("Pendiente de confirmación"));
  assert.ok(settingsSrc.includes("Confirmar comando"));
  assert.ok(settingsSrc.includes("app.handleConfirmVerifyCommand?.(snap.project.id)"));
  assert.ok(settingsSrc.includes("verifyPendingMemo"));
  assert.ok(settingsSrc.includes("confirmingVerifyMemo"));

  assert.ok(settingsActionsSrc.includes('"confirmVerifyCommand"'));
  assert.ok(settingsActionsSrc.includes("handleConfirmVerifyCommand"));
  assert.ok(settingsActionsSrc.includes("isConfirmingVerifyCommand"));
  assert.ok(initSrc.includes("handleConfirmVerifyCommand: rpc.handleConfirmVerifyCommand"));
  assert.ok(initSrc.includes("isConfirmingVerifyCommand: rpc.isConfirmingVerifyCommand"));
  assert.ok(typesSrc.includes("lastError?: string;"));
  assert.ok(typesSrc.includes("verifyCommandPendingConfirmation?: boolean;"));
});
