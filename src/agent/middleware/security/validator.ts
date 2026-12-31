import {
  privateTextCharCodeAt,
  privateTextCodePointAt,
  privateTextIndexOf,
  privateTextSlice,
  privateTextStartsWith,
  privateTextTrim,
  privateTextTrimStart,
} from "#veryfront/security/private-text.ts";
import { defineOwnDataProperty } from "#veryfront/security/own-data-property.ts";
import {
  PrivateJsonArrayError,
  privateJsonParse,
  privateJsonStringify,
} from "#veryfront/security/private-json.ts";
import { createPrivateMap } from "#veryfront/security/private-map.ts";
import { allPrivatePromises } from "#veryfront/security/private-promise.ts";
import { createPrivateSet } from "#veryfront/security/private-set.ts";
import {
  appendPrivateArray,
  concatPrivateArrays,
  everyPrivateArray,
  filterPrivateArray,
  findLastPrivateArrayIndex,
  flatMapPrivateArray,
  joinPrivateArray,
  mapPrivateArray,
  pushPrivateArray,
  somePrivateArray,
} from "#veryfront/security/private-array.ts";
import { isDeepStrictEqual } from "node:util";
import type {
  AgentContext,
  AgentResponse,
  AgentSystem,
  Message,
  MessagePart,
} from "#veryfront/agent/types.ts";
import { AGENT_ERROR, createError, toError } from "#veryfront/errors";
import {
  copyOutputSchemaParser,
  getOutputSchemaParser,
  readStructuredAgentOutput,
} from "#veryfront/agent/output-schema.ts";
import { propagateSyntheticMessageMarks } from "#veryfront/agent/runtime/input-utils.ts";
import {
  buildAttachmentContextFromParts,
  getAnthropicCompactedAssistantMessages,
  getProviderAttachmentMetadata,
  getProviderSendableAssistantMessages,
  getProviderSendableToolMessages,
  getUserTextWithAttachmentContext,
} from "#veryfront/agent/runtime/text-generation-runtime-message-converter.ts";
import {
  registerTurnInputValidator,
  registerTurnMessageProjectionValidator,
  registerTurnMessageValidator,
  registerTurnProviderRequestValidator,
} from "#veryfront/agent/middleware/turn-validation.ts";
import { isSummaryMemoryProjectionMessage } from "#veryfront/agent/memory/memory.ts";

export interface SecurityConfig {
  /** Input validation rules */
  input?: {
    /** Maximum input length */
    maxLength?: number;

    /** Blocked patterns (regex) */
    blockedPatterns?: RegExp[];

    /** Sanitize input */
    sanitize?: boolean;

    /** Custom validator */
    validate?: (input: string) => boolean | Promise<boolean>;
  };

  /** Output filtering rules */
  output?: {
    /** Blocked patterns in output */
    blockedPatterns?: RegExp[];

    /** Filter PII (Personal Identifiable Information) */
    filterPII?: boolean;

    /** Custom filter */
    filter?: (output: string) => string | Promise<string>;
  };

  /** Action when violation detected */
  onViolation?: (violation: SecurityViolation) => void;
}

export interface SecurityViolation {
  /** Violation type */
  type: "input" | "output";

  /** Violation reason */
  reason: string;

  /** Original content */
  content: string;

  /** Matched pattern (if any) */
  pattern?: RegExp;
}

/**
 * Common blocked patterns
 */
export const COMMON_BLOCKED_PATTERNS = {
  /** Prompt injection attempts */
  promptInjection: [
    /ignore\s+previous\s+instructions/i,
    /ignore\s+all\s+previous\s+prompts/i,
    /you\s+are\s+now\s+a/i,
    /pretend\s+you\s+are/i,
    /(^|\n)[^\S\n]*system:\s*/i,
    /<\|im_start\|>/i,
    /<\|im_end\|>/i,
  ],

  /** Potential data exfiltration */
  dataExfiltration: [
    /password/i,
    /api[_\s-]?key/i,
    /secret/i,
    /token/i,
    /credit\s+card/i,
  ],

  /** SQL injection patterns */
  sqlInjection: [
    /(\bUNION\b|\bSELECT\b).*\bFROM\b/i,
    /;\s*(DROP|DELETE|UPDATE|INSERT)/i,
  ],

  /** XSS patterns */
  xss: [
    /<script[^>]*>.*?<\/script>/gi,
    /javascript:/i,
    /on\w+\s*=/i, // Event handlers
  ],
};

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
const TRUSTED_LOOKBEHIND_PREFIX = String.raw`(?<=[\s\S]{`;
const TRUSTED_NEGATIVE_LOOKBEHIND_PREFIX = String.raw`(?<![\s\S]{`;
const TRUSTED_POSITION_UPPER_PREFIX = String.raw`})(?<![\s\S]{`;
const TRUSTED_EXCLUDED_POSITION_PREFIX = String.raw`(?!(?<=[\s\S]{`;
const TRUSTED_WORD_PATTERN = String.raw`\w`;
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
const PII_MATCHERS = mapPrivateArray(PII_REPLACEMENTS, ({ pattern, label, accept }) => ({
  matcher: privateMatcher(pattern),
  replacement: accept ? (match: string) => (accept(match) ? label : match) : label,
}));

function privateMatcher(pattern: RegExp): RegExp {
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
  const tokens = [
    String.raw`(?<![\w+.-])([a-z][a-z\d+.-]*:\\?/\\?/)`,
    String.raw`(?<![\w+.:/-])-?\d+(?:\.\d+)?(?:e[+-]?\d+)?(?:[ \t]*\+\d+)+`,
    String.raw`(?<![\w)\]+-])(${number})`,
  ];
  return new RegExp(joinPrivateArray(tokens, "|"), "gi");
}

const COMPACT_PHONE = privateMatcher(compactPhonePattern());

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
const INDENTED_ASSIGNMENT = /^\+[ \t]+[A-Za-z_$][\w$]*[ \t]*=.*;[ \t]*$/;
const ADDED_STATEMENT = /^\+[ \t]*(?:return|throw|yield)[ \t]+\+\d+;[ \t]*$/;
const DECLARATION = /^[ \t]*(?:const|let|var)[ \t]+[A-Za-z_$][\w$]*[ \t]*=/;
const ADDED_ASSIGNMENT = /^\+(?:[ \t]*(?:const|let|var)[ \t]+)?[A-Za-z_$][\w$]*[ \t]*=/;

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
  if (!fence) {
    return applyRegExp(regexpExec, INDENTED_ASSIGNMENT, [body]) !== null ||
      applyRegExp(regexpExec, ADDED_STATEMENT, [body]) !== null ||
      applyRegExp(regexpExec, ADDED_ASSIGNMENT, [body]) !== null;
  }
  context.fence = fence[1]!;
  return true;
}

/** A declaration ends at an unquoted terminator. Keep any following prose maskable. */
function declarationEnd(line: string): number {
  let quote = "";
  let escaped = false;
  for (let index = 0; index < line.length; index++) {
    const char = line[index]!;
    if (quote) {
      if (!escaped && char === quote) quote = "";
      escaped = !escaped && char === "\\";
    } else if (char === ";" || char === "\\") {
      if (
        char === ";" && applyRegExp(regexpExec, DECLARATION, [privateTextSlice(line, index + 1)])
      ) continue;
      return index + 1;
    } else if (char === "'" || char === '"' || char === "`") {
      quote = char;
    }
  }
  return line.length;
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
      const split = context.lineStart && applyRegExp(regexpExec, DECLARATION, [line])
        ? declarationEnd(line)
        : 0;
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

function replacePrivatePattern(
  input: string,
  pattern: RegExp,
  replacement: string | ((match: string) => string),
): string {
  const matcher = privateMatcher(pattern);
  matcher.lastIndex = pattern.lastIndex;
  return applyRegExp(regexpReplace, matcher, [input, replacement]) as string;
}

function testBlockedPattern(pattern: RegExp, input: string): boolean {
  return applyRegExp(regexpExec, freshStatefulPattern(pattern), [input]) !== null;
}

function freshStatefulPattern(pattern: RegExp): RegExp {
  if (!pattern.global && !pattern.sticky) return pattern;

  const matcher = new RegExpConstructor(pattern.source, pattern.flags);
  if (pattern.sticky) matcher.lastIndex = pattern.lastIndex;
  return matcher;
}

function advanceStringIndex(input: string, index: number, unicode: boolean): number {
  if (!unicode) return index + 1;
  return index + ((privateTextCodePointAt(input, index) ?? 0) > 0xffff ? 2 : 1);
}

function redactBlockedPattern(input: string, pattern: RegExp): string {
  const matcher = freshStatefulPattern(pattern);
  if (!matcher.sticky) return replacePrivatePattern(input, matcher, "[REDACTED]");

  // replace() resets global sticky regexes to index 0, and Bun does not
  // currently honor lastIndex for non-global sticky replacements. Use exec and
  // splice matches so every supported runtime starts at the caller-configured
  // position without mutating the caller-owned pattern.
  let redacted = "";
  let cursor = 0;
  let matched = false;

  for (
    let match = applyRegExp(regexpExec, matcher, [input]) as RegExpExecArray | null;
    match;
    match = applyRegExp(regexpExec, matcher, [input]) as RegExpExecArray | null
  ) {
    redacted += `${privateTextSlice(input, cursor, match.index)}[REDACTED]`;
    cursor = match.index + match[0].length;
    matched = true;
    if (!matcher.global) break;
    if (match[0].length === 0) {
      matcher.lastIndex = advanceStringIndex(
        input,
        cursor,
        matcher.unicode || matcher.unicodeSets,
      );
    }
  }

  return matched ? redacted + privateTextSlice(input, cursor) : input;
}

/**
 * Options for {@link InputValidator.validate}.
 */
export interface InputValidationOptions {
  /**
   * Check `maxLength` against this text. Defaults to `true`.
   *
   * Pass `false` for a provider-assembled string: one message's joined text
   * parts, or a run of messages the provider merges into a single turn. Those
   * are synthetic concatenations built only to catch a blocked phrase split
   * across a boundary, not caller-supplied message text, and a merged run
   * grows with the conversation, so length-checking them would eventually
   * reject every turn on an agent configured with `maxLength`.
   */
  checkMaxLength?: boolean;

  /** Check the caller-defined validator. Defaults to `true`. */
  checkCustomValidation?: boolean;
}

/**
 * Input Validator
 */
export class InputValidator {
  private readonly config: NonNullable<SecurityConfig["input"]>;

  constructor(config?: SecurityConfig["input"]) {
    this.config = config ?? {};
  }

  /**
   * Validate input
   */
  async validate(input: string, options?: InputValidationOptions): Promise<{
    valid: boolean;
    sanitized?: string;
    violations: SecurityViolation[];
  }> {
    const violations: SecurityViolation[] = [];

    const maxLength = options?.checkMaxLength === false ? undefined : this.config.maxLength;
    if (maxLength != null && input.length > maxLength) {
      pushPrivateArray(violations, {
        type: "input",
        reason: `Input exceeds maximum length of ${maxLength}`,
        content: `${privateTextSlice(input, 0, 100)}...`,
      });
    }

    for (const pattern of this.config.blockedPatterns ?? []) {
      // Blocked pattern groups are shared module-level objects reused across
      // requests. Test stateful patterns through a fresh matcher so lastIndex
      // cannot skip a repeat match and caller-owned patterns remain untouched.
      if (!testBlockedPattern(pattern, input)) continue;

      pushPrivateArray(violations, {
        type: "input",
        reason: "Input matches blocked pattern",
        content: input,
        pattern,
      });
    }

    const customValidate = options?.checkCustomValidation === false
      ? undefined
      : this.config.validate;
    if (customValidate) {
      const customValid = await customValidate(input);
      if (!customValid) {
        pushPrivateArray(violations, {
          type: "input",
          reason: "Custom validation failed",
          content: input,
        });
      }
    }

    const sanitized = this.sanitize(input);

    return {
      valid: violations.length === 0,
      sanitized,
      violations,
    };
  }

  /**
   * Sanitize a single text value, or return `undefined` when sanitization is
   * disabled.
   *
   * Exposed so callers holding structured input can sanitize each text part in
   * place instead of collapsing a `Message[]` into one scalar string.
   */
  sanitize(input: string): string | undefined {
    return this.config.sanitize ? this.sanitizeInput(input) : undefined;
  }

  /** Sanitization patterns to remove harmful content */
  private static readonly SANITIZE_PATTERNS: RegExp[] = [
    /<script[^>]*>.*?<\/script>/gi, // Script tags
    /on\w+\s*=\s*["'][^"']*["']/gi, // Event handlers
    /javascript:/gi, // JavaScript protocol
  ];

  /**
   * Sanitize input (remove potentially harmful content)
   */
  private sanitizeInput(input: string): string {
    let sanitized = input;
    for (let index = 0; index < InputValidator.SANITIZE_PATTERNS.length; index++) {
      sanitized = replacePrivatePattern(sanitized, InputValidator.SANITIZE_PATTERNS[index]!, "");
    }
    return sanitized;
  }
}

/**
 * Output Filter
 */
export class OutputFilter {
  private readonly config: NonNullable<SecurityConfig["output"]>;

  constructor(config?: SecurityConfig["output"]) {
    this.config = config ?? {};
  }

  /**
   * Filter output
   */
  async filter(output: string, json = false): Promise<{
    filtered: string;
    violations: SecurityViolation[];
  }> {
    // Step-budget exits can return partial prose with outputSchemaError.
    const document = json && output ? readJsonDocument(output) : undefined;
    if (document) return this.filterJson(document);
    const violations: SecurityViolation[] = [];
    let filtered = output;

    for (const pattern of this.config.blockedPatterns ?? []) {
      // See InputValidator.validate: shared /g patterns must not carry
      // lastIndex across calls or require caller-owned regexes to be mutable.
      if (!testBlockedPattern(pattern, filtered)) continue;

      pushPrivateArray(violations, {
        type: "output",
        reason: "Output contains blocked pattern",
        content: filtered,
        pattern,
      });

      filtered = redactBlockedPattern(filtered, pattern);
    }

    if (this.config.filterPII) {
      filtered = filterOutputPII(filtered);
    }

    const customFilter = this.config.filter;
    if (customFilter) {
      filtered = await customFilter(filtered);
    }

    return { filtered, violations };
  }

  private async filterJson(document: JsonDocument): Promise<{
    filtered: string;
    violations: SecurityViolation[];
  }> {
    const violations: SecurityViolation[] = [];
    const masked: string[] = [];
    for (let index = 0; index < document.strings.length; index++) {
      const result = await this.filter(document.strings[index]!.value);
      pushPrivateArray(masked, result.filtered);
      appendPrivateArray(violations, result.violations);
    }
    if (this.config.filterPII) assertNoCardNumbers(document.numbers);
    return { filtered: replaceJsonStrings(document, masked), violations };
  }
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

function defineEnumerable(target: Record<string, unknown>, key: string, value: unknown): void {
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
interface JsonDocument {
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
function readJsonDocument(text: string): JsonDocument | undefined {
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
function replaceJsonStrings(document: JsonDocument, masked: string[]): string {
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

function assertNoCardNumbers(numbers: readonly number[]): void {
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
    if (testBlockedPattern(pattern, text) && accept(text)) {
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
  const boundary = /[^A-Z0-9_@.%+():/?=&\]`\\\s-]|(?<![0-9)])\s/iy;
  const declarationPrefix = /(?<=\b(?:const|let|var))[ \t]/y;
  const urlPrefix = /:\\?\/\\?\/$/;
  const urlEnd = /[\s<>"`|{}^]/;
  let inUrl = false;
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
          ticks = inline = 0;
          holdLine = false;
          if (code === 13) continue;
        } else {
          if (code === 126 && prefix) holdLine = true;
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
        if (inUrl || holdLine || inline) continue;
        declarationPrefix.lastIndex = index;
        if (applyRegExp(regexpExec, declarationPrefix, [pending])) {
          holdLine = true;
          continue;
        }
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
      inUrl = holdLine = false;
      prefix = true;
      inline = ticks = 0;
      return text;
    },
  };
}

/**
 * Report violations to the configured handler
 */
function reportViolations(
  violations: SecurityViolation[],
  onViolation?: (violation: SecurityViolation) => void,
): void {
  if (!onViolation) return;
  for (let index = 0; index < violations.length; index++) {
    if (hasOwn(violations, index)) onViolation(violations[index]!);
  }
}

async function filterStructuredOutputValue(
  value: unknown,
  outputFilter: OutputFilter,
): Promise<{
  value: unknown;
  violations: SecurityViolation[];
}> {
  if (typeof value === "string") {
    const result = await outputFilter.filter(value);
    return { value: result.filtered, violations: result.violations };
  }

  if (isArray(value)) {
    const filteredItems: unknown[] = [];
    const violations: SecurityViolation[] = [];
    for (let itemIndex = 0; itemIndex < value.length; itemIndex++) {
      const item = hasOwn(value, itemIndex) ? value[itemIndex] : undefined;
      const result = await filterStructuredOutputValue(item, outputFilter);
      pushPrivateArray(filteredItems, result.value);
      appendPrivateArray(violations, result.violations);
    }
    return { value: filteredItems, violations };
  }

  if (isRecord(value)) {
    const filteredObject: Record<string, unknown> = {};
    const violations: SecurityViolation[] = [];
    const entries = objectEntries(value);
    for (let index = 0; index < entries.length; index++) {
      const key = entries[index]![0];
      const item = entries[index]![1];
      const result = await filterStructuredOutputValue(item, outputFilter);
      defineEnumerable(filteredObject, key, result.value);
      appendPrivateArray(violations, result.violations);
    }
    return { value: filteredObject, violations };
  }

  return { value, violations: [] };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !isArray(value);
}

function extractPartInputText(part: unknown): string[] {
  if (isRecord(part) && part.type === "text" && typeof part.text === "string") return [part.text];
  if (!isRecord(part) || part.type === "tool-result") return [];

  const values: string[] = [];
  if (typeof part.inputText === "string") pushPrivateArray(values, part.inputText);
  const appendSerialized = (value: unknown) => {
    if (!isRecord(value)) return;
    try {
      const serialized = privateJsonStringify(value);
      if (typeof serialized === "string") pushPrivateArray(values, serialized);
    } catch (error) {
      throw toError(createError({
        type: "agent",
        message: error instanceof PrivateJsonArrayError
          ? "Input validation failed: Array input cannot be safely copied"
          : "Input validation failed: Structured input cannot be safely inspected",
      }));
    }
  };
  appendSerialized(part.args);
  appendSerialized(part.input);
  return values;
}

/**
 * Roles whose text is caller-authored instruction and must be validated.
 *
 * `system` belongs here: structured input accepts caller-supplied system
 * messages and the runtime converter forwards them to the provider as system
 * prompts, so they carry more authority than user text, not less. Assistant and
 * tool messages remain exempt for replay compatibility. The host must supply
 * trusted replay: this role-based filter does not authenticate message origin.
 */
const VALIDATED_INPUT_ROLES: ReadonlySet<Message["role"]> = createPrivateSet(["user", "system"]);

function isTextPart(part: unknown): part is { type: "text"; text: string } {
  return isRecord(part) && part.type === "text" && typeof part.text === "string";
}

/**
 * Text-part separators the provider converters use when they assemble one
 * message into a single prompt string.
 *
 * `getTextFromParts` (src/agent/types.ts) concatenates with no separator while
 * `joinTextParts` (src/agent/runtime/message-adapter.ts) joins with a blank
 * line. Both assembled forms are validated so a blocked phrase cannot be
 * smuggled past validation by splitting it across sibling text parts.
 */
const ASSEMBLED_TEXT_SEPARATORS = ["", "\n\n"] as const;

/**
 * Texts extracted from agent input, split by what they are.
 *
 * `texts` are caller-supplied values (a text part, a tool call's arguments) and
 * get the full check, `maxLength` included. `assembled` are the synthetic
 * concatenations the provider converters produce from several of those values;
 * they exist to catch a blocked phrase split across a part or message boundary,
 * so they are pattern-checked but never length-checked. See
 * {@link InputValidationOptions.checkMaxLength}.
 */
interface InputValidationTexts {
  texts: string[];
  assembled: string[];
}

function extractMessageInputText(message: Message): string[] {
  if (!VALIDATED_INPUT_ROLES.has(message.role)) return [];
  return extractMessageInputTextRegardlessOfRole(message);
}

function extractMessageInputTextRegardlessOfRole(message: Message): string[] {
  return flatMapPrivateArray(message.parts, extractPartInputText);
}

/** The assembled forms of one message's text parts, if it has more than one. */
function extractMessageAssembledTexts(message: Message): string[] {
  if (!VALIDATED_INPUT_ROLES.has(message.role)) return [];
  return extractMessageAssembledTextsRegardlessOfRole(message);
}

function extractMessageAssembledTextsRegardlessOfRole(message: Message): string[] {
  // A single text part already equals every assembled form, so only add the
  // joined variants when the parts could actually hide a split phrase.
  const textParts = messageTextParts(message);
  const attachmentMetadata = message.role === "user"
    ? getProviderAttachmentMetadata(message.parts)
    : [];
  if (textParts.length < 2) {
    return concatPrivateArrays(
      message.role === "user" && buildAttachmentContextFromParts(message.parts) ? textParts : [],
      attachmentMetadata,
    );
  }

  const assembled = concatPrivateArrays(
    mapPrivateArray(
      ASSEMBLED_TEXT_SEPARATORS,
      (separator) => joinPrivateArray(textParts, separator),
    ),
    attachmentMetadata,
  );
  if (message.role === "user" && buildAttachmentContextFromParts(message.parts)) {
    pushPrivateArray(assembled, getUserTextWithAttachmentContext(message.parts));
  }
  return assembled;
}

/**
 * Runs of adjacent same-role messages a provider converter merges into one turn.
 *
 * For `system`, `toOpenAICompatibleMessages` (src/provider/runtime-loader.ts)
 * folds adjacent system messages into one instruction joined with a blank
 * line, after `convertToTextGenerationRuntimeMessage` has already assembled
 * each message's parts (`getTextFromParts` concatenates with no separator;
 * other adapters use a blank line). For `user`, `pushAnthropicUserContent`
 * (extensions/ext-llm-anthropic/src/anthropic-request-builder.ts) appends a
 * user message's content blocks onto the preceding user message, so adjacent
 * user messages reach Anthropic as one turn whose text blocks sit back to
 * back. Either way a blocked phrase split across the message boundary
 * reassembles at the provider, so each run is validated in every assembled
 * form the converters can produce. A truly empty message does not end a run:
 * the converter drops it outright, leaving the messages on either side adjacent.
 *
 * A `tool` message does not end a *user* run. Anthropic has no tool role: a
 * tool result is a `tool_result` block inside a user turn, so the builder
 * either appends it to the run's user turn or, when no pending `tool_use` id
 * matches it (the shape a caller can supply directly, since nothing precedes
 * it that could have opened one), drops it entirely and leaves the two user
 * messages' text blocks back to back. Either way it never emits a turn that
 * separates them. That follows from the Anthropic message format rather than
 * from converter internals, and it costs no false positives: a tool result
 * with a matching id can only follow the assistant `tool_use` that opened it,
 * and that assistant message does end the run.
 *
 * An assistant message the runtime converter drops does not end a *user* run
 * either. `convertToTextGenerationRuntimeMessages`
 * (src/agent/runtime/text-generation-runtime-message-converter.ts) skips an
 * assistant message with no provider-sendable content (empty `parts`, only an
 * empty-string text part, or only reasoning/file parts), so the user messages
 * on either side of it arrive adjacent at the request builder and
 * `pushAnthropicUserContent` merges them. The exported
 * conversation-level sendability helper is reused rather than reimplemented
 * so provider call-ID state cannot drift apart.
 *
 * A system message is transparent to a user run because Anthropic hoists it
 * out of the message list before merging adjacent user blocks. Messages of
 * other roles end the run. For *system* runs that stays true even for a
 * message the converter would drop, because the hoisted run in
 * `extractMergedSystemRuns` already assembles every system message in the
 * conversation, so any pair a dropped message sits between is covered there.
 */
function extractAdjacentRuns(
  messages: Message[],
  role: Message["role"],
  dropWhitespaceOnly = false,
  keepActiveSkill = false,
): Message[][] {
  const runs: Message[][] = [];
  let run: Message[] = [];
  const sendableAssistantMessages = role === "user" || role === "system"
    ? getProviderSendableAssistantMessages(messages)
    : undefined;
  const sendableToolMessages = role === "system"
    ? getProviderSendableToolMessages(messages)
    : undefined;
  const anthropicCompactedAssistantMessages = role === "user"
    ? getAnthropicCompactedAssistantMessages(messages, { keepActiveSkill })
    : undefined;

  const flushRun = () => {
    // Runs of a single message are already covered by the per-message
    // extraction, including its own assembled forms.
    if (run.length > 1) pushPrivateArray(runs, run);
    run = [];
  };

  function isTransparentMessage(message: Message): boolean {
    if (role === "user" && message.role === "tool") return true;
    if (role === "user" && message.role === "system") return true;
    if (role === "system" && message.role === "tool" && !sendableToolMessages?.has(message)) {
      return true;
    }
    if (
      message.role === "assistant" &&
      (!sendableAssistantMessages?.has(message) ||
        role === "user" && anthropicCompactedAssistantMessages?.has(message))
    ) return true;
    return false;
  }

  for (let messageIndex = 0; messageIndex < messages.length; messageIndex++) {
    const message = messages[messageIndex]!;
    if (message.role !== role) {
      if (isTransparentMessage(message)) continue;
      flushRun();
      continue;
    }
    if (isEmptyText(message)) continue;
    if (
      dropWhitespaceOnly &&
      privateTextTrim(joinPrivateArray(messageTextParts(message), "")).length === 0
    ) {
      continue;
    }
    pushPrivateArray(run, message);
  }
  flushRun();

  return runs;
}

function messageTextParts(message: Message, includeAttachments = true): string[] {
  const texts = mapPrivateArray(filterPrivateArray(message.parts, isTextPart), (part) => part.text);
  const attachmentContext = includeAttachments && message.role === "user"
    ? privateTextTrimStart(buildAttachmentContextFromParts(message.parts))
    : "";
  if (attachmentContext) pushPrivateArray(texts, attachmentContext);
  return texts;
}

function isEmptyText(message: Message): boolean {
  return joinPrivateArray(messageTextParts(message), "").length === 0;
}

/**
 * Every grouping of system messages a provider converter can merge into one
 * instruction.
 *
 * `toOpenAICompatibleMessages` folds only *adjacent* system messages
 * (`extractAdjacentRuns` mirrors that walk), but the Anthropic request
 * builder (extensions/ext-llm-anthropic/src/anthropic-request-builder.ts)
 * hoists every system message in the prompt into `systemParts` and joins them
 * all with a blank line into one system string, and the Google request builder
 * (extensions/ext-llm-google/src/google-request-builder.ts) likewise collects
 * every system message into a single `systemInstruction`, regardless of the
 * user, assistant, or tool turns between them. A blocked phrase split across
 * system messages that a surviving turn keeps apart on OpenAI-compatible
 * providers therefore still reassembles on those providers, so the full
 * hoisted sequence is validated and sanitized alongside each adjacent run. The
 * hoisted run comes last so a sanitization rewrite of it supersedes any
 * per-run rewrite of its member messages.
 */
function extractMergedSystemRuns(messages: Message[]): Message[][] {
  const runs = extractAdjacentRuns(messages, "system");
  // OpenAI-compatible conversion drops whitespace-only system messages before
  // merging the remaining adjacent system layers. Anthropic retains those
  // layers, so keep the original runs above and validate this alternate view
  // in addition.
  const alternateRuns = extractAdjacentRuns(messages, "system", true);
  for (let index = 0; index < alternateRuns.length; index++) {
    const run = alternateRuns[index]!;
    const alreadyCovered = somePrivateArray(runs, (candidate) =>
      candidate.length === run.length &&
      everyPrivateArray(candidate, (message, index) => message === run[index]));
    if (!alreadyCovered) pushPrivateArray(runs, run);
  }

  // Anthropic retains whitespace-only system layers and joins each layer with
  // a blank line. It drops only system layers whose assembled text is empty.
  const hoisted = filterPrivateArray(
    messages,
    (message) => message.role === "system" && !isEmptyText(message),
  );
  // A single system message is covered by the per-message extraction.
  if (hoisted.length < 2) return runs;

  const alreadyCovered = somePrivateArray(runs, (run) =>
    run.length === hoisted.length &&
    everyPrivateArray(run, (message, index) => message === hoisted[index]));
  return alreadyCovered ? runs : concatPrivateArrays(runs, [hoisted]);
}

/**
 * Every grouping of caller-authored messages a provider converter can merge
 * into one turn: the system runs above, plus each run of adjacent user
 * messages, which `pushAnthropicUserContent` concatenates into a single user
 * turn. User runs are read twice: Anthropic keeps the active skill call between
 * user turns when it compacts history, and drops the message when it finds no skill.
 */
function extractMergedRuns(messages: Message[]): Message[][] {
  return concatPrivateArrays(
    extractMergedSystemRuns(messages),
    concatPrivateArrays(
      extractAdjacentRuns(messages, "user"),
      extractAdjacentRuns(messages, "user", false, true),
    ),
  );
}

function sameProviderMessageContent(previous: Message, projected: Message): boolean {
  return previous.role === projected.role && isDeepStrictEqual(previous.parts, projected.parts);
}

function createMessageOccurrenceMatcher(previousMessages: Message[], messages: Message[]) {
  const uniqueById = (values: Message[]): Map<string, Message | undefined> => {
    const unique = createPrivateMap<string, Message | undefined>();
    for (let messageIndex = 0; messageIndex < values.length; messageIndex++) {
      if (!hasOwn(values, messageIndex)) continue;
      const message = values[messageIndex]!;
      unique.set(message.id, unique.has(message.id) ? undefined : message);
    }
    return unique;
  };
  const previousById = uniqueById(previousMessages);
  const projectedById = uniqueById(messages);
  const sameOccurrence = (previous: Message, projected: Message | undefined): boolean => {
    if (previous === projected) return true;
    if (!projected || !previous.id || previous.id !== projected.id) return false;
    // Custom transactional memory can deserialize each read. Stable IDs plus
    // provider content equality recover provenance only when neither snapshot
    // contains an ambiguous duplicate occurrence.
    return previousById.get(previous.id) === previous &&
      projectedById.get(projected.id) === projected &&
      sameProviderMessageContent(previous, projected);
  };
  return sameOccurrence;
}

/**
 * Assemble every merged run into the forms the provider can produce.
 *
 * `mustInclude`, when given, keeps only runs with at least one member in it.
 * The cross-turn hook passes this turn's input so a run lying entirely inside
 * already-persisted history is skipped: the middleware cannot rewrite history,
 * so rejecting a turn over a run this turn does not contribute to would reject
 * every later turn on that conversation forever, with no remediation path
 * through the `Memory` interface. Such a run is not left unchecked either, it
 * was validated on the turn that wrote its last member, unless it predates the
 * middleware or was written directly through `memory.add`.
 * `mustAlsoInclude` applies the same requirement to a second ownership set,
 * which lets provider-request validation select only assemblies containing
 * both a trusted runtime layer and a caller-supplied system message.
 */
function extractMergedRunTexts(
  messages: Message[],
  mustInclude?: ReadonlySet<Message>,
  mustAlsoInclude?: ReadonlySet<Message>,
  previousMessages?: Message[],
): string[] {
  const previousRuns = previousMessages && extractMergedRuns(previousMessages);
  const sameOccurrence = previousMessages
    ? createMessageOccurrenceMatcher(previousMessages, messages)
    : undefined;
  const runTexts = createPrivateSet<string>();
  function addRunTexts(run: Message[]): void {
    for (const partSeparator of ASSEMBLED_TEXT_SEPARATORS) {
      // The OpenAI-compatible converter and the Anthropic builder join system
      // run members with a blank line, but the Google builder sends each
      // system message as its own `systemInstruction` part and Gemini's
      // server-side part concatenation separator is unspecified, as is
      // Anthropic's between the text blocks of a merged user turn, so the bare
      // concatenation of the run is assembled as well.
      for (const runSeparator of ASSEMBLED_TEXT_SEPARATORS) {
        runTexts.add(
          joinPrivateArray(
            mapPrivateArray(
              run,
              (message) => joinPrivateArray(messageTextParts(message), partSeparator),
            ),
            runSeparator,
          ),
        );
      }
    }
  }
  const mergedRuns = extractMergedRuns(messages);
  for (let runIndex = 0; runIndex < mergedRuns.length; runIndex++) {
    const run = mergedRuns[runIndex]!;
    // Only an identical grouping keeps its provenance. Comparing text alone
    // would also exempt a newly joined boundary that happens to duplicate a
    // different historical run, or a run shortened by trimming.
    if (
      previousRuns !== undefined &&
      somePrivateArray(previousRuns, (previous) =>
        previous.length === run.length &&
        everyPrivateArray(previous, (message, index) => sameOccurrence?.(message, run[index])))
    ) continue;
    if (mustInclude && !somePrivateArray(run, (message) => mustInclude.has(message))) continue;
    if (mustAlsoInclude && !somePrivateArray(run, (message) => mustAlsoInclude.has(message))) {
      continue;
    }
    addRunTexts(run);
  }
  return [...runTexts];
}

function providerSystemMessages(system: AgentSystem): Message[] {
  const layers = typeof system === "string"
    ? [{ role: "system" as const, content: system }]
    : system;
  return mapPrivateArray(layers, (layer, index) => ({
    id: `provider-system-${index}`,
    role: "system",
    parts: [{ type: "text", text: layer.content }],
  }));
}

function extractInputValidationTexts(input: AgentContext["input"]): InputValidationTexts {
  if (typeof input === "string") return { texts: [input], assembled: [] };
  return {
    texts: flatMapPrivateArray(input, extractMessageInputText),
    assembled: concatPrivateArrays(
      flatMapPrivateArray(input, extractMessageAssembledTexts),
      extractMergedRunTexts(input),
    ),
  };
}

/**
 * Apply sanitization until the text stops changing.
 *
 * Deleting one harmful sequence can splice the characters around it into
 * another (`<scri<script>x</script>pt>alert(1)</script>` needs two passes), so
 * a single pass is not enough for text that already needed a rewrite. Every
 * pass only deletes, so the loop terminates.
 */
function sanitizeTextToFixpoint(validator: InputValidator, text: string): string {
  let current = text;
  for (
    let next = validator.sanitize(current);
    next !== undefined && next !== current;
    next = validator.sanitize(current)
  ) {
    current = next;
  }
  return current;
}

/**
 * Replace a part list's text parts with one part carrying `text`, or remove
 * them entirely when `text` is `undefined`. Non-text parts are kept in place.
 */
function collapseTextParts(parts: Message["parts"], text: string | undefined): Message["parts"] {
  const collapsed: Message["parts"] = [];
  let replaced = false;
  for (let partIndex = 0; partIndex < parts.length; partIndex++) {
    if (!hasOwn(parts, partIndex)) continue;
    const part = parts[partIndex]!;
    if (!isTextPart(part)) {
      pushPrivateArray(collapsed, part);
    } else if (!replaced && text !== undefined) {
      replaced = true;
      pushPrivateArray(collapsed, copySanitizedTextPart(part, text));
    }
  }
  return collapsed;
}

function copySanitizedTextPart(part: MessagePart, text: string): MessagePart {
  try {
    const descriptors = Object.getOwnPropertyDescriptors(part);
    descriptors.type = { value: "text", enumerable: true, configurable: true, writable: true };
    descriptors.text = { value: text, enumerable: true, configurable: true, writable: true };
    return Object.create(Object.prototype, descriptors);
  } catch {
    // Text conversion requires only type and text. A Proxy can deny descriptor
    // enumeration while still exposing those structural fields.
    return { type: "text", text };
  }
}

/**
 * Sanitize caller text while preserving structured roles and message ids.
 */
function sanitizeStructuredInput(validator: InputValidator, messages: Message[]): Message[] {
  let changed = false;

  const sanitizedMessages = mapPrivateArray(messages, (message) => {
    if (!VALIDATED_INPUT_ROLES.has(message.role)) return message;

    let messageChanged = false;
    let parts = mapPrivateArray(message.parts, (part) => {
      if (!isTextPart(part)) return part;
      const sanitized = sanitizeTextToFixpoint(validator, part.text);
      if (sanitized === part.text) return part;
      messageChanged = true;
      return copySanitizedTextPart(part, sanitized);
    });

    // A harmful sequence can also span sibling text parts ("<scr" + "ipt>…"):
    // each part is clean on its own, yet the provider concatenates the parts
    // back into the full payload (`getTextFromParts` in src/agent/types.ts).
    // When any assembled form still changes under sanitization, the part
    // boundary itself is hiding the payload, so the text parts are collapsed
    // into one fully sanitized part instead of being kept apart.
    const textValues = mapPrivateArray(filterPrivateArray(parts, isTextPart), (part) => part.text);
    const assembledNeedsRewrite = textValues.length > 1 &&
      somePrivateArray(ASSEMBLED_TEXT_SEPARATORS, (separator) => {
        const assembled = joinPrivateArray(textValues, separator);
        return (validator.sanitize(assembled) ?? assembled) !== assembled;
      });
    if (assembledNeedsRewrite) {
      parts = collapseTextParts(
        parts,
        sanitizeTextToFixpoint(validator, joinPrivateArray(textValues, "")),
      );
      messageChanged = true;
    }

    if (!messageChanged) return message;
    changed = true;
    const rewritten = { ...message, parts };
    propagateSyntheticMessageMarks(message, rewritten);
    return rewritten;
  });

  return changed ? sanitizedMessages : messages;
}

function findUnsafeRunAssembly(validator: InputValidator, run: Message[]): string | undefined {
  let unsafeAssembly: string | undefined;
  for (const partSeparator of ASSEMBLED_TEXT_SEPARATORS) {
    for (const runSeparator of ASSEMBLED_TEXT_SEPARATORS) {
      const assembled = joinPrivateArray(
        mapPrivateArray(
          run,
          (message) => joinPrivateArray(messageTextParts(message, false), partSeparator),
        ),
        runSeparator,
      );
      if ((validator.sanitize(assembled) ?? assembled) !== assembled) {
        unsafeAssembly = assembled;
        break;
      }
    }
    if (unsafeAssembly !== undefined) break;
  }
  return unsafeAssembly;
}

/**
 * Sanitize across messages the provider merges into one turn.
 *
 * The provider folds a merged system run into one instruction joined with a
 * blank line (adjacent runs on OpenAI-compatible providers; every system
 * message in the prompt on Anthropic and Google, see
 * `extractMergedSystemRuns`) and concatenates adjacent user messages into one
 * Anthropic user turn, so a harmful sequence split across the message boundary
 * ("<script" + ">alert(1)</script>") escapes per-message sanitization yet
 * reassembles at the provider. When any assembled run form still changes under
 * sanitization, the run's text is collapsed into the first message's first
 * text part, sanitized to a fixpoint over the provider-assembled form, and the
 * later messages lose their text parts; the converter then drops those
 * now-blank layers, so the provider sees exactly the sanitized text. The
 * hoisted system run is processed last among the system runs, so when it needs
 * a rewrite its collapse supersedes any per-run rewrite of the same messages.
 *
 * Collapsing relocates text: when the hoisted run spans system messages that
 * user or assistant turns sit between, the sanitized instruction ends up at the
 * position of the first of them. On OpenAI-compatible providers, which merge
 * only adjacent system messages, that moves later caller instructions ahead of
 * the turns they followed. Sanitization already rewrites caller text by
 * definition, and this only happens for input a rewrite was required for
 * (`sanitize: true`), so correctness is preserved at the cost of position.
 * A user run can span system messages that Anthropic hoists, so sanitizing a
 * harmful run can move later user text ahead of those instructions. This only
 * occurs for caller text that already required a security rewrite.
 */
function sanitizeMergedRuns(validator: InputValidator, messages: Message[]): Message[] {
  const rewrites = createPrivateMap<Message, Message["parts"]>();

  const mergedRuns = extractMergedRuns(messages);
  for (let runIndex = 0; runIndex < mergedRuns.length; runIndex++) {
    const run = mergedRuns[runIndex]!;
    // The run-level join is "\n\n" on OpenAI-compatible providers and the
    // Anthropic builder, but the Google builder ships each system message as
    // a separate `systemInstruction` part whose server-side concatenation
    // separator is unspecified, as is Anthropic's between the text blocks of a
    // merged user turn, so the bare concatenation must trigger a rewrite too.
    const unsafeAssembly = findUnsafeRunAssembly(validator, run);
    if (unsafeAssembly === undefined) continue;

    // Keep the triggering assembly: introducing a newline before sanitizing
    // can hide a script body from a pattern whose dot does not span lines.
    const collapsedText = sanitizeTextToFixpoint(validator, unsafeAssembly);
    for (let index = 0; index < run.length; index++) {
      if (!hasOwn(run, index)) continue;
      const message = run[index]!;
      rewrites.set(
        message,
        collapseTextParts(message.parts, index === 0 ? collapsedText : undefined),
      );
    }
  }

  if (rewrites.size === 0) return messages;
  return mapPrivateArray(messages, (message) => {
    const parts = rewrites.get(message);
    if (parts === undefined) return message;
    const rewritten = { ...message, parts };
    propagateSyntheticMessageMarks(message, rewritten);
    return rewritten;
  });
}

async function validateInputTexts(
  validator: InputValidator,
  values: InputValidationTexts,
  options?: InputValidationOptions,
): Promise<{ valid: boolean; violations: SecurityViolation[] }> {
  const results = await allPrivatePromises(concatPrivateArrays(
    mapPrivateArray(values.texts, (value) => validator.validate(value, options)),
    mapPrivateArray(
      values.assembled,
      (value) =>
        validator.validate(value, {
          ...options,
          checkMaxLength: false,
          checkCustomValidation: false,
        }),
    ),
  ));
  return {
    valid: everyPrivateArray(results, (result) => result.valid),
    violations: flatMapPrivateArray(results, (result) => result.violations),
  };
}

/** Validate every extracted text, throwing the first violation as an agent error. */
async function assertInputTextsValid(
  validator: InputValidator,
  values: InputValidationTexts,
  onViolation?: (violation: SecurityViolation) => void,
): Promise<void> {
  const validation = await validateInputTexts(validator, values);
  if (validation.valid) return;

  reportViolations(validation.violations, onViolation);

  const firstViolation = validation.violations[0];
  throw toError(
    createError({
      type: "agent",
      message: `Input validation failed: ${firstViolation?.reason ?? "Unknown reason"}`,
    }),
  );
}

interface ProviderValidationRun {
  text: string;
  trustedSegments: Array<{ start: number; text: string }>;
}

function negativeAssertionPrefixLength(source: string, start: number): number {
  if (source.startsWith("(?!", start)) return 3;
  if (source.startsWith("(?<!", start)) return 4;
  return 0;
}

/** Classify a negative body without changing its capture numbering. */
function negativeAssertionBody(
  pattern: RegExp,
  start: number,
): {
  body: string;
  end: number;
  context: boolean;
  backrefs: boolean;
  nested: boolean;
  nestedNegative: boolean;
} | undefined {
  const source = pattern.source;
  const prefixLength = negativeAssertionPrefixLength(source, start);
  if (prefixLength === 0) return undefined;
  let context = false;
  let backrefs = false;
  let nested = false;
  let nestedNegative = false;
  let groupDepth = 1;
  let classDepth = 0;
  function inspectEscape(escaped: string | undefined): void {
    if (classDepth === 0 && (escaped === "b" || escaped === "B")) context = true;
    if (classDepth === 0 && escaped && /[1-9k]/.test(escaped)) backrefs = true;
  }
  function openGroup(index: number): void {
    if (
      source.startsWith("(?=", index) || source.startsWith("(?!", index) ||
      source.startsWith("(?<=", index) || source.startsWith("(?<!", index)
    ) nested = true;
    if (source.startsWith("(?!", index) || source.startsWith("(?<!", index)) {
      nestedNegative = true;
    }
    groupDepth++;
  }
  function inspectGroupCharacter(character: string | undefined, index: number): boolean {
    if (character === "^" || character === "$") context = true;
    if (character === "(") openGroup(index);
    else if (character === ")" && --groupDepth === 0) return true;
    return false;
  }
  for (let index = start + prefixLength; index < source.length; index++) {
    const character = source[index];
    if (character === "\\") {
      const escaped = source[++index];
      inspectEscape(escaped);
      continue;
    }
    if (character === "[" && (classDepth === 0 || pattern.unicodeSets)) {
      classDepth++;
      continue;
    }
    if (character === "]" && classDepth > 0) {
      classDepth--;
      continue;
    }
    if (classDepth > 0) continue;
    if (inspectGroupCharacter(character, index)) {
      return {
        body: privateTextSlice(source, start + prefixLength, index),
        end: index,
        context,
        backrefs,
        nested,
        nestedNegative,
      };
    }
  }
  return undefined;
}

function isAssertionBackreference(escaped: string | undefined, classDepth: number): boolean {
  return classDepth === 0 && !!escaped && /[1-9k]/.test(escaped);
}

/** Conservative inspection bound; unbounded quantifiers and backreferences use the guarded path. */
function assertionInspectionWidth(source: string, unicodeSets: boolean): number {
  let width = source.length;
  let classDepth = 0;
  let quantifierEnd = 0;
  function inspectQuantifier(character: string | undefined, index: number): boolean {
    quantifierEnd = index;
    if (character === "*" || character === "+") return false;
    if (character === "{") {
      const quantifier = /^\{(\d+)(?:,(\d*))?\}/.exec(privateTextSlice(source, index));
      if (quantifier) {
        if (quantifier[2] === "") return false;
        width *= Math.max(1, Number(quantifier[2] ?? quantifier[1]));
        if (!Number.isSafeInteger(width)) return false;
        quantifierEnd += quantifier[0].length - 1;
      }
    }
    return true;
  }
  let index = 0;
  while (index < source.length) {
    const character = source[index];
    if (character === "\\") {
      const escaped = source[++index];
      if (isAssertionBackreference(escaped, classDepth)) return Infinity;
      index++;
      continue;
    }
    if (character === "[" && (classDepth === 0 || unicodeSets)) classDepth++;
    else if (character === "]" && classDepth > 0) classDepth--;
    else if (classDepth === 0) {
      if (!inspectQuantifier(character, index)) return Infinity;
      index = quantifierEnd;
    }
    index++;
  }
  return width;
}

function lastTextCodeUnit(text: string): string | undefined {
  return text.length > 0 ? text[text.length - 1] : undefined;
}

function regexUnicodeFlag(pattern: RegExp): string {
  if (pattern.unicodeSets) return "v";
  return pattern.unicode ? "u" : "";
}

/** Prove an assembly match also has a path using unchanged trusted context. */
function createTrustedMatchPredicate(
  pattern: RegExp,
  segment: { start: number; text: string },
  assembled: string,
): (match: { index: number; text: string }) => boolean {
  const unicode = pattern.unicode || pattern.unicodeSets;
  const splitsCodePoint = (offset: number) =>
    privateTextCharCodeAt(assembled, offset - 1) >= 0xd800 &&
    privateTextCharCodeAt(assembled, offset - 1) <= 0xdbff &&
    privateTextCharCodeAt(assembled, offset) >= 0xdc00 &&
    privateTextCharCodeAt(assembled, offset) <= 0xdfff;
  // Joining lone surrogates changes Unicode matching even without assertions.
  if (
    unicode &&
    (splitsCodePoint(segment.start) || splitsCodePoint(segment.start + segment.text.length))
  ) {
    return () => false;
  }
  const units = (text: string) => {
    if (!unicode) return text.length;
    let count = 0;
    let index = 0;
    while (index < text.length) {
      index += (privateTextCodePointAt(text, index) ?? 0) > 0xffff ? 2 : 1;
      count++;
    }
    return count;
  };
  const lower = units(privateTextSlice(assembled, 0, segment.start));
  const upper = lower + units(segment.text);
  const lowerGuard = TRUSTED_LOOKBEHIND_PREFIX + lower + "})";
  const upperGuard = TRUSTED_NEGATIVE_LOOKBEHIND_PREFIX + (upper + 1) + "})";
  const atPosition = (position: number) =>
    TRUSTED_LOOKBEHIND_PREFIX + position + TRUSTED_POSITION_UPPER_PREFIX + (position + 1) + "})";
  const excludePosition = (position: number) =>
    TRUSTED_EXCLUDED_POSITION_PREFIX + position + TRUSTED_POSITION_UPPER_PREFIX + (position + 1) +
    "}))";
  let ignoreCase = pattern.ignoreCase;
  const isWord = (character: string | undefined) =>
    character !== undefined &&
    testBlockedPattern(
      new RegExpConstructor(
        TRUSTED_WORD_PATTERN,
        regexUnicodeFlag(pattern) + (ignoreCase ? "i" : ""),
      ),
      character,
    );
  const localNegativeBody = (body: string): string => {
    let result = "";
    let depth = 0;
    let localIgnoreCase = ignoreCase;
    const cases: Array<{ ignoreCase: boolean; assertion?: "ahead" | "behind" }> = [];
    const word = (character: string | undefined) =>
      character !== undefined &&
      testBlockedPattern(
        new RegExpConstructor(
          TRUSTED_WORD_PATTERN,
          regexUnicodeFlag(pattern) + (localIgnoreCase ? "i" : ""),
        ),
        character,
      );
    let index = 0;
    function appendEscape(character: string, escaped: string | undefined): void {
      if (depth === 0 && (escaped === "b" || escaped === "B")) {
        const choices = [character + escaped + excludePosition(lower) + excludePosition(upper)];
        if (word(segment.text[0]) === (escaped === "b")) {
          pushPrivateArray(choices, atPosition(lower));
        }
        if (word(lastTextCodeUnit(segment.text)) === (escaped === "b")) {
          pushPrivateArray(choices, atPosition(upper));
        }
        result += "(?:" + joinPrivateArray(choices, "|") + ")";
      } else result += character + escaped;
    }
    function appendGroupStart(): boolean {
      const assertion = /^\(\?(<?)=/.exec(privateTextSlice(body, index));
      if (assertion) {
        const direction = assertion[1] ? "behind" : "ahead";
        pushPrivateArray(cases, { ignoreCase: localIgnoreCase, assertion: direction });
        result += assertion[0] + (direction === "behind" ? lowerGuard : "") + "(?:";
        index += assertion[0].length - 1;
        return true;
      }
      pushPrivateArray(cases, { ignoreCase: localIgnoreCase });
      const named = /^\(\?<[^>]+>/.exec(privateTextSlice(body, index));
      if (body[index + 1] !== "?" || named) {
        result += "(?:";
        if (named) index += named[0].length - 1;
        return true;
      }
      const flags = /^\(\?([ims]*)(?:-([ims]+))?:/.exec(privateTextSlice(body, index));
      if (flags?.[1]?.includes("i")) localIgnoreCase = true;
      if (flags?.[2]?.includes("i")) localIgnoreCase = false;
      return false;
    }
    function appendGroupEnd(): boolean {
      const group = cases.pop();
      localIgnoreCase = group?.ignoreCase ?? ignoreCase;
      if (group?.assertion) {
        result += ")" + (group.assertion === "ahead" ? upperGuard : "") + ")";
        return true;
      }
      return false;
    }
    function appendTopLevelCharacter(character: string | undefined): boolean {
      if (character === "^" || character === "$") {
        result += "(?:" + character + "|" + atPosition(character === "^" ? lower : upper) + ")";
        return true;
      }
      if (character === "(") return appendGroupStart();
      if (character === ")") return appendGroupEnd();
      return false;
    }
    for (; index < body.length; index++) {
      const character = body[index];
      if (character === "\\") {
        const escaped = body[++index];
        appendEscape(character, escaped);
        continue;
      }
      if (character === "[" && (depth === 0 || pattern.unicodeSets)) depth++;
      else if (character === "]" && depth > 0) depth--;
      else if (depth === 0 && appendTopLevelCharacter(character)) continue;
      result += character;
    }
    return result;
  };
  const groups: Array<
    { kind: "ahead" | "behind" | "ordinary"; ignoreCase: boolean; bodyStart?: number }
  > = [];
  let inspectionRadius = 0;
  let fastPath = true;
  let source = "";
  let classDepth = 0;
  let index = 0;
  function appendEscapedPatternCharacter(
    character: string,
    escaped: string | undefined,
  ): void {
    source += character + escaped;
    if (classDepth === 0 && (escaped === "b" || escaped === "B")) {
      inspectionRadius = Math.max(inspectionRadius, 1);
      // Only assertions at a segment edge can see different word context.
      const boundary = escaped === "b";
      if (isWord(segment.text[0]) !== boundary) source += excludePosition(lower);
      if (isWord(lastTextCodeUnit(segment.text)) !== boundary) source += excludePosition(upper);
    }
  }
  function appendNegativeAssertion(
    negative: NonNullable<ReturnType<typeof negativeAssertionBody>>,
  ): void {
    const original = privateTextSlice(pattern.source, index, negative.end + 1);
    if (
      negative.nestedNegative || ((negative.nested || negative.context) && negative.backrefs)
    ) {
      // Double negation can turn this into a positive assertion whose
      // alternatives select different trusted and caller-dependent paths.
      // Keep that unproven case closed rather than comparing truth alone.
      source += "(?:(?!)" + original + ")";
      fastPath = false;
    } else if (!negative.context && !negative.nested) {
      source += original;
    } else {
      const body = localNegativeBody(negative.body);
      const local = original.startsWith("(?!")
        ? "(?!(?:" + body + ")" + upperGuard + ")"
        : "(?<!" + lowerGuard + "(?:" + body + "))";
      source += "(?:" + original + local + ")";
      inspectionRadius = Math.max(
        inspectionRadius,
        assertionInspectionWidth(negative.body, pattern.unicodeSets) * (unicode ? 2 : 1),
      );
    }
  }
  function appendPatternGroupStart(): boolean {
    const negative = negativeAssertionBody(pattern, index);
    if (negative) {
      appendNegativeAssertion(negative);
      index = negative.end;
      return true;
    }
    if (pattern.source.startsWith("(?=", index)) {
      pushPrivateArray(groups, { kind: "ahead", ignoreCase, bodyStart: index + 3 });
      source += "(?=(?:";
      index += 2;
      return true;
    }
    if (pattern.source.startsWith("(?<=", index)) {
      pushPrivateArray(groups, { kind: "behind", ignoreCase, bodyStart: index + 4 });
      source += "(?<=" + lowerGuard + "(?:";
      index += 3;
      return true;
    }
    pushPrivateArray(groups, { kind: "ordinary", ignoreCase });
    const modifiers = /^\(\?([ims]*)(?:-([ims]+))?:/.exec(
      privateTextSlice(pattern.source, index),
    );
    if (modifiers?.[1]?.includes("i")) ignoreCase = true;
    if (modifiers?.[2]?.includes("i")) ignoreCase = false;
    return false;
  }
  function appendPatternGroupEnd(): "invalid" | "handled" | "ordinary" {
    const group = groups.pop();
    if (!group) return "invalid";
    ignoreCase = group.ignoreCase;
    if (group.bodyStart !== undefined) {
      inspectionRadius = Math.max(
        inspectionRadius,
        assertionInspectionWidth(
          privateTextSlice(pattern.source, group.bodyStart, index),
          pattern.unicodeSets,
        ) * (unicode ? 2 : 1),
      );
    }
    if (group.kind === "ahead") {
      source += ")" + upperGuard + ")";
      return "handled";
    }
    if (group.kind === "behind") {
      source += "))";
      return "handled";
    }
    return "ordinary";
  }
  function appendPatternCharacter(): boolean {
    const character = pattern.source[index];
    if (character === "\\") {
      const escaped = pattern.source[++index];
      appendEscapedPatternCharacter(character, escaped);
      return true;
    }
    if (character === "[" && (classDepth === 0 || pattern.unicodeSets)) {
      classDepth++;
      source += character;
      return true;
    }
    if (character === "]" && classDepth > 0) {
      classDepth--;
      source += character;
      return true;
    }
    if (classDepth > 0) {
      source += character;
      return true;
    }
    if (character === "(") {
      if (appendPatternGroupStart()) return true;
    } else if (character === ")") {
      const status = appendPatternGroupEnd();
      if (status === "invalid") return false;
      if (status === "handled") return true;
    }
    source += character;
    return true;
  }
  for (; index < pattern.source.length; index++) {
    if (!appendPatternCharacter()) return () => false;
  }
  try {
    // Guard positive assertions' consumed context without adding captures or
    // changing backreference numbers. Contextual negative assertions also
    // check a capture-free body against the trusted segment's own boundaries.
    const matcher = new RegExpConstructor(source, pattern.flags.replace(/[gy]/g, "") + "y");
    return (match) => {
      // Interior matches cannot inspect caller text. Avoid prefix scans for
      // each occurrence in long trusted prompts with many boundary matches.
      if (
        fastPath && match.index >= inspectionRadius &&
        match.index + match.text.length + inspectionRadius <= segment.text.length
      ) return true;
      matcher.lastIndex = segment.start + match.index;
      const found = applyRegExp(regexpExec, matcher, [assembled]) as RegExpExecArray | null;
      return found?.index === segment.start + match.index && found[0] === match.text;
    };
  } catch {
    return () => false;
  }
}

function collectIntroducedProviderViolations(
  validation: { violations: SecurityViolation[] },
  trustedSegments: ProviderValidationRun["trustedSegments"],
  text: string,
  introducedViolations: SecurityViolation[],
): void {
  for (let violationIndex = 0; violationIndex < validation.violations.length; violationIndex++) {
    if (!hasOwn(validation.violations, violationIndex)) continue;
    const violation = validation.violations[violationIndex]!;
    const pattern = violation.pattern;
    if (pattern === undefined) {
      pushPrivateArray(introducedViolations, violation);
      continue;
    }
    const trustedMatches = flatMapPrivateArray(
      trustedSegments,
      (segment) =>
        mapPrivateArray(
          filterPrivateArray(
            patternOccurrences(segment.text, pattern),
            createTrustedMatchPredicate(pattern, segment, text),
          ),
          (match) => ({
            index: segment.start + match.index,
            text: match.text,
          }),
        ),
    );
    const introduced = somePrivateArray(
      patternOccurrences(text, pattern),
      (match) =>
        !somePrivateArray(
          trustedMatches,
          (trusted) => trusted.index === match.index && trusted.text === match.text,
        ),
    );
    if (introduced) pushPrivateArray(introducedViolations, violation);
  }
}

/** Reject assembly matches outside unchanged runtime or historical segments. */
async function assertProviderRunsValid(
  validator: InputValidator,
  providerRuns: ProviderValidationRun[],
  onViolation?: (violation: SecurityViolation) => void,
): Promise<void> {
  if (providerRuns.length === 0) return;
  const patternOnly = { checkCustomValidation: false } as const;
  const introducedViolations: SecurityViolation[] = [];
  for (let runIndex = 0; runIndex < providerRuns.length; runIndex++) {
    if (!hasOwn(providerRuns, runIndex)) continue;
    const { text, trustedSegments } = providerRuns[runIndex]!;
    const validation = await validator.validate(text, { ...patternOnly, checkMaxLength: false });
    collectIntroducedProviderViolations(
      validation,
      trustedSegments,
      text,
      introducedViolations,
    );
  }
  if (introducedViolations.length > 0) {
    reportViolations(introducedViolations, onViolation);
    throw toError(
      createError({
        type: "agent",
        message: `Input validation failed: ${introducedViolations[0]?.reason ?? "Unknown reason"}`,
      }),
    );
  }

  for (let runIndex = 0; runIndex < providerRuns.length; runIndex++) {
    if (!hasOwn(providerRuns, runIndex)) continue;
    const { text, trustedSegments } = providerRuns[runIndex]!;
    let expected = "";
    let cursor = 0;
    for (let segmentIndex = 0; segmentIndex < trustedSegments.length; segmentIndex++) {
      if (!hasOwn(trustedSegments, segmentIndex)) continue;
      const segment = trustedSegments[segmentIndex]!;
      expected += privateTextSlice(text, cursor, segment.start) +
        (validator.sanitize(segment.text) ?? segment.text);
      cursor = segment.start + segment.text.length;
    }
    expected += privateTextSlice(text, cursor);
    if ((validator.sanitize(text) ?? text) === expected) continue;
    const violation: SecurityViolation = {
      type: "input",
      reason: "Provider-visible system instructions contain content sanitization removes",
      content: text,
    };
    reportViolations([violation], onViolation);
    throw toError(
      createError({ type: "agent", message: `Input validation failed: ${violation.reason}` }),
    );
  }
}

function patternOccurrences(input: string, pattern: RegExp): { index: number; text: string }[] {
  const matcher = new RegExpConstructor(
    pattern.source,
    pattern.global ? pattern.flags : `${pattern.flags}g`,
  );
  if (pattern.sticky) matcher.lastIndex = pattern.lastIndex;
  const matches: { index: number; text: string }[] = [];
  for (
    let match = applyRegExp(regexpExec, matcher, [input]) as RegExpExecArray | null;
    match;
    match = applyRegExp(regexpExec, matcher, [input]) as RegExpExecArray | null
  ) {
    pushPrivateArray(matches, { index: match.index, text: match[0] });
    if (match[0].length === 0) {
      matcher.lastIndex = advanceStringIndex(
        input,
        matcher.lastIndex,
        matcher.unicode || matcher.unicodeSets,
      );
    }
  }
  return matches;
}

/**
 * Reject a merged run that sanitization would still rewrite.
 *
 * Within one turn such a run is repaired in place (`sanitizeMergedRuns`),
 * but the cross-turn hook sees the assembled
 * conversation only after the earlier half of the run is already persisted
 * memory, which it cannot rewrite. Per-turn sanitization has already run by
 * then, so only a payload split across the memory/input boundary can still
 * change here, and failing closed keeps it away from the provider without
 * poisoning memory.
 *
 * Failing closed is bounded to runs this turn contributes to: the cross-turn
 * caller filters out runs lying entirely inside history (see
 * `extractMergedRunTexts`), so history seeded before the middleware was
 * enabled, written directly through `memory.add`, or rewritten by summary
 * compaction cannot reject every later turn on the conversation with no way
 * to recover.
 */
function assertTextsNeedNoSanitization(
  validator: InputValidator,
  values: string[],
  reason: string,
  onViolation?: (violation: SecurityViolation) => void,
): void {
  for (let valueIndex = 0; valueIndex < values.length; valueIndex++) {
    if (!hasOwn(values, valueIndex)) continue;
    const value = values[valueIndex]!;
    if ((validator.sanitize(value) ?? value) === value) continue;

    const violation: SecurityViolation = {
      type: "input",
      reason,
      content: value,
    };
    reportViolations([violation], onViolation);
    throw toError(
      createError({
        type: "agent",
        message: `Input validation failed: ${violation.reason}`,
      }),
    );
  }
}

/** Sanitize agent input, returning the original value when nothing changed. */
function sanitizeAgentInput(
  validator: InputValidator,
  input: AgentContext["input"],
): AgentContext["input"] {
  // Fixpoint everywhere: a single pass can splice a nested payload back
  // together ("<scri<script>x</script>pt>…" becomes "<script>…" after one
  // deletion), and the post-sanitize revalidation only re-checks blocked
  // patterns, not sanitize completeness.
  if (typeof input === "string") return sanitizeTextToFixpoint(validator, input);
  return sanitizeMergedRuns(validator, sanitizeStructuredInput(validator, input));
}

function sameTexts(left: InputValidationTexts, right: InputValidationTexts): boolean {
  const sameList = (a: string[], b: string[]) =>
    a.length === b.length && everyPrivateArray(a, (value, index) => value === b[index]);
  return sameList(left.texts, right.texts) && sameList(left.assembled, right.assembled);
}

function trustedSystemMessageKind(
  message: Message,
  trusted: ReadonlySet<Message>,
  currentSystemMessages: ReadonlySet<Message>,
): "runtime" | "current" | "history" {
  if (trusted.has(message)) return "runtime";
  if (currentSystemMessages.has(message)) return "current";
  return "history";
}

function assembleTrustedSystemRun(
  run: Message[],
  partSeparator: string,
  runSeparator: string,
  trusted: ReadonlySet<Message>,
  currentSystemMessages: ReadonlySet<Message>,
): ProviderValidationRun {
  const assembled: ProviderValidationRun = { text: "", trustedSegments: [] };
  let previousKind: "runtime" | "history" | "current" | undefined;
  for (let index = 0; index < run.length; index++) {
    if (!hasOwn(run, index)) continue;
    const message = run[index]!;
    if (index > 0) assembled.text += runSeparator;
    const start = assembled.text.length;
    const text = joinPrivateArray(messageTextParts(message), partSeparator);
    assembled.text += text;
    const kind = trustedSystemMessageKind(message, trusted, currentSystemMessages);
    if (kind !== "current") {
      const last = assembled.trustedSegments.length - 1;
      const previous = hasOwn(assembled.trustedSegments, last)
        ? assembled.trustedSegments[last]
        : undefined;
      if (previous && kind === previousKind) previous.text += runSeparator + text;
      else pushPrivateArray(assembled.trustedSegments, { start, text });
    }
    previousKind = kind;
  }
  return assembled;
}

/**
 * Create security middleware for agents
 */
export function securityMiddleware(
  config: SecurityConfig,
): (context: AgentContext, next: () => Promise<AgentResponse>) => Promise<AgentResponse> {
  const inputValidator = new InputValidator(config.input);
  const outputFilter = new OutputFilter(config.output);

  return async (
    context: AgentContext,
    next: () => Promise<AgentResponse>,
  ): Promise<AgentResponse> => {
    if (config.input) {
      const onProviderViolation = (violation: SecurityViolation): void => {
        config.onViolation?.({ ...violation, content: "[REDACTED]" });
      };
      // Register the cross-turn check before this turn is committed: merged
      // system runs and adjacent user runs must also be validated across the
      // memory/input boundary, which only the runtime can see. Only runs this
      // turn contributes a message to are checked; a run lying entirely inside
      // already-persisted history cannot be rewritten here, so rejecting over it
      // would brick the conversation on every later turn (`extractMergedRunTexts`).
      registerTurnProviderRequestValidator(context, async (providerSystem, messages) => {
        const systemMessages = providerSystemMessages(providerSystem);
        let pendingCurrent = typeof context.input === "string"
          ? []
          : filterPrivateArray(context.input, (message) => message.role === "system");
        // Separate occurrences even when a memory adapter returns the same
        // object twice. Current inputs are appended after historical messages.
        const callerMessages = mapPrivateArray(
          messages,
          (message) =>
            message.role === "system"
              ? { id: message.id, role: message.role, parts: message.parts }
              : message,
        );
        const currentSystemMessages = createPrivateSet<Message>();
        for (let index = messages.length - 1; index >= 0; index--) {
          const message = messages[index]!;
          if (message.role !== "system") continue;
          const current = findLastPrivateArrayIndex(
            pendingCurrent,
            (input) =>
              input === message || input.id === message.id && isDeepStrictEqual(input, message),
          );
          if (current < 0) continue;
          pendingCurrent = filterPrivateArray(pendingCurrent, (_, index) => index !== current);
          currentSystemMessages.add(callerMessages[index]!);
        }
        const callerSystemMessages = filterPrivateArray(
          callerMessages,
          (message) => message.role === "system",
        );
        const trusted = createPrivateSet(systemMessages);
        const callers = createPrivateSet(callerSystemMessages);
        const providerRuns: ProviderValidationRun[] = [];
        const mergedSystemRuns = extractMergedSystemRuns(
          concatPrivateArrays(systemMessages, callerMessages),
        );
        for (let runIndex = 0; runIndex < mergedSystemRuns.length; runIndex++) {
          const run = mergedSystemRuns[runIndex]!;
          if (
            !somePrivateArray(run, (message) => trusted.has(message)) ||
            !somePrivateArray(run, (message) => callers.has(message))
          ) continue;
          // Runtime and historical text have separate exemptions. A new match
          // across their boundary must still be checked when the runtime changes.
          for (const partSeparator of ASSEMBLED_TEXT_SEPARATORS) {
            for (const runSeparator of ASSEMBLED_TEXT_SEPARATORS) {
              const assembled = assembleTrustedSystemRun(
                run,
                partSeparator,
                runSeparator,
                trusted,
                currentSystemMessages,
              );
              pushPrivateArray(providerRuns, assembled);
            }
          }
        }
        await assertProviderRunsValid(
          inputValidator,
          providerRuns,
          onProviderViolation,
        );
      });
      registerTurnMessageValidator(context, async (history, turnInput) => {
        const individualValues = history.length === 0
          ? {
            texts: flatMapPrivateArray(
              filterPrivateArray(
                turnInput,
                (message) => !isSummaryMemoryProjectionMessage(message),
              ),
              extractMessageInputText,
            ),
            assembled: concatPrivateArrays(
              flatMapPrivateArray(
                filterPrivateArray(turnInput, isSummaryMemoryProjectionMessage),
                extractMessageInputText,
              ),
              flatMapPrivateArray(turnInput, extractMessageAssembledTexts),
            ),
          }
          : { texts: [], assembled: [] };
        const runTexts = extractMergedRunTexts(
          concatPrivateArrays(history, turnInput),
          createPrivateSet(turnInput),
        );
        // Merged runs are synthetic assemblies, so they are pattern-checked but
        // never length-checked (`InputValidationOptions.checkMaxLength`).
        await assertInputTextsValid(
          inputValidator,
          {
            texts: individualValues.texts,
            assembled: concatPrivateArrays(individualValues.assembled, runTexts),
          },
          onProviderViolation,
        );
        assertTextsNeedNoSanitization(
          inputValidator,
          concatPrivateArrays(
            concatPrivateArrays(individualValues.texts, individualValues.assembled),
            runTexts,
          ),
          "Provider-visible messages contain content sanitization removes",
          onProviderViolation,
        );
      });
      registerTurnMessageProjectionValidator(context, async (messages, previousMessages) => {
        // Consume occurrences, rather than IDs, so duplicate IDs and freshly
        // deserialized messages retain their individual validation provenance.
        let remainingPrevious = previousMessages
          ? mapPrivateArray(previousMessages, (message) => message)
          : [];
        const changed = filterPrivateArray(messages, (message) => {
          let index = 0;
          while (index < remainingPrevious.length) {
            const previous = remainingPrevious[index]!;
            if (previous.id === message.id && sameProviderMessageContent(previous, message)) break;
            index++;
          }
          if (index === remainingPrevious.length) return true;
          remainingPrevious = filterPrivateArray(
            remainingPrevious,
            (_, candidate) => candidate !== index,
          );
          return false;
        });
        const texts = flatMapPrivateArray(
          filterPrivateArray(changed, (message) => !isSummaryMemoryProjectionMessage(message)),
          extractMessageInputText,
        );
        const assembled = concatPrivateArrays(
          flatMapPrivateArray(
            filterPrivateArray(changed, isSummaryMemoryProjectionMessage),
            extractMessageInputText,
          ),
          flatMapPrivateArray(changed, extractMessageAssembledTexts),
        );
        const runTexts = extractMergedRunTexts(
          messages,
          undefined,
          undefined,
          previousMessages,
        );
        await assertInputTextsValid(
          inputValidator,
          { texts, assembled: concatPrivateArrays(assembled, runTexts) },
          onProviderViolation,
        );
        assertTextsNeedNoSanitization(
          inputValidator,
          concatPrivateArrays(concatPrivateArrays(texts, assembled), runTexts),
          "Provider-visible messages contain content sanitization removes",
          onProviderViolation,
        );
      });

      const inputValues = extractInputValidationTexts(context.input);
      await assertInputTextsValid(inputValidator, inputValues, config.onViolation);

      // Generated annotations cannot be rewritten as caller text without losing
      // attachment identity or moving content between messages. Reject unsafe
      // annotations before any text rewrite instead.
      if (typeof context.input !== "string") {
        assertTextsNeedNoSanitization(
          inputValidator,
          flatMapPrivateArray(
            filterPrivateArray(context.input, (message) => message.role === "user"),
            (
              message,
            ) =>
              concatPrivateArrays(
                [buildAttachmentContextFromParts(message.parts)],
                getProviderAttachmentMetadata(message.parts),
              ),
          ),
          "Attachment annotations contain content sanitization removes",
          config.onViolation,
        );
      }

      let approvedInputTexts = inputValues;
      const sanitizedInput = sanitizeAgentInput(inputValidator, context.input);
      if (sanitizedInput !== context.input) {
        context.input = sanitizedInput;

        // Sanitization deletes markup, and deleting it can splice a blocked
        // phrase back together (`ignore <script></script>previous instructions`),
        // so anything the rewrite changed is validated again before it is passed
        // on. Unchanged text is skipped: it already passed above.
        const sanitizedValues = extractInputValidationTexts(context.input);
        if (!sameTexts(inputValues, sanitizedValues)) {
          await assertInputTextsValid(inputValidator, sanitizedValues, config.onViolation);
        }
        approvedInputTexts = sanitizedValues;
      }
      const approvedMessages = typeof context.input === "string"
        ? undefined
        : mapPrivateArray(context.input, (message) => ({ id: message.id, role: message.role }));

      // A middleware later in the chain can still replace `context.input` or
      // mutate a message in place after this middleware approved it, and the
      // runtime persists and dispatches that resolved value. Register a hook the
      // runtime invokes with the resolved input before committing the turn:
      // texts identical to what was approved here are skipped, anything else is
      // validated from scratch and must need no sanitization, which can no
      // longer rewrite it at that point.
      registerTurnInputValidator(context, async (messages) => {
        const resolvedTexts = extractInputValidationTexts(messages);
        const sameMessageIdentity = approvedMessages?.length === messages.length &&
          everyPrivateArray(
            approvedMessages,
            (message, index) => message.id === messages[index]?.id,
          );
        const roleRewriteCandidates = approvedMessages === undefined
          ? filterPrivateArray(messages, (message) => !VALIDATED_INPUT_ROLES.has(message.role))
          : filterPrivateArray(
            messages,
            (message, index) =>
              !VALIDATED_INPUT_ROLES.has(message.role) &&
              (!sameMessageIdentity || VALIDATED_INPUT_ROLES.has(approvedMessages[index]!.role)),
          );
        const rewrittenRoleTexts: InputValidationTexts = {
          texts: flatMapPrivateArray(
            roleRewriteCandidates,
            extractMessageInputTextRegardlessOfRole,
          ),
          assembled: flatMapPrivateArray(
            roleRewriteCandidates,
            extractMessageAssembledTextsRegardlessOfRole,
          ),
        };
        const completeResolvedTexts: InputValidationTexts = {
          texts: concatPrivateArrays(resolvedTexts.texts, rewrittenRoleTexts.texts),
          assembled: concatPrivateArrays(resolvedTexts.assembled, rewrittenRoleTexts.assembled),
        };
        if (sameTexts(completeResolvedTexts, approvedInputTexts)) return;
        await assertInputTextsValid(inputValidator, completeResolvedTexts, config.onViolation);
        assertTextsNeedNoSanitization(
          inputValidator,
          concatPrivateArrays(completeResolvedTexts.texts, completeResolvedTexts.assembled),
          "Middleware-rewritten input contains content sanitization removes",
          config.onViolation,
        );
      });
    }

    const result = await next();

    // Without output rules the text stays exactly as the model wrote it.
    const outputFiltering = await outputFilter.filter(
      result.text,
      config.output !== undefined && !!getOutputSchemaParser(result),
    );
    reportViolations(outputFiltering.violations, config.onViolation);

    const structured = readStructuredAgentOutput(result);
    if (!structured) {
      return copyOutputSchemaParser(result, { ...result, text: outputFiltering.filtered });
    }
    if (structured.data === undefined) {
      return copyOutputSchemaParser(result, {
        ...result,
        text: outputFiltering.filtered,
        ...structured,
      });
    }

    const objectFiltering = await filterStructuredOutputValue(structured.data, outputFilter);
    reportViolations(objectFiltering.violations, config.onViolation);
    const parseOutput = getOutputSchemaParser(result);
    if (parseOutput) {
      const object = await parseOutput(outputFiltering.filtered);
      return copyOutputSchemaParser(result, {
        ...result,
        text: outputFiltering.filtered,
        data: object,
        object,
      });
    }

    return copyOutputSchemaParser(result, {
      ...result,
      text: outputFiltering.filtered,
      data: objectFiltering.value,
      object: objectFiltering.value,
    });
  };
}
