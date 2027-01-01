import { getOutputText, normalizeMetricThreshold } from "./metrics.ts";
import { describeThresholdMiss, meetsThreshold, quoteReasonText } from "./metric-reasons.ts";
import { RECORD_INCOMPLETE_EXPLANATION } from "./report.ts";
import {
  describeFailedTools,
  evaluateCalledTool,
  evaluateNotCalledTool,
  evaluateToolCallCount,
  isEvalToolFailed,
} from "./tool-behavior.ts";
import type {
  EvalDefinition,
  EvalExample,
  EvalExpect,
  EvalExpectation,
  EvalMetricResult,
  EvalMetricThreshold,
  EvalRecord,
  EvalSeverity,
} from "./types.ts";

function createExpectation(
  checks: EvalMetricResult[],
  base: Omit<EvalMetricResult, "severity">,
): EvalExpectation {
  function record(severity: EvalSeverity, bounds?: EvalMetricThreshold): EvalMetricResult {
    const threshold = normalizeMetricThreshold(bounds);
    const { explanation: ownExplanation, ...rest } = base;
    const score = base.score;
    const thresholded = threshold && typeof score === "number";
    const explanation = thresholded ? describeThresholdMiss(score, threshold) : ownExplanation;
    const check: EvalMetricResult = {
      ...rest,
      severity,
      ...(thresholded ? { pass: meetsThreshold(score, threshold) } : {}),
      ...(explanation ? { explanation } : {}),
      ...(threshold ? { evidence: { ...(base.evidence ?? {}), threshold } } : {}),
    };
    checks.push(check);
    return check;
  }

  return {
    gate: (threshold?: EvalMetricThreshold) => record("gate", threshold),
    soft: (threshold?: EvalMetricThreshold) => record("soft", threshold),
    budget: (threshold?: EvalMetricThreshold) => record("budget", threshold),
  };
}

export function createEvalExpect(record: EvalRecord, checks: EvalMetricResult[]): EvalExpect {
  return {
    completed() {
      const explanation = record.error ??
        (record.completed ? undefined : RECORD_INCOMPLETE_EXPLANATION);
      return createExpectation(checks, {
        name: "expect.completed",
        family: "check",
        score: record.completed ? 1 : 0,
        pass: record.completed,
        ...(explanation ? { explanation } : {}),
      });
    },

    outputContains(text: string) {
      const output = getOutputText(record.output);
      const pass = output.includes(text);
      return createExpectation(checks, {
        name: "expect.outputContains",
        family: "check",
        score: pass ? 1 : 0,
        pass,
        ...(pass ? {} : {
          explanation: `Expected ${quoteReasonText(text)} in the answer, matching case.`,
        }),
        evidence: { text },
      });
    },

    noFailedTools() {
      const failedTools = record.trace.toolCalls
        .filter(isEvalToolFailed)
        .map((tool) => tool.name);
      return createExpectation(checks, {
        name: "expect.noFailedTools",
        family: "check",
        score: failedTools.length === 0 ? 1 : 0,
        pass: failedTools.length === 0,
        ...(failedTools.length > 0
          ? { explanation: describeFailedTools(failedTools), evidence: { failedTools } }
          : {}),
      });
    },

    calledTool(name, options) {
      return createExpectation(checks, {
        name: "expect.calledTool",
        family: "check",
        ...evaluateCalledTool(record, name, options),
      });
    },

    notCalledTool(name) {
      return createExpectation(checks, {
        name: "expect.notCalledTool",
        family: "check",
        ...evaluateNotCalledTool(record, name),
      });
    },

    toolCallCount(name, options) {
      return createExpectation(checks, {
        name: "expect.toolCallCount",
        family: "check",
        ...evaluateToolCallCount(record, name, options),
      });
    },
  };
}

export function createEvalCheckContext(input: {
  definition: EvalDefinition;
  example: EvalExample;
  repetition: number;
  record: EvalRecord;
  checks: EvalMetricResult[];
  signal?: AbortSignal;
}) {
  return {
    definition: input.definition,
    example: input.example,
    repetition: input.repetition,
    record: input.record,
    expect: createEvalExpect(input.record, input.checks),
    ...(input.signal ? { signal: input.signal } : {}),
  };
}
