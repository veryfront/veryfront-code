/**
 * Citations for the knowledge search passages an answer quotes.
 *
 * A knowledge agent quotes its documents word for word. The runtime finds each
 * `search_knowledge` passage the answer quotes, numbers it in the order the answer
 * cites it, puts a `[n]` marker at the end of the sentence the passage backs, and
 * emits one `source-document` per cited passage. Passages the answer does not quote
 * are not sources. No part names the document's path: the source id is opaque and
 * the title comes from the document's frontmatter.
 */
import type { ChatStreamEvent } from "./protocol.ts";
import { lookup as lookupMediaType } from "#veryfront/platform/compat/media-types.ts";
import { fnv1aHash } from "#veryfront/utils/hash-utils.ts";

const SEARCH_KNOWLEDGE_TOOL_NAMES: ReadonlySet<string> = new Set([
  "search_knowledge",
  "veryfront__search_knowledge",
]);

/** Consecutive words an answer sentence must share with a passage to quote it. */
const MIN_QUOTED_WORDS = 5;
/** Longest passage a citation carries. */
export const MAX_CITED_PASSAGE_LENGTH = 2_000;
/** Longest unfinished sentence kept while waiting for its end. */
const MAX_PENDING_SENTENCE_LENGTH = 8_000;
const ELLIPSIS = "…";

const SENTENCE_TERMINATORS = new Set([".", "!", "?", ELLIPSIS]);
const SENTENCE_CLOSERS = new Set(['"', "'", "”", "’", ")", "]", "»", "*", "_"]);
const WORD_PATTERN = /[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu;
const SENTENCE_BOUNDARY_PATTERN = /[.!?…]["'”’)\]»]*\s+/gu;

export type KnowledgePassageSourceDocument = {
  type: "source-document";
  sourceId: string;
  mediaType: string;
  title: string;
  page?: number;
  passage: string;
};

type SearchPassage = {
  sourceId: string;
  mediaType: string;
  title: string;
  page?: number;
  text: string;
  words: string[];
  gramIndex: Map<string, number[]>;
};

type Word = { value: string; start: number; end: number };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function resolveSearchOutput(output: unknown): Record<string, unknown> | null {
  if (typeof output === "string") {
    try {
      return resolveSearchOutput(JSON.parse(output));
    } catch {
      return null;
    }
  }
  if (!isRecord(output)) return null;
  if (isRecord(output.structuredContent)) return output.structuredContent;
  if (isRecord(output.structured_content)) return output.structured_content;
  return output;
}

function words(text: string): Word[] {
  const found: Word[] = [];
  for (const match of text.matchAll(WORD_PATTERN)) {
    const start = match.index ?? 0;
    found.push({
      value: match[0].toLowerCase().replaceAll("’", "'"),
      start,
      end: start + match[0].length,
    });
  }
  return found;
}

function gramKey(values: readonly string[], start: number): string {
  return values.slice(start, start + MIN_QUOTED_WORDS).join(" ");
}

function indexGrams(values: readonly string[]): Map<string, number[]> {
  const index = new Map<string, number[]>();
  for (let start = 0; start + MIN_QUOTED_WORDS <= values.length; start++) {
    const key = gramKey(values, start);
    const positions = index.get(key);
    if (positions) positions.push(start);
    else index.set(key, [start]);
  }
  return index;
}

function frontmatterTitle(frontmatter: unknown): string | null {
  if (!Array.isArray(frontmatter)) return null;
  for (const field of frontmatter) {
    if (!isRecord(field) || field.key !== "title" || typeof field.value !== "string") continue;
    const title = field.value.trim();
    if (title.length > 0) return title;
  }
  return null;
}

function isPage(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1;
}

/** Opaque citation id: stable for the same passage, never the document's path. */
function passageSourceId(path: string, page: number | undefined, text: string): string {
  const identity = `${path}\n${page ?? ""}\n${text}`;
  return `kp_${fnv1aHash(`a:${identity}`)}${fnv1aHash(`b:${identity}`)}`;
}

/** Read the passages a successful `search_knowledge` call returned. */
export function readSearchKnowledgePassages(input: {
  toolName: string | undefined;
  output: unknown;
}): SearchPassage[] {
  if (!input.toolName || !SEARCH_KNOWLEDGE_TOOL_NAMES.has(input.toolName)) return [];
  const output = resolveSearchOutput(input.output);
  if (!output || !Array.isArray(output.data)) return [];

  const passages: SearchPassage[] = [];
  for (const item of output.data) {
    if (!isRecord(item) || typeof item.path !== "string" || !Array.isArray(item.passages)) {
      continue;
    }
    const title = frontmatterTitle(item.frontmatter);
    if (!title) continue;
    const mediaType = lookupMediaType(item.path) ?? "text/plain";
    for (const passage of item.passages) {
      if (!isRecord(passage) || typeof passage.text !== "string") continue;
      const text = passage.text;
      const page = isPage(passage.page) ? passage.page : undefined;
      const values = words(text).map((word) => word.value);
      if (values.length < MIN_QUOTED_WORDS) continue;
      passages.push({
        sourceId: passageSourceId(item.path, page, text),
        mediaType,
        title,
        ...(page === undefined ? {} : { page }),
        text,
        words: values,
        gramIndex: indexGrams(values),
      });
    }
  }
  return passages;
}

function startsMidWord(text: string): boolean {
  return /^\p{Ll}/u.test(text);
}

function endsSentence(text: string): boolean {
  return /[.!?…]["'”’)\]»]*$/u.test(text);
}

function clipToLength(text: string): string {
  if (text.length <= MAX_CITED_PASSAGE_LENGTH) return text;
  const room = MAX_CITED_PASSAGE_LENGTH - ELLIPSIS.length;
  const cut = text.slice(0, room);
  const lastSpace = cut.lastIndexOf(" ");
  return `${(lastSpace > 0 ? cut.slice(0, lastSpace) : cut).trimEnd()}${ELLIPSIS}`;
}

/**
 * Trim a passage to the whole sentences that hold the quoted words, with a leading
 * or trailing `…` where the document text continues. A search passage is a window
 * that can start and end mid-word; the cut words are dropped.
 */
export function trimCitedPassage(text: string, quotedWordIndexes: readonly number[]): string {
  const normalized = text.replace(/\s+/gu, " ").trim();
  const allWords = words(normalized);
  const quoted = quotedWordIndexes.filter((index) => index >= 0 && index < allWords.length);
  if (allWords.length === 0 || quoted.length === 0) return clipToLength(normalized);

  const sentenceStarts = [0];
  for (const boundary of normalized.matchAll(SENTENCE_BOUNDARY_PATTERN)) {
    sentenceStarts.push((boundary.index ?? 0) + boundary[0].length);
  }
  const sentenceOf = (offset: number): number => {
    let sentence = 0;
    while (sentence + 1 < sentenceStarts.length && sentenceStarts[sentence + 1]! <= offset) {
      sentence += 1;
    }
    return sentence;
  };

  const firstSentence = sentenceOf(allWords[Math.min(...quoted)]!.start);
  const lastSentence = sentenceOf(allWords[Math.max(...quoted)]!.start);
  let start = sentenceStarts[firstSentence]!;
  const end = lastSentence + 1 < sentenceStarts.length
    ? sentenceStarts[lastSentence + 1]!
    : normalized.length;

  let leading = start > 0;
  if (start === 0 && startsMidWord(normalized)) {
    const firstWordEnd = allWords[0]!.end;
    start = firstWordEnd;
    leading = true;
  }
  let body = normalized.slice(start, end).trim();
  let trailing = end < normalized.length;
  if (!trailing && !endsSentence(body)) {
    const lastSpace = body.lastIndexOf(" ");
    if (lastSpace > 0) body = body.slice(0, lastSpace);
    trailing = true;
  }
  body = body.replace(/^[\s,;:]+/u, "").replace(/[\s,;:]+$/u, "");
  // "at sea." followed by more text reads "at sea…", not "at sea.…".
  if (trailing && /[^.]\.$/u.test(body)) body = body.slice(0, -1);
  return clipToLength(`${leading ? ELLIPSIS : ""}${body}${trailing ? ELLIPSIS : ""}`);
}

type TextState = { sentence: string; afterTerminator: boolean };

/**
 * Track the passages a run's searches returned and cite the ones the answer
 * quotes. Feed it every chat stream event in order; it returns the events to emit.
 */
export class KnowledgePassageCitations {
  readonly #passages = new Map<string, SearchPassage>();
  readonly #numbers = new Map<string, number>();
  readonly #texts = new Map<string, TextState>();

  /** Rewrite one event: record search passages, mark quoted sentences, add their sources. */
  apply(
    event: ChatStreamEvent,
    toolNameOf: (toolCallId: string) => string | undefined,
  ): ChatStreamEvent[] {
    switch (event.type) {
      case "tool-output-available":
        if (event.preliminary !== true) {
          for (
            const passage of readSearchKnowledgePassages({
              toolName: toolNameOf(event.toolCallId),
              output: event.output,
            })
          ) {
            if (!this.#passages.has(passage.sourceId)) {
              this.#passages.set(passage.sourceId, passage);
            }
          }
        }
        return [event];
      case "text-delta": {
        if (this.#passages.size === 0) return [event];
        const { delta, sources } = this.#scan(event.contentId || event.id, event.delta);
        return [{ ...event, delta }, ...sources];
      }
      case "text-end": {
        const key = event.contentId || event.id;
        const state = this.#texts.get(key);
        this.#texts.delete(key);
        if (!state) return [event];
        const { marker, sources } = this.#cite(state.sentence);
        if (!marker) return [event];
        return [
          {
            type: "text-delta",
            id: event.id,
            ...(event.messageId === undefined ? {} : { messageId: event.messageId }),
            ...(event.contentId === undefined ? {} : { contentId: event.contentId }),
            delta: marker,
          },
          ...sources,
          event,
        ];
      }
      default:
        return [event];
    }
  }

  #scan(key: string, delta: string): { delta: string; sources: ChatStreamEvent[] } {
    let state = this.#texts.get(key);
    if (!state) {
      state = { sentence: "", afterTerminator: false };
      this.#texts.set(key, state);
    }
    const sources: ChatStreamEvent[] = [];
    let output = "";
    let segmentStart = 0;
    for (let index = 0; index < delta.length; index++) {
      const char = delta[index]!;
      const isSpace = /\s/u.test(char);
      if (isSpace && (char === "\n" || state.afterTerminator)) {
        const segment = delta.slice(segmentStart, index);
        const cited = this.#cite(state.sentence + segment);
        output += segment + cited.marker;
        sources.push(...cited.sources);
        segmentStart = index;
        state.sentence = "";
        state.afterTerminator = false;
        continue;
      }
      if (SENTENCE_TERMINATORS.has(char)) state.afterTerminator = true;
      else if (!(state.afterTerminator && SENTENCE_CLOSERS.has(char)) && !isSpace) {
        state.afterTerminator = false;
      }
    }
    const rest = delta.slice(segmentStart);
    output += rest;
    state.sentence = (state.sentence + rest).slice(-MAX_PENDING_SENTENCE_LENGTH);
    return { delta: output, sources };
  }

  #cite(sentence: string): { marker: string; sources: ChatStreamEvent[] } {
    const values = words(sentence).map((word) => word.value);
    if (values.length < MIN_QUOTED_WORDS) return { marker: "", sources: [] };

    const matches: Array<{ passage: SearchPassage; at: number; quoted: Set<number> }> = [];
    for (const passage of this.#passages.values()) {
      let at = -1;
      const quoted = new Set<number>();
      for (let start = 0; start + MIN_QUOTED_WORDS <= values.length; start++) {
        const positions = passage.gramIndex.get(gramKey(values, start));
        if (!positions) continue;
        if (at < 0) at = start;
        for (const position of positions) {
          for (let offset = 0; offset < MIN_QUOTED_WORDS; offset++) quoted.add(position + offset);
        }
      }
      if (at >= 0) matches.push({ passage, at, quoted });
    }
    if (matches.length === 0) return { marker: "", sources: [] };

    matches.sort((left, right) => left.at - right.at);
    const numbers: number[] = [];
    const sources: ChatStreamEvent[] = [];
    for (const { passage, quoted } of matches) {
      let number = this.#numbers.get(passage.sourceId);
      if (number === undefined) {
        number = this.#numbers.size + 1;
        this.#numbers.set(passage.sourceId, number);
        sources.push(toSourceDocument(passage, [...quoted]));
      }
      if (!numbers.includes(number)) numbers.push(number);
    }
    return { marker: `[${numbers.join(", ")}]`, sources };
  }
}

function toSourceDocument(
  passage: SearchPassage,
  quotedWordIndexes: number[],
): KnowledgePassageSourceDocument {
  return {
    type: "source-document",
    sourceId: passage.sourceId,
    mediaType: passage.mediaType,
    title: passage.title,
    ...(passage.page === undefined ? {} : { page: passage.page }),
    passage: trimCitedPassage(passage.text, quotedWordIndexes),
  };
}
