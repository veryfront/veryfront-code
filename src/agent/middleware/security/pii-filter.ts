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
 * Phone number shapes: 10 digits with at least one separator or a leading `+`,
 * with or without a country code.
 *
 * Three shapes are more often something else and stay as they are: 10 bare
 * digits, such as a timestamp or an ID, a single dot after 3 digits, which
 * looks like a decimal, and a country code that runs into the number without a
 * separator, such as `+15551234567`.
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
    // `a+15551234567`
    String.raw`(?<=\w)\+\d{1,3}${anyNumber}`,
    // `+555-123-4567`, `+5551234567`
    String.raw`(?<!\w)\+${anyNumber}`,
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
  let filtered = maskEmailAddresses(output);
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
  const boundary = /[^A-Z0-9_@.%+()\s-]|(?<![0-9)])\s/gi;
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
    return filterOutputPII(text);
  }
  return {
    push(delta: string): string {
      const previous = pending.length;
      pending += delta;
      boundary.lastIndex = previous;
      let end = 0;
      while (applyRegExp(regexpExec, boundary, [pending])) {
        if (!isHeld(boundary.lastIndex)) end = boundary.lastIndex;
      }
      // Preserve a single provider chunk when possible. A following delta
      // or the end of the segment settles its last token.
      if (!previous && end < pending.length) return "";
      return take(end);
    },
    flush: () => take(pending.length),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !isArray(value);
}
