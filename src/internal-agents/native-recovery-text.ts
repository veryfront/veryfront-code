import { privateTextSlice } from "#veryfront/security/private-text.ts";
import { createPrivateSet } from "#veryfront/security/private-set.ts";
import { pushPrivateArray } from "#veryfront/security/private-array.ts";
import { getTextFromMemoryParts } from "#veryfront/agent/memory/memory-interface.ts";
import type { NativeRecoverySnapshot } from "./recovery-snapshot.ts";
type TextRow = { eventType: string; externalSequence: number | null; payload: unknown };
const invalid = () => new Error("Invalid native recovery text stream");
const maxText = 8 * 1024 * 1024;

/** Fold authenticated run events in their original order, starting at the last sealed boundary. */
export function recoverNativeText(events: readonly TextRow[], previousText = ""): string {
  const state = createNativeTextAccumulator(previousText);
  for (let index = 0; index < events.length; index++) state.observe(events[index]!);
  return state.checkpoint();
}

export function createNativeTextAccumulator(previousText: string, completed = false) {
  if (typeof previousText !== "string" || previousText.length > maxText) throw invalid();
  let text = previousText;
  let block: { messageId: string; contentId: string; started: boolean } | undefined;
  function observe(row: TextRow) {
    const type = row.eventType;
    if (
      type !== "TEXT_MESSAGE_START" && type !== "TEXT_MESSAGE_CONTENT" &&
      type !== "TEXT_MESSAGE_END"
    ) return;
    const payload = readTextPayload(row);
    if (type === "TEXT_MESSAGE_START") {
      if (block || payload.role !== "assistant") throw invalid();
      block = { messageId: payload.messageId, contentId: payload.contentId, started: false };
      return;
    }
    if (!block || payload.messageId !== block.messageId || payload.contentId !== block.contentId) {
      throw invalid();
    }
    if (type === "TEXT_MESSAGE_END") {
      block = undefined;
      return;
    }
    if (typeof payload.delta !== "string") throw invalid();
    // A completed continuation only re-presents its already acknowledged response.
    if (!payload.delta || completed) return;
    if (!block.started && text) text += "\n\n";
    text += payload.delta;
    block.started = true;
    if (text.length > maxText) throw invalid();
  }
  return {
    observe,
    checkpoint() {
      if (block) throw invalid();
      return text;
    },
  };
}

function readTextPayload(row: TextRow) {
  const value = row.payload;
  if (
    row.externalSequence === null || !value || typeof value !== "object" || !("type" in value) ||
    value.type !== row.eventType || !("messageId" in value) ||
    typeof value.messageId !== "string" || !("contentId" in value) ||
    typeof value.contentId !== "string"
  ) throw invalid();
  return {
    messageId: value.messageId,
    contentId: value.contentId,
    role: "role" in value ? value.role : undefined,
    delta: "delta" in value ? value.delta : undefined,
  };
}

type Transcript = Pick<NativeRecoverySnapshot, "messages"> & {
  modelTurns: readonly { messageId: string }[];
};
type StoredText = string | { breaks: number[] };

function currentTurnText(snapshot: Transcript) {
  const turns = createPrivateSet<string>();
  for (let index = 0; index < snapshot.modelTurns.length; index++) {
    turns.add(snapshot.modelTurns[index]!.messageId);
  }
  let text = "";
  for (let index = 0; index < snapshot.messages.length; index++) {
    const message = snapshot.messages[index]!;
    if (message.role !== "assistant" || !turns.has(message.id)) continue;
    text += getTextFromMemoryParts(message.parts);
    if (text.length > maxText) throw invalid();
  }
  return text;
}

function skipNewlines(value: string, index: number) {
  while (value[index] === "\n") index++;
  return index;
}

function recordSeparators(
  breaks: number[],
  source: string,
  start: number,
  end: number,
  extra: number,
) {
  if (extra < 0 || extra % 2 !== 0) return false;
  const first = start === 0 ? 1 : start;
  for (let index = 0; index < extra / 2; index++) {
    const position = first + index;
    if (position > end || position >= source.length) return false;
    pushPrivateArray(breaks, position);
  }
  return true;
}

/** Reference existing assistant text only when inserting separators reproduces
 * the complete acknowledged presentation. Interrupted replay may differ. */
export function encodeNativeText(snapshot: Transcript, text: string): StoredText {
  if (text.length > maxText) throw invalid();
  if (text.length < 16) return text;
  const source = currentTurnText(snapshot);
  if (!source || source.length > text.length) return text;
  const breaks: number[] = [];
  let offset = 0;
  let index = 0;
  while (index < source.length) {
    if (source[index] === "\n" || text[offset] === "\n") {
      // A separator and authored whitespace are indistinguishable within
      // one newline run. Preserve its exact length, including at the end.
      const end = skipNewlines(source, index);
      const next = skipNewlines(text, offset);
      if (!recordSeparators(breaks, source, index, end, next - offset - (end - index))) return text;
      index = end;
      offset = next;
      continue;
    }
    if (source[index] !== text[offset]) return text;
    index++;
    offset++;
  }
  return offset === text.length && breaks.length * 8 + 16 < text.length ? { breaks } : text;
}

/** Decode the admitted snapshot field; authority still requires API event verification. */
export function decodeNativeText(snapshot: Transcript & { detachedFinalText: StoredText }): string {
  const stored = snapshot.detachedFinalText;
  if (typeof stored === "string") {
    if (stored.length > maxText) throw invalid();
    return stored;
  }
  const source = currentTurnText(snapshot);
  if (
    !stored || !Array.isArray(stored.breaks) || source.length + 2 * stored.breaks.length > maxText
  ) throw invalid();
  let text = "";
  let start = 0;
  for (let index = 0; index < stored.breaks.length; index++) {
    const end = stored.breaks[index]!;
    if (!Number.isSafeInteger(end) || end <= start || end >= source.length) throw invalid();
    text += privateTextSlice(source, start, end) + "\n\n";
    start = end;
  }
  return text + privateTextSlice(source, start);
}
