/**
 * Types for Veryfront eval definitions, datasets, metrics, and reports.
 *
 * @module eval
 */

import type { ToolSet } from "#veryfront/tool";
import type { Schema } from "#veryfront/extensions/schema/index.ts";

/** Primitive kind an eval can execute. */
export type EvalTargetKind = "agent" | "tool" | "dataset";

/** How a metric result affects the final eval result. */
export type EvalSeverity = "gate" | "soft" | "budget";

/** Metric family used for grouping report summaries. */
export type EvalMetricFamily = "answer" | "agent" | "ops" | "judge" | "knowledge" | "check";

/** Numeric threshold attached to score-based metrics. */
export type EvalMetricThreshold = {
  min?: number;
  max?: number;
};

/** Value that can be returned synchronously or as a promise. */
export type EvalMaybePromise<T> = T | Promise<T>;

/**
 * Redaction policy applied before reports leave the process.
 *
 * This is the single definition of the policy; `veryfront/extensions/eval` re-exports it so the
 * exporter contract and the eval core cannot drift apart.
 */
export interface EvalReportExportRedaction {
  /** Include dataset input payloads. Defaults to false. */
  includeInputs?: boolean;
  /** Include target output payloads. Defaults to false. */
  includeOutputs?: boolean;
  /** Include reference answer payloads. Defaults to false. */
  includeReferences?: boolean;
  /** Include trace events and tool-call metadata. Defaults to false. */
  includeTraces?: boolean;
  /** Include retrieved RAG context passages. Defaults to false. */
  includeRetrievedContext?: boolean;
  /** Include answer citation payloads. Defaults to false. */
  includeCitations?: boolean;
  /**
   * Include metric/check explanations. Defaults to false. Applies to record results and to the
   * summary gate failures that copy them. A built-in check's reason that can quote expected values
   * or names also requires `includeMetricEvidence`, and `includeReferences` when it can quote the
   * reference.
   */
  includeMetricExplanations?: boolean;
  /**
   * Include metric/check evidence payloads. Defaults to false. Applies to record results and to the
   * summary gate failures that copy them. Metric labels restate the same configured parameters, so
   * they follow this setting on record metrics, summary metrics, and summary gate failures.
   */
  includeMetricEvidence?: boolean;
  /** Include dataset source paths. Defaults to false. */
  includeDatasetPath?: boolean;
  /**
   * Include the deterministic dataset content hash. Defaults to false. The hash is computed
   * over every example's id, input, expectedOutcome (when declared), reference, metadata, and
   * environmentContext (when declared) without a salt. It identifies dataset content across
   * projects and runs and can be brute-forced for low-entropy datasets.
   */
  includeDatasetHash?: boolean;
  /** Record and export context metadata keys that can be exported. Defaults to none. */
  metadataAllowlist?: string[];
}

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
  readonly id: string;
  export(
    report: EvalReport,
    context: EvalReportExportContext,
  ): EvalMaybePromise<EvalReportExportReceipt | void>;
}

/** Successful exporter result. */
export interface EvalReportExportSuccess {
  exporterId: string;
  ok: true;
  receipt?: EvalReportExportReceipt;
}

/** Failed exporter result. */
export interface EvalReportExportFailure {
  exporterId: string;
  ok: false;
  error: string;
}

/** Result for one exporter invocation. */
export type EvalReportExportResult = EvalReportExportSuccess | EvalReportExportFailure;

/** Registry contract for eval report exporters. */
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

/** Normalized dataset example used by eval runners and reports. */
export interface EvalExample {
  /** Expected target outcome. Defaults to success. */
  expectedOutcome?: "success" | "error";
  id: string;
  input: unknown;
  reference?: unknown;
  metadata?: Record<string, unknown>;
  /**
   * Host facts sent to an agent target as `<environment_context>`, the way Studio sends them.
   * Replaces the eval's and the agent's own `environmentContext` for this example.
   */
  environmentContext?: string;
}

/** Dataset example shape accepted by eval definitions. */
export type EvalExampleInput = {
  /** Expected target outcome. Defaults to success. */
  expectedOutcome?: "success" | "error";
  id: string;
  input: unknown;
  reference?: unknown;
  metadata?: Record<string, unknown>;
  /**
   * Host facts sent to an agent target as `<environment_context>`, the way Studio sends them.
   * Replaces the eval's and the agent's own `environmentContext` for this example.
   */
  environmentContext?: string;
};

/** Context passed to dataset loaders. */
export interface EvalDatasetLoadContext {
  baseDir: string;
  /** Reads a project file by its relative path; without it, files are read from disk under `baseDir`. */
  readTextFile?: (path: string) => Promise<string>;
}

/** Dataset loader used by an eval definition. */
export interface EvalDataset {
  kind: "inline" | "json" | "jsonl";
  path?: string;
  examples?: EvalExample[];
  load(context: EvalDatasetLoadContext): Promise<EvalExample[]>;
}

/** Source and completeness of cost data captured for eval usage. */
export type EvalUsageCostSource = "gateway" | "missing" | "partial";

/** Completeness of provider usage capture for eval usage. */
export type EvalUsageCaptureStatus = "complete" | "partial" | "missing";

/** Billing boundary for gateway-backed eval usage. */
export type EvalUsageBillingMode = "direct" | "deferred";

/** Token and cost usage captured for one eval record. */
export interface EvalUsage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  billableInputTokens?: number;
  billableOutputTokens?: number;
  cachedInputTokens?: number;
  cacheCreationInputTokens?: number;
  cacheCreation1hInputTokens?: number;
  cacheReadInputTokens?: number;
  reasoningTokens?: number;
  /** Legacy USD cost total retained for adapter compatibility. */
  costUsd?: number;
  /** Internal provider cost for input in USD. */
  providerInputCostUsd?: number;
  /** Internal provider cost for output in USD. */
  providerOutputCostUsd?: number;
  /** Internal provider cost in USD. */
  providerCostUsd?: number;
  /** @deprecated Eval records omit this charge. Use costCredits. */
  veryfrontInputChargeUsd?: number;
  /** @deprecated Eval records omit this charge. Use costCredits. */
  veryfrontOutputChargeUsd?: number;
  /** @deprecated Eval records omit this charge. Use costCredits. */
  veryfrontChargeUsd?: number;
  /** @deprecated Eval records omit this charge. Use costCredits. */
  veryfrontBilledUsd?: number;
  costCredits?: number;
  costSource?: EvalUsageCostSource;
  billingMode?: EvalUsageBillingMode;
  usageCaptureStatus?: EvalUsageCaptureStatus;
}

/** Normalized status for a tool call captured during an eval record. */
export type EvalToolCallStatus = "ok" | "error" | "skipped" | "denied";

/** How expected tool input is compared to the captured tool input. */
export type EvalToolInputMatchMode = "exact" | "partial";

/** Options for matching a required tool call. */
export interface EvalToolCallMatchOptions {
  input?: unknown;
  match?: EvalToolInputMatchMode;
}

/** Options for checking how often a tool was called. */
export interface EvalToolCallCountOptions {
  exact?: number;
  min?: number;
  max?: number;
}

/** Expected knowledge source or passage for retrieval-quality metrics. */
export type EvalKnowledgeExpectedSource = string | {
  path?: string;
  source?: string;
  id?: string;
  title?: string;
  documentCode?: string;
  document_code?: string;
  contentMatch?: string;
  verificationQuote?: string;
  content?: string;
  text?: string;
};

/** Options shared by knowledge retrieval metrics. */
export interface EvalKnowledgeRetrievalMetricOptions {
  expected?: EvalKnowledgeExpectedSource[];
  expectedFrom?: string;
  k: number;
  tool?: string;
}

/** Options for mean reciprocal rank over retrieved knowledge. */
export interface EvalKnowledgeMrrMetricOptions {
  expected?: EvalKnowledgeExpectedSource[];
  expectedFrom?: string;
  k?: number;
  tool?: string;
}

/** Options for citation precision and recall over retrieved knowledge. */
export interface EvalKnowledgeCitationMetricOptions {
  expected?: EvalKnowledgeExpectedSource[];
  expectedFrom?: string;
  k?: number;
  tool?: string;
  citationsFrom?: string;
}

/** Options for judge-backed answer grounding checks. */
export interface EvalAnswerGroundednessMetricOptions {
  tool?: string;
  rubric?: string;
  judge?: (input: {
    rubric: string;
    input: unknown;
    output: Record<string, unknown>;
    reference?: unknown;
    metadata: Record<string, unknown>;
    evidence: string[];
    sources: string[];
    /** Aborts when the eval record exceeds its time limit. */
    signal?: AbortSignal;
  }) => EvalMaybePromise<{ score: number; pass?: boolean; explanation?: string }>;
}

/** Retrieved context item captured for deterministic RAG metrics. */
export interface EvalRetrievedContext {
  /** Stable source id, path, URL, or document key for this retrieved item. */
  source: string;
  /** Optional retrieved passage text used by groundedness and content matching. */
  content?: string;
  /** Optional display title for the source. */
  title?: string;
  /** Optional adapter-specific metadata. */
  metadata?: Record<string, unknown>;
}

/** Citation emitted by an answer and matched against retrieved or expected sources. */
export interface EvalCitation {
  /** Stable source id, path, URL, or document key being cited. */
  source: string;
  /** Optional answer citation marker or label, such as "[1]". */
  text?: string;
  /** Optional quoted passage attached to the citation. */
  quote?: string;
  /** Optional adapter-specific metadata. */
  metadata?: Record<string, unknown>;
}

/** Tool call metadata captured during one eval record. */
export interface EvalToolCall {
  id?: string;
  name: string;
  status?: EvalToolCallStatus;
  input?: unknown;
  output?: unknown;
  error?: string;
  metadata?: Record<string, unknown>;
}

/** Trace metadata captured for one eval record. */
export interface EvalTrace {
  events: unknown[];
  toolCalls: EvalToolCall[];
}

/** One executed example and repetition inside an eval report. */
export interface EvalRecord {
  /** Expected target outcome. Defaults to success. */
  expectedOutcome?: "success" | "error";
  /** Confirmed terminal target error, distinct from execution or grading failures. */
  outcome?: "error";
  id: string;
  evalId: string;
  exampleId: string;
  repetition: number;
  input: unknown;
  executionInput?: unknown;
  output: unknown;
  reference?: unknown;
  metadata: Record<string, unknown>;
  retrievedContext?: EvalRetrievedContext[];
  citations?: EvalCitation[];
  trace: EvalTrace;
  usage: EvalUsage;
  durationMs: number;
  completed: boolean;
  error?: string;
  metrics?: EvalMetricResult[];
  checks?: EvalMetricResult[];
}

/** Result emitted by a metric or check assertion. */
export interface EvalMetricResult {
  name: string;
  family: EvalMetricFamily;
  severity: EvalSeverity;
  score?: number;
  pass?: boolean;
  skipped?: boolean;
  label?: string;
  explanation?: string;
  evidence?: Record<string, unknown>;
}

/** Optional runtime context passed to metric evaluators. */
export interface EvalMetricContext {
  now?: () => Date;
  /** Aborts when the record exceeds `RunEvalOptions.recordTimeoutMs`. */
  signal?: AbortSignal;
}

/** Metric contract used by eval definitions. */
export interface EvalMetric {
  name: string;
  family: EvalMetricFamily;
  severity: EvalSeverity;
  threshold?: EvalMetricThreshold;
  config?: Record<string, unknown>;
  evaluate(record: EvalRecord, context?: EvalMetricContext): EvalMaybePromise<EvalMetricResult>;
  gate(threshold?: EvalMetricThreshold): EvalMetric;
  soft(threshold?: EvalMetricThreshold): EvalMetric;
  budget(threshold?: EvalMetricThreshold): EvalMetric;
}

/** Fluent severity helpers for `check` expectations. */
export interface EvalExpectation {
  gate(threshold?: EvalMetricThreshold): EvalMetricResult;
  soft(threshold?: EvalMetricThreshold): EvalMetricResult;
  budget(threshold?: EvalMetricThreshold): EvalMetricResult;
}

/** Built-in expectation helpers available inside `check`. */
export interface EvalExpect {
  completed(): EvalExpectation;
  outputContains(text: string): EvalExpectation;
  noFailedTools(): EvalExpectation;
  calledTool(name: string, options?: EvalToolCallMatchOptions): EvalExpectation;
  notCalledTool(name: string): EvalExpectation;
  toolCallCount(name: string, options: EvalToolCallCountOptions): EvalExpectation;
}

/** Context passed to an eval definition's `check` callback. */
export interface EvalCheckContext {
  definition: EvalDefinition;
  example: EvalExample;
  repetition: number;
  record: EvalRecord;
  expect: EvalExpect;
  /** Aborts when the record exceeds `RunEvalOptions.recordTimeoutMs`. */
  signal?: AbortSignal;
}

/** Context passed to an agent eval mock tool resolver. */
export interface EvalMockToolsResolverContext {
  /** Local runtime identity shared with the agent for this case. */
  runId?: string;
  definition: EvalDefinition;
  example: EvalExample;
  repetition: number;
  /** Aborts when the record exceeds `RunEvalOptions.recordTimeoutMs`. */
  signal?: AbortSignal;
}

/** Request-scoped mock tool resolver for local `evalAgent` execution. */
export type EvalMockToolsResolver = (
  context: EvalMockToolsResolverContext,
) => EvalMaybePromise<ToolSet>;

/** Static or request-scoped mock tools for local `evalAgent` execution. */
export type EvalMockTools = ToolSet | EvalMockToolsResolver;

/** Source location for a discovered eval definition. */
export interface EvalSource {
  filePath: string;
  exportName: string;
}

/** First-class eval definition discovered from project source. */
export interface EvalDefinition {
  kind: "eval";
  targetKind: EvalTargetKind;
  id: string;
  name: string;
  description?: string;
  target: string;
  dataset: EvalDataset;
  metrics: EvalMetric[];
  repetitions: number;
  tags: string[];
  metadata: Record<string, unknown>;
  /** Optional run input contract, enforced before this eval executes. */
  inputSchema?: Schema<unknown> | Record<string, unknown>;
  source?: EvalSource;
  input?: (
    example: EvalExample,
    context?: EvalToolInputContext,
  ) => EvalMaybePromise<unknown>;
  mockTools?: EvalMockTools;
  /** Host facts sent to an agent target as `<environment_context>`. */
  environmentContext?: string;
  check?: (context: EvalCheckContext) => EvalMaybePromise<void>;
}

/** Input accepted by `evalAgent`. */
export interface EvalAgentInput {
  id?: string;
  name?: string;
  description?: string;
  target: string;
  dataset: EvalDataset | EvalExampleInput[];
  metrics?: EvalMetric[];
  repetitions?: number;
  tags?: string[];
  metadata?: Record<string, unknown>;
  /** Optional run input contract, enforced before this eval executes. */
  inputSchema?: Schema<unknown> | Record<string, unknown>;
  mockTools?: EvalMockTools;
  /**
   * Host facts sent to the agent as `<environment_context>` for every example, the way Studio
   * sends them. Replaces the agent's own `environmentContext`; an example's value replaces this.
   */
  environmentContext?: string;
  check?: (context: EvalCheckContext) => EvalMaybePromise<void>;
}

/**
 * Input accepted by `evalDataset`. Dataset evals grade each stored example
 * value directly, so they have no execution target; the report identity is
 * the stable `id`.
 */
export interface EvalDatasetInput {
  id: string;
  name?: string;
  description?: string;
  dataset: EvalDataset | EvalExampleInput[];
  metrics?: EvalMetric[];
  repetitions?: number;
  tags?: string[];
  metadata?: Record<string, unknown>;
  check?: (context: EvalCheckContext) => EvalMaybePromise<void>;
}

/** Input accepted by `evalTool`. */
export interface EvalToolInput {
  id?: string;
  name?: string;
  description?: string;
  target: string;
  dataset: EvalDataset | EvalExampleInput[];
  /**
   * Optional mapper from dataset example to tool input. When omitted, the
   * dataset example's `input` value is passed to the tool adapter unchanged.
   */
  input?: (
    example: EvalExample,
    context?: EvalToolInputContext,
  ) => EvalMaybePromise<unknown>;
  metrics?: EvalMetric[];
  repetitions?: number;
  tags?: string[];
  metadata?: Record<string, unknown>;
  check?: (context: EvalCheckContext) => EvalMaybePromise<void>;
}

/** Context passed to an agent adapter when `runEval` executes an example. */
export interface EvalAgentAdapterContext {
  definition: EvalDefinition;
  example: EvalExample;
  repetition: number;
  /** Aborts when the record exceeds `RunEvalOptions.recordTimeoutMs`. */
  signal?: AbortSignal;
}

/** Agent adapter result normalized into an eval record. */
export interface EvalAgentAdapterResult {
  /** Set only for a confirmed terminal target error, never a transport failure. */
  outcome?: "error";
  text?: string;
  json?: unknown;
  output?: unknown;
  retrievedContext?: EvalRetrievedContext[];
  citations?: EvalCitation[];
  trace?: Partial<EvalTrace>;
  usage?: EvalUsage;
  durationMs?: number;
  completed?: boolean;
  error?: string;
}

/** Adapter used by `runEval` to execute V1 agent targets. */
export type EvalAgentAdapter = (
  context: EvalAgentAdapterContext,
) => EvalMaybePromise<string | EvalAgentAdapterResult>;

/** Context passed to an `evalTool` input mapper. */
export interface EvalToolInputContext {
  /** Aborts when the record exceeds `RunEvalOptions.recordTimeoutMs`. */
  signal?: AbortSignal;
}

/** Context passed to a tool adapter when `runEval` executes an example. */
export interface EvalToolAdapterContext {
  definition: EvalDefinition;
  example: EvalExample;
  repetition: number;
  runId: string;
  input: unknown;
  /** Aborts when the record exceeds `RunEvalOptions.recordTimeoutMs`. */
  signal?: AbortSignal;
}

/** Tool adapter result normalized into an eval record. */
export interface EvalToolAdapterResult {
  /** Set only for a confirmed terminal target error, never a transport failure. */
  outcome?: "error";
  output: unknown;
  toolCallId?: string;
  trace?: Partial<EvalTrace>;
  usage?: EvalUsage;
  durationMs?: number;
  completed?: boolean;
  error?: string;
}

/** Adapter used by `runEval` to execute tool targets. */
export type EvalToolAdapter = (
  context: EvalToolAdapterContext,
) => EvalMaybePromise<EvalToolAdapterResult>;

/**
 * Progress notification emitted by `runEval` while it executes records.
 *
 * `index` is the zero-based position of the record in execution order, and
 * `total` is the number of records the run executes (examples times
 * repetitions).
 */
export type EvalProgressEvent =
  | {
    type: "eval-started";
    evalId: string;
    total: number;
  }
  | {
    type: "record-started";
    evalId: string;
    recordId: string;
    exampleId: string;
    repetition: number;
    index: number;
    total: number;
  }
  | {
    type: "record-finished";
    evalId: string;
    recordId: string;
    exampleId: string;
    repetition: number;
    index: number;
    total: number;
    completed: boolean;
    durationMs: number;
  };

/** Options for running an eval locally. */
export interface RunEvalOptions {
  adapters: {
    agent?: EvalAgentAdapter;
    tool?: EvalToolAdapter;
  };
  baseDir?: string;
  /** Reads project files such as JSON and JSONL datasets; see {@link EvalDatasetLoadContext}. */
  readTextFile?: (path: string) => Promise<string>;
  runId?: string;
  now?: () => Date;
  export?: EvalReportExportConfig;
  metadata?: EvalReportMetadata;
  /**
   * Most milliseconds one record may take, covering target execution,
   * metrics, and checks. A record past the limit fails with the
   * `eval-record-timeout` error, its adapter `signal` aborts, and the run moves
   * on without waiting for it. Omit or pass 0 for no limit.
   */
  recordTimeoutMs?: number;
  /** Most records executing at once, including grading. Positive safe integer; defaults to 1. */
  concurrency?: number;
  /** Stops remaining cases and propagates cancellation to all active cases. */
  signal?: AbortSignal;
  /**
   * Receives progress while records run. With concurrency above 1, completion
   * events can arrive out of dataset order; reports retain dataset order.
   * A listener that throws, or whose promise rejects, does not affect the run.
   */
  onProgress?: (event: EvalProgressEvent) => void | Promise<void>;
}

/** Export configuration for a completed eval report. */
export interface EvalReportExportConfig {
  registry?: EvalReportExporterRegistry;
  exporterIds?: string[];
  /** Make failed or missing selected exports a CLI quality-gate failure. */
  required?: boolean;
  context?: EvalReportExportContext;
}

/** Aggregate pass/fail summary for one metric. */
export interface EvalMetricSummary {
  name: string;
  family: EvalMetricFamily;
  severity: EvalSeverity;
  passed: number;
  failed: number;
  skipped: number;
  passRate: number;
  /**
   * Human-readable phrasing of the assertion, including its parameters. Absent when the metric had
   * no known phrasing, or when results sharing this summary disagreed on it.
   */
  label?: string;
}

/** Duration aggregate for an eval report. */
export interface EvalDurationSummary {
  totalMs: number;
  minMs: number;
  maxMs: number;
  meanMs: number;
  p50Ms: number;
  p95Ms: number;
}

/** Usage totals for an eval report. */
export interface EvalUsageSummary {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  billableInputTokens?: number;
  billableOutputTokens?: number;
  cachedInputTokens?: number;
  cacheCreationInputTokens?: number;
  cacheCreation1hInputTokens?: number;
  cacheReadInputTokens?: number;
  reasoningTokens?: number;
  /** Legacy USD cost total retained for adapter compatibility. */
  costUsd?: number;
  /** Internal provider cost for input in USD. */
  providerInputCostUsd?: number;
  /** Internal provider cost for output in USD. */
  providerOutputCostUsd?: number;
  /** Internal provider cost in USD. */
  providerCostUsd?: number;
  /** @deprecated Eval records omit this charge. Use costCredits. */
  veryfrontInputChargeUsd?: number;
  /** @deprecated Eval records omit this charge. Use costCredits. */
  veryfrontOutputChargeUsd?: number;
  /** @deprecated Eval records omit this charge. Use costCredits. */
  veryfrontChargeUsd?: number;
  /** @deprecated Eval records omit this charge. Use costCredits. */
  veryfrontBilledUsd?: number;
  costCredits?: number;
  costSource?: EvalUsageCostSource;
  billingMode?: EvalUsageBillingMode;
  usageCaptureStatus?: EvalUsageCaptureStatus;
}

/** Blocking failure included in a report summary. */
export interface EvalGateFailureSummary {
  recordId: string;
  exampleId: string;
  repetition: number;
  name: string;
  family: EvalMetricFamily;
  severity: "gate" | "budget";
  /** The check in plain words, from the failed result. */
  label?: string;
  /** Why the check failed, from the failed result. */
  explanation?: string;
  evidence?: Record<string, unknown>;
}

/** Per-example failure aggregate included in a report summary. */
export interface EvalFailedExampleSummary {
  exampleId: string;
  records: number;
  passed: number;
  failed: number;
  passRate: number;
  flaky: boolean;
}

/** Flake classification for repeated eval examples. */
export interface EvalFlakeSummary {
  examples: number;
  stablePassed: number;
  stableFailed: number;
  flaky: number;
}

/** Per-metric delta between a current eval report and a baseline report. */
export interface EvalMetricDeltaSummary {
  name: string;
  family: EvalMetricFamily;
  severity: EvalSeverity;
  baselinePassRate: number | null;
  currentPassRate: number | null;
  passRateDelta: number | null;
  baselineFailed: number | null;
  currentFailed: number | null;
  failedDelta: number | null;
  regressed: boolean;
}

/** Numeric budget delta between a current eval report and a baseline report. */
export interface EvalBudgetDeltaSummary {
  name: string;
  family: "usage" | "latency";
  baselineValue: number;
  currentValue: number;
  delta: number;
  percentDelta: number | null;
  threshold: number | null;
  regressed: boolean;
}

/** Regression policy for comparing a current eval report to a saved baseline. */
export interface EvalReportComparisonPolicy {
  passRateDropThreshold?: number;
  metricPassRateDropThreshold?: number;
  failedDeltaThreshold?: number;
  usageIncreaseThreshold?: number;
  latencyIncreaseThreshold?: number;
}

/** Baseline comparison for a current eval report. */
export interface EvalReportComparison {
  kind: "eval-report-comparison";
  currentRunId: string;
  baselineRunId: string;
  passRateDelta: number;
  passedDelta: number;
  failedDelta: number;
  metricDeltas: EvalMetricDeltaSummary[];
  budgetDeltas: EvalBudgetDeltaSummary[];
  newFailedExamples: string[];
  fixedExamples: string[];
  regressed: boolean;
}

/** Runtime and source identity attached to an eval report. */
export interface EvalRunProvenance {
  kind: "eval-run-provenance";
  environment: "local" | "cloud" | "ci" | "unknown";
  source: {
    kind: "git" | "release" | "deployment" | "preview" | "workspace" | "unknown";
    id?: string;
  };
  frameworkVersion?: string;
  git?: {
    sha?: string;
    branch?: string;
    dirty?: boolean;
    dirtyHash?: string;
  };
  cloud?: {
    projectId?: string;
    projectSlug?: string;
    releaseId?: string;
    deploymentId?: string;
    branchId?: string;
    branchRef?: string;
    environment?: string;
  };
}

/** Additional report metadata that should not affect pass/fail semantics. */
export interface EvalReportMetadata {
  model?: string;
  provenance?: EvalRunProvenance;
}

/** Stable dataset identity attached to new eval reports when examples are available. */
export interface EvalReportDatasetMetadata {
  kind: EvalDataset["kind"];
  path?: string;
  examples: number;
  /**
   * Deterministic dataset content hash. Sanitized exporter copies can omit it
   * unless redaction explicitly includes it.
   */
  hash?: string;
}

/** Eval report returned by local execution, with its dataset hash intact. */
export type LocalEvalReport = Omit<EvalReport, "dataset"> & {
  dataset?: EvalReportDatasetMetadata & { hash: string };
};

/** Per-model row in an eval model comparison report. */
export interface EvalModelReportSummary {
  model: string;
  role: "baseline" | "candidate";
  runId: string;
  passed: number;
  failed: number;
  passRate: number;
  failedExamples: string[];
  gateFailures: number;
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  billableInputTokens?: number;
  billableOutputTokens?: number;
  /** Legacy USD cost total retained for adapter compatibility. */
  costUsd?: number;
  /** Internal provider cost for input in USD. */
  providerInputCostUsd?: number;
  /** Internal provider cost for output in USD. */
  providerOutputCostUsd?: number;
  /** Internal provider cost in USD. */
  providerCostUsd?: number;
  /** @deprecated Eval records omit this charge. Use costCredits. */
  veryfrontInputChargeUsd?: number;
  /** @deprecated Eval records omit this charge. Use costCredits. */
  veryfrontOutputChargeUsd?: number;
  /** @deprecated Eval records omit this charge. Use costCredits. */
  veryfrontChargeUsd?: number;
  /** @deprecated Eval records omit this charge. Use costCredits. */
  veryfrontBilledUsd?: number;
  costCredits?: number;
  costSource?: EvalUsageCostSource;
  billingMode?: EvalUsageBillingMode;
  usageCaptureStatus?: EvalUsageCaptureStatus;
  p95Ms?: number;
  groundednessScore?: number;
}

/** Candidate-vs-baseline comparison used to decide whether a model is promotable. */
export interface EvalModelCandidateComparison {
  model: string;
  baselineModel: string;
  passRateDelta: number;
  failedDelta: number;
  newFailedExamples: string[];
  groundednessScore?: number;
  /** Fractional reduction in measured credits relative to the baseline. */
  costImprovementPct?: number;
  tokenImprovementPct?: number;
  latencyImprovementPct?: number;
  constraintFailures?: string[];
  objectiveScore?: number;
  decision: EvalModelComparisonDecision;
  reasons: string[];
}

/** Conservative model comparison recommendation. */
export type EvalModelComparisonDecision =
  | "promote-candidate"
  | "keep-baseline"
  | "needs-review";

/** Aggregate report for comparing one baseline model against candidate models. */
export interface EvalModelComparison {
  kind: "eval-model-comparison";
  baselineModel: string;
  candidateModels: string[];
  models: EvalModelReportSummary[];
  candidates: EvalModelCandidateComparison[];
  recommendation: {
    decision: EvalModelComparisonDecision;
    model?: string;
    reasons: string[];
  };
}

/** Metric names available to model comparison constraints and objectives. */
export type EvalModelComparisonMetricName =
  | "passRate"
  | "failed"
  | "gateFailures"
  | "groundednessScore"
  | "inputTokens"
  | "outputTokens"
  | "totalTokens"
  | "billableInputTokens"
  | "billableOutputTokens"
  /** @deprecated USD charge metrics are unmeasured. Use costCredits with credit thresholds. */
  | "costUsd"
  /** Internal provider cost for input tokens in USD, not a customer charge. */
  | "providerInputCostUsd"
  /** Internal provider cost for output tokens in USD, not a customer charge. */
  | "providerOutputCostUsd"
  /** Internal total provider cost in USD, not a customer charge. */
  | "providerCostUsd"
  /** @deprecated USD charges are unmeasured, so this metric is never met. Use costCredits. */
  | "veryfrontInputChargeUsd"
  /** @deprecated USD charges are unmeasured, so this metric is never met. Use costCredits. */
  | "veryfrontOutputChargeUsd"
  /** @deprecated USD charges are unmeasured, so this metric is never met. Use costCredits. */
  | "veryfrontChargeUsd"
  /** @deprecated USD charges are unmeasured, so this metric is never met. Use costCredits. */
  | "veryfrontBilledUsd"
  /** Veryfront credits charged for the run. */
  | "costCredits"
  | "p95Ms";

/** Hard model comparison eligibility constraint. */
export interface EvalModelComparisonConstraint {
  min?: number;
  max?: number;
  maxRegressionPct?: number;
}

/** Weighted model comparison objective used to rank eligible candidates. */
export interface EvalModelComparisonObjective {
  weight: number;
  direction: "minimize" | "maximize";
}

/** Promotion thresholds for model comparison. */
export interface EvalModelComparisonOptions {
  baselineModel: string;
  minGroundedness?: number;
  minCostImprovementPct?: number;
  minTokenImprovementPct?: number;
  minLatencyImprovementPct?: number;
  constraints?: Partial<Record<EvalModelComparisonMetricName, EvalModelComparisonConstraint>>;
  objectives?: Partial<Record<EvalModelComparisonMetricName, EvalModelComparisonObjective>>;
}

/** Aggregate pass/fail summary for one eval report. */
export interface EvalReportSummary {
  records: number;
  passed: number;
  failed: number;
  passRate: number;
  metrics: EvalMetricSummary[];
  /** Count of skipped metric and check results. */
  skippedResults?: number;
  /** Duration aggregate across records. */
  duration?: EvalDurationSummary;
  /** Usage totals across records. */
  usage?: EvalUsageSummary;
  /** Blocking metric, check, and record failures for quick debugging. */
  gateFailures?: EvalGateFailureSummary[];
  /** Failed example aggregates, including flaky repeated examples. */
  failedExamples?: EvalFailedExampleSummary[];
  /** Repetition-based flake classification. */
  flakes?: EvalFlakeSummary;
}

/** JSON-serializable report produced by `runEval`. */
export interface EvalReport {
  kind: "eval-report";
  /** Additive report contract version. Missing means legacy V1 report. */
  schemaVersion?: number;
  runId: string;
  definitionId: string;
  targetKind: EvalTargetKind;
  target: string;
  dataset?: EvalReportDatasetMetadata;
  startedAt: string;
  endedAt: string;
  summary: EvalReportSummary;
  records: EvalRecord[];
  exports?: EvalReportExportResult[];
  metadata?: EvalReportMetadata;
}
