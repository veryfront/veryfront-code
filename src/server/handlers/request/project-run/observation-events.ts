import {
  PROVIDER_REQUEST_REJECTED_CODE,
  readProviderRequestRejectionMessage,
} from "#veryfront/provider/runtime-loader/provider-error-diagnostic.ts";
import {
  primordialArrayFilter,
  primordialArrayPush,
  primordialArrayValues,
} from "#veryfront/platform/compat/primordials/array.ts";
import { normalizeConversationRunEvents } from "#veryfront/agent/conversation/run-event-normalization.ts";
import { createPrivateMap } from "#veryfront/security/private-map.ts";
import {
  CURATED_PROVIDER_FAILURE_CODES,
  curatedProviderFailure,
} from "#veryfront/chat/provider-error-registry.ts";
import type { ConversationRunChunkMirror } from "#veryfront/agent/conversation/run-chunk-mirror.ts";
import {
  type AgUiRuntimeStreamEvent,
  createAgUiEncoderState,
  mapRuntimeStreamEventToAgUiEvents,
} from "#veryfront/agent/ag-ui/encoder.ts";
import { buildRuntimeEventRecordedEvent } from "#veryfront/agent/ag-ui/native-run-events.ts";
import { coerceWireEvent } from "#veryfront/agent/ag-ui/sse-parser.ts";
import { recordGenericObservationFailureCode } from "./observation-request.ts";

const ObjectHasOwn = Object.hasOwn;

export type ProjectRunObservationEvent = Record<string, unknown> & { type: string };

const PROJECT_RUN_PUBLIC_PROVIDER_FAILURES = createPrivateMap<
  string,
  { code: string; message: string }
>();
for (const code of primordialArrayValues(CURATED_PROVIDER_FAILURE_CODES)) {
  const failure = curatedProviderFailure(code);
  PROJECT_RUN_PUBLIC_PROVIDER_FAILURES.set(code, { code: failure.code, message: failure.message });
}

function resolveProjectRunObservationError(
  payload: Record<string, unknown>,
): { code?: string; message: string } {
  if (typeof payload.code === "string") {
    const providerFailure = PROJECT_RUN_PUBLIC_PROVIDER_FAILURES.get(payload.code);
    if (providerFailure) return providerFailure;
    if (payload.code === PROVIDER_REQUEST_REJECTED_CODE) {
      // Rebuilt from the status and allowlisted fields only, never forwarded as given.
      const message = readProviderRequestRejectionMessage(payload.message);
      if (message) return { code: PROVIDER_REQUEST_REJECTED_CODE, message };
    }
    if (payload.code === "EMPTY_ASSISTANT_OUTPUT") {
      return {
        code: "EMPTY_ASSISTANT_OUTPUT",
        message: "Agent run produced no assistant-visible output",
      };
    }
    if (payload.code === "AGENT_OUTPUT_SCHEMA_VALIDATION_FAILED") {
      return {
        code: "AGENT_OUTPUT_SCHEMA_VALIDATION_FAILED",
        message: "Agent output failed outputSchema validation",
      };
    }
  }
  recordGenericObservationFailureCode(payload.code);
  return { message: "Provider stream failed" };
}

function encodeProjectRunObservationCandidate(
  type: ReturnType<typeof mapRuntimeStreamEventToAgUiEvents>[number]["event"],
  payload: ReturnType<typeof mapRuntimeStreamEventToAgUiEvents>[number]["payload"],
  encoder: ReturnType<typeof createAgUiEncoderState>,
) {
  if (type === "RunError") {
    return {
      ...buildRuntimeEventRecordedEvent({
        runtime: "veryfront",
        kind: "agent_error",
        value: {
          ...resolveProjectRunObservationError(payload),
          ...(encoder.messageId ? { messageId: encoder.messageId } : {}),
        },
      }).durable,
      ...(ObjectHasOwn(payload, "elapsedMs") ? { elapsedMs: payload.elapsedMs } : {}),
      ...(ObjectHasOwn(payload, "emittedAt") ? { emittedAt: payload.emittedAt } : {}),
    };
  }
  if (type === "ToolCallResult") return { type: "TOOL_CALL_RESULT", ...payload };
  return coerceWireEvent(type, payload);
}

function isPermittedProjectRunObservationEventType(type: string): boolean {
  switch (type) {
    case "RUN_STARTED":
    case "RUN_FINISHED":
    case "RUN_ERROR":
      return false;
    default:
      return true;
  }
}

export function createProjectRunObserver(
  mirror: Pick<ConversationRunChunkMirror, "appendEvents" | "dispose">,
) {
  const encoder = createAgUiEncoderState();
  return async (event: AgUiRuntimeStreamEvent) => {
    try {
      // Parent entry is recorded once by this host boundary; nested agent contexts
      // must not create a second parent execution-start occurrence.
      if (event.type === "data-veryfront.runtime_context") return;
      const events: ProjectRunObservationEvent[] = [];
      for (
        const { event: type, payload } of primordialArrayValues(
          mapRuntimeStreamEventToAgUiEvents(encoder, event),
        )
      ) {
        // The enclosing Task/Workflow owns terminal lifecycle. Retain a nested
        // agent's streamed failure as a native, nonterminal runtime observation.
        const candidate = encodeProjectRunObservationCandidate(type, payload, encoder);
        if (typeof candidate.type !== "string") {
          throw new Error(
            "Invalid encoded project run observation event",
          );
        }
        primordialArrayPush(events, { ...candidate, type: candidate.type });
      }
      const normalized = normalizeConversationRunEvents(
        primordialArrayFilter(
          events,
          (candidate) => isPermittedProjectRunObservationEventType(candidate.type),
        ),
      );
      await mirror.appendEvents(normalized);
    } catch (error) {
      // Encoding and batching failures also lose mandatory evidence, even when
      // project code catches the error before any append reaches the API.
      mirror.dispose();
      throw error;
    }
  };
}
