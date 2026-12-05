import type { ChatUiMessageChunk, MessageMetadata } from "#veryfront/chat/types.ts";
// Import from process/env.ts, not the process.ts barrel. This module is
// reachable from the `veryfront/chat` client entry, and the barrel also
// re-exports runCommand from process/command.ts, which pulls
// platform/compat/dynamic-import.ts and its `new Function` into the client
// bundle. Project pages ship a CSP without 'unsafe-eval', so that throws
// EvalError and kills hydration before first paint.
import { getHostEnv } from "#veryfront/platform/compat/process/env.ts";
import { type AbsoluteDeadlineTimer, createAbsoluteDeadline } from "./deadlines.ts";
import type { StreamLifecyclePhase } from "./types.ts";

/** Default value for chat stream idle timeout ms. */
// Leave room for two 60s model first-progress attempts before the outer stall guard.
export const DEFAULT_CHAT_STREAM_IDLE_TIMEOUT_MS = 150_000;
/** Default value for chat stream tool running timeout ms. */
export const DEFAULT_CHAT_STREAM_TOOL_RUNNING_TIMEOUT_MS = 300_000;

/** Public API contract for chat stream watchdog phase. */
export type ChatStreamWatchdogPhase =
  | "response_pending"
  | "tool_input_streaming"
  | "tool_running"
  | "post_tool_idle";

/** State for chat stream watchdog. */
export type ChatStreamWatchdogState = {
  phase: ChatStreamWatchdogPhase;
  timeoutMs: number;
  toolCallId?: string;
  toolName?: string;
};

/** Options accepted by chat stream watchdog. */
export type ChatStreamWatchdogOptions = {
  idleTimeoutMs?: number;
  toolRunningTimeoutMs?: number;
  longRunningToolNames?: Iterable<string>;
  longRunningToolPrefixes?: Iterable<string>;
  /**
   * Absolute tool-running caps for named tools. A tool named here runs under
   * the larger of its cap and `toolRunningTimeoutMs`, so a tool that waits on
   * something bounded but longer (a person's approval card) is not cut at the
   * general cap. Only finite positive values apply; the deadline stays bounded.
   * Each such call keeps its own absolute deadline from its
   * `tool-input-available` until its output arrives: while one runs, the run's
   * deadline is the earliest such deadline, so a parallel sibling call neither
   * shortens nor extends it.
   */
  toolRunningTimeoutMsByToolName?: Readonly<Record<string, number>>;
  /**
   * Strict lifecycle deadline semantics: telemetry (all message-metadata and
   * tool-call-status chunks, empty deltas) never advances the deadline, and
   * configured long-running tools run under the absolute
   * `toolRunningTimeoutMs` cap instead of disabling the deadline.
   *
   * Defaults from `VF_STREAM_LIFECYCLE_MODE`: strict in `shadow`/`active`,
   * legacy-compatible otherwise, so the rollout mode flag governs the full
   * behavior change and `legacy` remains byte-compatible with the
   * pre-lifecycle watchdog.
   */
  strictDeadlines?: boolean;
  setTimeoutFn?: typeof globalThis.setTimeout;
  clearTimeoutFn?: typeof globalThis.clearTimeout;
};

/** Error shape for chat stream idle timeout. */
export class ChatStreamIdleTimeoutError extends Error {
  readonly state: ChatStreamWatchdogState;

  constructor(state: ChatStreamWatchdogState) {
    const toolLabel = typeof state.toolName === "string" && state.toolName.length > 0
      ? ` for ${state.toolName}${state.toolCallId ? ` (${state.toolCallId})` : ""}`
      : state.toolCallId
      ? ` for ${state.toolCallId}`
      : "";
    super(
      `Chat stream idle timeout after ${state.timeoutMs}ms during ${state.phase}${toolLabel}`,
    );
    this.name = "ChatStreamIdleTimeoutError";
    this.state = state;
  }
}

/** State for create chat stream watchdog. */
export function createChatStreamWatchdogState(
  phase: ChatStreamWatchdogPhase,
  metadata?: {
    toolCallId?: string;
    toolName?: string;
  },
  options:
    & Pick<
      Required<ChatStreamWatchdogOptions>,
      "idleTimeoutMs" | "toolRunningTimeoutMs"
    >
    & Pick<ChatStreamWatchdogOptions, "toolRunningTimeoutMsByToolName"> = {
      idleTimeoutMs: DEFAULT_CHAT_STREAM_IDLE_TIMEOUT_MS,
      toolRunningTimeoutMs: DEFAULT_CHAT_STREAM_TOOL_RUNNING_TIMEOUT_MS,
    },
): ChatStreamWatchdogState {
  return {
    phase,
    timeoutMs: phase === "tool_running"
      ? resolveToolRunningTimeoutMs(options, metadata?.toolName)
      : options.idleTimeoutMs,
    ...(metadata?.toolCallId ? { toolCallId: metadata.toolCallId } : {}),
    ...(metadata?.toolName ? { toolName: metadata.toolName } : {}),
  };
}

function resolveToolRunningTimeoutMs(
  options:
    & Pick<Required<ChatStreamWatchdogOptions>, "toolRunningTimeoutMs">
    & Pick<ChatStreamWatchdogOptions, "toolRunningTimeoutMsByToolName">,
  toolName: string | undefined,
): number {
  const toolTimeoutMs = namedToolRunningTimeoutMs(options, toolName);
  return toolTimeoutMs === undefined
    ? options.toolRunningTimeoutMs
    : Math.max(options.toolRunningTimeoutMs, toolTimeoutMs);
}

/** The tool's own usable cap, when `toolRunningTimeoutMsByToolName` names one. */
function namedToolRunningTimeoutMs(
  options: Pick<ChatStreamWatchdogOptions, "toolRunningTimeoutMsByToolName">,
  toolName: string | undefined,
): number | undefined {
  const byName = options.toolRunningTimeoutMsByToolName;
  if (toolName === undefined || byName === undefined || !Object.hasOwn(byName, toolName)) {
    return undefined;
  }
  const toolTimeoutMs = byName[toolName];
  return typeof toolTimeoutMs === "number" && Number.isFinite(toolTimeoutMs) && toolTimeoutMs > 0
    ? toolTimeoutMs
    : undefined;
}

/**
 * Compatibility helper. Under strict lifecycle deadlines long-running tool
 * names no longer disable the absolute tool-running deadline; in legacy mode
 * they still do. Also exported for callers that classify tool activity.
 */
export function isLongRunningToolRunning(
  current: ChatStreamWatchdogState,
  longRunningToolNames: ReadonlySet<string>,
  longRunningToolPrefixes: readonly string[] = [],
): boolean {
  return (
    current.phase === "tool_running" &&
    typeof current.toolName === "string" &&
    (longRunningToolNames.has(current.toolName) ||
      longRunningToolPrefixes.some((prefix) => current.toolName?.startsWith(prefix)))
  );
}

/** State for get next chat stream watchdog. */
export function getNextChatStreamWatchdogState(
  currentState: ChatStreamWatchdogState,
  chunk: ChatUiMessageChunk<MessageMetadata>,
  options?: ChatStreamWatchdogOptions,
): ChatStreamWatchdogState {
  const resolvedOptions = resolveChatStreamWatchdogOptions(options);

  switch (chunk.type) {
    case "tool-input-start":
      return createChatStreamWatchdogState(
        "tool_input_streaming",
        {
          toolCallId: chunk.toolCallId,
          toolName: chunk.toolName,
        },
        resolvedOptions,
      );

    case "tool-input-delta":
      return createChatStreamWatchdogState(
        "tool_input_streaming",
        {
          toolCallId: chunk.toolCallId,
          toolName: currentState.toolCallId === chunk.toolCallId
            ? currentState.toolName
            : undefined,
        },
        resolvedOptions,
      );

    case "tool-input-available":
      return createChatStreamWatchdogState(
        "tool_running",
        {
          toolCallId: chunk.toolCallId,
          toolName: chunk.toolName,
        },
        resolvedOptions,
      );

    case "tool-output-available":
    case "tool-output-error":
    case "tool-output-denied":
      return createChatStreamWatchdogState(
        "post_tool_idle",
        {
          toolCallId: chunk.toolCallId,
          toolName: currentState.toolCallId === chunk.toolCallId
            ? currentState.toolName
            : undefined,
        },
        resolvedOptions,
      );

    case "message-metadata":
      return isLongRunningToolRunning(
          currentState,
          resolvedOptions.longRunningToolNames,
          resolvedOptions.longRunningToolPrefixes,
        )
        ? currentState
        : createChatStreamWatchdogState(
          "response_pending",
          undefined,
          resolvedOptions,
        );

    case "finish":
      return createChatStreamWatchdogState(
        "response_pending",
        undefined,
        resolvedOptions,
      );

    default:
      return isLongRunningToolRunning(
          currentState,
          resolvedOptions.longRunningToolNames,
          resolvedOptions.longRunningToolPrefixes,
        )
        ? currentState
        : createChatStreamWatchdogState(
          "response_pending",
          undefined,
          resolvedOptions,
        );
  }
}

/** Check whether a chunk only carries heartbeat metadata. */
export function isHeartbeatOnlyMetadataChunk(
  chunk: ChatUiMessageChunk<MessageMetadata>,
): boolean {
  return chunk.type === "message-metadata" &&
    Object.keys(chunk.messageMetadata ?? {}).length === 0;
}

/** Lifecycle-shaped classification of a compatibility UI chunk. */
export type WatchdogLifecycleActivity =
  | {
    type: "semantic_progress";
    phase: StreamLifecyclePhase;
    toolCallId?: string;
    toolName?: string;
  }
  | {
    type: "phase_transition";
    phase: StreamLifecyclePhase;
    toolCallId?: string;
    toolName?: string;
  }
  | { type: "telemetry" }
  | { type: "completed" };

/** Map a compatibility chunk into lifecycle activity for the watchdog. */
export function mapWatchdogChunkToLifecycleActivity(
  current: ChatStreamWatchdogState,
  chunk: ChatUiMessageChunk<MessageMetadata>,
): WatchdogLifecycleActivity {
  if (
    chunk.type === "message-metadata" ||
    isHeartbeatOnlyMetadataChunk(chunk) ||
    chunk.type === "data-tool-call-status"
  ) {
    return { type: "telemetry" };
  }
  switch (chunk.type) {
    case "text-delta":
    case "reasoning-delta":
      return chunk.delta.length > 0
        ? { type: "semantic_progress", phase: "streaming" }
        : { type: "telemetry" };
    case "tool-input-start":
      return {
        type: "phase_transition",
        phase: "awaiting_tool_input",
        toolCallId: chunk.toolCallId,
        toolName: chunk.toolName,
      };
    case "tool-input-delta":
      return chunk.inputTextDelta.length > 0
        ? {
          type: "semantic_progress",
          phase: "awaiting_tool_input",
          toolCallId: chunk.toolCallId,
          ...(current.toolName ? { toolName: current.toolName } : {}),
        }
        : { type: "telemetry" };
    case "tool-input-available":
      return {
        type: "semantic_progress",
        phase: "tool_handoff",
        toolCallId: chunk.toolCallId,
        toolName: chunk.toolName,
      };
    case "tool-output-available":
    case "tool-output-error":
    case "tool-output-denied":
      return {
        type: "semantic_progress",
        phase: "streaming",
        toolCallId: chunk.toolCallId,
        ...(current.toolName ? { toolName: current.toolName } : {}),
      };
    case "finish":
      return { type: "completed" };
    default:
      return { type: "telemetry" };
  }
}

/** Create chat stream watchdog backed by the lifecycle deadline primitive. */
export function createChatStreamWatchdog(options?: ChatStreamWatchdogOptions) {
  const resolvedOptions = resolveChatStreamWatchdogOptions(options);
  const timer: AbsoluteDeadlineTimer = {
    schedule(callback, delayMs) {
      const handle = resolvedOptions.setTimeoutFn(callback, delayMs);
      maybeUnrefTimer(handle);
      return handle;
    },
    cancel(handle) {
      resolvedOptions.clearTimeoutFn(
        handle as ReturnType<typeof globalThis.setTimeout>,
      );
    },
  };
  const controller = new AbortController();
  let state = createChatStreamWatchdogState(
    "response_pending",
    undefined,
    resolvedOptions,
  );
  let deadline: { dispose(): void } | null = null;
  let lastTimeoutState: ChatStreamWatchdogState | null = null;
  // Calls running under their own larger cap, by tool call id. Each keeps its
  // absolute deadline while sibling calls move the current state.
  const cappedCalls = new Map<string, { endsAtMs: number; state: ChatStreamWatchdogState }>();

  const trackCappedCalls = (chunk: ChatUiMessageChunk<MessageMetadata>) => {
    switch (chunk.type) {
      case "tool-input-available": {
        const callState = createChatStreamWatchdogState(
          "tool_running",
          { toolCallId: chunk.toolCallId, toolName: chunk.toolName },
          resolvedOptions,
        );
        // Every call with its own cap is tracked, even when the general cap is
        // larger, so a sibling never moves its deadline either way.
        if (namedToolRunningTimeoutMs(resolvedOptions, chunk.toolName) !== undefined) {
          cappedCalls.set(chunk.toolCallId, {
            endsAtMs: Date.now() + callState.timeoutMs,
            state: callState,
          });
        }
        return;
      }
      case "tool-output-available":
      case "tool-output-error":
      case "tool-output-denied":
        cappedCalls.delete(chunk.toolCallId);
        return;
      case "finish":
        cappedCalls.clear();
        return;
    }
  };

  const clearDeadline = () => {
    deadline?.dispose();
    deadline = null;
  };

  const strict = resolvedOptions.strictDeadlines;
  const legacyLongRunningToolActive = () =>
    !strict &&
    isLongRunningToolRunning(
      state,
      resolvedOptions.longRunningToolNames,
      resolvedOptions.longRunningToolPrefixes,
    );

  const arm = () => {
    if (controller.signal.aborted) {
      return;
    }
    clearDeadline();
    if (cappedCalls.size === 0 && legacyLongRunningToolActive()) {
      // Legacy mode: configured long-running tools run without a deadline,
      // matching the pre-lifecycle watchdog until the mode flag advances.
      return;
    }
    let armedState = state;
    let delayMs = state.timeoutMs;
    if (cappedCalls.size > 0) {
      // While a capped call runs, the run's deadline is the earliest capped
      // call's absolute deadline: shorter sibling deadlines do not cut it,
      // and later ones (or re-arming) never let it run past its cap.
      const now = Date.now();
      let earliest: { endsAtMs: number; state: ChatStreamWatchdogState } | undefined;
      for (const call of cappedCalls.values()) {
        if (earliest === undefined || call.endsAtMs < earliest.endsAtMs) earliest = call;
      }
      delayMs = Math.max(0, earliest!.endsAtMs - now);
      armedState = earliest!.state;
    }
    deadline = createAbsoluteDeadline({
      timer,
      delayMs,
      onDeadline: () => {
        lastTimeoutState = armedState;
        controller.abort(
          new DOMException(
            new ChatStreamIdleTimeoutError(armedState).message,
            "AbortError",
          ),
        );
      },
    });
  };

  arm();

  return {
    signal: controller.signal,
    get lastTimeoutState(): ChatStreamWatchdogState | null {
      return lastTimeoutState;
    },
    keepAlive() {
      if (legacyLongRunningToolActive()) {
        return;
      }
      state = createChatStreamWatchdogState(
        "response_pending",
        undefined,
        resolvedOptions,
      );
      arm();
    },
    observe(chunk: ChatUiMessageChunk<MessageMetadata>) {
      trackCappedCalls(chunk);
      if (!strict) {
        // Legacy mode is byte-compatible with the pre-lifecycle watchdog:
        // only heartbeat-only metadata is inert; any other chunk (including
        // non-empty metadata and tool-call-status telemetry) transitions
        // state and re-arms the deadline.
        if (isHeartbeatOnlyMetadataChunk(chunk)) {
          return;
        }
        state = getNextChatStreamWatchdogState(state, chunk, resolvedOptions);
        if (chunk.type === "finish") {
          clearDeadline();
          return;
        }
        arm();
        return;
      }
      const activity = mapWatchdogChunkToLifecycleActivity(state, chunk);
      if (activity.type === "telemetry") {
        return;
      }
      if (activity.type === "completed") {
        state = createChatStreamWatchdogState(
          "response_pending",
          undefined,
          resolvedOptions,
        );
        clearDeadline();
        return;
      }
      state = getNextChatStreamWatchdogState(state, chunk, resolvedOptions);
      arm();
    },
    dispose() {
      clearDeadline();
    },
  };
}

function resolveChatStreamWatchdogOptions(options?: ChatStreamWatchdogOptions) {
  const defaultSetTimeout = globalThis.setTimeout.bind(globalThis);
  const defaultClearTimeout = globalThis.clearTimeout.bind(globalThis);

  return {
    idleTimeoutMs: options?.idleTimeoutMs ?? DEFAULT_CHAT_STREAM_IDLE_TIMEOUT_MS,
    toolRunningTimeoutMs: options?.toolRunningTimeoutMs ??
      DEFAULT_CHAT_STREAM_TOOL_RUNNING_TIMEOUT_MS,
    strictDeadlines: options?.strictDeadlines ?? defaultStrictDeadlines(),
    // Default to an empty set — callers must opt in to classify specific tool
    // names as long-running. Embedding product-specific names here as a
    // default couples this shared utility to application concerns.
    longRunningToolNames: new Set(options?.longRunningToolNames ?? []),
    longRunningToolPrefixes: [...(options?.longRunningToolPrefixes ?? [])],
    toolRunningTimeoutMsByToolName: options?.toolRunningTimeoutMsByToolName,
    setTimeoutFn: options?.setTimeoutFn ?? defaultSetTimeout,
    clearTimeoutFn: options?.clearTimeoutFn ?? defaultClearTimeout,
  };
}

function defaultStrictDeadlines(): boolean {
  const mode = getHostEnv("VF_STREAM_LIFECYCLE_MODE");
  return mode === "shadow" || mode === "active";
}

function maybeUnrefTimer(timer: ReturnType<typeof globalThis.setTimeout>): void {
  if (typeof timer !== "object" || timer === null || !("unref" in timer)) {
    return;
  }

  const timerWithUnref: { unref?: unknown } = timer;
  if (typeof timerWithUnref.unref === "function") {
    timerWithUnref.unref();
  }
}
