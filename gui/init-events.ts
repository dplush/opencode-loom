import { emptyTimelineState } from "./format";
import { extractEventSessionId, getNumber, getProp, getString } from "./parsers-common";
import { refreshPlanForEvents, shouldRefreshMissionControlOnPatch } from "./refresh-gate";
import type { GuiMaps, GuiMutableState } from "./rpc-bridge";
import { createStreamCoalescer } from "./stream-buffer";
import {
  applySessionLifecycleToTimeline,
  applyStepEventToTimeline,
  classifyStepEvent,
} from "./timeline-diff";
import type { ThreadRecord } from "./types";

const RPC_PROJECTS_DEBOUNCE_SEC = 0.15;
const STREAM_FLUSH_INTERVAL_SEC = 0.033;

export interface InitEventsDeps {
  App: AppService;
  Server: ServerService;
  Sessions: SessionsService;
  state: GuiMutableState;
  maps: GuiMaps;
  refreshAll: () => void;
  refreshProject: (projectID: string) => void;
  loadWorkspaceOverview: (silent?: boolean) => void;
  refreshBackgroundProject: (projectID: string) => void;
  scheduleLiveTimelineReload: (threadID: string) => void;
  applyIncrementalThreadPatch: (
    evProjectId: string | undefined,
    evThreadId: string | undefined,
    rawThread: unknown,
  ) => boolean;
  getOpenThreadForActiveProject: () => ThreadRecord | null;
  fireTimeline: () => void;
  fireStreaming: () => void;
  fireLive: () => void;
  onSessionEvent?: (sessionId: string, eventType: string) => void;
}

export function registerInitEvents(deps: InitEventsDeps): { cancelPendingRefresh: () => void } {
  const {
    App,
    Server,
    Sessions,
    state,
    maps,
    applyIncrementalThreadPatch,
    getOpenThreadForActiveProject,
    fireStreaming,
    fireLive,
  } = deps;
  const rpc = {
    refreshAll: deps.refreshAll,
    refreshProject: deps.refreshProject,
    loadWorkspaceOverview: deps.loadWorkspaceOverview,
    refreshBackgroundProject: deps.refreshBackgroundProject,
    scheduleLiveTimelineReload: deps.scheduleLiveTimelineReload,
  };
  const pendingRpcProjectIds = new Set<string>();
  const pendingRpcReasons = new Set<string>();
  let rpcProjectsDebounceTask: TaskHandle | null = null;
  let missionControlDebounceTask: TaskHandle | null = null;

  // Coalesces streaming deltas to one flush per frame (~30 fps) per thread.
  const streamCoalescer = createStreamCoalescer({
    schedule: (callback) => task.delay(STREAM_FLUSH_INTERVAL_SEC, callback),
    onFlush: (threadID, appendedText, startedAt) => {
      const existing = maps.timelinesByThread.get(threadID) ?? emptyTimelineState();
      maps.timelinesByThread.set(threadID, {
        ...existing,
        streamingText: (existing.streamingText ?? "") + appendedText,
        streamingStartedAt: existing.streamingStartedAt ?? startedAt,
      });
      fireStreaming();
    },
  });

  function flushPendingStream(threadID: string): void {
    if (streamCoalescer.hasPending(threadID)) streamCoalescer.flush();
  }

  function scheduleMissionControlRefresh(): void {
    if (!shouldRefreshMissionControlOnPatch(state.missionControlOverview !== null)) return;
    if (missionControlDebounceTask) missionControlDebounceTask.cancel();
    missionControlDebounceTask = task.delay(RPC_PROJECTS_DEBOUNCE_SEC, () => {
      missionControlDebounceTask = null;
      if (shouldRefreshMissionControlOnPatch(state.missionControlOverview !== null)) {
        rpc.loadWorkspaceOverview(true);
      }
    });
  }

  function scheduleRpcRefresh(evProjectId?: string, evReason?: string): void {
    if (evProjectId) pendingRpcProjectIds.add(evProjectId);
    if (evReason) pendingRpcReasons.add(evReason);
    if (rpcProjectsDebounceTask) rpcProjectsDebounceTask.cancel();
    rpcProjectsDebounceTask = task.delay(RPC_PROJECTS_DEBOUNCE_SEC, () => {
      rpcProjectsDebounceTask = null;
      const bgProjectIds = Array.from(pendingRpcProjectIds);
      const reasons = Array.from(pendingRpcReasons);
      pendingRpcProjectIds.clear();
      pendingRpcReasons.clear();
      if (shouldRefreshMissionControlOnPatch(state.missionControlOverview !== null)) {
        if (missionControlDebounceTask) {
          missionControlDebounceTask.cancel();
          missionControlDebounceTask = null;
        }
        rpc.loadWorkspaceOverview(true);
      }
      const knownProjectIds = new Set<string>(maps.snapshotsByProject.keys());
      for (const project of state.projects) knownProjectIds.add(project.id);
      const plan = refreshPlanForEvents(reasons, bgProjectIds, knownProjectIds);
      if (plan.kind === "none") return;
      if (plan.kind === "all") {
        rpc.refreshAll();
        return;
      }
      for (const projectId of plan.projectIds) {
        rpc.refreshProject(projectId);
      }
    });
  }

  // Event wiring
  App.VisibilityChanged.Connect((visible) => { state.windowVisible = visible; });
  Server.Connected.Connect((connected) => { if (connected) rpc.refreshAll(); });

  Server.OnEvent("rpc.projects.", { allServers: true }).Connect((event) => {
    const evProjectId = getString(event.data, "projectID");
    const evThreadId = getString(event.data, "threadID");
    const rawThread = getProp(event.data, "thread");
    if (applyIncrementalThreadPatch(evProjectId, evThreadId, rawThread)) {
      scheduleMissionControlRefresh();
      return;
    }
    scheduleRpcRefresh(evProjectId, getString(event.data, "reason"));
  });

  Server.OnEvent("session.text.delta", { allServers: true }).Connect((event) => {
    const openThread = getOpenThreadForActiveProject();
    if (!openThread) return;
    const eventSessionId = extractEventSessionId(event);
    if (!eventSessionId || eventSessionId !== openThread.sessionID) return;
    const data = event.data;
    const part = getProp(data, "part");
    const delta =
      getString(data, "delta") ??
      getString(data, "text") ??
      getString(part, "delta") ??
      getString(part, "text");
    if (!delta) return;
    const startedAt = getNumber(data, "startedAt") ?? getNumber(data, "timestamp") ?? undefined;
    // Buffered per frame: only the streaming block is invalidated on flush.
    streamCoalescer.enqueue(openThread.id, delta, startedAt);
  });

  Server.OnEvent("session.step.", { allServers: true }).Connect((event) => {
    const openThread = getOpenThreadForActiveProject();
    if (!openThread) return;
    const eventSessionId = extractEventSessionId(event);
    if (!eventSessionId || eventSessionId !== openThread.sessionID) return;
    const data = event.data;
    const stepObj = getProp(data, "step");
    const toolName =
      getString(data, "tool") ??
      getString(data, "toolName") ??
      getString(data, "label") ??
      getString(data, "title") ??
      getString(stepObj, "label") ??
      getString(stepObj, "tool");
    const stepKind = classifyStepEvent(event.type);
    flushPendingStream(openThread.id);
    const existing = maps.timelinesByThread.get(openThread.id) ?? emptyTimelineState();
    const eventTimestamp = getNumber(data, "startedAt") ?? getNumber(data, "timestamp") ?? undefined;
    const nextTimeline = applyStepEventToTimeline(existing, {
      eventType: event.type,
      toolName,
      tool: getString(data, "tool") ?? getString(stepObj, "tool"),
      eventTimestamp,
      nowMs: Date.now(),
    });
    maps.timelinesByThread.set(openThread.id, nextTimeline);
    fireLive();
    if (stepKind === "end") {
      rpc.scheduleLiveTimelineReload(openThread.id);
    }
  });

  Server.OnEvent("session.", { allServers: true }).Connect((event) => {
    if (event.type === "session.text.delta" || event.type.startsWith("session.step.")) return;
    const eventSessionId = extractEventSessionId(event);
    if (eventSessionId && deps.onSessionEvent) deps.onSessionEvent(eventSessionId, event.type);
    const openThread = getOpenThreadForActiveProject();
    if (!openThread) return;
    if (!eventSessionId || eventSessionId !== openThread.sessionID) return;
    flushPendingStream(openThread.id);
    const existing = maps.timelinesByThread.get(openThread.id) ?? emptyTimelineState();
    const lifecycle = applySessionLifecycleToTimeline(existing, event.type);
    if (lifecycle.cleared) {
      maps.timelinesByThread.set(openThread.id, lifecycle.next);
      fireLive();
    }
    rpc.scheduleLiveTimelineReload(openThread.id);
  });

  const cancelPendingRefresh = (): void => {
    if (rpcProjectsDebounceTask) {
      rpcProjectsDebounceTask.cancel();
      rpcProjectsDebounceTask = null;
    }
    if (missionControlDebounceTask) {
      missionControlDebounceTask.cancel();
      missionControlDebounceTask = null;
    }
    pendingRpcProjectIds.clear();
    pendingRpcReasons.clear();
    streamCoalescer.clear();
  };

  return { cancelPendingRefresh };
}
