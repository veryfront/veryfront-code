/**
 * Passage citations for a runtime event stream that is encoded straight to AG-UI,
 * without the chat UI message stream.
 *
 * The step reads the frames the AG-UI encoder emits, not the runtime events: the
 * encoder alone decides which text span an event belongs to, when a span closes and
 * which id a source carries. A span's marker and its sources therefore land before
 * the span's `TextMessageEnd`, however the span was closed, and `[n]` counts the
 * `UrlCited` and `DocumentCited` frames the client receives.
 */
import { KnowledgePassageCitations } from "#veryfront/chat/knowledge-passage-citations.ts";
import type { ChatStreamEvent } from "#veryfront/chat/protocol.ts";
import {
  type AgUiEncodedEvent,
  type AgUiEncoderState,
  type AgUiRuntimeStreamEvent,
  stampAgUiEventTiming,
} from "./encoder.ts";
import { buildNativeRunEventFrame } from "./native-run-events.ts";

/** Cites the knowledge search passages an AG-UI run stream quotes. */
export class AgUiPassageCitations {
  readonly #citations = new KnowledgePassageCitations();
  readonly #toolNames = new Map<string, string>();
  readonly #toolNameOf = (toolCallId: string) => this.#toolNames.get(toolCallId);
  /**
   * The encoder has one text span open at a time, from `TextMessageStart` to
   * `TextMessageEnd`: every text frame in between belongs to it, whatever ids it carries.
   */
  #spanCount = 0;

  #spanId(): string {
    return "span:" + this.#spanCount;
  }

  /**
   * Rewrite the frames the encoder emitted for one runtime event. Pass `null` for the
   * frames that close the run, which no runtime event produced.
   */
  cite(
    state: AgUiEncoderState,
    event: AgUiRuntimeStreamEvent | null,
    frames: AgUiEncodedEvent[],
  ): AgUiEncodedEvent[] {
    const cited = frames.flatMap((frame) => this.#citeFrame(state, frame));
    // The search result is read after its frames: a text span the tool call closed
    // is cited from the passages known while it was written.
    return event ? [...cited, ...this.#recordToolEvent(state, event)] : cited;
  }

  #recordToolEvent(state: AgUiEncoderState, event: AgUiRuntimeStreamEvent): AgUiEncodedEvent[] {
    const { toolCallId, toolName } = event;
    if (typeof toolCallId !== "string") return [];
    if (typeof toolName === "string") this.#toolNames.set(toolCallId, toolName);
    if (event.type !== "tool-output-available") return [];
    const applied = this.#citations.apply({
      type: "tool-output-available",
      toolCallId,
      output: event.output,
      ...(event.preliminary === true ? { preliminary: true } : {}),
    }, this.#toolNameOf);
    return this.#sourceFrames(state, applied);
  }

  #citeFrame(state: AgUiEncoderState, frame: AgUiEncodedEvent): AgUiEncodedEvent[] {
    const { payload } = frame;
    switch (frame.event) {
      case "TextMessageStart":
        this.#spanCount += 1;
        return [frame];
      case "TextMessageContent": {
        if (typeof payload.delta !== "string") return [frame];
        const applied = this.#citations.apply(
          { type: "text-delta", id: this.#spanId(), delta: payload.delta },
          this.#toolNameOf,
        );
        const delta = applied.map((event) => event.type === "text-delta" ? event.delta : "")
          .join("");
        return [{ ...frame, payload: { ...payload, delta } }];
      }
      case "TextMessageEnd": {
        const applied = this.#citations.apply(
          { type: "text-end", id: this.#spanId() },
          this.#toolNameOf,
        );
        const marker = applied.map((event) => event.type === "text-delta" ? event.delta : "")
          .join("");
        const { messageId, contentId } = payload;
        const markerFrames = marker
          ? stampAgUiEventTiming(state, [{
            event: "TextMessageContent",
            payload: { messageId, contentId, delta: marker },
          }])
          : [];
        return [...markerFrames, ...this.#sourceFrames(state, applied), frame];
      }
      case "UrlCited":
      case "DocumentCited": {
        if (typeof payload.sourceId !== "string") return [frame];
        // Counted under the id the client receives; passages cited earlier come first.
        const applied = this.#citations.apply(
          { type: "source-url", sourceId: payload.sourceId, url: "" },
          this.#toolNameOf,
        );
        return [...this.#sourceFrames(state, applied.slice(0, -1)), frame];
      }
      default:
        return [frame];
    }
  }

  /** The `DocumentCited` frames for the passage sources the step emitted. */
  #sourceFrames(state: AgUiEncoderState, events: ChatStreamEvent[]): AgUiEncodedEvent[] {
    const frames: AgUiEncodedEvent[] = [];
    for (const event of events) {
      if (event.type !== "source-document") continue;
      const native = buildNativeRunEventFrame({
        name: event.type,
        value: event,
        parentMessageId: state.messageId,
      });
      if (native) frames.push(native.live);
    }
    return stampAgUiEventTiming(state, frames);
  }
}
