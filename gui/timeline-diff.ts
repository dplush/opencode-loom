// Pure payload comparison for timeline responses: avoids bumping the timeline
// signal (and rebuilding the open thread detail) when a silent poll returns the
// exact same payload. No runtime imports so it is testable without Rune.

export interface TimelineMessageLike {
  id: string;
  role: string;
  text: string;
  tools: string[];
  createdAt?: number;
}

export interface TimelineTodoLike {
  id: string;
  content: string;
  status: string;
}

export interface TimelineStepLike {
  label: string;
  tool?: string;
  startedAt?: number;
}

export interface TimelinePermissionLike {
  requestID: string;
  title: string;
  detail: string;
}

export interface TimelineFormLike {
  formID: string;
  title: string;
  question?: string;
  options?: string[];
  fieldKey?: string;
}

export interface TimelineStateLike {
  loading: boolean;
  loaded: boolean;
  error: string | null;
  sessionMissing: boolean;
  messages: TimelineMessageLike[];
  todos: TimelineTodoLike[];
  activeStep: TimelineStepLike | null;
  pendingPermissions: TimelinePermissionLike[];
  pendingForms?: TimelineFormLike[];
  model: string;
  updatedAt: number;
  streamingText?: string;
  activeToolLabel?: string;
  streamingStartedAt?: number;
}

function sameStrings(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export type SessionStepEventKind = "end" | "start" | "other";

export function classifyStepEvent(eventType: string): SessionStepEventKind {
  const lower = eventType.toLowerCase();
  if (
    lower.endsWith(".ended") ||
    lower.endsWith(".failed") ||
    lower.endsWith(".finish") ||
    lower.endsWith(".finished") ||
    lower.endsWith(".done") ||
    lower.endsWith(".completed") ||
    lower.endsWith(".end") ||
    lower.endsWith(".stop")
  ) {
    return "end";
  }
  if (lower.endsWith(".started") || lower.endsWith(".start")) {
    return "start";
  }
  return "other";
}

export type SessionLifecycleEventKind = "turn_start" | "turn_end" | "other";

export function classifySessionLifecycleEvent(eventType: string): SessionLifecycleEventKind {
  const lower = eventType.toLowerCase();
  if (lower === "session.execution.started") return "turn_start";
  if (
    lower === "session.idle" ||
    lower === "session.execution.succeeded" ||
    lower === "session.execution.failed" ||
    lower === "session.execution.interrupted"
  ) {
    return "turn_end";
  }
  return "other";
}

export function applyStepEventToTimeline<T extends TimelineStateLike>(
  existing: T,
  input: {
    readonly eventType: string;
    readonly toolName?: string;
    readonly tool?: string;
    readonly eventTimestamp?: number;
    readonly nowMs: number;
  },
): T {
  const kind = classifyStepEvent(input.eventType);
  if (kind === "end") {
    return { ...existing, activeToolLabel: undefined };
  }
  const startedAt =
    existing.streamingStartedAt ?? input.eventTimestamp ?? input.nowMs;
  return {
    ...existing,
    activeStep: input.toolName
      ? { label: input.toolName, tool: input.tool, startedAt }
      : existing.activeStep,
    activeToolLabel: input.toolName ?? existing.activeToolLabel,
    streamingStartedAt: startedAt,
  };
}

export function applySessionLifecycleToTimeline<T extends TimelineStateLike>(
  existing: T,
  eventType: string,
): { readonly next: T; readonly cleared: boolean } {
  const kind = classifySessionLifecycleEvent(eventType);
  if (kind === "turn_start" || kind === "turn_end") {
    return {
      next: {
        ...existing,
        activeToolLabel: undefined,
        streamingStartedAt: undefined,
      },
      cleared: true,
    };
  }
  return { next: existing, cleared: false };
}

export interface TimelineDiffOptions {
  readonly ignoreStreaming?: boolean;
}

export interface MergeTimelineStreamInput {
  readonly startMessages: TimelineMessageLike[];
  readonly startStreamingText: string;
  readonly current: TimelineStateLike;
  readonly nextMessages: TimelineMessageLike[];
  readonly isWorking?: boolean;
}

export interface MergedTimelineStreamFields {
  readonly streamingText: string;
  readonly activeToolLabel?: string;
  readonly streamingStartedAt?: number;
}

function lastAssistantMessage(messages: TimelineMessageLike[]): TimelineMessageLike | undefined {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (msg && msg.role === "assistant") return msg;
  }
  return undefined;
}

export function mergeTimelineStreamState(input: MergeTimelineStreamInput): MergedTimelineStreamFields {
  if (input.isWorking === false) {
    return { streamingText: "" };
  }
  const { startMessages, startStreamingText, current, nextMessages } = input;
  const currentStream = current.streamingText ?? "";
  let nextStreamingText = currentStream;

  if (currentStream.length > 0) {
    const prevLast = lastAssistantMessage(current.messages);
    const startLast = lastAssistantMessage(startMessages);
    const nextLast = lastAssistantMessage(nextMessages);
    const baselineLast = prevLast ?? startLast;
    const assistantAdvanced =
      nextLast !== undefined &&
      (!baselineLast || baselineLast.id !== nextLast.id || baselineLast.text !== nextLast.text);

    if (assistantAdvanced && nextLast) {
      const committedText = nextLast.text;
      const trimmedStream = currentStream.trim();
      const deltaDuringFlight =
        startStreamingText.length > 0 && currentStream.startsWith(startStreamingText)
          ? currentStream.slice(startStreamingText.length)
          : currentStream;

      if (trimmedStream.length === 0 || committedText.includes(trimmedStream)) {
        nextStreamingText = "";
      } else if (committedText.length > 0 && currentStream.startsWith(committedText)) {
        const remainder = currentStream.slice(committedText.length);
        nextStreamingText = remainder.trim().length > 0 ? remainder : "";
      } else if (deltaDuringFlight.trim().length > 0) {
        nextStreamingText = committedText.includes(deltaDuringFlight.trim())
          ? ""
          : deltaDuringFlight;
      } else {
        nextStreamingText = "";
      }
    }
  }

  return {
    streamingText: nextStreamingText,
    ...(current.activeToolLabel !== undefined ? { activeToolLabel: current.activeToolLabel } : {}),
    ...(current.streamingStartedAt !== undefined ? { streamingStartedAt: current.streamingStartedAt } : {}),
  };
}

export function timelineChanged(
  prev: TimelineStateLike | undefined,
  next: TimelineStateLike,
  options?: TimelineDiffOptions,
): boolean {
  if (!prev) return true;
  if (prev.loading !== next.loading) return true;
  if (prev.loaded !== next.loaded) return true;
  if ((prev.error ?? null) !== (next.error ?? null)) return true;
  if (prev.sessionMissing !== next.sessionMissing) return true;
  if ((prev.model ?? "") !== (next.model ?? "")) return true;
  if (!options?.ignoreStreaming) {
    if ((prev.streamingText ?? "") !== (next.streamingText ?? "")) return true;
    if ((prev.activeToolLabel ?? "") !== (next.activeToolLabel ?? "")) return true;
    if ((prev.streamingStartedAt ?? 0) !== (next.streamingStartedAt ?? 0)) return true;
  }

  const prevStep = prev.activeStep;
  const nextStep = next.activeStep ?? null;
  if ((prevStep === null) !== (nextStep === null)) return true;
  if (prevStep && nextStep) {
    if (prevStep.label !== nextStep.label) return true;
    if ((prevStep.tool ?? "") !== (nextStep.tool ?? "")) return true;
    if ((prevStep.startedAt ?? 0) !== (nextStep.startedAt ?? 0)) return true;
  }

  if (prev.messages.length !== next.messages.length) return true;
  for (let i = 0; i < next.messages.length; i += 1) {
    const a = prev.messages[i];
    const b = next.messages[i];
    if (!a || !b) return true;
    if (a.id !== b.id) return true;
    if (a.role !== b.role) return true;
    if (a.text !== b.text) return true;
    if (a.createdAt !== b.createdAt) return true;
    if (!sameStrings(a.tools, b.tools)) return true;
  }

  if (prev.todos.length !== next.todos.length) return true;
  for (let i = 0; i < next.todos.length; i += 1) {
    const a = prev.todos[i];
    const b = next.todos[i];
    if (!a || !b) return true;
    if (a.id !== b.id) return true;
    if (a.content !== b.content) return true;
    if (a.status !== b.status) return true;
  }

  const prevPerms = prev.pendingPermissions;
  const nextPerms = next.pendingPermissions;
  if (prevPerms.length !== nextPerms.length) return true;
  for (let i = 0; i < nextPerms.length; i += 1) {
    const a = prevPerms[i];
    const b = nextPerms[i];
    if (!a || !b) return true;
    if (a.requestID !== b.requestID) return true;
    if (a.title !== b.title) return true;
    if (a.detail !== b.detail) return true;
  }

  const prevForms = prev.pendingForms ?? [];
  const nextForms = next.pendingForms ?? [];
  if (prevForms.length !== nextForms.length) return true;
  for (let i = 0; i < nextForms.length; i += 1) {
    const a = prevForms[i];
    const b = nextForms[i];
    if (!a || !b) return true;
    if (a.formID !== b.formID) return true;
    if (a.title !== b.title) return true;
    if ((a.question ?? "") !== (b.question ?? "")) return true;
    if (!sameStrings(a.options ?? [], b.options ?? [])) return true;
    if ((a.fieldKey ?? "") !== (b.fieldKey ?? "")) return true;
  }

  return false;
}
