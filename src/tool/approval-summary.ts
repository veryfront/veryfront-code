/**
 * A gated tool's one-line approval summary, such as "Transfer {amount} {currency} to {recipient}".
 * Each `{name}` is filled with that top-level argument, so the checker reads what the call will do.
 * There is no escape for a literal brace: `{{amount}}` fills to `{120}`.
 */
import { INVALID_ARGUMENT } from "#veryfront/errors";
import type { JsonSchema } from "#veryfront/extensions/schema/index.ts";

/** The longest summary a tool may declare, and the longest title it fills to. */
export const MAX_TOOL_APPROVAL_SUMMARY_LENGTH = 200;
/** The longest one argument may fill, so a long value cannot push later ones off the title. */
export const MAX_TOOL_APPROVAL_ARGUMENT_LENGTH = 60;

// Captured before project code runs: the title a checker reads must not depend on globals
// project code can replace.
const apply = Reflect.apply;
const charCodeAt = String.prototype.charCodeAt;
const stringSlice = String.prototype.slice;
const stringIndexOf = String.prototype.indexOf;
const stringRepeat = String.prototype.repeat;
const stringTrim = String.prototype.trim;
const NativeString = String;
const isFiniteNumber = Number.isFinite;
const hasOwn = Object.prototype.hasOwnProperty;
const isArray = Array.isArray;

function codeAt(text: string, index: number): number {
  return apply(charCodeAt, text, [index]) as number;
}

function slice(text: string, start: number, end?: number): string {
  return apply(stringSlice, text, end === undefined ? [start] : [start, end]) as string;
}

/**
 * How many code units at `index` are a control or invisible formatting character (0 when the
 * character is visible). Bidi controls and zero-width characters count: they could make the title
 * render differently from what the call does, such as an amount shown reversed.
 */
function hiddenLength(text: string, index: number): number {
  const code = codeAt(text, index);
  if (
    code < 0x20 || (code >= 0x7f && code < 0xa0) || code === 0xad || code === 0x61c ||
    code === 0x180e || (code >= 0x200b && code <= 0x200f) || (code >= 0x2028 && code <= 0x202e) ||
    (code >= 0x2060 && code <= 0x206f) || code === 0xfeff || (code >= 0xfff9 && code <= 0xfffb)
  ) return 1;
  // Tag characters, U+E0000 to U+E007F.
  if (code === 0xdb40) {
    const low = codeAt(text, index + 1);
    if (low >= 0xdc00 && low <= 0xdc7f) return 2;
  }
  return 0;
}

/** @internal Whether `text` holds a control or invisible formatting character a checker could be misled by. */
export function hasHiddenCharacters(text: string): boolean {
  for (let index = 0; index < text.length; index++) {
    if (hiddenLength(text, index) > 0) return true;
  }
  return false;
}

function isNameCode(code: number, first: boolean): boolean {
  return code === 0x5f || (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a) ||
    (!first && code >= 0x30 && code <= 0x39);
}

type SummaryPart = { text: string } | { name: string };

/** The summary as literal text and `{name}` placeholders; other braces stay literal. */
function parseSummary(summary: string): SummaryPart[] {
  const parts: SummaryPart[] = [];
  let index = 0;
  let literal = "";
  while (index < summary.length) {
    const open = apply(stringIndexOf, summary, ["{", index]) as number;
    if (open < 0) break;
    const close = apply(stringIndexOf, summary, ["}", open + 1]) as number;
    if (close < 0) break;
    const name = slice(summary, open + 1, close);
    let valid = name.length > 0;
    for (let at = 0; valid && at < name.length; at++) {
      valid = isNameCode(codeAt(name, at), at === 0);
    }
    if (!valid) {
      literal += slice(summary, index, open + 1);
      index = open + 1;
      continue;
    }
    parts[parts.length] = { text: literal + slice(summary, index, open) };
    parts[parts.length] = { name };
    literal = "";
    index = close + 1;
  }
  parts[parts.length] = { text: literal + slice(summary, index) };
  return parts;
}

/** @internal The arguments a summary names, in order. */
export function summaryArgumentNames(summary: string): string[] {
  const parts = parseSummary(summary);
  const names: string[] = [];
  for (let index = 0; index < parts.length; index++) {
    const part = parts[index]!;
    if ("name" in part) names[names.length] = part.name;
  }
  return names;
}

/** The argument names a JSON input schema declares, or undefined when it declares none. */
function declaredArguments(schema: JsonSchema | undefined): Record<string, unknown> | undefined {
  if (schema === null || typeof schema !== "object" || isArray(schema)) return undefined;
  const properties = (schema as Record<string, unknown>).properties;
  if (properties === null || typeof properties !== "object" || isArray(properties)) {
    return undefined;
  }
  return properties as Record<string, unknown>;
}

/**
 * Validate a declared summary at definition time, so a malformed one fails loudly. When the input
 * schema declares its arguments, each `{name}` must be one of them: a typo would otherwise leave
 * every approval titled `Approve <tool>`.
 */
export function snapshotToolApprovalSummary(
  value: unknown,
  toolId: string,
  inputSchemaJson?: JsonSchema,
): string | undefined {
  if (value === undefined) return undefined;
  const invalid = () =>
    INVALID_ARGUMENT.create({
      detail:
        `Tool "${toolId}" approval.summary must be one line of 1 to ${MAX_TOOL_APPROVAL_SUMMARY_LENGTH} visible characters`,
    });
  if (typeof value !== "string" || value.length > MAX_TOOL_APPROVAL_SUMMARY_LENGTH) throw invalid();
  if ((apply(stringTrim, value, []) as string).length === 0) throw invalid();
  for (let index = 0; index < value.length; index++) {
    if (hiddenLength(value, index) > 0) throw invalid();
  }
  const declared = declaredArguments(inputSchemaJson);
  if (declared) {
    const parts = parseSummary(value);
    for (let index = 0; index < parts.length; index++) {
      const part = parts[index]!;
      if ("name" in part && !apply(hasOwn, declared, [part.name])) {
        throw INVALID_ARGUMENT.create({
          detail:
            `Tool "${toolId}" approval.summary names "{${part.name}}", which is not an argument of the tool`,
        });
      }
    }
  }
  return value;
}

/**
 * A number as written in full (1e21 reads 1000000000000000000000), or in exponent form when the full
 * form would pass the per-argument limit: a cut number would misstate the amount.
 */
function numberText(value: number): string | undefined {
  if (!isFiniteNumber(value)) return undefined;
  const text = NativeString(value);
  const e = apply(stringIndexOf, text, ["e"]) as number;
  if (e < 0) return text;
  const negative = codeAt(text, 0) === 0x2d;
  const mantissa = slice(text, negative ? 1 : 0, e);
  const exponent = +slice(text, e + 1);
  const point = apply(stringIndexOf, mantissa, ["."]) as number;
  const digits = point < 0 ? mantissa : slice(mantissa, 0, point) + slice(mantissa, point + 1);
  const zeros = (count: number) => apply(stringRepeat, "0", [count]) as string;
  const full = exponent < 0
    ? "0." + zeros(-exponent - 1) + digits
    : digits + zeros(exponent - (digits.length - 1));
  if (full.length + (negative ? 1 : 0) > MAX_TOOL_APPROVAL_ARGUMENT_LENGTH) return text;
  return negative ? "-" + full : full;
}

/** One argument as summary text, or undefined when it is not a plain value. */
function argumentText(input: Record<string, unknown>, name: string): string | undefined {
  if (!apply(hasOwn, input, [name])) return undefined;
  const value = input[name];
  if (typeof value === "string") return oneLine(value, MAX_TOOL_APPROVAL_ARGUMENT_LENGTH);
  if (typeof value === "number") return numberText(value);
  if (typeof value === "boolean") return NativeString(value);
  return undefined;
}

/**
 * The tool's summary filled from one call's arguments, or undefined when the tool declares none, an
 * argument it names is missing or not a finite number, string or boolean, or nothing visible is
 * left. The result is one line of at most 200 characters; each argument fills at most 60.
 */
export function fillToolApprovalSummary(
  summary: string | undefined,
  input: Record<string, unknown>,
): string | undefined {
  if (typeof summary !== "string") return undefined;
  const parts = parseSummary(summary);
  let filled = "";
  for (let index = 0; index < parts.length; index++) {
    const part = parts[index]!;
    if ("text" in part) {
      filled += part.text;
      continue;
    }
    const text = argumentText(input, part.name);
    if (text === undefined) return undefined;
    filled += text;
  }
  return oneLine(filled, MAX_TOOL_APPROVAL_SUMMARY_LENGTH) || undefined;
}

/**
 * Control and invisible formatting characters become spaces, runs of spaces collapse, and a line
 * longer than `max` ends in "…".
 */
function oneLine(text: string, max: number): string {
  let line = "";
  let space = false;
  for (let index = 0; index < text.length && line.length <= max;) {
    const hidden = hiddenLength(text, index);
    if (hidden > 0 || codeAt(text, index) === 0x20) {
      space = line.length > 0;
      index += hidden || 1;
      continue;
    }
    if (space) line += " ";
    space = false;
    line += slice(text, index, index + 1);
    index++;
  }
  if (line.length <= max) return line;
  let end = max - 1;
  // Never cut between the two halves of a surrogate pair.
  const last = codeAt(line, end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end--;
  return slice(line, 0, end) + "…";
}
