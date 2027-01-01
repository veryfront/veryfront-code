/**
 * Eval report exporter extension contract.
 *
 * A single `EvalReportExporterRegistry` implementation lives in the contract
 * registry under {@link EvalReportExporterRegistryName}. Vendor extensions
 * resolve that registry during setup() and register one exporter each.
 *
 * @module extensions/eval/eval-report-exporter
 */

import type {
  EvalGateFailureSummary,
  EvalMetricResult,
  EvalRecord,
  EvalReport,
  EvalReportExportRedaction,
} from "#veryfront/eval/types.ts";
import {
  copyReasonExport,
  isReasonExportAllowed,
  reasonQuotesEvidence,
  reasonQuotesReference,
} from "#veryfront/eval/metric-reasons.ts";
import { assertRegistrationMethod, captureRegistrationId } from "../runtime-validation.ts";
import { describeThrownValue } from "../safe-value.ts";

/** Contract name used for `resolve()` / `provide()`. */
export const EvalReportExporterRegistryName = "EvalReportExporterRegistry" as const;

/** Value that can be returned synchronously or as a promise. */
type EvalReportExportMaybePromise<T> = T | Promise<T>;

/** Sentinel used when record payload fields are removed for external export. */
export const EvalReportRedactedValue = "[redacted]" as const;

/**
 * Redaction policy applied before reports leave the process.
 *
 * Re-exported from the eval core so the exporter contract and the eval report types share one
 * definition instead of two copies that can drift apart.
 */
export type { EvalReportExportRedaction };

/** Trace correlation fields that connect eval exports to runtime spans. */
export interface EvalReportExportTraceContext {
  traceId?: string;
  spanId?: string;
  parentSpanId?: string;
}

/** Context passed to eval report exporters. */
export interface EvalReportExportContext {
  projectId?: string;
  projectReference?: string;
  evalId?: string;
  sourcePath?: string;
  reportPath?: string;
  environment?: string;
  branch?: string;
  commitSha?: string;
  runUrl?: string;
  tags?: string[];
  metadata?: Record<string, unknown>;
  trace?: EvalReportExportTraceContext;
  redaction?: EvalReportExportRedaction;
}

/** Optional receipt returned by a vendor exporter. */
export interface EvalReportExportReceipt {
  externalRunId?: string;
  url?: string;
  metadata?: Record<string, unknown>;
}

/** Vendor or backend implementation that receives sanitized eval reports. */
export interface EvalReportExporter {
  /** Stable exporter id, for example `braintrust`, `langfuse`, or `langsmith`. */
  readonly id: string;
  export(
    report: EvalReport,
    context: EvalReportExportContext,
  ): EvalReportExportMaybePromise<EvalReportExportReceipt | void>;
}

/** Successful exporter result. */
export interface EvalReportExportSuccess {
  exporterId: string;
  ok: true;
  receipt?: EvalReportExportReceipt;
}

/** Failed exporter result. Failures are captured so later exporters still run. */
export interface EvalReportExportFailure {
  exporterId: string;
  ok: false;
  error: string;
}

/** Result for one exporter invocation. */
export type EvalReportExportResult =
  | EvalReportExportSuccess
  | EvalReportExportFailure;

/** Registry contract. Single impl created at bootstrap. */
export interface EvalReportExporterRegistry {
  register(exporter: EvalReportExporter): void;
  unregister(id: string): void;
  get(id: string): EvalReportExporter | undefined;
  require(id: string): EvalReportExporter;
  list(): EvalReportExporter[];
  has(id: string): boolean;
  export(
    report: EvalReport,
    context?: EvalReportExportContext,
  ): Promise<EvalReportExportResult[]>;
}

function filterMetadata(
  metadata: Record<string, unknown>,
  allowlist: string[] | undefined,
): Record<string, unknown> {
  if (!allowlist || allowlist.length === 0) return {};
  const allowed = new Set(allowlist);
  return Object.fromEntries(
    Object.entries(metadata).filter(([key]) => allowed.has(key)),
  );
}

function redactRecord(
  record: EvalRecord,
  redaction: EvalReportExportRedaction,
): EvalRecord {
  const redacted: EvalRecord = {
    ...record,
    input: redaction.includeInputs ? record.input : EvalReportRedactedValue,
    ...(Object.hasOwn(record, "executionInput")
      ? {
        executionInput: redaction.includeInputs ? record.executionInput : EvalReportRedactedValue,
      }
      : {}),
    output: redaction.includeOutputs ? record.output : EvalReportRedactedValue,
    metadata: filterMetadata(record.metadata, redaction.metadataAllowlist),
    trace: redaction.includeTraces ? record.trace : { events: [], toolCalls: [] },
    ...(record.metrics ? { metrics: redactMetricResults(record.metrics, redaction) } : {}),
    ...(record.checks ? { checks: redactMetricResults(record.checks, redaction) } : {}),
  };

  if (Object.hasOwn(record, "reference")) {
    redacted.reference = redaction.includeReferences ? record.reference : EvalReportRedactedValue;
  }
  if (Object.hasOwn(record, "retrievedContext")) {
    redacted.retrievedContext = redaction.includeRetrievedContext ? record.retrievedContext : [];
  }
  if (Object.hasOwn(record, "citations")) {
    redacted.citations = redaction.includeCitations ? record.citations : [];
  }

  return redacted;
}

/**
 * A built-in check's failure reason can quote expected text, references, or source names. That is
 * the same class of detail as `evidence`, so allowing explanations alone does not export it. A
 * reason that quotes the case's reference also needs `includeReferences`. A reason that is known to
 * show nothing more than the rest of the export needs neither.
 */
function keepsExplanation(
  result: EvalMetricResult | EvalGateFailureSummary,
  failed: boolean,
  redaction: EvalReportExportRedaction,
): boolean {
  if (!redaction.includeMetricExplanations) return false;
  if (!failed || isReasonExportAllowed(result)) return true;
  if (reasonQuotesReference(result) && !redaction.includeReferences) return false;
  return redaction.includeMetricEvidence === true || !reasonQuotesEvidence(result);
}

function redactMetricResults(
  results: EvalMetricResult[],
  redaction: EvalReportExportRedaction,
): EvalMetricResult[] {
  return results.map((result) => {
    const redacted: EvalMetricResult = { ...result };
    if (!keepsExplanation(result, result.pass === false, redaction)) {
      delete redacted.explanation;
    }
    if (!redaction.includeMetricEvidence) {
      delete redacted.evidence;
      // The label spells out the metric's configured parameter: the asserted tool name, expected
      // text, or regex. That is the same class of detail as `evidence`, so it leaves on the same
      // terms. CLI output is unaffected; this boundary only governs what reaches an exporter.
      delete redacted.label;
    }
    return redacted;
  });
}

function redactGateFailures(
  gateFailures: EvalGateFailureSummary[],
  redaction: EvalReportExportRedaction,
): EvalGateFailureSummary[] {
  return gateFailures.map((failure) => {
    const redacted: EvalGateFailureSummary = { ...failure };
    if (!keepsExplanation(failure, true, redaction)) {
      delete redacted.explanation;
    }
    if (!redaction.includeMetricEvidence) {
      delete redacted.evidence;
      delete redacted.label;
    }
    return redacted;
  });
}

function redactSummary(
  summary: EvalReport["summary"],
  redaction: EvalReportExportRedaction,
): EvalReport["summary"] {
  const redacted: EvalReport["summary"] = { ...summary };
  if (!redaction.includeMetricEvidence) {
    redacted.metrics = summary.metrics.map((metric) => {
      const redactedMetric = { ...metric };
      delete redactedMetric.label;
      return redactedMetric;
    });
  }
  // Every gate failure copies the blocking result's explanation and evidence verbatim, so citation
  // labels and retrieved-source labels reach the summary too. They leave on the same terms as the
  // record-level metric they came from.
  if (summary.gateFailures) {
    redacted.gateFailures = redactGateFailures(summary.gateFailures, redaction);
  }
  return redacted;
}

function cloneRedaction(
  redaction: EvalReportExportRedaction | undefined,
): EvalReportExportRedaction | undefined {
  if (!redaction) return undefined;
  return {
    ...redaction,
    ...(redaction.metadataAllowlist ? { metadataAllowlist: [...redaction.metadataAllowlist] } : {}),
  };
}

function redactDatasetMetadata(
  dataset: NonNullable<EvalReport["dataset"]>,
  redaction: EvalReportExportRedaction,
): NonNullable<EvalReport["dataset"]> {
  const redactedDataset = { ...dataset };
  if (!redaction.includeDatasetPath) delete redactedDataset.path;
  if (!redaction.includeDatasetHash) delete redactedDataset.hash;
  return redactedDataset;
}

function redactEvalReportExportContext(
  context: EvalReportExportContext,
  redaction: EvalReportExportRedaction,
): EvalReportExportContext {
  const exportContext: EvalReportExportContext = {
    ...context,
    ...(context.tags ? { tags: [...context.tags] } : {}),
    ...(context.trace ? { trace: { ...context.trace } } : {}),
    ...(context.metadata
      ? { metadata: filterMetadata(context.metadata, redaction.metadataAllowlist) }
      : {}),
  };
  const redactionCopy = cloneRedaction(redaction);
  if (context.redaction && redactionCopy) {
    exportContext.redaction = redactionCopy;
  } else {
    delete exportContext.redaction;
  }
  return exportContext;
}

function copyReasonExports(
  sources: Array<EvalMetricResult | EvalGateFailureSummary> = [],
  copies: Array<EvalMetricResult | EvalGateFailureSummary> = [],
): void {
  sources.forEach((source, index) => {
    const copy = copies[index];
    if (copy) copyReasonExport(source, copy);
  });
}

/** Clone a report. `structuredClone` makes new results, so carry over what their reasons allow. */
function cloneReport(report: EvalReport): EvalReport {
  const cloned = structuredClone(report) as EvalReport;
  copyReasonExports(report.summary.gateFailures, cloned.summary.gateFailures);
  report.records.forEach((record, index) => {
    copyReasonExports(record.metrics, cloned.records[index]?.metrics);
    copyReasonExports(record.checks, cloned.records[index]?.checks);
  });
  return cloned;
}

/** Create an eval report copy with external-export redaction applied. */
export function redactEvalReportForExport(
  report: EvalReport,
  redaction: EvalReportExportRedaction = {},
): EvalReport {
  const cloned = cloneReport(report);
  return {
    ...cloned,
    ...(cloned.dataset ? { dataset: redactDatasetMetadata(cloned.dataset, redaction) } : {}),
    summary: redactSummary(cloned.summary, redaction),
    records: cloned.records.map((record) => redactRecord(record, redaction)),
  };
}

class EvalReportExporterRegistryImpl implements EvalReportExporterRegistry {
  private readonly exporters = new Map<string, EvalReportExporter>();

  register(exporter: EvalReportExporter): void {
    const exporterId = captureRegistrationId(exporter, "EvalReportExporter");
    assertRegistrationMethod(exporter, "EvalReportExporter", "export");
    if (this.exporters.has(exporterId)) {
      return;
    }
    this.exporters.set(exporterId, exporter);
  }

  unregister(id: string): void {
    this.exporters.delete(id);
  }

  get(id: string): EvalReportExporter | undefined {
    return this.exporters.get(id);
  }

  require(id: string): EvalReportExporter {
    const exporter = this.exporters.get(id);
    if (exporter) return exporter;
    const known = [...this.exporters.keys()].join(", ") || "(none)";
    throw new Error(
      `No EvalReportExporter registered for "${id}". Known exporters: ${known}.`,
    );
  }

  has(id: string): boolean {
    return this.exporters.has(id);
  }

  list(): EvalReportExporter[] {
    return [...this.exporters.values()];
  }

  async export(
    report: EvalReport,
    context: EvalReportExportContext = {},
  ): Promise<EvalReportExportResult[]> {
    const results: EvalReportExportResult[] = [];
    const redaction = cloneRedaction(context.redaction) ?? {};
    const exporters = [...this.exporters.entries()];

    for (const [exporterId, exporter] of exporters) {
      try {
        const sanitizedReport = redactEvalReportForExport(report, redaction);
        const exportContext = redactEvalReportExportContext(context, redaction);
        const receipt = await exporter.export(sanitizedReport, exportContext);
        const result: EvalReportExportSuccess = { exporterId, ok: true };
        if (receipt !== undefined) result.receipt = receipt;
        results.push(result);
      } catch (error) {
        results.push({
          exporterId,
          ok: false,
          error: describeThrownValue(error),
        });
      }
    }

    return results;
  }
}

/** Create an eval report exporter registry. */
export function createEvalReportExporterRegistry(): EvalReportExporterRegistry {
  return new EvalReportExporterRegistryImpl();
}
