/**
 * A gated tool's one-line approval summary, such as "Transfer {amount} {currency} to {recipient}".
 * Each `{name}` is filled with that top-level argument, so the checker reads what the call will do.
 */
import { INVALID_ARGUMENT } from "#veryfront/errors";

/** The longest summary a tool may declare, and the longest title it fills to. */
export const MAX_TOOL_APPROVAL_SUMMARY_LENGTH = 200;

// Captured before project code runs: the title a checker reads must not depend on globals
// project code can replace.
const apply = Reflect.apply;
const charCodeAt = String.prototype.charCodeAt;
const stringSlice = String.prototype.slice;
const stringIndexOf = String.prototype.indexOf;
const stringTrim = String.prototype.trim;
const NativeString = String;
const hasOwn = Object.prototype.hasOwnProperty;

function isControl(code: number): boolean {
  return code < 0x20 || (code >= 0x7f && code < 0xa0) || code === 0x2028 || code === 0x2029;
}

function isNameCode(code: number, first: boolean): boolean {
  return code === 0x5f || (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a) ||
    (!first && code >= 0x30 && code <= 0x39);
}

/** Validate a declared summary at definition time, so a malformed one fails loudly. */
export function snapshotToolApprovalSummary(value: unknown, toolId: string): string | undefined {
  if (value === undefined) return undefined;
  const invalid = () =>
    INVALID_ARGUMENT.create({
      detail:
        `Tool "${toolId}" approval.summary must be one line of 1 to ${MAX_TOOL_APPROVAL_SUMMARY_LENGTH} characters`,
    });
  if (typeof value !== "string" || value.length > MAX_TOOL_APPROVAL_SUMMARY_LENGTH) throw invalid();
  if ((apply(stringTrim, value, []) as string).length === 0) throw invalid();
  for (let index = 0; index < value.length; index++) {
    if (isControl(apply(charCodeAt, value, [index]) as number)) throw invalid();
  }
  return value;
}

/** One argument as summary text, or undefined when it is not a plain value. */
function argumentText(input: Record<string, unknown>, name: string): string | undefined {
  if (!apply(hasOwn, input, [name])) return undefined;
  const value = input[name];
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return NativeString(value);
  return undefined;
}

/**
 * The title a checker reads for one call: the tool's summary filled from the call's arguments, or
 * `Approve <tool>` when the tool declares none or an argument it names is missing or not a plain
 * value. The result is one line of at most 200 characters.
 */
export function formatToolApprovalTitle(
  toolName: string,
  summary: string | undefined,
  input: Record<string, unknown>,
): string {
  const fallback = `Approve ${toolName}`;
  if (typeof summary !== "string") return fallback;
  let filled = "";
  let index = 0;
  while (index < summary.length) {
    const open = apply(stringIndexOf, summary, ["{", index]) as number;
    if (open < 0) break;
    const close = apply(stringIndexOf, summary, ["}", open + 1]) as number;
    if (close < 0) break;
    const name = apply(stringSlice, summary, [open + 1, close]) as string;
    let valid = name.length > 0;
    for (let at = 0; valid && at < name.length; at++) {
      valid = isNameCode(apply(charCodeAt, name, [at]) as number, at === 0);
    }
    if (!valid) {
      filled += apply(stringSlice, summary, [index, open + 1]) as string;
      index = open + 1;
      continue;
    }
    const text = argumentText(input, name);
    if (text === undefined) return fallback;
    filled += (apply(stringSlice, summary, [index, open]) as string) + text;
    index = close + 1;
  }
  filled += apply(stringSlice, summary, [index]) as string;
  return oneLine(filled) || fallback;
}

/** Control characters become spaces, runs of spaces collapse, and a long line ends in "…". */
function oneLine(text: string): string {
  let line = "";
  let space = false;
  for (
    let index = 0;
    index < text.length && line.length <= MAX_TOOL_APPROVAL_SUMMARY_LENGTH;
    index++
  ) {
    const code = apply(charCodeAt, text, [index]) as number;
    if (isControl(code) || code === 0x20) {
      space = line.length > 0;
      continue;
    }
    if (space) line += " ";
    space = false;
    line += apply(stringSlice, text, [index, index + 1]) as string;
  }
  if (line.length <= MAX_TOOL_APPROVAL_SUMMARY_LENGTH) return line;
  let end = MAX_TOOL_APPROVAL_SUMMARY_LENGTH - 1;
  // Never cut between the two halves of a surrogate pair.
  const last = apply(charCodeAt, line, [end - 1]) as number;
  if (last >= 0xd800 && last <= 0xdbff) end--;
  return (apply(stringSlice, line, [0, end]) as string) + "…";
}
