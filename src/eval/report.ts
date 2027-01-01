import type {
  EvalDataset,
  EvalDefinition,
  EvalDurationSummary,
  EvalExample,
  EvalFailedExampleSummary,
  EvalFlakeSummary,
  EvalGateFailureSummary,
  EvalMetricResult,
  EvalMetricSummary,
  EvalRecord,
  EvalReport,
  EvalReportDatasetMetadata,
  EvalReportMetadata,
  EvalReportSummary,
  EvalUsageSummary,
  LocalEvalReport,
} from "./types.ts";
import { copyReasonExport } from "./metric-reasons.ts";
import { computeHash } from "#veryfront/utils";
import { readOwnEvalEnvironmentContextText } from "./validation.ts";
import { compareStrings } from "#veryfront/utils/compare.ts";

/** Additive eval report contract version written by new reports and summary artifacts. */
export const EVAL_REPORT_SCHEMA_VERSION = 2;

/** Stand-in explanation when a record is incomplete but carries no error of its own. */
export const RECORD_INCOMPLETE_EXPLANATION = "Record did not complete.";

const USAGE_NUMERIC_KEYS = [
  "inputTokens",
  "outputTokens",
  "totalTokens",
  "billableInputTokens",
  "billableOutputTokens",
  "cachedInputTokens",
  "cacheCreationInputTokens",
  "cacheCreation1hInputTokens",
  "cacheReadInputTokens",
  "reasoningTokens",
  // Internal provider cost in USD. Customer cost is reported in credits (`costCredits`).
  "providerInputCostUsd",
  "providerOutputCostUsd",
  "providerCostUsd",
  "costCredits",
] as const satisfies ReadonlyArray<keyof EvalUsageSummary>;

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

function createDatasetHashInput(dataset: EvalDataset, examples: EvalExample[]) {
  return {
    kind: dataset.kind,
    examples: examples.map((example) => ({
      id: example.id,
      input: example.input,
      ...(example.expectedOutcome ? { expectedOutcome: example.expectedOutcome } : {}),
      ...(Object.hasOwn(example, "reference") ? { reference: example.reference } : {}),
      ...(example.metadata ? { metadata: example.metadata } : {}),
      // The own value, as the runner reads it: the hash names what ran.
      ...(readOwnEvalEnvironmentContextText(example) === undefined
        ? {}
        : { environmentContext: readOwnEvalEnvironmentContextText(example) }),
    })),
  };
}

/**
 * Create stable dataset metadata for report consumers and CI artifacts.
 *
 * The return type restates `hash` as required: locally created metadata always carries the
 * content hash. Only {@link EvalReportDatasetMetadata} itself leaves it optional, because export
 * redaction strips the hash from the copies exporters receive.
 */
export async function createEvalDatasetMetadata(
  dataset: EvalDataset,
  examples: EvalExample[],
): Promise<EvalReportDatasetMetadata & { hash: string }> {
  const hashInput = createDatasetHashInput(dataset, examples);
  return {
    kind: dataset.kind,
    ...(dataset.path ? { path: dataset.path } : {}),
    examples: examples.length,
    hash: `sha256:${await computeHash(stableStringify(hashInput))}`,
  };
}

function isBlockingFailure(result: EvalMetricResult): boolean {
  return !result.skipped && result.pass === false &&
    (result.severity === "gate" || result.severity === "budget");
}

/** Return the mandatory outcome gate failure, if any. */
export function evalRecordOutcomeFailure(record: EvalRecord): string | undefined {
  if (record.expectedOutcome === "error") {
    return record.outcome === "error"
      ? undefined
      : record.error ?? "Expected a terminal target error.";
  }
  return !record.completed || record.error || record.outcome === "error"
    ? record.error ?? RECORD_INCOMPLETE_EXPLANATION
    : undefined;
}

/** Check the outcome gate and all blocking metric and check results. */
export function evalRecordPassed(record: EvalRecord): boolean {
  if (evalRecordOutcomeFailure(record) !== undefined) return false;
  const results = [...(record.metrics ?? []), ...(record.checks ?? [])];
  return results.every((result) => !isBlockingFailure(result));
}

function allResults(record: EvalRecord): EvalMetricResult[] {
  return [...(record.metrics ?? []), ...(record.checks ?? [])];
}

function percentile(sortedValues: number[], percentileValue: number): number {
  if (sortedValues.length === 0) return 0;
  const index = Math.min(
    sortedValues.length - 1,
    Math.max(0, Math.ceil((percentileValue / 100) * sortedValues.length) - 1),
  );
  return sortedValues[index] ?? 0;
}

function summarizeDurations(records: EvalRecord[]): EvalDurationSummary {
  const durations = records.map((record) => record.durationMs).sort((a, b) => a - b);
  const totalMs = durations.reduce((sum, value) => sum + value, 0);
  return {
    totalMs,
    minMs: durations[0] ?? 0,
    maxMs: durations.at(-1) ?? 0,
    meanMs: durations.length === 0 ? 0 : totalMs / durations.length,
    p50Ms: percentile(durations, 50),
    p95Ms: percentile(durations, 95),
  };
}

function addUsageValue(
  summary: EvalUsageSummary,
  key: typeof USAGE_NUMERIC_KEYS[number],
  value: number | undefined,
): void {
  if (value === undefined) return;
  summary[key] = (summary[key] ?? 0) + value;
}

function summarizeUsageState<T extends "gateway" | "complete" | "missing" | "partial">(
  values: T[],
): T | undefined {
  if (values.length === 0) return undefined;
  const first = values[0];
  return values.every((value) => value === first) ? first : "partial" as T;
}

function summarizeBillingMode(
  values: Array<NonNullable<EvalUsageSummary["billingMode"]>>,
): EvalUsageSummary["billingMode"] | undefined {
  if (values.includes("deferred")) return "deferred";
  if (values.includes("direct")) return "direct";
  return undefined;
}

function summarizeUsage(records: EvalRecord[]): EvalUsageSummary {
  const summary: EvalUsageSummary = {};
  const costSources: Array<NonNullable<EvalUsageSummary["costSource"]>> = [];
  const captureStatuses: Array<NonNullable<EvalUsageSummary["usageCaptureStatus"]>> = [];
  const billingModes: Array<NonNullable<EvalUsageSummary["billingMode"]>> = [];
  let hasExplicitCostSource = false;
  let hasExplicitCaptureStatus = false;

  for (const record of records) {
    for (const key of USAGE_NUMERIC_KEYS) {
      addUsageValue(summary, key, record.usage[key]);
    }

    if (record.usage.costSource !== undefined) hasExplicitCostSource = true;
    if (record.usage.usageCaptureStatus !== undefined) hasExplicitCaptureStatus = true;
    costSources.push(record.usage.costSource ?? "missing");
    captureStatuses.push(record.usage.usageCaptureStatus ?? "missing");
    if (record.usage.billingMode !== undefined) {
      billingModes.push(record.usage.billingMode);
    }
  }

  const partialCredits = summary.costCredits !== undefined &&
    records.some((record) => record.usage.costCredits === undefined);
  const costSource = hasExplicitCostSource ? summarizeUsageState(costSources) : undefined;
  const usageCaptureStatus = hasExplicitCaptureStatus
    ? summarizeUsageState(captureStatuses)
    : undefined;
  const billingMode = summarizeBillingMode(billingModes);
  if (partialCredits) summary.costSource = "partial";
  else if (costSource) summary.costSource = costSource;
  if (billingMode) summary.billingMode = billingMode;
  if (usageCaptureStatus) summary.usageCaptureStatus = usageCaptureStatus;
  return summary;
}

function createRecordFailure(record: EvalRecord): EvalGateFailureSummary | null {
  const explanation = evalRecordOutcomeFailure(record);
  if (explanation === undefined) return null;
  return {
    recordId: record.id,
    exampleId: record.exampleId,
    repetition: record.repetition,
    name: "record.error",
    family: "check",
    severity: "gate",
    explanation,
  };
}

function createResultFailure(
  record: EvalRecord,
  result: EvalMetricResult,
): EvalGateFailureSummary {
  return copyReasonExport(result, {
    recordId: record.id,
    exampleId: record.exampleId,
    repetition: record.repetition,
    name: result.name,
    family: result.family,
    severity: result.severity === "budget" ? "budget" : "gate",
    ...(result.label !== undefined ? { label: result.label } : {}),
    ...(result.explanation ? { explanation: result.explanation } : {}),
    ...(result.evidence ? { evidence: result.evidence } : {}),
  });
}

function summarizeGateFailures(records: EvalRecord[]): EvalGateFailureSummary[] {
  const failures: EvalGateFailureSummary[] = [];
  for (const record of records) {
    const recordFailure = createRecordFailure(record);
    if (recordFailure) failures.push(recordFailure);

    for (const result of allResults(record)) {
      if (isBlockingFailure(result)) failures.push(createResultFailure(record, result));
    }
  }
  return failures;
}

function summarizeFailedExamples(records: EvalRecord[]): {
  failedExamples: EvalFailedExampleSummary[];
  flakes: EvalFlakeSummary;
} {
  const examples = new Map<string, { passed: number; failed: number }>();
  for (const record of records) {
    const summary = examples.get(record.exampleId) ?? { passed: 0, failed: 0 };
    if (evalRecordPassed(record)) {
      summary.passed += 1;
    } else {
      summary.failed += 1;
    }
    examples.set(record.exampleId, summary);
  }

  const failedExamples: EvalFailedExampleSummary[] = [];
  const flakes: EvalFlakeSummary = {
    examples: examples.size,
    stablePassed: 0,
    stableFailed: 0,
    flaky: 0,
  };

  for (const [exampleId, summary] of examples.entries()) {
    const recordsForExample = summary.passed + summary.failed;
    const flaky = summary.passed > 0 && summary.failed > 0;
    if (flaky) {
      flakes.flaky += 1;
    } else if (summary.failed > 0) {
      flakes.stableFailed += 1;
    } else {
      flakes.stablePassed += 1;
    }

    if (summary.failed === 0) continue;
    failedExamples.push({
      exampleId,
      records: recordsForExample,
      passed: summary.passed,
      failed: summary.failed,
      passRate: recordsForExample === 0 ? 1 : summary.passed / recordsForExample,
      flaky,
    });
  }

  return { failedExamples, flakes };
}

function summarizeMetricResults(records: EvalRecord[]): EvalMetricSummary[] {
  const summaries = new Map<string, EvalMetricSummary>();

  for (const record of records) {
    for (const result of allResults(record)) {
      const key = `${result.name}:${result.family}:${result.severity}`;
      const existing = summaries.get(key);
      const summary = existing ?? {
        name: result.name,
        family: result.family,
        severity: result.severity,
        passed: 0,
        failed: 0,
        skipped: 0,
        passRate: 0,
        ...(result.label !== undefined ? { label: result.label } : {}),
      };

      // Metrics share a summary row when the whole key matches, so two `calledTool` gates on
      // different tools land here together. No single label describes both, so drop it rather
      // than credit the row to whichever ran first.
      if (existing && existing.label !== result.label) delete existing.label;

      if (result.skipped) {
        summary.skipped += 1;
      } else if (result.pass === false) {
        summary.failed += 1;
      } else {
        summary.passed += 1;
      }

      const denominator = summary.passed + summary.failed;
      summary.passRate = denominator === 0 ? 1 : summary.passed / denominator;
      summaries.set(key, summary);
    }
  }

  return [...summaries.values()];
}

/** Summarize eval records into pass/fail and metric aggregates. */
export function summarizeEvalRecords(records: EvalRecord[]): EvalReportSummary {
  const passed = records.filter(evalRecordPassed).length;
  const failed = records.length - passed;
  const { failedExamples, flakes } = summarizeFailedExamples(records);
  return {
    records: records.length,
    passed,
    failed,
    passRate: records.length === 0 ? 1 : passed / records.length,
    metrics: summarizeMetricResults(records),
    skippedResults: records.reduce(
      (count, record) => count + allResults(record).filter((result) => result.skipped).length,
      0,
    ),
    duration: summarizeDurations(records),
    usage: summarizeUsage(records),
    gateFailures: summarizeGateFailures(records),
    failedExamples,
    flakes,
  };
}

/** Input accepted by {@link createEvalReport}. */
export interface CreateEvalReportInput {
  definition: EvalDefinition;
  records: EvalRecord[];
  runId: string;
  startedAt: Date;
  endedAt: Date;
  dataset?: EvalReportDatasetMetadata;
  metadata?: EvalReportMetadata;
}

/**
 * Create a JSON-serializable eval report from executed records.
 *
 * Dataset metadata from {@link createEvalDatasetMetadata} always carries a content hash, so
 * passing it returns a {@link LocalEvalReport} whose `dataset.hash` stays required. Callers
 * holding the wider {@link EvalReportDatasetMetadata}, whose hash a sanitized export can omit,
 * still get an {@link EvalReport}.
 */
export function createEvalReport(
  input: CreateEvalReportInput & { dataset?: EvalReportDatasetMetadata & { hash: string } },
): LocalEvalReport;
export function createEvalReport(input: CreateEvalReportInput): EvalReport;
export function createEvalReport(input: CreateEvalReportInput): EvalReport {
  return {
    kind: "eval-report",
    schemaVersion: EVAL_REPORT_SCHEMA_VERSION,
    runId: input.runId,
    definitionId: input.definition.id,
    targetKind: input.definition.targetKind,
    target: input.definition.target,
    ...(input.dataset ? { dataset: input.dataset } : {}),
    startedAt: input.startedAt.toISOString(),
    endedAt: input.endedAt.toISOString(),
    summary: summarizeEvalRecords(input.records),
    records: input.records,
    ...(input.metadata ? { metadata: input.metadata } : {}),
  };
}
