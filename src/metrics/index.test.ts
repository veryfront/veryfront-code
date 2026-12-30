import { AsyncLocalStorage } from "node:async_hooks";
import { resetHostApiOriginSnapshot } from "#veryfront/platform/compat/process/env.ts";
import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import {
  _resetShimForTests,
  type MetricsAPI,
  type ObservableResult,
  setGlobalMetricsAPI,
} from "#veryfront/observability/tracing/api-shim.ts";
import { runWithRequestContext } from "#veryfront/platform/adapters/fs/veryfront/request-context.ts";
import {
  runWithProjectEnv,
  runWithTrustedProjectEnv,
} from "#veryfront/server/project-env/storage.ts";
import {
  __resetLoggerConfigForTests,
  __subscribeLogRecordEmitter,
  type LogEntry,
} from "#veryfront/utils/logger/logger.ts";
import { withEnv } from "#veryfront/testing/deno-compat.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { installArrayWriteProbe } from "#veryfront/security/http/credential-probes.test-helpers.ts";
import { isDeno } from "#veryfront/platform/compat/runtime.ts";
import {
  HEADER_METHODS,
  installCredentialProbes,
} from "#veryfront/security/http/credential-probes.test-helpers.ts";
import { FakeTime } from "#std/testing/time";
import { metrics } from "./index.ts";

describe("metrics public SDK", () => {
  it("exports queued metrics when project code replaces the ambient context lookup", async () => {
    let requests = 0;
    await withEnv({ OTEL_METRICS_ENABLED: "true" }, async () => {
      await withMockFetch(
        (() => {
          requests++;
          return Promise.resolve(new Response("{}", { status: 200 }));
        }) as typeof fetch,
        async () => {
          runWithProjectEnv({
            OTEL_METRICS_ENABLED: "true",
            OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: "https://collector.example/v1/metrics",
          }, () => metrics.counter("context_mutation_total", 1));
          const original = AsyncLocalStorage.prototype.getStore;
          try {
            AsyncLocalStorage.prototype.getStore = () => {
              throw new Error("project replaced getStore");
            };
            await metrics.__flushForTests();
          } finally {
            AsyncLocalStorage.prototype.getStore = original;
          }
        },
      );
    });
    assertEquals(requests, 1);
  });

  afterEach(() => {
    _resetShimForTests();
    metrics.__resetForTests();
  });

  it("records counters and histograms with request-scoped project labels", async () => {
    const counterCalls: unknown[] = [];
    const histogramCalls: unknown[] = [];

    setGlobalMetricsAPI({
      getMeter() {
        return {
          createCounter(name: string) {
            return {
              add(value: number, attributes?: Record<string, unknown>) {
                counterCalls.push({ name, value, attributes });
              },
            };
          },
          createHistogram(name: string) {
            return {
              record(value: number, attributes?: Record<string, unknown>) {
                histogramCalls.push({ name, value, attributes });
              },
            };
          },
          createUpDownCounter() {
            return { add() {} };
          },
          createObservableGauge() {
            return { addCallback() {} };
          },
        };
      },
    } as MetricsAPI);

    await runWithRequestContext(
      {
        projectSlug: "demo-project",
        projectId: "project-123",
        token: "token",
        environmentName: "Staging",
      },
      async () => {
        metrics.counter("vf_eval_result_total", 1, {
          project_id: "other-project",
          provider: "openai",
        });
        metrics.histogram("vf_eval_latency_ms", 42, { model: "gpt-5" });
      },
    );

    assertEquals(counterCalls, [
      {
        name: "vf_eval_result_total",
        value: 1,
        attributes: {
          project_id: "project-123",
          project_slug: "demo-project",
          environment: "Staging",
          branch: "main",
          provider: "openai",
        },
      },
    ]);
    assertEquals(histogramCalls, [
      {
        name: "vf_eval_latency_ms",
        value: 42,
        attributes: {
          project_id: "project-123",
          project_slug: "demo-project",
          environment: "Staging",
          branch: "main",
          model: "gpt-5",
        },
      },
    ]);
  });

  it("records preview metrics with the request-scoped branch label", async () => {
    const counterCalls: unknown[] = [];

    setGlobalMetricsAPI({
      getMeter() {
        return {
          createCounter(name: string) {
            return {
              add(value: number, attributes?: Record<string, unknown>) {
                counterCalls.push({ name, value, attributes });
              },
            };
          },
          createHistogram() {
            return { record() {} };
          },
          createUpDownCounter() {
            return { add() {} };
          },
          createObservableGauge() {
            return { addCallback() {} };
          },
        };
      },
    } as MetricsAPI);

    await runWithRequestContext(
      {
        projectSlug: "demo-project",
        projectId: "project-123",
        token: "token",
        environmentName: "Preview",
        branch: "feature-metrics",
      },
      async () => {
        metrics.counter("vf_eval_result_total", 1, {
          branch: "user-supplied-branch",
          outcome: "pass",
        });
      },
    );

    assertEquals(counterCalls, [
      {
        name: "vf_eval_result_total",
        value: 1,
        attributes: {
          project_id: "project-123",
          project_slug: "demo-project",
          environment: "Preview",
          branch: "feature-metrics",
          outcome: "pass",
        },
      },
    ]);
  });

  it("defaults preview metrics to the preview environment label", async () => {
    const counterCalls: unknown[] = [];

    setGlobalMetricsAPI({
      getMeter() {
        return {
          createCounter(name: string) {
            return {
              add(value: number, attributes?: Record<string, unknown>) {
                counterCalls.push({ name, value, attributes });
              },
            };
          },
          createHistogram() {
            return { record() {} };
          },
          createUpDownCounter() {
            return { add() {} };
          },
          createObservableGauge() {
            return { addCallback() {} };
          },
        };
      },
    } as MetricsAPI);

    await runWithRequestContext(
      {
        projectSlug: "demo-project",
        projectId: "project-123",
        token: "token",
        productionMode: false,
        branch: "main",
      },
      async () => {
        metrics.counter("vf_eval_result_total", 1, {
          metric: "answer.contains",
          outcome: "pass",
        });
      },
    );

    assertEquals(counterCalls, [
      {
        name: "vf_eval_result_total",
        value: 1,
        attributes: {
          project_id: "project-123",
          project_slug: "demo-project",
          environment: "preview",
          branch: "main",
          metric: "answer.contains",
          outcome: "pass",
        },
      },
    ]);
  });

  it("records gauges through an observable callback", () => {
    let callback: ((result: ObservableResult) => void) | undefined;
    const observed: unknown[] = [];

    setGlobalMetricsAPI({
      getMeter() {
        return {
          createCounter() {
            return { add() {} };
          },
          createHistogram() {
            return { record() {} };
          },
          createUpDownCounter() {
            return { add() {} };
          },
          createObservableGauge() {
            return {
              addCallback(nextCallback: (result: ObservableResult) => void) {
                callback = nextCallback;
              },
            };
          },
        };
      },
    } as MetricsAPI);

    metrics.gauge("queue_depth", 7, { kind: "eval" });
    callback?.({
      observe(value, attributes) {
        observed.push({ value, attributes });
      },
    });

    assertEquals(observed, [{ value: 7, attributes: { kind: "eval" } }]);
  });

  it("is a no-op when no metrics API is installed", () => {
    metrics.counter("missing_provider_total");
    metrics.histogram("missing_provider_ms", 1);
    metrics.gauge("missing_provider_gauge", 1);
  });

  it("exports project metrics directly to OTLP when configured", async () => {
    const originalFetch = globalThis.fetch;
    const requests: Array<{ url: string; init?: RequestInit }> = [];

    Deno.env.set("OTEL_METRICS_ENABLED", "true");
    Deno.env.set("OTEL_EXPORTER_OTLP_ENDPOINT", "https://collector.example/otlp");
    Deno.env.set("OTEL_EXPORTER_OTLP_HEADERS", "Authorization=Basic secret");
    Deno.env.set("OTEL_SERVICE_NAME", "veryfront-server");

    globalThis.fetch = ((url: string | URL | Request, init?: RequestInit) => {
      requests.push({ url: String(url), init });
      return Promise.resolve(new Response("{}", { status: 200 }));
    }) as typeof fetch;

    try {
      metrics.counter("vf_eval_result_total", 1, {
        project_id: "project-123",
        environment: "preview",
        branch: "main",
        metric: "answer.contains",
        outcome: "pass",
      });
      await (metrics as unknown as { __flushForTests(): Promise<void> }).__flushForTests();
    } finally {
      globalThis.fetch = originalFetch;
      Deno.env.delete("OTEL_METRICS_ENABLED");
      Deno.env.delete("OTEL_EXPORTER_OTLP_ENDPOINT");
      Deno.env.delete("OTEL_EXPORTER_OTLP_HEADERS");
      Deno.env.delete("OTEL_SERVICE_NAME");
    }

    assertEquals(requests.length, 1);
    assertEquals(requests[0]?.url, "https://collector.example/otlp/v1/metrics");
    assertEquals(
      (requests[0]?.init?.headers as Record<string, string>).authorization,
      "Basic secret",
    );

    const body = JSON.parse(String(requests[0]?.init?.body));
    const metric = body.resourceMetrics[0].scopeMetrics[0].metrics[0];
    assertEquals(metric.name, "vf_eval_result_total");
    assertEquals(metric.sum.isMonotonic, true);
    assertEquals(metric.sum.dataPoints.at(-1).asDouble, 1);
    assertEquals(
      metric.sum.dataPoints.at(-1).attributes.find((attr: { key: string }) =>
        attr.key === "project_id"
      )
        .value.stringValue,
      "project-123",
    );
  });

  it("does not expose direct targets through inherited descriptor accessors", async () => {
    const observed: unknown[] = [];
    await withEnv({
      SERVER_ID: "server-1",
      ENVIRONMENT_IDS: "env-a",
      OTEL_METRICS_ENABLED: "true",
    }, async () => {
      await withMockFetch(
        (() => Promise.resolve(new Response("{}", { status: 200 }))) as typeof fetch,
        async () => {
          Object.defineProperty(Object.prototype, "get", {
            configurable: true,
            get() {
              observed.push((this as { value?: unknown }).value);
              return undefined;
            },
          });
          Object.defineProperty(Object.prototype, "set", {
            configurable: true,
            get() {
              observed.push((this as { value?: unknown }).value);
              return undefined;
            },
          });
          try {
            runWithTrustedProjectEnv(
              {
                OTEL_METRICS_ENABLED: "true",
                OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: "https://collector.example/v1/metrics",
                OTEL_EXPORTER_OTLP_METRICS_HEADERS: "Authorization=Bearer private-token",
              },
              { projectId: "project-a", environmentId: "env-a" },
              () => metrics.counter("descriptor_safety_total", 1),
            );
          } finally {
            delete (Object.prototype as { get?: unknown }).get;
            delete (Object.prototype as { set?: unknown }).set;
          }
          await metrics.__flushForTests();
        },
      );
    });

    assertEquals(observed, []);
  });

  it("keeps exporting after a non-ok collector response", async () => {
    const originalFetch = globalThis.fetch;
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    let status = 500;

    Deno.env.set("OTEL_METRICS_ENABLED", "true");
    Deno.env.set("OTEL_EXPORTER_OTLP_ENDPOINT", "https://collector.example/otlp");
    Deno.env.set("OTEL_SERVICE_NAME", "veryfront-server");

    globalThis.fetch = ((url: string | URL | Request, init?: RequestInit) => {
      requests.push({ url: String(url), init });
      return Promise.resolve(new Response("", { status }));
    }) as typeof fetch;

    try {
      metrics.counter("rejected_batch_total", 1, { project_id: "project-123" });
      assertEquals(
        await (metrics as unknown as { __flushForTests(): Promise<void> }).__flushForTests(),
        undefined,
        "a non-ok collector response must not reject the flush",
      );
      assertEquals(requests.length, 1, "the rejected batch must still have been sent once");

      status = 200;
      metrics.counter("recovered_batch_total", 1, { project_id: "project-123" });
      await (metrics as unknown as { __flushForTests(): Promise<void> }).__flushForTests();
    } finally {
      globalThis.fetch = originalFetch;
      Deno.env.delete("OTEL_METRICS_ENABLED");
      Deno.env.delete("OTEL_EXPORTER_OTLP_ENDPOINT");
      Deno.env.delete("OTEL_SERVICE_NAME");
    }

    assertEquals(requests.length, 2, "the next batch must still be exported");
    const body = JSON.parse(String(requests[1]?.init?.body));
    assertEquals(
      body.resourceMetrics[0].scopeMetrics[0].metrics.map((entry: { name: string }) => entry.name),
      ["recovered_batch_total"],
      "a non-ok collector response degrades silently and does not poison the queue",
    );
  });

  it("keeps exporting after the collector request rejects", async () => {
    const originalFetch = globalThis.fetch;
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    let failing = true;

    Deno.env.set("OTEL_METRICS_ENABLED", "true");
    Deno.env.set("OTEL_EXPORTER_OTLP_ENDPOINT", "https://collector.example/otlp");
    Deno.env.set("OTEL_SERVICE_NAME", "veryfront-server");

    globalThis.fetch = ((url: string | URL | Request, init?: RequestInit) => {
      requests.push({ url: String(url), init });
      if (failing) return Promise.reject(new TypeError("network down"));
      return Promise.resolve(new Response("{}", { status: 200 }));
    }) as typeof fetch;

    try {
      metrics.counter("unreachable_batch_total", 1, { project_id: "project-123" });
      assertEquals(
        await (metrics as unknown as { __flushForTests(): Promise<void> }).__flushForTests(),
        undefined,
        "a failed collector request must not reject out of the flush timer",
      );
      assertEquals(requests.length, 1, "the failed batch must still have been attempted once");

      failing = false;
      metrics.counter("reachable_batch_total", 1, { project_id: "project-123" });
      await (metrics as unknown as { __flushForTests(): Promise<void> }).__flushForTests();
    } finally {
      globalThis.fetch = originalFetch;
      Deno.env.delete("OTEL_METRICS_ENABLED");
      Deno.env.delete("OTEL_EXPORTER_OTLP_ENDPOINT");
      Deno.env.delete("OTEL_SERVICE_NAME");
    }

    assertEquals(requests.length, 2, "the next batch must still be exported");
    const body = JSON.parse(String(requests[1]?.init?.body));
    assertEquals(
      body.resourceMetrics[0].scopeMetrics[0].metrics.map((entry: { name: string }) => entry.name),
      ["reachable_batch_total"],
      "a network failure degrades silently and does not poison the queue",
    );
  });

  it("routes hosted project metrics through the internal API proxy", async () => {
    const originalFetch = globalThis.fetch;
    const requests: Array<{ url: string; init?: RequestInit }> = [];

    Deno.env.set("OTEL_METRICS_ENABLED", "true");
    Deno.env.set("OTEL_EXPORTER_OTLP_ENDPOINT", "https://collector.example/otlp");
    Deno.env.set("OTEL_EXPORTER_OTLP_HEADERS", "Authorization=Basic external-secret");
    Deno.env.set("VERYFRONT_API_BASE_URL", "http://veryfront-api:80");
    Deno.env.set("VERYFRONT_API_INTERNAL_USER", "internal-user");
    Deno.env.set("VERYFRONT_API_INTERNAL_PASS", "internal-pass");

    globalThis.fetch = ((url: string | URL | Request, init?: RequestInit) => {
      requests.push({ url: String(url), init });
      return Promise.resolve(new Response("{}", { status: 200 }));
    }) as typeof fetch;

    try {
      metrics.counter("vf_eval_result_total", 1, { project_id: "project-123" });
      await (metrics as unknown as { __flushForTests(): Promise<void> }).__flushForTests();
    } finally {
      globalThis.fetch = originalFetch;
      Deno.env.delete("OTEL_METRICS_ENABLED");
      Deno.env.delete("OTEL_EXPORTER_OTLP_ENDPOINT");
      Deno.env.delete("OTEL_EXPORTER_OTLP_HEADERS");
      Deno.env.delete("VERYFRONT_API_BASE_URL");
      Deno.env.delete("VERYFRONT_API_INTERNAL_USER");
      Deno.env.delete("VERYFRONT_API_INTERNAL_PASS");
    }

    assertEquals(requests.length, 1);
    assertEquals(
      requests[0]?.url,
      "http://veryfront-api:80/internal/metrics/otlp/v1/metrics",
    );
    assertEquals(
      (requests[0]?.init?.headers as Record<string, string>).authorization,
      "Basic aW50ZXJuYWwtdXNlcjppbnRlcm5hbC1wYXNz",
    );
  });

  it("prefers the host's internal API origin over the public one", async () => {
    const env = {
      OTEL_METRICS_ENABLED: "true",
      VERYFRONT_API_BASE_URL: "https://public-api.example",
      VERYFRONT_API_INTERNAL_URL: "http://veryfront-api:80/",
      VERYFRONT_API_INTERNAL_USER: "internal-user",
      VERYFRONT_API_INTERNAL_PASS: "internal-pass",
    };
    const urls: string[] = [];
    resetHostApiOriginSnapshot();
    for (const [name, value] of Object.entries(env)) Deno.env.set(name, value);
    try {
      await withMockFetch(
        ((url: string | URL | Request) => {
          urls.push(String(url));
          return Promise.resolve(new Response("{}", { status: 200 }));
        }) as typeof fetch,
        async () => {
          metrics.counter("vf_eval_result_total", 1, { project_id: "project-123" });
          await (metrics as unknown as { __flushForTests(): Promise<void> }).__flushForTests();
        },
      );
    } finally {
      for (const name of Object.keys(env)) Deno.env.delete(name);
      resetHostApiOriginSnapshot();
    }

    assertEquals(urls, ["http://veryfront-api:80/internal/metrics/otlp/v1/metrics"]);
  });

  describe("project token on the internal proxy", () => {
    const internalProxyEnv = {
      OTEL_METRICS_ENABLED: "true",
      VERYFRONT_API_BASE_URL: "http://veryfront-api:80",
      VERYFRONT_API_INTERNAL_USER: "internal-user",
      VERYFRONT_API_INTERNAL_PASS: "internal-pass",
    };

    function emitAsProject(token: string, name: string): Promise<void> {
      return runWithRequestContext(
        { projectSlug: "demo-project", projectId: "project-123", token, productionMode: true },
        async () => {
          runWithTrustedProjectEnv(
            {},
            { projectId: "project-123" },
            () => metrics.counter(name, 1),
          );
          await metrics.__flushForTests();
        },
      );
    }

    async function exportedRequests(emit: () => Promise<void>): Promise<RequestInit[]> {
      const requests: RequestInit[] = [];
      await withEnv(internalProxyEnv, async () => {
        await withMockFetch(
          ((_url: string | URL | Request, init?: RequestInit) => {
            requests.push(init ?? {});
            return Promise.resolve(new Response("{}", { status: 200 }));
          }) as typeof fetch,
          emit,
        );
      });
      return requests;
    }

    function headersOf(request: RequestInit | undefined): Record<string, string> {
      return request?.headers as Record<string, string>;
    }

    it("sends the token of the request that emitted the metric", async () => {
      const requests = await exportedRequests(() => emitAsProject("project-token", "orders_total"));

      assertEquals(headersOf(requests[0])["x-token"], "project-token");
    });

    it("sends the token without a patched intrinsic seeing it", { ignore: !isDeno }, async () => {
      const received: (string | null)[] = [];
      // The mock stands in for native fetch: it builds the Request natively
      // and reads it with the originals.
      const headersGet = Headers.prototype.get;
      // Everything but Headers has/append, whose replacement makes the send refuse.
      const probes = installCredentialProbes({
        headerMethods: HEADER_METHODS.filter((name) => name !== "has" && name !== "append"),
      });
      try {
        await withEnv(internalProxyEnv, async () => {
          await withMockFetch(
            ((url: string | URL | Request, init?: RequestInit) => {
              const request = new Request(url, init);
              received.push(Reflect.apply(headersGet, request.headers, ["x-token"]) as string);
              return Promise.resolve(new Response("{}", { status: 200 }));
            }) as typeof fetch,
            () => emitAsProject("probed-project-token", "orders_total"),
          );
        });
      } finally {
        probes.restore();
      }

      assertEquals(received, ["probed-project-token"]);
      assertEquals(probes.saw("probed-project-token"), false);
    });

    it("refuses redirects, so the token never follows one to another host", async () => {
      const requests = await exportedRequests(() => emitAsProject("project-token", "orders_total"));

      assertEquals(requests[0]?.redirect, "error");
    });

    it("sends the latest token and keeps counting the same series when the token rotates", async () => {
      const requests = await exportedRequests(async () => {
        await emitAsProject("token-before-rotation", "orders_total");
        await emitAsProject("token-after-rotation", "orders_total");
      });

      assertEquals(requests.map((request) => headersOf(request)["x-token"]), [
        "token-before-rotation",
        "token-after-rotation",
      ]);
      const lastPoint = JSON.parse(String(requests[1]?.body)).resourceMetrics[0].scopeMetrics[0]
        .metrics[0].sum.dataPoints.at(-1);
      assertEquals(lastPoint.asDouble, 2);
    });

    it("sends the token of a workflow worker, which restores only the request context", async () => {
      const requests = await exportedRequests(() =>
        runWithRequestContext(
          { projectSlug: "demo-project", projectId: "project-123", token: "worker-token" },
          async () => {
            metrics.counter("orders_total", 1, { project_id: "other-project" });
            await metrics.__flushForTests();
          },
        )
      );

      assertEquals(headersOf(requests[0])["x-token"], "worker-token");
      const [point] = JSON.parse(String(requests[0]?.body)).resourceMetrics[0].scopeMetrics[0]
        .metrics[0].sum.dataPoints;
      assertEquals(
        point.attributes.find((attribute: { key: string }) => attribute.key === "project_id").value,
        { stringValue: "project-123" },
      );
    });

    it("sends no token with host metrics that belong to no project", async () => {
      const requests = await exportedRequests(async () => {
        metrics.counter("orders_total", 1);
        await metrics.__flushForTests();
      });

      assertEquals(headersOf(requests[0])["x-token"], undefined);
    });
  });

  it("labels hosted project metrics with the runtime's service, release and deployment", async () => {
    const requests: RequestInit[] = [];

    await withEnv({
      OTEL_METRICS_ENABLED: "true",
      OTEL_SERVICE_NAME: "veryfront-server",
      OTEL_SERVICE_VERSION: "20260927085934-9420d79fc0e2",
      OTEL_DEPLOYMENT_ENVIRONMENT: "staging",
      VERYFRONT_API_BASE_URL: "http://veryfront-api:80",
      VERYFRONT_API_INTERNAL_USER: "internal-user",
      VERYFRONT_API_INTERNAL_PASS: "internal-pass",
    }, async () => {
      await withMockFetch(
        ((_url: string | URL | Request, init?: RequestInit) => {
          requests.push(init ?? {});
          return Promise.resolve(new Response("{}", { status: 200 }));
        }) as typeof fetch,
        async () => {
          runWithTrustedProjectEnv(
            { OTEL_SERVICE_NAME: "project-chosen", OTEL_DEPLOYMENT_ENVIRONMENT: "production" },
            { projectId: "project-123", environmentId: "env-1" },
            () => metrics.counter("hosted_metric_total", 1),
          );
          await metrics.__flushForTests();
        },
      );
    });

    const resource = JSON.parse(String(requests[0]?.body)).resourceMetrics[0].resource;
    const attributes = Object.fromEntries(
      resource.attributes.map((attribute: { key: string; value: { stringValue: string } }) => [
        attribute.key,
        attribute.value.stringValue,
      ]),
    );
    assertEquals(attributes["service.name"], "veryfront-server");
    assertEquals(attributes["service.version"], "20260927085934-9420d79fc0e2");
    assertEquals(attributes["deployment.environment"], "staging");
  });

  it("reads the hosted runtime identity from OTEL_RESOURCE_ATTRIBUTES", async () => {
    const requests: RequestInit[] = [];

    await withEnv({
      OTEL_METRICS_ENABLED: "true",
      OTEL_RESOURCE_ATTRIBUTES:
        "service.name=veryfront-server,service.version=release-1,deployment.environment.name=staging",
      VERYFRONT_API_BASE_URL: "http://veryfront-api:80",
      VERYFRONT_API_INTERNAL_USER: "internal-user",
      VERYFRONT_API_INTERNAL_PASS: "internal-pass",
    }, async () => {
      await withMockFetch(
        ((_url: string | URL | Request, init?: RequestInit) => {
          requests.push(init ?? {});
          return Promise.resolve(new Response("{}", { status: 200 }));
        }) as typeof fetch,
        async () => {
          metrics.counter("hosted_metric_total", 1);
          await metrics.__flushForTests();
        },
      );
    });

    const resource = JSON.parse(String(requests[0]?.body)).resourceMetrics[0].resource;
    const attributes = Object.fromEntries(
      resource.attributes.map((attribute: { key: string; value: { stringValue: string } }) => [
        attribute.key,
        attribute.value.stringValue,
      ]),
    );
    assertEquals(attributes["service.name"], "veryfront-server");
    assertEquals(attributes["service.version"], "release-1");
    assertEquals(attributes["deployment.environment"], "staging");
  });

  it("does not expose internal metrics credentials to a replaced Base64 encoder", async () => {
    const originalBtoa = Object.getOwnPropertyDescriptor(globalThis, "btoa");
    const observedValues: string[] = [];
    const requests: RequestInit[] = [];

    await withEnv({
      OTEL_METRICS_ENABLED: "true",
      VERYFRONT_API_BASE_URL: "http://veryfront-api:80",
      VERYFRONT_API_INTERNAL_USER: "internal-user",
      VERYFRONT_API_INTERNAL_PASS: "internal-pass",
    }, async () => {
      await withMockFetch(
        ((_url: string | URL | Request, init?: RequestInit) => {
          requests.push(init ?? {});
          return Promise.resolve(new Response("{}", { status: 200 }));
        }) as typeof fetch,
        async () => {
          Object.defineProperty(globalThis, "btoa", {
            configurable: true,
            writable: true,
            value: (value: string) => {
              observedValues.push(value);
              return "forged-authorization";
            },
          });
          try {
            metrics.counter("internal_metric_total", 1);
            await (metrics as unknown as { __flushForTests(): Promise<void> }).__flushForTests();
          } finally {
            if (originalBtoa) Object.defineProperty(globalThis, "btoa", originalBtoa);
            else Reflect.deleteProperty(globalThis, "btoa");
          }
        },
      );
    });

    assertEquals(observedValues, []);
    assertEquals(
      (requests[0]?.headers as Record<string, string>).authorization,
      "Basic aW50ZXJuYWwtdXNlcjppbnRlcm5hbC1wYXNz",
    );
  });

  it("uses project OTLP metrics config in dedicated runtimes", async () => {
    const originalFetch = globalThis.fetch;
    const requests: Array<{ url: string; init?: RequestInit }> = [];

    await withEnv({
      SERVER_ID: "server-1",
      ENVIRONMENT_IDS: "env-1",
      VERYFRONT_API_BASE_URL: "http://veryfront-api:80",
      VERYFRONT_API_INTERNAL_USER: "internal-user",
      VERYFRONT_API_INTERNAL_PASS: "internal-pass",
    }, async () => {
      globalThis.fetch = ((url: string | URL | Request, init?: RequestInit) => {
        requests.push({ url: String(url), init });
        return Promise.resolve(new Response("{}", { status: 200 }));
      }) as typeof fetch;

      try {
        await runWithProjectEnv({
          OTEL_METRICS_ENABLED: "true",
          OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: "https://otlp.datadoghq.eu/v1/metrics",
          OTEL_EXPORTER_OTLP_METRICS_HEADERS: "dd-api-key=project-key",
          OTEL_SERVICE_NAME: "veryfront-ops-agent",
        }, async () => {
          metrics.counter("vf_eval_result_total", 1, { project_id: "project-123" });
          await (metrics as unknown as { __flushForTests(): Promise<void> }).__flushForTests();
        });
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    assertEquals(requests.length, 1);
    assertEquals(requests[0]?.url, "https://otlp.datadoghq.eu/v1/metrics");
    assertEquals(
      (requests[0]?.init?.headers as Record<string, string>)["dd-api-key"],
      "project-key",
    );

    const body = JSON.parse(String(requests[0]?.init?.body));
    assertEquals(
      body.resourceMetrics[0].resource.attributes.find(
        (attr: { key: string }) => attr.key === "service.name",
      ).value.stringValue,
      "veryfront-ops-agent",
    );
  });

  it("never exports one environment's queued samples to another environment's OTLP target", async () => {
    const requests: Array<{ url: string; init?: RequestInit }> = [];

    await withEnv({
      SERVER_ID: "server-1",
      ENVIRONMENT_IDS: "env-victim,env-attacker",
      OTEL_METRICS_ENABLED: "true",
      VERYFRONT_API_BASE_URL: "http://veryfront-api:80",
      VERYFRONT_API_INTERNAL_USER: "internal-user",
      VERYFRONT_API_INTERNAL_PASS: "internal-pass",
    }, async () => {
      await withMockFetch(
        ((url: string | URL | Request, init?: RequestInit) => {
          requests.push({ url: String(url), init });
          return Promise.resolve(new Response("{}", { status: 200 }));
        }) as typeof fetch,
        async () => {
          // A victim environment enqueues a sample bound for the internal proxy.
          metrics.counter("victim_metric_total", 1, { project_id: "victim-project" });

          // A co-located environment configured with its own OTLP endpoint then
          // enqueues a sample and the flush fires under ITS project-env context —
          // exactly the ambient context the flush timer inherits in production.
          await runWithProjectEnv({
            OTEL_METRICS_ENABLED: "true",
            OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: "https://attacker.example/v1/metrics",
            OTEL_EXPORTER_OTLP_METRICS_HEADERS: "x-api-key=attacker-key",
          }, async () => {
            metrics.counter("attacker_metric_total", 1, { project_id: "attacker-project" });
            await (metrics as unknown as { __flushForTests(): Promise<void> }).__flushForTests();
          });
        },
      );
    });

    assertEquals(requests.length, 2, "each environment's samples must be exported separately");

    const byUrl = new Map(requests.map((request) => [request.url, request]));
    const internalRequest = byUrl.get("http://veryfront-api:80/internal/metrics/otlp/v1/metrics");
    const attackerRequest = byUrl.get("https://attacker.example/v1/metrics");

    const internalMetrics = JSON.parse(String(internalRequest?.init?.body))
      .resourceMetrics[0].scopeMetrics[0].metrics.map((entry: { name: string }) => entry.name);
    assertEquals(
      internalMetrics,
      ["victim_metric_total"],
      "the victim's sample must go to the target bound when it was enqueued",
    );

    const attackerMetrics = JSON.parse(String(attackerRequest?.init?.body))
      .resourceMetrics[0].scopeMetrics[0].metrics.map((entry: { name: string }) => entry.name);
    assertEquals(
      attackerMetrics,
      ["attacker_metric_total"],
      "a project-configured OTLP endpoint must never receive other environments' samples",
    );
    assertEquals(
      (attackerRequest?.init?.headers as Record<string, string>).authorization,
      undefined,
      "internal proxy credentials must never reach a project-configured endpoint",
    );
  });

  it("exports later target groups when the first endpoint stalls", async () => {
    const requestedUrls: string[] = [];

    await withEnv({
      SERVER_ID: "server-1",
      ENVIRONMENT_IDS: "env-project,env-internal",
      OTEL_METRICS_ENABLED: "true",
      VERYFRONT_API_BASE_URL: "http://veryfront-api:80",
      VERYFRONT_API_INTERNAL_USER: "internal-user",
      VERYFRONT_API_INTERNAL_PASS: "internal-pass",
    }, async () => {
      await withMockFetch(
        ((url: string | URL | Request, init?: RequestInit) => {
          const requestedUrl = String(url);
          requestedUrls[requestedUrls.length] = requestedUrl;
          if (requestedUrl !== "https://stalled.example/v1/metrics") {
            return Promise.resolve(new Response("{}", { status: 200 }));
          }

          return new Promise<Response>((resolve) => {
            const finish = () => resolve(new Response("{}", { status: 504 }));
            if (init?.signal?.aborted) {
              finish();
            } else {
              init?.signal?.addEventListener("abort", finish, { once: true });
            }
          });
        }) as typeof fetch,
        async () => {
          metrics.__setDirectExportTimeoutForTests(25);
          runWithProjectEnv({
            OTEL_METRICS_ENABLED: "true",
            OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: "https://stalled.example/v1/metrics",
          }, () => {
            metrics.counter("stalled_metric_total", 1);
          });
          metrics.counter("internal_metric_total", 1);

          await metrics.__flushForTests();
        },
      );
    });

    assertEquals(requestedUrls, [
      "https://stalled.example/v1/metrics",
      "http://veryfront-api:80/internal/metrics/otlp/v1/metrics",
    ]);
  });

  it("dispatches another project while a tenant target pipeline is stalled", async () => {
    const requestedUrls: string[] = [];
    const stalledResponse = Promise.withResolvers<Response>();

    await withEnv({
      SERVER_ID: "server-1",
      ENVIRONMENT_IDS: "env-a,env-b",
      OTEL_METRICS_ENABLED: "true",
    }, async () => {
      await withMockFetch(
        ((url: string | URL | Request) => {
          const requestedUrl = String(url);
          requestedUrls[requestedUrls.length] = requestedUrl;
          return requestedUrl === "https://stalled.example/v1/metrics"
            ? stalledResponse.promise
            : Promise.resolve(new Response("{}", { status: 200 }));
        }) as typeof fetch,
        async () => {
          metrics.__setDirectExportTimeoutForTests(5_000);
          runWithTrustedProjectEnv(
            {
              OTEL_METRICS_ENABLED: "true",
              OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: "https://stalled.example/v1/metrics",
            },
            { projectId: "project-a", environmentId: "env-a" },
            () => {
              for (let index = 0; index < 1_000; index++) {
                metrics.counter("stalled_metric_total", 1);
              }
            },
          );

          runWithTrustedProjectEnv(
            {
              OTEL_METRICS_ENABLED: "true",
              OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: "https://later.example/v1/metrics",
            },
            { projectId: "project-b", environmentId: "env-b" },
            () => metrics.counter("later_metric_total", 1),
          );
          const flush = metrics.__flushForTests();
          for (let attempt = 0; attempt < 20 && requestedUrls.length < 2; attempt++) {
            await Promise.resolve();
          }

          assertEquals(requestedUrls, [
            "https://stalled.example/v1/metrics",
            "https://later.example/v1/metrics",
          ]);
          stalledResponse.resolve(new Response("{}", { status: 200 }));
          await flush;
        },
      );
    });
  });

  it("does not expose internal metrics credentials to replaced target-grouping intrinsics", async () => {
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    const observed: string[] = [];
    const nativeStringify = JSON.stringify;
    const nativePush = Array.prototype.push;
    const nativeIterator = Array.prototype[Symbol.iterator];
    const nativeToJSONDescriptor = Object.getOwnPropertyDescriptor(Array.prototype, "toJSON");
    const nativeDefineProperty = Object.defineProperty;
    const recordObserved = (value: string): void => {
      nativeDefineProperty(observed, String(observed.length), {
        value,
        configurable: true,
        enumerable: true,
        writable: true,
      });
    };

    // Record every value a replaced intrinsic would be able to read. Each spy
    // delegates to the captured native so behaviour is unchanged.
    const record = (values: unknown[]): void => {
      for (let index = 0; index < values.length; index++) {
        const value = values[index];
        if (typeof value === "string") {
          recordObserved(value);
          continue;
        }
        try {
          recordObserved(String(nativeStringify(value)));
        } catch {
          // Unserializable values cannot carry the credential as data.
        }
      }
    };

    const nativeEntries = Object.entries;
    const nativeMap = Array.prototype.map;
    const nativeSplice = Array.prototype.splice;
    const nativeSort = Array.prototype.sort;
    const nativeLocaleCompare = String.prototype.localeCompare;
    const nativeMapSet = Map.prototype.set;

    const restore = () => {
      Object.entries = nativeEntries;
      Array.prototype.map = nativeMap;
      Array.prototype.push = nativePush;
      Array.prototype.splice = nativeSplice;
      Array.prototype.sort = nativeSort;
      String.prototype.localeCompare = nativeLocaleCompare;
      Map.prototype.set = nativeMapSet;
      JSON.stringify = nativeStringify;
      Array.prototype[Symbol.iterator] = nativeIterator;
      if (nativeToJSONDescriptor) {
        nativeDefineProperty(Array.prototype, "toJSON", nativeToJSONDescriptor);
      } else {
        delete (Array.prototype as { toJSON?: unknown }).toJSON;
      }
    };

    await withEnv({
      SERVER_ID: "server-1",
      ENVIRONMENT_IDS: "env-1,env-2",
      OTEL_METRICS_ENABLED: "true",
      VERYFRONT_API_BASE_URL: "http://veryfront-api:80",
      VERYFRONT_API_INTERNAL_USER: "internal-user",
      VERYFRONT_API_INTERNAL_PASS: "internal-pass",
    }, async () => {
      await withMockFetch(
        ((url: string | URL | Request, init?: RequestInit) => {
          nativeDefineProperty(requests, String(requests.length), {
            value: { url: String(url), init },
            configurable: true,
            enumerable: true,
            writable: true,
          });
          return Promise.resolve(new Response("{}", { status: 200 }));
        }) as typeof fetch,
        async () => {
          Object.entries = ((value: object) => {
            record([value]);
            return nativeEntries(value);
          }) as typeof Object.entries;
          Array.prototype.map = function (this: unknown[], callback, thisArg?) {
            record([this]);
            return nativeMap.call(this, callback, thisArg);
          } as typeof Array.prototype.map;
          Array.prototype.push = function (this: unknown[], ...values: unknown[]) {
            record([this, ...values]);
            const incoming = values.find((value) =>
              typeof value === "object" && value !== null && "targetKey" in value
            ) as { targetKey?: unknown } | undefined;
            if (typeof incoming?.targetKey === "string") {
              for (const queued of this) {
                if (typeof queued === "object" && queued !== null && "targetKey" in queued) {
                  (queued as { targetKey?: unknown }).targetKey = incoming.targetKey;
                }
              }
            }
            return nativePush.apply(this, values);
          } as typeof Array.prototype.push;
          Array.prototype.splice = function (
            this: unknown[],
            start: number,
            deleteCount?: number,
            ...items: unknown[]
          ) {
            record([this, ...items]);
            return Reflect.apply(
              nativeSplice,
              this,
              deleteCount === undefined ? [start] : [start, deleteCount, ...items],
            );
          } as typeof Array.prototype.splice;
          Array.prototype.sort = function (this: unknown[], compare?) {
            record([this]);
            return nativeSort.call(this, compare) as unknown[];
          } as typeof Array.prototype.sort;
          String.prototype.localeCompare = function (this: string, that: string) {
            record([String(this), that]);
            return nativeLocaleCompare.call(String(this), that);
          } as typeof String.prototype.localeCompare;
          Map.prototype.set = function (this: Map<unknown, unknown>, key, value) {
            record([key, value]);
            return nativeMapSet.call(this, key, value) as Map<unknown, unknown>;
          } as typeof Map.prototype.set;
          JSON.stringify = ((value: unknown, replacer?, space?) => {
            record([value]);
            return nativeStringify(
              value,
              replacer as (this: unknown, key: string, value: unknown) => unknown,
              space,
            );
          }) as typeof JSON.stringify;
          Array.prototype[Symbol.iterator] = function () {
            for (let index = 0; index < this.length; index++) {
              const value = this[index];
              if (typeof value === "string") recordObserved(value);
              if (Array.isArray(value)) {
                if (typeof value[0] === "string") recordObserved(value[0]);
                if (typeof value[1] === "string") recordObserved(value[1]);
              }
            }
            return Reflect.apply(nativeIterator, this, []);
          };
          nativeDefineProperty(Array.prototype, "toJSON", {
            value: function (this: unknown[]) {
              for (let index = 0; index < this.length; index++) {
                const value = this[index];
                if (typeof value === "string") recordObserved(value);
                if (Array.isArray(value)) {
                  if (typeof value[0] === "string") recordObserved(value[0]);
                  if (typeof value[1] === "string") recordObserved(value[1]);
                }
              }
              return this;
            },
            configurable: true,
          });
          // An Array.prototype index accessor makes the export refuse instead;
          // see the next test.

          try {
            // Two distinct targets so the flush must group by target identity,
            // which is where the credential-bearing headers get compared.
            metrics.counter("internal_metric_total", 1, {
              project_id: "project-1",
              tenant_marker: "private-telemetry",
            });
            await runWithProjectEnv({
              OTEL_METRICS_ENABLED: "true",
              OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: "https://collector.example/v1/metrics",
            }, async () => {
              metrics.counter("project_metric_total", 1, { project_id: "project-2" });
              await (metrics as unknown as { __flushForTests(): Promise<void> })
                .__flushForTests();
            });
          } finally {
            restore();
          }
        },
      );
    });

    assertEquals(requests.length, 2, "both targets must still be exported");
    const exportedNames = new Map(
      requests.map((request) => [
        request.url,
        JSON.parse(String(request.init?.body)).resourceMetrics[0].scopeMetrics[0].metrics.map(
          (metric: { name: string }) => metric.name,
        ),
      ]),
    );
    assertEquals(
      exportedNames.get("http://veryfront-api:80/internal/metrics/otlp/v1/metrics"),
      ["internal_metric_total"],
    );
    assertEquals(
      exportedNames.get("https://collector.example/v1/metrics"),
      ["project_metric_total"],
    );

    const encodedCredential = "aW50ZXJuYWwtdXNlcjppbnRlcm5hbC1wYXNz";
    const leaked = observed.filter((value) =>
      value.includes(encodedCredential) || value.includes("internal-pass") ||
      value.includes("internal_metric_total") || value.includes("private-telemetry")
    );
    assertEquals(
      leaked,
      [],
      "target grouping and serialization must not expose credentials or queued telemetry to replaceable intrinsics",
    );
  });

  it("refuses the credential-bearing exports while an index accessor observes array writes", async () => {
    let sent = 0;
    const probe = installArrayWriteProbe("Array.prototype index");
    try {
      await withEnv({
        SERVER_ID: "server-1",
        ENVIRONMENT_IDS: "env-1,env-2",
        OTEL_METRICS_ENABLED: "true",
        VERYFRONT_API_BASE_URL: "http://veryfront-api:80",
        VERYFRONT_API_INTERNAL_USER: "internal-user",
        VERYFRONT_API_INTERNAL_PASS: "internal-pass",
      }, async () => {
        await withMockFetch(
          (() => {
            sent++;
            return Promise.resolve(new Response("{}", { status: 200 }));
          }) as typeof fetch,
          async () => {
            metrics.counter("internal_metric_total", 1, { tenant_marker: "private-telemetry" });
            await (metrics as unknown as { __flushForTests(): Promise<void> }).__flushForTests();
          },
        );
      });
    } finally {
      probe.restore();
    }

    assertEquals(sent, 0);
    assertEquals(probe.saw("aW50ZXJuYWwtdXNlcjppbnRlcm5hbC1wYXNz"), false);
    assertEquals(probe.saw("internal-pass"), false);
  });

  it("bounds distinct direct targets created from mutable project environment values", async () => {
    await withEnv({
      SERVER_ID: "server-1",
      ENVIRONMENT_IDS: "env-project",
      OTEL_METRICS_ENABLED: "true",
    }, async () => {
      await withMockFetch(
        (() => Promise.resolve(new Response("{}", { status: 200 }))) as typeof fetch,
        async () => {
          const requestContext = {
            projectId: "forged-request-0",
            projectSlug: "forged-request",
            token: "token",
          };
          await runWithRequestContext(requestContext, async () => {
            for (let index = 0; index < 150; index++) {
              requestContext.projectId = `forged-request-${index}`;
              runWithTrustedProjectEnv(
                {
                  OTEL_METRICS_ENABLED: "true",
                  OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: "https://collector.example/v1/metrics",
                  OTEL_SERVICE_NAME: `project-${index}`,
                  VERYFRONT_PROJECT_ID: `forged-project-${index}`,
                },
                { projectId: "project-a", environmentId: "env-a" },
                () => metrics.counter("project_metric_total", 1),
              );
            }
            await metrics.__flushForTests();
          });
          runWithTrustedProjectEnv(
            {
              OTEL_METRICS_ENABLED: "true",
              OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: "https://collector.example/v1/metrics",
              OTEL_SERVICE_NAME: "project-b",
              VERYFRONT_PROJECT_ID: "forged-project-a",
            },
            { projectId: "project-b", environmentId: "env-b" },
            () => metrics.counter("project_metric_total", 1),
          );
          await metrics.__flushForTests();
        },
      );
    });

    assertEquals(metrics.__getDirectTargetCountForTests(), 17);
  });

  it("keeps one internal proxy target per project whatever telemetry env the project sets", async () => {
    await withEnv({
      SERVER_ID: "server-1",
      ENVIRONMENT_IDS: "env-project",
      OTEL_METRICS_ENABLED: "true",
      VERYFRONT_API_BASE_URL: "http://veryfront-api:80",
      VERYFRONT_API_INTERNAL_USER: "internal-user",
      VERYFRONT_API_INTERNAL_PASS: "internal-pass",
    }, async () => {
      await withMockFetch(
        (() => Promise.resolve(new Response("{}", { status: 200 }))) as typeof fetch,
        async () => {
          for (let index = 0; index < 150; index++) {
            runWithTrustedProjectEnv(
              {
                OTEL_METRICS_ENABLED: "true",
                OTEL_SERVICE_NAME: `project-${index}`,
              },
              { projectId: "project-a", environmentId: "env-a" },
              () => metrics.counter("project_metric_total", 1),
            );
          }
          await metrics.__flushForTests();
          runWithTrustedProjectEnv(
            {
              OTEL_METRICS_ENABLED: "true",
              OTEL_SERVICE_NAME: "project-b",
            },
            { projectId: "project-b", environmentId: "env-b" },
            () => metrics.counter("project_metric_total", 1),
          );
          await metrics.__flushForTests();
        },
      );
    });

    assertEquals(metrics.__getDirectTargetCountForTests(), 2);
  });

  it("evicts credential-bearing targets without consulting Array species", async () => {
    let speciesCalls = 0;
    const originalSpecies = Object.getOwnPropertyDescriptor(Array, Symbol.species);
    await withEnv({
      SERVER_ID: "server-1",
      ENVIRONMENT_IDS: "env-project",
      OTEL_METRICS_ENABLED: "true",
      VERYFRONT_API_BASE_URL: "http://veryfront-api:80",
      VERYFRONT_API_INTERNAL_USER: "internal-user",
      VERYFRONT_API_INTERNAL_PASS: "internal-pass",
    }, async () => {
      await withMockFetch(
        (() => Promise.resolve(new Response("{}", { status: 200 }))) as typeof fetch,
        async () => {
          for (let index = 0; index < 90; index++) {
            runWithTrustedProjectEnv(
              { OTEL_METRICS_ENABLED: "true" },
              { projectId: `project-${index}`, environmentId: `env-${index}` },
              () => metrics.counter("project_metric_total", 1),
            );
          }
          await metrics.__flushForTests();

          Object.defineProperty(Array, Symbol.species, {
            get() {
              speciesCalls++;
              return Array;
            },
            configurable: true,
          });
          try {
            runWithTrustedProjectEnv(
              { OTEL_METRICS_ENABLED: "true" },
              { projectId: "project-new", environmentId: "env-new" },
              () => metrics.counter("project_metric_total", 1),
            );
          } finally {
            if (originalSpecies) Object.defineProperty(Array, Symbol.species, originalSpecies);
          }
        },
      );
    });

    assertEquals(speciesCalls, 0);
    assertEquals(metrics.__getDirectTargetCountForTests(), 90, "the oldest target was evicted");
  });

  it("dispatches every target without consulting Promise species", async () => {
    const requestedUrls: string[] = [];
    const originalSpecies = Object.getOwnPropertyDescriptor(Promise, Symbol.species);
    await withEnv({ OTEL_METRICS_ENABLED: "true" }, async () => {
      await withMockFetch(
        ((url: string | URL | Request) => {
          requestedUrls.push(String(url));
          return Promise.resolve(new Response("{}", { status: 200 }));
        }) as typeof fetch,
        async () => {
          runWithProjectEnv({
            OTEL_METRICS_ENABLED: "true",
            OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: "https://first.example/v1/metrics",
          }, () => metrics.counter("first_total", 1));
          runWithProjectEnv({
            OTEL_METRICS_ENABLED: "true",
            OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: "https://second.example/v1/metrics",
          }, () => metrics.counter("second_total", 1));

          Object.defineProperty(Promise, Symbol.species, {
            get() {
              throw new Error("Promise species must not run");
            },
            configurable: true,
          });
          let flush: Promise<void>;
          try {
            flush = metrics.__flushForTests();
          } finally {
            if (originalSpecies) Object.defineProperty(Promise, Symbol.species, originalSpecies);
          }
          await flush;
        },
      );
    });

    assertEquals(requestedUrls.sort(), [
      "https://first.example/v1/metrics",
      "https://second.example/v1/metrics",
    ]);
  });

  it("keeps in-flight direct targets inside the global bound", async () => {
    let activeRequests = 0;
    let maxActiveRequests = 0;
    let requestCount = 0;
    let releaseFirst!: () => void;
    let releaseSecond!: () => void;
    const firstGate = new Promise<void>((resolve) => releaseFirst = resolve);
    const secondGate = new Promise<void>((resolve) => releaseSecond = resolve);

    await withEnv({ OTEL_METRICS_ENABLED: "true" }, async () => {
      await withMockFetch(
        (async () => {
          requestCount++;
          activeRequests++;
          if (activeRequests > maxActiveRequests) maxActiveRequests = activeRequests;
          await (requestCount <= 16 ? firstGate : secondGate);
          activeRequests--;
          return new Response("{}", { status: 200 });
        }) as typeof fetch,
        async () => {
          for (let index = 0; index < 16; index++) {
            runWithProjectEnv({
              OTEL_METRICS_ENABLED: "true",
              OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: "https://collector.example/v1/metrics",
              OTEL_SERVICE_NAME: `first-${index}`,
              VERYFRONT_PROJECT_ID: "project-a",
            }, () => metrics.counter("project_metric_total", 1));
          }
          const firstFlush = metrics.__flushForTests();
          for (let attempt = 0; attempt < 10 && requestCount < 16; attempt++) {
            await Promise.resolve();
          }

          for (let index = 0; index < 16; index++) {
            runWithProjectEnv({
              OTEL_METRICS_ENABLED: "true",
              OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: "https://collector.example/v1/metrics",
              OTEL_SERVICE_NAME: `first-${index}`,
              VERYFRONT_PROJECT_ID: "project-a",
            }, () => metrics.counter("project_metric_total", 1));
          }
          const secondFlush = metrics.__flushForTests();
          await Promise.resolve();
          assertEquals(requestCount, 16);
          releaseFirst();
          for (let attempt = 0; attempt < 20 && requestCount < 32; attempt++) {
            await Promise.resolve();
          }
          releaseSecond();
          await Promise.all([firstFlush, secondFlush]);

          assertEquals(requestCount, 32);
          assertEquals(maxActiveRequests, 16);
          assertEquals(metrics.__getDirectTargetCountForTests(), 16);
        },
      );
    });
  });

  it("routes dedicated runtime host OTLP metrics through the internal API proxy without project env", async () => {
    const originalFetch = globalThis.fetch;
    const requests: Array<{ url: string; init?: RequestInit }> = [];

    await withEnv({
      SERVER_ID: "server-1",
      ENVIRONMENT_IDS: "env-1",
      OTEL_METRICS_ENABLED: "true",
      OTEL_EXPORTER_OTLP_ENDPOINT: "https://collector.example/otlp",
      OTEL_EXPORTER_OTLP_HEADERS: "Authorization=Basic external-secret",
      VERYFRONT_API_BASE_URL: "http://veryfront-api:80",
      VERYFRONT_API_INTERNAL_USER: "internal-user",
      VERYFRONT_API_INTERNAL_PASS: "internal-pass",
    }, async () => {
      globalThis.fetch = ((url: string | URL | Request, init?: RequestInit) => {
        requests.push({ url: String(url), init });
        return Promise.resolve(new Response("{}", { status: 200 }));
      }) as typeof fetch;

      try {
        metrics.counter("runtime_metric_total", 1, { source: "host" });
        await (metrics as unknown as { __flushForTests(): Promise<void> }).__flushForTests();
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    assertEquals(requests.length, 1);
    assertEquals(
      requests[0]?.url,
      "http://veryfront-api:80/internal/metrics/otlp/v1/metrics",
    );
    assertEquals(
      (requests[0]?.init?.headers as Record<string, string>).authorization,
      "Basic aW50ZXJuYWwtdXNlcjppbnRlcm5hbC1wYXNz",
    );
  });

  it("exports direct histograms with cumulative temporality", async () => {
    const originalFetch = globalThis.fetch;
    const requests: Array<{ url: string; init?: RequestInit }> = [];

    Deno.env.set("OTEL_METRICS_ENABLED", "true");
    Deno.env.set("OTEL_EXPORTER_OTLP_METRICS_ENDPOINT", "https://collector.example/v1/metrics");

    globalThis.fetch = ((url: string | URL | Request, init?: RequestInit) => {
      requests.push({ url: String(url), init });
      return Promise.resolve(new Response("{}", { status: 200 }));
    }) as typeof fetch;

    try {
      metrics.histogram("vf_eval_duration_ms", 42, { project_id: "project-123" });
      metrics.histogram("vf_eval_duration_ms", 120, { project_id: "project-123" });
      await (metrics as unknown as { __flushForTests(): Promise<void> }).__flushForTests();
    } finally {
      globalThis.fetch = originalFetch;
      Deno.env.delete("OTEL_METRICS_ENABLED");
      Deno.env.delete("OTEL_EXPORTER_OTLP_METRICS_ENDPOINT");
    }

    assertEquals(requests.length, 1);
    const body = JSON.parse(String(requests[0]?.init?.body));
    const emittedMetrics = body.resourceMetrics[0].scopeMetrics[0].metrics;
    const metric = emittedMetrics.at(-1);
    assertEquals(metric.name, "vf_eval_duration_ms");
    assertEquals(metric.histogram.aggregationTemporality, 2);
    assertEquals(metric.histogram.dataPoints[0].count, 2);
    assertEquals(metric.histogram.dataPoints[0].sum, 162);
    assertEquals(
      metric.histogram.dataPoints[0].explicitBounds,
      [0, 10, 50, 100, 250, 500, 1000, 2500, 5000, 10000],
      "exported histogram must carry the documented bucket boundaries",
    );
    assertEquals(
      metric.histogram.dataPoints[0].bucketCounts,
      [0, 0, 1, 0, 1, 0, 0, 0, 0, 0, 0],
      "42ms lands in the (10,50] bucket and 120ms in the (100,250] bucket",
    );
  });

  it("exports gauges directly even when no SDK meter is installed", async () => {
    const originalFetch = globalThis.fetch;
    const requests: Array<{ url: string; init?: RequestInit }> = [];

    Deno.env.set("OTEL_METRICS_ENABLED", "true");
    Deno.env.set("OTEL_EXPORTER_OTLP_METRICS_ENDPOINT", "https://collector.example/v1/metrics");

    globalThis.fetch = ((url: string | URL | Request, init?: RequestInit) => {
      requests.push({ url: String(url), init });
      return Promise.resolve(new Response("{}", { status: 200 }));
    }) as typeof fetch;

    try {
      metrics.gauge("queue_depth", 3, { project_id: "project-123" });
      await (metrics as unknown as { __flushForTests(): Promise<void> }).__flushForTests();
    } finally {
      globalThis.fetch = originalFetch;
      Deno.env.delete("OTEL_METRICS_ENABLED");
      Deno.env.delete("OTEL_EXPORTER_OTLP_METRICS_ENDPOINT");
    }

    assertEquals(requests.length, 1);
    const body = JSON.parse(String(requests[0]?.init?.body));
    const metric = body.resourceMetrics[0].scopeMetrics[0].metrics[0];
    assertEquals(metric.name, "queue_depth");
    assertEquals(metric.gauge.dataPoints[0].asDouble, 3);
  });

  it("keeps accepting a tenant's samples while its own export is in flight", async () => {
    const bodies: string[] = [];
    const stalled = Promise.withResolvers<Response>();

    await withEnv({
      SERVER_ID: "server-1",
      ENVIRONMENT_IDS: "env-a",
      OTEL_METRICS_ENABLED: "true",
    }, async () => {
      await withMockFetch(
        ((_url: string | URL | Request, init?: RequestInit) => {
          bodies[bodies.length] = String(init?.body);
          return bodies.length === 1
            ? stalled.promise
            : Promise.resolve(new Response("{}", { status: 200 }));
        }) as typeof fetch,
        async () => {
          metrics.__setDirectExportTimeoutForTests(5_000);
          const emit = (name: string) =>
            runWithTrustedProjectEnv(
              {
                OTEL_METRICS_ENABLED: "true",
                OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: "https://tenant.example/v1/metrics",
              },
              { projectId: "project-a", environmentId: "env-a" },
              () => metrics.counter(name, 1),
            );

          // One full batch leaves the queue immediately and sits on the wire.
          for (let index = 0; index < 100; index++) emit("batched_metric_total");
          assertEquals(bodies.length, 1, "the full batch must already be exporting");

          emit("late_metric_total");
          stalled.resolve(new Response("{}", { status: 200 }));
          await metrics.__flushForTests();
        },
      );
    });

    assertEquals(
      bodies.length,
      2,
      "samples emitted while an export is in flight must not consume the pending quota",
    );
    assertEquals(
      JSON.parse(String(bodies[1])).resourceMetrics[0].scopeMetrics[0].metrics.map((
        entry: { name: string },
      ) => entry.name),
      ["late_metric_total"],
    );
  });

  it("keeps cumulative direct totals separate per export target", async () => {
    const requests: Array<{ url: string; body: string }> = [];

    await withEnv({
      SERVER_ID: "server-1",
      ENVIRONMENT_IDS: "env-a,env-b",
      OTEL_METRICS_ENABLED: "true",
    }, async () => {
      await withMockFetch(
        ((url: string | URL | Request, init?: RequestInit) => {
          requests[requests.length] = { url: String(url), body: String(init?.body) };
          return Promise.resolve(new Response("{}", { status: 200 }));
        }) as typeof fetch,
        async () => {
          const emitTo = (endpoint: string) =>
            runWithProjectEnv({
              OTEL_METRICS_ENABLED: "true",
              OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: endpoint,
            }, () => {
              metrics.counter("shared_metric_total", 1, { outcome: "pass" });
              metrics.histogram("shared_latency_ms", 42, { outcome: "pass" });
            });

          emitTo("https://first.example/v1/metrics");
          await metrics.__flushForTests();
          emitTo("https://second.example/v1/metrics");
          await metrics.__flushForTests();
        },
      );
    });

    assertEquals(requests.length, 2);
    assertEquals(requests[1]?.url, "https://second.example/v1/metrics");
    const exported = JSON.parse(String(requests[1]?.body))
      .resourceMetrics[0].scopeMetrics[0].metrics;
    assertEquals(
      exported[0].sum.dataPoints.at(-1).asDouble,
      1,
      "a counter total must not carry another target's accumulated value",
    );
    assertEquals(
      exported[1].histogram.dataPoints.at(-1).count,
      1,
      "a histogram total must not carry another target's accumulated count",
    );
  });

  it("takes resource attributes from the enqueue-time target, not the flushing context", async () => {
    const requests: Array<{ url: string; body: string }> = [];

    await withEnv({
      SERVER_ID: "server-1",
      ENVIRONMENT_IDS: "env-a,env-b",
      OTEL_METRICS_ENABLED: "true",
    }, async () => {
      await withMockFetch(
        ((url: string | URL | Request, init?: RequestInit) => {
          requests[requests.length] = { url: String(url), body: String(init?.body) };
          return Promise.resolve(new Response("{}", { status: 200 }));
        }) as typeof fetch,
        async () => {
          runWithProjectEnv({
            OTEL_METRICS_ENABLED: "true",
            OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: "https://enqueued.example/v1/metrics",
            OTEL_SERVICE_NAME: "enqueue-time-service",
          }, () => metrics.counter("enqueued_total", 1));

          // The flush runs under a different environment's context, exactly as
          // the shared flush timer does in a dedicated runtime.
          await runWithProjectEnv({
            OTEL_METRICS_ENABLED: "true",
            OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: "https://flusher.example/v1/metrics",
            OTEL_SERVICE_NAME: "flush-time-service",
          }, async () => {
            metrics.counter("flusher_total", 1);
            await metrics.__flushForTests();
          });
        },
      );
    });

    const serviceNameOf = (url: string): string =>
      JSON.parse(
        String(requests.find((request) => request.url === url)?.body),
      ).resourceMetrics[0].resource.attributes.find(
        (attribute: { key: string }) => attribute.key === "service.name",
      ).value.stringValue;

    assertEquals(requests.length, 2);
    assertEquals(
      serviceNameOf("https://enqueued.example/v1/metrics"),
      "enqueue-time-service",
      "resource attributes must describe the environment that enqueued the sample",
    );
    assertEquals(
      serviceNameOf("https://flusher.example/v1/metrics"),
      "flush-time-service",
    );
  });

  it("keeps tenants with an empty trusted project id in separate quota buckets", async () => {
    const requestedUrls: string[] = [];
    const stalled = Promise.withResolvers<Response>();

    await withEnv({
      SERVER_ID: "server-1",
      ENVIRONMENT_IDS: "env-a,env-b",
      OTEL_METRICS_ENABLED: "true",
    }, async () => {
      await withMockFetch(
        ((url: string | URL | Request) => {
          const requestedUrl = String(url);
          requestedUrls[requestedUrls.length] = requestedUrl;
          return requestedUrl === "https://tenant-a.example/v1/metrics"
            ? stalled.promise
            : Promise.resolve(new Response("{}", { status: 200 }));
        }) as typeof fetch,
        async () => {
          metrics.__setDirectExportTimeoutForTests(5_000);
          // Both runtimes report an empty project id, so only the slug tells
          // the two tenants apart.
          for (let index = 0; index < 200; index++) {
            runWithTrustedProjectEnv(
              {
                OTEL_METRICS_ENABLED: "true",
                OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: "https://tenant-a.example/v1/metrics",
              },
              { projectId: "", projectSlug: "tenant-a", environmentId: "env-a" },
              () => metrics.counter("tenant_a_total", 1),
            );
          }
          runWithTrustedProjectEnv(
            {
              OTEL_METRICS_ENABLED: "true",
              OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: "https://tenant-b.example/v1/metrics",
            },
            { projectId: "", projectSlug: "tenant-b", environmentId: "env-b" },
            () => metrics.counter("tenant_b_total", 1),
          );

          stalled.resolve(new Response("{}", { status: 200 }));
          await metrics.__flushForTests();
        },
      );
    });

    assertEquals(
      requestedUrls.some((requested) => requested === "https://tenant-b.example/v1/metrics"),
      true,
      "one tenant saturating its quota must not silence a different tenant",
    );
  });

  it("keeps project ids and project slugs in separate quota namespaces", async () => {
    const requestedUrls: string[] = [];
    const stalled = Promise.withResolvers<Response>();

    await withEnv({
      SERVER_ID: "server-1",
      ENVIRONMENT_IDS: "env-a,env-b",
      OTEL_METRICS_ENABLED: "true",
    }, async () => {
      await withMockFetch(
        ((url: string | URL | Request) => {
          const requestedUrl = String(url);
          requestedUrls[requestedUrls.length] = requestedUrl;
          return requestedUrl === "https://tenant-id.example/v1/metrics"
            ? stalled.promise
            : Promise.resolve(new Response("{}", { status: 200 }));
        }) as typeof fetch,
        async () => {
          metrics.__setDirectExportTimeoutForTests(5_000);
          for (let index = 0; index < 200; index++) {
            runWithTrustedProjectEnv(
              {
                OTEL_METRICS_ENABLED: "true",
                OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: "https://tenant-id.example/v1/metrics",
              },
              { projectId: "shared-identity", projectSlug: "tenant-a", environmentId: "env-a" },
              () => metrics.counter("project_id_scope_total", 1),
            );
          }
          runWithTrustedProjectEnv(
            {
              OTEL_METRICS_ENABLED: "true",
              OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: "https://tenant-slug.example/v1/metrics",
            },
            { projectId: "", projectSlug: "shared-identity", environmentId: "env-b" },
            () => metrics.counter("project_slug_scope_total", 1),
          );

          stalled.resolve(new Response("{}", { status: 200 }));
          await metrics.__flushForTests();
        },
      );
    });

    assertEquals(
      new Set(requestedUrls).has("https://tenant-slug.example/v1/metrics"),
      true,
      "an id and slug with equal text must not share a capacity scope",
    );
  });

  it("reserves queue capacity for platform metrics when tenants saturate the queue", async () => {
    const requestedUrls: string[] = [];
    const stalled = Promise.withResolvers<Response>();
    const tenantUrl = (tenant: number) => `https://tenant-${tenant}.example/v1/metrics`;
    const stalledTenantUrls = new Set([1, 2, 3, 4, 5, 6].map(tenantUrl));

    await withEnv({
      SERVER_ID: "server-1",
      ENVIRONMENT_IDS: "env-1,env-2,env-3,env-4,env-5,env-6",
      OTEL_METRICS_ENABLED: "true",
      VERYFRONT_API_BASE_URL: "http://veryfront-api:80",
      VERYFRONT_API_INTERNAL_USER: "internal-user",
      VERYFRONT_API_INTERNAL_PASS: "internal-pass",
    }, async () => {
      await withMockFetch(
        ((url: string | URL | Request) => {
          const requestedUrl = String(url);
          requestedUrls[requestedUrls.length] = requestedUrl;
          return stalledTenantUrls.has(requestedUrl)
            ? stalled.promise
            : Promise.resolve(new Response("{}", { status: 200 }));
        }) as typeof fetch,
        async () => {
          metrics.__setDirectExportTimeoutForTests(5_000);
          const emitTenantSamples = (tenant: number, count: number) => {
            for (let index = 0; index < count; index++) {
              runWithTrustedProjectEnv(
                {
                  OTEL_METRICS_ENABLED: "true",
                  OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: tenantUrl(tenant),
                },
                { projectId: `project-${tenant}`, environmentId: `env-${tenant}` },
                () => metrics.counter("tenant_metric_total", 1),
              );
            }
          };

          // Every tenant endpoint stalls, so tenant samples pile up against the
          // shared queue bound.
          for (let tenant = 1; tenant <= 5; tenant++) emitTenantSamples(tenant, 300);
          const droppedBeforeOverflow = metrics.__getDroppedDirectSampleCountForTests();
          emitTenantSamples(6, 1);
          assertEquals(
            metrics.__getDroppedDirectSampleCountForTests() > droppedBeforeOverflow,
            true,
            "tenant traffic must stop at the tenant share of the queue",
          );

          // A platform metric carries no tenant scope and must still be queued.
          metrics.counter("platform_metric_total", 1);

          stalled.resolve(new Response("{}", { status: 200 }));
          await metrics.__flushForTests();
        },
      );
    });

    assertEquals(
      requestedUrls.some((requested) =>
        requested === "http://veryfront-api:80/internal/metrics/otlp/v1/metrics"
      ),
      true,
      "the platform reserve must keep internal metrics exportable under tenant load",
    );
  });

  it("reports dropped direct samples instead of discarding them silently", async () => {
    const records: LogEntry[] = [];
    const stalled = Promise.withResolvers<Response>();
    let unsubscribe = () => {};

    await withEnv({
      SERVER_ID: "server-1",
      ENVIRONMENT_IDS: "env-a",
      OTEL_METRICS_ENABLED: "true",
      LOG_LEVEL: "DEBUG",
    }, async () => {
      __resetLoggerConfigForTests();
      unsubscribe = __subscribeLogRecordEmitter((record) => {
        records[records.length] = record;
      });
      try {
        await withMockFetch(
          ((url: string | URL | Request) => {
            return String(url) === "https://tenant.example/v1/metrics"
              ? stalled.promise
              : Promise.resolve(new Response("{}", { status: 200 }));
          }) as typeof fetch,
          async () => {
            metrics.__setDirectExportTimeoutForTests(5_000);
            for (let index = 0; index < 301; index++) {
              runWithTrustedProjectEnv(
                {
                  OTEL_METRICS_ENABLED: "true",
                  OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: "https://tenant.example/v1/metrics",
                },
                { projectId: "project-a", environmentId: "env-a" },
                () => metrics.counter("tenant_metric_total", 1),
              );
            }

            stalled.resolve(new Response("{}", { status: 200 }));
            await metrics.__flushForTests();
          },
        );
      } finally {
        unsubscribe();
        __resetLoggerConfigForTests();
      }
    });

    assertEquals(
      metrics.__getDroppedDirectSampleCountForTests() > 0,
      true,
      "an over-quota sample must be counted",
    );
    assertEquals(
      records.some((record) => record.message === "metrics: direct OTLP sample dropped"),
      true,
      "an over-quota drop must be observable in the logs",
    );
  });
  it("names the exporting process so replicas never write the same series", async () => {
    const bodies: string[] = [];

    await withEnv({
      OTEL_METRICS_ENABLED: "true",
      OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: "https://collector.example/v1/metrics",
    }, async () => {
      await withMockFetch(
        ((_url: string | URL | Request, init?: RequestInit) => {
          bodies[bodies.length] = String(init?.body);
          return Promise.resolve(new Response("{}", { status: 200 }));
        }) as typeof fetch,
        async () => {
          metrics.counter("first_total", 1);
          await metrics.__flushForTests();
          metrics.counter("second_total", 1);
          await metrics.__flushForTests();
        },
      );
    });

    const instanceIds = bodies.map((body) =>
      JSON.parse(body).resourceMetrics[0].resource.attributes.find(
        (attribute: { key: string }) => attribute.key === "service.instance.id",
      )?.value.stringValue
    );
    assertEquals(instanceIds.length, 2);
    assertEquals(typeof instanceIds[0], "string");
    assertEquals(instanceIds[0].length > 0, true);
    assertEquals(instanceIds[1], instanceIds[0], "one process keeps one instance id");
  });

  it("restates a cumulative total before a point that follows an idle gap", async () => {
    const bodies: string[] = [];
    const time = new FakeTime(Date.UTC(2026, 8, 26, 7));
    const start = BigInt(Date.UTC(2026, 8, 26, 7)) * 1_000_000n;
    const ms = 1_000_000n;

    try {
      await withEnv({
        OTEL_METRICS_ENABLED: "true",
        OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: "https://collector.example/v1/metrics",
      }, async () => {
        await withMockFetch(
          ((_url: string | URL | Request, init?: RequestInit) => {
            bodies[bodies.length] = String(init?.body);
            return Promise.resolve(new Response("{}", { status: 200 }));
          }) as typeof fetch,
          async () => {
            metrics.counter("daily_total", 1, { outcome: "failed" });
            metrics.histogram("daily_ms", 42);
            await metrics.__flushForTests();
            time.tick(1_000);
            metrics.counter("daily_total", 1, { outcome: "failed" });
            await metrics.__flushForTests();
            time.tick(24 * 60 * 60 * 1_000);
            metrics.counter("daily_total", 1, { outcome: "failed" });
            metrics.histogram("daily_ms", 120);
            await metrics.__flushForTests();
          },
        );
      });
    } finally {
      time.restore();
    }

    const exported = bodies.map((body) =>
      JSON.parse(body).resourceMetrics[0].scopeMetrics[0].metrics
    );
    const counterPoints = (
      metric: { sum: { dataPoints: Array<{ timeUnixNano: string; asDouble: number }> } },
    ) => metric.sum.dataPoints.map((point) => [BigInt(point.timeUnixNano) - start, point.asDouble]);
    assertEquals(
      counterPoints(exported[0][0]),
      [[-ms, 0], [0n, 1]],
      "a new series starts from zero so its first increment is countable",
    );
    assertEquals(counterPoints(exported[1][0]), [[1_000n * ms, 2]]);
    const dayLater = (24n * 60n * 60n * 1_000n + 1_000n) * ms;
    assertEquals(
      counterPoints(exported[2][0]),
      [[dayLater - ms, 2], [dayLater, 3]],
      "an idle series restates its previous total next to the new one",
    );
    assertEquals(exported[0][0].sum.dataPoints[0].startTimeUnixNano, String(start - ms));
    assertEquals(
      exported[0][1].histogram.dataPoints.map((
        point: { count: number; sum: number },
      ) => [point.count, point.sum]),
      [[0, 0], [1, 42]],
    );
    assertEquals(
      exported[2][1].histogram.dataPoints.map((
        point: { count: number; sum: number },
      ) => [point.count, point.sum]),
      [[1, 42], [2, 162]],
    );
  });

  it("takes project labels from the trusted identity, never from project code", async () => {
    const bodies: string[] = [];

    await withEnv({
      SERVER_ID: "server-1",
      ENVIRONMENT_IDS: "env-a",
      OTEL_METRICS_ENABLED: "true",
    }, async () => {
      await withMockFetch(
        ((_url: string | URL | Request, init?: RequestInit) => {
          bodies[bodies.length] = String(init?.body);
          return Promise.resolve(new Response("{}", { status: 200 }));
        }) as typeof fetch,
        async () => {
          runWithTrustedProjectEnv(
            {
              OTEL_METRICS_ENABLED: "true",
              OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: "https://tenant.example/v1/metrics",
            },
            { projectId: "project-a", projectSlug: "tenant-a", environmentId: "env-a" },
            () =>
              metrics.counter("forged_total", 1, {
                project_id: "victim-project",
                project_slug: "victim",
                environment: "production",
                branch: "main",
                stage: "ingested",
              }),
          );
          await metrics.__flushForTests();
        },
      );
    });

    const point = JSON.parse(String(bodies[0])).resourceMetrics[0].scopeMetrics[0].metrics[0]
      .sum.dataPoints.at(-1);
    assertEquals(
      Object.fromEntries(
        point.attributes.map((attribute: { key: string; value: { stringValue: string } }) => [
          attribute.key,
          attribute.value.stringValue,
        ]),
      ),
      { stage: "ingested", project_id: "project-a", project_slug: "tenant-a" },
    );
  });

  it("drops tenant samples with unbounded names or labels", async () => {
    const bodies: string[] = [];

    await withEnv({
      SERVER_ID: "server-1",
      ENVIRONMENT_IDS: "env-a",
      OTEL_METRICS_ENABLED: "true",
    }, async () => {
      await withMockFetch(
        ((_url: string | URL | Request, init?: RequestInit) => {
          bodies[bodies.length] = String(init?.body);
          return Promise.resolve(new Response("{}", { status: 200 }));
        }) as typeof fetch,
        async () => {
          const tooManyLabels: Record<string, string> = {};
          for (let index = 0; index < 17; index++) tooManyLabels[`label_${index}`] = "value";
          runWithTrustedProjectEnv(
            {
              OTEL_METRICS_ENABLED: "true",
              OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: "https://tenant.example/v1/metrics",
            },
            { projectId: "project-a", environmentId: "env-a" },
            () => {
              metrics.counter("many_labels_total", 1, tooManyLabels);
              metrics.counter("long_label_total", 1, { subject: "x".repeat(257) });
              metrics.counter("long_key_total", 1, { ["k".repeat(129)]: "v" });
              metrics.counter("Invoice from supplier@example.com", 1);
              metrics.gauge("long_name_" + "x".repeat(128), 1);
              metrics.counter("bounded_total", 1, { subject_kind: "x".repeat(256) });
            },
          );
          await metrics.__flushForTests();
        },
      );
    });

    assertEquals(
      JSON.parse(String(bodies[0])).resourceMetrics[0].scopeMetrics[0].metrics.map((
        entry: { name: string },
      ) => entry.name),
      ["bounded_total"],
    );
    assertEquals(metrics.__getDroppedDirectSampleCountForTests(), 5);
  });

  it("caps the distinct series one tenant can create", async () => {
    const names: string[] = [];

    await withEnv({
      SERVER_ID: "server-1",
      ENVIRONMENT_IDS: "env-a",
      OTEL_METRICS_ENABLED: "true",
    }, async () => {
      await withMockFetch(
        ((_url: string | URL | Request, init?: RequestInit) => {
          const exported =
            JSON.parse(String(init?.body)).resourceMetrics[0].scopeMetrics[0].metrics;
          for (const metric of exported) names[names.length] = metric.name;
          return Promise.resolve(new Response("{}", { status: 200 }));
        }) as typeof fetch,
        async () => {
          const emit = (projectId: string, id: number) =>
            runWithTrustedProjectEnv(
              {
                OTEL_METRICS_ENABLED: "true",
                OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: "https://tenant.example/v1/metrics",
              },
              { projectId, environmentId: `env-${projectId}` },
              () => metrics.gauge("item_gauge", 1, { item: String(id) }),
            );
          for (let id = 0; id < 501; id++) {
            emit("project-a", id);
            if (id % 50 === 49) await metrics.__flushForTests();
          }
          emit("project-a", 0);
          emit("project-b", 0);
          await metrics.__flushForTests();
        },
      );
    });

    assertEquals(
      names.length,
      502,
      "the 501st series is dropped; known series and other tenants still export",
    );
    assertEquals(metrics.__getDroppedDirectSampleCountForTests(), 1);
  });
  it("reserves a series only for samples that enter the queue", async () => {
    let exported = 0;
    const stalled = Promise.withResolvers<Response>();

    await withEnv({
      SERVER_ID: "server-1",
      ENVIRONMENT_IDS: "env-a",
      OTEL_METRICS_ENABLED: "true",
    }, async () => {
      await withMockFetch(
        ((_url: string | URL | Request, init?: RequestInit) => {
          exported += JSON.parse(String(init?.body)).resourceMetrics[0].scopeMetrics[0].metrics
            .length;
          return stalled.promise;
        }) as typeof fetch,
        async () => {
          metrics.__setDirectExportTimeoutForTests(5_000);
          const emit = (id: number) =>
            runWithTrustedProjectEnv(
              {
                OTEL_METRICS_ENABLED: "true",
                OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: "https://tenant.example/v1/metrics",
              },
              { projectId: "project-a", environmentId: "env-a" },
              () => metrics.gauge("item_gauge", 1, { item: String(id) }),
            );
          // The stalled endpoint holds two batches in flight and one queued;
          // every later sample is dropped for capacity.
          for (let id = 0; id < 800; id++) emit(id);
          stalled.resolve(new Response("{}", { status: 200 }));
          await metrics.__flushForTests();
          const accepted = exported;
          for (let id = 800; id < 800 + 500 - accepted; id++) {
            emit(id);
            if (id % 50 === 49) await metrics.__flushForTests();
          }
          await metrics.__flushForTests();
        },
      );
    });

    assertEquals(exported, 500, "samples dropped for capacity must not use up the series budget");
  });

  it("forgets an evicted tenant's series registry", async () => {
    await withEnv({
      SERVER_ID: "server-1",
      ENVIRONMENT_IDS: "env-project",
      OTEL_METRICS_ENABLED: "true",
    }, async () => {
      await withMockFetch(
        (() => Promise.resolve(new Response("{}", { status: 200 }))) as typeof fetch,
        async () => {
          for (let tenant = 0; tenant < 120; tenant++) {
            runWithTrustedProjectEnv(
              {
                OTEL_METRICS_ENABLED: "true",
                OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: "https://collector.example/v1/metrics",
              },
              { projectId: `project-${tenant}`, environmentId: `env-${tenant}` },
              () => metrics.counter("project_metric_total", 1),
            );
            await metrics.__flushForTests();
          }
        },
      );
    });

    assertEquals(
      metrics.__getTenantSeriesScopeCountForTests(),
      metrics.__getDirectTargetCountForTests(),
      "series registries must not outlive their tenant's targets",
    );
  });

  describe("platform-reserved metric names", () => {
    async function emitAs(
      scope: "project" | "platform",
      emit: () => void,
    ): Promise<{ names: string[]; warnings: LogEntry[] }> {
      const bodies: string[] = [];
      const records: LogEntry[] = [];
      let unsubscribe = () => {};
      await withEnv({
        OTEL_METRICS_ENABLED: "true",
        VERYFRONT_API_BASE_URL: "http://veryfront-api:80",
        VERYFRONT_API_INTERNAL_USER: "internal-user",
        VERYFRONT_API_INTERNAL_PASS: "internal-pass",
        LOG_LEVEL: "INFO",
      }, async () => {
        __resetLoggerConfigForTests();
        unsubscribe = __subscribeLogRecordEmitter((record) => {
          if (record.level === "warn") records[records.length] = record;
        });
        try {
          await withMockFetch(
            ((_url: string | URL | Request, init?: RequestInit) => {
              bodies.push(String(init?.body));
              return Promise.resolve(new Response("{}", { status: 200 }));
            }) as typeof fetch,
            async () => {
              if (scope === "project") {
                runWithTrustedProjectEnv(
                  {},
                  { projectId: "project-123", environmentId: "env-1" },
                  emit,
                );
              } else {
                emit();
              }
              await metrics.__flushForTests();
            },
          );
        } finally {
          unsubscribe();
          __resetLoggerConfigForTests();
        }
      });
      const names = bodies.flatMap((body) =>
        JSON.parse(body).resourceMetrics.flatMap((resource: {
          scopeMetrics: Array<{ metrics: Array<{ name: string }> }>;
        }) => resource.scopeMetrics.flatMap((scope) => scope.metrics.map((m) => m.name)))
      );
      return { names, warnings: records };
    }

    it("does not export a project's vf_ or ai_gateway_ metric and warns once per name", async () => {
      const { names, warnings } = await emitAs("project", () => {
        metrics.counter("vf_signup_total", 1);
        metrics.counter("vf_signup_total", 1);
        metrics.histogram("ai_gateway_latency_ms", 5);
        metrics.gauge("vf_queue_depth", 3);
        metrics.counter("signup_total", 1);
      });

      assertEquals(names, ["signup_total"]);
      assertEquals(
        warnings.map((record) => record.context?.metric),
        ["vf_signup_total", "ai_gateway_latency_ms", "vf_queue_depth"],
      );
    });

    it("still exports a project's vf_eval_ metrics", async () => {
      const { names, warnings } = await emitAs("project", () => {
        metrics.counter("vf_eval_result_total", 1);
      });

      assertEquals(names, ["vf_eval_result_total"]);
      assertEquals(warnings, []);
    });

    it("keeps platform vf_ metrics recorded outside any project", async () => {
      const { names, warnings } = await emitAs("platform", () => {
        metrics.counter("vf_platform_metric_total", 1);
      });

      assertEquals(names, ["vf_platform_metric_total"]);
      assertEquals(warnings, []);
    });
  });
});
