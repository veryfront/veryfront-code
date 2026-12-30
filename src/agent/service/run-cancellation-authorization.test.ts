import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { createHostedServiceAuth } from "./auth.ts";
import { createHostedAgentServiceRouteSet } from "./routes.ts";
import { createDetachedRunTracker } from "./detached-run-tracker.ts";
import type { AgUiResumeValue } from "../ag-ui/tool-shared.ts";
import type { TokenPayload } from "#veryfront/extensions/auth/index.ts";
import {
  boundBearer,
  genericBearer,
  RUN_BINDING,
  RUN_CONTROL_BINDING,
  withBindingAudience,
} from "./token-binding.test-helpers.ts";
import apiRunCancellationContract from "../../../tests/fixtures/contracts/api-run-cancellation-jwt-payload.json" with {
  type: "json",
};

// Every shape is taken from the producer contract fixture instead of being
// hand-written here. A hand-written positive fixture is how the verifier
// came to require `tokenUse` to be absent while the API stamps it on every
// project-bound cancellation bearer: the test agreed with the bug.
const CONTRACT_EXPIRY_SECONDS = 4_000_000_000;
const runId = apiRunCancellationContract.projectScoped.payload.runId;
const serverId = apiRunCancellationContract.projectScoped.payload.serviceAccountId;
// The API stamps every run cancellation bearer, whatever its `tokenUse`, with
// the run control audience, and signs it with the run control `typ`.
const CONTROL_TOKEN = boundBearer(RUN_CONTROL_BINDING);
const projectClaims = withBindingAudience({
  ...apiRunCancellationContract.projectScoped.payload,
  exp: CONTRACT_EXPIRY_SECONDS,
}, RUN_CONTROL_BINDING);
// The retired projectless bearer: a plain user session with no `tokenUse`. The
// producer can still mint it, but it is no longer cancellation authority.
const sessionClaims = withBindingAudience({
  ...apiRunCancellationContract.projectless.payload,
  exp: CONTRACT_EXPIRY_SECONDS,
}, RUN_CONTROL_BINDING);
// The narrow projectless bearer (veryfront-issue-inbox#4914), the only
// projectless cancellation authority: the same run and requester as the
// session shape, and nothing a session carries.
const cancellationOnlyClaims = withBindingAudience({
  ...apiRunCancellationContract.projectlessCancellationOnly.payload,
  exp: CONTRACT_EXPIRY_SECONDS,
}, RUN_CONTROL_BINDING);

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  let hex = "";
  for (const byte of new Uint8Array(digest)) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

// The claim records are the API's real payloads, which carry no `sub`, so they
// are typed as plain records and cast at the AuthProvider boundary. The verifier
// reads own data properties rather than trusting the declared claim type.
type CancellationClaims = Record<string, unknown>;

function asClaims(claims: CancellationClaims): TokenPayload {
  return claims as TokenPayload;
}

function authForClaims(claims: CancellationClaims) {
  return createHostedServiceAuth({
    getConfig: () => ({
      VERYFRONT_API_URL: "https://api.example.test",
      OAUTH_PUBLIC_KEY: "test-public-key",
      SERVICE_ACCOUNT_VERYFRONT_SERVER_ID: serverId,
    }),
    authProvider: { verifyWithPublicKey: () => Promise.resolve(asClaims(claims)) },
  });
}

function cancelRouteSet(
  tracker: ReturnType<typeof createDetachedRunTracker<AgUiResumeValue>>,
  callerUserId: string,
  claims: CancellationClaims,
) {
  return createHostedAgentServiceRouteSet({
    tracker,
    authenticateRequest: () => Promise.resolve({ userId: callerUserId, authToken: CONTROL_TOKEN }),
    verifyProjectAccess: () => Promise.resolve({ success: true }),
    verifyRunCancellationToken: (input) => authForClaims(claims).verifyRunCancellationToken(input),
    prepareExecution: () => Promise.reject(new Error("Unexpected preparation")),
    streamExecutionToAgUiResponse: () => new Response(),
    startDetachedExecution: () => Promise.reject(new Error("Unexpected execution")),
  });
}

function cancelRequest(targetRunId: string) {
  return {
    request: new Request(`https://agent.example.test/api/runs/${targetRunId}`, {
      method: "DELETE",
    }),
    runId: targetRunId,
  };
}

// The v1 digests, pinned independently of the fixture. The fixture's own
// payloadSha256 sits next to the payload it describes, so regenerating both
// would redefine the contract under an unchanged contract id with nothing red.
const EXPECTED_PAYLOAD_DIGESTS = {
  projectScoped: "3c7a72b84951623b3453ae0f55cefc3b54b49e60bf5b26815997bb3d2682915b",
  projectless: "b497e9653658442cb65731bad7ff8227e16ddc3e5be6724345655d3830b6a183",
  projectlessCancellationOnly: "26d51aacbba24ede3aa6cf7e04c9acc2da41d7db9fbdb071f4848aaa306af0e0",
};

describe("hosted cancellation token authorization", () => {
  it("pins the cross-repo cancellation claim contract", async () => {
    assertEquals(
      apiRunCancellationContract.contractId,
      "veryfront.run-cancellation.jwt-payload.v1",
    );
    assertEquals(
      apiRunCancellationContract.producer,
      "veryfront-api/src/usecases/agent-execution/runtime-auth-token.ts",
    );
    assertEquals(apiRunCancellationContract.serviceIdentity, "veryfront-server");
    for (
      const shape of ["projectScoped", "projectless", "projectlessCancellationOnly"] as const
    ) {
      assertEquals(
        apiRunCancellationContract[shape].payloadSha256,
        EXPECTED_PAYLOAD_DIGESTS[shape],
        `${shape} contract digest was redefined under an unchanged contract id`,
      );
      assertEquals(
        await sha256Hex(JSON.stringify(apiRunCancellationContract[shape].payload)),
        apiRunCancellationContract[shape].payloadSha256,
        `${shape} contract payload changed without its recorded digest`,
      );
    }
  });
  it("accepts the tokenUse the API stamps on every project-bound cancellation bearer", async () => {
    // mintRuntimeCancellationAuthToken routes a run with a projectId through
    // mintProjectScopedServiceToken, whose `tokenUse` defaults to this value.
    // Requiring the claim to be absent denied every project run's Stop.
    assertEquals(
      apiRunCancellationContract.projectScoped.payload.tokenUse,
      "project_scoped_service_account",
    );
    assertEquals(
      await authForClaims(projectClaims).verifyRunCancellationToken({
        token: CONTROL_TOKEN,
        runId,
      }),
      true,
    );
  });
  it("pins a projectless cancellation-only bearer that is not a session", () => {
    // The API must not mint this shape through `mintAuthenticatedUserToken`. A
    // fixture regenerated from that mint would carry the session's scopes, its
    // email and a jti, and no token use; any of those fails here.
    const { payload } = apiRunCancellationContract.projectlessCancellationOnly;
    assertEquals(Object.keys(payload).sort(), ["agentId", "runId", "scope", "tokenUse", "userId"]);
    assertEquals(payload.tokenUse, "projectless_run_cancellation");
    assertEquals(payload.scope, []);
    assertEquals(payload.runId, runId);
    assertEquals(payload.userId, apiRunCancellationContract.projectless.payload.userId);
  });
  it("accepts the projectless cancellation-only bearer for its own run only", async () => {
    const auth = authForClaims(cancellationOnlyClaims);
    assertEquals(await auth.verifyRunCancellationToken({ token: CONTROL_TOKEN, runId }), true);
    assertEquals(
      await auth.verifyRunCancellationToken({ token: CONTROL_TOKEN, runId: "run_other" }),
      false,
    );
  });
  for (
    const [name, claims] of Object.entries<CancellationClaims>({
      // Session authority must not ride on the narrow use, and the narrow
      // shape's empty scope must not pass as a session.
      "session scopes": { ...cancellationOnlyClaims, scope: ["read", "write", "delete"] },
      "any scope": { ...cancellationOnlyClaims, scope: ["projects:read"] },
      "a non-array scope": { ...cancellationOnlyClaims, scope: { length: 0 } },
      "a missing scope": { ...cancellationOnlyClaims, scope: undefined },
      "a scopes array": { ...cancellationOnlyClaims, scopes: [] },
      "no token use": { ...cancellationOnlyClaims, tokenUse: undefined },
      "the run credential use": { ...cancellationOnlyClaims, tokenUse: "projectless_run_user" },
      "the writer use": { ...cancellationOnlyClaims, tokenUse: "run_event_writer" },
      "a project": { ...cancellationOnlyClaims, projectId: "project-owned" },
      "a service account actor": {
        ...cancellationOnlyClaims,
        actorType: "service_account",
        serviceAccountId: serverId,
      },
      "a service account id": { ...cancellationOnlyClaims, serviceAccountId: serverId },
      "no user": { ...cancellationOnlyClaims, userId: undefined },
      "no run": { ...cancellationOnlyClaims, runId: undefined },
      "an expired lifetime": { ...cancellationOnlyClaims, exp: 1 },
      "no expiry": { ...cancellationOnlyClaims, exp: undefined },
    })
  ) {
    it(`rejects a projectless cancellation-only bearer with ${name}`, async () => {
      assertEquals(
        await authForClaims(claims).verifyRunCancellationToken({ token: CONTROL_TOKEN, runId }),
        false,
      );
    });
  }
  for (const key of ["runId", "userId", "exp", "scope", "tokenUse"]) {
    it(`rejects an inherited or accessor-backed cancellation-only ${key} claim`, async () => {
      const inheritedClaims: CancellationClaims = { ...cancellationOnlyClaims };
      const value = inheritedClaims[key];
      delete inheritedClaims[key];
      Object.setPrototypeOf(inheritedClaims, { [key]: value });
      assertEquals(
        await authForClaims(inheritedClaims).verifyRunCancellationToken({
          token: CONTROL_TOKEN,
          runId,
        }),
        false,
      );
      const accessorClaims: CancellationClaims = { ...cancellationOnlyClaims };
      let reads = 0;
      Object.defineProperty(accessorClaims, key, {
        get() {
          reads++;
          return value;
        },
      });
      assertEquals(
        await authForClaims(accessorClaims).verifyRunCancellationToken({
          token: CONTROL_TOKEN,
          runId,
        }),
        false,
      );
      assertEquals(reads, 0);
    });
  }
  it("refuses the retired session-shaped projectless bearer", async () => {
    // veryfront-api#8824 runs every producer in cancellation_only mode, so a
    // plain user session is no longer cancellation authority, even when it
    // names this exact run and carries the full session scope set.
    const { payload } = apiRunCancellationContract.projectless;
    assertEquals("tokenUse" in payload, false);
    assertEquals(payload.scope, ["read", "write", "delete"]);
    assertEquals(payload.runId, runId);
    for (
      const scope of [
        ["read", "write", "delete"],
        ["delete", "read", "write"],
        ["read", "write"],
        ["read", "write", "delete", "admin"],
        [],
      ]
    ) {
      assertEquals(
        await authForClaims({ ...sessionClaims, scope }).verifyRunCancellationToken({
          token: CONTROL_TOKEN,
          runId,
        }),
        false,
      );
    }
  });
  for (
    const [shape, claims] of [
      ["projectless cancellation-only", cancellationOnlyClaims],
      ["project", projectClaims],
    ] as const
  ) {
    it(`rejects another user's own valid ${shape} cancellation authority`, async () => {
      const foreignRunId = "run_user_b";
      const foreignClaims = {
        ...claims,
        runId: foreignRunId,
        ...(shape === "projectless cancellation-only"
          ? { userId: "33333333-3333-4333-8333-333333333333" }
          : { projectId: "44444444-4444-4444-8444-444444444444" }),
      };
      const auth = authForClaims(foreignClaims);
      // The credential is genuine authority over user B's own run.
      assertEquals(
        await auth.verifyRunCancellationToken({ token: CONTROL_TOKEN, runId: foreignRunId }),
        true,
      );
      // The same credential is not authority over user A's run.
      assertEquals(
        await auth.verifyRunCancellationToken({ token: CONTROL_TOKEN, runId }),
        false,
      );
    });
  }
  it("rejects thenable request inheritance before invoking the JWT provider", async () => {
    let verifications = 0;
    let thenReads = 0;
    const inherited = Object.create(null);
    Object.defineProperty(inherited, "then", {
      get() {
        thenReads++;
        return () => {};
      },
    });
    const input = { token: CONTROL_TOKEN, runId };
    Object.setPrototypeOf(input, inherited);
    const auth = createHostedServiceAuth({
      getConfig: () => ({
        VERYFRONT_API_URL: "https://api.example.test",
        OAUTH_PUBLIC_KEY: "public-key",
      }),
      authProvider: {
        verifyWithPublicKey: () => {
          verifications++;
          return Promise.resolve(asClaims(cancellationOnlyClaims));
        },
      },
    });
    assertEquals(await auth.verifyRunCancellationToken(input), false);
    assertEquals(verifications, 0);
    assertEquals(thenReads, 0);
  });
  for (const key of ["OAUTH_PUBLIC_KEY", "SERVICE_ACCOUNT_VERYFRONT_SERVER_ID"]) {
    it(`does not accept inherited ${key} configuration`, async () => {
      const config = {
        VERYFRONT_API_URL: "https://api.example.test",
        OAUTH_PUBLIC_KEY: "test-public-key",
        SERVICE_ACCOUNT_VERYFRONT_SERVER_ID: serverId,
      };
      const value = config[key as keyof typeof config];
      Reflect.deleteProperty(config, key);
      Object.setPrototypeOf(config, { [key]: value });
      const auth = createHostedServiceAuth({
        getConfig: () => config,
        authProvider: { verifyWithPublicKey: () => Promise.resolve(asClaims(projectClaims)) },
      });
      assertEquals(await auth.verifyRunCancellationToken({ token: CONTROL_TOKEN, runId }), false);
    });
  }
  for (const key of ["token", "runId"]) {
    it(`requires an own ${key} in the cancellation request`, async () => {
      const input = { token: CONTROL_TOKEN, runId };
      const value = input[key as keyof typeof input];
      Reflect.deleteProperty(input, key);
      Object.setPrototypeOf(input, { [key]: value });
      assertEquals(
        await authForClaims(cancellationOnlyClaims).verifyRunCancellationToken(input),
        false,
      );
    });
  }
  it("accepts the exact project scope but rejects duplicates and non-array values", async () => {
    for (
      const [scope, expected] of [
        [["projects:read"], true],
        [["projects:read", "projects:read"], false],
        [["projects:read", "extra"], false],
        [{ 0: "projects:read", length: 1 }, false],
        [null, false],
      ] as const
    ) {
      assertEquals(
        await authForClaims({ ...projectClaims, scope }).verifyRunCancellationToken({
          token: CONTROL_TOKEN,
          runId,
        }),
        expected,
      );
    }
  });
  for (
    const key of ["runId", "userId", "exp", "scope", "actorType", "serviceAccountId", "projectId"]
  ) {
    it(`rejects an inherited ${key} authorization claim`, async () => {
      // Use a fixture-owned prototype; never modify shared native prototypes locally.
      const claims: CancellationClaims = { ...projectClaims };
      const inherited = claims[key];
      delete claims[key];
      Object.setPrototypeOf(claims, { [key]: inherited });
      assertEquals(
        await authForClaims(claims).verifyRunCancellationToken({ token: CONTROL_TOKEN, runId }),
        false,
      );
    });
  }
  it("rejects a cancellation-only token with an inherited victim run ID", async () => {
    const claims: CancellationClaims = { ...cancellationOnlyClaims };
    delete claims.runId;
    Object.setPrototypeOf(claims, { runId });
    assertEquals(
      await authForClaims(claims).verifyRunCancellationToken({ token: CONTROL_TOKEN, runId }),
      false,
    );
  });
  for (
    const key of [
      "runId",
      "userId",
      "exp",
      "scope",
      "actorType",
      "serviceAccountId",
      "projectId",
      "tokenUse",
      "scopes",
    ]
  ) {
    it(`rejects an accessor-backed ${key} claim without invoking it`, async () => {
      const claims: CancellationClaims = { ...cancellationOnlyClaims };
      const value = claims[key];
      let reads = 0;
      Object.defineProperty(claims, key, {
        get() {
          reads++;
          return value;
        },
      });
      assertEquals(
        await authForClaims(claims).verifyRunCancellationToken({ token: CONTROL_TOKEN, runId }),
        false,
      );
      assertEquals(reads, 0);
    });
  }
  it("uses only signed own claims when optional claim names are inherited", async () => {
    const claims = { ...cancellationOnlyClaims };
    Object.setPrototypeOf(claims, {
      scopes: ["runs:write"],
      actorType: "service_account",
      projectId: "foreign-project",
      serviceAccountId: "foreign-account",
    });
    assertEquals(
      await authForClaims(claims).verifyRunCancellationToken({ token: CONTROL_TOKEN, runId }),
      true,
    );
  });
  it("does not delegate scope authorization to supplied array methods", async () => {
    let callbacks = 0;
    const scope = ["unrelated"];
    scope.includes = () => {
      callbacks++;
      return true;
    };
    assertEquals(
      await authForClaims({ ...projectClaims, scope }).verifyRunCancellationToken({
        token: CONTROL_TOKEN,
        runId,
      }),
      false,
    );
    assertEquals(callbacks, 0);
  });
  it("accepts own scope entries without invoking array iteration callbacks", async () => {
    let callbacks = 0;
    const scope = [...projectClaims.scope];
    Object.defineProperty(scope, Symbol.iterator, {
      value() {
        callbacks++;
        throw new Error("Unexpected iteration");
      },
    });
    Object.defineProperty(scope, "every", {
      value() {
        callbacks++;
        return false;
      },
    });
    assertEquals(
      await authForClaims({ ...projectClaims, scope }).verifyRunCancellationToken({
        token: CONTROL_TOKEN,
        runId,
      }),
      true,
    );
    assertEquals(callbacks, 0);
  });
  it("rejects inherited and accessor-backed scope entries", async () => {
    for (const accessor of [false, true]) {
      const scope = [...projectClaims.scope];
      let reads = 0;
      if (accessor) {
        Object.defineProperty(scope, "0", {
          get() {
            reads++;
            return "projects:read";
          },
        });
      } else {
        delete scope[0];
        Object.setPrototypeOf(
          scope,
          Object.create(Array.prototype, { "0": { value: "projects:read" } }),
        );
      }
      assertEquals(
        await authForClaims({ ...projectClaims, scope }).verifyRunCancellationToken({
          token: CONTROL_TOKEN,
          runId,
        }),
        false,
      );
      assertEquals(reads, 0);
    }
  });
  for (const claims of [projectClaims, cancellationOnlyClaims] as CancellationClaims[]) {
    it(`accepts API-issued exact-run ${claims === projectClaims ? "project" : "projectless cancellation-only"} authority`, async () => {
      const auth = createHostedServiceAuth({
        getConfig: () => ({
          VERYFRONT_API_URL: "https://api.example.test",
          OAUTH_PUBLIC_KEY: "test-public-key",
          SERVICE_ACCOUNT_VERYFRONT_SERVER_ID: serverId,
        }),
        authProvider: {
          verifyWithPublicKey: (token, key, options) => {
            assertEquals(token, CONTROL_TOKEN);
            assertEquals(key, "test-public-key");
            assertEquals(options?.algorithms, ["RS256"]);
            return Promise.resolve(asClaims(claims));
          },
        },
      });
      assertEquals(
        await auth.verifyRunCancellationToken({ token: CONTROL_TOKEN, runId }),
        true,
      );
    });
  }
  for (
    const [name, claims] of Object.entries<CancellationClaims>({
      "ordinary user bearer": { ...sessionClaims, runId: undefined },
      // The retired projectless shape: a plain session naming this exact run.
      "session-shaped projectless bearer": sessionClaims,
      "foreign run": { ...projectClaims, runId: "run-foreign" },
      "foreign server": { ...projectClaims, userId: "foreign", serviceAccountId: "foreign" },
      "actor account": { ...projectClaims, serviceAccountId: "actor-account" },
      "missing project": { ...projectClaims, projectId: undefined },
      "event writer": { ...projectClaims, tokenUse: "run_event_writer" },
      "inference token": { ...projectClaims, tokenUse: "runtime_inference" },
      "project scoped inference": { ...projectClaims, tokenUse: "project_scoped_inference" },
      "run scoped inference": { ...projectClaims, tokenUse: "run_scoped_inference" },
      "run scoped service account": { ...projectClaims, tokenUse: "run_scoped_service_account" },
      // The API never mints a project cancellation bearer without a token use,
      // so a claim set missing it is not the production contract either.
      "project token without the API token use": { ...projectClaims, tokenUse: undefined },
      "user token carrying a service token use": {
        ...sessionClaims,
        tokenUse: "project_scoped_service_account",
      },
      "user token carrying a writer token use": { ...sessionClaims, tokenUse: "run_event_writer" },
      "wrong project scopes": { ...projectClaims, scope: ["runs:read"] },
      "ambiguous scopes": { ...projectClaims, scopes: ["projects:read"] },
      "user with project": { ...sessionClaims, projectId: "project-owned" },
      "missing user permission": { ...sessionClaims, scope: ["read"] },
      "missing user": { ...sessionClaims, userId: undefined },
      "expired": { ...sessionClaims, exp: 1 },
      "missing expiry": { ...sessionClaims, exp: undefined },
    })
  ) {
    it(`rejects ${name}`, async () => {
      const auth = createHostedServiceAuth({
        getConfig: () => ({
          VERYFRONT_API_URL: "https://api.example.test",
          OAUTH_PUBLIC_KEY: "test-public-key",
          SERVICE_ACCOUNT_VERYFRONT_SERVER_ID: serverId,
        }),
        authProvider: { verifyWithPublicKey: () => Promise.resolve(asClaims(claims)) },
      });
      assertEquals(await auth.verifyRunCancellationToken({ token: CONTROL_TOKEN, runId }), false);
    });
  }
  for (const claims of [projectClaims, cancellationOnlyClaims] as CancellationClaims[]) {
    it(`refuses ${claims === projectClaims ? "project" : "projectless cancellation-only"} authority without the run control binding`, async () => {
      const { aud: _aud, ...unbound } = claims;
      for (
        const [token, tokenClaims] of [
          // A legacy bearer signed before the API stamped the binding.
          [genericBearer(), unbound],
          [boundBearer(RUN_CONTROL_BINDING), unbound],
          [genericBearer(), claims],
          // A run credential is not cancellation authority.
          [boundBearer(RUN_BINDING), withBindingAudience(claims, RUN_BINDING)],
        ] as const
      ) {
        assertEquals(
          await authForClaims(tokenClaims).verifyRunCancellationToken({ token, runId }),
          false,
        );
      }
    });
  }
  it("never accepts development decode fallback or a failed signature", async () => {
    for (const publicKey of [undefined, "test-public-key"]) {
      const auth = createHostedServiceAuth({
        getConfig: () => ({
          VERYFRONT_API_URL: "https://api.example.test",
          OAUTH_PUBLIC_KEY: publicKey,
          NODE_ENV: "development",
        }),
        authProvider: { verifyWithPublicKey: () => Promise.reject(new Error("Invalid signature")) },
      });
      assertEquals(
        await auth.verifyRunCancellationToken({ token: "unsigned-token", runId }),
        false,
      );
    }
  });
});

describe("hosted cancellation route authorization", () => {
  for (
    const [shape, claims] of [
      ["project", projectClaims],
      ["projectless cancellation-only", cancellationOnlyClaims],
    ] as const
  ) {
    it(`cancels for an authorized collaborator on the ${shape} contract`, async () => {
      // The API applies its own collaborator permission policy and then mints
      // the run's cancellation bearer from the run — the project service
      // account, or the run's requester for a projectless run — not from
      // whoever pressed Stop. The runtime must therefore honour a collaborator's
      // cancel rather than inventing a creator-only rule of its own.
      const tracker = createDetachedRunTracker<AgUiResumeValue>();
      const signal = tracker.sessionManager.startRun({ runId, threadId: "thread" });
      const routes = cancelRouteSet(tracker, "collaborator-user", claims);
      try {
        const response = await routes.handleDurableChatRunCancelRequest(cancelRequest(runId));
        assertEquals(response.status, 202);
        assertEquals(signal.aborted, true);
      } finally {
        tracker.reset();
      }
    });
  }
  it("admits the cancellation-only bearer through the base authenticator on cancellation only", async () => {
    // veryfront-issue-inbox#4962: the bearer identifies nobody outside the run
    // cancellation route. The route registers the exact request it
    // authenticates, so a wrapping authenticator that forwards that request
    // still admits it, and one that builds its own request does not.
    const auth = authForClaims(cancellationOnlyClaims);
    const refused = await auth.verifyJwt(CONTROL_TOKEN);
    assertEquals(refused.success, false);
    // A plain login session carries no audience and no purpose type, and the
    // project service account's run credential carries the run binding.
    const loginSession = { ...apiRunCancellationContract.projectless.payload };
    assertEquals(
      (await authForClaims({ ...loginSession, exp: CONTRACT_EXPIRY_SECONDS }).verifyJwt(
        genericBearer("session"),
      )).success,
      true,
    );
    assertEquals(
      (await authForClaims(withBindingAudience(projectClaims, RUN_BINDING)).verifyJwt(
        boundBearer(RUN_BINDING, "project"),
      )).success,
      true,
    );
    // The run control binding is cancellation authority only: the same
    // project bearer stamped for cancellation identifies nobody elsewhere.
    assertEquals((await authForClaims(projectClaims).verifyJwt(CONTROL_TOKEN)).success, false);

    const cancelWith = async (rebuildRequest: boolean) => {
      const tracker = createDetachedRunTracker<AgUiResumeValue>();
      const signal = tracker.sessionManager.startRun({ runId, threadId: "thread" });
      const routes = createHostedAgentServiceRouteSet({
        tracker,
        authenticateRequest: (request) =>
          auth.authenticateRequest(
            rebuildRequest ? new Request(request.url, { headers: request.headers }) : request,
          ),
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
            headers: { cookie: `authToken=${CONTROL_TOKEN}` },
          }),
          runId,
        });
        return { status: response.status, aborted: signal.aborted };
      } finally {
        tracker.reset();
      }
    };
    assertEquals(await cancelWith(false), { status: 202, aborted: true });
    assertEquals(await cancelWith(true), { status: 401, aborted: false });
  });
  it("refuses a cancellation-only bearer for another run", async () => {
    const tracker = createDetachedRunTracker<AgUiResumeValue>();
    const signal = tracker.sessionManager.startRun({ runId, threadId: "thread" });
    const routes = cancelRouteSet(tracker, "user-b", {
      ...cancellationOnlyClaims,
      userId: "33333333-3333-4333-8333-333333333333",
      runId: "run_user_b",
    });
    try {
      const response = await routes.handleDurableChatRunCancelRequest(cancelRequest(runId));
      assertEquals(response.status, 403);
      assertEquals(signal.aborted, false);
    } finally {
      tracker.reset();
    }
  });
  it("refuses the retired session-shaped bearer for its own run", async () => {
    const tracker = createDetachedRunTracker<AgUiResumeValue>();
    const signal = tracker.sessionManager.startRun({ runId, threadId: "thread" });
    const routes = cancelRouteSet(tracker, "requester", sessionClaims);
    try {
      const response = await routes.handleDurableChatRunCancelRequest(cancelRequest(runId));
      assertEquals(response.status, 403);
      assertEquals(signal.aborted, false);
    } finally {
      tracker.reset();
    }
  });
  it("refuses a second user's own cancellation bearer against another user's run", async () => {
    const tracker = createDetachedRunTracker<AgUiResumeValue>();
    const signal = tracker.sessionManager.startRun({ runId, threadId: "thread" });
    const routes = cancelRouteSet(tracker, "user-b", {
      ...projectClaims,
      projectId: "44444444-4444-4444-8444-444444444444",
      runId: "run_user_b",
    });
    try {
      const response = await routes.handleDurableChatRunCancelRequest(cancelRequest(runId));
      assertEquals(response.status, 403);
      assertEquals(signal.aborted, false);
      // A refused cancel must not leave a tombstone that stops a later start.
      tracker.sessionManager.startRun({ runId: "run-later", threadId: "later-thread" });
    } finally {
      tracker.reset();
    }
  });
  it("rejects thenable request inheritance before authentication or cancellation", async () => {
    const tracker = createDetachedRunTracker<AgUiResumeValue>();
    const signal = tracker.sessionManager.startRun({ runId, threadId: "thread" });
    let authentications = 0;
    const routes = createHostedAgentServiceRouteSet({
      tracker,
      authenticateRequest: () => {
        authentications++;
        return Promise.resolve({ userId: "caller", authToken: "token" });
      },
      verifyRunCancellationToken: () => Promise.resolve(true),
      verifyProjectAccess: () => Promise.resolve({ success: true }),
      prepareExecution: () => Promise.reject(new Error("Unexpected preparation")),
      streamExecutionToAgUiResponse: () => new Response(),
      startDetachedExecution: () => Promise.reject(new Error("Unexpected execution")),
    });
    const input = {
      request: new Request(`https://agent.example.test/api/runs/${runId}`, { method: "DELETE" }),
      runId,
    };
    Object.setPrototypeOf(input, { then() {} });
    try {
      const response = await routes.handleDurableChatRunCancelRequest(input);
      assertEquals(response.status, 403);
      assertEquals(authentications, 0);
      assertEquals(signal.aborted, false);
    } finally {
      tracker.reset();
    }
  });
  for (const allowed of [false, true, undefined]) {
    for (const active of [false, true]) {
      it(`authorizes before cancellation or tombstones (allowed=${allowed}, active=${active})`, async () => {
        const tracker = createDetachedRunTracker<AgUiResumeValue>();
        const signal = active
          ? tracker.sessionManager.startRun({ runId, threadId: "thread" })
          : undefined;
        const routeSet = createHostedAgentServiceRouteSet({
          tracker,
          authenticateRequest: () =>
            Promise.resolve({ userId: "caller", authToken: "signed-token" }),
          verifyProjectAccess: () => Promise.resolve({ success: true }),
          verifyRunCancellationToken: allowed === undefined ? undefined : (input) => {
            assertEquals(input, { runId, token: "signed-token" });
            return Promise.resolve(allowed);
          },
          prepareExecution: () => Promise.reject(new Error("Unexpected preparation")),
          streamExecutionToAgUiResponse: () => new Response(),
          startDetachedExecution: () => Promise.reject(new Error("Unexpected execution")),
        });
        try {
          const response = await routeSet.handleDurableChatRunCancelRequest({
            request: new Request(`https://agent.example.test/api/runs/${runId}`, {
              method: "DELETE",
            }),
            runId,
          });
          assertEquals(response.status, allowed ? active ? 202 : 204 : 403);
          if (signal) assertEquals(signal.aborted, allowed === true);
          else if (allowed) {
            assertThrows(() => tracker.sessionManager.startRun({ runId, threadId: "thread" }));
          } else tracker.sessionManager.startRun({ runId, threadId: "thread" });
        } finally {
          tracker.reset();
        }
      });
    }
  }
});
