import { defineSchema } from "#veryfront/schemas/index.ts";
import { snapshotBoundedJsonValue } from "#veryfront/schemas/json-value.ts";
import type { Schema } from "#veryfront/extensions/schema/index.ts";
import type { JsonValue } from "#veryfront/schemas/index.ts";
import { metrics } from "#veryfront/metrics/index.ts";
import type { ExecutorMetricSample } from "#veryfront/metrics/executor-sink.ts";
import { runWithoutRequestContext } from "#veryfront/platform/adapters/fs/veryfront/request-context.ts";
import { runWithRuntimeRequestContext } from "#veryfront/platform/runtime-request-context.ts";
import { runWithTrustedProjectEnv } from "#veryfront/server/project-env/storage.ts";
import { serverLogger } from "#veryfront/utils/logger/logger.ts";
import {
  EXECUTOR_METRICS_MAX_BATCH_SAMPLES,
  EXECUTOR_METRICS_OPERATION,
  isAcceptableExecutorMetric,
} from "./executor-metrics-exporter.ts";
import type { ExecutorBinding } from "../executor/protocol.ts";
import { getExecutorBindingSchema } from "../executor/protocol.ts";
import type { ExecutorOperation, ExecutorOperationContext } from "../executor/channel.ts";

/** What one run may add to the host: a burst, then a steady rate. */
const RUN_BURST_SAMPLES = 500;
const RUN_SAMPLES_PER_SECOND = 100;
const RUN_MAX_SERIES = 200;

const getSampleSchema = defineSchema((v) =>
  v.object({
    kind: v.enum(["counter", "histogram", "gauge"] as const),
    name: v.string().min(1).max(128),
    value: v.number(),
    attributes: v.record(
      v.string().min(1).max(128),
      v.union([v.string().max(256), v.number(), v.boolean()]),
    ),
  }).strict()
);
const getRequestSchema = defineSchema((v) =>
  v.object({ samples: v.array(getSampleSchema()).min(1).max(EXECUTOR_METRICS_MAX_BATCH_SAMPLES) })
    .strict()
);

function parse<T>(schema: Schema<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new TypeError("Invalid executor metrics data");
  return result.data;
}

// Typed, ordered pairs: `{a: 1}` and `{a: "1"}` are different series, as they are in the metrics module.
function seriesKey(sample: ExecutorMetricSample): string {
  const keys = Object.keys(sample.attributes).sort((left, right) => left.localeCompare(right));
  return JSON.stringify([sample.name, keys.map((key) => [key, sample.attributes[key]])]);
}

/**
 * Host-side recorder: files the sample under the admitted project, never under a
 * project label the sample carries. The metrics module strips those labels,
 * refuses reserved names and applies its name, label, series and sample limits.
 */
export function recordProjectMetric(
  projectId: string,
  sample: ExecutorMetricSample,
  projectToken = "",
): void {
  // The admitted project replaces any ambient request identity, which the metrics module prefers.
  runWithoutRequestContext(() =>
    runWithRuntimeRequestContext(
      { projectSlug: "", projectId, token: projectToken, productionMode: true },
      () =>
        runWithTrustedProjectEnv({}, { projectId }, () => {
          metrics[sample.kind](sample.name, sample.value, sample.attributes);
        }),
    )
  );
}

export interface ExecutorMetricsBrokerOptions {
  expectedBinding: ExecutorBinding;
  /** The admitted run's project, fixed by the host, never taken from the executor. */
  projectId: string;
  /** Host-owned credential of the admitted project, never supplied by a sample. */
  projectToken?: string;
  record?: (projectId: string, sample: ExecutorMetricSample) => void;
  now?: () => number;
}

export function createExecutorMetricsBroker(
  options: ExecutorMetricsBrokerOptions,
): ReadonlyMap<string, ExecutorOperation> {
  const expected = Object.freeze(getExecutorBindingSchema().parse(options.expectedBinding));
  const projectId = options.projectId;
  const projectToken = options.projectToken ?? "";
  const record = options.record ??
    ((projectId: string, sample: ExecutorMetricSample) =>
      recordProjectMetric(projectId, sample, projectToken));
  const now = options.now ?? Date.now;
  const series = new Set<string>();
  let tokens = RUN_BURST_SAMPLES;
  let refilledAt = now();
  let warned = false;
  const warnOnce = (reason: string) => {
    if (warned) return;
    warned = true;
    serverLogger.warn("metrics: executor samples were dropped", { reason });
  };

  const operation: ExecutorOperation = {
    mode: "unary",
    handle(value: unknown, context: ExecutorOperationContext): JsonValue {
      const binding = context.binding;
      if (
        binding.allocationId !== expected.allocationId ||
        binding.generation !== expected.generation ||
        binding.invocationId !== expected.invocationId
      ) throw new TypeError("Executor metrics are not authorized");
      const request = parse(getRequestSchema(), value);
      const current = now();
      tokens = Math.min(
        RUN_BURST_SAMPLES,
        tokens + ((current - refilledAt) / 1_000) * RUN_SAMPLES_PER_SECOND,
      );
      refilledAt = current;
      let accepted = 0;
      let dropped = 0;
      for (const sample of request.samples) {
        const key = seriesKey(sample);
        if (
          tokens < 1 || !isAcceptableExecutorMetric(sample) ||
          (!series.has(key) && series.size >= RUN_MAX_SERIES)
        ) {
          dropped++;
          continue;
        }
        tokens -= 1;
        series.add(key);
        try {
          record(projectId, sample);
          accepted++;
        } catch {
          dropped++;
        }
      }
      if (dropped > 0) warnOnce("run-limits");
      const result = snapshotBoundedJsonValue({ accepted, dropped });
      if (!result.success) throw new TypeError("Invalid executor metrics data");
      return result.value;
    },
  };
  return new Map([[EXECUTOR_METRICS_OPERATION, operation]]);
}
