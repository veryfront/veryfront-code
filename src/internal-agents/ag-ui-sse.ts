import type {
  AgUiEncodedEvent,
  AgUiEncoderState,
  AgUiRunFinishedMetadata,
  AgUiRuntimeStreamEvent,
} from "#veryfront/agent/ag-ui/encoder.ts";
import { parseDataStreamSseEvents } from "#veryfront/agent/streaming/data-stream.ts";
import { AgUiPassageCitations } from "#veryfront/agent/ag-ui/passage-citation-frames.ts";
import {
  type AgUiEncoderStateOptions,
  createAgUiEncoderState,
  finalizeAgUiEvents,
  isAgUiTerminalEventName,
  mapRuntimeStreamEventToAgUiEvents,
} from "#veryfront/agent/ag-ui/encoder.ts";
import { resolveSchemaValidator } from "#veryfront/schemas/define.ts";
import { CREDIT_LIMIT_KINDS } from "#veryfront/chat/credit-limit.ts";
import { normalizeToolDisplay } from "#veryfront/tool/display.ts";
import type { Schema } from "#veryfront/extensions/schema/index.ts";

const encoder = new TextEncoder();
const AG_UI_EVENT_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_.:-]{0,127}$/;

type RuntimeDataEvent = AgUiRuntimeStreamEvent;
export type RunFinishedMetadata = AgUiRunFinishedMetadata;
export type StreamTransformState = AgUiEncoderState;
export type MappedAgUiEvent = AgUiEncodedEvent;

export function createStreamTransformState(
  options: AgUiEncoderStateOptions = {},
): StreamTransformState {
  return createAgUiEncoderState(options);
}

function buildAgUiEventPayloadSchemas(): Record<string, Schema<Record<string, unknown>>> {
  const v = resolveSchemaValidator();
  // Every encoded event carries timing from the encoder: a run-relative
  // `elapsedMs` and an absolute `emittedAt` in epoch milliseconds. These payload
  // schemas are an allow-list and `parse` returns only what they declare, so a
  // field missing from one is silently dropped before it reaches the wire --
  // which is exactly how `elapsedMs` went missing through two releases after it
  // was already being stamped. Declaring timing here once keeps that from
  // recurring per event type, and means adding a timing field is one edit here
  // plus one in the encoder, never a per-schema sweep.
  const withTiming = (
    shape: Record<string, Schema<unknown>>,
  ): Schema<Record<string, unknown>> =>
    v.object({
      ...shape,
      elapsedMs: v.number().optional(),
      emittedAt: v.number().optional(),
    });
  // A terminal frame carries AG-UI's own `timestamp` as well, which is how a
  // reader learns when the run finished rather than when the frame was read.
  // It is declared only here because only these two frames are stamped with it.
  const withTerminalTiming = (
    shape: Record<string, Schema<unknown>>,
  ): Schema<Record<string, unknown>> => withTiming({ ...shape, timestamp: v.number().optional() });
  const schemas: Record<string, Schema<Record<string, unknown>>> = {
    RunStarted: withTiming({
      runId: v.string().min(1),
      threadId: v.string().min(1),
      agentId: v.string().min(1),
      // The agent's identity, as the chat wire contract reads it.
      agentName: v.string().optional(),
      agent_avatar_url: v.string().url().optional(),
    }),
    StateSnapshot: withTiming({ snapshot: v.record(v.string(), v.unknown()) }),
    MessagesSnapshot: withTiming({
      messages: v.array(v.object({
        id: v.string().min(1),
        role: v.enum(["user", "assistant", "system", "tool"]),
        parts: v.array(v.record(v.string(), v.unknown())),
        metadata: v.record(v.string(), v.unknown()).optional(),
        createdAt: v.string().optional(),
      })),
    }),
    TextMessageStart: withTiming({
      messageId: v.string().min(1),
      contentId: v.string().min(1),
      role: v.literal("assistant"),
    }),
    TextMessageContent: withTiming({
      messageId: v.string().min(1),
      contentId: v.string().min(1),
      delta: v.string(),
    }),
    TextMessageEnd: withTiming({
      messageId: v.string().min(1),
      contentId: v.string().min(1),
    }),
    ReasoningMessageStart: withTiming({
      messageId: v.string().min(1),
      contentId: v.string().min(1).optional(),
      role: v.literal("reasoning"),
    }),
    ReasoningMessageContent: withTiming({
      messageId: v.string().min(1),
      contentId: v.string().min(1).optional(),
      delta: v.string(),
    }),
    ReasoningMessageEnd: withTiming({
      messageId: v.string().min(1),
      contentId: v.string().min(1).optional(),
    }),
    StepStarted: withTiming({ stepName: v.string().min(1), stepId: v.string().min(1).optional() }),
    StepFinished: withTiming({ stepName: v.string().min(1), stepId: v.string().min(1).optional() }),
    ToolCallStart: withTiming({
      toolCallId: v.string().min(1),
      toolCallName: v.string().min(1),
      parentMessageId: v.string().min(1).optional(),
      // The tool's declared state labels. They are resolved server-side and a
      // browser has no second place to look, so a call whose labels are
      // dropped here shows the inferred verb table instead of what the tool
      // says it is doing. Declared loosely and normalized at the gate below:
      // this allow-list is the last stop before the wire and some callers do
      // not catch its throw, so a malformed label must be left out rather than
      // abort the run stream.
      display: v.unknown().optional(),
    }),
    ToolCallArgs: withTiming({ toolCallId: v.string().min(1), delta: v.string() }),
    ToolCallEnd: withTiming({ toolCallId: v.string().min(1) }),
    ToolCallResult: withTiming({
      toolCallId: v.string().min(1),
      content: v.unknown().optional(),
      result: v.unknown().optional(),
      isError: v.boolean().optional(),
    }),
    Custom: withTiming({ name: v.string().min(1), value: v.unknown() }),
    RunError: withTerminalTiming({
      code: v.string().min(1).optional(),
      message: v.string().min(1),
      // `formatAgUiEvent` emits the validated payload. Declare the credit limit
      // kind here so only registered kinds reach the wire.
      limit: v.object({ kind: v.enum(CREDIT_LIMIT_KINDS) }).optional(),
    }),
    RunFinished: withTerminalTiming({
      metadata: v.object({
        provider: v.string().optional(),
        model: v.string().optional(),
        inputTokens: v.number().int().nonnegative().optional(),
        outputTokens: v.number().int().nonnegative().optional(),
        totalTokens: v.number().int().nonnegative().optional(),
        cachedInputTokens: v.number().int().nonnegative().optional(),
        cacheCreationInputTokens: v.number().int().nonnegative().optional(),
        cacheCreation1hInputTokens: v.number().int().nonnegative().optional(),
        cacheReadInputTokens: v.number().int().nonnegative().optional(),
        reasoningTokens: v.number().int().nonnegative().optional(),
        billableInputTokens: v.number().int().nonnegative().optional(),
        billableOutputTokens: v.number().int().nonnegative().optional(),
        /** Internal provider cost in USD, not a customer charge. Report usage with `costCredits`. */
        costUsd: v.number().nonnegative().optional(),
        /** Internal provider input cost in USD. Report usage with `costCredits`. */
        providerInputCostUsd: v.number().nonnegative().optional(),
        /** Internal provider output cost in USD. Report usage with `costCredits`. */
        providerOutputCostUsd: v.number().nonnegative().optional(),
        /** Internal provider cost in USD. Report usage with `costCredits`. */
        providerCostUsd: v.number().nonnegative().optional(),
        /** @deprecated No longer populated. Report usage with `costCredits`. */
        veryfrontInputChargeUsd: v.number().nonnegative().optional(),
        /** @deprecated No longer populated. Report usage with `costCredits`. */
        veryfrontOutputChargeUsd: v.number().nonnegative().optional(),
        /** @deprecated No longer populated. Report usage with `costCredits`. */
        veryfrontChargeUsd: v.number().nonnegative().optional(),
        /** @deprecated No longer populated. Report usage with `costCredits`. */
        veryfrontBilledUsd: v.number().nonnegative().optional(),
        costCredits: v.number().nonnegative().optional(),
        costSource: v.enum(["gateway", "missing", "partial"] as const).optional(),
        billingMode: v.enum(["direct", "deferred"] as const).optional(),
        usageCaptureStatus: v.enum(["complete", "partial", "missing"] as const).optional(),
        finishReason: v.string().optional(),
      }),
      result: v.unknown().optional(),
    }),
    // The seven native run event wire names replace the AG-UI `Custom`
    // wrapper (see native-run-events.ts). They carry API-catalog-required
    // fields beyond `type` and mirror the shapes declared in
    // src/chat/ag-ui.ts's decoder schema, each `.passthrough()`-ed so the
    // extension fields I1 and answer A depend on (result, error, exitCode,
    // parentMessageId, ...) survive this allow-list rather than being
    // silently dropped the way elapsedMs once was.
    ToolCallStatusChanged: withTiming({
      toolCallId: v.string().min(1),
      status: v.string().min(1),
      // Optional despite the API catalog declaring it a required
      // `nullableString`: buildToolCallStatusChangedEvent always writes it
      // as a string or null today, but this allow-list must not throw (and
      // abort the run stream) on a frame that omits it -- an uncaught throw
      // here is worse than a field the API rejects downstream, since the
      // unvalidated pass-through this entry replaces never rejected a
      // missing field either.
      toolCallName: v.string().nullable().optional(),
    }).passthrough(),
    InputRequestCreated: withTiming({
      inputRequest: v.object({ id: v.string().min(1) }).passthrough(),
    }).passthrough(),
    InputRequestUpdated: withTiming({
      inputRequest: v.object({ id: v.string().min(1) }).passthrough(),
    }).passthrough(),
    ChildRunStatusChanged: withTiming({
      toolCallId: v.string().min(1),
      childRunId: v.string().min(1),
      status: v.string().min(1),
    }).passthrough(),
    UrlCited: withTiming({
      // sourceId is optional here for the same reason it is in the chat
      // decoder: toRenderableCustomChunk falls back to url when it is absent
      // or empty. title is undeclared in the API catalog and passed through
      // unguarded like its DocumentCited and FileAttached siblings.
      sourceId: v.string().optional(),
      url: v.string().min(1),
      title: v.unknown().optional(),
    }).passthrough(),
    DocumentCited: withTiming({
      sourceId: v.string().min(1),
      mediaType: v.string().min(1),
      title: v.unknown().optional(),
      filename: v.unknown().optional(),
    }).passthrough(),
    FileAttached: withTiming({
      mediaType: v.string().min(1),
      url: v.unknown().optional(),
      filename: v.unknown().optional(),
    }).passthrough(),
    // The eighth native run event wire name (see native-run-events.ts):
    // an API-catalog diagnostics record with no AG-UI equivalent. `value`
    // is unconstrained JSON per the catalog's `requiredUnknown`, so it is
    // passed through unvalidated the same way Custom's own `value` is.
    RuntimeEventRecorded: withTiming({
      runtime: v.string().min(1),
      kind: v.string().min(1),
      value: v.unknown(),
    }).passthrough(),
  };
  return schemas;
}

// Lazily build and memoize the per-event payload schema map. Built on first use
// so the SchemaValidator extension is resolved only once it is needed.
let _agUiEventPayloadSchemas: Record<string, Schema<Record<string, unknown>>> | null = null;

function resolveAgUiEventPayloadSchemas(): Record<string, Schema<Record<string, unknown>>> {
  if (!_agUiEventPayloadSchemas) {
    _agUiEventPayloadSchemas = buildAgUiEventPayloadSchemas();
  }
  return _agUiEventPayloadSchemas;
}

type AgUiEventName =
  | "RunStarted"
  | "StateSnapshot"
  | "MessagesSnapshot"
  | "TextMessageStart"
  | "TextMessageContent"
  | "TextMessageEnd"
  | "ReasoningMessageStart"
  | "ReasoningMessageContent"
  | "ReasoningMessageEnd"
  | "StepStarted"
  | "StepFinished"
  | "ToolCallStart"
  | "ToolCallArgs"
  | "ToolCallEnd"
  | "ToolCallResult"
  | "Custom"
  | "RunError"
  | "RunFinished"
  | "ToolCallStatusChanged"
  | "InputRequestCreated"
  | "InputRequestUpdated"
  | "ChildRunStatusChanged"
  | "UrlCited"
  | "DocumentCited"
  | "FileAttached"
  | "RuntimeEventRecorded";

export function formatAgUiEvent(event: string, payload: Record<string, unknown>): Uint8Array {
  const eventNameMatch = AG_UI_EVENT_NAME_PATTERN.exec(event);
  if (!eventNameMatch || eventNameMatch[0] !== event) {
    throw new TypeError(
      "AG-UI event names must be 1-128 character ASCII tokens beginning with a letter",
    );
  }

  const schemas = resolveAgUiEventPayloadSchemas();
  const schema = schemas[event as AgUiEventName];
  const { elapsedMs, emittedAt, ...rest } = payload;
  const resolvedEmittedAt =
    typeof emittedAt === "number" && Number.isInteger(emittedAt) && emittedAt >= 0
      ? emittedAt
      : Date.now();
  // A terminal frame must reach the wire with AG-UI's `timestamp`: the platform
  // reads it as the time the runtime finished the run, and falls back to its own
  // receive time when it is missing, which charges stream backlog to the
  // runtime. The encoder stamps it at emit time; this is the last gate, for the
  // terminal frames composed without an encoder (a handler's catch path). Only
  // these two names are normalized here, so a `timestamp` on any other frame is
  // left exactly where it was.
  const suppliedTimestamp = rest.timestamp;
  // Bound the declared labels here, where every producer converges: the
  // encoder normalizes its own, but a handler's catch path and the child-run
  // relay compose this payload by hand from an upstream frame. Anything that
  // is not plain bounded text is left out, never thrown on.
  const display = "display" in rest ? normalizeToolDisplay(rest.display) : undefined;
  const timedPayload = {
    ...rest,
    ...("display" in rest ? { display } : {}),
    ...(typeof elapsedMs === "number" && Number.isFinite(elapsedMs) && elapsedMs >= 0
      ? { elapsedMs }
      : {}),
    emittedAt: resolvedEmittedAt,
    ...(isAgUiTerminalEventName(event)
      ? {
        timestamp: typeof suppliedTimestamp === "number" &&
            Number.isInteger(suppliedTimestamp) && suppliedTimestamp >= 0
          ? suppliedTimestamp
          : resolvedEmittedAt,
      }
      : {}),
  };
  const validatedPayload = schema ? schema.parse(timedPayload) : timedPayload;
  return encoder.encode(`event: ${event}\ndata: ${JSON.stringify(validatedPayload)}\n\n`);
}

export function parseSseJsonEvents(chunk: string): {
  events: RuntimeDataEvent[];
  remainder: string;
} {
  const parsed = parseDataStreamSseEvents(chunk);
  return {
    events: parsed.events,
    remainder: parsed.remainder,
  };
}

/**
 * The passage citations of each run stream, kept beside its encoder state. Every path
 * that encodes raw runtime events for a client maps them here, so each one cites the
 * knowledge search passages its answer quotes without wiring the step itself.
 */
const passageCitationsByState = new WeakMap<StreamTransformState, AgUiPassageCitations>();

function passageCitationsOf(state: StreamTransformState): AgUiPassageCitations {
  let citations = passageCitationsByState.get(state);
  if (!citations) {
    citations = new AgUiPassageCitations();
    passageCitationsByState.set(state, citations);
  }
  return citations;
}

/** Preserve search input and hits for the authenticated run writer. */
export function mapRuntimeEventToAgUi(
  state: StreamTransformState,
  event: RuntimeDataEvent,
): MappedAgUiEvent[] {
  return passageCitationsOf(state).cite(event, mapRuntimeStreamEventToAgUiEvents(state, event));
}

/** Apply before queueing a frame, while its call ID still names the same tool. */
export function clientRunFrame(state: StreamTransformState, frame: MappedAgUiEvent) {
  return passageCitationsOf(state).search.clientFrame(frame);
}

export function mapRuntimeEventToClient(
  state: StreamTransformState,
  event: RuntimeDataEvent,
): MappedAgUiEvent[] {
  return mapRuntimeEventToAgUi(state, event).flatMap((frame) => clientRunFrame(state, frame) ?? []);
}

export function finalizeRunEvents(
  state: StreamTransformState,
  response: Parameters<typeof finalizeAgUiEvents>[1],
): MappedAgUiEvent[] {
  // Closing the run closes its open text span, which is where that span is cited.
  return passageCitationsOf(state).cite(null, finalizeAgUiEvents(state, response));
}
