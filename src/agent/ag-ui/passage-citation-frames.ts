/**
 * Passage citations for a runtime event stream that is encoded straight to AG-UI,
 * without the chat UI message stream.
 *
 * The step reads the frames the AG-UI encoder emits, not the runtime events: the
 * encoder alone decides which text span an event belongs to, when a span closes and
 * which id a source carries. A span's marker and its sources therefore land before
 * the span's `TextMessageEnd`, however the span was closed, and `[n]` counts the
 * `UrlCited` and `DocumentCited` frames the client receives.
 *
 * Frames in, frames out: the step reads nothing from the encoder's state, which has
 * already moved on to the next message when the frames that close a span arrive.
 */
import {
  isKnowledgeSearchTool,
  KnowledgePassageCitations,
  resolveSearchOutput,
} from "#veryfront/chat/knowledge-passage-citations.ts";
import type { ChatStreamEvent } from "#veryfront/chat/protocol.ts";
import {
  AG_UI_EVENT_TIMING_STAMP_FIELDS as TIMING_FIELDS,
  type AgUiEncodedEvent,
  type AgUiRuntimeStreamEvent,
} from "./encoder.ts";
import { buildNativeRunEventFrame } from "./native-run-events.ts";

function searchSummary(payload: AgUiEncodedEvent["payload"]) {
  if (payload.isError) return { error: "Knowledge search failed" };
  const output = resolveSearchOutput(payload.content);
  if (!Array.isArray(output?.data)) return {};
  return { count: output.mode === "browse" ? 0 : output.data.length };
}

/**
 * Both chat and raw runtime streams expose tool progress. Keep the search
 * itself server-side: arguments can name lookup targets, and results include
 * paths, upload metadata and uncited hits. The matcher reads the original event.
 */
export class AgUiKnowledgeSearch {
  readonly #names = new Map<string, string>();
  readonly toolNameOf = (id: string) => this.#names.get(id);

  observe(event: AgUiRuntimeStreamEvent): void {
    const { toolCallId, toolName } = event;
    if (typeof toolCallId !== "string") return;
    // Keep names through replayed results. A fresh start may reuse an ID.
    if (event.type === "tool-input-start") this.#names.delete(toolCallId);
    if (
      typeof toolName === "string" &&
      (event.type.startsWith("tool-input-") || !this.#names.has(toolCallId) ||
        isKnowledgeSearchTool(toolName))
    ) {
      this.#names.set(toolCallId, toolName);
    }
  }

  clientFrame(frame: AgUiEncodedEvent): AgUiEncodedEvent | undefined {
    if (frame.event !== "ToolCallArgs" && frame.event !== "ToolCallResult") return frame;
    const id = frame.payload.toolCallId;
    const name = typeof id === "string" && this.#names.get(id);
    // A resumed stream may start mid-call. Never assume an orphan is public.
    if (!name || name === "unknown") return undefined;
    if (!isKnowledgeSearchTool(name)) return frame;
    if (frame.event === "ToolCallArgs") return undefined;
    const { input: _input, ...payload } = frame.payload;
    return { ...frame, payload: { ...payload, content: searchSummary(payload) } };
  }
}

/** The message and content a text span's `TextMessageStart` frame names. */
interface SpanIdentity {
  messageId: unknown;
  contentId: unknown;
}

/** Cites the knowledge search passages an AG-UI run stream quotes. */
export class AgUiPassageCitations {
  readonly #citations = new KnowledgePassageCitations();
  readonly search = new AgUiKnowledgeSearch();
  /**
   * The encoder has one text span open at a time, from `TextMessageStart` to
   * `TextMessageEnd`: every text frame in between belongs to it, whatever ids it carries.
   */
  #spanCount = 0;
  /**
   * The ids of the latest span's start. Its text went there, so its marker and sources
   * do too, even when the encoder's end frame names the message it switched to.
   */
  #span: SpanIdentity = { messageId: undefined, contentId: undefined };
  /** The timing fields of the latest frame, which the frames the step adds carry too. */
  #timing: Record<string, unknown> = {};

  #spanId(): string {
    return "span:" + this.#spanCount;
  }

  /**
   * Rewrite the frames the encoder emitted for one runtime event. Pass `null` for the
   * frames that close the run, which no runtime event produced.
   */
  cite(event: AgUiRuntimeStreamEvent | null, frames: AgUiEncodedEvent[]): AgUiEncodedEvent[] {
    if (event) this.search.observe(event);
    const cited = frames.flatMap((frame) => this.#citeFrame(frame));
    // The search result is read after its frames: a text span the tool call closed
    // is cited from the passages known while it was written.
    return event ? [...cited, ...this.#recordToolEvent(event)] : cited;
  }

  #recordToolEvent(event: AgUiRuntimeStreamEvent): AgUiEncodedEvent[] {
    const { toolCallId } = event;
    if (typeof toolCallId !== "string") return [];
    if (event.type !== "tool-output-available") return [];
    const applied = this.#citations.apply({
      type: "tool-output-available",
      toolCallId,
      output: event.output,
      ...(event.preliminary === true ? { preliminary: true } : {}),
    }, this.search.toolNameOf);
    return this.#sourceFrames(applied);
  }

  #citeFrame(frame: AgUiEncodedEvent): AgUiEncodedEvent[] {
    const { payload } = frame;
    this.#timing = Object.fromEntries(
      TIMING_FIELDS.filter((field) => payload[field] !== undefined)
        .map((field) => [field, payload[field]]),
    );
    switch (frame.event) {
      case "TextMessageStart":
        this.#spanCount += 1;
        this.#span = { messageId: payload.messageId, contentId: payload.contentId };
        return [frame];
      case "TextMessageContent": {
        if (typeof payload.delta !== "string") return [frame];
        const applied = this.#citations.apply(
          { type: "text-delta", id: this.#spanId(), delta: payload.delta },
          this.search.toolNameOf,
        );
        const delta = applied.map((event) => event.type === "text-delta" ? event.delta : "")
          .join("");
        return [{ ...frame, payload: { ...payload, delta } }];
      }
      case "TextMessageEnd": {
        const applied = this.#citations.apply(
          { type: "text-end", id: this.#spanId() },
          this.search.toolNameOf,
        );
        const marker = applied.map((event) => event.type === "text-delta" ? event.delta : "")
          .join("");
        const markerFrames = marker
          ? this.#stamped([{
            event: "TextMessageContent",
            payload: { ...this.#span, delta: marker },
          }])
          : [];
        return [...markerFrames, ...this.#sourceFrames(applied), frame];
      }
      case "UrlCited":
      case "DocumentCited": {
        if (typeof payload.sourceId !== "string") return [frame];
        // Counted under the id the client receives; passages cited earlier come first.
        const applied = this.#citations.apply(
          { type: "source-url", sourceId: payload.sourceId, url: "" },
          this.search.toolNameOf,
        );
        return [...this.#sourceFrames(applied.slice(0, -1)), frame];
      }
      default:
        return [frame];
    }
  }

  /**
   * The `DocumentCited` frames for the passage sources the step emitted. A source is
   * emitted while its span is open or as it closes, so it belongs to that span's message.
   */
  #sourceFrames(events: ChatStreamEvent[]): AgUiEncodedEvent[] {
    const { messageId } = this.#span;
    const frames: AgUiEncodedEvent[] = [];
    for (const event of events) {
      if (event.type !== "source-document") continue;
      const native = buildNativeRunEventFrame({
        name: event.type,
        value: event,
        parentMessageId: typeof messageId === "string" ? messageId : null,
      });
      if (native) frames.push(native.live);
    }
    return this.#stamped(frames);
  }

  /** Stamp added frames with the timing of the frame they are sent beside. */
  #stamped(frames: AgUiEncodedEvent[]): AgUiEncodedEvent[] {
    const timing = this.#timing;
    return frames.map((frame) => ({ ...frame, payload: { ...frame.payload, ...timing } }));
  }
}
