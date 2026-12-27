import { assertEquals, assertStringIncludes } from "#veryfront/testing/assert";
import { describe, it } from "#veryfront/testing/bdd";

describe("proxy main request URL parsing", () => {
  it("parses the incoming request URL once in the router", async () => {
    const source = await Deno.readTextFile(new URL("./main.ts", import.meta.url));
    const requestUrlParses = source.match(/new URL\(req\.url\)/g) ?? [];

    assertEquals(requestUrlParses.length, 1);
  });

  it("rejects an unparseable request URL with 400 instead of an escaping TypeError", async () => {
    const source = await Deno.readTextFile(new URL("./main.ts", import.meta.url));

    // A malformed Host header makes Deno synthesize a req.url that new URL()
    // rejects (e.g. `http:///`). The parse must be guarded and answer 400;
    // an escaping TypeError becomes Deno's own generic 500 with no structured
    // log line and no drain tracking.
    const parseIndex = source.indexOf("url = new URL(req.url);");
    const guardIndex = source.lastIndexOf("try {", parseIndex);
    assertEquals(
      parseIndex >= 0,
      true,
      "the router must parse req.url into a reassignable binding",
    );
    assertEquals(
      guardIndex >= 0 && parseIndex - guardIndex < 80,
      true,
      "the request-URL parse must sit directly inside a try block",
    );
    const catchBlock = source.slice(parseIndex, source.indexOf("if (url.pathname", parseIndex));
    assertStringIncludes(
      catchBlock,
      'jsonErrorResponse(400, { error: "Bad Request" })',
      "an unparseable request URL must produce a 400 response",
    );
    // An absolute-form target with an invalid Host parses fine, so the Host
    // authority must be validated in the same guard — otherwise the
    // host-independent routes (health, stats) serve requests every other
    // route rejects.
    assertStringIncludes(
      catchBlock,
      "resolveProxyRequestHost(req, url);",
      "the Host authority must be validated before any route dispatch",
    );
    // The rejected Host value is untrusted input and must never be logged
    // verbatim (AGENTS.md, secret and internal-detail safety).
    assertStringIncludes(catchBlock, "describeRejectedHostHeader(");
  });

  it("maps a downstream ProxyRequestHostError to 400 in the router backstop", async () => {
    const source = await Deno.readTextFile(new URL("./main.ts", import.meta.url));

    // An absolute-form target with an empty Host header parses as a URL but
    // fails Host validation downstream, so the guard on the parse alone would
    // only move the crash.
    // The router's catch, not the WebSocket upgrade's early completion.
    const catchIndex = source.indexOf(
      "} catch (error) {\n    proxyRequestDrainTracker.complete(requestId);",
    );
    assertEquals(catchIndex >= 0, true);
    // While draining, error responses close their connection too.
    assertStringIncludes(
      source.slice(catchIndex, catchIndex + 300),
      "return drainAdmission.closeIfDraining(req, handleRouterError(req, url, error));",
    );
    const handlerIndex = source.indexOf("function handleRouterError(");
    assertEquals(handlerIndex > catchIndex, true);
    const routerCatch = source.slice(handlerIndex, handlerIndex + 1_200);
    assertStringIncludes(routerCatch, "if (!drainAdmission.isDraining()) throw error;");
    assertStringIncludes(routerCatch, "error instanceof ProxyRequestHostError");
    assertStringIncludes(
      routerCatch,
      'jsonErrorResponse(400, { error: "Bad Request" })',
      "an invalid Host header must produce a 400 response, not an escaping throw",
    );
  });

  it("never logs a rejected Host header verbatim", async () => {
    const source = await Deno.readTextFile(new URL("./main.ts", import.meta.url));

    // A request only reaches the 400 warn branches because its Host failed
    // parsing or validation, so the header value is attacker-chosen (a
    // customer domain, a private hostname, or a secret pasted into the wrong
    // field). Both branches must log a bounded shape description, never the
    // untrusted value itself.
    const verbatimHostLogs = source.match(/host: req\.headers\.get\("host"\) \?\? ""/g) ?? [];
    assertEquals(
      verbatimHostLogs.length,
      0,
      "a rejected Host header must not be written verbatim into proxy logs",
    );
    const describedHostLogs =
      source.match(/host: describeRejectedHostHeader\(req\.headers\.get\("host"\)\)/g) ?? [];
    assertEquals(
      describedHostLogs.length,
      2,
      "both 400 warn branches must log the bounded Host description",
    );
    // The description itself must stay shape-only: missing/empty markers plus
    // a length, so no substring of the client's value can reach the log line.
    const helperIndex = source.indexOf("function describeRejectedHostHeader");
    assertEquals(helperIndex >= 0, true, "the bounded Host description helper must exist");
    const helper = source.slice(helperIndex, source.indexOf("\n}", helperIndex));
    assertStringIncludes(helper, '"<missing>"');
    assertStringIncludes(helper, '"<empty>"');
    assertStringIncludes(helper, "${host.length} chars");
  });

  it("stamps the resolved project id on the proxy root span", async () => {
    const source = await Deno.readTextFile(new URL("./main.ts", import.meta.url));

    // Project trace search matches only `project.id`.
    // The value must come from the proxy's own resolution, never from the
    // client request, or a caller could plant spans in another project's search.
    const resolveIndex = source.indexOf(
      "proxyHandler.processRequest(req, { url, timing: proxyTiming })",
    );
    const stampIndex = source.indexOf("lifecycle.setProjectId(ctx.projectId);");
    assertEquals(resolveIndex >= 0, true);
    // The stamp must directly follow the resolution, before any early return.
    assertEquals(
      source.slice(resolveIndex, stampIndex).split("\n").length <= 3,
      true,
      "project.id must be set from the resolved ctx",
    );
  });

  it("uses an independent request body for every upstream attempt", async () => {
    const source = await Deno.readTextFile(new URL("./main.ts", import.meta.url));

    assertStringIncludes(source, "getReplayableRequestBodies(req, maxRetries)");
    assertStringIncludes(source, "upstreamBodies[attempt] ?? null");

    // Teeing inside the loop would hand every retry a consumed body, so pin the
    // replay array to the scope outside the attempt loop.
    const teeIndex = source.indexOf(
      "const upstreamBodies = getReplayableRequestBodies(req, maxRetries);",
    );
    const retryLoopIndex = source.indexOf(
      "for (let attempt = 0; attempt <= maxRetries; attempt++)",
    );
    assertEquals(teeIndex >= 0, true, "the replay array must be teed from the incoming request");
    assertEquals(retryLoopIndex >= 0, true, "the upstream attempts must run in a retry loop");
    assertEquals(
      teeIndex < retryLoopIndex,
      true,
      "the replay array must be teed once before the retry loop, not per attempt",
    );
  });

  it("drains tracked responses before closing the proxy server", async () => {
    const source = await Deno.readTextFile(new URL("./main.ts", import.meta.url));

    // Readiness is answered before the draining short-circuit so it can fail
    // with 503 while liveness (/_proxy/health) stays a static 200. After the
    // admission grace window (and for new WebSockets and SSE streams, which the
    // admission decides per request) requests get the 503.
    const readyIndex = source.indexOf(
      "if (url.pathname === PROXY_READY_PATH) return createProxyReadinessResponse(shuttingDown);",
    );
    const refuseIndex = source.indexOf(
      "if (shuttingDown && !drainAdmission.admits(req, url.pathname)) {\n    return createProxyDrainingResponse();",
    );
    const trackIndex = source.indexOf("proxyRequestDrainTracker.start(requestId");
    assertEquals(readyIndex >= 0 && refuseIndex > readyIndex && trackIndex > refuseIndex, true);
    // Admitted drain responses close their connection so the gateway reconnects
    // through the Service, which no longer routes to this pod.
    assertStringIncludes(
      source,
      "response = drainAdmission.closeIfDraining(req, response, admittedDuringDrain);\n    return proxyRequestDrainTracker.completeOnResponseEnd(requestId, req, response);",
    );
    // Admission time, not response time, decides whether an SSE response is
    // swapped for the draining response.
    const admittedIndex = source.indexOf(
      "const admittedDuringDrain = drainAdmission.isDraining();",
    );
    assertEquals(admittedIndex > refuseIndex && trackIndex > admittedIndex, true);
    // The signal decides the grace: SIGINT (Ctrl-C) gets none.
    assertStringIncludes(source, "shuttingDown = true;\n  drainAdmission.begin(signal);");
    assertStringIncludes(
      source,
      "proxyRequestDrainTracker.start(requestId, req.method, url.pathname)",
    );
    assertStringIncludes(
      source,
      "proxyRequestDrainTracker.completeOnResponseEnd(requestId, req, response)",
    );

    // The call must carry the configured drain budget: waiting for zero would
    // close the server underneath in-flight responses.
    assertStringIncludes(
      source,
      "await proxyRequestDrainTracker.waitForDrain(\n        drainAdmission.remainingDrainBudgetMs(SHUTDOWN_DRAIN_TIMEOUT_MS),",
      "shutdown must wait for the configured drain budget, not a zero timeout",
    );
    assertStringIncludes(
      source,
      "const DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS = 25_000;",
      "the default drain budget must stay a real waiting window",
    );

    // The grace wait uses the timer captured before extensions load, never the
    // live global setTimeout.
    const graceIndex = source.indexOf("await drainAdmission.waitForWindow();");
    assertEquals(source.includes("setTimeout(resolve, graceMs)"), false);
    const drainIndex = source.indexOf("await proxyRequestDrainTracker.waitForDrain");
    assertEquals(graceIndex >= 0 && drainIndex > graceIndex, true);
    // Operators can discover the setting next to the other shutdown variables.
    assertStringIncludes(source, " * - SHUTDOWN_ADMISSION_GRACE_MS: ");
    const closeIndex = source.indexOf("await closeProxyServerWithin");
    const handlerCloseIndex = source.indexOf('name: "proxy_handler"');
    const shutdownHooksIndex = source.indexOf('name: "extension_owners"');
    const tracingCloseIndex = source.indexOf('name: "telemetry"');
    assertEquals(drainIndex >= 0, true);
    assertEquals(closeIndex > drainIndex, true);
    assertEquals(handlerCloseIndex > closeIndex, true);
    assertEquals(shutdownHooksIndex > handlerCloseIndex, true);
    assertEquals(tracingCloseIndex > shutdownHooksIndex, true);
    assertStringIncludes(source, 'requires: ["proxy_handler"]');
  });

  it("starts acknowledged routing invalidation fan-out and handles signed ingress", async () => {
    const source = await Deno.readTextFile(new URL("./main.ts", import.meta.url));

    assertStringIncludes(source, "startProxyRoutingInvalidationBus");
    assertStringIncludes(source, "serverResolver.invalidate(input.environmentId);");
    assertStringIncludes(
      source,
      "return proxyHandler.invalidateAndConfirmRoutingLookup(input);",
    );
    assertStringIncludes(source, "handleProxyRoutingInvalidationRequest");
    assertStringIncludes(source, "if (isProduction() && !routingInvalidationBus)");
    // Each production guard must fail closed. Pinning the `throw` alongside the
    // message keeps a downgrade to a warning from passing as a guard.
    assertStringIncludes(
      source,
      'throw new Error("VERYFRONT_PROXY_EXPECTED_REPLICAS must be a positive integer in production");',
      "a missing replica count must fail startup closed in production",
    );
    assertStringIncludes(
      source,
      'throw new Error(\n    "VERYFRONT_PROXY_ROUTING_INVALIDATION_SECRET must contain at least 32 bytes in production",\n  );',
      "a short integrity secret must fail startup closed in production",
    );
    assertStringIncludes(
      source,
      "if (isProduction() && !routingInvalidationBus) {\n  throw new Error(",
      "a missing invalidation bus must fail startup closed in production",
    );
    assertStringIncludes(source, "integritySecret: routingInvalidationSecret");

    const drainIndex = source.indexOf("await proxyRequestDrainTracker.waitForDrain");
    const busCloseIndex = source.indexOf('name: "routing_invalidation_bus"');
    const serverCloseIndex = source.indexOf("await closeProxyServerWithin");
    assertEquals(drainIndex >= 0, true);
    assertEquals(busCloseIndex > drainIndex, true);
    assertEquals(serverCloseIndex > busCloseIndex, true);
  });
});

describe("proxy client abort propagation", () => {
  it("checks cancellation before resolution and again after retry backoff", async () => {
    const source = await Deno.readTextFile(new URL("./main.ts", import.meta.url));
    const loop = source.slice(
      source.indexOf("for (let attempt = 0;"),
      source.indexOf("// All retries exhausted"),
    );
    assertStringIncludes(
      loop.slice(0, loop.indexOf("const dedicatedServerUrl")),
      "req.signal.throwIfAborted();",
    );
    assertStringIncludes(
      loop.slice(loop.indexOf("proxy.retry_delay"), loop.indexOf("const abortController")),
      "req.signal.throwIfAborted();",
    );
    assertStringIncludes(
      loop,
      "await waitForUpstreamRetryDelay(VERYFRONT_SERVER_RETRY_DELAY_MS, req.signal)",
    );
    const catchBlock = loop.slice(loop.indexOf("} catch (error)"));
    assertEquals(
      catchBlock.indexOf("if (req.signal.aborted)") <
        catchBlock.indexOf('error.name === "AbortError"'),
      true,
    );
    assertStringIncludes(catchBlock, "if (req.signal.aborted) throw error;");
  });

  it("preserves cancellation in the API forward path", async () => {
    const source = await Deno.readTextFile(new URL("./main.ts", import.meta.url));
    const forward = source.slice(
      source.indexOf("async function handleApiProxy"),
      source.indexOf("// Create server"),
    );
    assertStringIncludes(forward, "signal: req.signal,");
  });

  it("answers an unavailable proxy service token with 503 before the missing-token 401", async () => {
    const source = await Deno.readTextFile(new URL("./main.ts", import.meta.url));
    const forward = source.slice(
      source.indexOf("async function handleApiProxy"),
      source.indexOf("// Create server"),
    );
    const unavailable = forward.indexOf("if (serviceTokenUnavailable)");
    assertEquals(unavailable > 0, true);
    assertStringIncludes(
      forward.slice(unavailable, forward.indexOf("if (!token)")),
      "jsonErrorResponse(503,",
    );
  });
});

describe("proxy cancellation responses", () => {
  it("classifies renderer cancellation as client closed before reporting failures", async () => {
    const source = await Deno.readTextFile(new URL("./main.ts", import.meta.url));
    const handler = source.slice(
      source.indexOf("function forwardToServer"),
      source.indexOf("async function handleStats"),
    );
    const outerCatch = handler.slice(handler.lastIndexOf("} catch (error)"));
    assertStringIncludes(outerCatch, "if (req.signal.aborted)");
    assertStringIncludes(outerCatch, "if (req.signal.aborted) throw error;");
    assertEquals(
      outerCatch.indexOf("if (req.signal.aborted)") <
        outerCatch.indexOf("captureApplicationError("),
      true,
    );
  });

  it("classifies API cancellation as client closed before reporting gateway errors", async () => {
    const source = await Deno.readTextFile(new URL("./main.ts", import.meta.url));
    const handler = source.slice(source.indexOf("async function handleApiProxy"));
    const catchBlock = handler.slice(
      handler.indexOf("} catch (error)"),
      handler.indexOf("// Real error logged above"),
    );
    assertStringIncludes(catchBlock, "createClientClosedRequestResponse()");
    assertEquals(
      catchBlock.indexOf("if (req.signal.aborted)") <
        catchBlock.indexOf('proxyLogger.error("API proxy error"'),
      true,
    );
  });
});

describe("proxy main refused run dispatch", () => {
  it("answers a refused run dispatch as not started before the generic 502", async () => {
    const source = await Deno.readTextFile(new URL("./main.ts", import.meta.url));
    const exhausted = source.indexOf("// All retries exhausted or non-retryable error");
    const refused = source.indexOf(
      "if (isRefusedRunDispatch(req, url.pathname, attemptErrors))",
      exhausted,
    );
    const notStarted = source.indexOf(
      "return withProxyTiming(createUpstreamNotStartedResponse(dedicatedServerRefused));",
      refused,
    );
    const generic = source.indexOf(
      "return withProxyTiming(createUpstreamFailureResponse(lastError));",
      exhausted,
    );

    assertEquals(
      exhausted >= 0 && refused > exhausted,
      true,
      "the refused check must follow the retry loop",
    );
    assertEquals(
      notStarted > refused && notStarted < generic,
      true,
      "it must answer before the generic 502",
    );
  });
});

describe("proxy main upstream failure logging", () => {
  it("logs the cause of every upstream fetch failure it answers or retries", async () => {
    const source = await Deno.readTextFile(new URL("./main.ts", import.meta.url));
    const exhausted = source.indexOf("// All retries exhausted or non-retryable error");
    const generic502 = source.indexOf(
      "`${UPSTREAM_FAILURE_STATUS} ${req.method} ${url.pathname}`,",
      exhausted,
    );
    assertEquals(exhausted > 0 && generic502 > exhausted, true);
    assertEquals(
      source.slice(generic502, generic502 + 200).includes(
        "...describeUpstreamErrorCause(lastError)",
      ),
      true,
    );
    // The not-started 503 and both retry warnings carry the cause too.
    assertEquals(source.split("...describeUpstreamErrorCause(").length - 1 >= 4, true);
  });
});
