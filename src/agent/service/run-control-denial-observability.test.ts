import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { createHostedServiceAuth } from "./auth.ts";
import { createHostedAgentServiceRouteSet } from "./routes.ts";
import { createDetachedRunTracker } from "./detached-run-tracker.ts";
import type { AgUiResumeValue } from "../ag-ui/tool-shared.ts";
import type { TokenPayload } from "#veryfront/extensions/auth/index.ts";
// The errors the default `ext-auth-jwt` provider throws, from the version it pins.
import { errors as joseErrors } from "npm:jose@5.9.6";
import apiRunCancellationContract from "../../../tests/fixtures/contracts/api-run-cancellation-jwt-payload.json" with {
  type: "json",
};

// veryfront-issue-inbox#1340 item 4: a refused cancel or resume must leave a
// span and a log line naming the class of refusal, and never the token.
const TOKEN = "header.payload.signature-that-must-not-be-logged";
const FUTURE_EXP = 4_000_000_000;
const runId = apiRunCancellationContract.projectScoped.payload.runId;
const serverId = apiRunCancellationContract.projectScoped.payload.serviceAccountId;
const projectClaims = { ...apiRunCancellationContract.projectScoped.payload, exp: FUTURE_EXP };

type Logged = { message: string; metadata?: Record<string, unknown> };

function observedAuth(
  verify: () => Promise<Record<string, unknown>>,
  publicKey: string | undefined = "test-public-key",
) {
  const spans: string[] = [];
  const logs: Logged[] = [];
  const record = (message: string, metadata?: Record<string, unknown>) =>
    logs.push({ message, metadata });
  const auth = createHostedServiceAuth({
    getConfig: () => ({
      VERYFRONT_API_URL: "https://api.example.test",
      OAUTH_PUBLIC_KEY: publicKey,
      SERVICE_ACCOUNT_VERYFRONT_SERVER_ID: serverId,
    }),
    authProvider: { verifyWithPublicKey: async () => await verify() as TokenPayload },
    logger: { debug: record, error: record },
    trace: async (name, operation) => {
      spans.push(name);
      return await operation();
    },
  });
  return { auth, spans, logs };
}

function deniedReasons(logs: Logged[]): unknown[] {
  return logs.map((entry) => entry.metadata?.reason);
}

function assertTokenNotLogged(logs: Logged[]) {
  assertEquals(JSON.stringify(logs).includes(TOKEN), false, "the token reached a log line");
}

describe("run control denial observability", () => {
  for (const verify of ["verifyRunCancellationToken", "verifyRunResumeToken"] as const) {
    it(`logs ${verify} denials at the hosted agent's default info level`, async () => {
      const logs: Logged[] = [];
      const logger = {
        info: (message: string, metadata?: Record<string, unknown>) =>
          logs.push({ message, metadata }),
        debug: () => {},
      };
      const auth = createHostedServiceAuth({
        getConfig: () => ({ VERYFRONT_API_URL: "https://api.example.test", OAUTH_PUBLIC_KEY: "" }),
        logger,
      });
      assertEquals(await auth[verify]({ token: TOKEN, runId }), false);
      assertEquals(deniedReasons(logs), ["config"]);
      assertTokenNotLogged(logs);
    });
  }

  const cases: Array<[string, () => Promise<Record<string, unknown>>, string]> = [
    [
      "a bad signature",
      () => Promise.reject(new joseErrors.JWSSignatureVerificationFailed()),
      "signature",
    ],
    [
      "an expired token",
      () =>
        Promise.reject(
          new joseErrors.JWTExpired('"exp" claim timestamp check failed', { exp: 1 }, "exp"),
        ),
      "expired",
    ],
    [
      "a future nbf",
      () =>
        Promise.reject(
          new joseErrors.JWTClaimValidationFailed(
            '"nbf" claim timestamp check failed',
            { nbf: FUTURE_EXP },
            "nbf",
          ),
        ),
      "claims",
    ],
    [
      "a malformed token",
      () => Promise.reject(new joseErrors.JWSInvalid("Invalid Compact JWS")),
      "malformed",
    ],
    ["an expired exp claim", () => Promise.resolve({ ...projectClaims, exp: 1 }), "expired"],
    [
      "another run",
      () => Promise.resolve({ ...projectClaims, runId: "other-run" }),
      "run_mismatch",
    ],
    [
      "a wrong audience",
      () => Promise.resolve({ ...projectClaims, aud: "someone-else" }),
      "binding",
    ],
    ["the wrong scope", () => Promise.resolve({ ...projectClaims, scope: ["write"] }), "scope"],
    ["a non-numeric exp", () => Promise.resolve({ ...projectClaims, exp: "soon" }), "malformed"],
    [
      "a claim behind an accessor",
      () =>
        Promise.resolve(
          Object.defineProperty({ ...projectClaims }, "scope", { get: () => ["projects:read"] }),
        ),
      "malformed",
    ],
  ];

  for (const [label, verify, reason] of cases) {
    it(`traces and logs a cancellation refused for ${label}`, async () => {
      const { auth, spans, logs } = observedAuth(verify);

      assertEquals(await auth.verifyRunCancellationToken({ token: TOKEN, runId }), false);

      assertEquals(spans, ["auth.verifyRunCancellationToken"]);
      assertEquals(deniedReasons(logs), [reason]);
      assertEquals(logs[0]?.metadata?.operation, "cancel");
      assertTokenNotLogged(logs);
    });
  }

  const resumeCases: Array<[string, Record<string, unknown>, string]> = [
    ["another run", { ...projectClaims, runId: "other-run" }, "run_mismatch"],
    ["a wrong audience", { ...projectClaims, aud: "someone-else" }, "binding"],
    // The cancellation scope is not the resume scope.
    ["the cancellation scope", projectClaims, "scope"],
  ];

  for (const [label, claims, reason] of resumeCases) {
    it(`traces and logs a resume refused for ${label}`, async () => {
      const { auth, spans, logs } = observedAuth(() => Promise.resolve(claims));

      assertEquals(await auth.verifyRunResumeToken({ token: TOKEN, runId }), false);

      assertEquals(spans, ["auth.verifyRunResumeToken"]);
      assertEquals(deniedReasons(logs), [reason]);
      assertEquals(logs[0]?.metadata?.operation, "resume");
      assertTokenNotLogged(logs);
    });
  }

  it("logs a missing public key on the run check as config", async () => {
    const { auth, logs } = observedAuth(() => Promise.resolve(projectClaims), "");

    assertEquals(await auth.verifyRunCancellationToken({ token: TOKEN, runId }), false);

    assertEquals(deniedReasons(logs), ["config"]);
  });

  it("logs a missing server identity as config on both operations", async () => {
    const resumeClaims = {
      ...projectClaims,
      scope: [
        "projects:read",
        "files:read",
        "pages:read",
        "components:read",
        "cache:read",
        "cache:write",
        "conversations:read",
        "conversations:write",
        "runs:read",
      ],
    };
    const refusedReasons = async (
      verify: "verifyRunCancellationToken" | "verifyRunResumeToken",
      claims: Record<string, unknown>,
      withServerId: boolean,
    ) => {
      const logs: Logged[] = [];
      const auth = createHostedServiceAuth({
        getConfig: () => ({
          VERYFRONT_API_URL: "https://api.example.test",
          OAUTH_PUBLIC_KEY: "test-public-key",
          ...(withServerId ? { SERVICE_ACCOUNT_VERYFRONT_SERVER_ID: serverId } : {}),
        }),
        authProvider: { verifyWithPublicKey: async () => await claims as TokenPayload },
        logger: { debug: (message, metadata) => logs.push({ message, metadata }) },
      });
      const accepted = await auth[verify]({ token: TOKEN, runId });
      return { accepted, reasons: deniedReasons(logs) };
    };

    // The same claims pass once the server identity is configured.
    assertEquals(await refusedReasons("verifyRunCancellationToken", projectClaims, true), {
      accepted: true,
      reasons: [],
    });
    assertEquals(await refusedReasons("verifyRunResumeToken", resumeClaims, true), {
      accepted: true,
      reasons: [],
    });
    assertEquals(await refusedReasons("verifyRunCancellationToken", projectClaims, false), {
      accepted: false,
      reasons: ["config"],
    });
    assertEquals(await refusedReasons("verifyRunResumeToken", resumeClaims, false), {
      accepted: false,
      reasons: ["config"],
    });
  });

  it("logs a provider that fails to load as config at request authentication", async () => {
    const logs: Logged[] = [];
    const auth = createHostedServiceAuth({
      getConfig: () => ({
        VERYFRONT_API_URL: "https://api.example.test",
        OAUTH_PUBLIC_KEY: "test-public-key",
      }),
      // A provider whose resolution rejects, like a default extension that fails to import.
      authProvider: {
        then: (_resolve: unknown, reject: (error: Error) => void) =>
          reject(new Error("provider failed to load")),
      } as never,
      logger: { debug: (message, metadata) => logs.push({ message, metadata }) },
    });

    const refused = await auth.authenticateRequest(
      new Request(`https://agent.example.test/api/runs/${runId}`, {
        headers: { cookie: `authToken=${TOKEN}` },
      }),
    );

    assertEquals(refused instanceof Response ? refused.status : "authenticated", 401);
    assertEquals(deniedReasons(logs), ["config"]);
    assertTokenNotLogged(logs);
  });

  it("logs a throwing config read as config", async () => {
    const logs: Logged[] = [];
    const auth = createHostedServiceAuth({
      getConfig: () => {
        throw new Error("config unavailable");
      },
      authProvider: { verifyWithPublicKey: () => Promise.reject(new Error("Unexpected verify")) },
      logger: { debug: (message, metadata) => logs.push({ message, metadata }) },
    });

    assertEquals(await auth.verifyRunCancellationToken({ token: TOKEN, runId }), false);

    assertEquals(deniedReasons(logs), ["config"]);
  });

  it("still denies, without throwing, when the logger throws", async () => {
    const auth = createHostedServiceAuth({
      getConfig: () => ({
        VERYFRONT_API_URL: "https://api.example.test",
        OAUTH_PUBLIC_KEY: "test-public-key",
        SERVICE_ACCOUNT_VERYFRONT_SERVER_ID: serverId,
      }),
      authProvider: {
        verifyWithPublicKey: () =>
          Promise.resolve(
            { ...projectClaims, runId: "other-run" } as Record<string, unknown> as TokenPayload,
          ),
      },
      logger: {
        debug: () => {
          throw new Error("logger down");
        },
      },
    });

    assertEquals(await auth.verifyRunCancellationToken({ token: TOKEN, runId }), false);
  });

  it("still refuses request authentication, without throwing, when the logger throws", async () => {
    const auth = createHostedServiceAuth({
      // No public key: the first refusal path that logs.
      getConfig: () => ({ VERYFRONT_API_URL: "https://api.example.test", OAUTH_PUBLIC_KEY: "" }),
      authProvider: { verifyWithPublicKey: () => Promise.reject(new Error("Unexpected verify")) },
      logger: {
        debug: () => {
          throw new Error("logger down");
        },
      },
    });

    const refused = await auth.authenticateRequest(
      new Request(`https://agent.example.test/api/runs/${runId}`, {
        method: "DELETE",
        headers: { cookie: `authToken=${TOKEN}` },
      }),
    );

    assertEquals(refused instanceof Response ? refused.status : "authenticated", 401);
  });

  // A hosted Stop request is authenticated before the run check, so an
  // expired, malformed or badly signed bearer is refused there. That refusal
  // must name its class too.
  const routeCases: Array<
    [string, () => Promise<Record<string, unknown>>, string, string?]
  > = [
    ["a provider error echoing the bearer", () => Promise.reject(new Error(TOKEN)), "verifier"],
    ["no configured public key", () => Promise.resolve(projectClaims), "config", ""],
    [
      "an expired bearer",
      () =>
        Promise.reject(
          new joseErrors.JWTExpired('"exp" claim timestamp check failed', { exp: 1 }, "exp"),
        ),
      "expired",
    ],
    [
      "a badly signed bearer",
      () => Promise.reject(new joseErrors.JWSSignatureVerificationFailed()),
      "signature",
    ],
    [
      "a bearer for another audience",
      () => Promise.resolve({ ...projectClaims, aud: "someone-else" }),
      "binding",
    ],
  ];

  for (const [label, verify, reason, publicKey] of routeCases) {
    it(`logs the class when a Stop request with ${label} is refused at authentication`, async () => {
      const { auth, spans, logs } = observedAuth(verify, publicKey);
      const tracker = createDetachedRunTracker<AgUiResumeValue>();
      const signal = tracker.sessionManager.startRun({ runId, threadId: "thread" });
      const routes = createHostedAgentServiceRouteSet({
        tracker,
        authenticateRequest: auth.authenticateRequest,
        verifyProjectAccess: () => Promise.resolve({ success: true }),
        verifyRunCancellationToken: auth.verifyRunCancellationToken,
        prepareExecution: () => Promise.reject(new Error("Unexpected preparation")),
        streamExecutionToAgUiResponse: () => new Response(),
        startDetachedExecution: () => Promise.reject(new Error("Unexpected execution")),
      });
      try {
        const response = await routes.handleDurableChatRunCancelRequest({
          request: new Request(`https://agent.example.test/api/runs/${runId}`, {
            method: "DELETE",
            headers: { cookie: `authToken=${TOKEN}` },
          }),
          runId,
        });
        assertEquals(response.status, 401);
        assertEquals(signal.aborted, false);
      } finally {
        tracker.reset();
      }

      assertEquals(spans.includes("auth.verifyJwt"), true);
      assertEquals(deniedReasons(logs), [reason]);
      assertTokenNotLogged(logs);
    });
  }

  it("traces an accepted cancellation without a denial log", async () => {
    const { auth, spans, logs } = observedAuth(() => Promise.resolve(projectClaims));

    assertEquals(await auth.verifyRunCancellationToken({ token: TOKEN, runId }), true);

    assertEquals(spans, ["auth.verifyRunCancellationToken"]);
    assertEquals(logs, []);
  });
});
