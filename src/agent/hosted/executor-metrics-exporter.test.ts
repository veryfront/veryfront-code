import {
  drainExecutorMetrics,
  type ExecutorMetricSample,
  getExecutorMetricsSink,
} from "#veryfront/metrics/executor-sink.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  installExecutorMetricsExporter,
  isAcceptableExecutorMetric,
} from "./executor-metrics-exporter.ts";

const sample: ExecutorMetricSample = {
  name: "calls.total",
  kind: "counter",
  value: 1,
  attributes: {},
};

describe("executor metrics exporter", () => {
  it("checks count, key and value bounds independently", () => {
    const attributes = Object.fromEntries(
      Array.from({ length: 16 }, (_, i) => ["label" + i, "x".repeat(256)]),
    );
    assert(isAcceptableExecutorMetric({ ...sample, attributes }));
    assert(!isAcceptableExecutorMetric({ ...sample, attributes: { ...attributes, extra: true } }));
    const invalidAttributes: ExecutorMetricSample["attributes"][] = [{ "bad-key": true }, {
      label: "x".repeat(257),
    }, { label: Infinity }];
    for (const invalid of invalidAttributes) {
      assert(!isAcceptableExecutorMetric({ ...sample, attributes: invalid }));
    }
    assert(!isAcceptableExecutorMetric({ ...sample, value: NaN }));
  });

  it("keeps the first 1000 queued samples in ordered batches of 100 and admits new samples after drain", async () => {
    const batches: unknown[] = [];
    const controller = new AbortController();
    const stop = installExecutorMetricsExporter({
      signal: controller.signal,
      channel: {
        request(_operation, input) {
          batches.push(input);
          return Promise.resolve(null);
        },
      },
    });
    try {
      const record = getExecutorMetricsSink();
      assert(record);
      const samples = Array.from({ length: 1001 }, (_, value) => ({ ...sample, value }));
      samples.forEach(record);
      await drainExecutorMetrics();
      assertEquals(
        batches,
        Array.from({ length: 10 }, (_, i) => ({ samples: samples.slice(i * 100, i * 100 + 100) })),
      );
      record(sample);
      await drainExecutorMetrics();
      assertEquals(batches.length, 11);
      assertEquals(batches[10], { samples: [sample] });
    } finally {
      stop();
    }
  });

  it("stops a pending flush and ignores retained sink calls after cancellation", async () => {
    const controller = new AbortController();
    let sends = 0;
    const stop = installExecutorMetricsExporter({
      signal: controller.signal,
      channel: {
        request() {
          sends++;
          return Promise.resolve(null);
        },
      },
    });
    try {
      const record = getExecutorMetricsSink();
      assert(record);
      record(sample);
      const drained = drainExecutorMetrics();
      controller.abort();
      record(sample);
      await drained;
      assertEquals(sends, 0);
      assertEquals(getExecutorMetricsSink(), undefined);
    } finally {
      stop();
    }
  });
});
