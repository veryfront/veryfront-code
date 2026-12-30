import "#veryfront/schemas/_test-setup.ts";
import { it } from "#veryfront/testing/bdd.ts";
import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { AsyncLocalStorageContextManager } from "npm:@opentelemetry/context-async-hooks@2.12.1";
import { context as otelContext, trace } from "npm:@opentelemetry/api@1.9.1";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "npm:@opentelemetry/sdk-trace-base@2.12.1";
import {
  getGlobalTracerProvider,
  installGlobalTelemetryAPI,
} from "#veryfront/observability/tracing/api-shim.ts";
import { register, tryResolve, unregister } from "#veryfront/extensions/contracts.ts";
import { NodeTelemetryProviderName } from "#veryfront/extensions/observability/index.ts";
import type { HostedHostToolPolicy } from "./chat-runtime-tool-assembly.ts";
import { createDetachedRunTracker } from "../service/detached-run-tracker.ts";
import { createHostedRunControlHandler } from "../service/run-control-handler.ts";
import { createHostedServiceAuth } from "../service/auth.ts";
import { createNodeVeryfrontCloudAgentServiceRuntimeOptions } from "./cloud-agent-chat-execution.ts";
import { createNodeVeryfrontCloudAgentServiceContext } from "./cloud-agent-config.ts";
import {
  isMissingOpenTelemetryNodeTelemetryProviderError,
  resolveNodeVeryfrontCloudAgentServiceOptions,
} from "./cloud-agent-provider-bootstrap.ts";

Deno.test("OpenTelemetry bootstrap distinguishes an absent extension from transitive failures", () => {
  const expectedSource =
    "/app/node_modules/veryfront/esm/extensions/ext-observability-opentelemetry/src/index.ts";
  const missingExtension = Object.assign(
    new Error(
      `Unable to load ${expectedSource}\n  Caused by:\n    The system cannot find the path specified. (os error 3)`,
    ),
    { code: "ERR_MODULE_NOT_FOUND" },
  );
  const missingTransitiveFile = Object.assign(
    new Error(
      "Unable to load /app/node_modules/@veryfront/ext-observability-opentelemetry/esm/src/helper.ts\n" +
        "  Caused by:\n    No such file or directory (os error 2)",
    ),
    { code: "ERR_MODULE_NOT_FOUND" },
  );
  const missingPackage = Object.assign(
    new Error(
      "Cannot find package '@veryfront/ext-observability-opentelemetry' imported from " +
        "'file:///app/node_modules/veryfront/esm/src/agent/hosted/cloud-agent-provider-bootstrap.js'",
    ),
    { code: "ERR_MODULE_NOT_FOUND" },
  );

  assertEquals(isMissingOpenTelemetryNodeTelemetryProviderError(missingExtension), true);
  assertEquals(isMissingOpenTelemetryNodeTelemetryProviderError(missingPackage), true);
  assertEquals(isMissingOpenTelemetryNodeTelemetryProviderError(missingTransitiveFile), false);
});

async function hostedContext(enabled: boolean) {
  const options = await resolveNodeVeryfrontCloudAgentServiceOptions({
    serviceName: "agent",
    env: {
      VERYFRONT_API_URL: "https://api.example.test",
      OTEL_TRACES_ENABLED: String(enabled),
      OTEL_SERVICE_NAME: "agent-staging",
    },
    createBashTool: () => Promise.resolve({ tools: {} }),
  });
  return createNodeVeryfrontCloudAgentServiceContext(options);
}

Deno.test("hosted routes preserve an installed framework tracer", async () => {
  const installation = installGlobalTelemetryAPI({ tracerProvider: getGlobalTracerProvider() });
  try {
    const context = await hostedContext(true);
    assertEquals(context.options.nodeTracingAPI, undefined);
    assertEquals(createNodeVeryfrontCloudAgentServiceRuntimeOptions(context).trace, context.trace);
  } finally {
    installation.dispose();
  }
});

Deno.test("hosted routes preserve custom telemetry providers without a Node API", async () => {
  const previous = tryResolve(NodeTelemetryProviderName);
  const custom = { initialize: () => Promise.resolve(true) };
  unregister(NodeTelemetryProviderName);
  try {
    register(NodeTelemetryProviderName, custom);
    const context = await hostedContext(true);
    assertEquals(context.options.nodeTracingAPI, undefined);
    assert(tryResolve(NodeTelemetryProviderName) === custom);
  } finally {
    unregister(NodeTelemetryProviderName);
    if (previous) register(NodeTelemetryProviderName, previous);
  }
});

Deno.test("standalone hosted run denials use Node telemetry when the server shim is absent", async () => {
  // Capture the no-op host before runtime construction can attach the Node bridge.
  const hostTracerProvider = getGlobalTracerProvider();
  const exporter = new InMemorySpanExporter();
  const provider = new BasicTracerProvider({
    spanProcessors: [new SimpleSpanProcessor(exporter)],
  });
  assertEquals(trace.setGlobalTracerProvider(provider), true);
  otelContext.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  try {
    for (const enabled of [true, false]) {
      const context = await hostedContext(enabled);
      const runtime = createNodeVeryfrontCloudAgentServiceRuntimeOptions(context);
      const installation = installGlobalTelemetryAPI({ tracerProvider: hostTracerProvider });
      try {
        assert(runtime.trace);
        await runtime.trace("host.owned", () => Promise.resolve());
        assertEquals(exporter.getFinishedSpans(), []);
      } finally {
        installation.dispose();
      }
      const auth = createHostedServiceAuth({
        getConfig: () => ({ VERYFRONT_API_URL: "https://api.example.test" }),
        trace: runtime.trace,
      });
      const handle = createHostedRunControlHandler({
        tracker: createDetachedRunTracker(),
        authenticateRequest: () => Promise.resolve({ authToken: "invalid", userId: "user" }),
        verifyRunCancellationToken: auth.verifyRunCancellationToken,
        verifyRunResumeToken: auth.verifyRunResumeToken,
        trace: runtime.trace,
        setActiveSpanAttributes: runtime.setActiveSpanAttributes,
      });
      const traceContext = context.trace(
        "chat.createRuntime",
        context.infrastructure.getTraceContext,
      );
      for (const operation of ["cancel", "resume"] as const) {
        const request = new Request("https://agent.example.test/api/runs/run", {
          method: operation === "cancel" ? "DELETE" : "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        });
        assertEquals((await handle({ request, runId: "run" }, operation)).status, 403);
      }
      await provider.forceFlush();
      const spans = exporter.getFinishedSpans();
      assertEquals(
        spans.map((span) => span.instrumentationScope.name + "/" + span.name),
        enabled
          ? [
            "agent-staging/chat.createRuntime",
            "agent-staging/auth.verifyRunCancellationToken",
            "agent-staging/handler.durableChatRunCancel",
            "agent-staging/auth.verifyRunResumeToken",
            "agent-staging/handler.durableChatRunResume",
          ]
          : [],
      );
      if (enabled) {
        assert(spans[0]);
        assertEquals(traceContext.traceId, spans[0].spanContext().traceId);
        for (const index of [2, 4]) {
          const handler = spans[index];
          const verifier = spans[index - 1];
          assert(handler && verifier);
          assertEquals(handler.attributes["run.id"], "run");
          assertEquals(verifier.parentSpanContext?.spanId, handler.spanContext().spanId);
        }
      } else {
        assertEquals(traceContext, {});
      }
      exporter.reset();
      // Each configuration represents a fresh host without a framework provider.
      installGlobalTelemetryAPI({}).dispose();
    }
  } finally {
    installGlobalTelemetryAPI({}).dispose();
    otelContext.disable();
    trace.disable();
    await provider.shutdown();
  }
});

function resolveWithStartupTools(optionalEagerToolsByScope: unknown) {
  return resolveNodeVeryfrontCloudAgentServiceOptions({
    serviceName: "agent",
    env: { OTEL_TRACES_ENABLED: "false" },
    createBashTool: () => Promise.resolve({ tools: {} }),
    hostToolPolicy: {
      allow: [],
      optionalEagerToolsByScope:
        optionalEagerToolsByScope as HostedHostToolPolicy["optionalEagerToolsByScope"],
    },
  });
}

it("service startup rejects malformed chat scopes before a chat selects them", async () => {
  for (const invalid of [[], null, { acount: ["read"] }, "project"]) {
    await assertRejects(
      () => resolveWithStartupTools(invalid),
      Error,
      "hostToolPolicy.optionalEagerToolsByScope",
    );
  }
});

it("service startup names the invalid scoped tool list", async () => {
  for (const scope of ["account", "project"]) {
    await assertRejects(
      () => resolveWithStartupTools({ [scope]: Array(17).fill("read") }),
      Error,
      `hostToolPolicy.optionalEagerToolsByScope.${scope} must contain at most 16`,
    );
  }
});

it("service startup snapshots both scoped lists without reading accessors", async () => {
  const account = ["read_account"];
  const project = ["read_project"];
  const options = await resolveWithStartupTools({ account, project });
  account.push("other");
  project.length = 0;
  assertEquals(options.hostToolPolicy?.optionalEagerToolsByScope, {
    account: ["read_account"],
    project: ["read_project"],
  });
  let reads = 0;
  await assertRejects(
    () =>
      resolveWithStartupTools({
        get account() {
          reads++;
          return [];
        },
      }),
    Error,
    "hostToolPolicy.optionalEagerToolsByScope.account",
  );
  assertEquals(reads, 0);
});

it("service startup validates and snapshots broad tool loading with or without scoped tools", async () => {
  const resolve = (hostToolPolicy: HostedHostToolPolicy) =>
    resolveNodeVeryfrontCloudAgentServiceOptions({
      serviceName: "agent",
      env: { OTEL_TRACES_ENABLED: "false" },
      createBashTool: () => Promise.resolve({ tools: {} }),
      hostToolPolicy,
    });
  for (const scopes of [undefined, { account: ["read"] }]) {
    const policy = {
      allow: ["read"],
      optionalEagerToolsByScope: scopes,
      broadToolLoading: "proxy",
    } satisfies HostedHostToolPolicy;
    const options = await resolve(policy);
    Reflect.set(policy, "broadToolLoading", "deferred");
    assertEquals(options.hostToolPolicy?.broadToolLoading, "proxy");
  }
  for (const value of ["eager", null, false]) {
    const policy = Object.defineProperty({ allow: [] }, "broadToolLoading", { value });
    await assertRejects(() => resolve(policy), Error, "hostToolPolicy.broadToolLoading");
  }
  const accessor = Object.defineProperty({ allow: [] }, "broadToolLoading", {
    get() {
      throw new Error("unexpected getter");
    },
  });
  await assertRejects(() => resolve(accessor), Error, "hostToolPolicy.broadToolLoading");
});
