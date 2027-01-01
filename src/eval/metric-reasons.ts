/**
 * One-line reasons for a failed built-in check.
 *
 * A reason quotes what the check expected and says what was wrong. It never repeats the whole
 * answer, and every quoted value is shortened, so a report stays small and readable.
 *
 * @module
 */

import type { EvalGateFailureSummary, EvalMetricResult, EvalMetricThreshold } from "./types.ts";

/**
 * Part of a built-in reason. Text can quote expected values, references, or names unless it is
 * built with {@link plainReason}, so a reason that nobody classified stays out of exports.
 */
export type MetricReason = string | { plain: string };

/** A reason made only of fixed words and measurements. It must not contain any other value. */
export function plainReason(text: string): MetricReason {
  return { plain: text };
}

type ExplainedResult = Pick<EvalMetricResult | EvalGateFailureSummary, "explanation">;

/**
 * Explanations that are safe to export without evidence access, keyed by the result that holds
 * them. A result that was rebuilt, reloaded, or given another explanation is not covered.
 */
const exportableReasons = new WeakMap<ExplainedResult, string>();

/** Record that a result's explanation shows nothing that needs evidence or reference access. */
export function allowReasonExport<T extends ExplainedResult>(result: T): T {
  if (result.explanation !== undefined) exportableReasons.set(result, result.explanation);
  return result;
}

/** Whether {@link allowReasonExport} covers the result's current explanation. */
export function isReasonExportAllowed(result: ExplainedResult): boolean {
  return result.explanation !== undefined &&
    exportableReasons.get(result) === result.explanation;
}

/** Carry {@link allowReasonExport} over to a copy of a result. */
export function copyReasonExport<T extends ExplainedResult>(source: ExplainedResult, copy: T): T {
  return isReasonExportAllowed(source) && copy.explanation === source.explanation
    ? allowReasonExport(copy)
    : copy;
}

/** Join reason parts into one explanation and say whether every part is plain. */
export function joinReasons(
  reasons: Array<MetricReason | undefined>,
): { explanation: string; plain: boolean } {
  const parts = reasons.filter((reason) => reason !== undefined);
  return {
    explanation: parts.map((part) => typeof part === "string" ? part : part.plain).join(" "),
    plain: parts.every((part) => typeof part !== "string"),
  };
}

/** Longest expected value quoted in a reason before it is shortened. */
const MAX_VALUE_LENGTH = 80;

/** Most names listed in a reason before the rest are counted. */
const MAX_LISTED_NAMES = 3;

/** The reason a citation check gives when the record has no citations. It quotes no value. */
export const NO_CITATIONS_REASON = "No structured citations were found on the eval record.";

/** Shorten a value to one bounded line without splitting a surrogate pair. */
function shorten(value: string): string {
  // The slice bounds the work on a very long value. Control characters never lengthen the result.
  const line = value.slice(0, MAX_VALUE_LENGTH + 1).replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, " ");
  if (line.length <= MAX_VALUE_LENGTH) return line;
  return `${line.slice(0, MAX_VALUE_LENGTH - 1).replace(/[\uD800-\uDBFF]$/, "")}…`;
}

/** Quote text as one bounded line. */
export function quoteReasonText(value: string): string {
  return `"${shorten(value)}"`;
}

/** Render serialized JSON or a pattern as one bounded line, without quotes. */
export function formatReasonValue(value: string): string {
  return shorten(value);
}

/** Quote a list of names, counting those past the first few. */
export function listReasonNames(names: string[]): string {
  const unique = [...new Set(names)];
  const listed = unique.slice(0, MAX_LISTED_NAMES).map(quoteReasonText).join(", ");
  const hidden = unique.length - MAX_LISTED_NAMES;
  return hidden > 0 ? `${listed} and ${hidden} more` : listed;
}

/** Render a count with its noun, adding "s" unless the count is one. */
export function countReasonItems(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

/** Round a measured value, unless rounding would move it onto or across its limit. */
export function formatReasonNumber(value: number, limit: number): string {
  const rounded = Number(value.toFixed(3));
  const sameSide = Math.sign(rounded - limit) === Math.sign(value - limit);
  return String(sameSide ? rounded : value);
}

/** Whether a score lies inside a threshold's range. */
export function meetsThreshold(
  score: number,
  { min, max }: EvalMetricThreshold,
): boolean {
  return (min === undefined || score >= min) && (max === undefined || score <= max);
}

/** Say which end of a threshold a score missed, or `undefined` when it is inside the range. */
export function describeThresholdMiss(
  score: number,
  { min, max }: EvalMetricThreshold,
): string | undefined {
  if (min !== undefined && score < min) {
    return `Score ${formatReasonNumber(score, min)} is below the minimum of ${min}.`;
  }
  if (max !== undefined && score > max) {
    return `Score ${formatReasonNumber(score, max)} is above the maximum of ${max}.`;
  }
  return undefined;
}

/**
 * Whether a threshold accepts only results that did not meet the check, such as `{ max: 0 }`.
 * A graded score counts as negated only when it must be zero.
 */
export function isNegatedThreshold(
  { min = 0, max }: EvalMetricThreshold,
  graded: boolean,
): boolean {
  return max !== undefined && min <= 0 && max >= 0 && (graded ? max === 0 : max < 1);
}

/** Say that something a negated check found must be absent. */
export function mustBeAbsent(found: string, count: number): string {
  return `${found}, but ${count === 1 ? "it" : "they"} must be absent.`;
}

/** Built-in checks whose failure reasons can quote expected values or source names. */
const QUOTING_CHECKS = new Set([
  "answer.exactMatch",
  "answer.contains",
  "answer.regex",
  "answer.jsonMatch",
  "agent.noFailedTools",
  "agent.calledTool",
  "agent.notCalledTool",
  "agent.toolCallCount",
  "knowledge.recallAtK",
  "knowledge.precisionAtK",
  "knowledge.mrr",
  "knowledge.citationPrecision",
  "knowledge.citationRecall",
  "expect.outputContains",
  "expect.noFailedTools",
  "expect.calledTool",
  "expect.notCalledTool",
  "expect.toolCallCount",
]);

/**
 * Whether a failed result's explanation is a built-in reason that can quote expected values or
 * source names. Such a reason holds the same class of detail as the result's evidence.
 *
 * This is the answer for a whole check. {@link isReasonExportAllowed} can clear a single result.
 * Judge reasons are written by the judge. Operations reasons hold only measurements and limits.
 */
export function reasonQuotesEvidence(
  result: Pick<EvalMetricResult, "name" | "explanation">,
): boolean {
  return result.explanation !== NO_CITATIONS_REASON && QUOTING_CHECKS.has(result.name);
}

/** Whether a failed result's explanation is a built-in reason that can quote the case's reference. */
export function reasonQuotesReference(result: Pick<EvalMetricResult, "name">): boolean {
  return result.name === "answer.exactMatch" || result.name === "answer.jsonMatch";
}
