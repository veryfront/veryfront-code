import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertExists, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { buildRouteRegistrySpanAttributes, RouteRegistry } from "./registry.ts";
import type { Handler, HandlerContext, HandlerResult } from "./types.ts";
import {
  CONFIG_NOT_FOUND,
  SOURCE_SNAPSHOT_FRESHNESS_UNAVAILABLE,
} from "#veryfront/errors/error-registry.ts";
import { createSourceSnapshotChangedError } from "#veryfront/errors/source-snapshot-change.ts";
import { __registerLogRecordEmitter, refreshLoggerConfig } from "#veryfront/utils/logger/logger.ts";
import { createClientDisconnectedError } from "#veryfront/platform/compat/http/client-disconnect.ts";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "npm:@opentelemetry/sdk-trace-base@2.12.1";
import {
  _resetShimForTests,
  type Context,
  setGlobalContextAccessor,
  setGlobalTracerProvider,
  type Tracer,
} from "#veryfront/observability/tracing/api-shim.ts";

function makeHandler(
  name: string,
  priority: number,
  result: HandlerResult = { continue: true },
  enabled?: (ctx: HandlerContext) => boolean,
): Handler {
  return {
    metadata: { name, priority, enabled },
    handle: () => Promise.resolve(result),
  };
}

function makeCtx(): HandlerContext {
  return {
    projectDir: "/tmp/test",
    adapter: {} as HandlerContext["adapter"],
    securityConfig: null,
  };
}

function makeReq(): Request {
  return new Request("http://localhost/test");
}

describe("routing/registry/RouteRegistry", () => {
  describe("register()", () => {
    it("should register a handler", () => {
      const registry = new RouteRegistry();
      registry.register(makeHandler("test", 100));
      assertEquals(registry.has("test"), true);
    });

    it("should sort handlers by priority after registration", () => {
      const registry = new RouteRegistry();
      registry.register(makeHandler("low", 1000));
      registry.register(makeHandler("high", 100));
      registry.register(makeHandler("medium", 500));

      const names = registry.getHandlers().map((h) => h.metadata.name);
      assertEquals(names, ["high", "medium", "low"]);
    });

    it("should return this for chaining", () => {
      const registry = new RouteRegistry();
      const result = registry.register(makeHandler("test", 100));
      assertEquals(result, registry);
    });
  });

  describe("registerAll()", () => {
    it("should register multiple handlers", () => {
      const registry = new RouteRegistry();
      registry.registerAll([
        makeHandler("a", 100),
        makeHandler("b", 200),
        makeHandler("c", 300),
      ]);
      assertEquals(registry.getHandlers().length, 3);
    });

    it("should sort all handlers by priority", () => {
      const registry = new RouteRegistry();
      registry.registerAll([
        makeHandler("c", 300),
        makeHandler("a", 100),
        makeHandler("b", 200),
      ]);
      const names = registry.getHandlers().map((h) => h.metadata.name);
      assertEquals(names, ["a", "b", "c"]);
    });
  });

  describe("execute()", () => {
    it("reads the current debug state for every request", async () => {
      const previousLogLevel = Deno.env.get("LOG_LEVEL");
      const lines: string[] = [];
      let debug = false;

      Deno.env.set("LOG_LEVEL", "DEBUG");
      refreshLoggerConfig();
      __registerLogRecordEmitter((entry) => lines.push(entry.message));

      try {
        const registry = new RouteRegistry();
        registry.register(makeHandler("pass", 100));

        await registry.execute(makeReq(), { ...makeCtx(), debug });
        assertEquals(lines.some((line) => line.includes("Processing GET /test")), false);

        debug = true;
        await registry.execute(makeReq(), { ...makeCtx(), debug });
        assertEquals(lines.some((line) => line.includes("Processing GET /test")), true);
      } finally {
        __registerLogRecordEmitter(null);
        if (previousLogLevel === undefined) Deno.env.delete("LOG_LEVEL");
        else Deno.env.set("LOG_LEVEL", previousLogLevel);
        refreshLoggerConfig();
      }
    });

    it("adds trusted project identity to the routing span attributes", () => {
      const req = makeReq();
      const url = new URL(req.url);
      const attributes = buildRouteRegistrySpanAttributes(req, url, {
        ...makeCtx(),
        projectSlug: "investment-ops-agent",
        projectId: "proj-123",
        resolvedEnvironment: "production",
        environmentName: "Production",
        releaseId: "rel-123",
      });

      assertEquals(attributes["http.method"], "GET");
      assertEquals(attributes["http.path"], "/test");
      assertEquals(attributes["veryfront.project_slug"], "investment-ops-agent");
      assertEquals(attributes["project.slug"], "investment-ops-agent");
      assertEquals(attributes["veryfront.project_id"], "proj-123");
      assertEquals(attributes["project.id"], "proj-123");
      assertEquals(attributes["veryfront.environment"], "production");
      assertEquals(attributes["veryfront.environment_name"], "Production");
      assertEquals(attributes["release.id"], "rel-123");
    });

    it("tags a production request with the release it serves", () => {
      const req = makeReq();
      const url = new URL(req.url);
      const attributes = buildRouteRegistrySpanAttributes(req, url, {
        ...makeCtx(),
        projectId: "proj-123",
        resolvedEnvironment: "production",
        releaseId: "rel-123",
      });

      assertEquals(attributes["release.id"], "rel-123");
      assertEquals("branch.id" in attributes, false);
      assertEquals("branch.name" in attributes, false);
    });

    it("leaves serving identity off direct-to-pod cancel and resume only", () => {
      const ctx: HandlerContext = {
        ...makeCtx(),
        projectId: "proj-123",
        resolvedEnvironment: "production",
        environmentName: "Production",
        releaseId: "rel-unverified",
      };
      const attributesFor = (method: string, path: string) => {
        const req = new Request(`https://example.com${path}`, { method });
        return buildRouteRegistrySpanAttributes(req, new URL(req.url), ctx);
      };

      const cancel = attributesFor("DELETE", "/api/control-plane/runs/run_1");
      const resume = attributesFor("POST", "/api/control-plane/runs/run_1/resume");
      const stream = attributesFor("POST", "/api/control-plane/runs/run_1/stream");
      const get = attributesFor("GET", "/api/control-plane/runs/run_1");

      for (const attributes of [cancel, resume]) {
        assertEquals(attributes["project.id"], "proj-123");
        assertEquals("release.id" in attributes, false);
        assertEquals("veryfront.environment_name" in attributes, false);
      }
      for (const attributes of [stream, get]) {
        assertEquals(attributes["release.id"], "rel-unverified");
      }
    });

    it("tags a signed default-branch run on a production domain with the branch, not the release", () => {
      const req = makeReq();
      const url = new URL(req.url);
      const attributes = buildRouteRegistrySpanAttributes(req, url, {
        ...makeCtx(),
        projectId: "proj-123",
        resolvedEnvironment: "production",
        releaseId: "rel-123",
        defaultBranchName: "main",
      });

      assertEquals("release.id" in attributes, false);
      assertEquals("branch.id" in attributes, false);
      assertEquals(attributes["branch.name"], "main");
    });

    it("tags a signed preview-branch run with the branch, not a release header", () => {
      const req = makeReq();
      const url = new URL(req.url);
      const attributes = buildRouteRegistrySpanAttributes(req, url, {
        ...makeCtx(),
        projectId: "proj-123",
        resolvedEnvironment: "preview",
        releaseId: "rel-browser-preview-test",
        branchId: "branch-123",
        branchName: "feature/intake",
      });

      assertEquals("release.id" in attributes, false);
      assertEquals(attributes["branch.id"], "branch-123");
      assertEquals(attributes["branch.name"], "feature/intake");
    });

    it("tags an ordinary preview request with the branch its host resolved", () => {
      const req = makeReq();
      const url = new URL(req.url);
      const attributes = buildRouteRegistrySpanAttributes(req, url, {
        ...makeCtx(),
        projectSlug: "intake-demo",
        resolvedEnvironment: "preview",
        releaseId: "rel-browser-preview-test",
        requestContext: { token: "", slug: "intake-demo", branch: "feature", mode: "preview" },
      });

      assertEquals("release.id" in attributes, false);
      assertEquals("branch.id" in attributes, false);
      assertEquals(attributes["branch.name"], "feature");
    });

    it("records the routing span with the trusted project identity", async () => {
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

      try {
        await new RouteRegistry()
          .register(makeHandler("pass", 100))
          .execute(makeReq(), {
            ...makeCtx(),
            projectSlug: "investment-ops-agent",
            projectId: "proj-123",
            resolvedEnvironment: "production",
          });
        await provider.forceFlush();

        const [span] = exporter.getFinishedSpans();
        assertExists(span, "execute() must record a routing span");
        assertEquals(
          span.name,
          "routing.registry.execute",
          "the routing span keeps its documented name",
        );
        assertEquals(
          span.attributes["http.method"],
          "GET",
          "the routing span must carry the request method",
        );
        assertEquals(
          span.attributes["http.path"],
          "/test",
          "the routing span must carry the request path",
        );
        assertEquals(
          span.attributes["veryfront.project_slug"],
          "investment-ops-agent",
          "execute() must hand the trusted project slug to the routing span",
        );
        assertEquals(
          span.attributes["project.slug"],
          "investment-ops-agent",
          "execute() must hand the trusted project slug to the routing span",
        );
        assertEquals(
          span.attributes["veryfront.project_id"],
          "proj-123",
          "execute() must hand the trusted project id to the routing span",
        );
        assertEquals(
          span.attributes["veryfront.environment"],
          "production",
          "execute() must hand the resolved environment to the routing span",
        );
      } finally {
        _resetShimForTests();
        await provider.shutdown();
      }
    });

    it("omits project attributes when no trusted project identity exists", () => {
      const req = makeReq();
      const url = new URL(req.url);
      const attributes = buildRouteRegistrySpanAttributes(req, url, {
        ...makeCtx(),
        resolvedEnvironment: "production",
        releaseId: "rel-123",
        branchId: "branch-123",
      });

      assertEquals(attributes["http.method"], "GET");
      assertEquals(attributes["http.path"], "/test");
      assertEquals("veryfront.project_slug" in attributes, false);
      assertEquals("project.slug" in attributes, false);
      assertEquals("veryfront.project_id" in attributes, false);
      assertEquals("project.id" in attributes, false);
      assertEquals("veryfront.environment" in attributes, false);
      assertEquals("veryfront.environment_name" in attributes, false);
      assertEquals("release.id" in attributes, false);
      assertEquals("branch.id" in attributes, false);
    });

    it("does not emit slug fallbacks as project id attributes", () => {
      const req = makeReq();
      const url = new URL(req.url);
      const attributes = buildRouteRegistrySpanAttributes(req, url, {
        ...makeCtx(),
        projectSlug: "ops-agent",
        enriched: {
          projectSlug: "ops-agent",
          projectId: "ops-agent",
        } as HandlerContext["enriched"],
      });

      assertEquals(attributes["veryfront.project_slug"], "ops-agent");
      assertEquals(attributes["project.slug"], "ops-agent");
      assertEquals("veryfront.project_id" in attributes, false);
      assertEquals("project.id" in attributes, false);
    });

    it("should return response from first matching handler", async () => {
      const registry = new RouteRegistry();
      registry.register(
        makeHandler("responder", 100, {
          response: new Response("ok", { status: 200 }),
        }),
      );

      const result = await registry.execute(makeReq(), makeCtx());
      assertEquals(result?.status, 200);
    });

    it("should skip handlers that return continue: true", async () => {
      const registry = new RouteRegistry();
      registry.register(makeHandler("pass-through", 100, { continue: true }));
      registry.register(
        makeHandler("responder", 200, {
          response: new Response("found", { status: 200 }),
        }),
      );

      const result = await registry.execute(makeReq(), makeCtx());
      assertEquals(result?.status, 200);
      assertEquals(await result?.text(), "found");
    });

    it("should return null when no handler matches", async () => {
      const registry = new RouteRegistry();
      registry.register(makeHandler("pass", 100, { continue: true }));

      const result = await registry.execute(makeReq(), makeCtx());
      assertEquals(result, null);
    });

    it("should stop chain when handler returns continue: false without response", async () => {
      const registry = new RouteRegistry();
      registry.register(makeHandler("stopper", 100, { continue: false }));
      registry.register(
        makeHandler("never-reached", 200, {
          response: new Response("should not see"),
        }),
      );

      const result = await registry.execute(makeReq(), makeCtx());
      assertEquals(result, null);
    });

    it("should skip disabled handlers", async () => {
      const registry = new RouteRegistry();
      registry.register(
        makeHandler(
          "disabled",
          100,
          { response: new Response("disabled") },
          () => false,
        ),
      );
      registry.register(
        makeHandler("enabled", 200, {
          response: new Response("enabled"),
        }),
      );

      const result = await registry.execute(makeReq(), makeCtx());
      assertEquals(await result?.text(), "enabled");
    });

    it("should return RFC 9457 error response when handler throws", async () => {
      const registry = new RouteRegistry();
      const errorHandler: Handler = {
        metadata: { name: "erroring", priority: 100 },
        handle: () => Promise.reject(new Error("handler error")),
      };

      registry.register(errorHandler);
      registry.register(
        makeHandler("fallback", 200, {
          response: new Response("fallback", { status: 200 }),
        }),
      );

      const result = await registry.execute(makeReq(), makeCtx());

      // Should return error response, not continue to fallback handler
      assertEquals(result?.status, 500);
      assertEquals(result?.headers.get("Content-Type"), "application/problem+json");

      const body = await result?.json() as { type?: string; title?: string; category?: string };
      assertEquals(body.type?.includes("unknown-error"), true);
      assertEquals(body.category, "GENERAL");
    });

    it("answers 499 and logs no error when the client disconnected", async () => {
      const levels: string[] = [];
      __registerLogRecordEmitter((entry) => levels.push(entry.level));
      try {
        const registry = new RouteRegistry();
        registry.register({
          metadata: { name: "aborted", priority: 100 },
          handle: () => Promise.reject(createClientDisconnectedError()),
        });

        const result = await registry.execute(makeReq(), makeCtx());

        assertEquals(result?.status, 499);
        assertEquals(levels.includes("error"), false);
      } finally {
        __registerLogRecordEmitter(null);
      }
    });

    it("keeps a look-alike abort error from a handler a 500", async () => {
      const registry = new RouteRegistry();
      registry.register({
        metadata: { name: "look-alike", priority: 100 },
        handle: () => Promise.reject(new DOMException("HTTP client disconnected", "AbortError")),
      });

      const result = await registry.execute(makeReq(), makeCtx());

      assertEquals(result?.status, 500);
    });

    it("should return RFC 9457 response with correct slug for VeryfrontError", async () => {
      const registry = new RouteRegistry();
      const errorHandler: Handler = {
        metadata: { name: "config-error", priority: 100 },
        handle: () => Promise.reject(CONFIG_NOT_FOUND.create({ detail: "Test config error" })),
      };

      registry.register(errorHandler);

      const result = await registry.execute(makeReq(), makeCtx());

      assertEquals(result?.status, 404);
      assertEquals(result?.headers.get("Content-Type"), "application/problem+json");

      const body = await result?.json() as {
        type?: string;
        detail?: string;
        suggestion?: string;
        category?: string;
      };
      assertEquals(body.type?.includes("config-not-found"), true);
      assertEquals(body.category, "CONFIG");
      assertEquals(body.detail, "Test config error");
      assertEquals(body.suggestion?.includes("veryfront.config.ts"), true);
      assertEquals(body.suggestion?.includes("vf init"), false);
    });

    it("propagates snapshot changes only when the caller owns recovery", async () => {
      const error = createSourceSnapshotChangedError("Source changed during rendering");
      const registry = new RouteRegistry();
      registry.register({
        metadata: { name: "changing-source", priority: 100 },
        handle: () => Promise.reject(error),
      });

      const response = await registry.execute(makeReq(), makeCtx());
      assertEquals(response?.status, 503);
      const thrown = await assertRejects(() =>
        registry.execute(makeReq(), makeCtx(), { propagateSourceSnapshotChanges: true })
      );
      assertEquals(thrown, error);
    });

    it("keeps snapshot capability failures as HTTP errors when recovery is enabled", async () => {
      const registry = new RouteRegistry();
      registry.register({
        metadata: { name: "incapable-source", priority: 100 },
        handle: () =>
          Promise.reject(SOURCE_SNAPSHOT_FRESHNESS_UNAVAILABLE.create({
            detail: "The adapter cannot identify its source snapshot",
          })),
      });

      const response = await registry.execute(makeReq(), makeCtx(), {
        propagateSourceSnapshotChanges: true,
      });
      assertEquals(response?.status, 503);
    });

    it("should return null on empty registry", async () => {
      const registry = new RouteRegistry();
      const result = await registry.execute(makeReq(), makeCtx());
      assertEquals(result, null);
    });
  });

  describe("getHandlers()", () => {
    it("should return all registered handlers", () => {
      const registry = new RouteRegistry();
      registry.register(makeHandler("a", 100));
      registry.register(makeHandler("b", 200));
      assertEquals(registry.getHandlers().length, 2);
    });

    it("should return empty array when no handlers registered", () => {
      const registry = new RouteRegistry();
      assertEquals(registry.getHandlers().length, 0);
    });
  });

  describe("clear()", () => {
    it("should remove all handlers", () => {
      const registry = new RouteRegistry();
      registry.register(makeHandler("a", 100));
      registry.register(makeHandler("b", 200));
      registry.clear();
      assertEquals(registry.getHandlers().length, 0);
    });

    it("should return this for chaining", () => {
      const registry = new RouteRegistry();
      const result = registry.clear();
      assertEquals(result, registry);
    });
  });

  describe("remove()", () => {
    it("should remove handler by name", () => {
      const registry = new RouteRegistry();
      registry.register(makeHandler("a", 100));
      registry.register(makeHandler("b", 200));
      registry.remove("a");
      assertEquals(registry.has("a"), false);
      assertEquals(registry.has("b"), true);
    });

    it("should return this for chaining", () => {
      const registry = new RouteRegistry();
      const result = registry.remove("nonexistent");
      assertEquals(result, registry);
    });
  });

  describe("has()", () => {
    it("should return true for existing handler", () => {
      const registry = new RouteRegistry();
      registry.register(makeHandler("test", 100));
      assertEquals(registry.has("test"), true);
    });

    it("should return false for non-existing handler", () => {
      const registry = new RouteRegistry();
      assertEquals(registry.has("nonexistent"), false);
    });
  });

  describe("getStats()", () => {
    it("should return correct statistics", () => {
      const registry = new RouteRegistry();
      registry.register(makeHandler("a", 100));
      registry.register(makeHandler("b", 100));
      registry.register(makeHandler("c", 500));

      const stats = registry.getStats();
      assertEquals(stats.totalHandlers, 3);
      assertEquals(stats.handlerNames, ["a", "b", "c"]);
      assertEquals(stats.handlersByPriority["100"], 2);
      assertEquals(stats.handlersByPriority["500"], 1);
    });

    it("should return empty stats for empty registry", () => {
      const registry = new RouteRegistry();
      const stats = registry.getStats();
      assertEquals(stats.totalHandlers, 0);
      assertEquals(stats.handlerNames, []);
      assertEquals(stats.handlersByPriority, {});
    });
  });
});
