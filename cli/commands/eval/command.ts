/**
 * Eval command - Discover and run eval definitions from the evals/ directory.
 */

import { dirname, isAbsolute, relative, resolve } from "veryfront/platform/path";
import { INVALID_ARGUMENT, isVeryfrontError } from "veryfront/errors";
import { runWithEvalMockToolScope } from "../../../src/agent/runtime/eval-mock-tool-scope.ts";
import { runWithEvalEnvironmentContext } from "../../../src/agent/runtime/eval-environment-context-scope.ts";
import {
  resolveEvalCaseEnvironmentContext,
  stringifyEvalError,
} from "../../../src/eval/validation.ts";
import { MAX_TIMER_DELAY_MS, normalizeTimerDurationMs } from "../../../src/utils/timer.ts";
import type { Agent, AgentResponse } from "veryfront/agent";
import { getEnvironmentConfig, type VeryfrontConfig } from "veryfront/config";
import {
  isErroredToolExecutionResult,
  type Tool,
  type ToolExecutionContext,
  type ToolSet,
} from "veryfront/tool";
import type {
  DiscoveredEval,
  EvalAgentAdapterContext,
  EvalDefinition,
  EvalGateFailureSummary,
  EvalMockTools,
  EvalMockToolsResolverContext,
  EvalModelComparisonMetricName,
  EvalModelComparisonOptions,
  EvalReport,
  EvalReportComparison,
  EvalReportComparisonPolicy,
  EvalReportExportConfig,
  EvalToolAdapterContext,
  EvalToolCall,
} from "veryfront/eval";
import { runWithLocalEvalIdentity } from "../../../src/runtime/local-eval-context.ts";
import { RECORD_INCOMPLETE_EXPLANATION } from "../../../src/eval/report.ts";
import type { ExtensionLoader } from "veryfront/extensions";
import {
  createEvalReportExporterRegistry,
  type EvalReportExporterRegistry,
  EvalReportExporterRegistryName,
  type EvalReportExportRedaction,
} from "veryfront/extensions/eval";
import { createLLMProviderRegistry, LLMProviderRegistryName } from "veryfront/extensions/llm";
import { exportEvalReport, resolveEvalRunProvenance, runEval } from "veryfront/eval";
import { getVeryfrontCloudBootstrap } from "../../../src/platform/cloud/resolver.ts";
import {
  getCurrentVeryfrontCloudContext,
  runWithVeryfrontCloudContextAsync,
} from "../../../src/provider/veryfront-cloud/context.ts";
import { readRuntimeAmount } from "../../../src/provider/runtime-usage.ts";
import {
  applyQualifiedRuntimeAuth,
  assertLinkedLoginAccepted,
  resolveLinkedProjectSlug,
} from "#cli/shared/runtime-auth";
import { getEnv } from "#cli/process-env";
import { brand, dim } from "#cli/ui";
import { cliLogger, exitProcessAfterOutput, isQuiet, VERSION } from "#cli/utils";
import {
  discoverProjectAgentRuntime,
  type ProjectAgentRuntimeDiscovery,
  runWithProjectAgentRuntime,
} from "../../../src/agent/project/agent-runtime.ts";
import { runEvalReport } from "../../../src/eval/run-report.ts";
import { RemoteMCPHttpError } from "../../../src/tool/remote-mcp.ts";
import {
  classifyEvalModelAccessDenial,
  type EvalModelAccessDenialKind,
  explainConfiguredProjectDenial,
  getEvalModelAccessDenialKind,
  isEvalModelAccessDeniedError,
} from "../../../src/eval/model-access.ts";
import {
  createErrorEnvelope,
  createSuccessEnvelope,
  isJsonMode,
  outputJson,
} from "../../shared/json-output.ts";
import { withProjectSourceContext } from "../../shared/project-source-context.ts";
import {
  releaseProjectCliExtensions,
  setupProjectCliExtensions,
} from "../../shared/project-extensions.ts";
import { createEvalCliBuiltinExtensions } from "../../../src/extensions/builtin-extensions.ts";
import type { EvalArgs } from "./handler.ts";
import {
  createVeryfrontApiOriginBoundOutboundFetch,
  OutboundRequestBlockedError,
  trustOperatorConfiguredVeryfrontApiOrigins,
} from "#cli/outbound-fetch";
import { runWithProviderRequestObserver } from "../../../src/provider/runtime-loader/provider-request-observer.ts";
import { createEvalProgressReporter, type EvalProgressReporter } from "./progress.ts";

export interface EvalOptions extends EvalArgs {
  projectDir?: string;
}

interface EvalCommandDependencies {
  discoverProjectAgentRuntime?: typeof discoverProjectAgentRuntime;
  hydrateEvalRuntimeAuth?: typeof hydrateEvalRuntimeAuth;
  createProgressReporter?: () => EvalProgressReporter;
}

type GatewayBillingGroupFinalization = {
  billing_group_id: string;
  charged_credits: number;
  target_credits: number;
  adjustment_credits: number;
};

type GatewayBillingFinalizeError = {
  bodyText: string;
  code?: string;
};

type GatewayBillingFinalizeOptions = {
  retryDelaysMs?: readonly number[];
  sleep?: (ms: number) => Promise<void>;
  /**
   * The refusal that stopped the eval, set only when no earlier request in the
   * run got past admission. Finalization then expects no recorded usage, and a
   * missing billing group, or a repeat of that same refusal, is not worth a
   * warning. Any other failure still warns.
   */
  stoppedByDenial?: EvalModelAccessDenialKind;
  /** Per-attempt deadline for the finalization request. */
  requestTimeoutMs?: number;
  /** Called before a warning prints, so a live progress line can clear first. */
  beforeWarning?: () => void;
};

type EvalModelComparisonPolicy = Omit<EvalModelComparisonOptions, "baselineModel">;

const GATEWAY_BILLING_GROUP_USAGE_NOT_READY_CODE = "gateway_billing_group_usage_not_ready";
const GATEWAY_BILLING_GROUP_NOT_FOUND_CODE = "gateway_billing_group_not_found";
const GATEWAY_PROJECT_REQUIRED_CODE = "gateway_project_required";
const ENV_EVAL_EXPORTERS = "VERYFRONT_EVAL_EXPORTERS";
const ENV_EVAL_EXPORT = "VERYFRONT_EVAL_EXPORT";
const ENV_EVAL_EXPORT_REQUIRED = "VERYFRONT_EVAL_EXPORT_REQUIRED";
const ENV_MLFLOW_TRACKING_URI = "MLFLOW_TRACKING_URI";
const ENV_EVAL_EXPORT_INCLUDE_INPUTS = "VERYFRONT_EVAL_EXPORT_INCLUDE_INPUTS";
const ENV_EVAL_EXPORT_INCLUDE_OUTPUTS = "VERYFRONT_EVAL_EXPORT_INCLUDE_OUTPUTS";
const ENV_EVAL_EXPORT_INCLUDE_REFERENCES = "VERYFRONT_EVAL_EXPORT_INCLUDE_REFERENCES";
const ENV_EVAL_EXPORT_INCLUDE_TRACES = "VERYFRONT_EVAL_EXPORT_INCLUDE_TRACES";
const ENV_EVAL_EXPORT_INCLUDE_METRIC_EVIDENCE = "VERYFRONT_EVAL_EXPORT_INCLUDE_METRIC_EVIDENCE";
const ENV_EVAL_EXPORT_INCLUDE_METRIC_EXPLANATIONS =
  "VERYFRONT_EVAL_EXPORT_INCLUDE_METRIC_EXPLANATIONS";
const ENV_EVAL_EXPORT_METADATA_ALLOWLIST = "VERYFRONT_EVAL_EXPORT_METADATA_ALLOWLIST";
// Gateway usage capture is eventually consistent after model streams close.
/**
 * Finalization is a small bookkeeping call. Without a deadline, a gateway that accepts the
 * connection and never answers would hold the command open after every record already finished.
 */
const DEFAULT_GATEWAY_BILLING_FINALIZE_REQUEST_TIMEOUT_MS = 15_000;
/**
 * Default time one agent eval case may run. Measured multi-agent cases take about a minute, so ten
 * minutes leaves room for slow orchestrators while still ending a case whose model stream stopped
 * sending data (provider streams have no idle deadline once response headers arrive).
 */
export const DEFAULT_EVAL_RECORD_TIMEOUT_SECONDS = 600;
const DEFAULT_GATEWAY_BILLING_FINALIZE_RETRY_DELAYS_MS = [
  500,
  1_000,
  2_000,
  4_000,
  8_000,
  15_000,
] as const;

const MODEL_COMPARISON_METRICS = [
  "passRate",
  "failed",
  "gateFailures",
  "groundednessScore",
  "totalTokens",
  "costUsd",
  "costCredits",
  "p95Ms",
] as const satisfies readonly EvalModelComparisonMetricName[];

const MODEL_COMPARISON_METRIC_SET = new Set<string>(MODEL_COMPARISON_METRICS);
const MODEL_COMPARISON_OBJECTIVE_DIRECTIONS = new Set(["minimize", "maximize"]);

function stripFileProtocol(path: string): string {
  if (!path.startsWith("file://")) return path;
  return decodeURIComponent(new URL(path).pathname);
}

function sortEvals(evals: DiscoveredEval[]): DiscoveredEval[] {
  return [...evals].sort((left, right) =>
    left.id.localeCompare(right.id) || left.filePath.localeCompare(right.filePath)
  );
}

function displaySourcePath(filePath: string, projectDir: string): string {
  const normalized = stripFileProtocol(filePath);
  if (normalized.startsWith(projectDir)) {
    return relative(projectDir, normalized);
  }
  return normalized;
}

export function normalizeEvalCliId(id: string): string {
  return id.startsWith("eval:") ? id : `eval:${id}`;
}

function createEvalCliIdCandidates(id: string): string[] {
  const normalized = normalizeEvalCliId(id);
  const bare = normalized.startsWith("eval:") ? normalized.slice("eval:".length) : normalized;
  return Array.from(new Set([id, normalized, bare]));
}

export function findEvalForCliId(evals: DiscoveredEval[], id: string): DiscoveredEval | undefined {
  const candidates = createEvalCliIdCandidates(id);
  return candidates
    .map((candidate) => evals.find((item) => item.id === candidate))
    .find((item) => item !== undefined);
}

export function normalizeEvalInputForAgent(input: unknown): string {
  if (typeof input === "string") return input;
  if (input && typeof input === "object") {
    const record = input as Record<string, unknown>;
    for (const key of ["prompt", "question", "input"]) {
      if (typeof record[key] === "string") return record[key];
    }
  }
  return JSON.stringify(input);
}

function createEvalBaselineComparisonPolicy(options: EvalOptions): EvalReportComparisonPolicy {
  return {
    ...(options.baselinePassRateDropThreshold !== undefined
      ? { passRateDropThreshold: options.baselinePassRateDropThreshold }
      : {}),
    ...(options.baselineMetricPassRateDropThreshold !== undefined
      ? { metricPassRateDropThreshold: options.baselineMetricPassRateDropThreshold }
      : {}),
    ...(options.baselineFailedDeltaThreshold !== undefined
      ? { failedDeltaThreshold: options.baselineFailedDeltaThreshold }
      : {}),
    ...(options.baselineUsageIncreaseThreshold !== undefined
      ? { usageIncreaseThreshold: options.baselineUsageIncreaseThreshold }
      : {}),
    ...(options.baselineLatencyIncreaseThreshold !== undefined
      ? { latencyIncreaseThreshold: options.baselineLatencyIncreaseThreshold }
      : {}),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function joinApiUrl(baseUrl: string, path: string): string {
  return `${baseUrl.replace(/(?<!\/)\/+$/, "")}/${path.replace(/^\/+/, "")}`;
}

function parseGatewayBillingGroupFinalization(
  payload: unknown,
): GatewayBillingGroupFinalization | undefined {
  if (!isRecord(payload) || typeof payload.billing_group_id !== "string") return undefined;
  const chargedCredits = readRuntimeAmount(payload.charged_credits);
  const targetCredits = readRuntimeAmount(payload.target_credits);
  const adjustmentCredits = readRuntimeAmount(payload.adjustment_credits);

  if (
    chargedCredits === undefined ||
    targetCredits === undefined ||
    adjustmentCredits === undefined
  ) {
    return undefined;
  }

  return {
    billing_group_id: payload.billing_group_id,
    charged_credits: chargedCredits,
    target_credits: targetCredits,
    adjustment_credits: adjustmentCredits,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function readGatewayBillingFinalizeError(
  response: Response,
): Promise<GatewayBillingFinalizeError> {
  const bodyText = await response.text().catch(() => "");
  if (!bodyText) return { bodyText };

  try {
    const payload = JSON.parse(bodyText) as unknown;
    if (isRecord(payload) && typeof payload.code === "string") {
      return { bodyText, code: payload.code };
    }
  } catch {
    // Keep the raw body text for the warning below.
  }

  return { bodyText };
}

function isGatewayBillingUsageNotReady(
  response: Response,
  error: GatewayBillingFinalizeError,
): boolean {
  if (response.status !== 409) return false;
  return error.code === GATEWAY_BILLING_GROUP_USAGE_NOT_READY_CODE;
}

/** Finalization status that repeats the refusal which stopped the eval. */
const DENIAL_FINALIZE_STATUS: Partial<Record<EvalModelAccessDenialKind, number>> = {
  unauthorized: 401,
  forbidden: 403,
};

function isExpectedFinalizeRefusal(
  denial: EvalModelAccessDenialKind,
  response: Response,
  error: GatewayBillingFinalizeError,
): boolean {
  if (response.status === 404 && error.code === GATEWAY_BILLING_GROUP_NOT_FOUND_CODE) return true;
  if (DENIAL_FINALIZE_STATUS[denial] === response.status) return true;
  return denial === "project-required" && response.status === 400 &&
    error.code === GATEWAY_PROJECT_REQUIRED_CODE;
}

function formatGatewayBillingFinalizeWarning(
  billingGroupId: string,
  response: Response,
  error: GatewayBillingFinalizeError,
): string {
  const body = error.bodyText ? ` ${error.bodyText}` : "";
  return `Gateway billing finalization skipped for ${billingGroupId}: ${response.status}${body}`;
}

export function applyGatewayBillingGroupFinalization(
  report: EvalReport,
  finalization: GatewayBillingGroupFinalization,
): EvalReport {
  return {
    ...report,
    summary: {
      ...report.summary,
      usage: {
        ...(report.summary.usage ?? {}),
        costCredits: finalization.target_credits,
        costSource: "gateway",
        billingMode: "direct",
        usageCaptureStatus: "complete",
      },
    },
  };
}

function hasGatewayUsage(report: EvalReport): boolean {
  const usage = report.summary.usage;
  return Boolean(
    usage?.costSource === "gateway" || usage?.costCredits !== undefined,
  );
}

export async function finalizeGatewayBillingGroup(
  billingGroupId: string,
  options: GatewayBillingFinalizeOptions = {},
): Promise<GatewayBillingGroupFinalization | undefined> {
  const bootstrap = getVeryfrontCloudBootstrap();
  if (!bootstrap.apiToken) return undefined;

  const retryDelaysMs = options.retryDelaysMs ?? DEFAULT_GATEWAY_BILLING_FINALIZE_RETRY_DELAYS_MS;
  const sleepFn = options.sleep ?? sleep;
  const warn = (message: string): void => {
    options.beforeWarning?.();
    cliLogger.warn(message);
  };
  const hostTransport = createVeryfrontApiOriginBoundOutboundFetch(bootstrap.apiBaseUrl);
  const requestTimeoutMs = options.requestTimeoutMs ??
    DEFAULT_GATEWAY_BILLING_FINALIZE_REQUEST_TIMEOUT_MS;

  for (let attempt = 0;; attempt += 1) {
    let response: Response;
    try {
      response = await hostTransport(
        joinApiUrl(bootstrap.apiBaseUrl, "ai/gateway/billing/finalize"),
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${bootstrap.apiToken}`,
            "Content-Type": "application/json",
            ...(bootstrap.projectSlug ? { "x-veryfront-project-slug": bootstrap.projectSlug } : {}),
          },
          body: JSON.stringify({ billing_group_id: billingGroupId }),
          signal: AbortSignal.timeout(requestTimeoutMs),
        },
      );
    } catch (error) {
      const message = `Gateway billing finalization skipped for ${billingGroupId}: ${
        error instanceof Error ? error.message : String(error)
      }`;
      // The eval already stopped with a classified egress block, and the same
      // host policy refuses the finalization request too.
      if (
        options.stoppedByDenial === "egress-blocked" &&
        error instanceof OutboundRequestBlockedError
      ) {
        cliLogger.debug(message);
      } else {
        warn(message);
      }
      return undefined;
    }

    if (!response.ok) {
      const error = await readGatewayBillingFinalizeError(response);
      const retryDelayMs = retryDelaysMs[attempt];
      if (isGatewayBillingUsageNotReady(response, error) && retryDelayMs !== undefined) {
        await sleepFn(retryDelayMs);
        continue;
      }

      const message = formatGatewayBillingFinalizeWarning(billingGroupId, response, error);
      if (
        options.stoppedByDenial &&
        isExpectedFinalizeRefusal(options.stoppedByDenial, response, error)
      ) {
        cliLogger.debug(message);
      } else {
        warn(message);
      }
      return undefined;
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch (error) {
      // A body that stalls past the request deadline, or is not JSON, must not
      // fail an eval whose records already finished.
      warn(
        `Gateway billing finalization skipped for ${billingGroupId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return undefined;
    }
    const finalization = parseGatewayBillingGroupFinalization(payload);
    if (!finalization) {
      warn(
        `Gateway billing finalization skipped for ${billingGroupId}: invalid response`,
      );
    }
    return finalization;
  }
}

export async function runEvalWithGatewayBillingGroup(
  billingGroupId: string,
  operation: () => Promise<EvalReport>,
  hooks: { onFinalize?: () => void; beforeWarning?: () => void } = {},
): Promise<EvalReport> {
  const currentContext = getCurrentVeryfrontCloudContext();
  const billingContext = { ...(currentContext ?? {}), billingGroupId };
  // The slug the model requests carried, so a project-required refusal can
  // name it rather than suggest setting one that is already set.
  const sentProjectSlug = getVeryfrontCloudBootstrap().projectSlug;
  let report: EvalReport;
  try {
    report = await runWithVeryfrontCloudContextAsync(billingContext, operation);
  } catch (caught) {
    const error = explainConfiguredProjectDenial(caught, sentProjectSlug);
    if (billingContext.billingGroupUsed) {
      hooks.onFinalize?.();
      // Still finalize: earlier requests can have been served before the
      // gateway started refusing them, and those must be reconciled.
      const denial = getEvalModelAccessDenialKind(error);
      await finalizeGatewayBillingGroup(billingGroupId, {
        ...(denial && !billingContext.billingGroupRequestAdmitted
          ? { stoppedByDenial: denial }
          : {}),
        ...(hooks.beforeWarning ? { beforeWarning: hooks.beforeWarning } : {}),
      });
    }
    throw error;
  }
  if (!billingContext.billingGroupUsed && !hasGatewayUsage(report)) return report;
  hooks.onFinalize?.();
  const finalization = await finalizeGatewayBillingGroup(
    billingGroupId,
    hooks.beforeWarning ? { beforeWarning: hooks.beforeWarning } : {},
  );
  return finalization ? applyGatewayBillingGroupFinalization(report, finalization) : report;
}

export async function exportEvalReportForCli(
  report: EvalReport,
  config?: EvalReportExportConfig,
): Promise<EvalReport> {
  const exports = await exportEvalReport(report, config);
  return exports === undefined ? report : { ...report, exports };
}

function readNumberField(
  record: Record<string, unknown>,
  field: string,
  path: string,
): number | undefined {
  const value = record[field];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw INVALID_ARGUMENT.create({
      detail: `Invalid --comparison-policy: ${path}.${field} must be a finite number.`,
    });
  }
  return value;
}

function assertKnownComparisonMetric(metric: string, path: string): EvalModelComparisonMetricName {
  if (MODEL_COMPARISON_METRIC_SET.has(metric)) return metric as EvalModelComparisonMetricName;
  throw INVALID_ARGUMENT.create({
    detail: `Invalid --comparison-policy: ${path} uses unknown metric "${metric}".`,
  });
}

function parseComparisonConstraints(
  value: unknown,
): EvalModelComparisonPolicy["constraints"] {
  if (value === undefined) return undefined;
  if (!isRecord(value)) {
    throw INVALID_ARGUMENT.create({
      detail: "Invalid --comparison-policy: constraints must be an object.",
    });
  }

  const constraints: NonNullable<EvalModelComparisonPolicy["constraints"]> = {};
  for (const [metricName, rawConstraint] of Object.entries(value)) {
    const metric = assertKnownComparisonMetric(metricName, `constraints.${metricName}`);
    if (!isRecord(rawConstraint)) {
      throw INVALID_ARGUMENT.create({
        detail: `Invalid --comparison-policy: constraints.${metricName} must be an object.`,
      });
    }
    const maxRegressionPct = readNumberField(
      rawConstraint,
      "maxRegressionPct",
      `constraints.${metricName}`,
    );
    if (maxRegressionPct !== undefined && maxRegressionPct < 0) {
      throw INVALID_ARGUMENT.create({
        detail:
          `Invalid --comparison-policy: constraints.${metricName}.maxRegressionPct must be at least 0.`,
      });
    }
    constraints[metric] = {
      ...(rawConstraint.min !== undefined
        ? { min: readNumberField(rawConstraint, "min", `constraints.${metricName}`) }
        : {}),
      ...(rawConstraint.max !== undefined
        ? { max: readNumberField(rawConstraint, "max", `constraints.${metricName}`) }
        : {}),
      ...(maxRegressionPct !== undefined ? { maxRegressionPct } : {}),
    };
  }
  return constraints;
}

function parseComparisonObjectives(value: unknown): EvalModelComparisonPolicy["objectives"] {
  if (value === undefined) return undefined;
  if (!isRecord(value)) {
    throw INVALID_ARGUMENT.create({
      detail: "Invalid --comparison-policy: objectives must be an object.",
    });
  }

  const objectives: NonNullable<EvalModelComparisonPolicy["objectives"]> = {};
  for (const [metricName, rawObjective] of Object.entries(value)) {
    const metric = assertKnownComparisonMetric(metricName, `objectives.${metricName}`);
    if (!isRecord(rawObjective)) {
      throw INVALID_ARGUMENT.create({
        detail: `Invalid --comparison-policy: objectives.${metricName} must be an object.`,
      });
    }
    const weight = readNumberField(rawObjective, "weight", `objectives.${metricName}`);
    if (weight === undefined) {
      throw INVALID_ARGUMENT.create({
        detail: `Invalid --comparison-policy: objectives.${metricName}.weight is required.`,
      });
    }
    if (weight <= 0) {
      throw INVALID_ARGUMENT.create({
        detail:
          `Invalid --comparison-policy: objectives.${metricName}.weight must be greater than 0.`,
      });
    }
    const direction = rawObjective.direction;
    if (
      typeof direction !== "string" || !MODEL_COMPARISON_OBJECTIVE_DIRECTIONS.has(direction)
    ) {
      throw INVALID_ARGUMENT.create({
        detail:
          `Invalid --comparison-policy: objectives.${metricName}.direction must be "minimize" or "maximize".`,
      });
    }
    objectives[metric] = {
      weight,
      direction: direction as "minimize" | "maximize",
    };
  }
  return objectives;
}

export async function loadEvalModelComparisonPolicy(
  projectDir: string,
  policyPath?: string,
): Promise<EvalModelComparisonPolicy> {
  if (!policyPath) return {};
  const resolvedPath = isAbsolute(policyPath) ? policyPath : resolve(projectDir, policyPath);
  let rawPolicy: string;
  try {
    rawPolicy = await Deno.readTextFile(resolvedPath);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) {
      throw INVALID_ARGUMENT.create({ detail: "Invalid --comparison-policy: file not found." });
    }
    throw error;
  }

  let policy: unknown;
  try {
    policy = JSON.parse(rawPolicy) as unknown;
  } catch {
    throw INVALID_ARGUMENT.create({
      detail: "Invalid --comparison-policy: file must contain valid JSON.",
    });
  }
  if (!isRecord(policy)) {
    throw INVALID_ARGUMENT.create({
      detail: "Invalid --comparison-policy: root value must be an object.",
    });
  }
  return {
    ...("minGroundedness" in policy
      ? { minGroundedness: readNumberField(policy, "minGroundedness", "root") }
      : {}),
    ...("minCostImprovementPct" in policy
      ? { minCostImprovementPct: readNumberField(policy, "minCostImprovementPct", "root") }
      : {}),
    ...("minTokenImprovementPct" in policy
      ? { minTokenImprovementPct: readNumberField(policy, "minTokenImprovementPct", "root") }
      : {}),
    ...("minLatencyImprovementPct" in policy
      ? { minLatencyImprovementPct: readNumberField(policy, "minLatencyImprovementPct", "root") }
      : {}),
    ...(policy.constraints !== undefined
      ? { constraints: parseComparisonConstraints(policy.constraints) }
      : {}),
    ...(policy.objectives !== undefined
      ? { objectives: parseComparisonObjectives(policy.objectives) }
      : {}),
  };
}

export async function createResolvedEvalModelComparisonConfig(
  projectDir: string,
  options: EvalOptions,
): Promise<ResolvedEvalModelComparisonConfig | undefined> {
  const config = resolveEvalModelComparisonConfig(options);
  if (!config) return undefined;
  const policy = await loadEvalModelComparisonPolicy(projectDir, config.comparisonPolicy);
  return { config, policy };
}

async function writeTextFileEnsuringDir(path: string, content: string): Promise<void> {
  const dir = dirname(path);
  if (dir && dir !== ".") await Deno.mkdir(dir, { recursive: true });
  await Deno.writeTextFile(path, content);
}

function resolveAgentTargetId(target: string): string {
  return target.startsWith("agent:") ? target.slice("agent:".length) : target;
}

export function resolveToolTargetId(target: string): string {
  return target.startsWith("tool:") ? target.slice("tool:".length) : target;
}

type EvalRuntimeAuthConfig = Pick<VeryfrontConfig, "projectSlug" | "fs"> & {
  projectSlug?: string;
};

function resolveEvalRuntimeProjectSlug(
  config: EvalRuntimeAuthConfig | null | undefined,
): string | undefined {
  return config?.projectSlug ?? config?.fs?.veryfront?.projectSlug;
}

export async function hydrateEvalRuntimeAuth(
  projectDir: string,
  config: EvalRuntimeAuthConfig | null | undefined,
  { checkLinkedLogin = true }: { checkLinkedLogin?: boolean } = {},
) {
  const context = await applyQualifiedRuntimeAuth(
    projectDir,
    await resolveLinkedProjectSlug(
      projectDir,
      resolveEvalRuntimeProjectSlug(config),
    ),
  );
  if (checkLinkedLogin) await assertLinkedLoginAccepted(context);
  return context;
}

/**
 * The Veryfront Cloud gateway accepts a model request that names no project
 * from an API key: a project key bills its project, an account key bills the
 * account's credits. A login session with no project is refused. With a token
 * but no project, say
 * where the run's `veryfront-cloud/...` calls bill before it starts, so the
 * operator can point them at a project instead. A configured project the
 * credential cannot use is still refused (`EVAL_PROJECT_REQUIRED`); that
 * error's suggestion names the same settings.
 */
export function formatMissingEvalProjectWarning(
  runtimeAuth: { apiToken?: string; projectSlug?: string },
): string | undefined {
  if (!runtimeAuth.apiToken || runtimeAuth.projectSlug) return undefined;
  // The CLI cannot tell a project API key from an account credential, and a
  // project key bills its own project with no slug set, so name both cases
  // rather than claim the calls bill the account.
  return "No Veryfront project is configured, so veryfront-cloud model calls bill the project your API " +
    "key is bound to, or your account's credits with an account API key. A login without an API key " +
    "needs a project. To choose " +
    "the project, set VERYFRONT_PROJECT_SLUG in .env or add projectSlug to veryfront.config.ts.";
}

/**
 * Whether running these evals might send a model request. It gates the
 * linked-login check and the missing-project warning, so it is deliberately
 * coarse: only a dataset eval with no metrics and no `check` callback is
 * certainly model-free. Any metric or check runs code that may call a model.
 */
export function evalRunMayCallModel(definitions: readonly EvalDefinition[]): boolean {
  return definitions.some((definition) =>
    definition.targetKind !== "dataset" ||
    definition.metrics.length > 0 ||
    definition.check !== undefined
  );
}

export function createEvalToolExecutionContext(
  config: EvalRuntimeAuthConfig | null | undefined,
): ToolExecutionContext {
  const projectSlug = resolveEvalRuntimeProjectSlug(config);
  // Only an explicitly exported token reaches this context. `createToolAdapter`
  // hands it to a project-defined `tool.execute()`, and a stored `veryfront
  // login` token is registered host-privately precisely so project code cannot
  // read it — putting it here would hand it back. An exported value is already
  // readable by the same code through `Deno.env`, so it stays.
  //
  // Framework-owned integration handling does not need it either: when the
  // context carries no credential, `resolveRequestToken()` in
  // `src/integrations/remote-tools.ts` resolves the host-private token itself.
  const authToken = getEnv("VERYFRONT_API_TOKEN");
  return {
    ...(projectSlug ? { projectSlug } : {}),
    ...(authToken ? { authToken } : {}),
  };
}

export function normalizeUsage(response: AgentResponse) {
  return response.usage
    ? {
      inputTokens: response.usage.promptTokens,
      outputTokens: response.usage.completionTokens,
      totalTokens: response.usage.totalTokens,
      ...(response.usage.cachedInputTokens !== undefined
        ? { cachedInputTokens: response.usage.cachedInputTokens }
        : {}),
      ...(response.usage.cacheCreationInputTokens !== undefined
        ? { cacheCreationInputTokens: response.usage.cacheCreationInputTokens }
        : {}),
      ...(response.usage.cacheCreation1hInputTokens !== undefined
        ? { cacheCreation1hInputTokens: response.usage.cacheCreation1hInputTokens }
        : {}),
      ...(response.usage.cacheReadInputTokens !== undefined
        ? { cacheReadInputTokens: response.usage.cacheReadInputTokens }
        : {}),
      ...(response.usage.reasoningTokens !== undefined
        ? { reasoningTokens: response.usage.reasoningTokens }
        : {}),
      ...(response.usage.billableInputTokens !== undefined
        ? { billableInputTokens: response.usage.billableInputTokens }
        : {}),
      ...(response.usage.billableOutputTokens !== undefined
        ? { billableOutputTokens: response.usage.billableOutputTokens }
        : {}),
      ...(response.usage.costUsd !== undefined ? { costUsd: response.usage.costUsd } : {}),
      ...(response.usage.providerInputCostUsd !== undefined
        ? { providerInputCostUsd: response.usage.providerInputCostUsd }
        : {}),
      ...(response.usage.providerOutputCostUsd !== undefined
        ? { providerOutputCostUsd: response.usage.providerOutputCostUsd }
        : {}),
      ...(response.usage.providerCostUsd !== undefined
        ? { providerCostUsd: response.usage.providerCostUsd }
        : {}),
      ...(response.usage.veryfrontInputChargeUsd !== undefined
        ? { veryfrontInputChargeUsd: response.usage.veryfrontInputChargeUsd }
        : {}),
      ...(response.usage.veryfrontOutputChargeUsd !== undefined
        ? { veryfrontOutputChargeUsd: response.usage.veryfrontOutputChargeUsd }
        : {}),
      ...(response.usage.veryfrontChargeUsd !== undefined
        ? { veryfrontChargeUsd: response.usage.veryfrontChargeUsd }
        : {}),
      ...(response.usage.veryfrontBilledUsd !== undefined
        ? { veryfrontBilledUsd: response.usage.veryfrontBilledUsd }
        : {}),
      ...(response.usage.costCredits !== undefined
        ? { costCredits: response.usage.costCredits }
        : {}),
      ...(response.usage.costSource !== undefined ? { costSource: response.usage.costSource } : {}),
      ...(response.usage.billingMode !== undefined
        ? { billingMode: response.usage.billingMode }
        : {}),
      ...(response.usage.usageCaptureStatus !== undefined
        ? { usageCaptureStatus: response.usage.usageCaptureStatus }
        : {}),
    }
    : {};
}

export function normalizeToolCalls(response: AgentResponse): EvalToolCall[] {
  return response.toolCalls.map((toolCall) => ({
    id: toolCall.id,
    name: toolCall.name,
    status: toolCall.status === "error" ? "error" : "ok",
    input: toolCall.args,
    ...(Object.hasOwn(toolCall, "result") ? { output: toolCall.result } : {}),
    ...(toolCall.error ? { error: toolCall.error } : {}),
    ...(toolCall.executionTime !== undefined
      ? { metadata: { executionTime: toolCall.executionTime } }
      : {}),
  }));
}

function getToolExecutionErrorMessage(output: unknown): string | undefined {
  if (!isErroredToolExecutionResult(output)) return undefined;
  if (isRecord(output) && typeof output.error === "string") return output.error;
  if (isRecord(output) && isRecord(output.output) && typeof output.output.error === "string") {
    return output.output.error;
  }
  return "Tool execution returned an error result.";
}

function createEvalToolCallId(toolId: string, context: EvalToolAdapterContext): string {
  return `eval-${toolId}-${context.example.id}-${context.repetition}-${crypto.randomUUID()}`;
}

async function resolveEvalMockTools(
  mockTools: EvalMockTools | undefined,
  context: EvalMockToolsResolverContext,
): Promise<ToolSet | undefined> {
  if (mockTools === undefined) {
    return undefined;
  }
  return typeof mockTools === "function" ? await mockTools(context) : mockTools;
}

/**
 * Convert `--record-timeout` seconds to the runner's millisecond deadline. Exact 0 disables it.
 * Any other value must land in the portable timer range, so a tiny value never rounds down to
 * "no limit" and a huge one is rejected instead of being clamped by the runtime.
 */
export function resolveEvalRecordTimeoutMs(options: Pick<EvalOptions, "recordTimeout">): number {
  const seconds = options.recordTimeout ?? DEFAULT_EVAL_RECORD_TIMEOUT_SECONDS;
  if (seconds === 0) return 0;
  try {
    return normalizeTimerDurationMs(seconds * 1000, "--record-timeout");
  } catch {
    throw INVALID_ARGUMENT.create({
      detail: `Invalid --record-timeout: use 0 to disable the limit, or a number of seconds up to ${
        Math.floor(MAX_TIMER_DELAY_MS / 1000)
      }.`,
    });
  }
}

export function createAgentAdapter(agent: Agent, options: EvalOptions) {
  return ({ definition, example, repetition, signal }: EvalAgentAdapterContext) =>
    runWithLocalEvalIdentity(async (runId) => {
      const started = Date.now();
      const mockTools = await resolveEvalMockTools(definition.mockTools, {
        definition,
        example,
        repetition,
        runId,
        // A resolver that awaits network work cancels with the case.
        ...(signal ? { signal } : {}),
      });
      // A resolver that ignored the signal can return after the deadline. The
      // record is already reported as timed out, so start no model request.
      if (signal?.aborted) throw signal.reason;
      const generate = () =>
        agent.generate({
          input: normalizeEvalInputForAgent(example.input),
          context: {
            runId,
            runIdBindsToolAuthorization: false,
            eval: {
              definitionId: definition.id,
              exampleId: example.id,
              repetition,
              metadata: example.metadata ?? {},
            },
          },
          ...(options.model ? { model: options.model } : {}),
          ...(options.maxOutputTokens ? { maxOutputTokens: options.maxOutputTokens } : {}),
          ...(definition.mockTools !== undefined
            ? { tools: mockTools ?? {}, retainSkillLoaderTools: true }
            : {}),
          // The runner aborts this when the case passes --record-timeout.
          ...(signal ? { abortSignal: signal } : {}),
        });
      const run = definition.mockTools !== undefined
        ? () => runWithEvalMockToolScope(mockTools ?? {}, generate)
        : generate;
      // The example's context replaces the eval's, which replaces the agent's own.
      const environmentContext = resolveEvalCaseEnvironmentContext(example, definition);
      const response = environmentContext === undefined
        ? await run()
        : await runWithEvalEnvironmentContext(agent.id, environmentContext, run);
      return {
        text: response.text,
        trace: {
          events: response.messages,
          toolCalls: normalizeToolCalls(response),
        },
        usage: normalizeUsage(response),
        durationMs: Date.now() - started,
        completed: response.status === "completed",
        ...(response.status === "error" ? { outcome: "error" as const } : {}),
        ...(response.status === "error" ? { error: response.text } : {}),
      };
    });
}

const TOOL_TRANSPORT_ERROR_SLUGS: ReadonlySet<string> = new Set([
  "timeout-error",
  "network-error",
]);
const TOOL_TRANSPORT_ERROR_NAMES: ReadonlySet<string> = new Set(["TimeoutError", "AbortError"]);

/** A tool's own timeout, abort, network, or HTTP failure says nothing about its terminal result. */
function isToolTransportFailure(thrown: unknown): boolean {
  if (isVeryfrontError(thrown)) return TOOL_TRANSPORT_ERROR_SLUGS.has(thrown.slug);
  // A remote MCP server returns a tool's own error as a result; a non-2xx status is the server's.
  if (thrown instanceof RemoteMCPHttpError) return true;
  return thrown instanceof Error && TOOL_TRANSPORT_ERROR_NAMES.has(thrown.name);
}

export function createToolAdapter(tool: Tool, baseContext: ToolExecutionContext = {}) {
  return async (context: EvalToolAdapterContext) => {
    const started = Date.now();
    const toolCallId = createEvalToolCallId(tool.id, context);
    let output: unknown;
    try {
      output = await tool.execute(context.input, {
        ...baseContext,
        runId: context.runId,
        toolCallId,
        // The runner aborts this when the case passes --record-timeout.
        ...(context.signal ? { abortSignal: context.signal } : {}),
      });
    } catch (thrown) {
      // A timeout, a cancelled run, a transport failure, or a denied model is not the tool's own error.
      if (
        context.signal?.aborted || isToolTransportFailure(thrown) ||
        isEvalModelAccessDeniedError(thrown) || classifyEvalModelAccessDenial(thrown)
      ) {
        throw thrown;
      }
      // Throwing is how a tool signals an error, so it counts as the error outcome.
      const error = stringifyEvalError(thrown);
      return {
        output: undefined,
        toolCallId,
        durationMs: Date.now() - started,
        completed: false,
        outcome: "error" as const,
        error,
      };
    }
    const error = getToolExecutionErrorMessage(output);
    return {
      output,
      toolCallId,
      durationMs: Date.now() - started,
      completed: !error,
      ...(error ? { outcome: "error" as const } : {}),
      ...(error ? { error } : {}),
    };
  };
}

function listEvals(evals: DiscoveredEval[], projectDir: string) {
  return sortEvals(evals).map((item) => ({
    id: item.id,
    name: item.name,
    targetKind: item.definition.targetKind,
    target: item.definition.target,
    source: {
      filePath: displaySourcePath(item.filePath, projectDir),
      exportName: item.exportName,
    },
  }));
}

function unsupportedEvalSuiteOption(options: EvalOptions): string | undefined {
  const flags = [
    options.report ? "--report" : undefined,
    options.baseline ? "--baseline" : undefined,
    options.writeBaseline ? "--write-baseline" : undefined,
    options.baselinePassRateDropThreshold !== undefined
      ? "--baseline-pass-rate-drop-threshold"
      : undefined,
    options.baselineMetricPassRateDropThreshold !== undefined
      ? "--baseline-metric-pass-rate-drop-threshold"
      : undefined,
    options.baselineFailedDeltaThreshold !== undefined
      ? "--baseline-failed-delta-threshold"
      : undefined,
    options.baselineUsageIncreaseThreshold !== undefined
      ? "--baseline-usage-increase-threshold"
      : undefined,
    options.baselineLatencyIncreaseThreshold !== undefined
      ? "--baseline-latency-increase-threshold"
      : undefined,
    options.model ? "--model" : undefined,
    options.maxOutputTokens ? "--max-output-tokens" : undefined,
    options.baselineModel ? "--baseline-model" : undefined,
    options.candidateModels.length > 0 ? "--candidate-model" : undefined,
    options.comparisonPolicy ? "--comparison-policy" : undefined,
  ].filter((flag): flag is string => Boolean(flag));

  if (flags.length === 0) return undefined;
  return `${flags.join(", ")} require a named eval. Run \`veryfront eval <eval-id>\`.`;
}

function getDiscoveredEvals(runtime: ProjectAgentRuntimeDiscovery): DiscoveredEval[] {
  return [...runtime.evals.entries()].map(([id, definition]) => {
    if (!definition.source) {
      throw new Error(`Discovered eval "${id}" is missing source metadata.`);
    }

    return {
      id,
      name: definition.name,
      filePath: definition.source.filePath,
      exportName: definition.source.exportName,
      definition,
    };
  });
}

/**
 * Eval output is written straight to stdout rather than through `cliLogger`, because the logger
 * stamps every line with its level glyph. Here the `●` is meaningful on its own: it marks the
 * individual metric assertions, and nothing else, so a reader can find them without reading labels.
 *
 * Bypassing the logger also bypasses its level, so `--quiet` is honored here instead. These lines
 * are informational, and quiet mode raises the logger to WARN precisely to drop that tier.
 */
function printLine(text: string): void {
  if (isQuiet()) return;
  console.log(`  ${text}`);
}

function printBlankLine(): void {
  if (isQuiet()) return;
  console.log("");
}

/** Width of "Target:", the longest header label, so the header values line up in one column. */
const HEADER_LABEL_WIDTH = "Target:".length + 1;

/** Dataset reports swap in the longer "Eval id:" label, so their column is one wider. */
const DATASET_HEADER_LABEL_WIDTH = "Eval id:".length + 1;

function printHeader(label: string, value: string, width = HEADER_LABEL_WIDTH): void {
  printLine(`${`${label}:`.padEnd(width)}${value}`);
}

/** Written artifacts are follow-up detail for the results above them, so they are dimmed. */
function printArtifact(label: string, path: string): void {
  printLine(dim(`${label}: ${path}`));
}

function formatPercent(rate: number): string {
  return `${Math.round(rate * 100)}%`;
}

/** Reasons printed per metric before deferring the rest to the written report. */
const MAX_PRINTED_REASONS = 3;

/**
 * Group gate failure explanations by the metric that produced them.
 *
 * A failing metric line states that something failed, and the explanation states why. The judge
 * rubric is the clearest case: its verdict is the whole reason the eval failed, and reading it
 * used to mean opening `summary.json`.
 *
 * `record.error` is dropped only when it carries the `RECORD_INCOMPLETE_EXPLANATION` stand-in and
 * the record already reported a blocking failure. `isBlockingFailure` clears `completed` for both
 * gate and budget severities (src/eval/runner.ts), so either one produces that stand-in, and
 * printing it would restate the failure above it. A record error with text of its own, such as an
 * adapter error, always prints: it is detail no other line carries.
 */
function groupGateFailureReasons(
  failures: EvalGateFailureSummary[],
): { byMetric: Map<string, string[]>; unattached: string[] } {
  const derived = new Set(
    failures.filter((failure) => failure.name !== "record.error").map((failure) =>
      failure.recordId
    ),
  );
  const byMetric = new Map<string, string[]>();
  const unattached: string[] = [];

  for (const failure of failures) {
    if (!failure.explanation) continue;
    if (
      failure.name === "record.error" &&
      failure.explanation === RECORD_INCOMPLETE_EXPLANATION &&
      derived.has(failure.recordId)
    ) continue;
    const reason = `${failure.exampleId}: ${failure.explanation}`;
    if (failure.name === "record.error") {
      unattached.push(reason);
      continue;
    }
    const existing = byMetric.get(failure.name);
    if (existing) existing.push(reason);
    else byMetric.set(failure.name, [reason]);
  }

  return { byMetric, unattached };
}

function printFailureReasons(reasons: string[]): void {
  for (const reason of reasons.slice(0, MAX_PRINTED_REASONS)) {
    printLine(`  ${dim(reason)}`);
  }
  const hidden = reasons.length - MAX_PRINTED_REASONS;
  if (hidden > 0) printLine(`  ${dim(`and ${hidden} more, see the report`)}`);
}

function printReport(
  report: EvalReport,
  options: { name?: string; baseline?: EvalReportComparison } = {},
): void {
  const dataset = report.targetKind === "dataset";
  const width = dataset ? DATASET_HEADER_LABEL_WIDTH : HEADER_LABEL_WIDTH;
  printHeader("Eval", options.name ?? report.definitionId, width);
  printHeader(dataset ? "Eval id" : "Target", report.target, width);
  printHeader(
    "Result",
    `${report.summary.passed}/${report.summary.records} passed (${
      formatPercent(report.summary.passRate)
    })`,
    width,
  );

  const reasons = groupGateFailureReasons(report.summary.gateFailures ?? []);

  if (report.summary.metrics.length > 0) printBlankLine();
  for (const metric of report.summary.metrics) {
    const total = metric.passed + metric.failed;
    printLine(
      `${brand("●")} ${metric.label ?? metric.name}: ${metric.passed}/${total} passed (${
        formatPercent(metric.passRate)
      })`,
    );
    printFailureReasons(reasons.byMetric.get(metric.name) ?? []);
  }
  printFailureReasons(reasons.unattached);

  const { baseline } = options;
  const notes = (report.exports ?? []).length > 0 || baseline !== undefined;
  if (notes) printBlankLine();

  for (const result of report.exports ?? []) {
    if (result.ok) {
      printLine(`Export ${result.exporterId}: ok`);
    } else {
      cliLogger.warn(`Export ${result.exporterId}: failed: ${result.error}`);
    }
  }

  if (baseline) {
    const direction = baseline.passRateDelta >= 0 ? "+" : "";
    printLine(
      `Baseline: ${baseline.regressed ? "regressed" : "ok"} (${direction}${
        Math.round(baseline.passRateDelta * 100)
      } pp pass rate)`,
    );
    if (baseline.newFailedExamples.length > 0) {
      cliLogger.warn(`New failed examples: ${baseline.newFailedExamples.join(", ")}`);
    }
  }
}

function createEvalCliBaseExportConfig(
  options: EvalOptions,
  registry: EvalReportExporterRegistry,
  config?: EvalRuntimeAuthConfig | null,
): EvalReportExportConfig | undefined {
  const exporterIds = resolveEvalExporterIds(options);
  if (exporterIds.length === 0) return undefined;
  const projectReference = resolveEvalRuntimeProjectSlug(config);

  return {
    registry,
    exporterIds,
    required: resolveEvalExportRequired(options),
    context: {
      ...(projectReference ? { projectReference } : {}),
      redaction: resolveEvalExportRedactionFromEnv(),
    },
  };
}

type EvalModelComparisonConfig = {
  baselineModel: string;
  candidateModels: string[];
  comparisonPolicy?: string;
  models: string[];
};

type ResolvedEvalModelComparisonConfig = {
  config: EvalModelComparisonConfig;
  policy: EvalModelComparisonPolicy;
};

function uniqueValues(values: string[]): string[] {
  return Array.from(new Set(values.map((value) => value.trim()).filter(Boolean)));
}

function readEvalCliEnv(name: string): string | undefined {
  try {
    const value = Deno.env.get(name);
    return value && value.trim().length > 0 ? value : undefined;
  } catch {
    return undefined;
  }
}

function parseEvalExporterList(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .split(/[,\s]+/)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

export function resolveEvalExporterIds(options: Pick<EvalOptions, "exporters">): string[] {
  if (options.exporters.length > 0) return uniqueValues(options.exporters);

  const envExporters = parseEvalExporterList(readEvalCliEnv(ENV_EVAL_EXPORTERS));
  if (envExporters.length > 0) return uniqueValues(envExporters);

  const legacyExporters = parseEvalExporterList(readEvalCliEnv(ENV_EVAL_EXPORT));
  if (legacyExporters.length > 0) return uniqueValues(legacyExporters);

  return readEvalCliEnv(ENV_MLFLOW_TRACKING_URI) ? ["mlflow"] : [];
}

export function resolveEvalExportRequired(
  options: Pick<EvalOptions, "requireExport">,
): boolean {
  return options.requireExport === true ||
    parseEvalExportBooleanEnv(ENV_EVAL_EXPORT_REQUIRED) === true;
}

function parseEvalExportBooleanEnv(name: string): boolean | undefined {
  const value = readEvalCliEnv(name)?.toLowerCase();
  if (value === undefined) return undefined;
  if (["1", "true", "yes", "on"].includes(value)) return true;
  if (["0", "false", "no", "off"].includes(value)) return false;
  return false;
}

function assignEvalExportBooleanEnv(
  redaction: EvalReportExportRedaction,
  key: keyof Pick<
    EvalReportExportRedaction,
    | "includeInputs"
    | "includeOutputs"
    | "includeReferences"
    | "includeTraces"
    | "includeMetricEvidence"
    | "includeMetricExplanations"
  >,
  envName: string,
): void {
  const value = parseEvalExportBooleanEnv(envName);
  if (value !== undefined) redaction[key] = value;
}

export function resolveEvalExportRedactionFromEnv(): EvalReportExportRedaction {
  const redaction: EvalReportExportRedaction = {};
  assignEvalExportBooleanEnv(redaction, "includeInputs", ENV_EVAL_EXPORT_INCLUDE_INPUTS);
  assignEvalExportBooleanEnv(redaction, "includeOutputs", ENV_EVAL_EXPORT_INCLUDE_OUTPUTS);
  assignEvalExportBooleanEnv(redaction, "includeReferences", ENV_EVAL_EXPORT_INCLUDE_REFERENCES);
  assignEvalExportBooleanEnv(redaction, "includeTraces", ENV_EVAL_EXPORT_INCLUDE_TRACES);
  assignEvalExportBooleanEnv(
    redaction,
    "includeMetricEvidence",
    ENV_EVAL_EXPORT_INCLUDE_METRIC_EVIDENCE,
  );
  assignEvalExportBooleanEnv(
    redaction,
    "includeMetricExplanations",
    ENV_EVAL_EXPORT_INCLUDE_METRIC_EXPLANATIONS,
  );

  const metadataAllowlist = parseEvalExporterList(
    readEvalCliEnv(ENV_EVAL_EXPORT_METADATA_ALLOWLIST),
  );
  if (metadataAllowlist.length > 0) redaction.metadataAllowlist = uniqueValues(metadataAllowlist);

  return redaction;
}

type EvalCliExtensionSetup = {
  loader: ExtensionLoader;
  exporterRegistry: EvalReportExporterRegistry;
};

function createEvalCliPrimeContracts(): {
  contracts: Record<string, unknown>;
  exporterRegistry: EvalReportExporterRegistry;
} {
  const exporterRegistry = createEvalReportExporterRegistry();
  return {
    exporterRegistry,
    contracts: {
      [LLMProviderRegistryName]: createLLMProviderRegistry(),
      [EvalReportExporterRegistryName]: exporterRegistry,
    },
  };
}

async function setupEvalCliExtensions(
  projectDir: string,
  config: VeryfrontConfig,
  exporterIds: string[],
): Promise<EvalCliExtensionSetup> {
  const primeContracts = createEvalCliPrimeContracts();
  const loader = await setupProjectCliExtensions({
    projectDir,
    config,
    logger: cliLogger.component("eval-extensions"),
    primeContracts: primeContracts.contracts,
    builtinExtensions: createEvalCliBuiltinExtensions(exporterIds),
    setupTimeoutMs: getEnvironmentConfig().extensionSetupTimeoutMs,
  });
  return { loader, exporterRegistry: primeContracts.exporterRegistry };
}

function resolveEvalModelComparisonConfig(
  options: EvalOptions,
): EvalModelComparisonConfig | undefined {
  const candidateModels = uniqueValues(options.candidateModels);
  const baselineModel = options.baselineModel?.trim();
  if (!baselineModel && candidateModels.length === 0) {
    if (options.comparisonPolicy) {
      throw new Error("--comparison-policy requires --baseline-model and --candidate-model.");
    }
    return undefined;
  }

  if (!baselineModel) {
    throw new Error("--baseline-model is required when using --candidate-model.");
  }
  if (candidateModels.length === 0) {
    throw new Error("--candidate-model is required when using --baseline-model.");
  }
  if (options.model) {
    throw new Error(
      "--model is for single eval runs. Use --baseline-model with --candidate-model for comparisons.",
    );
  }
  if (options.baseline || options.writeBaseline) {
    throw new Error(
      "--baseline and --write-baseline are for saved single-run reports, not model comparisons.",
    );
  }

  return {
    baselineModel,
    candidateModels: candidateModels.filter((model) => model !== baselineModel),
    ...(options.comparisonPolicy ? { comparisonPolicy: options.comparisonPolicy } : {}),
    models: uniqueValues([baselineModel, ...candidateModels]),
  };
}

async function outputEvalNotFound(id: string, evals: DiscoveredEval[]): Promise<1> {
  if (isJsonMode()) {
    await outputJson(createErrorEnvelope("eval", {
      code: "NOT_FOUND",
      slug: "eval-not-found",
      message: `Eval "${id}" not found`,
      context: { available: evals.map((item) => item.id) },
    }));
  } else {
    cliLogger.error(`Eval "${id}" not found.`);
    if (evals.length > 0) {
      cliLogger.info("Available evals:");
      for (const item of evals) cliLogger.info(`  - ${item.id}`);
    } else {
      cliLogger.info("No evals found. Create an eval file in evals/.");
    }
  }
  return 1;
}

async function outputAgentNotFound(agentId: string): Promise<1> {
  if (isJsonMode()) {
    await outputJson(createErrorEnvelope("eval", {
      code: "NOT_FOUND",
      slug: "eval-agent-not-found",
      message: `Agent "${agentId}" not found`,
    }));
  } else {
    cliLogger.error(`Agent "${agentId}" not found for eval target.`);
  }
  return 1;
}

async function outputToolNotFound(toolId: string): Promise<1> {
  if (isJsonMode()) {
    await outputJson(createErrorEnvelope("eval", {
      code: "NOT_FOUND",
      slug: "eval-tool-not-found",
      message: `Tool "${toolId}" not found`,
    }));
  } else {
    cliLogger.error(`Tool "${toolId}" not found for eval target.`);
  }
  return 1;
}

async function outputEvalUsageError(message: string): Promise<2> {
  if (isJsonMode()) {
    await outputJson(createErrorEnvelope("eval", {
      code: "USAGE_ERROR",
      slug: "eval-usage-error",
      message,
    }));
  } else {
    cliLogger.error(message);
  }
  return 2;
}

function evalDisplayName(evalItem: DiscoveredEval): string {
  return (evalItem.name || evalItem.id).replace(/^eval:/, "");
}

function createEvalReportCommandAdapters(input: {
  options: EvalOptions;
  config: EvalRuntimeAuthConfig | null | undefined;
  projectRuntime: ProjectAgentRuntimeDiscovery;
  modelComparisonAgent?: Agent;
  progress: EvalProgressReporter;
  /** Evals in run order, used to label suite progress as `[eval 2/3]`. */
  evalOrder?: DiscoveredEval[];
  /** Models in run order, used to label model comparison progress. */
  modelOrder?: string[];
}) {
  const { progress } = input;
  let runsStarted = 0;
  return {
    targets: {
      runEval: (evalItem: DiscoveredEval, options: {
        baseDir: string;
        runId: string;
        targetKind: EvalReport["targetKind"];
        targetAdapter: unknown;
        metadata: EvalReport["metadata"];
        selectedModel?: string;
      }) => {
        runsStarted += 1;
        const models = input.modelOrder ?? [];
        const evals = input.evalOrder ?? [];
        const name = options.selectedModel && models.length > 0
          ? `${evalDisplayName(evalItem)} (${options.selectedModel})`
          : evalDisplayName(evalItem);
        const count = models.length > 0 ? models.length : Math.max(evals.length, 1);
        const evalIndex = evals.indexOf(evalItem);
        progress.startEval({
          name,
          position: models.length > 0 || evalIndex < 0 ? runsStarted : evalIndex + 1,
          count,
        });
        return runWithProviderRequestObserver(
          { onRetry: (event) => progress.onRetry(event) },
          () =>
            runEval(evalItem.definition, {
              baseDir: options.baseDir,
              runId: options.runId,
              adapters: options.targetKind === "tool"
                ? { tool: options.targetAdapter as ReturnType<typeof createToolAdapter> }
                : options.targetKind === "agent"
                ? { agent: options.targetAdapter as ReturnType<typeof createAgentAdapter> }
                : {},
              metadata: options.metadata,
              recordTimeoutMs: resolveEvalRecordTimeoutMs(input.options),
              concurrency: input.options.concurrency,
              onProgress: (event) => progress.onEvent(event),
            }),
        );
      },
      resolveTarget: (evalItem: DiscoveredEval) => {
        const agentId = evalItem.definition.targetKind === "agent"
          ? resolveAgentTargetId(evalItem.definition.target)
          : undefined;
        const toolId = evalItem.definition.targetKind === "tool"
          ? resolveToolTargetId(evalItem.definition.target)
          : undefined;
        const agent = agentId ? input.projectRuntime.agents.get(agentId) : undefined;
        const tool = toolId ? input.projectRuntime.tools.get(toolId) : undefined;
        if (agentId && !agent) throw new Error(`Agent "${agentId}" not found for eval target.`);
        if (toolId && !tool) throw new Error(`Tool "${toolId}" not found for eval target.`);
        return {
          targetKind: evalItem.definition.targetKind,
          target: evalItem.definition.target,
          targetAdapter: evalItem.definition.targetKind === "tool"
            ? createToolAdapter(tool!, createEvalToolExecutionContext(input.config))
            : evalItem.definition.targetKind === "agent"
            ? createAgentAdapter(agent!, input.options)
            : undefined,
        };
      },
      createModelTargetAdapter: (model: string) => {
        const options = { ...input.options, model };
        if (!input.modelComparisonAgent) {
          throw new Error("Model comparison agent is not configured.");
        }
        return createAgentAdapter(input.modelComparisonAgent, options);
      },
    },
    artifacts: {
      readTextFile: (path: string) => Deno.readTextFile(path),
      writeTextFileEnsuringDir,
    },
    billing: {
      runWithGatewayBillingGroup: (billingGroupId: string, operation: () => Promise<EvalReport>) =>
        runEvalWithGatewayBillingGroup(billingGroupId, operation, {
          onFinalize: () => progress.setPhase("finalizing usage"),
          beforeWarning: () => progress.stop(),
        }),
    },
    exporters: {
      exportReport: (report: EvalReport, config?: EvalReportExportConfig) =>
        exportEvalReportForCli(report, config),
    },
  };
}

export async function runEvalCommand(
  options: EvalOptions,
  dependencies: EvalCommandDependencies = {},
): Promise<number | undefined> {
  const projectDir = options.projectDir ?? Deno.cwd();
  const discoverRuntime = dependencies.discoverProjectAgentRuntime ?? discoverProjectAgentRuntime;

  const progress = dependencies.createProgressReporter?.() ?? createEvalProgressReporter();
  try {
    return await runEvalCommandWithProgress(
      options,
      projectDir,
      discoverRuntime,
      progress,
      dependencies,
    );
  } finally {
    progress.stop();
  }
}

async function runEvalCommandWithProgress(
  options: EvalOptions,
  projectDir: string,
  discoverRuntime: typeof discoverProjectAgentRuntime,
  progress: EvalProgressReporter,
  dependencies: EvalCommandDependencies,
): Promise<number | undefined> {
  // The linked-login check waits until the selected evals may call a model
  // (`beforeEvalRun` below): listing, usage errors and model-free dataset evals
  // make no Cloud request, so an expired login must not stop them.
  const authOptions = { checkLinkedLogin: false };
  return await withProjectSourceContext(projectDir, async (context) => {
    const { adapter, config, configCacheKey } = context;
    const runtimeAuth = await (dependencies.hydrateEvalRuntimeAuth ?? hydrateEvalRuntimeAuth)(
      projectDir,
      config,
      authOptions,
    );
    // Runs only once a run is certain and it can reach a model: listing,
    // usage errors, and model-free dataset evals never send a model request.
    // A linked project's expired stored login stops the run here; otherwise a
    // missing project is reported.
    const beforeEvalRun = async (definitions: readonly EvalDefinition[]) => {
      if (!evalRunMayCallModel(definitions)) return;
      await assertLinkedLoginAccepted(runtimeAuth);
      // JSON output must stay machine-readable.
      if (isJsonMode()) return;
      const warning = formatMissingEvalProjectWarning(runtimeAuth);
      if (warning) cliLogger.warn(warning);
    };

    const projectRuntime = await discoverRuntime({
      projectDir,
      adapter,
      config,
      fsAdapter: adapter.fs,
      cacheKey: configCacheKey,
      verbose: options.debug,
      // The CLI executes source from the operator-selected local project.
      allowHostProjectCodeExecution: true,
    });
    const evals = getDiscoveredEvals(projectRuntime);

    if (options.debug) {
      for (const error of projectRuntime.errors) {
        cliLogger.warn(`Eval discovery warning: ${error.file}: ${error.error.message}`);
      }
    }

    if (options.list) {
      const listedEvals = listEvals(evals, projectDir);
      if (isJsonMode()) {
        await outputJson(createSuccessEnvelope("eval", {
          evals: listedEvals,
          errors: projectRuntime.errors.map((error) => ({
            filePath: error.file,
            error: error.error.message,
          })),
        }));
        return undefined;
      }

      if (listedEvals.length === 0) {
        cliLogger.info("No evals found.");
        return undefined;
      }

      cliLogger.info("Evals:");
      for (const item of listedEvals) {
        cliLogger.info(`  - ${item.id} (${item.target})`);
      }
      return undefined;
    }

    try {
      resolveEvalRecordTimeoutMs(options);
    } catch (error) {
      return await outputEvalUsageError(error instanceof Error ? error.message : String(error));
    }

    if (resolveEvalExportRequired(options) && resolveEvalExporterIds(options).length === 0) {
      return await outputEvalUsageError(
        "--require-export requires --export <id> or a configured eval exporter.",
      );
    }

    if (!options.id) {
      const invalidOption = unsupportedEvalSuiteOption(options);
      if (invalidOption) return await outputEvalUsageError(invalidOption);

      if (evals.length === 0) {
        if (isJsonMode()) {
          await outputJson(createSuccessEnvelope("eval", {
            suite: null,
            errors: projectRuntime.errors.map((error) => ({
              filePath: error.file,
              error: error.error.message,
            })),
          }));
        } else {
          cliLogger.info("No evals found.");
        }
        return 0;
      }

      await beforeEvalRun(evals.map((item) => item.definition));
      const selectedExporterIds = resolveEvalExporterIds(options);
      const extensionSetup = await setupEvalCliExtensions(
        projectDir,
        config,
        selectedExporterIds,
      );
      try {
        return await runWithProjectAgentRuntime(
          projectRuntime,
          async () => {
            const outcome = await runEvalReport(
              {
                kind: "suite",
                projectDir,
                frameworkVersion: VERSION,
                ...(options.datasetBase ? { datasetBase: options.datasetBase } : {}),
                ...(options.reportDir ? { reportDir: options.reportDir } : {}),
                ...(options.junit ? { junit: options.junit } : {}),
                exportConfig: createEvalCliBaseExportConfig(
                  options,
                  extensionSetup.exporterRegistry,
                  config,
                ),
                provenance: await resolveEvalRunProvenance({
                  projectDir,
                  frameworkVersion: VERSION,
                }),
                evalItems: evals,
              },
              createEvalReportCommandAdapters({
                options,
                config,
                projectRuntime,
                progress,
                evalOrder: sortEvals(evals),
              }),
            );
            progress.stop();

            if (outcome.kind !== "suite") {
              throw new Error(`Unexpected eval report outcome: ${outcome.kind}`);
            }
            if (isJsonMode()) {
              await outputJson(createSuccessEnvelope("eval", {
                suite: outcome.suite,
                artifacts: outcome.artifacts,
              }));
            } else {
              for (const [index, child] of (outcome.outputHints.children ?? []).entries()) {
                if (index > 0) printBlankLine();
                if (child.kind === "report") {
                  printReport(child.report, { name: child.name });
                } else {
                  cliLogger.error(`Eval ${child.evalId}: ${child.error}`);
                }
              }
              printBlankLine();
              printLine(`Eval suite: ${outcome.suite.passed}/${outcome.suite.total} passed`);
              printArtifact("Report", outcome.outputHints.reportMarkdown);
              if (outcome.outputHints.junit) printArtifact("JUnit", outcome.outputHints.junit);
            }
            return outcome.exitCode;
          },
        );
      } finally {
        await releaseProjectCliExtensions(extensionSetup.loader);
      }
    }

    const evalId = normalizeEvalCliId(options.id);
    const evalItem = findEvalForCliId(evals, options.id);
    if (!evalItem) {
      return await outputEvalNotFound(evalId, evals);
    }

    let modelComparisonConfig: ResolvedEvalModelComparisonConfig | undefined;
    try {
      modelComparisonConfig = await createResolvedEvalModelComparisonConfig(
        projectDir,
        options,
      );
    } catch (error) {
      return await outputEvalUsageError(error instanceof Error ? error.message : String(error));
    }

    if (evalItem.definition.targetKind !== "agent") {
      if (modelComparisonConfig) {
        return await outputEvalUsageError(
          "Model comparison flags are only supported for agent evals.",
        );
      }
      if (options.model || options.maxOutputTokens) {
        return await outputEvalUsageError(
          "--model and --max-output-tokens are only supported for agent evals.",
        );
      }
    }

    const selectedExporterIds = resolveEvalExporterIds(options);
    const extensionSetup = await setupEvalCliExtensions(
      projectDir,
      config,
      selectedExporterIds,
    );

    try {
      const agentId = evalItem.definition.targetKind === "agent"
        ? resolveAgentTargetId(evalItem.definition.target)
        : undefined;
      const toolId = evalItem.definition.targetKind === "tool"
        ? resolveToolTargetId(evalItem.definition.target)
        : undefined;
      const agent = agentId ? projectRuntime.agents.get(agentId) : undefined;
      const tool = toolId ? projectRuntime.tools.get(toolId) : undefined;

      if (agentId && !agent) {
        return await outputAgentNotFound(agentId);
      }
      if (toolId && !tool) {
        return await outputToolNotFound(toolId);
      }
      await beforeEvalRun([evalItem.definition]);

      if (modelComparisonConfig) {
        return await runWithProjectAgentRuntime(
          projectRuntime,
          async () => {
            const outcome = await runEvalReport(
              {
                kind: "model-comparison",
                projectDir,
                frameworkVersion: VERSION,
                ...(options.datasetBase ? { datasetBase: options.datasetBase } : {}),
                ...(options.reportDir ? { reportDir: options.reportDir } : {}),
                ...(options.report ? { report: options.report } : {}),
                exportConfig: createEvalCliBaseExportConfig(
                  options,
                  extensionSetup.exporterRegistry,
                  config,
                ),
                provenance: await resolveEvalRunProvenance({
                  projectDir,
                  frameworkVersion: VERSION,
                }),
                evalItem,
                target: evalItem.definition.target,
                baselineModel: modelComparisonConfig.config.baselineModel,
                candidateModels: modelComparisonConfig.config.candidateModels,
                comparisonPolicy: modelComparisonConfig.policy,
                ...(options.maxOutputTokens !== undefined
                  ? { maxOutputTokens: options.maxOutputTokens }
                  : {}),
              },
              createEvalReportCommandAdapters({
                options,
                config,
                projectRuntime,
                modelComparisonAgent: agent!,
                progress,
                modelOrder: modelComparisonConfig.config.models,
              }),
            );
            progress.stop();

            if (outcome.kind !== "model-comparison") {
              throw new Error(`Unexpected eval report outcome: ${outcome.kind}`);
            }
            if (isJsonMode()) {
              await outputJson(createSuccessEnvelope("eval", {
                reports: outcome.reports,
                comparison: outcome.comparison,
                artifacts: outcome.artifacts,
              }));
            } else {
              for (const [index, model] of (outcome.outputHints.models ?? []).entries()) {
                if (index > 0) printBlankLine();
                printHeader("Model", model.model);
                printReport(model.report, { name: evalItem.name });
              }
              const recommendation = outcome.comparison.recommendation;
              printBlankLine();
              printLine(
                `Recommendation: ${recommendation.decision}${
                  recommendation.model ? ` (${recommendation.model})` : ""
                }`,
              );
              for (const reason of recommendation.reasons) {
                printLine(`  - ${reason}`);
              }
              printBlankLine();
              if (outcome.outputHints.comparisonJson) {
                printArtifact("Comparison", outcome.outputHints.comparisonJson);
              }
              if (outcome.outputHints.comparisonMarkdown) {
                printArtifact("Comparison markdown", outcome.outputHints.comparisonMarkdown);
              }
              if (outcome.outputHints.report) {
                printArtifact("Report JSON", outcome.outputHints.report);
              }
            }
            return outcome.exitCode;
          },
        );
      }

      const targetAdapter = evalItem.definition.targetKind === "tool"
        ? createToolAdapter(tool!, createEvalToolExecutionContext(config))
        : evalItem.definition.targetKind === "agent"
        ? createAgentAdapter(agent!, options)
        : undefined;
      const outcome = await runWithProjectAgentRuntime(
        projectRuntime,
        async () =>
          await runEvalReport(
            {
              kind: "single",
              projectDir,
              frameworkVersion: VERSION,
              ...(options.datasetBase ? { datasetBase: options.datasetBase } : {}),
              ...(options.reportDir ? { reportDir: options.reportDir } : {}),
              ...(options.report ? { report: options.report } : {}),
              ...(options.junit ? { junit: options.junit } : {}),
              ...(options.baseline ? { baseline: options.baseline } : {}),
              ...(options.writeBaseline ? { writeBaseline: options.writeBaseline } : {}),
              baselinePolicy: createEvalBaselineComparisonPolicy(options),
              exportConfig: createEvalCliBaseExportConfig(
                options,
                extensionSetup.exporterRegistry,
                config,
              ),
              provenance: await resolveEvalRunProvenance({
                projectDir,
                frameworkVersion: VERSION,
              }),
              evalItem,
              targetKind: evalItem.definition.targetKind,
              target: evalItem.definition.target,
              targetAdapter,
              ...(options.model ? { selectedModel: options.model } : {}),
              ...(options.maxOutputTokens !== undefined
                ? { maxOutputTokens: options.maxOutputTokens }
                : {}),
            },
            createEvalReportCommandAdapters({
              options,
              config,
              projectRuntime,
              progress,
            }),
          ),
      );
      progress.stop();

      if (outcome.kind !== "single") {
        throw new Error(`Unexpected eval report outcome: ${outcome.kind}`);
      }
      if (isJsonMode()) {
        await outputJson(createSuccessEnvelope("eval", {
          report: outcome.report,
          summary: outcome.summary,
          baseline: outcome.baseline,
          artifacts: outcome.artifacts,
        }));
      } else {
        printReport(outcome.report, {
          name: evalItem.name,
          ...(outcome.baseline ? { baseline: outcome.baseline } : {}),
        });
        printBlankLine();
        printArtifact("Report", outcome.outputHints.reportMarkdown);
        if (outcome.outputHints.report) printArtifact("Report JSON", outcome.outputHints.report);
        if (outcome.outputHints.junit) printArtifact("JUnit", outcome.outputHints.junit);
        if (outcome.outputHints.baselineWritten) {
          printArtifact("Baseline written", outcome.outputHints.baselineWritten);
        }
      }

      return outcome.exitCode;
    } finally {
      await releaseProjectCliExtensions(extensionSetup.loader);
    }
  }, authOptions);
}

export async function evalCommand(options: EvalOptions): Promise<void> {
  // Seal the operator's exported Veryfront API origin before project config or
  // agent modules load, so a staging, VPN, or self-hosted API that resolves to
  // a private address stays reachable while project code cannot widen the set.
  trustOperatorConfiguredVeryfrontApiOrigins();
  const exitCode = await runEvalCommand(options);
  if (typeof exitCode === "number") {
    return exitProcessAfterOutput(exitCode);
  }
}
