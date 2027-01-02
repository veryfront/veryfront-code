/**
 * Citations for the knowledge search passages an answer quotes.
 *
 * A knowledge agent quotes its documents word for word. The runtime finds each
 * `search_knowledge` passage the answer quotes, numbers it in the order the answer
 * cites it, puts a `[n]` marker at the end of the sentence the passage backs, and
 * emits one `source-document` per cited passage. Passages the answer does not quote
 * are not sources. No part names the document's path: the source id is opaque and
 * the title comes from the document's frontmatter or file name.
 */
import { stripFrontmatter } from "../knowledge/content-passages.ts";
import { knowledgeCitationTitle, knowledgeFilenameTitle } from "./knowledge-source-document.ts";
import type { ChatStreamEvent } from "./protocol.ts";
import { lookup as lookupMediaType } from "#veryfront/platform/compat/media-types.ts";
import { fnv1aHash } from "#veryfront/utils/hash-utils.ts";

/** The two knowledge search names understood by the citation matcher. */
export function isKnowledgeSearchTool(
  name: unknown,
): name is "search_knowledge" | "veryfront__search_knowledge" {
  return name === "search_knowledge" || name === "veryfront__search_knowledge";
}

/** Consecutive words an answer sentence must share with a passage to quote it. */
const MIN_QUOTED_WORDS = 6;
/** Words of at least this length in a quoted run, so common phrases never cite. */
const MIN_CONTENT_WORDS = 3;
const MIN_CONTENT_WORD_LENGTH = 4;
/** Longest passage a citation carries. */
export const MAX_CITED_PASSAGE_LENGTH = 2_000;
/** Longest unfinished sentence or line kept while waiting for its end. */
const MAX_PENDING_TEXT_LENGTH = 8_000;
const ELLIPSIS = "…";

const SENTENCE_TERMINATORS: ReadonlySet<string> = new Set([".", "!", "?", ELLIPSIS]);
/** A reference abbreviation whose period does not end the sentence: "(p. 52)", "pp.", "ch.". */
const REFERENCE_ABBREVIATION = /(?:^|[\s([])(?:p|pp|ch|chap|vol|fig|cf)\.$/i;
const SENTENCE_CLOSERS: ReadonlySet<string> = new Set([
  '"',
  "'",
  "”",
  "’",
  ")",
  "]",
  "»",
  "*",
  "_",
]);
const WORD_PATTERN = /[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu;
const WHITESPACE_PATTERN = /\s/u;
const TRIMMED_EDGE_CHARACTERS: ReadonlySet<string> = new Set([" ", ",", ";", ":"]);

/** A citation the runtime emits for one quoted search passage. */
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
  bodySourceId?: string;
  mediaType: string;
  title: string;
  page?: number;
  text: string;
  gramIndex: Map<string, number[]>;
  exactQuote?: boolean;
};

type Word = { value: string; start: number; end: number };

type TextIds = { id: string; messageId?: string; contentId?: string };

type TextState = {
  ids: TextIds;
  sentence: string;
  line: string;
  afterTerminator: boolean;
  /** The open code fence: its delimiter, such as "~~~~", and its blockquote depth. */
  fence: { delimiter: string; quoteDepth: number } | null;
  /** Backticks that opened the inline code span; kept across sentence ends and soft breaks. */
  codeSpan: number;
  /** Backticks just seen, settled once another character follows them. */
  backtickRun: number;
  /** The last character was a backslash that escapes the next one, outside code. */
  escaped: boolean;
  /**
   * The last words of the sentence before, when it ended without a citation, so a quote
   * across a period that ends no sentence, as in "Dr. Smith", still matches.
   */
  carried: string;
  /** The sentence started inside an inline code span, so its words are code. */
  sentenceInCode: boolean;
};

type Citation = { passage: SearchPassage; quoted: Set<number>; emitted: boolean };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Read the result page from a direct, serialized or MCP-wrapped search. */
export function resolveSearchOutput(output: unknown): Record<string, unknown> | null {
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

/** The text from the last words a quote across a sentence end could start with. */
function lastWords(text: string): string {
  const found = words(text);
  const first = found.at(-(MIN_QUOTED_WORDS - 1)) ?? found[0];
  return first ? text.slice(first.start) + " " : "";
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

function gramKey(values: readonly string[], start: number): string | null {
  const gram = values.slice(start, start + MIN_QUOTED_WORDS);
  const contentWords = gram.filter((value) => value.length >= MIN_CONTENT_WORD_LENGTH).length;
  return contentWords >= MIN_CONTENT_WORDS ? gram.join(" ") : null;
}

function indexGrams(values: readonly string[]): Map<string, number[]> {
  const index = new Map<string, number[]>();
  for (let start = 0; start + MIN_QUOTED_WORDS <= values.length; start++) {
    const key = gramKey(values, start);
    if (key === null) continue;
    const positions = index.get(key) ?? [];
    positions.push(start);
    index.set(key, positions);
  }
  return index;
}

function passageTitle(path: string, frontmatter: unknown): string | null {
  if (!Array.isArray(frontmatter)) return knowledgeFilenameTitle(path);
  const field = (key: string): string | undefined => {
    for (const item of frontmatter) {
      if (!isRecord(item) || item.key !== key || typeof item.value !== "string") continue;
      const value = item.value.trim();
      if (value) return value;
    }
    return undefined;
  };
  const title = field("title");
  const uploadId = field("source_upload_id");
  return title
    ? knowledgeCitationTitle(title, field("source"), uploadId)
    : knowledgeFilenameTitle(path, uploadId);
}

function isPage(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1;
}

/** Opaque citation id: stable for the same passage, never the document's path. */
function passageSourceId(path: string, page: number | undefined, text: string): string {
  const identity = path + "\n" + String(page ?? "") + "\n" + text;
  return "kp_" + fnv1aHash("a:" + identity) + fnv1aHash("b:" + identity);
}

function searchPassage(path: string, title: string, text: string, page?: number): SearchPassage {
  return {
    sourceId: passageSourceId(path, page, text),
    mediaType: lookupMediaType(path) ?? "text/plain",
    title,
    ...(page === undefined ? {} : { page }),
    text,
    gramIndex: indexGrams(words(text).map((word) => word.value)),
  };
}

function readItemPassages(item: unknown): SearchPassage[] {
  if (!isRecord(item) || typeof item.path !== "string" || !Array.isArray(item.passages)) {
    return [];
  }
  const title = passageTitle(item.path, item.frontmatter);
  if (!title) return [];
  const passages: SearchPassage[] = [];
  for (const passage of item.passages) {
    if (!isRecord(passage) || typeof passage.text !== "string") continue;
    const page = isPage(passage.page) ? passage.page : undefined;
    const candidate = searchPassage(item.path, title, passage.text, page);
    // A vector hit can include the document title while a text hit starts at the body.
    const heading = /^# ([^\r\n]+)\r?\n\r?\n/u.exec(passage.text);
    if (heading?.[1] === title) {
      candidate.bodySourceId = passageSourceId(
        item.path,
        page,
        passage.text.slice(heading[0].length),
      );
    }
    if (candidate.gramIndex.size > 0) passages.push(candidate);
  }
  return passages;
}

// Exact path lookups return the document instead of search windows. Keep only a
// bounded index of quotable phrases. Emit only the span the answer quoted.
const MAX_DOCUMENT_CHARS = 32_768;
const MAX_RUN_DOCUMENT_CHARS = 65_536;
type PassageMatch = { passage: SearchPassage; at: number; quoted: number[] };

type ExactDocument = {
  path: string;
  title: string;
  text: string;
  tokens: Word[];
  index: Map<string, number[]>;
};

function exactDocument(
  output: unknown,
  remaining: number,
  documents: ReadonlyMap<string, ExactDocument>,
): ExactDocument | undefined {
  const result = resolveSearchOutput(output);
  if (result?.mode !== "search" || !Array.isArray(result.data) || result.data.length !== 1) return;
  const item = result.data[0];
  if (
    !isRecord(item) || typeof item.path !== "string" || typeof item.content !== "string" ||
    item.passages !== undefined || !Array.isArray(item.matched_fields) ||
    !item.matched_fields.includes("path")
  ) return;
  const title = passageTitle(item.path, item.frontmatter);
  if (!title) return;
  const body = stripFrontmatter(item.content);
  // Reuse the space already reserved for this path when comparing or replacing its index.
  const prior = documents.get(item.path);
  const capacity = remaining + (prior?.text.length ?? 0);
  const text = body.slice(0, Math.min(capacity, MAX_DOCUMENT_CHARS));
  if (!text || (text === prior?.text && title === prior.title)) return;
  const tokens = words(text);
  const index = indexGrams(tokens.map((word) => word.value));
  for (const [key, positions] of index) {
    const local = positions.filter((i) => {
      const phrase = text.slice(tokens[i]!.start, tokens[i + MIN_QUOTED_WORDS - 1]!.end);
      return !/\n\s*\n/.test(phrase);
    });
    if (local.length) index.set(key, local);
    else index.delete(key);
  }
  if (index.size > 0) return { path: item.path, title, text, tokens, index };
}

function quotedPassage(doc: ExactDocument, position: number, length: number): SearchPassage {
  const from = doc.tokens[position]!.start;
  const to = doc.tokens[position + length - 1]!.end;
  const punctuation = SENTENCE_TERMINATORS.has(doc.text[to] ?? "") ? 1 : 0;
  const text = doc.text.slice(from, to + punctuation);
  return { ...searchPassage(doc.path, doc.title, text), exactQuote: true };
}

/** Overlapping six-word matches belong to one quote. A ranked hit covers that quote only. */
function documentMatches(
  doc: ExactDocument,
  values: readonly string[],
  ranked: readonly SearchPassage[],
): PassageMatch[] {
  const quotes: Array<{ start: number; end: number; positions: number[]; covered: boolean }> = [];
  for (let i = 0; i + MIN_QUOTED_WORDS <= values.length; i++) {
    const key = gramKey(values, i);
    if (!key) continue;
    const positions = doc.index.get(key);
    if (!positions) continue;
    const quote = quotes.at(-1);
    const covered = ranked.some((passage) => passage.gramIndex.has(key));
    const end = i + MIN_QUOTED_WORDS;
    if (quote && i < quote.end) {
      // Extend only occurrences that also overlap at the same place in the document.
      const shift = i - quote.start;
      const starts = new Set(positions);
      const aligned = quote.positions.filter((start) => starts.has(start + shift));
      if (aligned.length) {
        quote.end = end;
        quote.positions = aligned;
        quote.covered ||= covered;
        continue;
      }
    }
    quotes.push({ start: i, end, positions, covered });
  }

  const matches = [];
  for (const { start, end, positions, covered } of quotes) {
    if (covered) continue;
    const passage = quotedPassage(doc, positions[0]!, end - start);
    matches.push({ passage, at: start, quoted: [] });
  }
  return matches;
}

/** Read the passages a successful `search_knowledge` call returned. */
export function readSearchKnowledgePassages(input: {
  toolName: string | undefined;
  output: unknown;
}): SearchPassage[] {
  if (!isKnowledgeSearchTool(input.toolName)) return [];
  const output = resolveSearchOutput(input.output);
  if (!output || !Array.isArray(output.data)) return [];
  return output.data.flatMap(readItemPassages);
}

function stripClosers(text: string): string {
  let end = text.length;
  while (end > 0 && SENTENCE_CLOSERS.has(text[end - 1]!)) end -= 1;
  return text.slice(0, end);
}

function endsSentence(text: string): boolean {
  const last = stripClosers(text).at(-1);
  return last !== undefined && SENTENCE_TERMINATORS.has(last);
}

/** Offsets where each sentence of the text starts. */
function sentenceStarts(text: string): number[] {
  const starts = [0];
  let afterTerminator = false;
  for (let index = 0; index < text.length; index++) {
    const char = text[index]!;
    if (afterTerminator && char === " ") {
      starts.push(index + 1);
      afterTerminator = false;
    } else if (SENTENCE_TERMINATORS.has(char)) {
      afterTerminator = true;
    } else if (!(afterTerminator && SENTENCE_CLOSERS.has(char))) {
      afterTerminator = false;
    }
  }
  return starts;
}

function sentenceAt(starts: readonly number[], offset: number): number {
  let sentence = 0;
  while (sentence + 1 < starts.length && starts[sentence + 1]! <= offset) sentence += 1;
  return sentence;
}

function trimEdges(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && TRIMMED_EDGE_CHARACTERS.has(text[start]!)) start += 1;
  while (end > start && TRIMMED_EDGE_CHARACTERS.has(text[end - 1]!)) end -= 1;
  return text.slice(start, end);
}

function clipToLength(text: string): string {
  if (text.length <= MAX_CITED_PASSAGE_LENGTH) return text;
  const cut = text.slice(0, MAX_CITED_PASSAGE_LENGTH - ELLIPSIS.length);
  const lastSpace = cut.lastIndexOf(" ");
  return (lastSpace > 0 ? cut.slice(0, lastSpace) : cut).trimEnd() + ELLIPSIS;
}

/**
 * Trim a passage to the whole sentences that hold the quoted words, with a leading
 * or trailing `…` where the document text continues. A search passage is a window
 * that can start and end mid-word; the cut words are dropped.
 */
export function trimCitedPassage(text: string, quotedWordIndexes: readonly number[]): string {
  const normalized = text.replaceAll(/\s+/gu, " ").trim();
  const allWords = words(normalized);
  const quoted = quotedWordIndexes.filter((index) => index >= 0 && index < allWords.length);
  if (allWords.length === 0 || quoted.length === 0) return clipToLength(normalized);

  const starts = sentenceStarts(normalized);
  const firstSentence = sentenceAt(starts, allWords[Math.min(...quoted)]!.start);
  const lastSentence = sentenceAt(starts, allWords[Math.max(...quoted)]!.start);
  let start = starts[firstSentence]!;
  const end = starts[lastSentence + 1] ?? normalized.length;

  // A window that starts mid-sentence starts with a lowercase, possibly cut, word.
  const startsMidWord = start === 0 && /^\p{Ll}/u.test(normalized);
  if (startsMidWord) start = allWords[0]!.end;
  const leading = start > 0;

  let body = normalized.slice(start, end).trim();
  let trailing = end < normalized.length;
  if (!trailing && !endsSentence(body)) {
    const lastSpace = body.lastIndexOf(" ");
    if (lastSpace > 0) body = body.slice(0, lastSpace);
    trailing = true;
  }
  body = trimEdges(body);
  // "at sea." followed by more text reads "at sea…", not "at sea.…".
  if (trailing && body.endsWith(".") && !body.endsWith("..")) body = body.slice(0, -1);
  return clipToLength((leading ? ELLIPSIS : "") + body + (trailing ? ELLIPSIS : ""));
}

const BLOCKQUOTE_MARKER = /^ {0,3}> ?/u;
const LIST_ITEM_MARKER = /^ {0,3}(?:[-*+]|\d{1,9}[.)])[ \t]+/u;

/** A line without its blockquote markers, such as "> > ". */
function withoutBlockquote(line: string): string {
  return line.replace(/^(?: {0,3}> ?)+/u, "");
}

type FenceLine = {
  delimiter: string;
  rest: string;
  /** Blockquote markers before the fence, as in "> > ~~~". */
  quoteDepth: number;
  /** The fence opens a list item, as in "- ~~~". */
  listItem: boolean;
};

/** A code fence line with the containers it sits in, or null when the line is no fence. */
function fenceLine(line: string): FenceLine | null {
  let rest = line;
  let quoteDepth = 0;
  let listItem = false;
  for (;;) {
    const quote = BLOCKQUOTE_MARKER.exec(rest);
    const marker = quote ?? LIST_ITEM_MARKER.exec(rest);
    if (!marker) break;
    if (quote) quoteDepth += 1;
    else listItem = true;
    rest = rest.slice(marker[0].length);
  }
  const match = /^\s*(`{3,}|~{3,})(.*)$/u.exec(rest);
  return match ? { delimiter: match[1]!, rest: match[2]!, quoteDepth, listItem } : null;
}

/** Open or close a code fence at a fence line; returns whether the line is one. */
function trackFenceLine(state: TextState): boolean {
  const fence = fenceLine(state.line);
  if (!fence) return false;
  if (state.fence === null) {
    state.fence = { delimiter: fence.delimiter, quoteDepth: fence.quoteDepth };
    return true;
  }
  // Only a line in the opening fence's blockquote, with no new list item, carrying the
  // opening character at least as many times and nothing after it closes the fence.
  const open = state.fence;
  const closes = fence.quoteDepth === open.quoteDepth && !fence.listItem &&
    fence.delimiter.startsWith(open.delimiter.charAt(0)) &&
    fence.delimiter.length >= open.delimiter.length && fence.rest.trim().length === 0;
  if (closes) state.fence = null;
  return true;
}

function isTableLine(line: string): boolean {
  return withoutBlockquote(line).trimStart().startsWith("|");
}

/**
 * Whether a line is indented as a Markdown code block: four spaces or a tab. Indented
 * prose inside a list reads the same; it loses its marker rather than risk one in code.
 */
function isIndentedCodeLine(line: string): boolean {
  return /^(?: {4}| {0,3}\t)/u.test(withoutBlockquote(line));
}

function newTextState(ids: TextIds): TextState {
  return {
    ids,
    sentence: "",
    line: "",
    afterTerminator: false,
    fence: null,
    codeSpan: 0,
    backtickRun: 0,
    sentenceInCode: false,
    escaped: false,
    carried: "",
  };
}

/**
 * Settle the backticks just seen: a run opens an inline code span, and only a run of
 * the same length closes it.
 */
function settleBacktickRun(state: TextState): void {
  const run = state.backtickRun;
  if (run === 0) return;
  state.backtickRun = 0;
  if (state.fence !== null || isIndentedCodeLine(state.line)) return;
  if (state.codeSpan === 0) state.codeSpan = run;
  else if (state.codeSpan === run) state.codeSpan = 0;
}

/**
 * Whether the sentence ending here holds prose outside code and tables, so a marker
 * may follow it.
 */
function isCitableText(state: TextState): boolean {
  settleBacktickRun(state);
  return state.fence === null && state.codeSpan === 0 && !state.sentenceInCode &&
    !isTableLine(state.line) && !isIndentedCodeLine(state.line);
}

/** Whether a line end closes a sentence that may carry a marker. */
function lineEndCanCite(state: TextState): boolean {
  settleBacktickRun(state);
  if (trackFenceLine(state)) {
    state.codeSpan = 0;
    return false;
  }
  // A blank line ends the paragraph, and an inline code span cannot cross it.
  if (state.line.trim().length === 0) state.codeSpan = 0;
  return isCitableText(state);
}

function sentenceEndCanCite(state: TextState): boolean {
  return state.afterTerminator && isCitableText(state);
}

function trackCharacter(state: TextState, char: string, isSpace: boolean): void {
  if (char === "`" && !state.escaped) state.backtickRun += 1;
  else settleBacktickRun(state);
  // Inside code a backslash is literal; outside it escapes the next character.
  state.escaped = char === "\\" && !state.escaped && state.codeSpan === 0 &&
    state.fence === null;
  if (SENTENCE_TERMINATORS.has(char)) {
    state.afterTerminator = !(char === "." && REFERENCE_ABBREVIATION.test(state.line));
  } else if (!isSpace && !(state.afterTerminator && SENTENCE_CLOSERS.has(char))) {
    state.afterTerminator = false;
  }
}

/**
 * Track the passages a run's searches returned and cite the ones the answer
 * quotes. Feed it every chat stream event in order; it returns the events to emit.
 * Passage numbers continue after the sources the message already lists, so `[n]`
 * names the n-th source the message shows.
 */
export class KnowledgePassageCitations {
  readonly #documents = new Map<string, ExactDocument>();
  #remainingDocumentChars = MAX_RUN_DOCUMENT_CHARS;
  readonly #passages = new Map<string, SearchPassage>();
  readonly #citations = new Map<string, Citation>();
  readonly #texts = new Map<string, TextState>();
  /** Every source of the message, in the order the message lists it. */
  readonly #sourceIds: string[] = [];

  /** Count a source the stream emits outside `apply`, such as a derived document. */
  noteSource(sourceId: string): void {
    if (!this.#sourceIds.includes(sourceId)) this.#sourceIds.push(sourceId);
  }

  /** Rewrite one event: record search passages, mark quoted sentences, add their sources. */
  apply(
    event: ChatStreamEvent,
    toolNameOf: (toolCallId: string) => string | undefined,
  ): ChatStreamEvent[] {
    switch (event.type) {
      case "tool-output-available": {
        // A final output ends the text before it, which is cited from the passages known
        // while it was written. A preliminary one ends no text: neither encoder closes it.
        const closed = event.preliminary === true ? this.#flushSources() : this.finish();
        if (event.preliminary !== true) this.#record(toolNameOf(event.toolCallId), event.output);
        // A source derived from this output follows it; earlier citations come first.
        return [...closed, event];
      }
      // A non-text part ends the text before it, even without `text-end`.
      case "reasoning-start":
      case "reasoning-delta":
      case "tool-input-start":
      case "tool-input-delta":
      case "tool-input-available":
      case "tool-input-error":
      case "tool-output-error":
      case "tool-output-denied":
      case "start-step":
      case "finish-step":
        return [...this.finish(), event];
      case "source-document":
      case "source-url": {
        const sources = this.#flushSources();
        this.noteSource(event.sourceId);
        return [...sources, event];
      }
      case "text-start": {
        const closed = this.#closeOtherTexts(textKey(event));
        // A restarted block replays its text from the beginning.
        this.#texts.delete(textKey(event));
        return [...closed, event];
      }
      case "text-delta": {
        if (this.#passages.size === 0 && this.#documents.size === 0) return [event];
        const closed = this.#closeOtherTexts(textKey(event));
        return [...closed, { ...event, delta: this.#scan(event) }];
      }
      case "text-end":
        return this.#endText(event);
      case "finish":
        return [...this.finish(), event];
      case "abort":
      case "error":
        return [...this.finish(), event];
      default:
        return [event];
    }
  }

  /**
   * Text of another block ends the open one, as in the AG-UI encoder, which has one
   * text block open at a time. Returns what `finish` returns for it, or nothing when
   * the block is already open or no other block is.
   */
  #closeOtherTexts(key: string): ChatStreamEvent[] {
    if (this.#texts.size === 0 || this.#texts.has(key)) return [];
    return this.finish();
  }

  #record(toolName: string | undefined, output: unknown): void {
    const passages = readSearchKnowledgePassages({ toolName, output });
    if (
      passages.length === 0 && isKnowledgeSearchTool(toolName)
    ) {
      const doc = exactDocument(output, this.#remainingDocumentChars, this.#documents);
      if (doc) {
        this.#remainingDocumentChars += this.#documents.get(doc.path)?.text.length ?? 0;
        this.#documents.set(doc.path, doc);
        this.#remainingDocumentChars -= doc.text.length;
      }
    }
    for (const passage of passages) {
      if (!this.#passages.has(passage.sourceId)) this.#passages.set(passage.sourceId, passage);
    }
  }

  /**
   * End every text block still open, as when a stream finishes or moves on to a
   * non-text part without `text-end`.
   * Returns the marker each block's last sentence earns and the sources not yet emitted.
   */
  finish(): ChatStreamEvent[] {
    const markers = [...this.#texts.values()].flatMap((state) => this.#closingMarker(state));
    this.#texts.clear();
    return [...markers, ...this.#flushSources()];
  }

  #endText(event: Extract<ChatStreamEvent, { type: "text-end" }>): ChatStreamEvent[] {
    const key = textKey(event);
    const state = this.#texts.get(key);
    this.#texts.delete(key);
    const markers = state ? this.#closingMarker(state) : [];
    return [...markers, event, ...this.#flushSources()];
  }

  /** The marker delta for the unfinished last sentence of a text block that ends. */
  #closingMarker(state: TextState): ChatStreamEvent[] {
    const marker = isCitableText(state) ? this.#cite(state.carried + state.sentence) : "";
    if (!marker) return [];
    const { id, messageId, contentId } = state.ids;
    return [{
      type: "text-delta",
      id,
      ...(messageId === undefined ? {} : { messageId }),
      ...(contentId === undefined ? {} : { contentId }),
      delta: marker,
    }];
  }

  #scan(event: Extract<ChatStreamEvent, { type: "text-delta" }>): string {
    const { delta } = event;
    const key = textKey(event);
    const state = this.#texts.get(key) ??
      newTextState({ id: event.id, messageId: event.messageId, contentId: event.contentId });
    this.#texts.set(key, state);
    let output = "";
    let segmentStart = 0;
    for (let index = 0; index < delta.length; index++) {
      const char = delta[index]!;
      const isSpace = WHITESPACE_PATTERN.test(char);
      const atLineEnd = char === "\n";
      if (atLineEnd || (isSpace && state.afterTerminator)) {
        const segment = delta.slice(segmentStart, index);
        output += segment + this.#endSegment(state, state.sentence + segment, char);
        segmentStart = index;
        continue;
      }
      state.line = (state.line + char).slice(-MAX_PENDING_TEXT_LENGTH);
      trackCharacter(state, char, isSpace);
    }
    const rest = delta.slice(segmentStart);
    state.sentence = (state.sentence + rest).slice(-MAX_PENDING_TEXT_LENGTH);
    return output + rest;
  }

  /** Ends a segment at a line break or after a sentence terminator; returns its marker. */
  #endSegment(state: TextState, sentence: string, char: string): string {
    const atLineEnd = char === "\n";
    const canCite = atLineEnd ? lineEndCanCite(state) : sentenceEndCanCite(state);
    const marker = canCite ? this.#cite(state.carried + sentence) : "";
    // A soft line break inside an unfinished prose sentence does not end it.
    const softBreak = atLineEnd && canCite && marker === "" && !state.afterTerminator &&
      state.line.trim().length > 0;
    state.escaped = false;
    if (softBreak) {
      state.sentence = sentence;
    } else {
      // A paragraph break, code or a citation ends what a later sentence may still quote.
      const carries = canCite && marker === "" && state.line.trim().length > 0;
      state.carried = carries ? lastWords(state.carried + sentence) : "";
      state.sentence = "";
      state.sentenceInCode = state.codeSpan > 0;
    }
    state.afterTerminator = false;
    state.line = atLineEnd ? "" : state.line + char;
    return marker;
  }

  /** The marker for a finished sentence; records each quoted passage for its source. */
  #cite(sentence: string): string {
    const values = words(sentence).map((word) => word.value);
    const byBody = new Map<string, PassageMatch>();
    for (const passage of this.#passages.values()) {
      const match = matchPassage(values, passage);
      if (!match) continue;
      // Preserve search order on ties. A quoted heading adds matches only to the longer window.
      const body = passage.bodySourceId ?? passage.sourceId;
      const prior = byBody.get(body);
      if (!prior || match.quoted.length > prior.quoted.length) {
        byBody.set(body, { passage, ...match });
      }
    }
    const matches = [...byBody.values()];
    // Prefer a ranked passage for the same quote, not for other claims in the sentence.
    const ranked = matches.map(({ passage }) => passage);
    for (const doc of this.#documents.values()) {
      matches.push(...documentMatches(doc, values, ranked));
    }
    matches.sort((left, right) => left.at - right.at);

    const numbers: number[] = [];
    for (const { passage, quoted } of matches) {
      let citation = this.#citations.get(passage.sourceId);
      if (!citation) {
        citation = { passage, quoted: new Set(), emitted: false };
        this.#citations.set(passage.sourceId, citation);
        this.noteSource(passage.sourceId);
      }
      for (const index of quoted) citation.quoted.add(index);
      const number = this.#sourceIds.indexOf(passage.sourceId) + 1;
      if (!numbers.includes(number)) numbers.push(number);
    }
    return numbers.length === 0 ? "" : "[" + numbers.join(", ") + "]";
  }

  /** Sources for the passages cited since the last flush, in citation order. */
  #flushSources(): KnowledgePassageSourceDocument[] {
    const sources: KnowledgePassageSourceDocument[] = [];
    for (const citation of this.#citations.values()) {
      if (citation.emitted) continue;
      citation.emitted = true;
      sources.push(toSourceDocument(citation.passage, [...citation.quoted]));
    }
    return sources;
  }
}

function matchPassage(
  values: readonly string[],
  passage: SearchPassage,
): { at: number; quoted: number[] } | null {
  let at = -1;
  const quoted: number[] = [];
  for (let start = 0; start + MIN_QUOTED_WORDS <= values.length; start++) {
    const key = gramKey(values, start);
    const positions = key === null ? undefined : passage.gramIndex.get(key);
    if (!positions) continue;
    if (at < 0) at = start;
    for (const position of positions) {
      for (let offset = 0; offset < MIN_QUOTED_WORDS; offset++) quoted.push(position + offset);
    }
  }
  return at < 0 ? null : { at, quoted };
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
    passage: passage.exactQuote
      ? clipToLength(passage.text)
      : trimCitedPassage(passage.text, quotedWordIndexes),
  };
}

/** The text block a stream event belongs to: its content id, or the message id when it has none. */
function textKey(event: { id: string; contentId?: string }): string {
  return event.contentId ? event.contentId : event.id;
}
