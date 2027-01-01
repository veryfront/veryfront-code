import { createEvalCheckContext } from "./expect.ts";
import { isEvalDefinition } from "./factory.ts";
import { formatEvalMetricLabel } from "./metric-labels.ts";
import { allowReasonExport, copyReasonExport } from "./metric-reasons.ts";
import { createEvalDatasetMetadata, createEvalReport, evalRecordPassed } from "./report.ts";
import { createEvalRunId } from "./run-id.ts";
import {
  classifyEvalModelAccessDenial,
  createEvalModelAccessDeniedError,
  isEvalModelAccessDeniedError,
} from "./model-access.ts";
import { metrics as runtimeMetrics } from "#veryfront/metrics";
import { cwd } from "#veryfront/platform/compat/process.ts";
import { EVAL_RECORD_TIMEOUT } from "#veryfront/errors";
import { checkRunOutputLimit } from "#veryfront/task/run-output-limit.ts";
import { awaitAbortable, throwIfAborted as throwIfEvalAborted } from "#veryfront/utils/abort.ts";
import { normalizeTimerDurationMs } from "#veryfront/utils/timer.ts";
import {
  createEvalReportExporterRegistry,
  type EvalReportExportContext,
  type EvalReportExporterRegistry,
  EvalReportExporterRegistryName,
  type EvalReportExportResult,
  type EvalReportExportTraceContext,
} from "#veryfront/extensions/eval";
import { trace } from "../observability/tracing/api-shim.ts";
import { tryResolve } from "../extensions/contracts.ts";
import type {
  EvalAgentAdapterResult,
  EvalDefinition,
  EvalMetricResult,
  EvalProgressEvent,
  EvalRecord,
  EvalReport,
  EvalReportExportConfig,
  EvalToolAdapterResult,
  EvalToolCall,
  EvalTrace,
  EvalUsage,
  LocalEvalReport,
  RunEvalOptions,
} from "./types.ts";
import {
  assertFiniteEvalNumber,
  createEvalValidationError,
  isEvalArray,
  isEvalRecord,
  normalizeEvalExamples,
  normalizeEvalString,
  stringifyEvalError,
} from "./validation.ts";

const UNMAPPED_TOOL_INPUT = Symbol("unmapped-tool-input");
const LEGACY_USAGE_CHARGE_KEYS = [
  "veryfrontInputChargeUsd",
  "veryfrontOutputChargeUsd",
  "veryfrontChargeUsd",
  "veryfrontBilledUsd",
] as const satisfies readonly (keyof EvalUsage)[];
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
  "costUsd",
  "providerInputCostUsd",
  "providerOutputCostUsd",
  "providerCostUsd",
  "costCredits",
] as const satisfies readonly (keyof EvalUsage)[];

function normalizeTrace(trace?: Partial<EvalTrace>): EvalTrace {
  if (trace !== undefined && !isEvalRecord(trace)) {
    throw createEvalValidationError("Eval adapter trace must be an object");
  }
  if (trace?.events !== undefined && !isEvalArray(trace.events)) {
    throw createEvalValidationError("Eval adapter trace events must be an array");
  }
  if (trace?.toolCalls !== undefined && !isEvalArray(trace.toolCalls)) {
    throw createEvalValidationError("Eval adapter trace toolCalls must be an array");
  }
  return {
    events: [...(trace?.events ?? [])],
    toolCalls: (trace?.toolCalls ?? []).map((toolCall, index) => {
      if (!isEvalRecord(toolCall)) {
        throw createEvalValidationError(
          `Eval adapter trace toolCalls[${index}] must be an object`,
        );
      }
      const name = normalizeEvalString(
        toolCall.name,
        `Eval adapter trace toolCalls[${index}] name`,
      );
      if (
        toolCall.status !== undefined &&
        toolCall.status !== "ok" &&
        toolCall.status !== "error" &&
        toolCall.status !== "skipped" &&
        toolCall.status !== "denied"
      ) {
        throw createEvalValidationError(
          `Eval adapter trace toolCalls[${index}] has an invalid status`,
        );
      }
      return { ...toolCall, name } as EvalToolCall;
    }),
  };
}

export function resolveEvalUsageCostSource(usage: EvalUsage): EvalUsage["costSource"] {
  // The USD keys are internal provider cost. Customer cost is reported in credits (`costCredits`).
  if (
    usage.costSource !== undefined || usage.costCredits !== undefined ||
    usage.costUsd !== undefined || usage.providerInputCostUsd !== undefined ||
    usage.providerOutputCostUsd !== undefined || usage.providerCostUsd !== undefined
  ) return usage.costSource;

  // A legacy charge can be the only indication that model comparison needs measured credits.
  return LEGACY_USAGE_CHARGE_KEYS.some((key) => usage[key] !== undefined) ? "missing" : undefined;
}

function normalizeUsage(usage?: EvalUsage): EvalUsage {
  if (usage === undefined) return {};
  if (!isEvalRecord(usage)) {
    throw createEvalValidationError("Eval adapter usage must be an object");
  }
  const normalized = { ...usage } as EvalUsage;
  const costSource = resolveEvalUsageCostSource(normalized);
  if (costSource !== undefined) normalized.costSource = costSource;
  for (const key of LEGACY_USAGE_CHARGE_KEYS) delete normalized[key];
  for (const key of USAGE_NUMERIC_KEYS) {
    const value = normalized[key];
    if (value !== undefined) {
      assertFiniteEvalNumber(value, `Eval adapter usage ${key}`, { min: 0 });
    }
  }
  return normalized;
}

function normalizeAgentAdapterResult(
  result: string | EvalAgentAdapterResult,
): EvalAgentAdapterResult {
  if (typeof result === "string") return { text: result };
  if (!isEvalRecord(result)) {
    throw createEvalValidationError("Eval agent adapter must return a string or result object");
  }
  validateAdapterResultFields(result, "agent");
  return {
    ...result,
    ...(result.trace === undefined
      ? {}
      : { trace: normalizeTrace(result.trace as Partial<EvalTrace>) }),
    ...(result.usage === undefined ? {} : { usage: normalizeUsage(result.usage as EvalUsage) }),
  };
}

function normalizeToolAdapterResult(result: EvalToolAdapterResult): EvalToolAdapterResult {
  if (!isEvalRecord(result)) {
    throw createEvalValidationError("Eval tool adapter must return a result object");
  }
  validateAdapterResultFields(result, "tool");
  return {
    ...result,
    ...(result.trace === undefined
      ? {}
      : { trace: normalizeTrace(result.trace as Partial<EvalTrace>) }),
    ...(result.usage === undefined ? {} : { usage: normalizeUsage(result.usage as EvalUsage) }),
  } as EvalToolAdapterResult;
}

function validateAdapterResultFields(
  result: Record<string, unknown>,
  kind: "agent" | "tool",
): void {
  if (result.outcome !== undefined && result.outcome !== "error") {
    throw createEvalValidationError(`Eval ${kind} adapter outcome must be error`);
  }
  if (result.outcome === "error" && result.completed === true) {
    throw createEvalValidationError(`Eval ${kind} adapter error outcome cannot be completed`);
  }
  if (result.completed !== undefined && typeof result.completed !== "boolean") {
    throw createEvalValidationError(`Eval ${kind} adapter completed must be a boolean`);
  }
  if (result.error !== undefined && typeof result.error !== "string") {
    throw createEvalValidationError(`Eval ${kind} adapter error must be a string`);
  }
  if (result.durationMs !== undefined) {
    assertFiniteEvalNumber(result.durationMs, `Eval ${kind} adapter durationMs`, { min: 0 });
  }
}

function normalizeOutput(result: EvalAgentAdapterResult): unknown {
  if (Object.hasOwn(result, "output")) return result.output;
  if (Object.hasOwn(result, "json")) return { json: result.json };
  if (Object.hasOwn(result, "text")) return { text: result.text };
  return result;
}

function normalizeToolTargetName(target: string): string {
  return target.startsWith("tool:") ? target.slice("tool:".length) : target;
}

function createDirectToolTraceCall(
  definition: EvalDefinition,
  input: unknown,
  result: EvalToolAdapterResult,
): EvalToolCall {
  return {
    ...(result.toolCallId ? { id: result.toolCallId } : {}),
    name: normalizeToolTargetName(definition.target),
    status: result.outcome === "error" || result.error || result.completed === false
      ? "error"
      : "ok",
    input,
    output: result.output,
    ...(result.error ? { error: result.error } : {}),
    ...(result.durationMs !== undefined ? { metadata: { durationMs: result.durationMs } } : {}),
  };
}

function normalizeToolTrace(
  definition: EvalDefinition,
  input: unknown,
  result: EvalToolAdapterResult,
): EvalTrace {
  const trace = normalizeTrace(result.trace);
  if (trace.toolCalls.length > 0) return trace;
  return {
    ...trace,
    toolCalls: [createDirectToolTraceCall(definition, input, result)],
  };
}

async function runAgentTarget(
  definition: EvalDefinition,
  options: RunEvalOptions,
  example: Awaited<ReturnType<EvalDefinition["dataset"]["load"]>>[number],
  repetition: number,
  signal: AbortSignal | undefined,
): Promise<EvalAgentAdapterResult> {
  const adapter = options.adapters.agent;
  if (!adapter) {
    throw new Error(`No agent adapter configured for eval target "${definition.target}".`);
  }
  return normalizeAgentAdapterResult(
    await adapter({ definition, example, repetition, ...(signal ? { signal } : {}) }),
  );
}

async function runToolTarget(
  definition: EvalDefinition,
  options: RunEvalOptions,
  example: Awaited<ReturnType<EvalDefinition["dataset"]["load"]>>[number],
  repetition: number,
  runId: string,
  signal: AbortSignal | undefined,
  markInvoked?: (input: unknown) => void,
): Promise<{ input: unknown; result: EvalToolAdapterResult }> {
  const adapter = options.adapters.tool;
  if (!adapter) {
    throw new Error(`No tool adapter configured for eval target "${definition.target}".`);
  }
  const input = definition.input
    ? await definition.input(example, signal ? { signal } : undefined)
    : example.input;
  // The mapper can outlive the record deadline; do not execute the tool after it.
  if (signal?.aborted) throw signal.reason;
  markInvoked?.(input);
  const result = normalizeToolAdapterResult(
    await adapter({
      definition,
      example,
      repetition,
      runId,
      input,
      ...(signal ? { signal } : {}),
    }),
  );
  return { input, result };
}

/** How long one record's target took, and whether the record passed. */
export interface EvalRecordTiming {
  durationMs: number;
  passed: boolean;
}

export function readEvalRecordTiming(record: EvalRecord): EvalRecordTiming {
  return { durationMs: record.durationMs, passed: evalRecordPassed(record) };
}

/**
 * Count the results of a finished eval in this process.
 * `timings` replaces those of the report's own records, for a report without them.
 */
export function emitEvalRuntimeMetrics(
  report: EvalReport,
  timings: readonly EvalRecordTiming[] = report.records.map(readEvalRecordTiming),
): void {
  const baseAttributes = {
    eval_id: report.definitionId,
    target_kind: report.targetKind,
  };

  for (const metric of report.summary.metrics) {
    const common = {
      ...baseAttributes,
      metric: metric.name,
      family: metric.family,
      severity: metric.severity,
    };
    if (metric.passed > 0) {
      runtimeMetrics.counter("vf_eval_result_total", metric.passed, {
        ...common,
        outcome: "pass",
      });
    }
    if (metric.failed > 0) {
      runtimeMetrics.counter("vf_eval_result_total", metric.failed, {
        ...common,
        outcome: "fail",
      });
    }
    if (metric.skipped > 0) {
      runtimeMetrics.counter("vf_eval_result_total", metric.skipped, {
        ...common,
        outcome: "skipped",
      });
    }
  }

  if (report.summary.metrics.length === 0) {
    if (report.summary.passed > 0) {
      runtimeMetrics.counter("vf_eval_result_total", report.summary.passed, {
        ...baseAttributes,
        metric: "record",
        family: "record",
        severity: "gate",
        outcome: "pass",
      });
    }
    if (report.summary.failed > 0) {
      runtimeMetrics.counter("vf_eval_result_total", report.summary.failed, {
        ...baseAttributes,
        metric: "record",
        family: "record",
        severity: "gate",
        outcome: "fail",
      });
    }
  }

  for (const { durationMs, passed } of timings) {
    runtimeMetrics.histogram("vf_eval_duration_ms", durationMs, {
      ...baseAttributes,
      metric: "duration",
      outcome: passed ? "pass" : "fail",
    });
  }
}

function createMissingRegistryResults(exporterIds: string[]): EvalReportExportResult[] {
  return exporterIds.map((exporterId) => ({
    exporterId,
    ok: false,
    error: "No EvalReportExporter registry resolved.",
  }));
}

function createMissingExporterResult(exporterId: string): EvalReportExportResult {
  return {
    exporterId,
    ok: false,
    error: `No EvalReportExporter registered for "${exporterId}".`,
  };
}

function metricEvaluationFailure(
  metric: EvalDefinition["metrics"][number],
  explanation: string,
): EvalMetricResult {
  const label = formatEvalMetricLabel(metric.name, metric.config);
  return {
    name: metric.name,
    family: metric.family,
    severity: metric.severity,
    pass: false,
    ...(label !== undefined ? { label } : {}),
    explanation,
  };
}

function normalizeMetricResult(
  metric: EvalDefinition["metrics"][number],
  result: unknown,
): EvalMetricResult {
  if (!isEvalRecord(result)) {
    throw createEvalValidationError(`Metric "${metric.name}" must return a result object`);
  }
  if (result.score !== undefined) {
    assertFiniteEvalNumber(result.score, `Metric "${metric.name}" score`);
  }
  if (result.pass !== undefined && typeof result.pass !== "boolean") {
    throw createEvalValidationError(`Metric "${metric.name}" pass must be a boolean`);
  }
  if (result.skipped !== undefined && typeof result.skipped !== "boolean") {
    throw createEvalValidationError(`Metric "${metric.name}" skipped must be a boolean`);
  }
  return copyReasonExport(result, {
    ...result,
    name: metric.name,
    family: metric.family,
    severity: metric.severity,
  } as EvalMetricResult);
}

function createExporterFailureResult(
  exporterId: string,
  error: unknown,
): EvalReportExportResult {
  return {
    exporterId,
    ok: false,
    error: stringifyEvalError(error),
  };
}

function createExporterFailureResults(
  exporterIds: string[],
  error: unknown,
): EvalReportExportResult[] {
  const ids = exporterIds.length > 0 ? exporterIds : [EvalReportExporterRegistryName];
  return ids.map((exporterId) => createExporterFailureResult(exporterId, error));
}

function resolveExporterRegistry(
  config: EvalReportExportConfig,
): EvalReportExporterRegistry | undefined {
  return config.registry ??
    tryResolve<EvalReportExporterRegistry>(EvalReportExporterRegistryName);
}

function listRegisteredExporterIds(registry: EvalReportExporterRegistry): string[] {
  try {
    return registry.list().map((exporter) => exporter.id).filter((id) => id.length > 0);
  } catch {
    return [];
  }
}

function isEmptyTraceId(value: string | undefined): boolean {
  return value === undefined || /^0+$/.test(value);
}

function getActiveEvalExportTraceContext(): EvalReportExportTraceContext | undefined {
  const spanContext = trace.getActiveSpan()?.spanContext();
  if (!spanContext) return undefined;
  if (isEmptyTraceId(spanContext.traceId) || isEmptyTraceId(spanContext.spanId)) {
    return undefined;
  }
  return {
    traceId: spanContext.traceId,
    spanId: spanContext.spanId,
  };
}

function withActiveTraceContext(
  context?: EvalReportExportContext,
): EvalReportExportContext | undefined {
  if (context?.trace) return context;

  const activeTrace = getActiveEvalExportTraceContext();
  if (!activeTrace) return context;

  return {
    ...(context ?? {}),
    trace: activeTrace,
  };
}

async function exportWithSelectedExporter(
  registry: EvalReportExporterRegistry,
  report: EvalReport,
  config: EvalReportExportConfig,
  exporterId: string,
): Promise<EvalReportExportResult> {
  try {
    const exporter = registry.get(exporterId);
    if (!exporter) return createMissingExporterResult(exporterId);

    const selectedRegistry = createEvalReportExporterRegistry();
    selectedRegistry.register(exporter);
    const [result] = await selectedRegistry.export(report, withActiveTraceContext(config.context));
    return result ?? {
      exporterId,
      ok: false,
      error: `EvalReportExporter "${exporterId}" did not return an export result.`,
    };
  } catch (error) {
    return createExporterFailureResult(exporterId, error);
  }
}

/**
 * Export an eval report through the configured eval report exporter registry.
 *
 * Takes the wide {@link EvalReport}, not {@link LocalEvalReport}: exporting is the step that
 * strips the dataset content hash, so it must accept reports that already lack one, such as a
 * report round-tripped through redaction or one read back from a sanitized artifact.
 */
export async function exportEvalReport(
  report: EvalReport,
  config?: EvalReportExportConfig,
): Promise<EvalReportExportResult[] | undefined> {
  if (!config) return undefined;

  const exporterIds = config.exporterIds?.filter((id) => id.length > 0) ?? [];
  let registry: EvalReportExporterRegistry | undefined;
  try {
    registry = resolveExporterRegistry(config);
  } catch (error) {
    return createExporterFailureResults(exporterIds, error);
  }
  if (!registry) return createMissingRegistryResults(exporterIds);

  if (exporterIds.length === 0) {
    try {
      return await registry.export(report, withActiveTraceContext(config.context));
    } catch (error) {
      return createExporterFailureResults(listRegisteredExporterIds(registry), error);
    }
  }

  const results: EvalReportExportResult[] = [];
  for (const exporterId of exporterIds) {
    results.push(await exportWithSelectedExporter(registry, report, config, exporterId));
  }
  return results;
}

/**
 * Stop the whole eval when the model gateway refuses a model request for
 * billing or entitlement reasons. Every later record would be refused the same
 * way, and grading the empty output only buries the cause.
 */
function throwIfModelAccessDenied(
  definition: EvalDefinition,
  error: unknown,
  refusedCall?: string,
): void {
  // Adapters and judges that already classified the denial pass it through.
  if (isEvalModelAccessDeniedError(error)) throw error;
  const denial = classifyEvalModelAccessDenial(error);
  if (denial) throw createEvalModelAccessDeniedError(definition.id, denial, error, refusedCall);
}

type RecordOptions = RunEvalOptions & { hostedTool: boolean };

function diagnosticOverrun(
  options: RecordOptions,
  label: string,
  message: string | undefined,
): string | undefined {
  if (!options.hostedTool || typeof message !== "string") return;
  const limit = checkRunOutputLimit(message);
  if (!limit) return;
  const { size_bytes, limit_bytes } = limit.detail;
  return `${label} is ${size_bytes} bytes, over the limit of ${limit_bytes} bytes`;
}

async function runRecord(
  definition: EvalDefinition,
  options: RecordOptions,
  example: Awaited<ReturnType<EvalDefinition["dataset"]["load"]>>[number],
  repetition: number,
  runId: string,
  signal?: AbortSignal,
  deadline?: {
    check: () => void;
    onTargetFinished: (record: EvalRecord) => void;
    onToolInvoked: (input: unknown) => void;
  },
): Promise<EvalRecord> {
  const started = Date.now();
  let result: EvalAgentAdapterResult | EvalToolAdapterResult;
  let toolInput: unknown = UNMAPPED_TOOL_INPUT;
  let toolInvoked = false;

  try {
    if (definition.targetKind === "dataset") {
      // Dataset evals grade the stored example value directly: no execution.
      result = { output: example.input, completed: true };
    } else if (definition.targetKind === "tool") {
      const toolRun = await runToolTarget(
        definition,
        options,
        example,
        repetition,
        runId,
        signal,
        (invokedInput) => {
          deadline?.check();
          toolInvoked = true;
          deadline?.onToolInvoked(invokedInput);
        },
      );
      result = toolRun.result;
      toolInput = toolRun.input;
    } else {
      result = await runAgentTarget(definition, options, example, repetition, signal);
    }
  } catch (error) {
    throwIfModelAccessDenied(definition, error);
    result = {
      ...(definition.targetKind === "tool" ? { output: undefined } : { text: "" }),
      completed: false,
      error: stringifyEvalError(error),
    };
  }

  // A thrown tool error can have no output. Bound its diagnostic before it
  // reaches grading and the trace. An overrun is never an expected tool error.
  const toolError = diagnosticOverrun(options, "Tool error message", result.error);
  if (toolError) {
    const { toolCallId, durationMs } = result as EvalToolAdapterResult;
    result = {
      toolCallId,
      durationMs,
      output: undefined,
      completed: false,
      error: toolError,
    };
  }

  const output = definition.targetKind === "tool"
    ? (result as EvalToolAdapterResult).output
    : normalizeOutput(result as EvalAgentAdapterResult);
  const agentResult = definition.targetKind === "agent"
    ? result as EvalAgentAdapterResult
    : undefined;
  const record: EvalRecord = {
    id: `${example.id}:${repetition}`,
    evalId: definition.id,
    exampleId: example.id,
    repetition,
    input: example.input,
    ...(example.expectedOutcome ? { expectedOutcome: example.expectedOutcome } : {}),
    ...(result.outcome ? { outcome: result.outcome } : {}),
    ...(definition.targetKind === "tool" && toolInvoked
      ? { executionInput: toolInput === UNMAPPED_TOOL_INPUT ? example.input : toolInput }
      : {}),
    output,
    ...(Object.hasOwn(example, "reference") ? { reference: example.reference } : {}),
    metadata: example.metadata ?? {},
    ...(agentResult?.retrievedContext ? { retrievedContext: agentResult.retrievedContext } : {}),
    ...(agentResult?.citations ? { citations: agentResult.citations } : {}),
    trace: definition.targetKind === "tool"
      ? (toolInvoked
        ? normalizeToolTrace(
          definition,
          toolInput === UNMAPPED_TOOL_INPUT ? example.input : toolInput,
          result as EvalToolAdapterResult,
        )
        : normalizeTrace((result as EvalToolAdapterResult).trace))
      : normalizeTrace(result.trace),
    usage: normalizeUsage(result.usage),
    durationMs: result.durationMs ?? Date.now() - started,
    completed: result.completed ?? (result.outcome !== "error" && !result.error),
    ...(result.error ? { error: result.error } : {}),
  };

  deadline?.check();
  deadline?.onTargetFinished(record);

  // Once the record deadline passed, the record is already reported as timed
  // out. Stop before each grading stage so no evaluator starts new work.
  const stopIfTimedOut = (): void => {
    deadline?.check();
    if (signal?.aborted) throw signal.reason;
  };

  const metricResults = [];
  const evaluationErrors: string[] = [];
  const thrownMetrics: EvalMetricResult[] = [];
  for (const metric of definition.metrics) {
    stopIfTimedOut();
    try {
      const grade = normalizeMetricResult(
        metric,
        await metric.evaluate(record, signal ? { signal } : undefined),
      );
      const overrun = diagnosticOverrun(options, "Metric explanation", grade.explanation);
      if (overrun) {
        metricResults.push(metricEvaluationFailure(metric, overrun));
        evaluationErrors.push(overrun);
      } else {
        metricResults.push(grade);
      }
    } catch (error) {
      // A refused judge names its metric, so the run's error says which call to fix.
      throwIfModelAccessDenied(definition, error, `metric "${metric.name}"`);
      const message = `Metric evaluation failed: ${stringifyEvalError(error)}`;
      const explanation = diagnosticOverrun(options, "Metric error message", message) ?? message;
      const failure = metricEvaluationFailure(metric, explanation);
      metricResults.push(failure);
      thrownMetrics.push(failure);
      evaluationErrors.push(explanation);
    }
  }
  record.metrics = metricResults;

  const checks: EvalMetricResult[] = [];
  if (definition.check) {
    stopIfTimedOut();
    try {
      await definition.check(createEvalCheckContext({
        definition,
        example,
        repetition,
        record,
        checks,
        ...(signal ? { signal } : {}),
      }));
    } catch (error) {
      throwIfModelAccessDenied(definition, error, "check");
      // A check that throws on the output of a target that already failed is a
      // consequence of that failure, not a defect in the check. Say so, so the
      // report does not send the author to debug eval logic that is fine.
      const message = record.error
        ? `Eval check could not evaluate the failed target output: ${stringifyEvalError(error)}`
        : `Eval check failed: ${stringifyEvalError(error)}`;
      evaluationErrors.push(diagnosticOverrun(options, "Check error message", message) ?? message);
    }
  }
  record.checks = checks;

  if (evaluationErrors.length > 0) {
    delete record.outcome;
    const combined = [record.error, ...evaluationErrors].filter(Boolean).join("; ");
    const overrun = diagnosticOverrun(options, "Combined eval error", combined);
    record.error = overrun ?? combined;
    record.completed = false;
    // The thrown message can quote anything, but every export already carries it in `record.error`.
    if (overrun === undefined) thrownMetrics.forEach(allowReasonExport);
  }

  deadline?.check();
  return record;
}

function normalizeEvalRecordTimeoutMs(value: number | undefined): number {
  if (value === undefined) return 0;
  try {
    return normalizeTimerDurationMs(value, "Eval record timeout");
  } catch (error) {
    throw createEvalValidationError(error instanceof Error ? error.message : String(error));
  }
}

function formatRecordTimeout(ms: number): string {
  const seconds = ms / 1000;
  return `${Number.isInteger(seconds) ? seconds : Number(seconds.toFixed(3))}s`;
}

const TOOL_CLEANUP_GRACE_MS = 100;

// Reuse a worker only after its cancelled case has finished unwinding. The
// deadline bounds cleanup even if the tool ignores its signal indefinitely.
async function waitForToolCleanup(
  work: Promise<EvalRecord>,
  signal: AbortSignal,
): Promise<boolean> {
  const grace = Promise.withResolvers<boolean>();
  const timer = setTimeout(() => grace.resolve(false), TOOL_CLEANUP_GRACE_MS);
  try {
    const settled = work.then(() => true, () => true);
    return await awaitAbortable(Promise.race([settled, grace.promise]), signal);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Run one record against its deadline. The deadline covers the whole record,
 * target execution, metrics, and checks, and returns control even when the
 * work ignores the abort signal, so one stalled record cannot hold the run.
 */
async function runRecordWithinTimeout(
  definition: EvalDefinition,
  options: RecordOptions,
  example: Awaited<ReturnType<EvalDefinition["dataset"]["load"]>>[number],
  repetition: number,
  runId: string,
  timeoutMs: number,
  blocked: boolean,
): Promise<{ record: EvalRecord; timedOutWork?: Promise<EvalRecord> }> {
  if (timeoutMs === 0) {
    return {
      record: await runRecord(definition, options, example, repetition, runId, options.signal),
    };
  }

  const started = Date.now();
  const controller = new AbortController();
  // Set once the target finished, so a timeout during grading keeps its output,
  // trace, and usage instead of discarding them.
  let targetRecord: EvalRecord | undefined;
  // Set once a tool target was invoked, so a timeout still reports the mapped
  // input the tool actually received.
  let executionInput: { value: unknown } | undefined;
  const incomplete = (error: string, durationMs: number): EvalRecord => ({
    id: `${example.id}:${repetition}`,
    evalId: definition.id,
    exampleId: example.id,
    repetition,
    input: example.input,
    ...(example.expectedOutcome ? { expectedOutcome: example.expectedOutcome } : {}),
    output: undefined,
    ...(Object.hasOwn(example, "reference") ? { reference: example.reference } : {}),
    ...(executionInput ? { executionInput: executionInput.value } : {}),
    metadata: example.metadata ?? {},
    trace: normalizeTrace(),
    usage: {},
    durationMs,
    completed: false,
    error,
    metrics: [],
    checks: [],
  });
  if (blocked) {
    return {
      record: incomplete("Cannot start this case because timed-out work is still running.", 0),
    };
  }
  const now = performance.now.bind(performance);
  const expiresAt = now() + timeoutMs;
  const { promise: timedOut, resolve } = Promise.withResolvers<EvalRecord>();
  const expire = () => {
    if (controller.signal.aborted) return;
    const error = EVAL_RECORD_TIMEOUT.create({
      detail: `Eval "${definition.id}" case "${example.id}" did not finish within ${
        formatRecordTimeout(timeoutMs)
      }.`,
      context: { evalId: definition.id, exampleId: example.id, repetition, timeoutMs },
    });
    controller.abort(error);
    const timeoutMessage = error.detail ?? error.message;
    if (targetRecord) {
      const combined = [targetRecord.error, timeoutMessage].filter(Boolean).join("; ");
      resolve({
        // `durationMs` stays the target's own measure, as on a record that
        // finished grading. The whole-case wait is reported through progress.
        ...targetRecord,
        outcome: undefined,
        completed: false,
        // The trace retains the target error. Keep the deadline reason visible.
        error: diagnosticOverrun(options, "Combined eval error", combined)
          ? timeoutMessage
          : combined,
        // Grading never finished, so no metric or check result is reported.
        metrics: [],
        checks: [],
      });
      return;
    }
    resolve(incomplete(timeoutMessage, Date.now() - started));
  };
  const timer = setTimeout(expire, timeoutMs);
  const work = runRecord(
    definition,
    options,
    example,
    repetition,
    runId,
    options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal,
    {
      // Synchronous work and promise continuations can outrun the timer callback.
      check() {
        if (now() >= expiresAt) expire();
        controller.signal.throwIfAborted();
      },
      onTargetFinished(record) {
        targetRecord = { ...record };
      },
      onToolInvoked(input) {
        executionInput = { value: input };
      },
    },
  );
  try {
    const record = await Promise.race([timedOut, work]);
    return controller.signal.aborted ? { record, timedOutWork: work } : { record };
  } finally {
    clearTimeout(timer);
  }
}

function notifyEvalProgress(options: RunEvalOptions, event: EvalProgressEvent): void {
  if (!options.onProgress) return;
  try {
    // An async listener rejects after this frame returns, so contain that too:
    // an unhandled rejection can take the process down.
    void Promise.resolve(options.onProgress(event)).catch(() => {});
  } catch {
    // Progress is advisory: a failing listener must not change the eval result.
  }
}

/** Execute an eval locally with injected target adapters. */
export async function runEval(
  definition: EvalDefinition,
  options: RunEvalOptions,
): Promise<LocalEvalReport> {
  return executeEval(definition, options);
}

/** Keep unfinished cases within the hosted tool run's concurrency limit. */
export function runHostedEval(
  definition: EvalDefinition,
  options: RunEvalOptions,
  /** Sees each record as its case finishes. An error it throws ends the eval. */
  onRecord?: (record: EvalRecord) => void,
): Promise<LocalEvalReport> {
  return executeEval(definition, options, true, onRecord);
}

async function executeEval(
  definition: EvalDefinition,
  options: RunEvalOptions,
  hosted = false,
  onRecord?: (record: EvalRecord) => void,
): Promise<LocalEvalReport> {
  if (!isEvalDefinition(definition)) {
    throw createEvalValidationError("runEval requires a valid eval definition");
  }
  const concurrency = options.concurrency ?? 1;
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
    throw createEvalValidationError("Eval concurrency must be a positive safe integer");
  }
  const startedAt = options.now?.() ?? new Date();
  if (!(startedAt instanceof Date) || !Number.isFinite(startedAt.getTime())) {
    throw createEvalValidationError("Eval start time must be a valid Date");
  }
  const runId = options.runId === undefined
    ? createEvalRunId(startedAt)
    : normalizeEvalString(options.runId, "Eval run id");
  const baseDir = options.baseDir ?? cwd();
  throwIfEvalAborted(options.signal);
  const loadedExamples = await definition.dataset.load({
    baseDir,
    ...(options.readTextFile ? { readTextFile: options.readTextFile } : {}),
  });
  throwIfEvalAborted(options.signal);
  const examples = normalizeEvalExamples(
    loadedExamples,
    `dataset "${definition.dataset.path ?? definition.dataset.kind}"`,
  );
  const dataset = await createEvalDatasetMetadata(definition.dataset, examples);
  const recordTimeoutMs = normalizeEvalRecordTimeoutMs(options.recordTimeoutMs);
  const jobs: Array<{ example: (typeof examples)[number]; repetition: number }> = [];
  for (const example of examples) {
    for (let repetition = 1; repetition <= definition.repetitions; repetition += 1) {
      jobs.push({ example, repetition });
    }
  }
  const total = jobs.length;
  const records: EvalRecord[] = [];
  notifyEvalProgress(options, { type: "eval-started", evalId: definition.id, total });

  // Stop scheduling after a fatal error and propagate it to active adapters.
  // Workers settle before the caller can tear down extensions or finalize usage.
  const controller = new AbortController();
  const signal = options.signal
    ? AbortSignal.any([options.signal, controller.signal])
    : controller.signal;
  const recordOptions = {
    adapters: options.adapters,
    signal: concurrency === 1 ? options.signal : signal,
    hostedTool: hosted && definition.targetKind === "tool",
  };
  let nextIndex = 0;
  let failed = false;
  let failure: unknown;

  const runJob = async (index: number, blocked = false): Promise<boolean> => {
    const { example, repetition } = jobs[index]!;
    const progress = {
      evalId: definition.id,
      recordId: `${example.id}:${repetition}`,
      exampleId: example.id,
      repetition,
      index,
      total,
    };
    notifyEvalProgress(options, { type: "record-started", ...progress });
    throwIfEvalAborted(signal);
    // The record's own `durationMs` can come from the adapter, which measures
    // target execution alone. Progress reports the whole case, grading
    // included, because that is the wait a reader is watching.
    const startedAt = Date.now();
    const { record, timedOutWork } = await runRecordWithinTimeout(
      definition,
      recordOptions,
      example,
      repetition,
      runId,
      recordTimeoutMs,
      blocked,
    );
    throwIfEvalAborted(signal);
    onRecord?.(record);
    records[index] = record;
    notifyEvalProgress(options, {
      type: "record-finished",
      ...progress,
      // Progress consumers use completion as the case outcome, including grading.
      completed: evalRecordPassed(record),
      durationMs: Date.now() - startedAt,
    });
    if (
      recordOptions.hostedTool && timedOutWork !== undefined && nextIndex < total
    ) {
      return await waitForToolCleanup(timedOutWork, signal);
    }
    return true;
  };

  const worker = async (): Promise<void> => {
    try {
      while (!failed && nextIndex < total) {
        throwIfEvalAborted(signal);
        const reusable = await runJob(nextIndex++);
        if (!reusable) return;
      }
    } catch (error) {
      if (!failed) {
        failed = true;
        failure = error;
        controller.abort(error);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, total) }, worker));
  if (failed) throw failure;
  // A slow cleanup retires only its worker. Report blocked cases once all
  // workers have retired, without waiting again for each remaining example.
  while (nextIndex < total) {
    throwIfEvalAborted(signal);
    await runJob(nextIndex++, true);
  }
  throwIfEvalAborted(signal);

  const endedAt = options.now?.() ?? new Date();
  if (!(endedAt instanceof Date) || !Number.isFinite(endedAt.getTime())) {
    throw createEvalValidationError("Eval end time must be a valid Date");
  }
  const report = createEvalReport({
    definition,
    records,
    runId,
    startedAt,
    endedAt,
    dataset,
    metadata: options.metadata,
  });
  emitEvalRuntimeMetrics(report);
  const exports = await exportEvalReport(report, options.export);
  return exports === undefined ? report : { ...report, exports };
}
