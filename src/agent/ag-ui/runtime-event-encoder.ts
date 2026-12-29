import {
  type AgUiEncodedEvent,
  type AgUiEncoderState,
  type AgUiEncoderStateOptions,
  type AgUiRunFinishedMetadata,
  type AgUiRuntimeStreamEvent,
  createAgUiEncoderState,
  finalizeAgUiEvents,
  mapRuntimeStreamEventToAgUiEvents,
} from "./encoder.ts";
import { AgUiKnowledgeSearch } from "./passage-citation-frames.ts";
import type { AgentResponse } from "../types.ts";

/** Public API contract for AG-UI runtime event encoder. */
export interface AgUiRuntimeEventEncoder {
  state: AgUiEncoderState;
  encode: (event: AgUiRuntimeStreamEvent) => AgUiEncodedEvent[];
  finalize: (response: AgentResponse | null) => AgUiEncodedEvent[];
}

/** Options accepted by create AG-UI runtime event encoder. */
export interface CreateAgUiRuntimeEventEncoderOptions {
  initialMetadata?: Partial<AgUiRunFinishedMetadata>;
  /**
   * Timing clocks forwarded verbatim to the encoder state. A single object so
   * that adding a clock is one edit in `AgUiEncoderStateOptions`, not a
   * sweep through every wrapper that happens to sit in between.
   */
  timing?: AgUiEncoderStateOptions;
}

/** Create AG-UI runtime event encoder. */
export function createAgUiRuntimeEventEncoder(
  options: CreateAgUiRuntimeEventEncoderOptions = {},
): AgUiRuntimeEventEncoder {
  return createRuntimeEncoder(options, "client");
}

/** @internal Only the in-process eval transport consumes the full tool trace. */
export function createRuntimeEncoder(
  options: CreateAgUiRuntimeEventEncoderOptions,
  audience: "client" | "eval",
): AgUiRuntimeEventEncoder {
  const state = createAgUiEncoderState(options.timing ?? {});
  const search = new AgUiKnowledgeSearch();
  const toolInputs = new Map<string, unknown>();

  Object.assign(state.metadata, options.initialMetadata ?? {});

  return {
    state,
    encode: (event) => {
      if (
        (event.type === "tool-input-available" || event.type === "tool-input-error") &&
        typeof event.toolCallId === "string"
      ) {
        toolInputs.set(event.toolCallId, event.input);
      }

      const encodedEvents = mapRuntimeStreamEventToAgUiEvents(state, event).map((next) => {
        if (
          next.event !== "ToolCallResult" ||
          typeof next.payload.toolCallId !== "string" ||
          !toolInputs.has(next.payload.toolCallId)
        ) {
          return next;
        }

        return {
          ...next,
          payload: {
            ...next.payload,
            input: toolInputs.get(next.payload.toolCallId),
          },
        };
      });

      if (
        (event.type === "tool-output-available" ||
          event.type === "tool-output-error" ||
          event.type === "tool-output-denied") &&
        typeof event.toolCallId === "string"
      ) {
        toolInputs.delete(event.toolCallId);
      }

      if (audience === "eval") return encodedEvents;
      search.observe(event);
      return encodedEvents.flatMap((frame) => search.clientFrame(frame) ?? []);
    },
    finalize: (response) => finalizeAgUiEvents(state, response),
  };
}
