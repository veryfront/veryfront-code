/**
 * Masking of personal data in agent output: phone, SSN, card numbers and email
 * addresses, in plain text, JSON text and structured values, at once or as a
 * stream. Provider replay checks masked transcripts with it, so it keeps its
 * imports to the security primitives and the error registry.
 */
import {
  privateTextCharCodeAt,
  privateTextIndexOf,
  privateTextSlice,
  privateTextStartsWith,
} from "#veryfront/security/private-text.ts";
import { defineOwnDataProperty } from "#veryfront/security/own-data-property.ts";
import { privateJsonParse, privateJsonStringify } from "#veryfront/security/private-json.ts";
import { createPrivateMap } from "#veryfront/security/private-map.ts";
import { createPrivateSet } from "#veryfront/security/private-set.ts";
import {
  joinPrivateArray,
  mapPrivateArray,
  pushPrivateArray,
  somePrivateArray,
} from "#veryfront/security/private-array.ts";
import { AGENT_ERROR } from "#veryfront/errors";

const COLON = 58;
const SLASH = 47;
const QUOTE = 34;
const CLOSING_BRACKET = 93;
const OPENING_BRACE = 123;
const CLOSING_BRACE = 125;

const CARD_NUMBER_REPLACEMENTS = cardNumberReplacements();

/**
 * PII patterns with replacement labels
 */
const PII_REPLACEMENTS: Array<{
  pattern: RegExp;
  label: string;
  /** Extra check on a match. A rejected match stays as it is. */
  accept?: (match: string) => boolean;
}> = [
  { pattern: phoneNumberPattern(), label: "[PHONE]" },
  { pattern: /\b\d{3}-\d{2}-\d{4}\b/g, label: "[SSN]" },
  ...CARD_NUMBER_REPLACEMENTS,
];

/**
 * Phone number shapes with separators, with or without a country code.
 *
 * Three shapes are more often something else and stay as they are: 10 bare
 * digits, such as a timestamp or an ID, a single dot after 3 digits, which
 * looks like a decimal, and compact numbers embedded in identifiers.
 *
 * Every quantifier is bounded, so matching stays linear. The streaming filter
 * cuts text only after characters that cannot change a match. Keep both in step.
 */
function phoneNumberPattern(): RegExp {
  const gap = String.raw`[-.\s]`;
  const digits = String.raw`\d{3}${gap}?\d{4}`;
  const anyNumber = String.raw`(?:\(\d{3}\)|\(?\d{3}\)?)${gap}?${digits}`;
  // A country code stands alone: `1-5551234567`, but not `2026-12-31 1766789012`.
  const countryCode = String.raw`(?<![\w.-])(?<!\d[:/])\d{1,3}`;
  const shapes = [
    // `+1 555 123 4567`, `+1.5551234567`, `+1(555) 123-4567`
    String.raw`\+\d{1,3}(?:${gap}|(?=\())${anyNumber}`,
    // Identifier-adjacent numbers still need a separator.
    String.raw`(?!\+\d{11,13}\b)(?<=\w)\+\d{1,3}${anyNumber}`,
    // A compact number is handled separately, with its surrounding context.
    String.raw`(?!\+\d{10}\b)(?<!\w)\+${anyNumber}`,
    // `(555) 123-4567`, `(555)1234567`, `555) 123-4567`
    String.raw`(?:\(|\b)\d{3}\)${gap}?${digits}`,
    // `555-123-4567`, `555 1234567`
    String.raw`\b\d{3}[-\s]${digits}`,
    // `555.123.4567`
    String.raw`\b\d{3}\.\d{3}${gap}\d{4}`,
    // `555123-4567`
    String.raw`\b\d{6}${gap}\d{4}`,
    // `1-5551234567`
    String.raw`(?<=${countryCode}[- ])\d{10}`,
    // `1-555.1234567`
    String.raw`(?<=${countryCode}${gap})\d{3}\.\d{7}`,
  ];
  return new RegExp(`(?:${joinPrivateArray(shapes, "|")})\\b`, "g");
}

/**
 * Email addresses, except the `git@host` part of an SSH remote. That is
 * `git@host:path`, where the path starts right after the colon, or
 * `ssh://git@host/path`.
 */
function emailPattern(): RegExp {
  const host = String.raw`[A-Z0-9.-]+\.[A-Z]{2,}`;
  const remotes = [
    String.raw`git@${host}:(?:[\w~/]|\.\w|\.{1,2}/)`,
    String.raw`(?<=\bssh://)git@${host}/[\w~.-]`,
  ];
  return new RegExp(
    String.raw`\b(?!${joinPrivateArray(remotes, "|")})[A-Z0-9._%+-]+@${host}\b`,
    "iy",
  );
}

/**
 * Card number shapes: 16 digits, and 15 digits starting with 34 or 37, bare or
 * in the usual space or dash grouping.
 *
 * A candidate must stand alone: digits inside a longer identifier such as
 * `r-2800339178380602`, `msg_4242424242424242`, or a decimal fraction are
 * provider IDs and numbers, not cards. A number that {@link phoneNumberPattern}
 * leaves as it is, such as a timestamp, can stand next to a card. Every candidate must also pass the Luhn
 * checksum, so an arbitrary 16-digit run stays readable.
 */
function cardNumberReplacements(): Array<{
  pattern: RegExp;
  label: string;
  accept: (match: string) => boolean;
}> {
  const plainNumber = String.raw`(?:\d{10}|\d{3}\.\d{7})`;
  const start = String.raw`(?<![A-Za-z0-9_])(?:(?<![A-Za-z0-9_][-.])|(?<=\b${plainNumber}[-.]))`;
  const end = String.raw`(?![A-Za-z0-9_])(?![-.](?!${plainNumber}\b)[A-Za-z0-9_])`;
  const gap = String.raw`[-\s]?`;
  const shapes = [
    String.raw`\d{4}${gap}\d{4}${gap}\d{4}${gap}\d{4}`,
    String.raw`3[47]\d{2}${gap}\d{6}${gap}\d{5}`,
  ];
  return mapPrivateArray(shapes, (shape) => ({
    pattern: new RegExp(`${start}(?:${shape})${end}`, "g"),
    label: "[CREDIT_CARD]",
    accept: passesLuhnChecksum,
  }));
}

function passesLuhnChecksum(candidate: string): boolean {
  let sum = 0;
  let double = false;
  for (let index = candidate.length - 1; index >= 0; index--) {
    const digit = privateTextCharCodeAt(candidate, index) - 48;
    if (digit < 0 || digit > 9) continue;
    const value = double ? digit * 2 : digit;
    sum += value > 9 ? value - 9 : value;
    double = !double;
  }
  return sum % 10 === 0;
}

const RegExpConstructor = RegExp;
const hasOwn = Object.hasOwn;
const isArray = Array.isArray;
const objectEntries = Object.entries;
const numberToText = String;
const textToNumber = Number;
const absoluteNumber = Math.abs;
const regexpExec = RegExp.prototype.exec;
const regexpReplace = RegExp.prototype[Symbol.replace];
const applyRegExp = Reflect.apply;

const JSON_ESCAPE = /\\/;
const JSON_COLON = /\s*:/y;
/** Text without an at sign or a digit holds nothing to mask. */
const MASKABLE_TEXT = /[@\d]/;
const EMAIL_MATCHER = privateMatcher(emailPattern());
/**
 * Masking runs on every string of a structured answer, so compile each pattern
 * once. {@link replaceShared} resets `lastIndex` before each use.
 */
const PII_MATCHERS = mapPrivateArray(PII_REPLACEMENTS, ({ pattern, label, accept }) => {
  const matcher = privateMatcher(pattern);
  // RegExp replacement reads these flags from the receiver even with a captured exec.
  defineOwnDataProperty(matcher, "global", matcher.global);
  defineOwnDataProperty(matcher, "unicode", matcher.unicode);
  defineOwnDataProperty(matcher, "unicodeSets", matcher.unicodeSets);
  return {
    matcher,
    replacement: accept ? (match: string) => accept(match) ? label : match : label,
  };
});

export function privateMatcher(pattern: RegExp): RegExp {
  const matcher = new RegExpConstructor(pattern.source, pattern.flags);
  defineOwnDataProperty(matcher, "exec", regexpExec);
  return matcher;
}

/**
 * Compact international numbers need a leading plus and 8 to 15 digits.
 * Consume URL tokens, explicit code spans and added code lines before trying
 * a number, so their plus signs keep their meaning. Each alternative scans
 * disjoint tokens or a bounded number of digits.
 */
function compactPhonePattern(): RegExp {
  const end = String.raw`(?![\w+])`;
  const number = String.raw`\+[1-9]\d{7,14}${end}`;
  const operand = String.raw`\d+(?:\.\d+)?(?:e[+-]?\d+)?`;
  const additions = String.raw`(?:[ \t]*\+\d+)+`;
  const tokens = [
    String.raw`\b(?:sum|total):?[ \t]*${SUM}`,
    String.raw`(?<![\w+.-])([a-z][a-z\d+.-]*:\\?/\\?/)`,
    String.raw`=[ \t]*\([ \t]*\w+(?:[ \t]*[-+*/][ \t]*\w+)+[ \t]*\)(?=[ \t])${additions}`,
    String.raw`\b[a-z_]\w*\[\d+\]\+\d+`,
    String.raw`[,=][ \t]*[a-z_]\w*\[\d+\](?=[ \t])${additions}`,
    String.raw`(?<=\d[ \t]{1,8})${number}(?=[ \t]*=[ \t]*\d)`,
    String
      .raw`(?<![\w+-])${number}(?:[ \t]*(?:[*/][ \t]*|[-+][ \t]+)${operand})+(?=[ \t]*(?:[;=\r\n]|$))`,
    String.raw`(?<![\w+-])(${number})`,
  ];
  return new RegExp(joinPrivateArray(tokens, "|"), "gi");
}

const URL_DELIMITERS = privateMatcher(
  /[\s<>"\x60|{}^()]|\\(?!\/)|\](?=\()|\[(?![\w:.-]*\](?!\())/g,
);

/** Walk each URL once. An unmatched closing parenthesis ends a Markdown link. */
function urlEndOffset(input: string, start: number): number {
  URL_DELIMITERS.lastIndex = start;
  let depth = 0;
  let match = applyRegExp(regexpExec, URL_DELIMITERS, [input]) as RegExpExecArray | null;
  while (match) {
    if (match[0] === "(") depth++;
    else if (match[0] === ")" && depth) depth--;
    else return match.index;
    match = applyRegExp(regexpExec, URL_DELIMITERS, [input]) as RegExpExecArray | null;
  }
  return input.length;
}

interface CodeSpan {
  start: number;
  end: number;
}

const LIST_ITEM = /^ {0,3}(?:[-+*]|\d{1,9}[.)])[ \t]{1,4}/;
const CODE_FENCE = /^ {0,3}(\x60{3,}(?=[^\x60]*$)|~{3,})([^\n]*)$/;
const FIRST_CONTENT = /[^ \t]/;
const FENCE_END = /^[ \t\r]*$/;
const CODE_DELIMITERS = privateMatcher(/\x60+/g);
const DIFF_HUNK = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/;
const SUM_SUFFIX = String.raw`[ \t]+\+\d+`;
const TERM = String.raw`\d+(?:\.\d+)?(?:[eE][+-]?\d+)?`;
const BINARY = String
  .raw`(?!(?:24/7|\d{1,2}-\d{1,2}|\d{1,2}/\d{4})[ \t])${TERM}[ \t]*[-*/][ \t]*${TERM}(?:[ \t]+[-*/][ \t]+${TERM})*`;
const PARENTHESES = String
  .raw`\([ \t]*(?!(?:24/7|\d{1,2}-\d{1,2})[ \t]*\))\d+(?:[ \t]*[-+*/][ \t]*\d+)*[ \t]*\)`;
const SUM = String.raw`(?:${BINARY}|${PARENTHESES}|-?${TERM})(?:[ \t]*\+[ \t]*${TERM})+`;
const PAREN_SUM = new RegExpConstructor(
  String.raw`^[ \t]*(?:${SUM}|\(\w+\)\+\d+|\(\w+\)${SUM_SUFFIX}(?=,[ \t]*\w+\[\d+\][ \t]*[+*/-]))`,
);
const COMPACT_PHONE = privateMatcher(compactPhonePattern());
const CALL_NAME = String.raw`(?:[\w$]+\.[\w$.]+|print|Number|parseInt)`;
const CALL_ARGUMENTS = String
  .raw`\((?:[^();"']|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\([^();]*\))*\)`;
const SOURCE_CALL = new RegExpConstructor(
  String.raw`^\+?[ \t]*(?:return[ \t]+)?${CALL_NAME}${CALL_ARGUMENTS}[ \t]*(?:[;{]|$)`,
);
const FUNCTION_START = /^\+?[ \t]*function[ \t]+[\w$]+[ \t]*\([^;]*\)[ \t]*\{/;
const CONTROL_FLOW = /^\+?[ \t]*(?:if|while|switch)[ \t]*\([^;]*\)[ \t]*\{/;
const TERMINATED_ASSIGNMENT = /^\+[ \t]{2,}[A-Za-z_$][\w$]*[ \t]*=[^;]*;[ \t]*$/;
const RETURN_VALUE = String.raw`(?:\(?\+\d[\d \t().+*/-]*|"\+\d+"|'\+\d+')`;
const SOURCE_RETURN = new RegExpConstructor(
  String.raw`^\+?[ \t]*(?:return|throw|yield)[ \t]+${RETURN_VALUE}(?:;|$)`,
);
const BINDING = String.raw`[A-Za-z_$][\w$]*[ \t]*(?::[ \t]*[\w$.]+[ \t]*)?=`;
const KEYWORD = String.raw`[ \t]*(?:export[ \t]+)?(?:const|let|var)[ \t]+`;
const DECLARATION = new RegExpConstructor(String.raw`^${KEYWORD}${BINDING}`);
const ADDED_ASSIGNMENT = new RegExpConstructor(String.raw`^\+${KEYWORD}${BINDING}`);

interface CodeContext {
  lineStart: boolean;
  protectedLine: boolean;
  fence: string;
  quotes: number;
  listIndent: number;
  oldLines: number;
  newLines: number;
}

/** Count both sides so a literal fence in a diff cannot open a Markdown block. */
function diffLine(line: string, context: CodeContext): boolean | undefined {
  const hunk = applyRegExp(regexpExec, DIFF_HUNK, [line]) as RegExpExecArray | null;
  if (hunk) {
    context.oldLines = textToNumber(hunk[1] ?? 1);
    context.newLines = textToNumber(hunk[2] ?? 1);
    return true;
  }
  if (!context.oldLines && !context.newLines) return undefined;
  if (context.newLines && privateTextStartsWith(line, "+")) {
    context.newLines--;
    return true;
  }
  if (context.oldLines && privateTextStartsWith(line, "-")) {
    context.oldLines--;
    return true;
  }
  if (context.oldLines && context.newLines && privateTextStartsWith(line, " ")) {
    context.oldLines--;
    context.newLines--;
    return true;
  }
  if (privateTextStartsWith(line, "\\")) return true;
  context.oldLines = context.newLines = 0;
  return undefined;
}

/** Strip the enclosing quote and end a block when its container ends. */
function containerBody(line: string, context: CodeContext): string {
  let start = 0;
  let quotes = 0;
  const quote = / {0,3}> ?/y;
  const inBlock = context.fence || context.oldLines || context.newLines;
  while (!inBlock || quotes < context.quotes) {
    if (!applyRegExp(regexpExec, quote, [line])) break;
    start = quote.lastIndex;
    quotes++;
  }
  if (quotes !== context.quotes) {
    context.fence = "";
    context.listIndent = 0;
    context.oldLines = context.newLines = 0;
    context.quotes = quotes;
  }
  const body = privateTextSlice(line, start);
  const content = applyRegExp(regexpExec, FIRST_CONTENT, [body]) as RegExpExecArray | null;
  if (content && content.index < context.listIndent) {
    context.fence = "";
    context.listIndent = 0;
  }
  return body;
}

/** Fence indentation is relative to the list item, including continuation lines. */
function codeLine(line: string, context: CodeContext): boolean {
  const body = containerBody(line, context);
  if (!context.fence) {
    const diff = diffLine(body, context);
    if (diff !== undefined) return diff;
    const item = applyRegExp(regexpExec, LIST_ITEM, [body]) as RegExpExecArray | null;
    if (item) context.listIndent = item[0].length;
  }
  const relative = privateTextSlice(body, context.listIndent);
  const fence = applyRegExp(regexpExec, CODE_FENCE, [relative]) as RegExpExecArray | null;
  if (context.fence) {
    if (
      fence && privateTextStartsWith(fence[1]!, context.fence) &&
      applyRegExp(regexpExec, FENCE_END, [fence[2]])
    ) context.fence = "";
    return true;
  }
  if (!fence) return false;
  context.fence = fence[1]!;
  return true;
}

const SOURCE_STATEMENTS = [
  DECLARATION,
  ADDED_ASSIGNMENT,
  SOURCE_CALL,
  FUNCTION_START,
  CONTROL_FLOW,
  SOURCE_RETURN,
  TERMINATED_ASSIGNMENT,
];

function startsStatement(line: string): boolean {
  return somePrivateArray(
    SOURCE_STATEMENTS,
    (pattern) => applyRegExp(regexpExec, pattern, [line]) !== null,
  );
}

function afterQuotedText(line: string, start: number): number {
  const quote = line[start];
  let index = start + 1;
  while (index < line.length) {
    const char = line[index++];
    if (char === quote) break;
    if (char === "\\") index++;
  }
  return index;
}

function startsBlock(line: string): boolean {
  return applyRegExp(regexpExec, CONTROL_FLOW, [line]) !== null ||
    applyRegExp(regexpExec, FUNCTION_START, [line]) !== null;
}

/** A declaration ends at an unquoted terminator. Keep any following prose maskable. */
function declarationEnd(line: string): number {
  const block = startsBlock(line);
  let braces = 0;
  let index = 0;
  while (index < line.length) {
    const char = line[index++];
    if (char === "'" || char === '"' || char === "`") {
      index = afterQuotedText(line, index - 1);
    } else if (char === "{") {
      braces++;
    } else if (char === "}") {
      braces--;
      if (block && !braces) return index;
    } else if (char === "\\") {
      return index;
    } else if (char === ";" && !braces && !startsStatement(privateTextSlice(line, index))) {
      return index;
    }
  }
  return line.length;
}

function expressionEnd(line: string): number {
  const sum = applyRegExp(regexpExec, PAREN_SUM, [line]) as RegExpExecArray | null;
  if (sum) return sum[0].length;
  return startsStatement(line) ? declarationEnd(line) : 0;
}

/** A backslash escapes the first opening tick unless it is itself escaped. */
function openingTicks(text: string, start: number, length: number): number {
  let index = start;
  while (index > 0 && text[index - 1] === "\\") index--;
  return length - ((start - index) % 2);
}

/** Inline spans end on the same line and require equal delimiter lengths. */
function inlineCodeSpans(line: string, offset: number, spans: CodeSpan[]): void {
  let start = 0;
  let delimiter = 0;
  CODE_DELIMITERS.lastIndex = 0;
  let match = applyRegExp(regexpExec, CODE_DELIMITERS, [line]) as RegExpExecArray | null;
  if (!match) return;
  // A run can open a span only if another run of that length can close it.
  const last = createPrivateMap<number, number>();
  while (match) {
    last.set(match[0].length, match.index);
    match = applyRegExp(regexpExec, CODE_DELIMITERS, [line]) as RegExpExecArray | null;
  }
  CODE_DELIMITERS.lastIndex = 0;
  match = applyRegExp(regexpExec, CODE_DELIMITERS, [line]) as RegExpExecArray | null;
  while (match) {
    const length = match[0].length;
    if (!delimiter) {
      start = offset + match.index;
      const opening = openingTicks(line, match.index, length);
      if ((last.get(opening) ?? -1) > match.index) delimiter = opening;
    } else if (length === delimiter) {
      pushPrivateArray(spans, { start, end: offset + match.index + length });
      delimiter = 0;
    }
    match = applyRegExp(regexpExec, CODE_DELIMITERS, [line]) as RegExpExecArray | null;
  }
}

/** Only a fence on its own line closes a block. Each line is read a bounded number of times. */
function compactCodeSpans(input: string, context: CodeContext): CodeSpan[] {
  const spans: CodeSpan[] = [];
  let start = 0;
  const breaks = /\r\n?|\n/g;
  while (start < input.length) {
    const newline = applyRegExp(regexpExec, breaks, [input]) as RegExpExecArray | null;
    const end = newline?.index ?? input.length;
    const line = privateTextSlice(input, start, end);
    if (context.lineStart) context.protectedLine = codeLine(line, context);
    if (context.protectedLine) {
      pushPrivateArray(spans, { start, end });
    } else {
      const split = context.lineStart ? expressionEnd(line) : 0;
      if (split) pushPrivateArray(spans, { start, end: start + split });
      inlineCodeSpans(privateTextSlice(line, split), start + split, spans);
    }
    context.lineStart = newline !== null;
    start = newline ? breaks.lastIndex : end;
  }
  return spans;
}

const CARD_AT_PHONE = mapPrivateArray(
  CARD_NUMBER_REPLACEMENTS,
  ({ pattern }) => privateMatcher(new RegExpConstructor(pattern.source, "y")),
);

/** Leave a longer checksum-valid number intact for the card detector. */
function startsCard(input: string, offset: number, phone: string): boolean {
  for (let i = 0; i < CARD_AT_PHONE.length; i++) {
    const pattern = CARD_AT_PHONE[i]!;
    pattern.lastIndex = offset + 1;
    const card = applyRegExp(regexpExec, pattern, [input]) as RegExpExecArray | null;
    if (card && card[0].length > phone.length - 1 && passesLuhnChecksum(card[0])) return true;
  }
  return false;
}

/** Advance past the whole URL before scanning for arithmetic or phone tokens. */
function compactMatches(input: string, context: CodeContext): CodeSpan[] {
  const spans = compactCodeSpans(input, context);
  const found: CodeSpan[] = [];
  let span = 0;
  COMPACT_PHONE.lastIndex = 0;
  let match = applyRegExp(regexpExec, COMPACT_PHONE, [input]) as RegExpExecArray | null;
  while (match) {
    if (match[1]) {
      COMPACT_PHONE.lastIndex = urlEndOffset(input, COMPACT_PHONE.lastIndex);
    } else if (match[2]) {
      const start = match.index;
      while (span < spans.length && spans[span]!.end <= start) span++;
      if (
        (span === spans.length || spans[span]!.start > start) && !startsCard(input, start, match[0])
      ) {
        pushPrivateArray(found, { start, end: COMPACT_PHONE.lastIndex });
      }
    }
    match = applyRegExp(regexpExec, COMPACT_PHONE, [input]) as RegExpExecArray | null;
  }
  return found;
}

function maskCompactPhones(input: string, context: CodeContext): string {
  const found = compactMatches(input, context);
  if (!found.length) return input;
  let cursor = 0;
  const parts: string[] = [];
  for (let i = 0; i < found.length; i++) {
    const { start, end } = found[i]!;
    pushPrivateArray(parts, privateTextSlice(input, cursor, start));
    pushPrivateArray(parts, "[PHONE]");
    cursor = end;
  }
  pushPrivateArray(parts, privateTextSlice(input, cursor));
  return joinPrivateArray(parts, "");
}

function isAsciiWord(code: number): boolean {
  const lowercase = code | 32;
  return (lowercase >= 97 && lowercase <= 122) || (code >= 48 && code <= 57) || code === 95;
}

function isEmailLocalCharacter(code: number): boolean {
  return isAsciiWord(code) || code === 46 || code === 37 || code === 43 || code === 45;
}

function maskEmailAddresses(input: string): string {
  const parts: string[] = [];
  let cursor = 0;
  // Both halves exclude @. Each candidate examines only the text between
  // neighboring separators, and the sticky match tries a single start.
  for (
    let at = privateTextIndexOf(input, "@");
    at !== -1;
    at = privateTextIndexOf(input, "@", at + 1)
  ) {
    let start = at;
    while (start > cursor && isEmailLocalCharacter(privateTextCharCodeAt(input, start - 1))) {
      start--;
    }
    // Find the first word boundary in the local part, including a boundary
    // immediately after a previous match.
    while (
      start < at &&
      isAsciiWord(privateTextCharCodeAt(input, start - 1)) ===
        isAsciiWord(privateTextCharCodeAt(input, start))
    ) {
      start++;
    }
    if (start === at) continue;

    EMAIL_MATCHER.lastIndex = start;
    if (!applyRegExp(regexpExec, EMAIL_MATCHER, [input])) continue;

    pushPrivateArray(parts, privateTextSlice(input, cursor, start));
    pushPrivateArray(parts, "[EMAIL]");
    cursor = EMAIL_MATCHER.lastIndex;
  }
  if (cursor === 0) return input;
  pushPrivateArray(parts, privateTextSlice(input, cursor));
  return joinPrivateArray(parts, "");
}

function replaceShared(
  input: string,
  matcher: RegExp,
  replacement: string | ((match: string) => string),
): string {
  matcher.lastIndex = 0;
  if (applyRegExp(regexpExec, matcher, [input]) === null) return input;
  matcher.lastIndex = 0;
  return applyRegExp(regexpReplace, matcher, [input, replacement]) as string;
}

/** Shared by the completed response and the runtime's streaming text sink. */
export function filterOutputPII(output: string, json = false): string {
  // Partial output is still delivered. Schema validation owns its verdict.
  const document = json && output ? readJsonDocument(output) : undefined;
  if (document) {
    assertNoCardNumbers(document.numbers);
    return replaceJsonStrings(
      document,
      mapPrivateArray(document.strings, ({ value }) => filterOutputPII(value)),
    );
  }
  if (applyRegExp(regexpExec, MASKABLE_TEXT, [output]) === null) return output;
  return maskPlainText(output, {
    lineStart: true,
    protectedLine: false,
    fence: "",
    quotes: 0,
    listIndent: 0,
    oldLines: 0,
    newLines: 0,
  });
}

function maskPlainText(output: string, context: CodeContext): string {
  let filtered = maskCompactPhones(maskEmailAddresses(output), context);
  for (let index = 0; index < PII_MATCHERS.length; index++) {
    const { matcher, replacement } = PII_MATCHERS[index]!;
    filtered = replaceShared(filtered, matcher, replacement);
  }
  return filtered;
}

/**
 * Mask the strings and keys of a structured answer. Other values stay as they
 * are, except that a number which is a card number refuses the answer.
 */
export function filterStructuredPII(value: unknown): unknown {
  if (typeof value === "string") return filterOutputPII(value);
  if (isArray(value)) {
    const items: unknown[] = [];
    for (let index = 0; index < value.length; index++) {
      pushPrivateArray(items, hasOwn(value, index) ? filterStructuredPII(value[index]) : undefined);
    }
    return items;
  }
  if (isRecord(value)) {
    const filtered: Record<string, unknown> = {};
    const entries = objectEntries(value);
    const keys = mapPrivateArray(entries, (entry) => entry[0]);
    const maskedKeys = distinctMaskedKeys(
      keys,
      mapPrivateArray(keys, (key) => filterOutputPII(key)),
    );
    for (let index = 0; index < entries.length; index++) {
      defineEnumerable(filtered, maskedKeys[index]!, filterStructuredPII(entries[index]![1]));
    }
    return filtered;
  }
  assertNoCardNumber(value);
  return value;
}

export function defineEnumerable(
  target: Record<string, unknown>,
  key: string,
  value: unknown,
): void {
  defineOwnDataProperty(target, key, value, {
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

/**
 * Two keys of an object can get the same label. Dropping one of them would lose
 * data, so number them: `[EMAIL]`, `[EMAIL_2]`. A name that the object already
 * has is not used again.
 */
function distinctMaskedKeys(keys: readonly string[], masked: readonly string[]): string[] {
  const taken = createPrivateSet<string>();
  for (let index = 0; index < keys.length; index++) taken.add(keys[index]!);
  const named = createPrivateMap<string, string>();
  const counts = createPrivateMap<string, number>();
  const result: string[] = [];
  for (let index = 0; index < keys.length; index++) {
    const key = keys[index]!;
    const label = masked[index]!;
    // JSON text can repeat a key. The repeated key keeps its name.
    let name = label === key ? key : named.get(key);
    if (name === undefined) {
      let count = counts.get(label) ?? 1;
      name = numberedLabel(label, count);
      while (taken.has(name)) name = numberedLabel(label, ++count);
      counts.set(label, count + 1);
      taken.add(name);
      named.set(key, name);
    }
    pushPrivateArray(result, name);
  }
  return result;
}

function numberedLabel(label: string, count: number): string {
  if (count === 1) return label;
  const last = label.length - 1;
  return privateTextCharCodeAt(label, last) === CLOSING_BRACKET
    ? `${privateTextSlice(label, 0, last)}_${count}]`
    : `${label}_${count}`;
}

interface JsonString {
  start: number;
  end: number;
  value: string;
  /** Position in `objects` of the object this string is a key of. */
  object?: number;
}

/** The parts of a JSON text that masking looks at. */
export interface JsonDocument {
  text: string;
  strings: JsonString[];
  numbers: number[];
  /** Positions in `strings` of the keys of each object. */
  objects: number[][];
}

/**
 * Find the strings and numbers of a JSON text by position. Masking can then
 * replace single strings, and the rest of the text stays as the model wrote it.
 */
export function readJsonDocument(text: string): JsonDocument | undefined {
  try {
    privateJsonParse(text);
  } catch {
    return undefined;
  }
  const document: JsonDocument = { text, strings: [], numbers: [], objects: [] };
  const open: number[] = [];
  const token = /"[^"\\]*(?:\\.[^"\\]*)*"|-?\d[^\s,\]}]*|[{}]/g;
  let match = applyRegExp(regexpExec, token, [text]) as RegExpExecArray | null;
  while (match) {
    addJsonToken(document, open, match);
    match = applyRegExp(regexpExec, token, [text]) as RegExpExecArray | null;
  }
  return document;
}

function addJsonToken(document: JsonDocument, open: number[], match: RegExpExecArray): void {
  const first = privateTextCharCodeAt(match[0], 0);
  if (first === OPENING_BRACE) {
    pushPrivateArray(open, document.objects.length);
    pushPrivateArray(document.objects, []);
  } else if (first === CLOSING_BRACE) {
    open.length--;
  } else if (first === QUOTE) {
    const end = match.index + match[0].length;
    const value = applyRegExp(regexpExec, JSON_ESCAPE, [match[0]]) === null
      ? privateTextSlice(match[0], 1, -1)
      : privateJsonParse(match[0]) as string;
    const object = isFollowedByColon(document.text, end) ? open[open.length - 1]! : undefined;
    if (object !== undefined) pushPrivateArray(document.objects[object]!, document.strings.length);
    pushPrivateArray(document.strings, { start: match.index, end, value, object });
  } else {
    pushPrivateArray(document.numbers, textToNumber(match[0]));
  }
}

/** In valid JSON, only an object key has a colon after it. */
function isFollowedByColon(text: string, end: number): boolean {
  JSON_COLON.lastIndex = end;
  return applyRegExp(regexpExec, JSON_COLON, [text]) !== null;
}

/** Put masked strings in their place. An unchanged string keeps its spelling. */
export function replaceJsonStrings(document: JsonDocument, masked: string[]): string {
  const { text, strings, objects } = document;
  for (let index = 0; index < objects.length; index++) {
    const positions = objects[index]!;
    if (!somePrivateArray(positions, (at) => masked[at] !== strings[at]!.value)) continue;
    const names = distinctMaskedKeys(
      mapPrivateArray(positions, (position) => strings[position]!.value),
      mapPrivateArray(positions, (position) => masked[position]!),
    );
    for (let key = 0; key < positions.length; key++) masked[positions[key]!] = names[key]!;
  }
  let result = "";
  let cursor = 0;
  for (let index = 0; index < strings.length; index++) {
    const { start, end, value } = strings[index]!;
    if (masked[index] === value) continue;
    result += privateTextSlice(text, cursor, start) + privateJsonStringify(masked[index]);
    cursor = end;
  }
  return result + privateTextSlice(text, cursor);
}

export function assertNoCardNumbers(numbers: readonly number[]): void {
  for (let index = 0; index < numbers.length; index++) assertNoCardNumber(numbers[index]);
}

/**
 * Card networks number their cards from 2 to 6. A number that starts with 1 is
 * more often a timestamp in microseconds.
 */
function assertNoCardNumber(value: unknown): void {
  if (typeof value !== "number") return;
  const text = numberToText(absoluteNumber(value));
  const first = privateTextCharCodeAt(text, 0) - 48;
  if (first < 2 || first > 6 || text.length < 15 || text.length > 16) return;
  for (let index = 0; index < CARD_NUMBER_REPLACEMENTS.length; index++) {
    const { pattern, accept } = CARD_NUMBER_REPLACEMENTS[index]!;
    if (applyRegExp(regexpExec, privateMatcher(pattern), [text]) !== null && accept(text)) {
      throw AGENT_ERROR.create({
        detail: "The structured answer contains a card number as a number, which cannot be " +
          "masked. Use a string for this field in the outputSchema.",
      });
    }
  }
}

/**
 * A provider can split a match anywhere, even before the @ of an email.
 * Keep the unfinished token. Spaces after digits or a closing parenthesis
 * can join groups of a phone or card number, so keep those groups together.
 * What follows `git@host:` or `ssh://git@host/` decides whether it is an SSH
 * remote, and `12:30 1766789012` is a time, not a country code. So do not cut
 * inside any of those.
 */
export function createStreamingPIIFilter(json = false) {
  let pending = "";
  if (json) {
    return {
      push(delta: string): string {
        pending += delta;
        return "";
      },
      flush(): string {
        const text = pending;
        pending = "";
        return filterOutputPII(text, true);
      },
    };
  }
  const boundary = /[^A-Z0-9_@.%+():/?=&[\]`*\\\s-]|(?<![0-9+)\]*/=-])\s/iy;
  const declarationPrefix =
    /(?<=^[ \t]*(export|const|let|var|return|throw|yield|if|while|switch|function))[ \t]/my;
  const mathPrefix = /(?<=\b(?:sum|total):?)[ \t]/iy;
  const urlPrefix = /:\\?\/\\?\/$/;
  const urlEnd = /[\s<>"`|{}^]/;
  let inUrl = false;
  let mathPending = false;
  let statementPending = "";
  let lineStartIndex = 0;
  const context = {
    lineStart: true,
    protectedLine: false,
    fence: "",
    quotes: 0,
    listIndent: 0,
    oldLines: 0,
    newLines: 0,
  };
  let prefix = true;
  const listPrefix = /[> \t*+\d.)-]/;
  let holdLine = false;
  let parentheses = 0;
  let ticks = 0;
  let inline = 0;
  // Checked only after `:` and `/`, so that no other character looks back.
  const heldPrefix = /(?<=\d[:/]|\bssh:\/{0,2}|\bgit@[A-Z0-9.-]+[:/])/iy;
  function isHeld(end: number): boolean {
    const code = privateTextCharCodeAt(pending, end - 1);
    if (code !== COLON && code !== SLASH) return false;
    heldPrefix.lastIndex = end;
    return applyRegExp(regexpExec, heldPrefix, [pending]) !== null;
  }
  function take(end: number): string {
    if (!end) return "";
    const text = privateTextSlice(pending, 0, end);
    pending = privateTextSlice(pending, end);
    lineStartIndex = Math.max(-1, lineStartIndex - end);
    return maskPlainText(text, context);
  }
  return {
    push(delta: string): string {
      const previous = pending.length;
      pending += delta;
      let end = 0;
      for (let index = previous; index < pending.length; index++) {
        const code = privateTextCharCodeAt(pending, index);
        if (
          inUrl && applyRegExp(regexpExec, urlEnd, [privateTextSlice(pending, index, index + 1)])
        ) {
          inUrl = false;
        }
        if (
          code === SLASH && applyRegExp(regexpExec, urlPrefix, [
            privateTextSlice(pending, index > 10 ? index - 10 : 0, index + 1),
          ])
        ) inUrl = true;
        // Keep a possible list marker and the indentation before a fence
        // and any potential hunk header or addition until the line settles.
        if (code === 10 || code === 13) {
          prefix = true;
          parentheses = ticks = inline = 0;
          holdLine = mathPending = false;
          statementPending = "";
          lineStartIndex = index + 1;
          if (code === 13) continue;
        } else {
          if (prefix && (code === 126 || code === 40 || code === 47 || code === 42)) {
            holdLine = true;
          }
          if (code === 40) parentheses++;
          if (code === 41 && parentheses) parentheses--;
          if (code === 96) {
            ticks++;
            if (prefix && ticks >= 3) holdLine = true;
            continue;
          }
          if (ticks) {
            if (!inline) inline = openingTicks(pending, index - ticks, ticks);
            else if (ticks === inline) inline = 0;
            ticks = 0;
            prefix = false;
          }
          if (prefix && (code === 43 || code === 64)) holdLine = true;
          if (prefix && applyRegExp(regexpExec, listPrefix, [pending[index]])) continue;
          prefix = false;
        }
        if (statementPending && code !== 32 && code !== 9) {
          const control = statementPending === "if" || statementPending === "while" ||
            statementPending === "switch";
          if (control ? code === 40 : code === 43 || code === 40 || code === 34 || code === 39) {
            holdLine = true;
          }
          statementPending = "";
        }
        if (inUrl || holdLine || inline || parentheses || statementPending) continue;
        if (mathPending && code !== 32 && code !== 9) {
          mathPending = false;
          if (code >= 48 && code <= 57) holdLine = true;
        }
        if (holdLine) continue;
        declarationPrefix.lastIndex = index;
        mathPrefix.lastIndex = index;
        const statement = lineStartIndex >= 0
          ? applyRegExp(regexpExec, declarationPrefix, [pending]) as RegExpExecArray | null
          : null;
        if (statement) {
          const keyword = statement[1]!;
          if (
            keyword === "export" || keyword === "const" || keyword === "let" ||
            keyword === "var" || keyword === "function"
          ) holdLine = true;
          else statementPending = keyword;
          continue;
        }
        if (applyRegExp(regexpExec, mathPrefix, [pending])) mathPending = true;
        if (mathPending) continue;
        boundary.lastIndex = index;
        const match = applyRegExp(regexpExec, boundary, [pending]) as RegExpExecArray | null;
        if (match?.index === index && !isHeld(index + 1)) end = index + 1;
      }
      // Preserve a single provider chunk when possible. A following delta
      // or the end of the segment settles its last token.
      if (!previous && end < pending.length) return "";
      return take(end);
    },
    flush(): string {
      const text = take(pending.length);
      context.lineStart = true;
      context.protectedLine = false;
      context.fence = "";
      context.oldLines =
        context.newLines =
        context.quotes =
        context.listIndent =
          0;
      inUrl = holdLine = mathPending = false;
      prefix = true;
      statementPending = "";
      lineStartIndex = 0;
      parentheses = inline = ticks = 0;
      return text;
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !isArray(value);
}
