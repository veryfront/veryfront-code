/**
 * Log fields for an SSR "overloaded" refusal (a 503 answered with the
 * framework's unavailable page).
 *
 * The refusal itself is a framework error with a fixed slug and a
 * framework-authored detail. When the cause is a hosted configuration
 * evaluation failure, its context also carries the evaluator's enum code,
 * phase and reason; only those known enum values are copied, never the
 * configuration file name, source location or any project data.
 *
 * @module rendering/ssr-refusal-diagnostics
 */

import { RenderPipelineTimeoutError } from "./utils/stream-utils.ts";
import { VeryfrontError } from "#veryfront/errors";
import type {
  DeclarativeConfigErrorCode,
  DeclarativeConfigErrorPhase,
} from "#veryfront/config/declarative-evaluator.ts";
import type { DeclarativeConfigWorkerInfrastructureReason } from "#veryfront/config/declarative-config-error.ts";

const MAX_DETAIL_LENGTH = 200;

const CONFIG_EVALUATION_CODES: readonly DeclarativeConfigErrorCode[] = [
  "evaluator-unavailable",
  "parser-unavailable",
];
const CONFIG_EVALUATION_PHASES: readonly DeclarativeConfigErrorPhase[] = [
  "input",
  "worker",
  "parse",
];
const CONFIG_EVALUATION_REASONS:
  readonly (DeclarativeConfigWorkerInfrastructureReason | "crypto-unavailable" | "parser-load")[] =
    [
      "crypto-unavailable",
      "parser-load",
      "worker-aborted",
      "worker-overloaded",
      "worker-protocol",
      "worker-memory-limit-unavailable",
      "worker-timeout",
      "worker-unavailable",
    ];

export interface SSRRefusalLogFields {
  errorSlug: string;
  detail?: string;
  configEvaluation?: {
    code: string;
    phase: string;
    reason: string;
    retryable?: boolean;
  };
}

function knownValue(value: unknown, allowed: readonly string[]): string | undefined {
  return typeof value === "string" && allowed.includes(value) ? value : undefined;
}

function configEvaluationFields(context: unknown): SSRRefusalLogFields["configEvaluation"] {
  if (typeof context !== "object" || context === null) return undefined;
  const record = context as Record<string, unknown>;
  const code = knownValue(record.code, CONFIG_EVALUATION_CODES);
  const phase = knownValue(record.phase, CONFIG_EVALUATION_PHASES);
  const reason = knownValue(record.reason, CONFIG_EVALUATION_REASONS);
  if (!code || !phase || !reason) return undefined;
  return {
    code,
    phase,
    reason,
    ...(typeof record.retryable === "boolean" ? { retryable: record.retryable } : {}),
  };
}

/** Structured, data-free fields that explain why SSR refused a render with 503. */
export function ssrRefusalLogFields(error: Error): SSRRefusalLogFields {
  if (error instanceof RenderPipelineTimeoutError) return { errorSlug: "render-pipeline-timeout" };
  if (!(error instanceof VeryfrontError)) return { errorSlug: "unknown" };
  const detail = typeof error.detail === "string" && error.detail.length > 0
    ? error.detail.slice(0, MAX_DETAIL_LENGTH)
    : undefined;
  const configEvaluation = configEvaluationFields(error.context);
  return {
    errorSlug: error.slug,
    ...(detail ? { detail } : {}),
    ...(configEvaluation ? { configEvaluation } : {}),
  };
}
