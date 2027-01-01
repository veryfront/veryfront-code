import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertNotEquals, assertStrictEquals } from "#veryfront/testing/assert";
import { afterEach, beforeEach, describe, it } from "#veryfront/testing/bdd";
import {
  _resetShimForTests,
  type Context,
  context as shimContext,
  getGlobalMetricsAPI,
  getGlobalTracerProvider,
  type Meter,
  type MetricsAPI,
  type Span,
  type TextMapGetter,
  type TextMapSetter,
  type Tracer,
} from "#veryfront/observability/tracing/api-shim.ts";
import type { TracingExporter } from "#veryfront/extensions/observability/tracing-exporter.ts";
import {
  _resetOTLPForTests,
  endSpan,
  extractContext,
  getTraceContext,
  initializeOTLPWithApis,
  injectContext,
  resolveOtlpGate,
  shutdownOTLP,
  startServerSpan,
} from "./tracing.ts";

const OTEL_ENV_KEYS = [
  "OTEL_TRACES_ENABLED",
  "OTEL_SERVICE_NAME",
  "OTEL_EXPORTER_OTLP_ENDPOINT",
  "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT",
] as const;

function setOtelEnv(vars: Partial<Record<(typeof OTEL_ENV_KEYS)[number], string>>): void {
  for (const key of OTEL_ENV_KEYS) {
    const value = vars[key];
    if (value === undefined) Deno.env.delete(key);
    else Deno.env.set(key, value);
  }
}

function createFakeSpan(): Span {
  return {
    setAttribute: () => createFakeSpan(),
    setAttributes: () => createFakeSpan(),
    setStatus: () => createFakeSpan(),
    recordException: () => {},
    addEvent: () => createFakeSpan(),
    end: () => {},
    spanContext: () => ({ traceId: "0".repeat(32), spanId: "0".repeat(16), traceFlags: 1 }),
    updateName: () => {},
  } as unknown as Span;
}

function createFakeExporter(overrides: Partial<TracingExporter> = {}): {
  exporter: TracingExporter;
  calls: { start: number; shutdown: number };
} {
  const calls = { start: 0, shutdown: 0 };
  const fakeTracer: Tracer = {
    startSpan: () => createFakeSpan(),
    startActiveSpan: ((_name: string, ...rest: unknown[]) => {
      const fn = rest.find((arg) => typeof arg === "function") as
        | ((span: Span) => unknown)
        | undefined;
      return fn?.(createFakeSpan());
    }) as Tracer["startActiveSpan"],
  };
  const exporter: TracingExporter = {
    // deno-lint-ignore require-await
    start: async () => {
      calls.start++;
    },
    // deno-lint-ignore require-await
    export: async () => {},
    // deno-lint-ignore require-await
    shutdown: async () => {
      calls.shutdown++;
    },
    getProvider: () => ({ getTracer: () => fakeTracer }),
    getMetricsAPI: () => null,
    getTraceAPI: () => null,
    ...overrides,
  };
  return { exporter, calls };
}

describe("proxy otlp gate", () => {
  it('disables tracing when OTEL_TRACES_ENABLED is not "true"', () => {
    const gate = resolveOtlpGate({ enabled: false, endpoint: "http://collector" });
    assertEquals(gate.ok, false);
    if (!gate.ok) assertEquals(gate.reason.includes("OTEL_TRACES_ENABLED"), true);
  });

  it("disables tracing when no OTLP endpoint is configured", () => {
    const gate = resolveOtlpGate({ enabled: true, endpoint: "" });
    assertEquals(gate.ok, false);
    if (!gate.ok) assertEquals(gate.reason.includes("OTLP endpoint"), true);
  });

  it("passes when tracing is enabled and an endpoint is set", () => {
    assertEquals(resolveOtlpGate({ enabled: true, endpoint: "http://collector" }).ok, true);
  });
});

describe("proxy otlp initialization", () => {
  const savedEnv = new Map<string, string | undefined>();

  beforeEach(() => {
    for (const key of OTEL_ENV_KEYS) savedEnv.set(key, Deno.env.get(key));
    _resetOTLPForTests();
    _resetShimForTests();
  });

  afterEach(async () => {
    await shutdownOTLP();
    _resetOTLPForTests();
    _resetShimForTests();
    for (const [key, value] of savedEnv) {
      if (value === undefined) Deno.env.delete(key);
      else Deno.env.set(key, value);
    }
  });

  it("does not load the exporter when tracing is disabled", async () => {
    setOtelEnv({});
    let loaderCalls = 0;
    // deno-lint-ignore require-await
    await initializeOTLPWithApis(async () => {
      loaderCalls++;
      return createFakeExporter().exporter;
    });

    assertEquals(loaderCalls, 0);
    assertEquals(startServerSpan("GET", "/"), null);
  });

  it("starts the exporter and wires the shim provider when enabled", async () => {
    setOtelEnv({
      OTEL_TRACES_ENABLED: "true",
      OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:9",
      OTEL_SERVICE_NAME: "proxy-test",
    });
    const { exporter, calls } = createFakeExporter();
    const noopProvider = getGlobalTracerProvider();

    // deno-lint-ignore require-await
    await initializeOTLPWithApis(async () => exporter);

    assertEquals(calls.start, 1);
    assertNotEquals(getGlobalTracerProvider(), noopProvider);
    assertNotEquals(startServerSpan("GET", "/"), null);
  });

  it("names a run route by its template so one run is not its own metric series", async () => {
    setOtelEnv({
      OTEL_TRACES_ENABLED: "true",
      OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:9",
    });
    const names: string[] = [];
    const recordingTracer: Tracer = {
      startSpan: (name: string) => {
        names.push(name);
        return createFakeSpan();
      },
      startActiveSpan: (() => undefined) as Tracer["startActiveSpan"],
    };
    const { exporter } = createFakeExporter({
      getProvider: () => ({ getTracer: () => recordingTracer }),
    });

    // deno-lint-ignore require-await
    await initializeOTLPWithApis(async () => exporter);
    for (const runId of ["1a1c8daa-09a0-4d09-a561-dcc9660c9cbf", "run_2"]) {
      startServerSpan("POST", `/api/control-plane/runs/${runId}/execute`);
    }
    startServerSpan("GET", "/blog/articles/nodejs-docker-best-practices");

    assertEquals(names, [
      "POST /api/control-plane/runs/:runId/execute",
      "POST /api/control-plane/runs/:runId/execute",
      "GET /blog/articles/nodejs-docker-best-practices",
    ]);
  });

  it("keeps the resolved path on the span and gives not-found requests one name", async () => {
    setOtelEnv({
      OTEL_TRACES_ENABLED: "true",
      OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:9",
    });
    const names: string[] = [];
    const targets: unknown[] = [];
    const recordingTracer: Tracer = {
      startSpan: (name: string) => {
        const index = names.push(name) - 1;
        return {
          ...createFakeSpan(),
          setAttribute: (key: string, value: unknown) => {
            if (key === "http.target") targets.push(value);
          },
          updateName: (updated: string) => {
            names[index] = updated;
          },
        } as unknown as Span;
      },
      startActiveSpan: (() => undefined) as Tracer["startActiveSpan"],
    };
    const { exporter } = createFakeExporter({
      getProvider: () => ({ getTracer: () => recordingTracer }),
    });

    // deno-lint-ignore require-await
    await initializeOTLPWithApis(async () => exporter);
    for (
      const [path, status] of [
        ["/wp-admin/setup.php", 404],
        ["/.env", 404],
        ["/pricing", 200],
        ["/api/control-plane/runs/run_2/execute", 404],
      ] as const
    ) {
      endSpan(startServerSpan("GET", path)?.span, status);
    }

    assertEquals(names, [
      "GET (not found)",
      "GET (not found)",
      "GET /pricing",
      "GET /api/control-plane/runs/:runId/execute",
    ]);
    assertEquals(targets, [
      "/wp-admin/setup.php",
      "/.env",
      "/pricing",
      "/api/control-plane/runs/run_2/execute",
    ]);
  });

  it("wires the exporter's metrics, trace and context APIs into the shim", async () => {
    // These three accessors are the only reason proxy metrics are exported and
    // proxy log lines carry a trace id, and only this function installs them.
    setOtelEnv({
      OTEL_TRACES_ENABLED: "true",
      OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:9",
    });
    const activeSpan = {
      ...createFakeSpan(),
      spanContext: () => ({
        traceId: "1".repeat(32),
        spanId: "2".repeat(16),
        traceFlags: 1,
      }),
    } as unknown as Span;
    const fakeMeter: Meter = {
      createCounter: () => ({ add: () => {} }),
      createUpDownCounter: () => ({ add: () => {} }),
      createHistogram: () => ({ record: () => {} }),
      createObservableGauge: () => ({ addCallback: () => {} }),
    };
    const metricsApi: MetricsAPI = { getMeter: () => fakeMeter };
    const exporterContext = {
      getValue: () => undefined,
      setValue: () => exporterContext,
      deleteValue: () => exporterContext,
    } as unknown as Context;
    const contextApi = {
      active: () => exporterContext,
      with: <T>(_ctx: unknown, fn: () => T): T => fn(),
    };
    const { exporter } = createFakeExporter({
      getMetricsAPI: () => metricsApi,
      getTraceAPI: () => ({
        getActiveSpan: () => activeSpan,
        getSpan: () => activeSpan,
        setSpan: (ctx: unknown) => ctx,
      }),
      getContextAPI: () => contextApi,
    });

    // deno-lint-ignore require-await
    await initializeOTLPWithApis(async () => exporter);

    assertEquals(
      getGlobalMetricsAPI(),
      metricsApi,
      "the exporter's metrics API must be wired into the shim",
    );
    assertEquals(
      getTraceContext(),
      { traceId: "1".repeat(32), spanId: "2".repeat(16) },
      "the exporter's trace API must back getTraceContext for proxy log correlation",
    );
    assertEquals(
      shimContext.active(),
      exporterContext,
      "the exporter's context API must back the shim so span context survives async boundaries",
    );
  });

  it("joins requests to their caller's trace and passes it on through the exporter's propagator", async () => {
    // Without the propagator the gateway's traceparent is ignored, so every
    // proxied request roots a trace of its own.
    setOtelEnv({
      OTEL_TRACES_ENABLED: "true",
      OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:9",
    });
    const traceparent = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01";
    const callerContext = { ...shimContext.active() } as Context;
    const { exporter } = createFakeExporter({
      getPropagator: () => ({
        extract: (ctx, carrier, getter) =>
          (getter as TextMapGetter<unknown>).get(carrier, "traceparent") === traceparent
            ? callerContext
            : ctx,
        inject: (_ctx, carrier, setter) =>
          (setter as TextMapSetter<unknown>).set(carrier, "traceparent", traceparent),
        fields: () => ["traceparent"],
      }),
    });

    // deno-lint-ignore require-await
    await initializeOTLPWithApis(async () => exporter);

    assertStrictEquals(extractContext(new Headers({ traceparent })), callerContext);
    const outgoing = new Headers();
    injectContext(outgoing);
    assertEquals(outgoing.get("traceparent"), traceparent);
  });

  it("prefers OTEL_EXPORTER_OTLP_TRACES_ENDPOINT as the endpoint gate", async () => {
    setOtelEnv({
      OTEL_TRACES_ENABLED: "true",
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "http://127.0.0.1:9/v1/traces",
    });
    const { exporter, calls } = createFakeExporter();

    // deno-lint-ignore require-await
    await initializeOTLPWithApis(async () => exporter);

    assertEquals(calls.start, 1);
    assertNotEquals(startServerSpan("GET", "/"), null);
  });

  it("degrades gracefully when the exporter cannot be loaded", async () => {
    setOtelEnv({
      OTEL_TRACES_ENABLED: "true",
      OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:9",
    });

    // deno-lint-ignore require-await
    await initializeOTLPWithApis(async () => null);

    assertEquals(startServerSpan("GET", "/"), null);
  });

  it("does not throw when exporter startup fails", async () => {
    setOtelEnv({
      OTEL_TRACES_ENABLED: "true",
      OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:9",
    });
    const { exporter } = createFakeExporter({
      start: () => Promise.reject(new Error("collector unreachable")),
    });

    // deno-lint-ignore require-await
    await initializeOTLPWithApis(async () => exporter);

    assertEquals(startServerSpan("GET", "/"), null);
  });

  it("initializes only once", async () => {
    setOtelEnv({
      OTEL_TRACES_ENABLED: "true",
      OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:9",
    });
    const { exporter, calls } = createFakeExporter();
    // deno-lint-ignore require-await
    const loader = async (): Promise<TracingExporter | null> => exporter;

    await initializeOTLPWithApis(loader);
    await initializeOTLPWithApis(loader);

    assertEquals(calls.start, 1);
  });

  it("flushes the exporter on shutdown and deactivates spans", async () => {
    setOtelEnv({
      OTEL_TRACES_ENABLED: "true",
      OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:9",
    });
    const { exporter, calls } = createFakeExporter();
    // deno-lint-ignore require-await
    await initializeOTLPWithApis(async () => exporter);

    await shutdownOTLP();

    assertEquals(calls.shutdown, 1);
    assertEquals(startServerSpan("GET", "/"), null);
  });

  it("shutdown is safe when tracing was never initialized", async () => {
    await shutdownOTLP();
  });

  it("shutdown swallows exporter shutdown failures", async () => {
    setOtelEnv({
      OTEL_TRACES_ENABLED: "true",
      OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:9",
    });
    const { exporter } = createFakeExporter({
      shutdown: () => Promise.reject(new Error("flush failed")),
    });
    // deno-lint-ignore require-await
    await initializeOTLPWithApis(async () => exporter);

    await shutdownOTLP();
  });
});
