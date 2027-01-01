import "#veryfront/schemas/_test-setup.ts";
import {
  assertEquals,
  assertExists,
  assertNotStrictEquals,
  assertRejects,
  assertStrictEquals,
} from "#veryfront/testing/assert.ts";
import { afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import { MAX_SPAN_NAME_LENGTH } from "#veryfront/utils/constants/index.ts";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "npm:@opentelemetry/sdk-trace-base@2.12.1";
import {
  _resetShimForTests,
  type AttributeValue,
  type Context,
  createPublicSpan,
  propagation,
  setGlobalActiveSpanAccessor,
  setGlobalContextAccessor,
  setGlobalTracerProvider,
  type Span,
  type SpanContext,
  SpanKind,
  SpanStatusCode,
  type Tracer,
} from "./api-shim.ts";

describe("observability/tracing/otlp-setup", () => {
  afterEach(() => {
    _resetShimForTests();
  });

  for (const failure of ["none", "public", "internal"] as const) {
    it(`explicit completion preserves ${failure} observed error status`, async () => {
      const { markSpanCompleted, markSpanFailed } = await import("./otlp-setup.ts");
      const exporter = new InMemorySpanExporter();
      const provider = new BasicTracerProvider({
        spanProcessors: [new SimpleSpanProcessor(exporter)],
      });
      const raw = provider.getTracer("completion-test").startSpan("operation");
      const span = createPublicSpan(raw as unknown as Span);
      try {
        if (failure === "public") span.setStatus({ code: SpanStatusCode.ERROR });
        if (failure === "internal") markSpanFailed(span, "execution-failed");
        markSpanCompleted(span);
        span.end();
        await new Promise((resolve) => setTimeout(resolve, 0));
        assertEquals(
          exporter.getFinishedSpans()[0]?.status.code,
          failure === "none" ? SpanStatusCode.OK : SpanStatusCode.ERROR,
        );
      } finally {
        await provider.shutdown();
      }
    });
  }

  it("generic async spans retain UNSET after successful return", async () => {
    const { withSpan } = await import("./otlp-setup.ts");
    const exporter = new InMemorySpanExporter();
    const provider = new BasicTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(exporter)],
    });
    setGlobalTracerProvider(provider as never);
    try {
      await withSpan("ordinary-async-operation", async () => "done");
      await new Promise((resolve) => setTimeout(resolve, 0));
      assertEquals(exporter.getFinishedSpans()[0]?.status.code, SpanStatusCode.UNSET);
    } finally {
      await provider.shutdown();
    }
  });

  it("withSpan should execute the callback when OTLP is unavailable", async () => {
    const { withSpan } = await import("./otlp-setup.ts");

    const result = await withSpan("test.operation", async () => "ok");

    assertEquals(result, "ok");
  });

  it("withSpan forwards explicit span kind options", async () => {
    const { withSpan } = await import("./otlp-setup.ts");
    let capturedKind: number | undefined;
    const spanContext: SpanContext = {
      traceId: "00000000000000000000000000000000",
      spanId: "0000000000000000",
      traceFlags: 0,
    };
    const span: Span = {
      setAttribute() {
        return span;
      },
      setAttributes() {
        return span;
      },
      setStatus() {
        return span;
      },
      recordException() {},
      addEvent() {
        return span;
      },
      end() {},
      spanContext() {
        return spanContext;
      },
      updateName() {},
    };

    setGlobalTracerProvider({
      getTracer() {
        return {
          startSpan(_name, options) {
            capturedKind = options?.kind;
            return span;
          },
          startActiveSpan<T>(
            _name: string,
            optionsOrFn:
              | { kind?: number; attributes?: Record<string, AttributeValue> }
              | ((span: Span) => T),
            contextOrFn?: unknown,
            fn?: (span: Span) => T,
          ): T {
            const callback = typeof optionsOrFn === "function"
              ? optionsOrFn
              : typeof contextOrFn === "function"
              ? contextOrFn as (span: Span) => T
              : fn!;
            return callback(span);
          },
        };
      },
    });

    await withSpan("genai.chat", async () => "ok", {}, { kind: SpanKind.CLIENT });

    assertEquals(capturedKind, SpanKind.CLIENT);
  });

  it("bounds direct helper span and event names before provider calls", async () => {
    const { addSpanEvent, withSpan } = await import("./otlp-setup.ts");
    const received: { span?: string; event?: string } = {};
    const span = createTestSpan({
      addEvent(name) {
        received.event = name;
        return span;
      },
    });
    setGlobalTracerProvider({
      getTracer: () => ({
        startSpan(name) {
          received.span = name;
          return span;
        },
        startActiveSpan: (() => span) as never,
      }),
    });

    await withSpan(
      "s".repeat(MAX_SPAN_NAME_LENGTH + 100),
      async (activeSpan) => {
        addSpanEvent(
          activeSpan,
          "e".repeat(MAX_SPAN_NAME_LENGTH + 100),
        );
      },
    );

    assertEquals(received.span?.length, MAX_SPAN_NAME_LENGTH);
    assertEquals(received.event?.length, MAX_SPAN_NAME_LENGTH);
  });

  it("withSpan preserves callback-owned ERROR status on real OpenTelemetry spans", async () => {
    const exporter = new InMemorySpanExporter();
    const provider = new BasicTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(exporter)],
    });
    const rootContext: Context = {
      getValue: () => undefined,
      setValue() {
        return this;
      },
      deleteValue() {
        return this;
      },
    };
    setGlobalContextAccessor({
      active: () => rootContext,
      with: (_context, fn) => fn(),
    });
    setGlobalTracerProvider({
      getTracer(name, version) {
        return provider.getTracer(name, version) as unknown as Tracer;
      },
    });
    const { withSpan } = await import("./otlp-setup.ts");

    try {
      await withSpan("test.callback-error", async (span) => {
        span.setStatus({ code: SpanStatusCode.ERROR, message: "tool failed" });
      });
      await provider.forceFlush();

      const [finishedSpan] = exporter.getFinishedSpans();
      assertExists(finishedSpan);
      assertEquals(finishedSpan.status.code, SpanStatusCode.ERROR);
    } finally {
      _resetShimForTests();
      await provider.shutdown();
    }
  });

  it("markSpanFailed sets ERROR status with the error code on a settled span", async () => {
    const exporter = new InMemorySpanExporter();
    const provider = new BasicTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(exporter)],
    });
    setGlobalContextAccessor({
      active: () => createTestContext(),
      with: (_context, fn) => fn(),
    });
    setGlobalTracerProvider({
      getTracer(name, version) {
        return provider.getTracer(name, version) as unknown as Tracer;
      },
    });
    const { markSpanFailed, withSpan } = await import("./otlp-setup.ts");

    try {
      await withSpan("agent.run", async (span) => {
        markSpanFailed(span, "insufficient-credits");
      });
      await provider.forceFlush();

      const [finishedSpan] = exporter.getFinishedSpans();
      assertExists(finishedSpan);
      assertEquals(finishedSpan.status.code, SpanStatusCode.ERROR);
      assertEquals(finishedSpan.status.message, "insufficient-credits");
      assertEquals(finishedSpan.events[0]?.attributes?.["exception.stacktrace"], undefined);
    } finally {
      _resetShimForTests();
      await provider.shutdown();
    }
  });

  it("markSpanFailed ignores a missing span and survives a failing provider", async () => {
    const { markSpanFailed } = await import("./otlp-setup.ts");
    const recordedMessages: string[] = [];
    const span = createTestSpan({
      setStatus: () => {
        throw new Error("telemetry status failed");
      },
      recordException: (exception) => {
        recordedMessages.push((exception as Error).message);
      },
    });

    markSpanFailed(null, "RUNTIME_ERROR");
    for (const malformed of [1, true, "invalid", Symbol("invalid")]) {
      markSpanFailed(malformed, "RUNTIME_ERROR");
    }
    assertEquals(recordedMessages, []);

    markSpanFailed(span, "RUNTIME_ERROR");
    assertEquals(recordedMessages, ["RUNTIME_ERROR"]);
  });

  it("withSpan preserves callback outcomes when span completion fails", async () => {
    const { withSpan } = await import("./otlp-setup.ts");
    const applicationError = new Error("application failed");
    const span = createTestSpan({
      setStatus: () => {
        throw new Error("telemetry status failed");
      },
      end: () => {
        throw new Error("telemetry end failed");
      },
    });
    setGlobalTracerProvider({
      getTracer: () => ({
        startSpan: () => span,
        startActiveSpan: (() => span) as never,
      }),
    });

    assertEquals(await withSpan("success", async () => "application result"), "application result");
    await assertRejects(
      () =>
        withSpan("failure", async () => {
          throw applicationError;
        }),
      Error,
      "application failed",
    );
  });

  it("withSpan preserves the original error when error status mapping fails", async () => {
    const { withSpan } = await import("./otlp-setup.ts");
    const applicationError = new Error("application failed");
    let caught: unknown;

    try {
      await withSpan(
        "failure",
        async () => {
          throw applicationError;
        },
        {},
        {
          errorStatus: () => {
            throw new Error("telemetry classification failed");
          },
        },
      );
    } catch (error) {
      caught = error;
    }

    assertStrictEquals(caught, applicationError);
  });

  it("withSpan preserves exact accessor-backed errors during descriptor-value poisoning", async () => {
    const { withSpan } = await import("./otlp-setup.ts");
    const applicationError = new Error("application failure");
    let applicationAccessorCalls = 0;
    Object.defineProperty(applicationError, "message", {
      configurable: true,
      get(): never {
        applicationAccessorCalls += 1;
        throw new Error("application error accessor must not run");
      },
    });
    const previous = Object.getOwnPropertyDescriptor(Object.prototype, "value");
    let descriptorValueCalls = 0;
    let caught: unknown;
    Object.defineProperty(Object.prototype, "value", {
      configurable: true,
      get(): never {
        descriptorValueCalls += 1;
        throw new Error("inherited descriptor value must not run");
      },
    });

    try {
      await withSpan("descriptor-poisoning", async () => {
        throw applicationError;
      });
    } catch (error) {
      caught = error;
    } finally {
      if (previous) {
        Object.defineProperty(Object.prototype, "value", previous);
      } else {
        delete (Object.prototype as Record<string, unknown>).value;
      }
    }

    assertStrictEquals(caught, applicationError);
    assertEquals(applicationAccessorCalls, 0);
    assertEquals(descriptorValueCalls, 0);
  });

  it("withSpan rethrows hostile proxy failures without inspecting them", async () => {
    const { withSpan } = await import("./otlp-setup.ts");
    let trapCalls = 0;
    const applicationError = new Proxy(Object.create(null), {
      get(): never {
        trapCalls += 1;
        throw new Error("get trap must not run");
      },
      getOwnPropertyDescriptor(): never {
        trapCalls += 1;
        throw new Error("descriptor trap must not run");
      },
      getPrototypeOf(): never {
        trapCalls += 1;
        throw new Error("prototype trap must not run");
      },
    });
    let caught: unknown;

    try {
      await withSpan("hostile-proxy", async () => {
        throw applicationError;
      });
    } catch (error) {
      caught = error;
    }

    assertStrictEquals(caught, applicationError);
    assertEquals(trapCalls, 0);
  });

  it("withSpan rethrows revoked proxy failures without replacing them", async () => {
    const { withSpan } = await import("./otlp-setup.ts");
    const revocable = Proxy.revocable(Object.create(null), {});
    const applicationError = revocable.proxy;
    revocable.revoke();
    let caught: unknown;

    try {
      await withSpan("revoked-proxy", async () => {
        throw applicationError;
      });
    } catch (error) {
      caught = error;
    }

    assertStrictEquals(caught, applicationError);
  });

  it("withSpan invokes its callback once with an inert span when tracer setup fails", async () => {
    const { withSpan } = await import("./otlp-setup.ts");

    for (const failure of ["getTracer", "startSpan"] as const) {
      _resetShimForTests();
      setGlobalTracerProvider({
        getTracer() {
          if (failure === "getTracer") throw new Error("getTracer failed");
          return {
            startSpan() {
              throw new Error("startSpan failed");
            },
            startActiveSpan: (() => undefined) as never,
          };
        },
      });
      let calls = 0;

      const result = await withSpan("fallback", async (span) => {
        calls++;
        span.setAttribute("safe", true).addEvent("still-safe").end();
        return `application-${failure}`;
      });

      assertEquals(result, `application-${failure}`);
      assertEquals(calls, 1);
    }
  });

  it("withSpanSync invokes its callback once when tracer setup fails", async () => {
    const { withSpanSync } = await import("./otlp-setup.ts");
    setGlobalTracerProvider({
      getTracer() {
        throw new Error("getTracer failed");
      },
    });
    let calls = 0;

    const result = withSpanSync("fallback", () => {
      calls++;
      return "application result";
    });

    assertEquals(result, "application result");
    assertEquals(calls, 1);
  });

  it("withSpan preserves callback outcomes when context access and activation fail", async () => {
    const { withSpan } = await import("./otlp-setup.ts");
    setGlobalContextAccessor({
      active() {
        throw new Error("active context failed");
      },
      with(_context, callback) {
        callback();
        callback();
        throw new Error("context activation failed");
      },
    });
    let calls = 0;

    const result = await withSpan("context-fallback", async () => {
      calls++;
      return "application result";
    });

    assertEquals(result, "application result");
    assertEquals(calls, 1);
  });

  it("withSpanSync should execute the callback when OTLP is unavailable", async () => {
    const { withSpanSync } = await import("./otlp-setup.ts");

    const result = withSpanSync("test.operation", () => "ok");

    assertEquals(result, "ok");
  });

  it("extractContext should return the active context (shim returns noop context)", async () => {
    const { extractContext } = await import("./otlp-setup.ts");

    // With the api-shim, extractContext always returns a context object (noop when no provider).
    const ctx = extractContext(new Headers());
    assertExists(ctx);
    assertEquals(Object.isFrozen(ctx), true);
  });

  it("injectContext should leave headers unchanged when APIs are unavailable", async () => {
    const { injectContext } = await import("./otlp-setup.ts");
    const headers = new Headers([["x-test", "1"]]);

    injectContext(headers);

    assertEquals(Array.from(headers.entries()), [["x-test", "1"]]);
  });

  it("context propagation helpers fail open when a propagator throws", async () => {
    const { extractContext, injectContext } = await import("./otlp-setup.ts");
    propagation.setGlobalPropagator({
      extract() {
        throw new Error("extract failed");
      },
      inject() {
        throw new Error("inject failed");
      },
      fields: () => [],
    });
    const headers = new Headers([["x-test", "1"]]);

    assertEquals(extractContext(headers), undefined);
    injectContext(headers);

    assertEquals(Array.from(headers.entries()), [["x-test", "1"]]);
  });

  it("withContext should execute the callback when APIs are unavailable", async () => {
    const { withContext } = await import("./otlp-setup.ts");

    const result = await withContext({ trace: "ctx" }, async () => "ok");

    assertEquals(result, "ok");
  });

  it("withContext invokes application code once when context activation misbehaves", async () => {
    const { withContext } = await import("./otlp-setup.ts");
    const context = createTestContext();
    setGlobalContextAccessor({
      active: () => context,
      with: (_context, fn) => {
        fn();
        fn();
        throw new Error("context provider failed");
      },
    });
    let calls = 0;

    const result = await withContext(context, async () => {
      calls++;
      return "application result";
    });

    assertEquals(result, "application result");
    assertEquals(calls, 1);
  });

  it("getTraceContext should return an empty object when no span is active", async () => {
    const { getTraceContext } = await import("./otlp-setup.ts");

    assertEquals(getTraceContext(), {});
  });

  it("span helpers reuse the resolved tracer until the provider changes", async () => {
    const { startServerSpan, withContext, withSpan, withSpanSync } = await import(
      "./otlp-setup.ts"
    );

    let getTracerCalls = 0;
    const spanContext: SpanContext = {
      traceId: "00000000000000000000000000000001",
      spanId: "0000000000000001",
      traceFlags: 1,
    };
    const providerSpanPrototype = { providerSpanMethod(): void {} };
    const span: Span = Object.assign(Object.create(providerSpanPrototype), {
      setAttribute() {
        return span;
      },
      setAttributes() {
        return span;
      },
      setStatus() {
        return span;
      },
      recordException() {},
      addEvent() {
        return span;
      },
      end() {},
      spanContext() {
        return spanContext;
      },
      updateName() {},
    });
    const tracer: Tracer = {
      startSpan() {
        return span;
      },
      startActiveSpan<T>(
        _name: string,
        optionsOrFn:
          | { kind?: number; attributes?: Record<string, AttributeValue> }
          | ((span: Span) => T),
        contextOrFn?: unknown,
        fn?: (span: Span) => T,
      ): T {
        const callback = typeof optionsOrFn === "function"
          ? optionsOrFn
          : typeof contextOrFn === "function"
          ? contextOrFn as (span: Span) => T
          : fn!;
        return callback(span);
      },
    };

    setGlobalTracerProvider({
      getTracer() {
        getTracerCalls++;
        return tracer;
      },
    });

    let publicSpan: Span | undefined;
    await withSpan("test.async", async (callbackSpan) => {
      publicSpan = callbackSpan;
      return "ok";
    });
    withSpanSync("test.sync", () => "ok");
    const serverSpan = startServerSpan("GET", "/cache");

    assertExists(publicSpan);
    assertNotStrictEquals(publicSpan, span);
    assertNotStrictEquals(Object.getPrototypeOf(publicSpan), providerSpanPrototype);
    assertEquals(Object.isFrozen(publicSpan), true);
    assertExists(serverSpan);
    assertNotStrictEquals(serverSpan.span, span);
    assertEquals(Object.isFrozen(serverSpan.span), true);
    assertEquals(Object.isFrozen(serverSpan.context), true);
    assertEquals(await withContext(serverSpan.context, async () => "scoped"), "scoped");
    assertEquals(getTracerCalls, 1);

    setGlobalTracerProvider({
      getTracer() {
        getTracerCalls++;
        return tracer;
      },
    });

    await withSpan("test.after-provider-swap", async () => "ok");

    assertEquals(getTracerCalls, 2);
  });

  it("startServerSpan removes query data from its name and target", async () => {
    const { startServerSpan } = await import("./otlp-setup.ts");
    let startedName = "";
    const attributes: Record<string, AttributeValue> = {};
    const span = createTestSpan({
      setAttribute(key, value) {
        attributes[key] = value;
        return span;
      },
    });
    setGlobalTracerProvider({
      getTracer: () => ({
        startSpan(name) {
          startedName = name;
          return span;
        },
        startActiveSpan: (() => span) as never,
      }),
    });

    startServerSpan("GET", "/items?access_token=secret");

    assertEquals(startedName, "GET /items");
    assertEquals(attributes["http.target"], "/items");
  });

  it("startServerSpan names a run route by its template and keeps the run id on the target", async () => {
    const { startServerSpan } = await import("./otlp-setup.ts");
    const names: string[] = [];
    const targets: AttributeValue[] = [];
    const span = createTestSpan({
      setAttribute(key, value) {
        if (key === "http.target") targets.push(value);
        return span;
      },
    });
    setGlobalTracerProvider({
      getTracer: () => ({
        startSpan(name) {
          names.push(name);
          return span;
        },
        startActiveSpan: (() => span) as never,
      }),
    });

    for (const runId of ["1a1c8daa-09a0-4d09-a561-dcc9660c9cbf", "run_2"]) {
      startServerSpan("POST", `/api/control-plane/runs/${runId}/execute`);
    }

    // One name for every run, so the span metrics for the route stay bounded,
    // while the resolved path is still readable on the span itself.
    assertEquals(new Set(names).size, 1);
    assertEquals(names[0], "POST /api/control-plane/runs/:runId/execute");
    assertEquals(targets, [
      "/api/control-plane/runs/1a1c8daa-09a0-4d09-a561-dcc9660c9cbf/execute",
      "/api/control-plane/runs/run_2/execute",
    ]);
  });

  it("gives not-found requests one name and keeps the name of answered ones", async () => {
    const { endServerSpan, startServerSpan } = await import("./otlp-setup.ts");
    const names: string[] = [];
    setGlobalTracerProvider({
      getTracer: () => ({
        startSpan(name) {
          const index = names.push(name) - 1;
          return createTestSpan({
            updateName(updated) {
              names[index] = updated;
            },
          });
        },
        startActiveSpan: (() => undefined) as never,
      }),
    });

    for (
      const [path, status] of [
        ["/wp-admin/setup.php", 404],
        ["/.env", 404],
        ["/pricing", 200],
      ] as const
    ) {
      endServerSpan(startServerSpan("GET", path)?.span, status);
    }

    assertEquals(names, ["GET (not found)", "GET (not found)", "GET /pricing"]);
  });

  it("startServerSpan returns null when tracer setup fails", async () => {
    const { startServerSpan } = await import("./otlp-setup.ts");
    setGlobalTracerProvider({
      getTracer() {
        throw new Error("getTracer failed");
      },
    });

    assertEquals(startServerSpan("GET", "/items"), null);
  });

  it("withSpan starts nested spans with the active parent context", async () => {
    const { withSpan } = await import("./otlp-setup.ts");

    function makeContext(label: string): Context {
      const store = new Map<symbol, unknown>();
      return {
        getValue: (key) => store.get(key),
        setValue(key, value) {
          store.set(key, value);
          return this;
        },
        deleteValue(key) {
          store.delete(key);
          return this;
        },
        label,
      } as Context & { label: string };
    }

    let activeContext = makeContext("root");
    const contextSpans = new WeakMap<Context, Span>();
    const spansByName = new Map<string, Span>();
    const starts: Array<{ name: string; parentSpan: Span | undefined }> = [];

    setGlobalContextAccessor({
      active: () => activeContext,
      with: (ctx, fn) => {
        const previous = activeContext;
        activeContext = ctx;
        try {
          const result = fn();
          if (result && typeof (result as { finally?: unknown }).finally === "function") {
            return (result as unknown as Promise<unknown>).finally(() => {
              activeContext = previous;
            }) as never;
          }
          activeContext = previous;
          return result;
        } catch (error) {
          activeContext = previous;
          throw error;
        }
      },
    });
    setGlobalActiveSpanAccessor({
      getActiveSpan: () => contextSpans.get(activeContext),
      getSpan: (ctx) => contextSpans.get(ctx),
      setSpan: (_ctx, span) => {
        const next = makeContext(`span-${starts.length}`);
        contextSpans.set(next, span);
        return next;
      },
    });

    function createSpan(name: string): Span {
      const span: Span = {
        setAttribute() {
          return this;
        },
        setAttributes() {
          return this;
        },
        setStatus() {
          return this;
        },
        recordException() {},
        addEvent() {
          return this;
        },
        end() {},
        spanContext() {
          return {
            traceId: `trace-${name}`,
            spanId: `span-${name}`,
            traceFlags: 1,
          };
        },
        updateName() {},
      };
      spansByName.set(name, span);
      return span;
    }

    setGlobalTracerProvider({
      getTracer() {
        return {
          startSpan(name, _options, parentContext) {
            starts.push({ name, parentSpan: parentContext && contextSpans.get(parentContext) });
            return createSpan(name);
          },
          startActiveSpan<T>(
            _name: string,
            optionsOrFn:
              | {
                kind?: number;
                attributes?: Record<string, AttributeValue>;
              }
              | ((span: Span) => T),
            contextOrFn?: unknown,
            fn?: (span: Span) => T,
          ): T {
            const callback = typeof optionsOrFn === "function"
              ? optionsOrFn
              : typeof contextOrFn === "function"
              ? contextOrFn as (span: Span) => T
              : fn!;
            return callback(createSpan("active"));
          },
        };
      },
    });

    await withSpan("parent", async () => {
      await withSpan("child", async () => "ok");
    });

    assertEquals(starts.length, 2);
    const parentStart = starts[0];
    const childStart = starts[1];
    assertExists(parentStart);
    assertExists(childStart);
    assertEquals(parentStart.name, "parent");
    assertEquals(parentStart.parentSpan, undefined);
    assertEquals(childStart.name, "child");
    assertEquals(childStart.parentSpan, spansByName.get("parent"));
  });

  it("withSpanSync starts nested spans with the active parent context", async () => {
    const { withSpanSync } = await import("./otlp-setup.ts");
    const rootContext = createTestContext();
    let activeContext = rootContext;
    const contextSpans = new WeakMap<Context, Span>();
    const starts: Array<{ name: string; parentSpan: Span | undefined; span: Span }> = [];

    setGlobalContextAccessor({
      active: () => activeContext,
      with: (context, fn) => {
        const previous = activeContext;
        activeContext = context;
        try {
          return fn();
        } finally {
          activeContext = previous;
        }
      },
    });
    setGlobalActiveSpanAccessor({
      getActiveSpan: () => contextSpans.get(activeContext),
      getSpan: (context) => contextSpans.get(context),
      setSpan: (_context, span) => {
        const next = createTestContext();
        contextSpans.set(next, span);
        return next;
      },
    });
    setGlobalTracerProvider({
      getTracer: () => ({
        startSpan(name, _options, parentContext) {
          const span = createTestSpan({
            spanContext: () => ({
              traceId: "00000000000000000000000000000001",
              spanId: `000000000000000${starts.length + 1}`,
              traceFlags: 1,
            }),
          });
          starts.push({
            name,
            parentSpan: parentContext ? contextSpans.get(parentContext) : undefined,
            span,
          });
          return span;
        },
        startActiveSpan: (() => createTestSpan()) as never,
      }),
    });

    withSpanSync("parent", () => withSpanSync("child", () => "ok"));

    assertEquals(starts.length, 2);
    assertEquals(starts[1]?.parentSpan, starts[0]?.span);
  });
  describe("spans with an invalid (all-zero) context", () => {
    const invalidContext: SpanContext = {
      traceId: "00000000000000000000000000000000",
      spanId: "0000000000000000",
      traceFlags: 0,
    };

    function installSpan(span: Span): void {
      setGlobalTracerProvider({
        getTracer: () => ({
          startSpan: () => span,
          startActiveSpan: (() => span) as never,
        }),
      });
    }

    function recordingSpan(spanContext?: SpanContext) {
      const calls: string[] = [];
      const span = createTestSpan({
        setStatus: () => {
          calls.push("setStatus");
          return span;
        },
        recordException: () => {
          calls.push("recordException");
        },
        end: () => {
          calls.push("end");
        },
      }, spanContext);
      return { span, calls };
    }

    it("withSpan skips failure reporting but still ends the span and rethrows", async () => {
      const { withSpan } = await import("./otlp-setup.ts");
      const { span, calls } = recordingSpan(invalidContext);
      installSpan(span);
      const applicationError = new Error("not found");
      const mapped: unknown[] = [];

      const caught = await withSpan(
        "static.pathname",
        async () => {
          throw applicationError;
        },
        {},
        { errorStatus: (error) => void mapped.push(error) },
      ).catch((error) => error);

      assertStrictEquals(caught, applicationError);
      assertEquals(calls, ["end"]);
      assertEquals(mapped, [applicationError], "the caller's mapper must still run");
    });

    it("withSpanSync skips failure reporting but still ends the span and rethrows", async () => {
      const { withSpanSync } = await import("./otlp-setup.ts");
      const { span, calls } = recordingSpan(invalidContext);
      installSpan(span);
      const applicationError = new Error("not found");
      let caught: unknown;

      try {
        withSpanSync("sync.op", () => {
          throw applicationError;
        });
      } catch (error) {
        caught = error;
      }

      assertStrictEquals(caught, applicationError);
      assertEquals(calls, ["end"]);
    });

    it("still reports failures on sampled-out spans with real ids", async () => {
      const { withSpan } = await import("./otlp-setup.ts");
      const { span, calls } = recordingSpan();
      installSpan(span);

      await withSpan("static.pathname", async () => {
        throw new Error("not found");
      }).catch(() => undefined);

      assertEquals(calls.includes("setStatus"), true);
      assertEquals(calls.includes("recordException"), true);
      assertEquals(calls.at(-1), "end");
    });

    it("still reports failures when only one of the ids is all zeros", async () => {
      const { withSpan } = await import("./otlp-setup.ts");
      const { span, calls } = recordingSpan({ ...invalidContext, spanId: "b7ad6b7169203331" });
      installSpan(span);

      await withSpan("static.pathname", async () => {
        throw new Error("not found");
      }).catch(() => undefined);

      assertEquals(calls.includes("setStatus"), true);
      assertEquals(calls.includes("recordException"), true);
    });

    it("reports failures normally when the span context cannot be read", async () => {
      const { withSpan } = await import("./otlp-setup.ts");
      const { span, calls } = recordingSpan();
      span.spanContext = () => {
        throw new Error("span context unavailable");
      };
      installSpan(span);
      const applicationError = new Error("not found");

      const caught = await withSpan("static.pathname", async () => {
        throw applicationError;
      }).catch((error) => error);

      assertStrictEquals(caught, applicationError);
      assertEquals(calls.includes("setStatus"), true);
      assertEquals(calls.includes("recordException"), true);
      assertEquals(calls.at(-1), "end");
    });

    it("contains a throwing error mapper on an invalid span", async () => {
      const { withSpan } = await import("./otlp-setup.ts");
      const { span, calls } = recordingSpan(invalidContext);
      installSpan(span);
      const applicationError = new Error("not found");

      const caught = await withSpan(
        "static.pathname",
        async () => {
          throw applicationError;
        },
        {},
        {
          errorStatus: () => {
            throw new Error("mapper failed");
          },
        },
      ).catch((error) => error);

      assertStrictEquals(caught, applicationError, "the application error must win");
      assertEquals(calls, ["end"]);
    });
  });
});

/** A sampled-out span with real ids, so failures take the full reporting path. */
function createTestSpan(
  overrides: Partial<Span> = {},
  spanContext: SpanContext = {
    traceId: "0af7651916cd43dd8448eb211c80319c",
    spanId: "b7ad6b7169203331",
    traceFlags: 0,
  },
): Span {
  const span: Span = {
    setAttribute: () => span,
    setAttributes: () => span,
    setStatus: () => span,
    recordException: () => {},
    addEvent: () => span,
    end: () => {},
    spanContext: () => spanContext,
    updateName: () => {},
    ...overrides,
  };
  return span;
}

function createTestContext(): Context {
  const values = new Map<symbol, unknown>();
  return {
    getValue: (key) => values.get(key),
    setValue(key, value) {
      values.set(key, value);
      return this;
    },
    deleteValue(key) {
      values.delete(key);
      return this;
    },
  };
}
