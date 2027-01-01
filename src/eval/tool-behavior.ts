import type {
  EvalMetricResult,
  EvalRecord,
  EvalToolCall,
  EvalToolCallCountOptions,
  EvalToolCallMatchOptions,
  EvalToolInputMatchMode,
} from "./types.ts";
import {
  assertFiniteEvalNumber,
  createEvalValidationError,
  isEvalRecord,
  normalizeEvalString,
} from "./validation.ts";
import {
  countReasonItems,
  formatReasonValue,
  listReasonNames,
  mustBeAbsent,
  quoteReasonText,
} from "./metric-reasons.ts";
import { isReservedPlatformToolName } from "#veryfront/tool/platform-tool-policy.ts";
import { renamedPlatformToolNameCounterpart } from "#veryfront/tool/platform-tool-renames.ts";
import { compareStrings } from "#veryfront/utils/compare.ts";

type ToolBehaviorResult = Omit<EvalMetricResult, "name" | "family" | "severity">;

function sortJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJsonValue);
  if (!value || typeof value !== "object") return value;

  const sorted = Object.create(null) as Record<string, unknown>;
  for (const key of Object.keys(value).sort(compareStrings)) {
    sorted[key] = sortJsonValue((value as Record<string, unknown>)[key]);
  }
  return sorted;
}

function stableStringify(value: unknown): string {
  return JSON.stringify(sortJsonValue(value));
}

function valuesEqual(actual: unknown, expected: unknown): boolean {
  return stableStringify(actual) === stableStringify(expected);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function partialMatch(actual: unknown, expected: unknown): boolean {
  if (Array.isArray(expected)) {
    return Array.isArray(actual) &&
      expected.every((entry, index) => partialMatch(actual[index], entry));
  }

  if (isRecord(expected)) {
    if (!isRecord(actual)) return false;
    return Object.entries(expected).every(([key, value]) =>
      Object.hasOwn(actual, key) && partialMatch(actual[key], value)
    );
  }

  return valuesEqual(actual, expected);
}

function matchesInput(
  actual: unknown,
  expected: unknown,
  mode: EvalToolInputMatchMode,
): boolean {
  return mode === "exact" ? valuesEqual(actual, expected) : partialMatch(actual, expected);
}

function hasExpectedInput(options: EvalToolCallMatchOptions): boolean {
  return Object.hasOwn(options, "input");
}

function expectedCount(options: EvalToolCallCountOptions): Record<string, number> {
  return {
    ...(options.exact !== undefined ? { exact: options.exact } : {}),
    ...(options.min !== undefined ? { min: options.min } : {}),
    ...(options.max !== undefined ? { max: options.max } : {}),
  };
}

function countPasses(count: number, options: EvalToolCallCountOptions): boolean {
  if (options.exact !== undefined) return count === options.exact;
  const minPass = options.min === undefined || count >= options.min;
  const maxPass = options.max === undefined || count <= options.max;
  return minPass && maxPass;
}

export function validateEvalToolCallMatchOptions(options: EvalToolCallMatchOptions): void {
  if (!isEvalRecord(options)) {
    throw createEvalValidationError("Eval tool call match options must be an object");
  }
  if (options.match !== undefined && options.match !== "exact" && options.match !== "partial") {
    throw createEvalValidationError('Eval tool input match must be "exact" or "partial"');
  }
}

export function validateEvalToolCallCountOptions(options: EvalToolCallCountOptions): void {
  const exact = options?.exact;
  const min = options?.min;
  const max = options?.max;
  if (!isEvalRecord(options)) {
    throw createEvalValidationError("Eval tool call count options must be an object");
  }
  const entries = [
    ["exact", exact],
    ["min", min],
    ["max", max],
  ] as const;
  for (const [key, value] of entries) {
    if (value !== undefined) {
      assertFiniteEvalNumber(value, `Eval tool call count ${key}`, { integer: true, min: 0 });
    }
  }
  if (exact === undefined && min === undefined && max === undefined) {
    throw createEvalValidationError(
      "Eval tool call count requires exact, min, or max",
    );
  }
  if (exact !== undefined && (min !== undefined || max !== undefined)) {
    throw createEvalValidationError(
      "Eval tool call count exact cannot be combined with min or max",
    );
  }
  if (min !== undefined && max !== undefined && min > max) {
    throw createEvalValidationError("Eval tool call count min cannot exceed max");
  }
}

export function findEvalToolCalls(record: EvalRecord, name: string): EvalToolCall[] {
  const normalizedName = normalizeEvalString(name, "Eval tool name");
  // Both reserved names of a renamed platform tool are one tool. A bare name may be a project tool's.
  const counterpart = isReservedPlatformToolName(normalizedName)
    ? renamedPlatformToolNameCounterpart(normalizedName)
    : undefined;
  return record.trace.toolCalls.filter((tool) =>
    tool.name === normalizedName || (counterpart !== undefined && tool.name === counterpart)
  );
}

export function isEvalToolFailed(toolCall: { status?: string; error?: string }): boolean {
  return toolCall.status === "error" || toolCall.status === "denied" ||
    typeof toolCall.error === "string";
}

function describeExpectedCount(options: EvalToolCallCountOptions): string {
  const { exact, min, max } = options;
  if (exact !== undefined) return `exactly ${countReasonItems(exact, "call")}`;
  if (min !== undefined && max !== undefined) {
    return min === max
      ? `exactly ${countReasonItems(min, "call")}`
      : `${min} to ${countReasonItems(max, "call")}`;
  }
  return min !== undefined
    ? `at least ${countReasonItems(min, "call")}`
    : `at most ${countReasonItems(max ?? 0, "call")}`;
}

/** The reason a check gives when it expected no failed tool calls and some failed. */
export function describeFailedTools(failedTools: string[]): string {
  return `Expected no failed tool calls. Failed: ${listReasonNames(failedTools)}.`;
}

function describeExpectedInput(options: EvalToolCallMatchOptions): string {
  const input = formatReasonValue(stableStringify(options.input) ?? "undefined");
  return `${options.match === "exact" ? "exactly the input" : "input that includes"} ${input}`;
}

/** The reason a negated `calledTool` check gives when it found the call. */
export function describeCalledToolFound(
  name: string,
  options: EvalToolCallMatchOptions,
  calls: number,
): string {
  const tool = quoteReasonText(name);
  return hasExpectedInput(options)
    ? mustBeAbsent(`Found a call to tool ${tool} with ${describeExpectedInput(options)}`, 1)
    : mustBeAbsent(`Found ${countReasonItems(calls, "call")} to tool ${tool}`, calls);
}

/** The reason a negated `notCalledTool` check gives when it found no call. */
export function describeNotCalledToolFound(name: string): string {
  return `Found no calls to tool ${quoteReasonText(name)}, but it must be called.`;
}

/** The reason a negated `toolCallCount` check gives when the count is in range. */
export function describeToolCallCountFound(
  name: string,
  options: EvalToolCallCountOptions,
  calls: number,
): string {
  return `Found ${countReasonItems(calls, "call")} to tool ${
    quoteReasonText(name)
  }, but there must not be ${describeExpectedCount(options)}.`;
}

function describeCalledToolMiss(
  name: string,
  options: EvalToolCallMatchOptions,
  calls: number,
): string {
  const expected = `Expected a call to tool ${quoteReasonText(name)}`;
  if (calls === 0) return `${expected}, but it was not called.`;
  return `${expected} with ${describeExpectedInput(options)}, but ${
    calls === 1 ? "its only call did not match" : `none of its ${calls} calls matched`
  }.`;
}

export function evaluateCalledTool(
  record: EvalRecord,
  name: string,
  options: EvalToolCallMatchOptions = {},
): ToolBehaviorResult {
  validateEvalToolCallMatchOptions(options);
  const calls = findEvalToolCalls(record, name);
  const expectedInputProvided = hasExpectedInput(options);
  const match = options.match ?? "partial";
  const inputMatched = !expectedInputProvided ||
    calls.some((call) => matchesInput(call.input, options.input, match));
  const pass = calls.length > 0 && inputMatched;
  const evidence: Record<string, unknown> = {
    tool: name,
    calls: calls.length,
  };

  if (expectedInputProvided) {
    evidence.expectedInput = options.input;
    evidence.match = match;
    if (!inputMatched) evidence.actualInputs = calls.map((call) => call.input);
  }

  return {
    score: pass ? 1 : 0,
    pass,
    ...(pass ? {} : { explanation: describeCalledToolMiss(name, options, calls.length) }),
    evidence,
  };
}

export function evaluateNotCalledTool(record: EvalRecord, name: string): ToolBehaviorResult {
  const calls = findEvalToolCalls(record, name);
  const pass = calls.length === 0;
  return {
    score: pass ? 1 : 0,
    pass,
    ...(pass ? {} : {
      explanation: `Expected no calls to tool ${quoteReasonText(name)}, got ${calls.length}.`,
    }),
    evidence: { tool: name, calls: calls.length },
  };
}

export function evaluateToolCallCount(
  record: EvalRecord,
  name: string,
  options: EvalToolCallCountOptions,
): ToolBehaviorResult {
  validateEvalToolCallCountOptions(options);
  const calls = findEvalToolCalls(record, name);
  const pass = countPasses(calls.length, options);
  return {
    score: pass ? 1 : 0,
    pass,
    ...(pass ? {} : {
      explanation: `Expected ${describeExpectedCount(options)} to tool ${
        quoteReasonText(name)
      }, got ${calls.length}.`,
    }),
    evidence: {
      tool: name,
      calls: calls.length,
      expected: expectedCount(options),
    },
  };
}
