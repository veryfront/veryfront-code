import { defineSchema } from "#veryfront/schemas/index.ts";
import { snapshotBoundedJsonValue } from "#veryfront/schemas/json-value.ts";
import type { Schema } from "#veryfront/extensions/schema/index.ts";
import type { JsonValue } from "#veryfront/schemas/index.ts";
import { metrics } from "#veryfront/metrics/index.ts";
import {
  type ExecutorMetricSample,
  installExecutorMetricsSink,
} from "#veryfront/metrics/executor-sink.ts";
import { runWithoutRequestContext } from "#veryfront/platform/adapters/fs/veryfront/request-context.ts";
import { runWithRuntimeRequestContext } from "#veryfront/platform/runtime-request-context.ts";
import { runWithTrustedProjectEnv } from "#veryfront/server/project-env/storage.ts";
import { serverLogger } from "#veryfront/utils/logger/logger.ts";
import type { ExecutorBinding } from "../executor/protocol.ts";
import { getExecutorBindingSchema } from "../executor/protocol.ts";
import type {
  ExecutorChannel,
  ExecutorOperation,
  ExecutorOperationContext,
} from "../executor/channel.ts";

/** Executor-to-host operation that carries one batch of project metric samples. */
export const EXECUTOR_METRICS_OPERATION = "metrics.record";

const MAX_BATCH_SAMPLES = 100;
const MAX_ATTRIBUTES = 16;
const MAX_QUEUED_SAMPLES = 1_000;
// Short, because a run can end right after its last sample.
const FLUSH_DELAY_MS = 200;
const DRAIN_TIMEOUT_MS = 2_000;
/** What one run may add to the host: a burst, then a steady rate. */
const RUN_BURST_SAMPLES = 500;
const RUN_SAMPLES_PER_SECOND = 100;
const RUN_MAX_SERIES = 200;
const METRIC_NAME = /^[A-Za-z_][A-Za-z0-9_.:]{0,127}$/;
const LABEL_KEY = /^[A-Za-z_][A-Za-z0-9_.]{0,127}$/;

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
  v.object({ samples: v.array(getSampleSchema()).min(1).max(MAX_BATCH_SAMPLES) }).strict()
);

function parse<T>(schema: Schema<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new TypeError("Invalid executor metrics data");
  return result.data;
}

const MAX_ATTRIBUTE_VALUE_LENGTH = 256;

function isAcceptable(sample: ExecutorMetricSample): boolean {
  if (!METRIC_NAME.test(sample.name) || !Number.isFinite(sample.value)) return false;
  const keys = Object.keys(sample.attributes);
  if (keys.length > MAX_ATTRIBUTES) return false;
  return keys.every((key) => {
    const value = sample.attributes[key];
    return LABEL_KEY.test(key) &&
      (typeof value !== "string" || value.length <= MAX_ATTRIBUTE_VALUE_LENGTH) &&
      (typeof value !== "number" || Number.isFinite(value));
  });
}

function seriesKey(sample: ExecutorMetricSample): string {
  const keys = Object.keys(sample.attributes).sort();
  return `${sample.name}\u0000${
    keys.map((key) => `${key}=${String(sample.attributes[key])}`).join("\u0001")
  }`;
}

/**
 * Host-side recorder: files the sample under the admitted project, never under a
 * project label the sample carries. The metrics module strips those labels,
 * refuses reserved names and applies its name, label, series and sample limits.
 */
export function recordProjectMetric(projectId: string, sample: ExecutorMetricSample): void {
  // The admitted project replaces any ambient request identity, which the metrics module prefers.
  runWithoutRequestContext(() =>
    runWithRuntimeRequestContext(
      { projectSlug: "", projectId, token: "", productionMode: true },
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
  record?: (projectId: string, sample: ExecutorMetricSample) => void;
  now?: () => number;
}

export function createExecutorMetricsBroker(
  options: ExecutorMetricsBrokerOptions,
): ReadonlyMap<string, ExecutorOperation> {
  const expected = Object.freeze(getExecutorBindingSchema().parse(options.expectedBinding));
  const projectId = options.projectId;
  const record = options.record ?? recordProjectMetric;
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
          tokens < 1 || !isAcceptable(sample) ||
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

export interface ExecutorMetricsExporterOptions {
  channel: Pick<ExecutorChannel, "request">;
  signal: AbortSignal;
  flushDelayMs?: number;
}

/**
 * Executor-side: forward each sample to the host over the run's channel. It
 * fails closed: when the channel refuses a batch, the batch is dropped with one
 * warning, and nothing is ever exported from the executor directly.
 */
export function installExecutorMetricsExporter(
  options: ExecutorMetricsExporterOptions,
): () => void {
  const queue: ExecutorMetricSample[] = [];
  const delay = options.flushDelayMs ?? FLUSH_DELAY_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let sending: Promise<void> = Promise.resolve();
  let warned = false;
  const warnOnce = (reason: string) => {
    if (warned) return;
    warned = true;
    serverLogger.warn("metrics: samples from this executor are not exported", { reason });
  };

  const flush = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    sending = sending.then(async () => {
      while (queue.length > 0 && !options.signal.aborted) {
        const samples = queue.splice(0, MAX_BATCH_SAMPLES);
        try {
          await options.channel.request(
            EXECUTOR_METRICS_OPERATION,
            {
              samples: samples.map(({ kind, name, value, attributes }) => ({
                kind,
                name,
                value,
                attributes: { ...attributes },
              })),
            },
            { signal: options.signal },
          );
        } catch {
          warnOnce("channel-unavailable");
        }
      }
    });
  };
  const sink = (sample: ExecutorMetricSample): void => {
    if (options.signal.aborted) return;
    // One invalid sample must not take its batch with it.
    if (!isAcceptable(sample)) {
      warnOnce("invalid-sample");
      return;
    }
    if (queue.length >= MAX_QUEUED_SAMPLES) {
      warnOnce("queue-full");
      return;
    }
    queue.push(sample);
    if (queue.length >= MAX_BATCH_SAMPLES) {
      flush();
      return;
    }
    if (timer === undefined) {
      timer = setTimeout(flush, delay);
      (timer as { unref?: () => void }).unref?.();
    }
  };
  const drain = async (): Promise<void> => {
    if (options.signal.aborted) return;
    flush();
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        sending,
        new Promise<void>((resolve) => {
          timeout = setTimeout(resolve, DRAIN_TIMEOUT_MS);
        }),
      ]);
    } finally {
      clearTimeout(timeout);
    }
  };
  const uninstall = installExecutorMetricsSink(sink, drain);
  const stop = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    queue.length = 0;
    uninstall();
  };
  options.signal.addEventListener("abort", stop, { once: true });
  return stop;
}
