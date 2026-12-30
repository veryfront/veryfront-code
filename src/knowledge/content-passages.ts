/**
 * Document-text passages for knowledge search.
 *
 * Mirrors the passage matching of Veryfront Cloud's `veryfront__search_knowledge`
 * so a framework search over the same files returns the same passages and pages.
 * Two differences until the API follows: a cut passage here runs on to the end of
 * the sentence that holds its last match (at most 600 characters), and passages
 * here carry no `start_offset`, since the framework has no bounded file read.
 *
 * @module knowledge/content-passages
 * @internal
 */

/** Width of the window that ranks a long paragraph, and the shortest a cut passage is, in characters. */
const MAX_PASSAGE_LENGTH = 300;

/** Longest passage text, in characters: a window grows past MAX_PASSAGE_LENGTH only to finish its last sentence. */
export const MAX_PASSAGE_TEXT_LENGTH = 600;

/** The most passages one document returns, so a later page that matches as well as an earlier one is not hidden. */
const MAX_PASSAGES_PER_DOCUMENT = 3;

/** Characters of context kept before the first match when the window has room. */
const PASSAGE_LEAD = 100;

// Words too common to rank document text on their own.
const CONTENT_STOP_WORDS = new Set(
  "a about an and are as at be by can do does for from how i in is it of on or that the this to was what when where which who why with"
    .split(" "),
);

// A leading `---` block up to the next `---` line, whether or not its YAML parses.
const FRONTMATTER_OPENING = /^\uFEFF?---[ \t]*\r?\n/;
const FRONTMATTER_CLOSING = /(?:^|\n)---[ \t]*(?:\r?\n|$)/;

// The end of a sentence: a full stop, question or exclamation mark, any closing quotes or brackets, then a space.
const SENTENCE_END = /[.!?]["'\u2019\u201d)\]]*(?=\s|$)/g;

// The marker knowledge ingest writes before each page of a PDF.
const PAGE_MARKER = /<!--\s*page\s+(\d{1,6})\s*-->/gi;

/** A passage of document text that matched a query. `page` is set for paged documents such as ingested PDFs. */
export interface ContentPassage {
  text: string;
  page?: number;
}

/** The best passages of one document and the score they add to it. */
export interface ContentMatch {
  score: number;
  passages: ContentPassage[];
}

type DensestWindow = { start: number; matchEnd: number; count: number };

type PassageMatch = { text: string; phrase: boolean; hits: number; page: number | undefined };

/** Returns the document text without its leading frontmatter block. */
export function stripFrontmatter(text: string): string {
  const opening = FRONTMATTER_OPENING.exec(text);
  if (!opening) return text;

  // An empty header closes immediately, before any Markdown dividers in the body.
  const remainder = text.slice(opening[0].length);
  const closing = FRONTMATTER_CLOSING.exec(remainder);
  return closing ? remainder.slice(closing.index + closing[0].length) : text;
}

/**
 * Matches a query against a document's text, without its frontmatter. Returns null when no paragraph holds the
 * query phrase or any query word other than a stop word. The score ranks a whole-word phrase above a frontmatter
 * value that only contains it, and below a path match.
 */
export function matchContent(
  content: string,
  normalizedQuery: string,
  queryTokens: string[],
  normalizeText: (value: string) => string,
): ContentMatch | null {
  if (!normalizedQuery) return null;
  const best = findBestPassages(
    stripFrontmatter(content),
    normalizedQuery,
    queryTokens,
    normalizeText,
  );
  const first = best[0];
  if (!first) return null;
  return {
    score: (first.phrase ? 30 : 0) + first.hits * 3,
    passages: best.map(({ text, page }) => (page === undefined ? { text } : { text, page })),
  };
}

/** Whether `left` matches the query better than `right`: the exact phrase first, then the most query words. */
function isBetterMatch(left: PassageMatch, right: PassageMatch): boolean {
  return (left.phrase && !right.phrase) || (left.phrase === right.phrase && left.hits > right.hits);
}

function findPageMarkers(text: string): { index: number; page: number }[] {
  return [...text.matchAll(PAGE_MARKER)].map((marker) => ({
    index: marker.index,
    page: Number(marker[1]),
  }));
}

/**
 * Finds the paragraphs (split at blank lines) that best match the query, by whole words: the exact phrase first,
 * then the most query words inside one passage window, then document order. Returns at most
 * MAX_PASSAGES_PER_DOCUMENT, one per paragraph. Each text is the MAX_PASSAGE_LENGTH window around the most query
 * words, carried on to the end of the sentence that holds the last of them (see passageEnd); its page is the nearest
 * page marker before the window.
 */
function findBestPassages(
  content: string,
  normalizedQuery: string,
  queryTokens: string[],
  normalizeText: (value: string) => string,
): PassageMatch[] {
  if (normalizedQuery.split(" ").every((word) => CONTENT_STOP_WORDS.has(word))) return [];
  const contentTokens = queryTokens.filter((token) => !CONTENT_STOP_WORDS.has(token));
  const best: PassageMatch[] = [];
  let currentPage: number | undefined;

  for (const raw of content.split(/\n\s*\n/)) {
    const text = raw.replace(/\s+/g, " ").trim();
    const pageBefore = currentPage;
    const markers = findPageMarkers(text);
    currentPage = markers.at(-1)?.page ?? currentPage;
    const padded = ` ${normalizeText(text)} `;
    const phrase = padded.includes(` ${normalizedQuery} `);
    let hits = contentTokens.filter((token) => padded.includes(` ${token} `)).length;
    if (!phrase && hits === 0) continue;
    // A full list only takes a paragraph that could beat its weakest passage; the window search never raises hits.
    const weakest = best.at(MAX_PASSAGES_PER_DOCUMENT - 1);
    if (weakest && !isBetterMatch({ text, phrase, hits, page: undefined }, weakest)) continue;

    const window = locatePassage(text, phrase, normalizedQuery, contentTokens);
    if (window && !phrase) hits = window.count;
    const start = window?.start ?? 0;
    const end = window ? passageEnd(text, start, window.matchEnd) : text.length;
    const page = markers.findLast((marker) => marker.index <= start)?.page ?? pageBefore;
    insertPassage(best, {
      text: text.slice(start, end),
      phrase,
      hits,
      page,
    });
  }

  return best;
}

/** The densest window of a paragraph longer than a passage, or null when the whole paragraph fits. */
function locatePassage(
  text: string,
  phrase: boolean,
  normalizedQuery: string,
  contentTokens: string[],
): DensestWindow | null {
  if (text.length <= MAX_PASSAGE_LENGTH) return null;
  const sequences = phrase ? [normalizedQuery.split(" ")] : contentTokens.map((token) => [token]);
  return findDensestWindow(text, sequences);
}

/**
 * Where a cut passage ends: the end of the sentence that holds the window's last match, so the words that follow the
 * matched terms (often the answer) are kept. Never before the full window, never past MAX_PASSAGE_TEXT_LENGTH.
 */
function passageEnd(text: string, start: number, matchEnd: number): number {
  const windowEnd = Math.min(text.length, start + MAX_PASSAGE_LENGTH);
  const limit = Math.min(text.length, start + MAX_PASSAGE_TEXT_LENGTH);
  SENTENCE_END.lastIndex = matchEnd;
  const sentence = SENTENCE_END.exec(text);
  const sentenceEnd = sentence ? sentence.index + sentence[0].length : text.length;
  return Math.max(windowEnd, Math.min(sentenceEnd, limit));
}

/** Inserts after every passage at least as good, so equal matches keep document order, and keeps the best few. */
function insertPassage(best: PassageMatch[], match: PassageMatch): void {
  const index = best.findIndex((kept) => isBetterMatch(match, kept));
  best.splice(index === -1 ? best.length : index, 0, match);
  best.length = Math.min(best.length, MAX_PASSAGES_PER_DOCUMENT);
}

/** Folds one character the way normalizeText does, keeping punctuation so word boundaries stay visible. */
function foldChar(char: string): string {
  return char.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase();
}

/**
 * Finds the MAX_PASSAGE_LENGTH window of a long paragraph that holds the most distinct word sequences. Matches are
 * scanned in order and only those that could share a window with the oldest kept match are kept, so memory stays
 * bounded by the window, not the paragraph. Leading context is added only where the window has room left. The
 * window's start and its last match's end are offsets in `text`.
 */
function findDensestWindow(text: string, wordSequences: string[][]): DensestWindow {
  let folded = "";
  for (const char of text) folded += foldChar(char);

  const alternatives = wordSequences.map((words) => `(${words.join("[^a-z0-9]+")})`).join("|");
  const pattern = new RegExp(`(?<![a-z0-9])(?:${alternatives})(?![a-z0-9])`, "g");
  const kept: { sequence: number; start: number; end: number }[] = [];
  let best = { start: 0, end: 0, count: 0 };

  // Scores the window that starts at each kept match no later match can join, then drops that match.
  const settle = (nextStart: number) => {
    for (
      let first = kept[0];
      first && first.start + MAX_PASSAGE_LENGTH <= nextStart;
      first = kept[0]
    ) {
      // The first match always counts, even when it alone is longer than a passage.
      const windowEnd = first.start + MAX_PASSAGE_LENGTH;
      const inside = kept.filter((match) => match === first || match.end <= windowEnd);
      const count = new Set(inside.map((match) => match.sequence)).size;
      const end = Math.min(windowEnd, Math.max(...inside.map((match) => match.end)));
      if (count > best.count) best = { start: first.start, end, count };
      kept.shift();
    }
  };

  for (const match of folded.matchAll(pattern)) {
    settle(match.index);
    const sequence = match.slice(1).findIndex((group) => group !== undefined);
    kept.push({ sequence, start: match.index, end: match.index + match[0].length });
  }
  settle(Number.POSITIVE_INFINITY);

  const hitStart = toOriginalOffset(text, best.start);
  const matchEnd = toOriginalOffset(text, best.end);
  const room = MAX_PASSAGE_LENGTH - (matchEnd - hitStart);
  const start = hitStart - Math.max(0, Math.min(PASSAGE_LEAD, room));
  return {
    start: Math.max(0, Math.min(start, text.length - MAX_PASSAGE_LENGTH)),
    matchEnd,
    count: best.count,
  };
}

/** Maps an offset in the folded text back to the offset of the character that produced it. */
function toOriginalOffset(text: string, foldedPosition: number): number {
  let folded = 0;
  let offset = 0;
  for (const char of text) {
    folded += foldChar(char).length;
    if (folded > foldedPosition) break;
    offset += char.length;
  }
  return offset;
}
