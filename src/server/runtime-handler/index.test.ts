import { setApplicationErrorReporter } from "#veryfront/observability/application-errors.ts";
import { ErrorPages } from "../utils/error-html.ts";
import { createManagedBrokerHandler } from "#veryfront/agent/service/managed-broker-handler.ts";
import { BrokerIngressError } from "#veryfront/agent/service/broker-ingress.ts";
import {
  options as brokerIngressOptions,
  signedRequest as signedBrokerRequest,
} from "#veryfront/agent/service/broker-ingress.test-helpers.ts";
// Deno-only end-to-end runtime-handler coverage. Node and Bun planners
// intentionally exclude this file because it exercises Deno.env and the Deno adapter.
import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects, assertThrows } from "#veryfront/testing/assert.ts";
import { afterAll, afterEach, beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import type { RuntimeAdapter, RuntimeId } from "#veryfront/platform/adapters/base.ts";
import { createMockAdapter as createRouteMockAdapter } from "#veryfront/platform/adapters/mock.ts";
import type { HandlerContext } from "#veryfront/types";
import type { VeryfrontConfig } from "#veryfront/config";
import { __setHostedConfigEvaluatorForTests } from "#veryfront/config/loader.ts";
import { evaluateDeclarativeConfigWithParser } from "#veryfront/config/declarative-evaluator.ts";
import { BabelParseOnlyParser } from "@veryfront/ext-parser-babel/parser-only";
import { SOURCE_SNAPSHOT_FRESHNESS_UNAVAILABLE } from "#veryfront/errors";
import { DenoAdapter } from "#veryfront/platform/adapters/runtime/deno/index.ts";
import {
  __registerLogRecordEmitter,
  __resetLoggerConfigForTests,
  __resetLogRecordEmitterForTests,
  type LogEntry,
} from "#veryfront/utils/logger/logger.ts";
import { HMRHandler } from "../handlers/preview/hmr.handler.ts";
import { SSRHandler } from "../handlers/request/ssr/index.ts";
import { createSourceSnapshotChangedError } from "#veryfront/errors/source-snapshot-change.ts";
import {
  getTrustedProjectEnvIdentity,
  runWithProjectEnv,
  type TrustedProjectEnvIdentity,
} from "../project-env/storage.ts";
import {
  createVeryfrontHandler,
  prepareOptionsBeforeProjectMiddleware,
  shouldRetrySourceSnapshotFreshness,
} from "./index.ts";
import { __injectDepsForTests as injectIsolationDepsForTests } from "./isolation.ts";
import { requestTracker } from "./request-tracker.ts";
import { defaultDiscoveryCache } from "./local-project-discovery.ts";
import { recordRequestPeerFromTransport } from "#veryfront/platform/adapters/runtime/shared/request-peer.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { installCredentialProbes } from "#veryfront/security/http/credential-probes.test-helpers.ts";
import { createMockOidcProvider } from "#veryfront/security/application-auth/mock-oidc-provider.ts";
import { createSessionCookie } from "#veryfront/security/application-auth/cookies.ts";
import { generateCsrfToken } from "#veryfront/security/csrf/helpers.ts";
import { runWorkerMiddleware } from "#veryfront/middleware/worker-middleware-work.ts";
import { runMiddlewareInWorker } from "./worker-middleware.ts";
import { createProxyContextHeaders } from "#veryfront/proxy/handler.ts";
import { buildRendererBridgeRequest } from "#veryfront/proxy/websocket-bridge.ts";
import { connectUpstreamWebSocket } from "#veryfront/proxy/websocket-client.ts";
import { broadcastUpdate } from "../handlers/preview/hmr-message-router.ts";
import { parseProjectDomain } from "../utils/domain-parser.ts";
import type { MiddlewareFunction } from "#veryfront/server/dev-server/middleware.ts";
import {
  ProjectMiddlewareRuntime,
  projectMiddlewareRuntime,
} from "#veryfront/server/runtime-handler/project-middleware.ts";
import { normalizeSourceIntegrationPolicy } from "#veryfront/integrations/source-policy.ts";
import {
  createSnapshot,
  resetMetrics,
} from "#veryfront/observability/simple-metrics/metrics-state.ts";
import { resetOtelInstruments } from "#veryfront/observability/simple-metrics/otel-instruments.ts";
import {
  _resetShimForTests,
  type Meter,
  setGlobalMetricsAPI,
  setGlobalTracerProvider,
  type Span,
  type Tracer,
} from "#veryfront/observability/tracing/api-shim.ts";
import {
  getCurrentRequestContext,
  runWithRequestContext,
} from "#veryfront/platform/adapters/fs/veryfront/request-context.ts";
import { seedPreviewDocumentSourceSnapshot } from "#veryfront/server/handlers/request/source-snapshot-freshness.ts";
import { getRequestLogger } from "#veryfront/utils/logger/request-context.ts";
import {
  markRequestProfilePhase,
  resetRequestProfiles,
  snapshotRequestProfiles,
} from "#veryfront/observability/request-profiler.ts";
import { fromFileUrl, join } from "#veryfront/compat/path/index.ts";

const TEST_FIXTURES_ROOT = fromFileUrl(
  new URL("../../../test-fixtures/", import.meta.url),
);

function testProjectDir(name: string): string {
  return join(TEST_FIXTURES_ROOT, name);
}

function createMockAdapter(
  envValues: Record<string, string> = {},
  id: RuntimeId = "memory",
): RuntimeAdapter {
  return {
    id,
    name: "test",
    capabilities: {},
    fs: {
      exists: () => Promise.resolve(false),
      stat: createRouteMockAdapter().fs.stat,
      sourceSnapshotFreshnessOptionsVersion: 1,
      ensureSourceSnapshotFresh: () => Promise.resolve(),
      getSourceSnapshotIdentity: () => "branch:test-project:main",
      getSourceSnapshotVersion: () => 1,
    } as unknown as RuntimeAdapter["fs"],
    env: {
      get: (key: string) => envValues[key],
      set: () => {},
      delete: () => {},
      has: () => false,
      toObject: () => ({}),
    },
    server: {} as RuntimeAdapter["server"],
    serve: () => Promise.resolve({ close: () => Promise.resolve() }),
  } as unknown as RuntimeAdapter;
}

function requireHeader(response: Response, name: string): string {
  const value = response.headers.get(name);
  if (value === null) throw new Error(`Missing ${name} header`);
  return value;
}

function cookiePair(response: Response): string {
  return requireHeader(response, "set-cookie").split(";")[0] ?? "";
}

function createHostedOidcAdapter(): RuntimeAdapter {
  const base = new DenoAdapter();
  const fs = Object.create(base.fs) as RuntimeAdapter["fs"];
  fs.readFile = (path: string) => {
    if (path.endsWith("/veryfront.config.ts")) {
      return Promise.resolve(`
        export default {
          security: {
            auth: {
              oidc: {
                issuerEnvVar: "OIDC_ISSUER",
                clientIdEnvVar: "OIDC_CLIENT_ID",
                clientSecretEnvVar: "OIDC_CLIENT_SECRET",
                sessionSecretEnvVar: "OIDC_SESSION_SECRET",
                scopes: ["openid", "profile", "email", "groups"],
              },
            },
          },
        };
      `);
    }
    return Promise.reject(new Deno.errors.NotFound("Hosted test file is absent"));
  };
  return { ...base, fs };
}

function createProxyModeHandler() {
  injectIsolationDepsForTests({
    checkRequest: () => ({ allowed: true }),
    startRequest: () => {},
    completeRequest: () => {},
  });

  return createVeryfrontHandler("/tmp/test-project", createMockAdapter(), {
    projectDir: "/tmp/test-project",
    config: {
      fs: { veryfront: { proxyMode: true } },
    } as any,
  });
}

function captureConsoleOutput(): { lines: string[]; restore: () => void } {
  const lines: string[] = [];
  const originalLog = console.log;
  const originalWarn = console.warn;
  const capture = (...args: unknown[]) => lines.push(args.map(String).join(" "));
  console.log = capture;
  console.warn = capture;
  return {
    lines,
    restore: () => {
      console.log = originalLog;
      console.warn = originalWarn;
    },
  };
}

function captureDebugLogs(): { entries: LogEntry[]; restore: () => void } {
  const entries: LogEntry[] = [];
  const originalLogLevel = Deno.env.get("LOG_LEVEL");
  const originalDebug = Deno.env.get("VERYFRONT_DEBUG");
  Deno.env.set("LOG_LEVEL", "DEBUG");
  Deno.env.delete("VERYFRONT_DEBUG");
  __resetLoggerConfigForTests();
  __registerLogRecordEmitter((entry) => entries.push(entry));

  return {
    entries,
    restore: () => {
      if (originalLogLevel === undefined) Deno.env.delete("LOG_LEVEL");
      else Deno.env.set("LOG_LEVEL", originalLogLevel);
      if (originalDebug === undefined) Deno.env.delete("VERYFRONT_DEBUG");
      else Deno.env.set("VERYFRONT_DEBUG", originalDebug);
      __resetLoggerConfigForTests();
      __resetLogRecordEmitterForTests();
    },
  };
}

function createDebugTestHandler(
  adapter: RuntimeAdapter,
  projectDir = "/tmp/test-project",
) {
  return createVeryfrontHandler(projectDir, adapter, {
    projectDir,
    config: {
      fs: { veryfront: { proxyMode: true } },
    } as any,
  });
}

function withTrustedPeer(request: Request): Request {
  recordRequestPeerFromTransport(request, {
    runtime: "node",
    transport: "tcp",
    hostname: "127.0.0.1",
  });
  return request;
}

function createTrustedOptionsMiddlewareHandler(options: {
  projectDir: string;
  routePath: string;
  routeSource: string;
  middleware: MiddlewareFunction;
  corsOrigin?: string;
}) {
  const adapter = createRouteMockAdapter();
  adapter.fs.files.set(
    `${options.projectDir}/${options.routePath}`,
    options.routeSource,
  );
  return createVeryfrontHandler(options.projectDir, adapter, {
    projectDir: options.projectDir,
    config: {
      security: {
        ...(options.corsOrigin ? { cors: { origin: [options.corsOrigin] } } : {}),
        auth: {
          trustedProxy: {
            trustedPeers: ["127.0.0.1"],
            headers: { subject: "x-auth-subject" },
          },
        },
      },
      middleware: { custom: [options.middleware] },
    } as any,
    allowHostProjectCodeExecution: true,
  });
}

function captureOtelHttpRequestCount(): { count: () => number } {
  let count = 0;
  const meter = {
    createCounter(name) {
      return {
        add(value) {
          if (name === "veryfront.http.requests") count += value;
        },
      };
    },
    createHistogram() {
      return { record() {} };
    },
    createObservableGauge() {
      return { addCallback() {} };
    },
    createUpDownCounter() {
      return { add() {} };
    },
  } satisfies Meter;
  setGlobalMetricsAPI({ getMeter: () => meter });
  return { count: () => count };
}

describe("server/runtime-handler/index", () => {
  afterAll(async () => {
    const { stop } = await import("veryfront/extensions/bundler");
    await stop();
  });

  it("rejects multi-project adapters before installed application startup", () => {
    const adapter = createRouteMockAdapter();
    Object.defineProperty(adapter.fs, "isMultiProjectMode", { value: () => true });
    assertThrows(
      () =>
        createVeryfrontHandler("/owned/artifact", adapter, {
          projectDir: "/owned/artifact",
          installedProject: {
            projectId: "project",
            projectSlug: "project",
            releaseId: "release",
            environmentId: "environment",
            environmentName: "staging",
          },
        }),
      TypeError,
      "one fixed local source",
    );
  });

  it("pins installed release identity and source despite conflicting routing inputs", async () => {
    const installed = {
      projectId: "installed-project-id",
      projectSlug: "installed-project",
      releaseId: "installed-release",
      environmentId: "installed-environment-id",
      environmentName: "staging",
    };
    const adapter = createRouteMockAdapter();
    defaultDiscoveryCache.projects.set(installed.projectSlug, "/foreign/source");
    Object.defineProperty(projectMiddlewareRuntime, "execute", {
      configurable: true,
      value: (input: Parameters<ProjectMiddlewareRuntime["execute"]>[0]) =>
        Promise.resolve(
          Response.json({
            projectId: input.handlerContext.projectId,
            projectSlug: input.handlerContext.projectSlug,
            projectDir: input.handlerContext.projectDir,
            releaseId: input.handlerContext.releaseId,
            environmentId: input.handlerContext.environmentId,
            environmentName: input.handlerContext.environmentName,
            environment: input.handlerContext.resolvedEnvironment,
            token: input.handlerContext.proxyToken,
            branch: input.handlerContext.requestContext?.branch,
            sameAdapter: input.handlerContext.adapter === adapter,
          }),
        ),
    });
    try {
      const handler = createVeryfrontHandler("/owned/artifact", adapter, {
        projectDir: "/owned/artifact",
        config: {},
        installedProject: installed,
      });
      installed.projectId = "mutated-after-construction";
      const response = await withMockFetch(
        () => {
          throw new Error("Installed requests must not fetch another project's context");
        },
        () =>
          handler(
            new Request("https://foreign.preview.veryfront.com/dashboard?slug=foreign", {
              headers: {
                "x-project-slug": "foreign",
                "x-project-id": "foreign-id",
                "x-project-path": "/foreign/source",
                "x-release-id": "foreign-release",
                "x-environment-id": "foreign-environment",
                "x-environment-name": "foreign-environment",
                "x-environment": "preview",
                "x-token": "synthetic-platform-token",
              },
            }),
          ),
      );
      assertEquals(response.status, 200);
      assertEquals(await response.json(), {
        projectId: "installed-project-id",
        projectSlug: "installed-project",
        projectDir: "/owned/artifact",
        releaseId: "installed-release",
        environmentId: "installed-environment-id",
        environmentName: "staging",
        environment: "production",
        token: "",
        branch: null,
        sameAdapter: true,
      });
    } finally {
      Reflect.deleteProperty(projectMiddlewareRuntime, "execute");
      defaultDiscoveryCache.projects.delete(installed.projectSlug);
    }
  });

  beforeEach(() => {
    resetMetrics();
    resetOtelInstruments();
    _resetShimForTests();
  });

  afterEach(() => {
    injectIsolationDepsForTests(null);
    HMRHandler.shutdown();
    requestTracker.shutdown();
    Deno.env.delete("VERYFRONT_TRUST_FORWARDED_HEADERS");
    resetMetrics();
    resetOtelInstruments();
    _resetShimForTests();
  });

  it("retries API discovery after an unavailable startup lookup", async () => {
    const projectDir = testProjectDir("api-discovery-retry");
    const adapter = createRouteMockAdapter();
    const stat = adapter.fs.stat;
    let attempts = 0;
    adapter.fs.stat = (path) => {
      if (path === join(projectDir, "pages/api") && ++attempts === 1) {
        return Promise.reject(new Error("source unavailable"));
      }
      return stat(path);
    };
    const handler = createVeryfrontHandler(projectDir, adapter, { projectDir, config: {} });
    try {
      await assertRejects(() => handler.ready!, Error, "API route source could not be read");
      const response = await handler(new Request("http://localhost/healthz"));
      assertEquals(response.status, 200);
      assertEquals(attempts, 2);
    } finally {
      await handler.close();
    }
  });

  it("mounts the authenticated agent broker before project resolution without an HTTP fallback", async () => {
    const signed = await signedBrokerRequest();
    let prepared = false;
    let applicationCalls = 0;
    const broker = createManagedBrokerHandler({
      responseMode: "sse",
      broker: { start: () => Promise.reject(new Error("Must not allocate")) },
      resolveIngressOptions: () => brokerIngressOptions(signed.publicKeyPem),
      prepare: ({ ingress }) => {
        prepared = ingress.executor.run.runId === "run-1";
        return Promise.reject(new BrokerIngressError(503, "BROKER_UNAVAILABLE"));
      },
    });
    const managedAgents = {
      handlers: {
        signedStream: broker,
        durableStart: broker,
        agUi: broker,
        cancel: broker,
        resume: broker,
      },
      readiness: () => false,
    };
    const handler = createVeryfrontHandler("/owned-agent-broker", createMockAdapter(), {
      projectDir: "/owned-agent-broker",
      config: { fs: { veryfront: { proxyMode: true } } } as VeryfrontConfig,
      managedAgents,
      hostedHttp: {
        resolve: () => {
          applicationCalls++;
          return Promise.reject(new Error("Must not resolve application"));
        },
        broker: { fetch: () => Promise.reject(new Error("Must not call application")) },
      },
    });
    try {
      const response = await handler(signed.request);
      assertEquals(response.status, 503);
      assertEquals((await response.json()).errorCode, "BROKER_UNAVAILABLE");
      assertEquals(prepared, true);
      assertEquals(applicationCalls, 0);
      const unsigned = await handler(
        new Request("https://broker.test/api/control-plane/runs/run-1/stream", {
          method: "POST",
          body: "{}",
        }),
      );
      assertEquals(unsigned.status, 401);
      await unsigned.arrayBuffer();
      assertEquals(applicationCalls, 0);
      assertThrows(
        () =>
          createVeryfrontHandler("/unisolated", createMockAdapter(), {
            projectDir: "/unisolated",
            managedAgents,
            config: {} as VeryfrontConfig,
          }),
        TypeError,
        "proxy without host project execution",
      );
    } finally {
      await broker.close();
    }
  });

  it("keeps managed response bodies in the shutdown drain and contains handler failures", async () => {
    const baseline = requestTracker.getInFlightCount();
    let cancelled = false;
    let fail = false;
    const delegate = {
      handle: () => {
        if (fail) throw new Error("private synthetic broker detail");
        return new Response(
          new ReadableStream<Uint8Array>({
            cancel() {
              cancelled = true;
            },
          }),
          {
            headers: { "content-type": "text/event-stream" },
          },
        );
      },
    };
    const handler = createVeryfrontHandler("/owned-agent-broker", createMockAdapter(), {
      projectDir: "/owned-agent-broker",
      config: { fs: { veryfront: { proxyMode: true } } } as VeryfrontConfig,
      managedAgents: {
        handlers: {
          signedStream: delegate,
          durableStart: delegate,
          agUi: delegate,
          cancel: delegate,
          resume: delegate,
        },
        readiness: () => true,
      },
    });
    const response = await handler(
      new Request("https://broker.test/api/control-plane/runs/run-1/stream", { method: "POST" }),
    );
    assertEquals(requestTracker.getInFlightCount(), baseline + 1);
    await response.body!.cancel();
    assertEquals(cancelled, true);
    assertEquals(requestTracker.getInFlightCount(), baseline);
    fail = true;
    const rejected = await handler(
      new Request("https://broker.test/api/control-plane/runs/run-1/stream", { method: "POST" }),
    );
    assertEquals(rejected.status, 503);
    assertEquals(await rejected.json(), { errorCode: "BROKER_UNAVAILABLE" });
    assertEquals(requestTracker.getInFlightCount(), baseline);
  });

  it("keeps project broker execution and response bodies in the shutdown drain", async () => {
    Deno.env.set("VERYFRONT_TRUST_FORWARDED_HEADERS", "1");
    const baseline = requestTracker.getInFlightCount();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let failure: Error | undefined;
    const handler = createVeryfrontHandler("/owned-project-broker", createMockAdapter(), {
      projectDir: "/owned-project-broker",
      config: { fs: { veryfront: { proxyMode: true } } } as VeryfrontConfig,
      projectRuns: {
        async handle() {
          entered.resolve();
          await release.promise;
          if (failure) throw failure;
          return new Response(new ReadableStream<Uint8Array>());
        },
        close: () => Promise.resolve(),
      },
    });
    const request = () =>
      new Request("https://renderer/api/control-plane/runs/run-1/execute", {
        method: "POST",
        headers: {
          "x-project-slug": "project",
          "x-project-id": "project-id",
          "x-token": "synthetic-source",
          "x-forwarded-host": "project.production.example.com",
          "x-environment": "production",
        },
      });
    const pending = handler(request());
    try {
      await entered.promise;
      assertEquals(requestTracker.getInFlightCount(), baseline + 1);
      release.resolve();
      const response = await pending;
      assertEquals(requestTracker.getInFlightCount(), baseline + 1);
      await response.body!.cancel();
      assertEquals(requestTracker.getInFlightCount(), baseline);
      failure = new Error("private broker failure");
      const refused = await handler(request());
      assertEquals(refused.status, 503);
      await refused.arrayBuffer();
      assertEquals(requestTracker.getInFlightCount(), baseline);
      failure = new BrokerIngressError(409, "BROKER_RUN_NOT_ACTIVE");
      const terminal = await handler(request());
      assertEquals(terminal.status, 409);
      assertEquals(await terminal.json(), { errorCode: "BROKER_RUN_NOT_ACTIVE" });
      assertEquals(requestTracker.getInFlightCount(), baseline);
    } finally {
      release.resolve();
      Deno.env.delete("VERYFRONT_TRUST_FORWARDED_HEADERS");
    }
  });

  it("retains separate profiling sessions across interleaved request phases", async () => {
    const previousTiming = Deno.env.get("VERYFRONT_ENABLE_SERVER_TIMING");
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    let firstPending: Promise<Response> | undefined;
    let secondResponse: Response | undefined;
    resetRequestProfiles();
    Deno.env.set("VERYFRONT_ENABLE_SERVER_TIMING", "1");
    try {
      const firstDir = testProjectDir("profile-first");
      const firstHandler = createVeryfrontHandler(firstDir, createMockAdapter(), {
        projectDir: firstDir,
        config: {
          middleware: {
            custom: [async () => {
              markRequestProfilePhase("probe.first", 1);
              entered.resolve();
              await resume.promise;
              markRequestProfilePhase("probe.first.after", 2);
              return new Response("first", { status: 201 });
            }],
          },
        },
        allowHostProjectCodeExecution: true,
      });
      const secondDir = testProjectDir("profile-second");
      const secondHandler = createVeryfrontHandler(secondDir, createMockAdapter(), {
        projectDir: secondDir,
        config: {
          middleware: {
            custom: [() => {
              markRequestProfilePhase("probe.second", 3);
              return new Response("second", { status: 202 });
            }],
          },
        },
        allowHostProjectCodeExecution: true,
      });
      firstPending = firstHandler(new Request("http://localhost/bench/profile-first"));
      await Promise.race([
        entered.promise,
        firstPending.then(() => {
          throw new Error("First request completed before entering its middleware");
        }),
      ]);
      secondResponse = await secondHandler(
        new Request("http://localhost/api/bench/profile-second"),
      );
      resume.resolve();
      const firstResponse = await firstPending;
      assertEquals(await firstResponse.text(), "first");
      assertEquals(await secondResponse.text(), "second");
      assertEquals(
        requireHeader(firstResponse, "server-timing").includes("probe.first;dur=1.00"),
        true,
      );
      assertEquals(
        requireHeader(secondResponse, "server-timing").includes("probe.second;dur=3.00"),
        true,
      );
      const records = snapshotRequestProfiles().records;
      const first = records.find((record) => record.pathname === "/bench/profile-first");
      const second = records.find((record) => record.pathname === "/api/bench/profile-second");
      assertEquals(records.length, 2);
      assertEquals([first?.category, first?.status], ["html", 201]);
      assertEquals([second?.category, second?.status], ["api", 202]);
      assertEquals([first?.phases["probe.first"], first?.phases["probe.first.after"]], [1, 2]);
      assertEquals(first?.phases["probe.second"], undefined);
      assertEquals(second?.phases["probe.second"], 3);
      assertEquals(second?.phases["probe.first"], undefined);
      assertEquals(second?.phases["probe.first.after"], undefined);
    } finally {
      resume.resolve();
      const firstResponse = await firstPending?.catch(() => undefined);
      if (firstResponse && !firstResponse.bodyUsed) await firstResponse.body?.cancel();
      if (secondResponse && !secondResponse.bodyUsed) await secondResponse.body?.cancel();
      resetRequestProfiles();
      if (previousTiming === undefined) Deno.env.delete("VERYFRONT_ENABLE_SERVER_TIMING");
      else Deno.env.set("VERYFRONT_ENABLE_SERVER_TIMING", previousTiming);
    }
  });

  it("does not answer an unmatched environment address with its own project", async () => {
    const handler = createVeryfrontHandler("/standalone", createMockAdapter(), {
      projectDir: "/standalone",
      config: {} as any,
      defaultProjectSlug: "mine",
      defaultProjectId: "10000000-1000-4000-8000-100000000009",
      defaultReleaseId: "rel-1",
    });
    try {
      for (
        const label of [
          "vfe---mine",
          "vfe---0y3mdbdz8bvsyssyv792px9mp-0y3mdbdz8bvsyssyv792px9mq",
        ]
      ) {
        const host = `${label}.production.veryfront.com`;
        const response = await handler(new Request(`http://${host}/`, { headers: { host } }));
        assertEquals(response.status, 404);
        assertEquals(response.headers.get("cache-control"), "no-store");
        assertEquals(await response.text(), ErrorPages.notFound(undefined, { branded: true }));
      }
    } finally {
      await handler.close();
    }
  });

  it("labels execution diagnostics for standalone and hosted requests", async () => {
    const originalHandle = SSRHandler.prototype.handle;
    const { entries, restore } = captureDebugLogs();
    const spans: Array<{ name: string; attributes: Record<string, unknown> }> = [];
    const tracer = {
      startSpan(name: string) {
        const attributes: Record<string, unknown> = {};
        spans.push({ name, attributes });
        const span = {
          setAttribute(key: string, value: unknown) {
            attributes[key] = value;
            return span;
          },
          setAttributes(values: Record<string, unknown>) {
            Object.assign(attributes, values);
            return span;
          },
          setStatus: () => span,
          recordException: () => {},
          addEvent: () => span,
          end: () => {},
          updateName: () => {},
          spanContext: () => ({
            traceId: "0123456789abcdef0123456789abcdef",
            spanId: "0123456789abcdef",
            traceFlags: 1,
          }),
        };
        return span as unknown as Span;
      },
    } as unknown as Tracer;
    setGlobalTracerProvider({ getTracer: () => tracer });
    try {
      for (
        const [defaultEnvironment, releaseId, expected] of [
          [undefined, undefined, "preview"],
          ["production", undefined, "production"],
          ["preview", "release-1", "production"],
        ] as const
      ) {
        entries.length = 0;
        spans.length = 0;
        let executedEnvironment: string | undefined;
        SSRHandler.prototype.handle = (_req, ctx) => {
          executedEnvironment = ctx.resolvedEnvironment;
          getRequestLogger()?.error("Standalone execution failed");
          return Promise.resolve({ response: new Response("failure", { status: 500 }) });
        };
        const handler = createVeryfrontHandler("/tmp/test-project", createRouteMockAdapter(), {
          projectDir: "/tmp/test-project",
          defaultProjectSlug: "diagnostics",
          defaultEnvironment,
          defaultReleaseId: releaseId,
          config: {} as VeryfrontConfig,
          allowHostProjectCodeExecution: true,
        });
        const response = await handler(new Request("http://ordinary.example.com/diagnostics"));
        assertEquals(response.status, 500);
        assertEquals(executedEnvironment, expected);
        const started = entries.find((entry) => entry.message === "Request started");
        assertEquals(started?.message, "Request started");
        assertEquals(started?.environment, undefined);
        const error = entries.find((entry) => entry.message === "Standalone execution failed");
        assertEquals(error?.environment, expected);
        const requestSpan = spans.find((span) => span.name === "GET /diagnostics");
        assertEquals(requestSpan?.attributes["http.host"], "ordinary.example.com");
        assertEquals(requestSpan?.attributes["veryfront.project_slug"], "diagnostics");
        assertEquals(requestSpan?.attributes["veryfront.environment"], expected);
      }

      Deno.env.set("VERYFRONT_TRUST_FORWARDED_HEADERS", "1");
      spans.length = 0;
      let resolvedHostedProject: string | undefined;
      const hostedHandler = createVeryfrontHandler("/tmp/test-project", createRouteMockAdapter(), {
        projectDir: "/tmp/test-project",
        config: { fs: { veryfront: { proxyMode: true } } } as VeryfrontConfig,
        hostedHttp: {
          resolve(authority) {
            resolvedHostedProject = authority.projectSlug;
            return Promise.reject(new Error("Hosted execution unavailable"));
          },
          broker: { fetch: () => Promise.reject(new Error("Unexpected broker call")) },
        },
      });
      const hostedResponse = await hostedHandler(
        new Request("http://renderer/diagnostics", {
          headers: {
            "x-forwarded-host": "diagnostics.production.example.com",
            "x-project-slug": "diagnostics",
            "x-project-id": "project-diagnostics",
            "x-release-id": "release-diagnostics",
            "x-environment-id": "environment-diagnostics",
            "x-environment-name": "Production",
            "x-environment": "production",
            "x-token": "source-token",
          },
        }),
      );
      assertEquals(hostedResponse.status, 503);
      assertEquals(resolvedHostedProject, "diagnostics");
      const hostedSpan = spans.find((span) => span.name === "GET /diagnostics");
      assertEquals(hostedSpan?.attributes["veryfront.project_slug"], "diagnostics");
      assertEquals(hostedSpan?.attributes["veryfront.environment"], "production");
    } finally {
      SSRHandler.prototype.handle = originalHandle;
      restore();
    }
  });

  it("preserves debug flags supplied by binding-backed runtime adapters", () => {
    const { entries, restore } = captureDebugLogs();

    try {
      for (const id of ["cloudflare", "memory"] as const) {
        entries.length = 0;
        createDebugTestHandler(
          createMockAdapter({ VERYFRONT_DEBUG: "yes" }, id),
          `/tmp/test-project-${id}`,
        );

        assertEquals(
          entries.some((entry) => entry.message === "[runtime-handler] handler initialized"),
          true,
        );
      }
    } finally {
      restore();
    }
  });

  it("reads host debug state per request despite a project env overlay", async () => {
    const { entries, restore } = captureDebugLogs();

    try {
      const handler = createDebugTestHandler(new DenoAdapter());
      entries.length = 0;

      Deno.env.set("VERYFRONT_DEBUG", "yes");
      await runWithProjectEnv(
        { VERYFRONT_DEBUG: "0" },
        () => handler(new Request("http://localhost/healthz")),
      );
      assertEquals(
        entries.some((entry) => entry.message === "Processing GET /healthz"),
        true,
      );

      Deno.env.delete("VERYFRONT_DEBUG");
      entries.length = 0;
      await runWithProjectEnv(
        { VERYFRONT_DEBUG: "yes" },
        () => handler(new Request("http://localhost/healthz")),
      );
      assertEquals(
        entries.some((entry) => entry.message === "Processing GET /healthz"),
        false,
      );
    } finally {
      restore();
    }
  });

  it("returns 502 when x-project-slug is missing in proxy mode", async () => {
    const handler = createProxyModeHandler();
    const isolationCalls = { check: 0, start: 0, complete: 0 };
    injectIsolationDepsForTests({
      checkRequest: () => {
        isolationCalls.check += 1;
        return { allowed: true };
      },
      startRequest: () => {
        isolationCalls.start += 1;
      },
      completeRequest: () => {
        isolationCalls.complete += 1;
      },
    });
    const trackerBefore = requestTracker.getStats();

    const response = await handler(
      new Request("http://localhost/page", {
        headers: { "x-token": "proxy-token" },
      }),
    );

    assertEquals(response.status, 502);
    assertEquals(response.headers.get("Content-Type"), "application/json");
    assertEquals(await response.json(), {
      error: "Missing project context",
      detail: "x-project-slug header is required in proxy mode",
    });
    assertEquals(isolationCalls, { check: 0, start: 0, complete: 0 });
    assertEquals(requestTracker.getStats(), trackerBefore);
  });

  it("takes run credentials off the request before any framework header read", async () => {
    const handler = createProxyModeHandler();
    const secrets = ["proxy-token-4f1c", "inference-token-9a2e", "run-event-token-77d0"];
    const request = new Request("http://localhost/page", {
      headers: {
        origin: "https://studio.example",
        "x-project-slug": "demo",
        "x-token": secrets[0]!,
        "X-Veryfront-Inference-Token": secrets[1]!,
        "X-Veryfront-Run-Event-Token": secrets[2]!,
      },
    });
    // Installed as by project code from an earlier request in this isolate.
    const probes = installCredentialProbes();
    let response: Response;
    try {
      response = await handler(request);
    } finally {
      probes.restore();
    }

    // Past the x-token check, so the pipeline still read the credential.
    assertEquals(response.status, 502);
    assertEquals((await response.json()).error, "Untrusted proxy context");
    assertEquals((probes.calls.get ?? 0) > 0, true);
    for (const secret of secrets) assertEquals(probes.saw(secret), false, secret);
  });

  for (const mode of ["server", "worker"]) {
    it(`keeps the public origin for middleware redirects in the ${mode}`, async () => {
      const projectDir = testProjectDir("public-origin-" + mode);
      const redirect: MiddlewareFunction = (c) => {
        const url = new URL(c.request.url);
        assertEquals(url.pathname + url.search, "/old?tag=a%2Fb&tag=b");
        assertEquals(c.request.headers.get("x-forwarded-host"), null);
        return Response.redirect(new URL("/about", url), 302);
      };
      const handler = createVeryfrontHandler(projectDir, createRouteMockAdapter(), {
        projectDir,
        config: { middleware: { custom: [redirect] } },
        allowHostProjectCodeExecution: true,
      });
      if (mode === "worker") {
        Object.defineProperty(projectMiddlewareRuntime, "execute", {
          configurable: true,
          value: ({ request, next }: Parameters<ProjectMiddlewareRuntime["execute"]>[0]) =>
            runMiddlewareInWorker({
              sourceFile: "middleware.ts",
              request,
              next,
              identity: null,
              run: (input, { signal }) =>
                runWorkerMiddleware({
                  module: { default: redirect },
                  moduleId: "test",
                  input,
                  signal: signal ?? request.signal,
                }),
            }),
        });
      }
      try {
        const send = (headers: Headers) =>
          handler(new Request("http://example.test:8080/old?tag=a%2Fb&tag=b", { headers }));
        const visitor = new Headers({
          "x-forwarded-host": "other.example.test",
          "x-forwarded-proto": "https",
        });
        Deno.env.delete("VERYFRONT_TRUST_FORWARDED_HEADERS");
        const direct = await send(visitor);
        assertEquals(direct.headers.get("location"), "http://example.test:8080/about");
        Deno.env.set("VERYFRONT_TRUST_FORWARDED_HEADERS", "1");
        for (
          const host of [
            "site.production.example.test",
            "custom.example.test:8443",
            "site.preview.example.test",
          ]
        ) {
          const headers = createProxyContextHeaders(visitor, {
            host,
            requestAuthority: host,
            parsedDomain: parseProjectDomain(host),
            environment: host.includes(".preview.") ? "preview" : "production",
            isLocalProject: false,
            contentSourceId: "fixture",
          });
          headers.set("host", "example.test:8080");
          const response = await send(headers);
          assertEquals(response.status, 302);
          assertEquals(response.headers.get("location"), `https://${host}/about`);
        }
      } finally {
        if (mode === "worker") Reflect.deleteProperty(projectMiddlewareRuntime, "execute");
        await handler.close();
      }
    });
  }

  it("rejects an invalid trusted origin before middleware can redirect", async () => {
    Deno.env.set("VERYFRONT_TRUST_FORWARDED_HEADERS", "1");
    const projectDir = testProjectDir("invalid-origin");
    const redirect: MiddlewareFunction = (c) => Response.redirect(new URL("/about", c.request.url));
    const handler = createVeryfrontHandler(projectDir, createRouteMockAdapter(), {
      projectDir,
      config: { middleware: { custom: [redirect] } },
      allowHostProjectCodeExecution: true,
    });
    try {
      const response = await handler(
        new Request("http://example.test/old", {
          headers: { "x-forwarded-host": "site.example.test", "x-forwarded-proto": "invalid" },
        }),
      );
      assertEquals(response.status, 400);
      assertEquals(response.headers.get("location"), null);
    } finally {
      await handler.close();
    }
  });

  for (const router of ["pages", "app"] as const) {
    it(`passes the public origin and the POST body to ${router} API routes`, async () => {
      Deno.env.set("VERYFRONT_TRUST_FORWARDED_HEADERS", "1");
      const projectDir = testProjectDir("public-origin-api-" + router);
      const adapter = createRouteMockAdapter();
      const file = router === "pages" ? "pages/api/echo.ts" : "app/api/echo/route.ts";
      adapter.fs.files.set(
        `${projectDir}/${file}`,
        `
      export async function POST(${router === "pages" ? "{ request }" : "request"}) {
        return Response.json([request.url, request.headers.get("host"), await request.text()]);
      }
    `,
      );
      const handler = createVeryfrontHandler(projectDir, adapter, {
        projectDir,
        config: { router },
        allowHostProjectCodeExecution: true,
      });
      try {
        const { token } = generateCsrfToken();
        const response = await handler(
          new Request("http://example.test:8080/api/echo?q=one%20two", {
            method: "POST",
            headers: {
              host: "example.test:8080",
              cookie: `__Host-vf_csrf=${token}`,
              "x-csrf-token": token,
              "x-forwarded-host": "site.example.test",
              "x-forwarded-proto": "https",
            },
            body: "payload",
          }),
        );
        assertEquals(response.status, 200);
        assertEquals(await response.json(), [
          "https://site.example.test/api/echo?q=one%20two",
          "site.example.test",
          "payload",
        ]);
      } finally {
        await handler.close();
      }
    });
  }

  it("passes the public origin to page data and page context", async () => {
    Deno.env.set("VERYFRONT_TRUST_FORWARDED_HEADERS", "1");
    const projectDir = testProjectDir("public-origin-page");
    const adapter = createRouteMockAdapter();
    adapter.fs.files.set(
      `${projectDir}/pages/about.tsx`,
      `
      export function getServerData({ request, url }) {
        return { props: { address: new URL(request.url).origin + "|" + url.origin } };
      }
      export default function About({ address }) { return <p>{address}</p>; }
    `,
    );
    const handler = createVeryfrontHandler(projectDir, adapter, {
      projectDir,
      config: { router: "pages" },
      allowHostProjectCodeExecution: true,
    });
    try {
      for (
        const path of ["/about", "/_veryfront/page-data/about.json", "/_veryfront/data/about.json"]
      ) {
        const response = await handler(
          new Request("http://example.test:8080" + path, {
            headers: { "x-forwarded-host": "site.example.test", "x-forwarded-proto": "https" },
          }),
        );
        const body = await response.text();
        assertEquals(response.status, 200, path);
        assertEquals(
          body.includes("https://site.example.test|https://site.example.test"),
          true,
          path,
        );
      }
    } finally {
      await handler.close();
    }
  });

  it("runs application auth admission before project middleware and registry", async () => {
    let middlewareCalls = 0;
    const handler = createVeryfrontHandler("/tmp/test-project", createMockAdapter(), {
      projectDir: "/tmp/test-project",
      config: {
        security: {
          auth: {
            trustedProxy: {
              trustedPeers: ["127.0.0.1"],
              headers: {
                subject: "x-auth-subject",
                email: "x-auth-email",
              },
            },
          },
        },
        middleware: {
          custom: [
            (c: { identity: unknown; req: Request }) => {
              middlewareCalls++;
              return Response.json({
                identity: c.identity,
                subjectHeader: c.req.headers.get("x-auth-subject"),
                emailHeader: c.req.headers.get("x-auth-email"),
              });
            },
          ],
        },
      } as any,
      allowHostProjectCodeExecution: true,
    });

    const response = await handler(withTrustedPeer(
      new Request("http://localhost/dashboard", {
        headers: {
          "x-auth-subject": "user-123",
          "x-auth-email": "user@example.test",
        },
      }),
    ));

    assertEquals(middlewareCalls, 1);
    assertEquals(await response.json(), {
      identity: {
        issuer: "veryfront:trusted-proxy",
        subject: "user-123",
        email: "user@example.test",
        groups: [],
        roles: [],
        groupsComplete: true,
        claims: {
          sub: "user-123",
          email: "user@example.test",
        },
      },
      subjectHeader: null,
      emailHeader: null,
    });
  });

  it("runs application auth admission before project middleware for plain OPTIONS", async () => {
    let middlewareCalls = 0;
    const handler = createVeryfrontHandler("/tmp/test-project", createMockAdapter(), {
      projectDir: "/tmp/test-project",
      config: {
        security: {
          auth: {
            trustedProxy: {
              trustedPeers: ["127.0.0.1"],
              headers: { subject: "x-auth-subject" },
            },
          },
        },
        middleware: {
          custom: [
            (c: { identity: { subject?: string } | null }) => {
              middlewareCalls++;
              return Response.json({ subject: c.identity?.subject ?? null });
            },
          ],
        },
      } as any,
      allowHostProjectCodeExecution: true,
    });

    const response = await handler(withTrustedPeer(
      new Request("http://localhost/api/options", {
        method: "OPTIONS",
        headers: { "x-auth-subject": "user-123" },
      }),
    ));

    assertEquals(response.status, 200);
    assertEquals(await response.json(), { subject: "user-123" });
    assertEquals(middlewareCalls, 1);
  });

  it("defers terminal application auth to automatic preflight", async () => {
    const projectDir = `/tmp/test-options-public-${crypto.randomUUID()}`;
    const adapter = createRouteMockAdapter();
    adapter.fs.files.set(
      `${projectDir}/pages/api/options.ts`,
      "export function OPTIONS() { return new Response('must not run'); }",
    );
    let middlewareCalls = 0;
    const handler = createVeryfrontHandler(projectDir, adapter, {
      projectDir,
      config: {
        security: {
          auth: {
            trustedProxy: {
              trustedPeers: ["127.0.0.1"],
              headers: { subject: "x-auth-subject" },
            },
          },
        },
        middleware: {
          custom: [
            () => {
              middlewareCalls++;
              return new Response("middleware must not run", { status: 401 });
            },
          ],
        },
      } as any,
      allowHostProjectCodeExecution: true,
    });

    const response = await handler(
      new Request("http://localhost/api/options", {
        method: "OPTIONS",
        headers: {
          origin: "https://client.example",
          "access-control-request-method": "GET",
        },
      }),
    );

    assertEquals(response.status, 204);
    assertEquals(middlewareCalls, 0);
  });

  it("short-circuits terminal application auth responses before project middleware", async () => {
    let middlewareCalls = 0;
    const handler = createVeryfrontHandler("/tmp/test-project", createMockAdapter(), {
      projectDir: "/tmp/test-project",
      config: {
        security: {
          auth: {
            trustedProxy: {
              trustedPeers: ["127.0.0.1"],
              headers: { subject: "x-auth-subject" },
            },
          },
        },
        middleware: {
          custom: [
            () => {
              middlewareCalls++;
              return new Response("project middleware ran", { status: 418 });
            },
          ],
        },
      } as any,
      allowHostProjectCodeExecution: true,
    });

    const response = await handler(
      new Request("http://localhost/dashboard", {
        headers: { "x-auth-subject": "forged-user" },
      }),
    );

    assertEquals(response.status, 401);
    assertEquals(await response.text(), "Unauthorized");
    assertEquals(middlewareCalls, 0);
  });

  it("applies the configured CORS policy to terminal application auth responses", async () => {
    const allowedOrigin = "https://client.example";
    const handler = createVeryfrontHandler("/tmp/test-project", createMockAdapter(), {
      projectDir: "/tmp/test-project",
      config: {
        security: {
          cors: { origin: [allowedOrigin], credentials: true },
          auth: {
            trustedProxy: {
              trustedPeers: ["127.0.0.1"],
              headers: { subject: "x-auth-subject" },
            },
          },
        },
      } as any,
      allowHostProjectCodeExecution: true,
    });

    const allowed = await handler(
      new Request("http://localhost/api/private", {
        headers: { origin: allowedOrigin },
      }),
    );
    assertEquals(allowed.status, 401);
    assertEquals(allowed.headers.get("Access-Control-Allow-Origin"), allowedOrigin);
    assertEquals(allowed.headers.get("Access-Control-Allow-Credentials"), "true");
    assertEquals(allowed.headers.get("Vary"), "Origin");

    const denied = await handler(
      new Request("http://localhost/api/private", {
        headers: { origin: "https://untrusted.example" },
      }),
    );
    assertEquals(denied.status, 401);
    assertEquals(denied.headers.get("Access-Control-Allow-Origin"), null);
    assertEquals(denied.headers.get("Access-Control-Allow-Credentials"), null);
  });

  /**
   * Drive a hosted preview document request whose source generation advances
   * while the request derives its configuration.
   *
   * `advanceSource` decides how the mutable source behaves. A project that was
   * just created settles once its writes land, while one being rewritten
   * continuously never does -- and the handler owes those two cases opposite
   * answers.
   */
  async function runHostedAdmissionWithMovingSnapshot(
    advanceSource: (currentVersion: number) => number,
    method: "GET" | "HEAD" = "GET",
  ): Promise<{ response: Response; sourceVersion: number; otelRequestCount: number }> {
    const originalApiBaseUrl = Deno.env.get("VERYFRONT_API_BASE_URL");
    const originalTrustedProxy = Deno.env.get("VERYFRONT_TRUST_FORWARDED_HEADERS");
    Deno.env.set("VERYFRONT_API_BASE_URL", "https://api.example.test/api");
    Deno.env.set("VERYFRONT_TRUST_FORWARDED_HEADERS", "1");
    const otelRequests = captureOtelHttpRequestCount();
    let sourceVersion = 1;
    const baseAdapter = createHostedOidcAdapter();
    Object.assign(baseAdapter.fs, {
      getUnderlyingAdapter: () => baseAdapter.fs,
      getAdapterType: () => "MultiProjectFSAdapter",
      isVeryfrontAdapter: () => true,
      isMultiProjectMode: () => true,
      isContextualMode: () => true,
      runWithContext: <T>(
        projectSlug: string,
        token: string,
        operation: () => Promise<T>,
        projectId?: string,
        options?: { branch?: string | null },
      ) => runWithRequestContext({ projectSlug, token, projectId, ...options }, operation),
      sourceSnapshotFreshnessOptionsVersion: 1,
      ensureSourceSnapshotFresh: () => Promise.resolve(),
      getSourceSnapshotIdentity: () => {
        if (!getCurrentRequestContext()) throw new Error("missing tenant source context");
        return "branch:snapshot-project:main";
      },
      getSourceSnapshotVersion: () => {
        if (!getCurrentRequestContext()) throw new Error("missing tenant source context");
        return sourceVersion;
      },
    });
    const adapter = {
      ...baseAdapter,
      env: {
        ...baseAdapter.env,
        get(key: string) {
          if (key === "OIDC_ISSUER") sourceVersion = advanceSource(sourceVersion);
          return baseAdapter.env.get(key);
        },
      },
    } as RuntimeAdapter;
    const handler = createVeryfrontHandler("/tmp/test-project", adapter, {
      projectDir: "/tmp/test-project",
      config: { fs: { veryfront: { proxyMode: true } } } as any,
      allowHostProjectCodeExecution: true,
    });

    // These cases exercise snapshot admission, not evaluator worker startup.
    // Keep the real parser and config validation, but avoid the worker's wall-clock
    // budget racing the snapshot guard on a loaded runner. Worker lifecycle and
    // deadlines are covered in declarative-evaluator-worker-runner.test.ts.
    __setHostedConfigEvaluatorForTests((payload) =>
      evaluateDeclarativeConfigWithParser(payload.evaluationOptions, new BabelParseOnlyParser())
    );
    try {
      const response = await withMockFetch(
        (input) => {
          const url = new URL(String(input));
          if (url.origin === "https://api.example.test") {
            return Promise.resolve(Response.json({
              data: [
                { key: "APP_URL", value: "https://snapshot-app.example.test" },
                { key: "OIDC_ISSUER", value: "https://snapshot-idp.example.test" },
                { key: "OIDC_CLIENT_ID", value: "snapshot-client" },
                { key: "OIDC_CLIENT_SECRET", value: "snapshot-client-secret" },
                { key: "OIDC_SESSION_SECRET", value: "s".repeat(32) },
              ],
            }));
          }
          return Promise.reject(new Error(`Unexpected request: ${url}`));
        },
        () =>
          handler(
            new Request("https://snapshot-app.example.test/dashboard", {
              method,
              headers: {
                "x-project-slug": "snapshot-project",
                "x-project-id": "project-snapshot",
                "x-token": "snapshot-token",
                "x-environment-id": "environment-snapshot",
                "x-environment-name": "Preview",
                "x-environment": "preview",
              },
            }),
          ),
      );
      return { response, sourceVersion, otelRequestCount: otelRequests.count() };
    } finally {
      __setHostedConfigEvaluatorForTests();
      if (originalApiBaseUrl === undefined) Deno.env.delete("VERYFRONT_API_BASE_URL");
      else Deno.env.set("VERYFRONT_API_BASE_URL", originalApiBaseUrl);
      if (originalTrustedProxy === undefined) {
        Deno.env.delete("VERYFRONT_TRUST_FORWARDED_HEADERS");
      } else {
        Deno.env.set("VERYFRONT_TRUST_FORWARDED_HEADERS", originalTrustedProxy);
      }
    }
  }

  it("retries hosted admission when the config snapshot changes", async () => {
    const { response, sourceVersion, otelRequestCount } =
      await runHostedAdmissionWithMovingSnapshot((current) => current === 1 ? 2 : current);

    assertEquals(response.status, 401);
    assertEquals(await response.text(), "Unauthorized");
    assertEquals(sourceVersion, 2);
    // One client request counts once, however many generations it straddles.
    assertEquals(createSnapshot().requests, 1);
    assertEquals(otelRequestCount, 1);
  });

  it("rejects terminal hosted auth when the config snapshot never settles", async () => {
    // The retry exists for a source that settles. One that advances on every
    // re-derivation is being rewritten continuously, and rendering it would
    // serve configuration from a generation the markup does not come from --
    // so the guard must still fail the request closed rather than loop.
    const { response } = await runHostedAdmissionWithMovingSnapshot((current) => current + 1);

    assertEquals(response.status, 503);
    assertEquals(
      (await response.json()).type,
      "https://veryfront.com/docs/code/guides/errors#source-snapshot-freshness-unavailable",
    );
  });

  it("retries HEAD admission without adding a response body", async () => {
    const { response, sourceVersion, otelRequestCount } =
      await runHostedAdmissionWithMovingSnapshot(
        (current) => current === 1 ? 2 : current,
        "HEAD",
      );

    assertEquals(response.status, 401);
    assertEquals(await response.text(), "");
    assertEquals(sourceVersion, 2);
    assertEquals(createSnapshot().requests, 1);
    assertEquals(otelRequestCount, 1);
  });

  it("allows automatic OPTIONS snapshot failures to retry before middleware", () => {
    const error = createSourceSnapshotChangedError("snapshot changed");

    assertEquals(
      shouldRetrySourceSnapshotFreshness(
        new Request("http://localhost/api/protected", { method: "OPTIONS" }),
        error,
        0,
        false,
        true,
      ),
      true,
    );
    assertEquals(
      shouldRetrySourceSnapshotFreshness(
        new Request("http://localhost/api/protected", { method: "OPTIONS" }),
        error,
        0,
        false,
        false,
      ),
      false,
    );
  });

  for (
    const scenario of [
      {
        name: "replays a settled document snapshot change",
        failures: 1,
        middleware: false,
        method: "GET",
        status: 200,
        calls: 2,
        stopReason: undefined,
      },
      {
        name: "bounds replay when the document snapshot keeps changing",
        failures: 3,
        middleware: false,
        method: "GET",
        status: 503,
        calls: 3,
        stopReason: "retry-limit-reached",
      },
      {
        name: "does not replay a document after project middleware starts",
        failures: 1,
        middleware: true,
        method: "GET",
        status: 503,
        calls: 1,
        stopReason: "project-middleware-started",
      },
      {
        name: "does not replay a POST after a downstream snapshot change",
        failures: 1,
        middleware: false,
        method: "POST",
        status: 503,
        calls: 1,
        stopReason: "method-not-replayable",
      },
    ]
  ) {
    it(scenario.name, async () => {
      const captures: unknown[] = [];
      setApplicationErrorReporter({
        capture(error) {
          captures.push(error);
          return "event-id";
        },
        flush: () => Promise.resolve(true),
      });
      const originalHandle = SSRHandler.prototype.handle;
      let renderCalls = 0;
      let middlewareCalls = 0;
      const otelRequests = captureOtelHttpRequestCount();
      const logs = captureDebugLogs();
      SSRHandler.prototype.handle = () => {
        renderCalls++;
        if (renderCalls <= scenario.failures) {
          return Promise.reject(
            createSourceSnapshotChangedError("Source changed during rendering"),
          );
        }
        return Promise.resolve({ response: new Response("saved project") });
      };
      try {
        const middleware: MiddlewareFunction = async (_context, next) => {
          middlewareCalls++;
          return await next();
        };
        const handler = createVeryfrontHandler("/tmp/test-project", createRouteMockAdapter(), {
          projectDir: "/tmp/test-project",
          defaultProjectSlug: "snapshot-replay",
          config: {
            ...(scenario.middleware ? { middleware: { custom: [middleware] } } : {}),
            // Exercise the replay guard after request admission for POST too.
            security: { csrf: false },
          },
          allowHostProjectCodeExecution: true,
        });

        const response = await handler(
          new Request("http://localhost/dashboard", { method: scenario.method }),
        );

        assertEquals(response.status, scenario.status, await response.clone().text());
        assertEquals(captures, []);
        assertEquals(renderCalls, scenario.calls);
        assertEquals(middlewareCalls, scenario.middleware ? 1 : 0);
        assertEquals(createSnapshot().requests, 1);
        assertEquals(otelRequests.count(), 1);
        const terminalLogs = logs.entries.filter((entry) =>
          entry.message === "Request rejected because source snapshot changed"
        );
        assertEquals(terminalLogs.length, scenario.stopReason === undefined ? 0 : 1);
        assertEquals(
          logs.entries.some((entry) => entry.message === "Unhandled error in request handler"),
          false,
        );
        if (response.ok) {
          assertEquals(await response.text(), "saved project");
          assertEquals(response.headers.get("retry-after"), null);
        } else {
          assertEquals((await response.json()).status, 503);
          assertEquals(terminalLogs[0]?.level, "warn");
          assertEquals(terminalLogs[0]?.context?.retries, scenario.calls - 1);
          assertEquals(terminalLogs[0]?.context?.reason, scenario.stopReason);
          assertEquals(terminalLogs[0]?.context?.projectMiddlewareStarted, scenario.middleware);
          assertEquals(response.headers.get("retry-after"), scenario.method === "GET" ? "1" : null);
        }
      } finally {
        setApplicationErrorReporter(undefined);
        logs.restore();
        SSRHandler.prototype.handle = originalHandle;
      }
    });
  }

  it("does not retry missing source snapshot capabilities", () => {
    const error = SOURCE_SNAPSHOT_FRESHNESS_UNAVAILABLE.create({
      detail: "Snapshot identity unavailable",
    });
    assertEquals(
      shouldRetrySourceSnapshotFreshness(new Request("http://localhost/"), error, 0, false),
      false,
    );
  });

  it("retains an unmatched OPTIONS admission snapshot through middleware dispatch", async () => {
    let sourceVersion = 1;
    const adapter = createRouteMockAdapter();
    const fs = adapter.fs as typeof adapter.fs & {
      getSourceSnapshotIdentity: () => string;
      getSourceSnapshotVersion: () => number;
    };
    fs.getSourceSnapshotIdentity = () => "branch:unmatched-options:main";
    fs.getSourceSnapshotVersion = () => sourceVersion;
    const context: HandlerContext = {
      projectDir: testProjectDir("unmatched-options"),
      adapter,
      config: {},
      securityConfig: null,
      projectSlug: "unmatched-options",
      projectId: "project-unmatched-options",
      proxyToken: "proxy-token",
      resolvedEnvironment: "preview",
      requestContext: {
        token: "proxy-token",
        slug: "unmatched-options",
        branch: "main",
        mode: "preview",
      },
      isLocalProject: false,
    };
    const request = new Request("http://localhost/api/late-route", { method: "OPTIONS" });
    seedPreviewDocumentSourceSnapshot(context, {
      identity: "branch:unmatched-options:main",
      version: sourceVersion,
    });

    const admission = await prepareOptionsBeforeProjectMiddleware({
      request,
      ctx: context,
      sourceIntegrationPolicy: normalizeSourceIntegrationPolicy(undefined),
      runInFilesystemContext: (operation) => operation(),
      runInRequestProjectEnv: (operation) => operation(),
    });

    assertEquals(admission, "not-applicable");
    sourceVersion++;

    const runtime = new ProjectMiddlewareRuntime({ loadMiddleware: () => Promise.resolve([]) });
    await assertRejects(
      () =>
        runtime.execute({
          request,
          handlerContext: context,
          isSharedProxy: false,
          next: () => Promise.resolve(new Response("late route")),
        }),
      Error,
      "changed after request configuration was derived",
    );
  });

  it("does not replay project middleware after a downstream snapshot failure", async () => {
    const otelRequests = captureOtelHttpRequestCount();
    let middlewareCalls = 0;
    const middleware: MiddlewareFunction = async (_context, next) => {
      middlewareCalls++;
      await next();
      throw SOURCE_SNAPSHOT_FRESHNESS_UNAVAILABLE.create({
        detail: "The source changed after project middleware dispatched the route.",
      });
    };
    const handler = createVeryfrontHandler("/tmp/test-project", createMockAdapter(), {
      projectDir: "/tmp/test-project",
      config: {
        middleware: {
          custom: [middleware],
        },
      } satisfies VeryfrontConfig,
      allowHostProjectCodeExecution: true,
    });

    const response = await handler(new Request("http://localhost/dashboard"));

    assertEquals(response.status, 503);
    assertEquals(middlewareCalls, 1);
    assertEquals(createSnapshot().requests, 1);
    assertEquals(otelRequests.count(), 1);
  });

  it("keeps CORS preflight ahead of application auth admission", async () => {
    let middlewareCalls = 0;
    const handler = createVeryfrontHandler("/tmp/test-project", createMockAdapter(), {
      projectDir: "/tmp/test-project",
      config: {
        security: {
          auth: {
            trustedProxy: {
              trustedPeers: ["127.0.0.1"],
              headers: { subject: "x-auth-subject" },
            },
          },
        },
        middleware: {
          custom: [
            () => {
              middlewareCalls++;
              return new Response("middleware must not run", { status: 401 });
            },
          ],
        },
      } as any,
      allowHostProjectCodeExecution: true,
    });

    const response = await handler(
      new Request("http://localhost/dashboard", {
        method: "OPTIONS",
        headers: {
          origin: "https://client.example",
          "access-control-request-method": "GET",
        },
      }),
    );

    assertEquals(response.status, 204);
    assertEquals(middlewareCalls, 0);
  });

  it("admits an explicit OPTIONS route before identity-gated project middleware", async () => {
    const projectDir = testProjectDir("options-middleware-auth");
    let middlewareCalls = 0;
    const identityMiddleware: MiddlewareFunction = async (context, next) => {
      middlewareCalls++;
      if (context.identity?.subject !== "user-123") {
        return new Response("middleware unauthorized", { status: 403 });
      }
      return await next();
    };
    const handler = createTrustedOptionsMiddlewareHandler({
      projectDir,
      routePath: "pages/api/protected-options.ts",
      routeSource: 'export function OPTIONS() { return new Response("route options"); }',
      middleware: identityMiddleware,
    });

    const response = await handler(withTrustedPeer(
      new Request("http://localhost/api/protected-options", {
        method: "OPTIONS",
        headers: { "x-auth-subject": "user-123" },
      }),
    ));

    assertEquals(response.status, 200);
    assertEquals(await response.text(), "route options");
    assertEquals(middlewareCalls, 1);
  });

  it("keeps automatic OPTIONS public before identity-gated project middleware", async () => {
    const projectDir = testProjectDir("options-middleware-fallback");
    let middlewareCalls = 0;
    const identityGate: MiddlewareFunction = () => {
      middlewareCalls++;
      return new Response("middleware unauthorized", { status: 403 });
    };
    const handler = createTrustedOptionsMiddlewareHandler({
      projectDir,
      routePath: "pages/api/protected-get-only.ts",
      routeSource: 'export function GET() { return new Response("get"); }',
      middleware: identityGate,
    });

    const response = await handler(
      new Request("http://localhost/api/protected-get-only", { method: "OPTIONS" }),
    );

    assertEquals(response.status, 204);
    assertEquals(middlewareCalls, 0);
  });

  it("keeps authenticated automatic preflight ahead of project middleware", async () => {
    const projectDir = testProjectDir("options-authenticated-preflight");
    let middlewareCalls = 0;
    const middleware: MiddlewareFunction = () => {
      middlewareCalls++;
      return new Response("middleware ran", { status: 403 });
    };
    const handler = createTrustedOptionsMiddlewareHandler({
      projectDir,
      routePath: "pages/api/protected-get-only.ts",
      routeSource: 'export function GET() { return new Response("get"); }',
      middleware,
      corsOrigin: "https://client.example",
    });

    const response = await handler(withTrustedPeer(
      new Request("http://localhost/api/protected-get-only", {
        method: "OPTIONS",
        headers: {
          origin: "https://client.example",
          "access-control-request-method": "GET",
          "x-auth-subject": "user-123",
        },
      }),
    ));

    assertEquals(response.status, 204);
    assertEquals(response.headers.get("access-control-allow-origin"), "https://client.example");
    assertEquals(middlewareCalls, 0);
  });

  it("short-circuits rejected explicit OPTIONS auth before project middleware", async () => {
    const projectDir = testProjectDir("options-middleware-rejection");
    let middlewareCalls = 0;
    const middleware: MiddlewareFunction = () => {
      middlewareCalls++;
      return new Response("middleware ran", { status: 418 });
    };
    const handler = createTrustedOptionsMiddlewareHandler({
      projectDir,
      routePath: "pages/api/protected-options.ts",
      routeSource: 'export function OPTIONS() { return new Response("must not run"); }',
      middleware,
    });

    const response = await handler(
      new Request("http://localhost/api/protected-options", {
        method: "OPTIONS",
        headers: { "x-auth-subject": "forged-user" },
      }),
    );

    assertEquals(response.status, 401);
    assertEquals(await response.text(), "Unauthorized");
    assertEquals(middlewareCalls, 0);
  });

  it("keeps unauthenticated App-route preflight public before project middleware", async () => {
    const projectDir = testProjectDir("options-app-route-preflight");
    let middlewareCalls = 0;
    const middleware: MiddlewareFunction = () => {
      middlewareCalls++;
      return new Response("middleware ran", { status: 418 });
    };
    const handler = createTrustedOptionsMiddlewareHandler({
      projectDir,
      routePath: "app/webhooks/github/route.ts",
      routeSource: 'export function OPTIONS() { return new Response("must not run"); }',
      middleware,
      corsOrigin: "https://client.example",
    });

    const response = await handler(
      new Request("http://localhost/webhooks/github", {
        method: "OPTIONS",
        headers: {
          origin: "https://client.example",
          "access-control-request-method": "POST",
        },
      }),
    );

    assertEquals(response.status, 204);
    assertEquals(response.headers.get("access-control-allow-origin"), "https://client.example");
    assertEquals(middlewareCalls, 0);
  });

  it("keeps CSP reports ahead of application auth admission", async () => {
    const handler = createVeryfrontHandler("/tmp/test-project", createMockAdapter(), {
      projectDir: "/tmp/test-project",
      config: {
        security: {
          auth: {
            trustedProxy: {
              trustedPeers: ["127.0.0.1"],
              headers: { subject: "x-auth-subject" },
            },
          },
        },
      } as any,
      allowHostProjectCodeExecution: true,
    });

    const response = await handler(
      new Request("http://localhost/_vf/csp-report", { method: "POST" }),
    );

    assertEquals(response.status, 204);
  });

  it("admits authenticated HMR endpoint requests before AuthHandler", async () => {
    const handler = createVeryfrontHandler("/tmp/test-project", createMockAdapter(), {
      projectDir: "/tmp/test-project",
      config: {
        security: {
          auth: {
            trustedProxy: {
              trustedPeers: ["127.0.0.1"],
              headers: { subject: "x-auth-subject" },
            },
          },
        },
      } as any,
      allowHostProjectCodeExecution: true,
    });

    const response = await handler(withTrustedPeer(
      new Request("http://localhost/_ws", {
        headers: { "x-auth-subject": "user-123" },
      }),
    ));

    assertEquals(response.status, 200);
    assertEquals((await response.json()).message, "HMR WebSocket endpoint - connect via WebSocket");
  });

  it("short-circuits OIDC auth route terminal responses before project middleware", async () => {
    const otelRequests = captureOtelHttpRequestCount();
    let middlewareCalls = 0;
    const handler = createVeryfrontHandler("/tmp/test-project", createMockAdapter(), {
      projectDir: "/tmp/test-project",
      config: {
        security: {
          auth: {
            oidc: {
              issuerEnvVar: "OIDC_ISSUER",
              clientIdEnvVar: "OIDC_CLIENT_ID",
              clientSecretEnvVar: "OIDC_CLIENT_SECRET",
              sessionSecretEnvVar: "OIDC_SESSION_SECRET",
              scopes: ["openid"],
            },
          },
        },
        middleware: {
          custom: [
            () => {
              middlewareCalls++;
              return new Response("project middleware ran", { status: 418 });
            },
          ],
        },
      } as any,
      allowHostProjectCodeExecution: true,
    });

    for (
      const path of [
        "/_veryfront/auth/login",
        "/_veryfront/auth/callback?state=bad&code=bad",
        "/_veryfront/auth/logout",
      ]
    ) {
      const method = path.includes("logout") ? "POST" : "GET";
      const response = await handler(new Request(`http://localhost${path}`, { method }));
      assertEquals(response.status, 500);
      assertEquals(await response.text(), "Authentication unavailable");
    }

    assertEquals(middlewareCalls, 0);
    assertEquals(createSnapshot().requests, 3);
    assertEquals(otelRequests.count(), 3);
  });

  it("counts terminal application auth and normal requests without counting monitoring fast paths", async () => {
    const otelRequests = captureOtelHttpRequestCount();
    let middlewareCalls = 0;
    const handler = createVeryfrontHandler("/tmp/test-project", createMockAdapter(), {
      projectDir: "/tmp/test-project",
      config: {
        security: {
          auth: {
            trustedProxy: {
              trustedPeers: ["127.0.0.1"],
              headers: { subject: "x-auth-subject" },
            },
          },
        },
        middleware: {
          custom: [
            () => {
              middlewareCalls++;
              return new Response("ok");
            },
          ],
        },
      } satisfies VeryfrontConfig,
      allowHostProjectCodeExecution: true,
    });

    const terminal = await handler(new Request("http://localhost/dashboard"));
    const normal = await handler(withTrustedPeer(
      new Request("http://localhost/dashboard", {
        headers: { "x-auth-subject": "user-123" },
      }),
    ));
    const monitoring = await handler(new Request("http://localhost/healthz"));

    assertEquals(terminal.status, 401);
    assertEquals(normal.status, 200);
    assertEquals(monitoring.status, 200);
    assertEquals(middlewareCalls, 1);
    assertEquals(createSnapshot().requests, 2);
    assertEquals(otelRequests.count(), 2);
  });

  it("isolates concurrent shared-runtime OIDC admission under each project environment", async () => {
    const hostEnvNames = [
      "VERYFRONT_TRUST_FORWARDED_HEADERS",
      "VERYFRONT_API_BASE_URL",
      "APP_URL",
      "OIDC_ISSUER",
      "OIDC_CLIENT_ID",
      "OIDC_CLIENT_SECRET",
      "OIDC_SESSION_SECRET",
    ] as const;
    const originalHostEnv = new Map(hostEnvNames.map((name) => [name, Deno.env.get(name)]));
    Deno.env.set("VERYFRONT_TRUST_FORWARDED_HEADERS", "1");
    Deno.env.set("VERYFRONT_API_BASE_URL", "https://api.example.test/api");
    Deno.env.delete("APP_URL");
    Deno.env.set("OIDC_ISSUER", "https://wrong-host.example.test");
    Deno.env.set("OIDC_CLIENT_ID", "wrong-host-client");
    Deno.env.set("OIDC_CLIENT_SECRET", "wrong-host-client-secret");
    Deno.env.set("OIDC_SESSION_SECRET", "wrong-host-session-secret-value");

    const alpha = await createMockOidcProvider({
      issuer: "https://alpha-idp.example.test",
      clientId: "alpha-client",
      clientSecret: "alpha-client-secret",
    });
    const beta = await createMockOidcProvider({
      issuer: "https://beta-idp.example.test",
      clientId: "beta-client",
      clientSecret: "beta-client-secret",
    });
    const environments = {
      alpha: {
        APP_URL: "https://alpha-app.example.test",
        OIDC_ISSUER: alpha.urls.issuer,
        OIDC_CLIENT_ID: "alpha-client",
        OIDC_CLIENT_SECRET: "alpha-client-secret",
        OIDC_SESSION_SECRET: "a".repeat(32),
      },
      beta: {
        APP_URL: "https://beta-app.example.test",
        OIDC_ISSUER: beta.urls.issuer,
        OIDC_CLIENT_ID: "beta-client",
        OIDC_CLIENT_SECRET: "beta-client-secret",
        OIDC_SESSION_SECRET: "b".repeat(32),
      },
      gamma: {
        APP_URL: "https://gamma-app.example.test",
        OIDC_ISSUER: alpha.urls.issuer,
        OIDC_CLIENT_ID: "alpha-client",
        OIDC_CLIENT_SECRET: "alpha-client-secret",
      },
    } as const;
    const handler = createVeryfrontHandler("/tmp/test-project", createHostedOidcAdapter(), {
      projectDir: "/tmp/test-project",
      config: { fs: { veryfront: { proxyMode: true } } } as any,
    });

    const login = (tenant: keyof typeof environments) =>
      handler(
        new Request(`https://${tenant}-app.example.test/_veryfront/auth/login`, {
          headers: {
            "x-project-slug": `${tenant}-project`,
            "x-project-id": `project-${tenant}`,
            "x-token": `project-token-${tenant}`,
            "x-environment-id": `environment-${tenant}`,
            "x-environment-name": "Preview",
            "x-environment": "preview",
          },
        }),
      );

    try {
      const [alphaResponse, betaResponse, missingKeyResponse] = await withMockFetch(
        (input, init) => {
          const url = new URL(String(input));
          if (url.origin === "https://api.example.test") {
            const tenant = url.pathname.includes("alpha-project")
              ? "alpha"
              : url.pathname.includes("beta-project")
              ? "beta"
              : "gamma";
            return Promise.resolve(Response.json({
              data: Object.entries(environments[tenant]).map(([key, value]) => ({ key, value })),
            }));
          }
          if (url.origin === new URL(alpha.urls.issuer).origin) return alpha.fetch(input, init);
          return beta.fetch(input, init);
        },
        async () => {
          const concurrent = await Promise.all([login("alpha"), login("beta")]);
          return [...concurrent, await login("gamma")] as const;
        },
      );

      assertEquals(alphaResponse.status, 302);
      assertEquals(betaResponse.status, 302);
      assertEquals(
        new URL(alphaResponse.headers.get("location") ?? "").origin,
        new URL(alpha.urls.authorization).origin,
      );
      assertEquals(
        new URL(betaResponse.headers.get("location") ?? "").origin,
        new URL(beta.urls.authorization).origin,
      );
      assertEquals(alpha.getCallCounts().discovery, 1);
      assertEquals(beta.getCallCounts().discovery, 1);
      assertEquals(missingKeyResponse.status, 500);
      assertEquals(
        alpha.getCallCounts().discovery,
        1,
        "a missing project key must not fall through to the host session secret",
      );
    } finally {
      for (const name of hostEnvNames) {
        const original = originalHostEnv.get(name);
        if (original === undefined) Deno.env.delete(name);
        else Deno.env.set(name, original);
      }
    }
  });

  it("completes OIDC callbacks with session_state, mixed JWKS, and large group claims", async () => {
    const provider = await createMockOidcProvider({
      issuer: "https://keycloak-idp.example.test",
      clientId: "keycloak-client",
      clientSecret: "keycloak-client-secret",
      now: Math.floor(Date.now() / 1_000),
    });
    provider.addPublishedJwksKeyForTesting({
      kty: "oct",
      kid: "encryption-key",
      use: "enc",
      k: "dW5yZWxhdGVk",
    });
    const handler = createVeryfrontHandler(
      "/tmp/test-project",
      createMockAdapter({
        APP_URL: "https://app.example.test",
        OIDC_ISSUER: provider.urls.issuer,
        OIDC_CLIENT_ID: "keycloak-client",
        OIDC_CLIENT_SECRET: "keycloak-client-secret",
        OIDC_SESSION_SECRET: "k".repeat(32),
      }),
      {
        projectDir: "/tmp/test-project",
        config: {
          security: {
            auth: {
              oidc: {
                issuerEnvVar: "OIDC_ISSUER",
                clientIdEnvVar: "OIDC_CLIENT_ID",
                clientSecretEnvVar: "OIDC_CLIENT_SECRET",
                sessionSecretEnvVar: "OIDC_SESSION_SECRET",
                scopes: ["openid", "profile", "email", "groups"],
              },
            },
          },
        } as any,
        allowHostProjectCodeExecution: true,
      },
    );

    const login = await provider.run(() =>
      handler(new Request("https://app.example.test/_veryfront/auth/login"))
    );
    const callbackUrl = provider.authorize(requireHeader(login, "location"), {
      callbackParams: { session_state: "keycloak-session-state.123" },
      claims: {
        email: "user@example.test",
        name: "Keycloak User",
        groups: Array.from(
          { length: 80 },
          (_, index) => `entra-group-${String(index).padStart(3, "0")}-00000000`,
        ),
      },
    });

    const callback = await provider.run(() =>
      handler(
        new Request(callbackUrl, {
          headers: { cookie: cookiePair(login) },
        }),
      )
    );

    assertEquals(login.status, 302);
    assertEquals(callback.status, 303);
    assertEquals(requireHeader(callback, "set-cookie").includes("__Host-vf_session="), true);
  });

  it("keeps monitoring bypass ahead of application auth admission", async () => {
    let middlewareCalls = 0;
    const handler = createVeryfrontHandler("/tmp/test-project", createMockAdapter(), {
      projectDir: "/tmp/test-project",
      config: {
        security: {
          auth: {
            trustedProxy: {
              trustedPeers: ["127.0.0.1"],
              headers: { subject: "x-auth-subject" },
            },
          },
        },
        middleware: {
          custom: [
            () => {
              middlewareCalls++;
              return new Response("project middleware ran", { status: 418 });
            },
          ],
        },
      } as any,
    });

    const response = await handler(new Request("http://localhost/healthz"));

    assertEquals(response.status, 200);
    assertEquals(middlewareCalls, 0);

    const preflight = await handler(
      new Request("http://localhost/healthz", {
        method: "OPTIONS",
        headers: {
          origin: "https://client.example",
          "access-control-request-method": "GET",
        },
      }),
    );

    assertEquals(preflight.status, 204);
    assertEquals(middlewareCalls, 0);
  });

  it("admits authenticated requests on the gated monitoring fast path", async () => {
    const handler = createVeryfrontHandler("/tmp/test-project", createMockAdapter(), {
      projectDir: "/tmp/test-project",
      config: {
        security: {
          auth: {
            trustedProxy: {
              trustedPeers: ["127.0.0.1"],
              headers: { subject: "x-auth-subject" },
            },
          },
        },
      } satisfies VeryfrontConfig,
    });
    const request = new Request("http://localhost/_health", {
      headers: { "x-auth-subject": "monitor-user" },
    });
    recordRequestPeerFromTransport(request, {
      runtime: "deno",
      transport: "tcp",
      hostname: "127.0.0.1",
    });

    const response = await handler(request);

    assertEquals(response.status, 200);
  });

  it("applies the configured CORS policy to monitoring auth failures", async () => {
    const allowedOrigin = "https://client.example";
    const handler = createVeryfrontHandler("/tmp/test-project", createMockAdapter(), {
      projectDir: "/tmp/test-project",
      config: {
        security: {
          cors: { origin: [allowedOrigin], credentials: true },
          auth: {
            trustedProxy: {
              trustedPeers: ["127.0.0.1"],
              headers: { subject: "x-auth-subject" },
            },
          },
        },
      } satisfies VeryfrontConfig,
    });
    const request = new Request("http://localhost/_health", {
      headers: { origin: allowedOrigin },
    });
    recordRequestPeerFromTransport(request, {
      runtime: "deno",
      transport: "tcp",
      hostname: "127.0.0.1",
    });

    const response = await handler(request);

    assertEquals(response.status, 401);
    assertEquals(response.headers.get("Access-Control-Allow-Origin"), allowedOrigin);
    assertEquals(response.headers.get("Access-Control-Allow-Credentials"), "true");
    assertEquals(response.headers.get("Vary"), "Origin");
  });

  it("uses the trusted forwarded origin for OIDC on the monitoring fast path", async () => {
    Deno.env.set("VERYFRONT_TRUST_FORWARDED_HEADERS", "1");
    const provider = await createMockOidcProvider({
      issuer: "https://monitoring-idp.example.test",
      clientId: "monitoring-client",
      clientSecret: "monitoring-client-secret",
      now: Math.floor(Date.now() / 1_000),
    });
    const clientId = "monitoring-client";
    const sessionSecret = "monitoring-session-secret-value-32";
    const handler = createVeryfrontHandler(
      "/tmp/test-project",
      createMockAdapter({
        APP_URL: "https://app.example.test",
        OIDC_ISSUER: provider.urls.issuer,
        OIDC_CLIENT_ID: clientId,
        OIDC_CLIENT_SECRET: "monitoring-client-secret",
        OIDC_SESSION_SECRET: sessionSecret,
      }),
      {
        projectDir: "/tmp/test-project",
        config: {
          security: {
            auth: {
              oidc: {
                issuerEnvVar: "OIDC_ISSUER",
                clientIdEnvVar: "OIDC_CLIENT_ID",
                clientSecretEnvVar: "OIDC_CLIENT_SECRET",
                sessionSecretEnvVar: "OIDC_SESSION_SECRET",
                scopes: ["openid"],
              },
            },
          },
        } satisfies VeryfrontConfig,
        allowHostProjectCodeExecution: true,
      },
    );
    const forwardedHeaders = {
      "x-forwarded-host": "app.example.test",
      "x-forwarded-proto": "https",
    };
    const login = await provider.run(() =>
      handler(
        new Request("http://runtime.internal/_veryfront/auth/login", {
          headers: forwardedHeaders,
        }),
      )
    );
    const publicCallback = new URL(provider.authorize(requireHeader(login, "location")));
    const callback = await provider.run(() =>
      handler(
        new Request(`http://runtime.internal${publicCallback.pathname}${publicCallback.search}`, {
          headers: {
            ...forwardedHeaders,
            cookie: cookiePair(login),
          },
        }),
      )
    );
    const applicationSession = requireHeader(callback, "set-cookie").match(
      /__Host-vf_session=[^;,]+/,
    )?.[0];

    const response = await handler(
      new Request("http://runtime.internal/_health", {
        headers: {
          ...forwardedHeaders,
          cookie: applicationSession ?? "missing-session",
        },
      }),
    );

    assertEquals(login.status, 302);
    assertEquals(callback.status, 303);
    assertEquals(response.status, 200);
  });

  it("keeps signed control-plane verification separate from application OIDC sessions", async () => {
    const issuer = "https://issuer.example.test";
    const clientId = "control-plane-separation-client";
    const sessionSecret = "control-plane-separation-session-secret";
    const envValues: Record<string, string> = {
      APP_URL: "https://app.example.test",
      OIDC_ISSUER: issuer,
      OIDC_CLIENT_ID: clientId,
      OIDC_CLIENT_SECRET: "control-plane-separation-client-secret",
      OIDC_SESSION_SECRET: sessionSecret,
    };
    const authEnvNames = new Set([
      "APP_URL",
      "OIDC_ISSUER",
      "OIDC_CLIENT_ID",
      "OIDC_CLIENT_SECRET",
      "OIDC_SESSION_SECRET",
    ]);
    const authEnvReads: string[] = [];
    let providerCalls = 0;
    const baseAdapter = createMockAdapter();
    const adapter = {
      ...baseAdapter,
      env: {
        ...baseAdapter.env,
        get(name: string) {
          if (authEnvNames.has(name)) authEnvReads.push(name);
          return envValues[name];
        },
      },
    } as RuntimeAdapter;
    const handler = createVeryfrontHandler("/tmp/test-project", adapter, {
      projectDir: "/tmp/test-project",
      config: {
        security: {
          auth: {
            oidc: {
              issuerEnvVar: "OIDC_ISSUER",
              clientIdEnvVar: "OIDC_CLIENT_ID",
              clientSecretEnvVar: "OIDC_CLIENT_SECRET",
              sessionSecretEnvVar: "OIDC_SESSION_SECRET",
              scopes: ["openid"],
            },
          },
        },
      } as any,
      allowHostProjectCodeExecution: true,
    });
    const now = Math.floor(Date.now() / 1_000);
    const setCookie = await createSessionCookie({
      secret: sessionSecret,
      payload: {
        v: 1,
        issuer,
        subject: "application-user",
        claims: { sub: "application-user", aud: clientId },
      },
      maxAgeSeconds: 300,
      now,
    });
    const applicationSession = setCookie.slice(0, setCookie.indexOf(";"));

    const response = await withMockFetch(
      () => {
        providerCalls += 1;
        return Promise.reject(new Error("provider traffic is forbidden for control-plane calls"));
      },
      () =>
        handler(
          new Request("https://app.example.test/api/control-plane/runs/run_1/stream", {
            method: "POST",
            headers: {
              cookie: applicationSession,
              "x-veryfront-control-plane-jws": "malformed.signature.value",
            },
          }),
        ),
    );

    assertEquals(response.status, 400);
    assertEquals(authEnvReads, []);
    assertEquals(providerCalls, 0);
  });

  it("does not emit security guidance for the safe development defaults", async () => {
    const projectDir = await Deno.makeTempDir();
    const adapter = new DenoAdapter();
    const { lines, restore } = captureConsoleOutput();
    const originalVeryfrontEnv = Deno.env.get("VERYFRONT_ENV");
    Deno.env.set("VERYFRONT_ENV", "development");

    try {
      const handler = createVeryfrontHandler(projectDir, adapter, {
        projectDir,
        config: {} as any,
      });
      await handler.ready;
      await handler(new Request("http://localhost/healthz"));
    } finally {
      restore();
      if (originalVeryfrontEnv === undefined) Deno.env.delete("VERYFRONT_ENV");
      else Deno.env.set("VERYFRONT_ENV", originalVeryfrontEnv);
      HMRHandler.shutdown();
      await Deno.remove(projectDir, { recursive: true });
    }

    const securityGuidance = lines.filter((line) =>
      line.includes("CSRF protection is not configured") ||
      line.includes("security.csrf is set to false")
    );
    assertEquals(securityGuidance.length, 0);
  });

  it("keeps explicit security warnings visible for standalone production", async () => {
    const projectDir = await Deno.makeTempDir();
    const adapter = new DenoAdapter();
    const { lines, restore } = captureConsoleOutput();
    const originalVeryfrontEnv = Deno.env.get("VERYFRONT_ENV");
    Deno.env.set("VERYFRONT_ENV", "development");

    try {
      const handler = createVeryfrontHandler(projectDir, adapter, {
        projectDir,
        config: {
          security: { csrf: false },
        } as any,
        defaultEnvironment: "production",
      });
      await handler.ready;
      await handler(new Request("http://localhost/healthz"));
    } finally {
      restore();
      if (originalVeryfrontEnv === undefined) Deno.env.delete("VERYFRONT_ENV");
      else Deno.env.set("VERYFRONT_ENV", originalVeryfrontEnv);
      HMRHandler.shutdown();
      await Deno.remove(projectDir, { recursive: true });
    }

    assertEquals(
      lines.some((line) => line.includes("security.csrf is set to false")),
      true,
    );
  });

  it("returns 502 when x-token is missing in proxy mode", async () => {
    const handler = createProxyModeHandler();

    const response = await handler(
      new Request("http://localhost/page", {
        headers: { "x-project-slug": "my-project" },
      }),
    );

    assertEquals(response.status, 502);
    assertEquals(response.headers.get("Content-Type"), "application/json");
    assertEquals(await response.json(), {
      error: "Missing authentication context",
      detail: "x-token header is required in proxy mode",
    });
  });

  it("keeps shared-runtime automatic OPTIONS ahead of project middleware", async () => {
    const projectDir = testProjectDir("shared-options-fallback");
    const adapter = createRouteMockAdapter();
    adapter.fs.files.set(
      `${projectDir}/veryfront.config.ts`,
      "export default {};",
    );
    const fs = adapter.fs as typeof adapter.fs & {
      isVeryfrontAdapter: () => boolean;
      getUnderlyingAdapter: () => typeof adapter.fs;
      isMultiProjectMode: () => boolean;
      isContextualMode: () => boolean;
      runWithContext: <T>(
        slug: string,
        token: string,
        operation: () => Promise<T>,
        projectId?: string,
        options?: { branch?: string | null },
      ) => Promise<T>;
      sourceSnapshotFreshnessOptionsVersion: 1;
      ensureSourceSnapshotFresh: () => Promise<void>;
      getSourceSnapshotIdentity: () => string;
      getSourceSnapshotVersion: () => number;
    };
    fs.isVeryfrontAdapter = () => true;
    fs.getUnderlyingAdapter = () => fs;
    fs.isMultiProjectMode = () => true;
    fs.isContextualMode = () => true;
    fs.runWithContext = (slug, token, operation, projectId, options) =>
      runWithRequestContext({ projectSlug: slug, token, projectId, ...options }, operation);
    fs.sourceSnapshotFreshnessOptionsVersion = 1;
    fs.ensureSourceSnapshotFresh = () => Promise.resolve();
    fs.getSourceSnapshotIdentity = () => "branch:shared-options:main";
    fs.getSourceSnapshotVersion = () => 1;
    const handler = createVeryfrontHandler(projectDir, adapter, {
      projectDir,
      config: { fs: { veryfront: { proxyMode: true } } } as any,
    });
    Deno.env.set("VERYFRONT_TRUST_FORWARDED_HEADERS", "1");

    const response = await handler(
      new Request("http://runtime.internal/api/private", {
        method: "OPTIONS",
        headers: {
          "x-project-slug": "shared-options",
          "x-project-id": "project-shared-options",
          "x-token": "proxy-token",
          "x-environment": "preview",
          "x-forwarded-host": "shared-options.preview.veryfront.com",
          "x-forwarded-proto": "https",
        },
      }),
    );

    assertEquals(response.status, 204);
  });

  it("allows proxy context only behind the operator-trusted topology", async () => {
    const handler = createProxyModeHandler();
    const isolationCalls = { check: 0, start: 0, complete: 0 };
    injectIsolationDepsForTests({
      checkRequest: () => {
        isolationCalls.check += 1;
        return { allowed: true };
      },
      startRequest: () => {
        isolationCalls.start += 1;
      },
      completeRequest: () => {
        isolationCalls.complete += 1;
      },
    });
    Deno.env.set("VERYFRONT_TRUST_FORWARDED_HEADERS", "1");

    try {
      const response = await handler(
        new Request("http://localhost/page", {
          headers: {
            "x-project-slug": "my-project",
            "x-token": "proxy-token",
            "x-forwarded-host": "my-project.production.veryfront.com",
            "x-release-id": "rel_123",
          },
        }),
      );

      assertEquals(response.status === 502, false);
      const body = await response.text();
      assertEquals(body.includes("proxy context headers require a trusted upstream proxy"), false);
      assertEquals(
        body.includes("Untrusted proxy context"),
        false,
        "an operator-trusted topology must not be rejected by the proxy guard",
      );
      assertEquals(
        isolationCalls.check,
        1,
        "a trusted proxy request must reach the isolation-gated pipeline",
      );
      assertEquals(
        isolationCalls.start,
        1,
        "admission must start the request rather than short-circuit at the proxy guard",
      );
      // Reaching isolation proves admission into the project runtime pipeline.
      // Do not assert the later config error shape here: hosted-config tests
      // install evaluator hooks in the parallel unit suite, and this test only
      // owns the proxy-admission boundary.
    } finally {
      Deno.env.delete("VERYFRONT_TRUST_FORWARDED_HEADERS");
    }
  });

  it("binds the trusted project identity to the request project env overlay", async () => {
    const observed: Array<TrustedProjectEnvIdentity | undefined> = [];
    injectIsolationDepsForTests({
      checkRequest: () => ({ allowed: true }),
      startRequest: () => {},
      completeRequest: () => {},
    });
    const projectDir = "/tmp/trusted-identity-project";
    const adapter = createRouteMockAdapter();
    adapter.fs.files.set(`${projectDir}/veryfront.config.ts`, "export default {};");
    const fs = adapter.fs as typeof adapter.fs & {
      isVeryfrontAdapter: () => boolean;
      getUnderlyingAdapter: () => typeof adapter.fs;
      isMultiProjectMode: () => boolean;
      isContextualMode: () => boolean;
      runWithContext: <T>(
        slug: string,
        token: string,
        operation: () => Promise<T>,
        projectId?: string,
        options?: { branch?: string | null },
      ) => Promise<T>;
      sourceSnapshotFreshnessOptionsVersion: 1;
      ensureSourceSnapshotFresh: () => Promise<void>;
      getSourceSnapshotIdentity: () => string;
      getSourceSnapshotVersion: () => number;
    };
    fs.isVeryfrontAdapter = () => true;
    fs.getUnderlyingAdapter = () => fs;
    fs.isMultiProjectMode = () => true;
    fs.isContextualMode = () => true;
    fs.runWithContext = (slug, token, operation, projectId, options) =>
      runWithRequestContext({ projectSlug: slug, token, projectId, ...options }, operation);
    fs.sourceSnapshotFreshnessOptionsVersion = 1;
    fs.ensureSourceSnapshotFresh = () => Promise.resolve();
    fs.getSourceSnapshotIdentity = () => "branch:trusted-identity:main";
    fs.getSourceSnapshotVersion = () => 1;
    const handler = createVeryfrontHandler(projectDir, adapter, {
      projectDir,
      config: { fs: { veryfront: { proxyMode: true } } } as any,
      allowHostProjectCodeExecution: true,
    });
    // Project middleware dispatch is the first project-owned step inside the
    // request env overlay, so it observes what project code observes.
    const originalExecute = ProjectMiddlewareRuntime.prototype.execute;
    Object.defineProperty(projectMiddlewareRuntime, "execute", {
      configurable: true,
      value: function (context: Parameters<typeof originalExecute>[0]) {
        observed.push(getTrustedProjectEnvIdentity());
        return originalExecute.call(projectMiddlewareRuntime, context);
      },
    });
    Deno.env.set("VERYFRONT_TRUST_FORWARDED_HEADERS", "1");
    Deno.env.set("VERYFRONT_API_BASE_URL", "https://api.example.test/api");

    try {
      const response = await withMockFetch(
        (() => Promise.resolve(Response.json({ data: [] }))) as typeof fetch,
        () =>
          handler(
            new Request("http://localhost/page", {
              headers: {
                "x-project-slug": "my-project",
                "x-project-id": "project-123",
                "x-environment-id": "environment-456",
                "x-environment-name": "Preview",
                "x-environment": "preview",
                "x-token": "proxy-token",
                "x-forwarded-host": "my-project.preview.veryfront.com",
              },
            }),
          ),
      );

      assertEquals(
        response.status,
        404,
        "the request must reach project route execution rather than fail admission",
      );
    } finally {
      Reflect.deleteProperty(projectMiddlewareRuntime, "execute");
      Deno.env.delete("VERYFRONT_TRUST_FORWARDED_HEADERS");
      Deno.env.delete("VERYFRONT_API_BASE_URL");
    }

    assertEquals(
      observed,
      [{
        projectId: "project-123",
        projectSlug: "my-project",
        environmentId: "environment-456",
      }],
      "project code must run under the runtime-owned identity that scopes metric quotas",
    );
  });

  it("returns 502 when trust-sensitive proxy context headers are present but untrusted", async () => {
    const handler = createProxyModeHandler();

    const response = await handler(
      new Request("http://localhost/page", {
        headers: {
          "x-project-slug": "my-project",
          "x-token": "spoofed-token",
          "x-project-path": "/attacker/chosen/path",
        },
      }),
    );

    assertEquals(response.status, 502);
    assertEquals(response.headers.get("Content-Type"), "application/json");
    assertEquals(await response.json(), {
      error: "Untrusted proxy context",
      detail: "proxy mode requires an operator-trusted upstream proxy",
    });
  });

  it("rejects websocket query identity before HMR", async () => {
    const handler = createProxyModeHandler();

    const response = await handler(
      new Request(
        "http://localhost/_ws?x-environment=preview&x-project-slug=test-project",
      ),
    );

    assertEquals(response.status, 502);
    assertEquals(await response.json(), {
      error: "Missing project context",
      detail: "x-project-slug header is required in proxy mode",
    });
  });

  it("delivers live reload through the preview proxy bridge", async () => {
    Deno.env.set("VERYFRONT_TRUST_FORWARDED_HEADERS", "1");
    const transport = new DenoAdapter();
    const adapter = createRouteMockAdapter();
    const projectDir = testProjectDir("bridge");
    adapter.fs.files.set(join(projectDir, "veryfront.config.ts"), "export default {};");
    const handler = createVeryfrontHandler(projectDir, { ...adapter, server: transport.server }, {
      projectDir,
      config: { fs: { veryfront: { proxyMode: true } } } as VeryfrontConfig,
      defaultEnvironment: "production",
      allowHostProjectCodeExecution: true,
    });
    let port = 0;
    const server = await transport.serve(handler, {
      hostname: "127.0.0.1",
      port: 0,
      onListen: (address) => {
        port = address.port;
      },
    });
    try {
      const host = "demo.example.test";
      const url = new URL(`https://${host}/_ws?x-environment=production`);
      const bridge = buildRendererBridgeRequest(new Request(url), url, {
        host,
        parsedDomain: parseProjectDomain(host),
        projectSlug: "demo",
        projectId: "demo-id",
        token: "test-token",
        contentSourceId: "demo-source",
        environment: "preview",
        isLocalProject: false,
      }, `http://127.0.0.1:${port}`);
      const socket = connectUpstreamWebSocket(bridge.url, bridge.headers);
      const frames = Promise.withResolvers<string[]>();
      const types: string[] = [];
      const timer = setTimeout(() => frames.reject(new Error("Missing reload frame")), 5000);
      try {
        socket.onerror = () => frames.reject(new Error("Bridge connection failed"));
        socket.onmessage = ({ data }) => {
          types.push(JSON.parse(String(data)).type);
          if (types.length === 1) broadcastUpdate(["page.md"], { projectSlug: "demo" });
          else frames.resolve(types);
        };
        assertEquals(await frames.promise, ["connected", "reload"]);
      } finally {
        clearTimeout(timer);
        socket.close();
      }
    } finally {
      HMRHandler.shutdown();
      await server.stop();
      await handler.close();
    }
  });

  it("keeps the native HMR upgrade request connected", async () => {
    const adapter = new DenoAdapter();
    const projectDir = Deno.cwd();
    const handler = createVeryfrontHandler(projectDir, adapter, {
      projectDir,
      config: {} as any,
      defaultProjectSlug: "test-project",
      defaultEnvironment: "preview",
      localProjects: { "test-project": projectDir },
    });
    await handler.ready;

    let port = 0;
    const server = await adapter.serve(handler, {
      hostname: "127.0.0.1",
      port: 0,
      onListen: (address) => {
        port = address.port;
      },
    });
    assertEquals(port > 0, true);
    const socket = new WebSocket(
      `ws://127.0.0.1:${port}/_ws?x-environment=preview&x-project-slug=test-project`,
    );

    try {
      const message = await new Promise<string>((resolve, reject) => {
        const timeout = setTimeout(
          () => reject(new Error("Timed out waiting for the HMR connected message")),
          2_000,
        );

        socket.addEventListener("message", (event) => {
          clearTimeout(timeout);
          resolve(String(event.data));
        }, { once: true });
        socket.addEventListener("close", (event) => {
          clearTimeout(timeout);
          reject(
            new Error(
              `HMR socket closed before the connected message (code=${event.code}, clean=${event.wasClean})`,
            ),
          );
        }, { once: true });
        socket.addEventListener("error", () => {
          clearTimeout(timeout);
          reject(new Error("HMR socket failed before the connected message"));
        }, { once: true });
      });

      assertEquals(JSON.parse(message), { type: "connected" });
    } finally {
      socket.close();
      HMRHandler.shutdown();
      await server.stop();
    }
  });

  it("preserves loopback peer provenance when dispatching cloned dev-dashboard requests", async () => {
    const adapter = new DenoAdapter();
    const projectDir = Deno.cwd();
    const handler = createVeryfrontHandler(projectDir, adapter, {
      projectDir,
      config: {} as any,
      defaultProjectSlug: "test-project",
      defaultEnvironment: "preview",
      localProjects: { "test-project": projectDir },
    });
    await handler.ready;

    let port = 0;
    const server = await adapter.serve(handler, {
      hostname: "127.0.0.1",
      port: 0,
      onListen: (address) => {
        port = address.port;
      },
    });

    try {
      const response = await fetch(`http://127.0.0.1:${port}/_dev/api/agents`, {
        headers: { host: `localhost:${port}` },
      });
      const body = await response.text();

      assertEquals(response.status, 200, body);
      assertEquals(body.includes("Dashboard access requires"), false);
    } finally {
      await server.stop();
    }
  });

  it("applies the proxy header guard to lightweight module requests", async () => {
    const handler = createProxyModeHandler();

    const response = await handler(
      new Request("http://localhost/_veryfront/hydration-runtime.js", {
        headers: { "x-release-id": "rel_123" },
      }),
    );

    assertEquals(response.status, 502);
    assertEquals(await response.json(), {
      error: "Missing project context",
      detail: "x-project-slug header is required in proxy mode",
    });
  });

  it("rejects tokenless module identity before env loading even behind a trusted edge", async () => {
    Deno.env.set("VERYFRONT_TRUST_FORWARDED_HEADERS", "1");
    const originalHostToken = Deno.env.get("VERYFRONT_API_TOKEN");
    Deno.env.set("VERYFRONT_API_TOKEN", "host-token-must-not-authorize-request");
    const originalFetch = globalThis.fetch;
    let apiCalls = 0;
    globalThis.fetch = ((..._args: Parameters<typeof fetch>) => {
      apiCalls += 1;
      return Promise.reject(new Error("project environment fetch must not run"));
    }) as typeof fetch;

    try {
      const handler = createProxyModeHandler();
      const response = await handler(
        new Request("http://internal.proxy/_vf_modules/components/App.js", {
          headers: {
            "x-project-slug": "attacker-project",
            "x-project-id": "attacker-project-id",
            "x-environment-id": "attacker-environment-id",
            "x-environment": "preview",
          },
        }),
      );

      assertEquals(response.status, 502);
      assertEquals(await response.json(), {
        error: "Missing authentication context",
        detail: "x-token header is required in proxy mode",
      });
      assertEquals(apiCalls, 0);
    } finally {
      globalThis.fetch = originalFetch;
      if (originalHostToken === undefined) Deno.env.delete("VERYFRONT_API_TOKEN");
      else Deno.env.set("VERYFRONT_API_TOKEN", originalHostToken);
    }
  });
});
