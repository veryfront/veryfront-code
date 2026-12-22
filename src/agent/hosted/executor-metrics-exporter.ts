import {
  type ExecutorMetricSample,
  installExecutorMetricsSink,
} from "#veryfront/metrics/executor-sink.ts";
import { serverLogger } from "#veryfront/utils/logger/logger.ts";
import type { ExecutorChannel } from "../executor/channel.ts";

/** Executor-to-host operation that carries one batch of project metric samples. */
export const EXECUTOR_METRICS_OPERATION = "metrics.record";

export const EXECUTOR_METRICS_MAX_BATCH_SAMPLES = 100;
const MAX_BATCH_BYTES = 256 * 1_024;
const MAX_ATTRIBUTES = 16;
const MAX_ATTRIBUTE_VALUE_LENGTH = 256;
const MAX_QUEUED_SAMPLES = 1_000;
// Short, because a run can end right after its last sample.
const FLUSH_DELAY_MS = 200;
const DRAIN_TIMEOUT_MS = 2_000;
const METRIC_NAME = /^[A-Za-z_][A-Za-z0-9_.:]{0,127}$/;
const LABEL_KEY = /^[A-Za-z_][A-Za-z0-9_.]{0,127}$/;
const encoder = new TextEncoder();

/** The name, value and label bounds both sides apply to one sample. */
export function isAcceptableExecutorMetric(sample: ExecutorMetricSample): boolean {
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

function toPayload(sample: ExecutorMetricSample) {
  const { kind, name, value, attributes } = sample;
  return { kind, name, value, attributes: { ...attributes } };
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

  // A batch stays under the sample count and the channel's frame size, so one
  // valid sample is never lost with an oversized neighbour.
  const takeBatch = () => {
    const batch: ReturnType<typeof toPayload>[] = [];
    let bytes = 0;
    while (queue.length > 0 && batch.length < EXECUTOR_METRICS_MAX_BATCH_SAMPLES) {
      const payload = toPayload(queue[0]!);
      const size = encoder.encode(JSON.stringify(payload)).byteLength;
      if (batch.length > 0 && bytes + size > MAX_BATCH_BYTES) break;
      queue.shift();
      batch.push(payload);
      bytes += size;
    }
    return batch;
  };

  const flush = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    sending = sending.then(async () => {
      while (queue.length > 0 && !options.signal.aborted) {
        const samples = takeBatch();
        try {
          await options.channel.request(EXECUTOR_METRICS_OPERATION, { samples }, {
            signal: options.signal,
          });
        } catch {
          warnOnce("channel-unavailable");
        }
      }
    });
  };
  const sink = (sample: ExecutorMetricSample): void => {
    if (options.signal.aborted) return;
    // One invalid sample must not take its batch with it.
    if (!isAcceptableExecutorMetric(sample)) {
      warnOnce("invalid-sample");
      return;
    }
    if (queue.length >= MAX_QUEUED_SAMPLES) {
      warnOnce("queue-full");
      return;
    }
    queue.push(sample);
    if (queue.length >= EXECUTOR_METRICS_MAX_BATCH_SAMPLES) {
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
