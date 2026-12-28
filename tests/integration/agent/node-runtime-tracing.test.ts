import { AsyncLocalStorage } from "node:async_hooks";
import { register, unregister } from "#veryfront/extensions/contracts.ts";
import { NodeTelemetryProviderName } from "#veryfront/extensions/observability/index.ts";
import * as api from "#veryfront/observability/tracing/api-shim.ts";
import { createNodeAgentServiceRuntimeInfrastructure } from "#veryfront/agent/service/node-runtime-infrastructure.ts";
import { assertEquals, assertStrictEquals } from "#veryfront/testing/assert.ts";
import { afterEach, describe, it } from "#veryfront/testing/bdd.ts";

function fixture(enabled = true) {
  const storage = new AsyncLocalStorage<api.Context>();
  const root = api.context.active();
  const spanKey = Symbol("test.span");
  const context = {
    active: () => storage.getStore() ?? root,
    with: <T>(ctx: api.Context, fn: () => T): T => storage.run(ctx, fn),
  };
  const names: string[] = [];
  const noop = api.getTracer("test");
  const tracer: api.Tracer = {
    startActiveSpan: ((name: string, ...args: unknown[]) => {
      const callback = args[args.length - 1] as (span: api.Span) => unknown;
      const span = tracer.startSpan(name);
      return context.with(context.active().setValue(spanKey, span), () => callback(span));
    }) as api.Tracer["startActiveSpan"],
    startSpan: (name) => {
      names.push(name);
      return noop.startSpan(name);
    },
  };
  const nodeTracingAPI = {
    context,
    trace: {
      getTracer: () => tracer,
      getSpan: (ctx: api.Context) => ctx.getValue(spanKey) as api.Span | undefined,
      setSpan: (ctx: api.Context, span: api.Span) => ctx.setValue(spanKey, span),
    },
  };
  const infrastructure = createNodeAgentServiceRuntimeInfrastructure({
    serviceName: "test-agent",
    env: { OTEL_ENABLED: String(enabled), OTEL_TRACES_ENABLED: String(enabled) },
    nodeTracingAPI,
    telemetryLogger: { info: () => {}, error: () => {} },
  });
  return { infrastructure, nodeTracingAPI, tracer, names, root };
}

// This suite installs process-wide telemetry and extension contracts.
describe("standalone Node runtime tracing bridge", () => {
  afterEach(() => {
    unregister(NodeTelemetryProviderName);
    api._resetShimForTests();
  });

  it("publishes initialized standalone tracing to framework spans and async context", async () => {
    register(NodeTelemetryProviderName, { initialize: () => Promise.resolve(true) });
    const { infrastructure, nodeTracingAPI, tracer, names, root } = fixture();
    assertEquals(api.isGlobalTracerProviderInstalled(), false);
    assertEquals(await infrastructure.initializeOpenTelemetry(), true);
    assertEquals(api.isGlobalTracerProviderInstalled(), true);
    assertStrictEquals(api.getTracer("framework"), tracer);
    const parent = tracer.startSpan("parent");
    const ctx = nodeTracingAPI.trace.setSpan(root, parent);
    await nodeTracingAPI.context.with(ctx, async () => {
      await Promise.resolve();
      assertStrictEquals(api.context.active(), ctx);
      assertStrictEquals(api.trace.getActiveSpan(), parent);
      api.trace.getTracer("framework").startSpan("chat.appendRunEvents").end();
    });
    assertEquals(names, ["parent", "chat.appendRunEvents"]);
  });

  it("shares the embedded Node fallback without initializing a second SDK", async () => {
    let initializations = 0;
    register(NodeTelemetryProviderName, {
      initialize: () => {
        initializations++;
        return Promise.resolve(true);
      },
    });
    const { infrastructure, tracer, nodeTracingAPI, names, root } = fixture();
    assertEquals(api.isGlobalTracerProviderInstalled(), false);
    const parent = tracer.startSpan("embedded.parent");
    const ctx = nodeTracingAPI.trace.setSpan(root, parent);
    await nodeTracingAPI.context.with(ctx, async () => {
      await infrastructure.tracer.trace("embedded.service", async () => {
        await Promise.resolve();
        assertEquals(api.isGlobalTracerProviderInstalled(), true);
        assertStrictEquals(api.getTracer("framework"), tracer);
        assertStrictEquals(api.context.active(), nodeTracingAPI.context.active());
        assertEquals(api.trace.getActiveSpan() !== undefined, true);
        assertStrictEquals(
          api.trace.getActiveSpan(),
          nodeTracingAPI.trace.getSpan(nodeTracingAPI.context.active()),
        );
        api.trace.getTracer("framework").startSpan("chat.appendRunEvents").end();
      });
    });
    assertEquals(initializations, 0);
    assertEquals(names, ["embedded.parent", "embedded.service", "chat.appendRunEvents"]);
  });

  it("leaves disabled or failed initialization without a shim provider", async () => {
    register(NodeTelemetryProviderName, { initialize: () => Promise.resolve(false) });
    assertEquals(await fixture().infrastructure.initializeOpenTelemetry(), false);
    assertEquals(api.isGlobalTracerProviderInstalled(), false);
    register(NodeTelemetryProviderName, { initialize: () => Promise.resolve(true) });
    assertEquals(await fixture(false).infrastructure.initializeOpenTelemetry(), false);
    assertEquals(api.isGlobalTracerProviderInstalled(), false);
  });

  it("preserves a host provider installed while Node initialization is pending", async () => {
    let complete!: (result: boolean) => void;
    register(NodeTelemetryProviderName, {
      initialize: () =>
        new Promise<boolean>((resolve) => {
          complete = resolve;
        }),
    });
    const { infrastructure, tracer } = fixture();
    const pending = infrastructure.initializeOpenTelemetry();
    const host = { getTracer: () => tracer };
    api.setGlobalTracerProvider(host);
    complete(true);
    assertEquals(await pending, true);
    assertStrictEquals(api.getGlobalTracerProvider(), host);
  });

  it("preserves other shim capabilities and allows later host takeover", async () => {
    register(NodeTelemetryProviderName, { initialize: () => Promise.resolve(true) });
    const { infrastructure, tracer } = fixture();
    const propagator: api.TextMapPropagator = {
      inject: () => {},
      extract: (ctx) => ctx,
      fields: () => [],
    };
    api.installGlobalTelemetryAPI({ propagator });
    assertEquals(await infrastructure.initializeOpenTelemetry(), true);
    assertStrictEquals(api.getGlobalTelemetryAPISnapshot().propagator, propagator);
    const host = { getTracer: () => tracer };
    api.setGlobalTracerProvider(host);
    assertStrictEquals(api.getGlobalTracerProvider(), host);
    assertEquals(await infrastructure.initializeOpenTelemetry(), true);
    assertStrictEquals(api.getGlobalTracerProvider(), host);
  });
});
