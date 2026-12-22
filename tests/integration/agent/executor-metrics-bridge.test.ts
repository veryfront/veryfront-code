import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import { metrics } from "#veryfront/metrics/index.ts";
import { withEnv } from "#veryfront/testing/deno-compat.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { runWithRequestContext } from "#veryfront/platform/adapters/fs/veryfront/request-context.ts";
import {
  drainExecutorMetrics,
  type ExecutorMetricSample,
  getExecutorMetricsSink,
} from "#veryfront/metrics/executor-sink.ts";
import type {
  ExecutorOperation,
  ExecutorOperationContext,
} from "#veryfront/agent/executor/channel.ts";
import {
  _resetShimForTests,
  type MetricsAPI,
  setGlobalMetricsAPI,
} from "#veryfront/observability/tracing/api-shim.ts";
import {
  createExecutorMetricsBroker,
  recordProjectMetric,
} from "#veryfront/agent/hosted/executor-metrics-bridge.ts";
import {
  EXECUTOR_METRICS_OPERATION,
  installExecutorMetricsExporter,
} from "#veryfront/agent/hosted/executor-metrics-exporter.ts";

const binding = { allocationId: "alloc-1", generation: 1, invocationId: "inv-1" };

function context(overrides: Partial<ExecutorOperationContext> = {}): ExecutorOperationContext {
  return {
    binding,
    signal: new AbortController().signal,
    deadline: Date.now() + 60_000,
    ...overrides,
  } as ExecutorOperationContext;
}

function wire(options: { projectId?: string; now?: () => number } = {}) {
  const recorded: Array<{ projectId: string; sample: ExecutorMetricSample }> = [];
  const operations = createExecutorMetricsBroker({
    expectedBinding: binding,
    projectId: options.projectId ?? "project-a",
    record: (projectId, sample) => recorded.push({ projectId, sample }),
    ...(options.now ? { now: options.now } : {}),
  });
  const operation = operations.get(EXECUTOR_METRICS_OPERATION) as ExecutorOperation & {
    mode: "unary";
  };
  return { recorded, operation };
}

describe("executor metrics bridge", () => {
  const stops: Array<() => void> = [];
  afterEach(() => {
    while (stops.length) stops.pop()!();
    metrics.__resetForTests();
  });

  it("carries a counter recorded by executor project code to the host under the run's project", async () => {
    const { recorded, operation } = wire();
    const lifetime = new AbortController();
    stops.push(() => lifetime.abort());
    installExecutorMetricsExporter({
      signal: lifetime.signal,
      flushDelayMs: 1,
      channel: {
        request: (name, payload) => {
          assertEquals(name, EXECUTOR_METRICS_OPERATION);
          return Promise.resolve(operation.handle(payload, context()));
        },
      },
    });

    // Project code carries its own project_id label; it must not choose the project.
    metrics.counter("orders_total", 2, { status: "ok", project_id: "someone-else" });
    await new Promise((resolve) => setTimeout(resolve, 30));

    assertEquals(recorded.length, 1);
    assertEquals(recorded[0]!.projectId, "project-a");
    assertEquals(recorded[0]!.sample.name, "orders_total");
    assertEquals(recorded[0]!.sample.value, 2);
    assertEquals(recorded[0]!.sample.attributes, { status: "ok" });
  });

  it("refuses reserved names in the executor, so they never reach the channel", () => {
    const lifetime = new AbortController();
    stops.push(() => lifetime.abort());
    let sent = 0;
    installExecutorMetricsExporter({
      signal: lifetime.signal,
      flushDelayMs: 1,
      channel: {
        request: () => {
          sent++;
          return Promise.resolve({});
        },
      },
    });
    metrics.counter("vf_orders_total", 1);
    metrics.counter("ai_gateway_calls", 1);
    assertEquals(sent, 0);
  });

  it("drops a batch with one warning when the channel refuses it, never exporting directly", async () => {
    const lifetime = new AbortController();
    stops.push(() => lifetime.abort());
    let calls = 0;
    installExecutorMetricsExporter({
      signal: lifetime.signal,
      flushDelayMs: 1,
      channel: {
        request: () => {
          calls++;
          return Promise.reject(new Error("no such operation"));
        },
      },
    });
    metrics.counter("orders_total", 1);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assertEquals(calls, 1);
  });

  it("removes the sink when the run ends", () => {
    const lifetime = new AbortController();
    installExecutorMetricsExporter({
      signal: lifetime.signal,
      channel: { request: () => Promise.resolve({}) },
    });
    assert(getExecutorMetricsSink() !== undefined);
    lifetime.abort();
    assertEquals(getExecutorMetricsSink(), undefined);
  });

  it("delivers samples recorded just before the run ends, through the drain", async () => {
    const lifetime = new AbortController();
    stops.push(() => lifetime.abort());
    const sent: unknown[] = [];
    installExecutorMetricsExporter({
      signal: lifetime.signal,
      flushDelayMs: 60_000,
      channel: {
        request: (_name, payload) => {
          sent.push(payload);
          return Promise.resolve({});
        },
      },
    });
    metrics.counter("orders_total", 1);
    assertEquals(sent.length, 0);
    await drainExecutorMetrics();
    assertEquals(sent.length, 1);
  });

  it("keeps valid samples when one sample in the batch is invalid", async () => {
    const lifetime = new AbortController();
    stops.push(() => lifetime.abort());
    const { recorded, operation } = wire();
    installExecutorMetricsExporter({
      signal: lifetime.signal,
      flushDelayMs: 60_000,
      channel: {
        request: (_name, payload) => Promise.resolve(operation.handle(payload, context())),
      },
    });
    metrics.counter("too_long_label", 1, { note: "x".repeat(257) });
    metrics.counter("orders_total", 1);
    await drainExecutorMetrics();
    assertEquals(recorded.map((entry) => entry.sample.name), ["orders_total"]);
  });

  it("sends through the sink even when an export endpoint is configured", async () => {
    const lifetime = new AbortController();
    stops.push(() => lifetime.abort());
    const sent: unknown[] = [];
    installExecutorMetricsExporter({
      signal: lifetime.signal,
      flushDelayMs: 60_000,
      channel: {
        request: (_name, payload) => {
          sent.push(payload);
          return Promise.resolve({});
        },
      },
    });
    let exported = 0;
    await withEnv({
      OTEL_METRICS_ENABLED: "true",
      VERYFRONT_API_BASE_URL: "http://api.invalid",
      VERYFRONT_API_INTERNAL_USER: "u",
      VERYFRONT_API_INTERNAL_PASS: "p",
    }, async () => {
      await withMockFetch(() => {
        exported++;
        return Promise.resolve(new Response("{}"));
      }, async () => {
        metrics.counter("orders_total", 1);
        await metrics.__flushForTests();
        await drainExecutorMetrics();
      });
    });
    assertEquals(exported, 0);
    assertEquals(sent.length, 1);
  });

  it("exports broker samples with the admitted project's host-owned token", async () => {
    const requests: RequestInit[] = [];
    await withEnv({
      OTEL_METRICS_ENABLED: "true",
      VERYFRONT_API_BASE_URL: "http://api.invalid",
      VERYFRONT_API_INTERNAL_USER: "internal-user",
      VERYFRONT_API_INTERNAL_PASS: "internal-pass",
    }, async () => {
      await withMockFetch((_url, init) => {
        requests.push(init ?? {});
        return Promise.resolve(new Response("{}"));
      }, async () => {
        const operations = createExecutorMetricsBroker({
          expectedBinding: binding,
          projectId: "project-a",
          projectToken: "admitted-project-token",
        });
        const operation = operations.get(EXECUTOR_METRICS_OPERATION)!;
        await runWithRequestContext(
          { projectSlug: "other", projectId: "project-b", token: "other-token" },
          async () => {
            await operation.handle({
              samples: [{
                kind: "counter",
                name: "orders_total",
                value: 1,
                attributes: { project_id: "project-b" },
              }],
            }, context());
          },
        );
        await metrics.__flushForTests();
      });
    });
    assertEquals(requests.length, 1);
    assertEquals(new Headers(requests[0]!.headers).get("x-token"), "admitted-project-token");
    const point = JSON.parse(String(requests[0]!.body)).resourceMetrics[0]
      .scopeMetrics[0].metrics[0].sum.dataPoints[0];
    assert(
      point.attributes.some((attribute: { key: string; value: { stringValue?: string } }) =>
        attribute.key === "project_id" && attribute.value.stringValue === "project-a"
      ),
    );
  });

  it("files a host-recorded sample under the admitted project despite an ambient request context", async () => {
    const calls: Array<{ attributes?: Record<string, unknown> }> = [];
    setGlobalMetricsAPI({
      getMeter: () => ({
        createCounter: () => ({
          add: (_value: number, attributes?: Record<string, unknown>) => calls.push({ attributes }),
        }),
        createHistogram: () => ({ record() {} }),
        createUpDownCounter: () => ({ add() {} }),
        createObservableGauge: () => ({ addCallback() {} }),
      }),
    } as unknown as MetricsAPI);
    try {
      await runWithRequestContext(
        { projectSlug: "other", projectId: "project-b", token: "t", productionMode: true },
        async () =>
          recordProjectMetric("project-a", {
            kind: "counter",
            name: "orders_total",
            value: 1,
            attributes: {},
          }),
      );
      assertEquals(calls.length, 1);
      assertEquals(calls[0]!.attributes?.project_id, "project-a");
    } finally {
      _resetShimForTests();
    }
  });

  it("splits a batch by encoded size so large valid samples are not lost together", async () => {
    const lifetime = new AbortController();
    stops.push(() => lifetime.abort());
    const sizes: number[] = [];
    installExecutorMetricsExporter({
      signal: lifetime.signal,
      flushDelayMs: 60_000,
      channel: {
        request: (_name, payload) => {
          sizes.push(new TextEncoder().encode(JSON.stringify(payload)).byteLength);
          return Promise.resolve({});
        },
      },
    });
    const wide = Object.fromEntries(
      Array.from({ length: 15 }, (_, i) => [`k${i}`, "\u20ac".repeat(256)]),
    );
    for (let i = 0; i < 60; i++) metrics.counter("wide_total", 1, { ...wide, i });
    await drainExecutorMetrics();
    assert(sizes.length > 1);
    assert(sizes.every((size) => size < 512 * 1_024));
  });

  it("counts differently typed label values as different series", async () => {
    const { operation, recorded } = wire();
    const samples: Array<{
      kind: "counter";
      name: string;
      value: number;
      attributes: Record<string, string | number>;
    }> = [
      { kind: "counter", name: "m", value: 1, attributes: { a: 1 } },
      { kind: "counter", name: "m", value: 1, attributes: { a: "1" } },
    ];
    for (let i = 0; i < 100; i++) {
      samples.push({ kind: "counter", name: `s${i}`, value: 1, attributes: {} });
    }
    for (let i = 100; i < 198; i++) {
      samples.push({ kind: "counter", name: `s${i}`, value: 1, attributes: {} });
    }
    await operation.handle({ samples: samples.slice(0, 100) }, context());
    await operation.handle({ samples: samples.slice(100, 200) }, context());
    // 200 distinct series fit, and a 201st does not.
    assertEquals(recorded.length, 200);
    await operation.handle({
      samples: [{ kind: "counter", name: "extra", value: 1, attributes: {} }],
    }, context());
    assertEquals(recorded.length, 200);
  });

  it("refuses a second sink", () => {
    const lifetime = new AbortController();
    stops.push(() => lifetime.abort());
    const channel = { request: () => Promise.resolve({}) };
    installExecutorMetricsExporter({ signal: lifetime.signal, channel });
    let threw = false;
    try {
      installExecutorMetricsExporter({ signal: lifetime.signal, channel });
    } catch {
      threw = true;
    }
    assert(threw);
  });

  it("files a host-recorded sample under the admitted project, refusing reserved names", () => {
    const calls: Array<{ name: string; value: number; attributes?: Record<string, unknown> }> = [];
    setGlobalMetricsAPI({
      getMeter: () => ({
        createCounter: (name: string) => ({
          add: (value: number, attributes?: Record<string, unknown>) =>
            calls.push({ name, value, attributes }),
        }),
        createHistogram: () => ({ record() {} }),
        createUpDownCounter: () => ({ add() {} }),
        createObservableGauge: () => ({ addCallback() {} }),
      }),
    } as unknown as MetricsAPI);
    try {
      recordProjectMetric("project-a", {
        kind: "counter",
        name: "orders_total",
        value: 3,
        attributes: { project_id: "someone-else", status: "ok" },
      });
      recordProjectMetric("project-a", {
        kind: "counter",
        name: "vf_orders_total",
        value: 1,
        attributes: {},
      });
      assertEquals(calls.length, 1);
      assertEquals(calls[0]!.attributes?.project_id, "project-a");
      assertEquals(calls[0]!.attributes?.status, "ok");
    } finally {
      _resetShimForTests();
    }
  });

  describe("host broker", () => {
    const sample = { kind: "counter", name: "orders_total", value: 1, attributes: {} };

    it("rejects a call from another binding", async () => {
      const { operation, recorded } = wire();
      await assertRejects(async () =>
        await operation.handle(
          { samples: [sample] },
          context({ binding: { ...binding, invocationId: "inv-2" } }),
        )
      );
      assertEquals(recorded.length, 0);
    });

    it("rejects unknown fields and oversized batches", async () => {
      const { operation, recorded } = wire();
      await assertRejects(async () =>
        await operation.handle({ samples: [{ ...sample, projectId: "x" }] }, context())
      );
      await assertRejects(async () =>
        await operation.handle({ samples: Array.from({ length: 101 }, () => sample) }, context())
      );
      assertEquals(recorded.length, 0);
    });

    it("drops samples with an invalid name or too many labels", async () => {
      const { operation, recorded } = wire();
      const tooMany = Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`k${i}`, "v"]));
      const result = await operation.handle({
        samples: [
          { ...sample, name: "bad name" },
          { ...sample, attributes: tooMany },
          sample,
        ],
      }, context());
      assertEquals(result, { accepted: 1, dropped: 2 });
      assertEquals(recorded.length, 1);
    });

    it("bounds samples per run and series per run", async () => {
      let clock = 0;
      const { operation, recorded } = wire({ now: () => clock });
      // 500-sample burst, then nothing until time passes.
      for (let batch = 0; batch < 6; batch++) {
        await operation.handle({
          samples: Array.from({ length: 100 }, () => sample),
        }, context());
      }
      assertEquals(recorded.length, 500);
      clock += 1_000;
      await operation.handle({ samples: [sample] }, context());
      assertEquals(recorded.length, 501);

      // A new series beyond the per-run budget is dropped; known series keep flowing.
      const fresh = wire({ now: () => 0 });
      for (let batch = 0; batch < 3; batch++) {
        await fresh.operation.handle({
          samples: Array.from({ length: 100 }, (_, i) => ({
            ...sample,
            name: `series_${batch * 100 + i}`,
          })),
        }, context());
      }
      assertEquals(fresh.recorded.length, 200);
    });
  });
});
