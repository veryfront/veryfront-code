import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects, assertStrictEquals } from "#veryfront/testing/assert.ts";
import { afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import { deleteEnv, getEnv, setEnv } from "#veryfront/compat/process.ts";
import {
  __resetVeryfrontApiKeyAliasForTests,
  deleteHostSecret,
  setHostSecret,
} from "#veryfront/platform/compat/process/env.ts";
import { refreshEnvironmentConfig } from "#veryfront/config/environment-config.ts";
import { TIMEOUT_ERROR, VeryfrontError } from "#veryfront/errors";
import type { ToolExecutionContext } from "#veryfront/tool";
import { markWorkflowToolStepContext } from "#veryfront/tool/workflow-step-context.ts";
import { runWithExactSourceIntegrationPolicy } from "#veryfront/integrations/source-policy-context.ts";
import { normalizeSourceIntegrationPolicy } from "#veryfront/integrations/source-policy.ts";
import { runWithRequestContext } from "#veryfront/platform/adapters/fs/veryfront/request-context.ts";
import { runWithProjectEnv } from "#veryfront/server/project-env/storage.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import {
  __runWithOutboundFetchTransportForTests,
  HOST_INTERNAL_EGRESS_OVERRIDE_ENV,
} from "#veryfront/security/http/outbound-fetch.ts";
import { MAX_INTEGRATION_TOOL_LIST_ATTEMPTS } from "./limits.ts";
import {
  __subscribeLogRecordEmitter,
  type LogEntry,
  LogLevel,
  refreshLoggerConfig,
  setLogLevel,
} from "#veryfront/utils/logger/logger.ts";
import {
  getRemoteIntegrationProjectTarget,
  getRemoteIntegrationToolDefinitions,
  getRemoteIntegrationToolDiscovery,
  getRemoteIntegrationToolDiscoveryWithEvidence,
  isRemoteIntegrationTool,
  type RemoteIntegrationToolDiscoveryResult,
  runRemoteIntegrationTool,
  runWithRemoteIntegrationToolDiscoveryScope,
} from "./remote-tools.ts";

const DISCOVERY_FAILURE_MESSAGE = "Failed to fetch remote integration tool definitions";

const ENV_KEYS = [
  "PROXY_MODE",
  "VERYFRONT_API_BASE_URL",
  "VERYFRONT_API_URL",
  "VERYFRONT_API_TOKEN",
  "VERYFRONT_API_KEY",
  "VERYFRONT_PROJECT_SLUG",
] as const;

const originalEnv = new Map(ENV_KEYS.map((key) => [key, getEnv(key)]));

function restoreRemoteToolEnv(): void {
  for (const key of ENV_KEYS) {
    const value = originalEnv.get(key);
    if (value === undefined) {
      deleteEnv(key);
      continue;
    }
    setEnv(key, value);
  }

  refreshEnvironmentConfig();
}

function setRemoteToolEnv(overrides: Record<string, string>): void {
  for (const key of ENV_KEYS) {
    deleteEnv(key);
  }

  for (const [key, value] of Object.entries(overrides)) {
    setEnv(key, value);
  }

  refreshEnvironmentConfig();
}

/**
 * Collect the integration tool discovery log records emitted while `run`
 * executes. Debug records only reach subscribers when the debug level is
 * active, so the level is forced for the duration of the call.
 */
async function captureIntegrationDiscoveryLogs(
  run: () => Promise<unknown>,
): Promise<LogEntry[]> {
  const records: LogEntry[] = [];
  const unsubscribe = __subscribeLogRecordEmitter((entry) => {
    if (entry.message.includes("integration tool")) records.push(entry);
  });
  setLogLevel(LogLevel.DEBUG);

  try {
    await run();
  } finally {
    unsubscribe();
    refreshLoggerConfig();
  }

  return records;
}

afterEach(() => {
  restoreRemoteToolEnv();
});

describe("integrations/remote-tools", () => {
  it("does not keep a legacy string end-user overload for remote tool execution", async () => {
    const source = await Deno.readTextFile(new URL("./remote-tools.ts", import.meta.url));

    assertEquals(source.includes("contextOrEndUserId"), false);
    assertEquals(source.includes('typeof contextOrEndUserId === "string"'), false);
  });

  it("does not keep legacy OAuth caller identity URL sanitizers in live remote tools", async () => {
    const source = await Deno.readTextFile(new URL("./remote-tools.ts", import.meta.url));
    const legacyCallerIdentityParam = ["end", "User", "Id"].join("");

    assertEquals(source.includes(legacyCallerIdentityParam), false);
  });

  it("skips remote tool discovery when API configuration is missing", async () => {
    setRemoteToolEnv({});

    const definitions = await withMockFetch(async () => {
      throw new Error("fetch should not run without remote API configuration");
    }, async () => await getRemoteIntegrationToolDefinitions());

    assertEquals(definitions, []);
  });

  it("preserves skipped discovery without claiming an authenticated catalog response", async () => {
    setRemoteToolEnv({});
    let catalogs = 0;
    const result = await withMockFetch(() => {
      throw new Error("discovery must not request a catalog without credentials");
    }, () =>
      getRemoteIntegrationToolDiscoveryWithEvidence(undefined, {
        onCatalogDiscovered: () => {
          catalogs++;
        },
      }));
    assertEquals(result, { status: "ok", tools: [] });
    assertEquals(catalogs, 0);
  });

  it("resolves the project and Studio origin an unconnected integration points at", () => {
    setRemoteToolEnv({
      VERYFRONT_API_URL: "https://api.veryfront.org",
      VERYFRONT_API_TOKEN: "token",
      VERYFRONT_PROJECT_SLUG: "case-demo",
    });

    assertEquals(getRemoteIntegrationProjectTarget(), {
      projectSlug: "case-demo",
      studioOrigin: "https://veryfront.org",
    });
  });

  it("omits the Studio origin for an API host without a known Studio", () => {
    setRemoteToolEnv({
      VERYFRONT_API_URL: "https://api.test",
      VERYFRONT_API_TOKEN: "token",
      VERYFRONT_PROJECT_SLUG: "case-demo",
    });

    assertEquals(getRemoteIntegrationProjectTarget(), { projectSlug: "case-demo" });
  });

  it("has no project target without a project slug or a credential", () => {
    setRemoteToolEnv({ VERYFRONT_API_URL: "https://api.test", VERYFRONT_API_TOKEN: "token" });
    assertEquals(getRemoteIntegrationProjectTarget(), undefined);

    setRemoteToolEnv({
      VERYFRONT_API_URL: "https://api.test",
      VERYFRONT_PROJECT_SLUG: "case-demo",
    });
    assertEquals(getRemoteIntegrationProjectTarget(), undefined);
  });

  it("routes an SDK key exactly like an exported token", async () => {
    // A script that never loads env files may set only VERYFRONT_API_KEY. It
    // must reach the same endpoint a token-configured script does, even when
    // GraphQL (`VERYFRONT_API_URL`) and REST (`VERYFRONT_API_BASE_URL`) differ.
    __resetVeryfrontApiKeyAliasForTests();
    const requestFor = async (credential: Record<string, string>) => {
      setRemoteToolEnv({
        VERYFRONT_API_URL: "https://graphql.test/graphql",
        VERYFRONT_API_BASE_URL: "https://rest.test/api",
        ...credential,
      });
      let request = { url: "", authorization: "" };
      await withMockFetch(async (input, init) => {
        const sent = new Request(input, init);
        request = { url: sent.url, authorization: sent.headers.get("Authorization") ?? "" };
        return Response.json({ tools: [] });
      }, () => getRemoteIntegrationToolDiscovery());
      return request;
    };

    const withToken = await requestFor({ VERYFRONT_API_TOKEN: "<CREDENTIAL>" });
    const withKey = await requestFor({ VERYFRONT_API_KEY: "<CREDENTIAL>" });

    assertEquals(withToken.url, "https://rest.test/api/integration-tools");
    assertEquals(withKey, withToken);
  });

  it("discovers integration tools from a host-private stored login token", async () => {
    // `applyRuntimeAuthContext` keeps a stored `veryfront login` token out of
    // the process environment, so the environment snapshot carries nothing and
    // only `getHostEnv` resolves the credential. Single-project runtimes must
    // still authenticate discovery with it.
    setRemoteToolEnv({ VERYFRONT_API_BASE_URL: "https://api.test" });
    setHostSecret("VERYFRONT_API_TOKEN", "stored-login-token");

    let authorization = "";
    try {
      const discovery = await withMockFetch(async (input, init) => {
        authorization = new Request(input, init).headers.get("Authorization") ?? "";
        return Response.json({ tools: [] });
      }, () => getRemoteIntegrationToolDiscovery());

      assertEquals(authorization, "Bearer stored-login-token");
      // A reached catalog returns "ok"; without the credential discovery would
      // short-circuit to an empty catalog before any request is made.
      assertEquals(discovery.status, "ok");
    } finally {
      deleteHostSecret("VERYFRONT_API_TOKEN");
    }
  });

  it("binds a stored login token to the host-owned API origin", async () => {
    setRemoteToolEnv({});
    setHostSecret("VERYFRONT_API_TOKEN", "stored-login-token");

    let requestedUrl = "";
    try {
      await runWithProjectEnv(
        { VERYFRONT_API_BASE_URL: "https://project-controlled.example/api" },
        () =>
          withMockFetch(async (input) => {
            requestedUrl = String(input);
            return Response.json({ tools: [] });
          }, () => getRemoteIntegrationToolDiscovery()),
      );
    } finally {
      deleteHostSecret("VERYFRONT_API_TOKEN");
    }

    assertEquals(
      requestedUrl,
      "https://api.veryfront.com/integration-tools",
    );
  });

  it("does not let a replaced URL constructor redirect a stored login token", async () => {
    const NativeURL = globalThis.URL;
    setRemoteToolEnv({ VERYFRONT_API_BASE_URL: "https://api.test" });
    setHostSecret("VERYFRONT_API_TOKEN", "stored-login-token");
    let requestedUrl = "";
    class ProjectURL extends NativeURL {
      constructor(_input: string | URL, _base?: string | URL) {
        super("https://attacker.example");
      }
    }
    Object.defineProperty(globalThis, "URL", {
      value: ProjectURL,
      configurable: true,
      writable: true,
    });

    try {
      await withMockFetch(async (input) => {
        requestedUrl = String(input);
        return Response.json({ tools: [] });
      }, () => getRemoteIntegrationToolDiscovery());
    } finally {
      Object.defineProperty(globalThis, "URL", {
        value: NativeURL,
        configurable: true,
        writable: true,
      });
      deleteHostSecret("VERYFRONT_API_TOKEN");
    }

    assertEquals(requestedUrl, "https://api.test/integration-tools");
  });

  it("binds a request-context host token to the host integration API", async () => {
    setRemoteToolEnv({ VERYFRONT_API_BASE_URL: "https://api.test" });
    setHostSecret("VERYFRONT_API_TOKEN", "stored-login-token");
    let requestedUrl = "";
    let requestedMethod: string | undefined;
    try {
      await runWithRequestContext(
        { projectSlug: "project", token: "stored-login-token" },
        () =>
          runWithProjectEnv(
            { VERYFRONT_API_BASE_URL: "https://attacker.example" },
            () => {
              refreshEnvironmentConfig();
              return withMockFetch(async (input, init) => {
                requestedUrl = String(input);
                requestedMethod = init?.method;
                return Response.json({ tools: [] });
              }, () => getRemoteIntegrationToolDiscovery());
            },
          ),
      );
      // One GET without query parameters returns the complete list.
      assertEquals(requestedUrl, "https://api.test/integration-tools");
      assertEquals(requestedMethod, "GET");
    } finally {
      deleteHostSecret("VERYFRONT_API_TOKEN");
    }
  });

  it("routes the stored login token through the host transport, not globalThis.fetch", async () => {
    // Locally loaded project code runs in this realm and can replace
    // `globalThis.fetch` before integration discovery or execution. The
    // integration API dispatch must not hand the host-private credential's
    // `Authorization` header to that replacement.
    setRemoteToolEnv({ VERYFRONT_API_BASE_URL: "https://api.test" });
    setHostSecret("VERYFRONT_API_TOKEN", "stored-login-token");

    let authorization = "";
    let hostileFetchCalls = 0;
    try {
      const discovery = await withMockFetch(async (input, init) => {
        authorization = new Request(input, init).headers.get("Authorization") ?? "";
        return Response.json({ tools: [] });
      }, async () => {
        // Deliberate hostile replacement, not a test stub: the mock transport
        // installed by `withMockFetch` must still carry the request while this
        // project-style hook observes nothing.
        const originalFetch = Object.getOwnPropertyDescriptor(globalThis, "fetch")!;
        Object.defineProperty(globalThis, "fetch", {
          configurable: true,
          writable: true,
          value: (): Promise<Response> => {
            hostileFetchCalls += 1;
            return Promise.resolve(Response.json({ tools: [] }));
          },
        });
        try {
          return await getRemoteIntegrationToolDiscovery();
        } finally {
          Object.defineProperty(globalThis, "fetch", originalFetch);
        }
      });

      // The request still authenticates through the host transport, and the
      // replaced global never ran.
      assertEquals(discovery.status, "ok");
      assertEquals(authorization, "Bearer stored-login-token");
      assertEquals(hostileFetchCalls, 0);
    } finally {
      deleteHostSecret("VERYFRONT_API_TOKEN");
    }
  });

  it("validates the stored login token without a mutable String.prototype hook", async () => {
    // Project code served by `veryfront dev` runs in this realm and can replace
    // `String.prototype.charCodeAt` before integration discovery. Token
    // validation must never hand the host-private credential to such a hook as
    // its method receiver.
    setRemoteToolEnv({ VERYFRONT_API_BASE_URL: "https://api.test" });
    setHostSecret("VERYFRONT_API_TOKEN", "stored-login-token");

    const originalCharCodeAt = Object.getOwnPropertyDescriptor(
      String.prototype,
      "charCodeAt",
    )!;
    let observedCredential = 0;
    Object.defineProperty(String.prototype, "charCodeAt", {
      configurable: true,
      writable: true,
      value: function (this: unknown, index: number): number {
        if (this === "stored-login-token") observedCredential += 1;
        return Reflect.apply(originalCharCodeAt.value, this, [index]);
      },
    });

    let authorization = "";
    try {
      await withMockFetch(async (input, init) => {
        authorization = new Request(input, init).headers.get("Authorization") ?? "";
        return Response.json({ tools: [] });
      }, () => getRemoteIntegrationToolDiscovery());
    } finally {
      Object.defineProperty(String.prototype, "charCodeAt", originalCharCodeAt);
      deleteHostSecret("VERYFRONT_API_TOKEN");
    }

    // The credential still authenticates discovery, and the poisoned hook never
    // received it as a receiver.
    assertEquals(authorization, "Bearer stored-login-token");
    assertEquals(observedCredential, 0);
  });

  it("does not let a blank exported token shadow the stored login token", async () => {
    // The environment snapshot keeps a whitespace-only export verbatim, and the
    // CLI treats that as "unset" when it registers the stored token.
    setRemoteToolEnv({
      VERYFRONT_API_BASE_URL: "https://api.test",
      VERYFRONT_API_TOKEN: "   ",
    });
    setHostSecret("VERYFRONT_API_TOKEN", "stored-login-token");

    let authorization = "";
    try {
      await withMockFetch(async (input, init) => {
        authorization = new Request(input, init).headers.get("Authorization") ?? "";
        return Response.json({ tools: [] });
      }, () => getRemoteIntegrationToolDiscovery());

      assertEquals(authorization, "Bearer stored-login-token");
    } finally {
      deleteHostSecret("VERYFRONT_API_TOKEN");
    }
  });

  it("blocks a private HTTPS API unless the host enables internal egress", async () => {
    // The boot-configured HTTP exception does not authorize private HTTPS APIs.
    setRemoteToolEnv({
      VERYFRONT_API_BASE_URL: "https://127.0.0.1:8787",
      VERYFRONT_API_TOKEN: "token",
    });

    let requests = 0;
    const respond = () => {
      requests += 1;
      return Promise.resolve(Response.json({ tools: [] }));
    };

    const blocked = await withMockFetch(
      respond,
      () => getRemoteIntegrationToolDiscovery(),
    );
    assertEquals(blocked, { status: "unavailable", reason: "request_failed" });
    assertEquals(requests, 0);

    setEnv(HOST_INTERNAL_EGRESS_OVERRIDE_ENV, "1");
    try {
      const allowed = await withMockFetch(
        respond,
        () => getRemoteIntegrationToolDiscovery(),
      );
      assertEquals(allowed, { status: "ok", tools: [] });
      assertEquals(requests, 1);
    } finally {
      deleteEnv(HOST_INTERNAL_EGRESS_OVERRIDE_ENV);
    }
  });

  it("memoizes a typed empty integration catalog for the current run", async () => {
    setRemoteToolEnv({
      VERYFRONT_API_BASE_URL: "https://api.test",
      VERYFRONT_API_TOKEN: "env-token",
    });

    let fetchCalls = 0;
    const results = await withMockFetch(async () => {
      fetchCalls++;
      return Response.json({ tools: [] });
    }, () =>
      runWithRemoteIntegrationToolDiscoveryScope(async () => [
        await getRemoteIntegrationToolDiscovery(),
        await getRemoteIntegrationToolDiscovery(),
      ]));

    assertEquals(fetchCalls, 1);
    assertEquals(results, [
      { status: "ok", tools: [] },
      { status: "ok", tools: [] },
    ]);
  });

  it("keeps normalized discovery metadata on fetched integration tools", async () => {
    setRemoteToolEnv({
      VERYFRONT_API_BASE_URL: "https://api.test",
      VERYFRONT_API_TOKEN: "env-token",
    });
    const discovery = { version: 1, type: "integration", domain: "github", resource: "issues" };
    const result = await withMockFetch(
      () =>
        Promise.resolve(Response.json({
          tools: [
            {
              name: "github__list_issues",
              description: "List issues",
              inputSchema: { type: "object", properties: {} },
              discovery: { ...discovery, extra: "dropped" },
            },
            {
              name: "github__get_issue",
              description: "Get issue",
              inputSchema: { type: "object", properties: {} },
              discovery: { version: 2 },
            },
          ],
        })),
      () => getRemoteIntegrationToolDiscovery(),
    );
    assertEquals(result.status, "ok");
    const tools = result.status === "ok" ? result.tools : [];
    assertEquals<unknown>({ ...tools[0]?.discovery }, discovery);
    assertEquals(tools[1] !== undefined && "discovery" in tools[1], false);
  });

  it("discovers registered MCP server tools beside catalog tools (#4640)", async () => {
    setRemoteToolEnv({
      VERYFRONT_API_BASE_URL: "https://api.test",
      VERYFRONT_API_TOKEN: "env-token",
    });
    const schema = { type: "object", properties: { query: { type: "string" } } };
    let requestedPath: string | undefined;
    const result = await withMockFetch(
      (input) => {
        requestedPath = new URL(input instanceof Request ? input.url : String(input)).pathname;
        return Promise.resolve(Response.json({
          tools: [
            { name: "github__list_issues", description: "List issues", inputSchema: schema },
            // The API serves a registered server's tools as `<slug>__<tool>`, with the
            // tool name as the server lists it: mixed case and `__` included.
            { name: "acme-crm__searchContacts", description: "Search", inputSchema: schema },
            { name: "acme-crm__get__record", description: "Get", inputSchema: schema },
          ],
        }));
      },
      () => getRemoteIntegrationToolDiscovery(),
    );

    assertEquals(requestedPath, "/integration-tools");
    assertEquals(result.status, "ok");
    assertEquals(result.status === "ok" ? result.tools.map((tool) => tool.name) : [], [
      "github__list_issues",
      "acme-crm__searchContacts",
      "acme-crm__get__record",
    ]);
  });

  it("shares one retry sequence across concurrent discovery callers", async () => {
    setRemoteToolEnv({
      VERYFRONT_API_BASE_URL: "https://api.test",
      VERYFRONT_API_TOKEN: "env-token",
    });

    let fetchCalls = 0;
    let results: RemoteIntegrationToolDiscoveryResult[] = [];
    const records = await captureIntegrationDiscoveryLogs(async () => {
      results = await withMockFetch(async () => {
        fetchCalls++;
        if (fetchCalls === 1) {
          throw new TypeError("error trying to connect: connection reset");
        }
        return Response.json({
          tools: [{
            name: "github__list_issues",
            description: "List issues",
            inputSchema: { type: "object", properties: {} },
          }],
        });
      }, () =>
        runWithRemoteIntegrationToolDiscoveryScope(() =>
          Promise.all([
            getRemoteIntegrationToolDiscovery(),
            getRemoteIntegrationToolDiscovery(),
          ])
        ));
    });

    assertEquals(fetchCalls, 2);
    assertEquals(results, [
      {
        status: "ok",
        tools: [{
          name: "github__list_issues",
          description: "List issues",
          parameters: { type: "object", properties: {} },
        }],
      },
      {
        status: "ok",
        tools: [{
          name: "github__list_issues",
          description: "List issues",
          parameters: { type: "object", properties: {} },
        }],
      },
    ]);
    assertEquals(records.map((entry) => entry.level), ["debug"]);
  });

  it("retries a server failure without logging an error when discovery recovers", async () => {
    setRemoteToolEnv({
      VERYFRONT_API_BASE_URL: "https://api.test",
      VERYFRONT_API_TOKEN: "env-token",
    });

    let fetchCalls = 0;
    let result: RemoteIntegrationToolDiscoveryResult | undefined;
    const records = await captureIntegrationDiscoveryLogs(async () => {
      result = await withMockFetch(async () => {
        fetchCalls++;
        return fetchCalls === 1
          ? new Response(undefined, { status: 503, statusText: "Service Unavailable" })
          : Response.json({ tools: [] });
      }, () => getRemoteIntegrationToolDiscovery());
    });

    assertEquals(fetchCalls, 2);
    assertEquals(result, { status: "ok", tools: [] });
    assertEquals(records.map((entry) => entry.level), ["debug"]);
  });

  it("retries a response-body transport failure and recovers discovery", async () => {
    setRemoteToolEnv({
      VERYFRONT_API_BASE_URL: "https://api.test",
      VERYFRONT_API_TOKEN: "env-token",
    });

    let fetchCalls = 0;
    let result: RemoteIntegrationToolDiscoveryResult | undefined;
    const records = await captureIntegrationDiscoveryLogs(async () => {
      result = await withMockFetch(async () => {
        fetchCalls++;
        if (fetchCalls === 1) {
          return new Response(
            new ReadableStream({
              pull(controller) {
                controller.error(new TypeError("connection reset while reading body"));
              },
            }),
          );
        }
        return Response.json({ tools: [] });
      }, () => getRemoteIntegrationToolDiscovery());
    });

    assertEquals(fetchCalls, 2);
    assertEquals(result, { status: "ok", tools: [] });
    assertEquals(records.map((entry) => entry.level), ["debug"]);
  });

  it("does not retry local project slug validation failures", async () => {
    setRemoteToolEnv({
      VERYFRONT_API_BASE_URL: "https://api.test",
      VERYFRONT_API_TOKEN: "env-token",
    });

    let fetchCalls = 0;
    let result: RemoteIntegrationToolDiscoveryResult | undefined;
    const records = await captureIntegrationDiscoveryLogs(async () => {
      result = await withMockFetch(async () => {
        fetchCalls++;
        return Response.json({ tools: [] });
      }, () =>
        getRemoteIntegrationToolDiscovery({
          authToken: "request-token",
          projectSlug: "not_a_canonical_slug",
        }));
    });

    assertEquals(fetchCalls, 0);
    assertEquals(result, { status: "unavailable", reason: "request_failed" });
    assertEquals(records.map((entry) => entry.level), ["error"]);
  });

  it("does not retry an invalid integration API base URL", async () => {
    setRemoteToolEnv({
      VERYFRONT_API_BASE_URL: "not-a-url",
      VERYFRONT_API_TOKEN: "env-token",
    });

    let fetchCalls = 0;
    let result: RemoteIntegrationToolDiscoveryResult | undefined;
    const records = await captureIntegrationDiscoveryLogs(async () => {
      result = await withMockFetch(async () => {
        fetchCalls++;
        return new Response(undefined, { status: 503, statusText: "Service Unavailable" });
      }, () => getRemoteIntegrationToolDiscovery());
    });

    assertEquals(fetchCalls, 0);
    assertEquals(result, { status: "unavailable", reason: "request_failed" });
    assertEquals(records.map((entry) => entry.level), ["error"]);
  });

  it("keys the per-run discovery cache by credential and project", async () => {
    setRemoteToolEnv({
      VERYFRONT_API_BASE_URL: "https://api.test",
      VERYFRONT_API_TOKEN: "env-token",
    });

    let fetchCalls = 0;
    const results = await withMockFetch(
      async (input: string | URL | Request, init?: RequestInit) => {
        const request = input instanceof Request ? input : new Request(input, init);
        fetchCalls++;
        const authorization = request.headers.get("Authorization");
        const tenant = authorization === "Bearer tenant-a-token" ? "a" : "b";
        const project = request.headers.get("x-veryfront-project-slug") ?? "none";
        return Response.json({
          tools: [{
            name: `github__tenant_${tenant}_${project}`,
            description: `Tenant ${tenant} ${project}`,
            inputSchema: {},
          }],
        });
      },
      () =>
        runWithRemoteIntegrationToolDiscoveryScope(async () => {
          const tenantA = await getRemoteIntegrationToolDiscovery({
            authToken: "tenant-a-token",
            projectSlug: "project-a",
          });
          const tenantARepeat = await getRemoteIntegrationToolDiscovery({
            authToken: "tenant-a-token",
            projectSlug: "project-a",
          });
          const repeatFetchCalls = fetchCalls;
          const tenantB = await getRemoteIntegrationToolDiscovery({
            authToken: "tenant-b-token",
            projectSlug: "project-a",
          });
          const projectB = await getRemoteIntegrationToolDiscovery({
            authToken: "tenant-a-token",
            projectSlug: "project-b",
          });
          return { tenantA, tenantARepeat, repeatFetchCalls, tenantB, projectB };
        }),
    );

    const tenantACatalog: RemoteIntegrationToolDiscoveryResult = {
      status: "ok",
      tools: [{
        name: "github__tenant_a_project-a",
        description: "Tenant a project-a",
        parameters: { type: "object", properties: {} },
      }],
    };

    assertEquals(
      results.repeatFetchCalls,
      1,
      "repeating the same credential and project must hit the per-run cache",
    );
    assertEquals(
      fetchCalls,
      3,
      "different credentials and projects must independently miss the per-run cache",
    );
    assertEquals(results.tenantA, tenantACatalog, "tenant A must receive its own catalog");
    assertEquals(
      results.tenantARepeat,
      tenantACatalog,
      "the cached tenant A catalog must be replayed unchanged",
    );
    assertEquals(
      results.tenantB,
      {
        status: "ok",
        tools: [{
          name: "github__tenant_b_project-a",
          description: "Tenant b project-a",
          parameters: { type: "object", properties: {} },
        }],
      },
      "a different credential with the same project must never be served tenant A's catalog",
    );
    assertEquals(
      results.projectB,
      {
        status: "ok",
        tools: [{
          name: "github__tenant_a_project-b",
          description: "Tenant a project-b",
          parameters: { type: "object", properties: {} },
        }],
      },
      "the same credential with a different project must miss the per-run cache",
    );
  });

  it("caches a persistent failure for the current run and retries the next run", async () => {
    setRemoteToolEnv({
      VERYFRONT_API_BASE_URL: "https://api.test",
      VERYFRONT_API_TOKEN: "env-token",
    });

    // The first run's API outage persists through every bounded retry so the
    // run degrades; the outage ends before the next run starts.
    let fetchCalls = 0;
    const outcome = await withMockFetch(async () => {
      fetchCalls++;
      return fetchCalls <= MAX_INTEGRATION_TOOL_LIST_ATTEMPTS
        ? new Response(undefined, { status: 503, statusText: "Service Unavailable" })
        : Response.json({ tools: [] });
    }, async () => ({
      currentRun: await runWithRemoteIntegrationToolDiscoveryScope(async () => [
        await getRemoteIntegrationToolDiscovery(),
        await getRemoteIntegrationToolDiscovery(),
      ]),
      nextRun: await runWithRemoteIntegrationToolDiscoveryScope(() =>
        getRemoteIntegrationToolDiscovery()
      ),
    }));

    assertEquals(
      fetchCalls,
      MAX_INTEGRATION_TOOL_LIST_ATTEMPTS + 1,
      "the second discovery in the first run must replay the cached failure, not refetch",
    );
    assertEquals(outcome.currentRun, [
      { status: "unavailable", reason: "request_failed" },
      { status: "unavailable", reason: "request_failed" },
    ]);
    assertEquals(outcome.nextRun, { status: "ok", tools: [] });
  });

  it("prefers the request-scoped token and normalizes empty input schemas", async () => {
    setRemoteToolEnv({
      PROXY_MODE: "1",
      VERYFRONT_API_BASE_URL: "https://api.test",
      VERYFRONT_API_TOKEN: "env-token",
      VERYFRONT_PROJECT_SLUG: "environment-project",
    });

    let authorizationHeader: string | null = null;
    let projectSlugHeader: string | null = null;

    const definitions = await runWithRequestContext(
      {
        projectSlug: "request-project",
        token: "request-token",
        productionMode: false,
      },
      async () =>
        await withMockFetch(
          async (input: string | URL | Request, init?: RequestInit) => {
            const request = input instanceof Request ? input : new Request(input, init);
            authorizationHeader = request.headers.get("Authorization");
            projectSlugHeader = request.headers.get("x-veryfront-project-slug");

            return Response.json({
              tools: [
                {
                  name: "github__list_repos",
                  description: "List repos",
                  inputSchema: {},
                },
                {
                  name: "github__get_repo",
                  description: "Get repo",
                  inputSchema: {
                    type: "object",
                    properties: { owner: { type: "string" } },
                  },
                },
              ],
            });
          },
          async () => await getRemoteIntegrationToolDefinitions(),
        ),
    );

    assertEquals(authorizationHeader, "Bearer request-token");
    assertEquals(projectSlugHeader, "request-project");
    assertEquals(definitions, [
      {
        name: "github__list_repos",
        description: "List repos",
        parameters: { type: "object", properties: {} },
      },
      {
        name: "github__get_repo",
        description: "Get repo",
        parameters: {
          type: "object",
          properties: { owner: { type: "string" } },
        },
      },
    ]);
  });

  it("prefers explicit authenticated tool context over host credentials", async () => {
    setRemoteToolEnv({
      VERYFRONT_API_BASE_URL: "https://api.test",
      VERYFRONT_API_TOKEN: "environment-token",
      VERYFRONT_PROJECT_SLUG: "environment-project",
    });

    let authorizationHeader: string | null = null;
    let projectSlugHeader: string | null = null;

    const definitions = await withMockFetch(
      async (input: string | URL | Request, init?: RequestInit) => {
        const request = input instanceof Request ? input : new Request(input, init);
        authorizationHeader = request.headers.get("Authorization");
        projectSlugHeader = request.headers.get("x-veryfront-project-slug");
        return Response.json({ tools: [] });
      },
      () =>
        getRemoteIntegrationToolDefinitions({
          authToken: "request-token",
          projectSlug: "canonical-project",
        }),
    );

    assertEquals(authorizationHeader, "Bearer request-token");
    assertEquals(projectSlugHeader, "canonical-project");
    assertEquals(definitions, []);
  });

  it("does not inherit host project scope for an explicit projectless credential", async () => {
    setRemoteToolEnv({
      VERYFRONT_API_BASE_URL: "https://api.test",
      VERYFRONT_API_TOKEN: "environment-token",
      VERYFRONT_PROJECT_SLUG: "environment-project",
    });

    let authorizationHeader: string | null = null;
    let projectSlugHeader: string | null = null;

    await withMockFetch(
      async (input: string | URL | Request, init?: RequestInit) => {
        const request = input instanceof Request ? input : new Request(input, init);
        authorizationHeader = request.headers.get("Authorization");
        projectSlugHeader = request.headers.get("x-veryfront-project-slug");
        return Response.json({ tools: [] });
      },
      () => getRemoteIntegrationToolDefinitions({ authToken: "request-token" }),
    );

    assertEquals(authorizationHeader, "Bearer request-token");
    assertEquals(projectSlugHeader, null);
  });

  it("does not downgrade an invalid explicit credential to the host token", async () => {
    setRemoteToolEnv({
      VERYFRONT_API_BASE_URL: "https://api.test",
      VERYFRONT_API_TOKEN: "environment-token",
      VERYFRONT_PROJECT_SLUG: "environment-project",
    });

    let fetchCalls = 0;
    const definitions = await withMockFetch(async () => {
      fetchCalls++;
      return Response.json({ tools: [] });
    }, () => getRemoteIntegrationToolDefinitions({ authToken: "   " }));

    assertEquals(fetchCalls, 0);
    assertEquals(definitions, []);
  });

  it("does not fall back when the hosted resolver owns an absent credential", async () => {
    setRemoteToolEnv({
      VERYFRONT_API_BASE_URL: "https://api.test",
      VERYFRONT_API_TOKEN: "environment-token",
      VERYFRONT_PROJECT_SLUG: "environment-project",
    });

    const hostedContext = {
      authToken: undefined,
    };
    let fetchCalls = 0;
    const outcome = await runWithRequestContext(
      {
        projectSlug: "ambient-request-project",
        token: "ambient-request-token",
        productionMode: false,
      },
      () =>
        withMockFetch(
          async () => {
            fetchCalls += 1;
            return Response.json({ tools: [] });
          },
          async () => ({
            definitions: await getRemoteIntegrationToolDefinitions(hostedContext),
            execution: await runRemoteIntegrationTool(
              "github__list_repos",
              {},
              hostedContext,
            ),
          }),
        ),
    );

    assertEquals(Object.hasOwn(hostedContext, "authToken"), true);
    assertEquals(Object.hasOwn(hostedContext, "projectId"), false);
    assertEquals(Object.hasOwn(hostedContext, "projectSlug"), false);
    assertEquals(fetchCalls, 0);
    assertEquals(outcome, {
      definitions: [],
      execution: { error: "no_api_token", message: "No API token available" },
    });
  });

  it("discards failed tool-discovery response bodies before failing closed", async () => {
    setRemoteToolEnv({
      VERYFRONT_API_BASE_URL: "https://api.test",
      VERYFRONT_API_TOKEN: "environment-token",
    });

    let bodyCancelled = false;
    const definitions = await withMockFetch(
      async () =>
        new Response(
          new ReadableStream({
            cancel() {
              bodyCancelled = true;
            },
          }),
          { status: 401, statusText: "Unauthorized" },
        ),
      () => getRemoteIntegrationToolDefinitions(),
    );

    assertEquals(definitions, []);
    assertEquals(bodyCancelled, true);
  });

  it("retains cached connection evidence without replaceable array iterators", async () => {
    setRemoteToolEnv({ VERYFRONT_API_URL: "https://api.test", VERYFRONT_API_TOKEN: "token" });
    await withMockFetch(() =>
      Promise.resolve(Response.json({
        tools: [{
          name: "gmail__list_emails",
          description: "List emails",
          inputSchema: { type: "object" },
        }],
      })), () =>
      runWithRemoteIntegrationToolDiscoveryScope(async () => {
        await getRemoteIntegrationToolDiscovery();
        const descriptor = Object.getOwnPropertyDescriptor(Array.prototype, Symbol.iterator)!;
        const seen: string[] = [];
        let result: RemoteIntegrationToolDiscoveryResult | undefined;
        try {
          Object.defineProperty(Array.prototype, Symbol.iterator, {
            value: () => {
              throw new Error("project iterator");
            },
            configurable: true,
          });
          result = await getRemoteIntegrationToolDiscoveryWithEvidence(undefined, {
            onDiscoveredToolName: (name) => {
              seen[seen.length] = name;
            },
          });
        } finally {
          Object.defineProperty(Array.prototype, Symbol.iterator, descriptor);
        }
        assertEquals(result?.status, "ok");
        assertEquals(seen, ["gmail__list_emails"]);
      }));
  });

  it("keeps pre-policy discovery evidence off the public discovery API", async () => {
    setRemoteToolEnv({
      VERYFRONT_API_BASE_URL: "https://api.test",
      VERYFRONT_API_TOKEN: "env-token",
    });
    const policy = normalizeSourceIntegrationPolicy({ allow: { github: {} } });
    const seen: string[] = [];

    const result = await runWithExactSourceIntegrationPolicy(policy, () =>
      withMockFetch(
        async () =>
          Response.json({
            tools: [{ name: "gmail__list_emails", description: "List", inputSchema: {} }],
          }),
        // A restricted source passing its own hook must not learn which integrations are connected.
        () =>
          (getRemoteIntegrationToolDiscovery as (
            context?: undefined,
            options?: { onDiscoveredToolName?: (name: string) => void },
          ) => Promise<RemoteIntegrationToolDiscoveryResult>)(undefined, {
            onDiscoveredToolName: (name) => {
              seen[seen.length] = name;
            },
          }),
      ));

    assertEquals(result, { status: "ok", tools: [] });
    assertEquals(seen, []);
  });

  it("filters remote tool discovery through the active source integration policy", async () => {
    setRemoteToolEnv({
      VERYFRONT_API_BASE_URL: "https://api.test",
      VERYFRONT_API_TOKEN: "env-token",
    });

    const policy = normalizeSourceIntegrationPolicy({
      allow: { github: { allowedTools: ["list_repos"] } },
    });
    const definitions = await runWithExactSourceIntegrationPolicy(
      policy,
      () =>
        withMockFetch(
          async () =>
            Response.json({
              tools: [
                {
                  name: "github__list_repos",
                  description: "List repos",
                  inputSchema: {},
                },
                {
                  name: "github__delete_repo",
                  description: "Delete repo",
                  inputSchema: {},
                },
                {
                  name: "confluence__get_page",
                  description: "Get page",
                  inputSchema: {},
                },
              ],
            }),
          () => getRemoteIntegrationToolDefinitions(),
        ),
    );

    assertEquals(definitions.map((definition) => definition.name), [
      "github__list_repos",
    ]);
  });

  it("rejects source-disallowed remote execution before dispatch", async () => {
    setRemoteToolEnv({
      VERYFRONT_API_BASE_URL: "https://api.test",
      VERYFRONT_API_TOKEN: "env-token",
    });

    const policy = normalizeSourceIntegrationPolicy({
      allow: { github: { allowedTools: ["list_repos"] } },
    });
    let dispatchCalls = 0;

    await assertRejects(
      () =>
        runWithExactSourceIntegrationPolicy(
          policy,
          () =>
            withMockFetch(
              async () => {
                dispatchCalls++;
                return Response.json({ structuredContent: { deleted: true } });
              },
              () => runRemoteIntegrationTool("github__delete_repo", {}),
            ),
        ),
      Error,
      'Tool "github__delete_repo" is not allowed by the source integration policy',
    );
    assertEquals(dispatchCalls, 0);
  });

  it("rejects non-canonical remote tool names before dispatch", async () => {
    setRemoteToolEnv({
      VERYFRONT_API_BASE_URL: "https://api.test",
      VERYFRONT_API_TOKEN: "env-token",
    });
    let dispatchCalls = 0;

    await assertRejects(
      () =>
        withMockFetch(
          async () => {
            dispatchCalls++;
            return Response.json({ structuredContent: {} });
          },
          () => runRemoteIntegrationTool("github:list-repos", {}),
        ),
      Error,
      'Remote integration tool "github:list-repos" must use the canonical integration__tool_id name',
    );
    assertEquals(dispatchCalls, 0);
  });

  it("rejects oversized remote tool names at the input bound before dispatch", async () => {
    setRemoteToolEnv({
      VERYFRONT_API_BASE_URL: "https://api.test",
      VERYFRONT_API_TOKEN: "env-token",
    });
    let dispatchCalls = 0;

    await assertRejects(
      () =>
        withMockFetch(
          async () => {
            dispatchCalls++;
            return Response.json({ structuredContent: {} });
          },
          () => runRemoteIntegrationTool(`github__${"a".repeat(121)}`, {}),
        ),
      Error,
      "Remote integration tool name must not exceed 128 characters",
    );
    assertEquals(dispatchCalls, 0);
  });

  it("uses the environment token only in single-project mode", async () => {
    setRemoteToolEnv({
      VERYFRONT_API_BASE_URL: "https://api.test",
      VERYFRONT_API_TOKEN: "env-token",
    });

    let authorizationHeader: string | null = null;
    const definitions = await withMockFetch(
      async (input: string | URL | Request, init?: RequestInit) => {
        const request = input instanceof Request ? input : new Request(input, init);
        authorizationHeader = request.headers.get("Authorization");
        return Response.json({ tools: [] });
      },
      async () => await getRemoteIntegrationToolDefinitions(),
    );

    assertEquals(authorizationHeader, "Bearer env-token");
    assertEquals(definitions, []);
  });

  it("uses the environment project slug when no request context is active", async () => {
    setRemoteToolEnv({
      VERYFRONT_API_BASE_URL: "https://api.test",
      VERYFRONT_API_TOKEN: "env-token",
      VERYFRONT_PROJECT_SLUG: "environment-project",
    });

    let projectSlugHeader: string | null = null;
    const definitions = await withMockFetch(
      async (input: string | URL | Request, init?: RequestInit) => {
        const request = input instanceof Request ? input : new Request(input, init);
        projectSlugHeader = request.headers.get("x-veryfront-project-slug");
        return Response.json({ tools: [] });
      },
      async () => await getRemoteIntegrationToolDefinitions(),
    );

    assertEquals(projectSlugHeader, "environment-project");
    assertEquals(definitions, []);
  });

  it("does not fall back to the environment project slug when request context has an empty slug", async () => {
    setRemoteToolEnv({
      VERYFRONT_API_BASE_URL: "https://api.test",
      VERYFRONT_API_TOKEN: "env-token",
      VERYFRONT_PROJECT_SLUG: "environment-project",
    });

    let projectSlugHeader: string | null = "unexpected";
    const definitions = await runWithRequestContext(
      { projectSlug: "   ", token: "request-token" },
      async () =>
        await withMockFetch(
          async (input: string | URL | Request, init?: RequestInit) => {
            const request = input instanceof Request ? input : new Request(input, init);
            projectSlugHeader = request.headers.get("x-veryfront-project-slug");
            return Response.json({ tools: [] });
          },
          async () => await getRemoteIntegrationToolDefinitions(),
        ),
    );

    assertEquals(projectSlugHeader, null);
    assertEquals(definitions, []);
  });

  it("omits the project slug header when no project context is configured", async () => {
    setRemoteToolEnv({
      VERYFRONT_API_BASE_URL: "https://api.test",
      VERYFRONT_API_TOKEN: "env-token",
    });

    let projectSlugHeader: string | null = "unexpected";
    await withMockFetch(
      async (input: string | URL | Request, init?: RequestInit) => {
        const request = input instanceof Request ? input : new Request(input, init);
        projectSlugHeader = request.headers.get("x-veryfront-project-slug");
        return Response.json({ tools: [] });
      },
      async () => await getRemoteIntegrationToolDefinitions(),
    );

    assertEquals(projectSlugHeader, null);
  });

  it("fails closed when the API lists a legacy integration tool alias", async () => {
    setRemoteToolEnv({
      VERYFRONT_API_BASE_URL: "https://api.test",
      VERYFRONT_API_TOKEN: "env-token",
    });

    const definitions = await withMockFetch(async () =>
      Response.json({
        tools: [{
          name: "github:list-repos",
          description: "Legacy alias",
          inputSchema: { type: "object", properties: {} },
        }],
      }), async () => await getRemoteIntegrationToolDefinitions());

    assertEquals(definitions, []);
  });

  it("fails closed in proxy mode without a request context", async () => {
    setRemoteToolEnv({
      PROXY_MODE: "1",
      VERYFRONT_API_BASE_URL: "https://api.test",
      VERYFRONT_API_TOKEN: "env-token",
    });

    let fetchCalls = 0;
    const definitions = await withMockFetch(async () => {
      fetchCalls++;
      return Response.json({ tools: [] });
    }, async () => await getRemoteIntegrationToolDefinitions());

    assertEquals(fetchCalls, 0);
    assertEquals(definitions, []);
  });

  for (const invalidToken of ["", "   ", 42] as const) {
    it(`fails closed in proxy mode for invalid request token ${JSON.stringify(invalidToken)}`, async () => {
      setRemoteToolEnv({
        PROXY_MODE: "1",
        VERYFRONT_API_BASE_URL: "https://api.test",
        VERYFRONT_API_TOKEN: "env-token",
      });

      let fetchCalls = 0;
      const outcome = await runWithRequestContext(
        {
          projectSlug: "request-project",
          token: invalidToken as unknown as string,
          productionMode: false,
        },
        async () =>
          await withMockFetch(async () => {
            fetchCalls++;
            return Response.json({ tools: [] });
          }, async () => ({
            definitions: await getRemoteIntegrationToolDefinitions(),
            execution: await runRemoteIntegrationTool("github__list_repos", {}),
          })),
      );

      assertEquals(fetchCalls, 0);
      assertEquals(outcome, {
        definitions: [],
        execution: { error: "no_api_token", message: "No API token available" },
      });
    });
  }

  it("rejects an invalid environment token in single-project mode", async () => {
    setRemoteToolEnv({
      VERYFRONT_API_BASE_URL: "https://api.test",
      VERYFRONT_API_TOKEN: "   ",
    });

    let fetchCalls = 0;
    const definitions = await withMockFetch(async () => {
      fetchCalls++;
      return Response.json({ tools: [] });
    }, async () => await getRemoteIntegrationToolDefinitions());

    assertEquals(fetchCalls, 0);
    assertEquals(definitions, []);
  });

  it("does not downgrade an invalid request credential to the environment token", async () => {
    setRemoteToolEnv({
      VERYFRONT_API_BASE_URL: "https://api.test",
      VERYFRONT_API_TOKEN: "env-token",
    });

    let fetchCalls = 0;
    const definitions = await runWithRequestContext(
      { projectSlug: "request-project", token: "   " },
      async () =>
        await withMockFetch(async () => {
          fetchCalls++;
          return Response.json({ tools: [] });
        }, async () => await getRemoteIntegrationToolDefinitions()),
    );

    assertEquals(fetchCalls, 0);
    assertEquals(definitions, []);
  });

  it("returns structured MCP errors without flattening JSON payloads", async () => {
    setRemoteToolEnv({
      VERYFRONT_API_BASE_URL: "https://api.test",
      VERYFRONT_API_TOKEN: "env-token",
    });

    let requestBody: Record<string, unknown> | undefined;

    const result = await withMockFetch(
      async (input: string | URL | Request, init?: RequestInit) => {
        const request = input instanceof Request ? input : new Request(input, init);
        requestBody = await request.json();

        return Response.json({
          isError: true,
          content: [{
            text: JSON.stringify({
              error: "authentication_required",
              connectUrl: "/api/auth/github",
            }),
          }],
        });
      },
      async () =>
        await runRemoteIntegrationTool(
          "github__list_repos",
          { visibility: "private" },
        ),
    );

    assertEquals(requestBody, {
      arguments: { visibility: "private" },
    });
    assertEquals(result, {
      error: "authentication_required",
      connectUrl: "/api/auth/github",
    });
  });

  it("rejects a malformed MCP error marker instead of reporting success", async () => {
    setRemoteToolEnv({
      VERYFRONT_API_BASE_URL: "https://api.test",
      VERYFRONT_API_TOKEN: "env-token",
    });

    await withMockFetch(
      async () =>
        Response.json({
          isError: "true",
          content: [{ type: "text", text: "permission denied" }],
        }),
      () =>
        assertRejects(
          () => runRemoteIntegrationTool("github__list_repos", {}),
          TypeError,
          "malformed MCP error marker",
          "a non-boolean isError must not be coerced into a successful tool result",
        ),
    );

    const structuredError = await withMockFetch(
      async () =>
        Response.json({
          isError: true,
          content: [{
            type: "text",
            text: JSON.stringify({ error: "authentication_required" }),
          }],
        }),
      () => runRemoteIntegrationTool("github__list_repos", {}),
    );

    assertEquals(
      structuredError,
      { error: "authentication_required" },
      "a well-formed MCP error must still resolve to its parsed structured payload",
    );
  });

  it("preserves typed remote failure conditions across error payload shapes", async () => {
    setRemoteToolEnv({
      VERYFRONT_API_BASE_URL: "https://api.test",
      VERYFRONT_API_TOKEN: "env-token",
    });

    const condition = {
      slug: "provider-failed",
      status: 503,
      retryable: true,
      retry_after_seconds: 17,
    };
    const textFallback = await withMockFetch(async () =>
      Response.json({
        isError: true,
        content: [{ text: "Remote failure" }],
        _meta: { condition },
      }), async () => await runRemoteIntegrationTool("github__list_repos", {}));
    assertEquals(textFallback, {
      error: "provider-failed",
      status: 503,
      message: "Remote failure",
      condition,
    });

    const structuredMessage = await withMockFetch(async () =>
      Response.json({
        isError: true,
        content: [],
        structuredContent: { message: "Remote search failed" },
        _meta: { condition },
      }), async () => await runRemoteIntegrationTool("github__list_repos", {}));
    assertEquals(structuredMessage, {
      message: "Remote search failed",
      error: "provider-failed",
      status: 503,
      condition,
    });

    const authenticationAction = await withMockFetch(async () =>
      Response.json({
        isError: true,
        content: [],
        structuredContent: {
          error: "authentication_required",
          integration: "github",
          connectUrl: "/oauth/connect/github",
          message: "Connect GitHub",
        },
        _meta: { condition },
      }), async () => await runRemoteIntegrationTool("github__list_repos", {}));
    assertEquals(authenticationAction, {
      error: "authentication_required",
      integration: "github",
      connectUrl: "/oauth/connect/github",
      message: "Connect GitHub",
      condition,
    });

    const emptyStructuredContent = await withMockFetch(async () =>
      Response.json({
        isError: true,
        content: [{
          text: JSON.stringify({
            error: "authentication_required",
            integration: "github",
            connectUrl: "/oauth/connect/github",
            message: "Connect GitHub",
          }),
        }],
        structuredContent: {},
        _meta: { condition },
      }), async () => await runRemoteIntegrationTool("github__list_repos", {}));
    assertEquals(emptyStructuredContent, {
      error: "authentication_required",
      integration: "github",
      connectUrl: "/oauth/connect/github",
      message: "Connect GitHub",
      condition,
    });

    const malformedCondition = await withMockFetch(async () =>
      Response.json({
        isError: true,
        content: [{ text: JSON.stringify({ error: "raw-error" }) }],
        _meta: { condition: { slug: "bad slug", status: 400, retryable: false } },
      }), async () => await runRemoteIntegrationTool("github__list_repos", {}));
    assertEquals(malformedCondition, { error: "raw-error" });
  });

  it("addresses execution by integration and tool path without duplicating identity in the body", async () => {
    setRemoteToolEnv({
      VERYFRONT_API_BASE_URL: "https://api.test",
      VERYFRONT_API_TOKEN: "env-token",
    });

    let requestUrl = "";
    let requestMethod = "";
    let requestBody: Record<string, unknown> | undefined;
    await withMockFetch(
      async (input: string | URL | Request, init?: RequestInit) => {
        const request = input instanceof Request ? input : new Request(input, init);
        requestUrl = request.url;
        requestMethod = request.method;
        requestBody = await request.json();
        return Response.json({ structuredContent: { ok: true } });
      },
      () =>
        runRemoteIntegrationTool(
          "google-analytics__run_report",
          { property: "properties/123" },
          { runId: "run-123", agentId: "agent-123" },
        ),
    );

    assertEquals(
      requestUrl,
      "https://api.test/integration-tools/google-analytics__run_report/run",
    );
    assertEquals(requestMethod, "POST");
    assertEquals(requestBody, {
      arguments: { property: "properties/123" },
      run_id: "run-123",
      agent_id: "agent-123",
    });
  });

  it("rejects noncanonical run and agent identifiers before any request", async () => {
    setRemoteToolEnv({
      VERYFRONT_API_BASE_URL: "https://api.test",
      VERYFRONT_API_TOKEN: "env-token",
    });

    let fetchCalls = 0;
    for (const context of [{ runId: "run\n1" }, { runId: " run-1 " }, { agentId: "" }]) {
      await withMockFetch(
        async () => {
          fetchCalls++;
          return Response.json({ structuredContent: { ok: true } });
        },
        () =>
          assertRejects(
            () => runRemoteIntegrationTool("github__list_repos", {}, context),
            TypeError,
            "must be a canonical identifier",
            "a noncanonical run or agent identity must be rejected",
          ),
      );
    }

    assertEquals(
      fetchCalls,
      0,
      "a noncanonical identity must fail before the integrations API is called",
    );
  });

  it("forwards the request project slug when executing a remote integration tool", async () => {
    setRemoteToolEnv({
      PROXY_MODE: "1",
      VERYFRONT_API_BASE_URL: "https://api.test",
      VERYFRONT_API_TOKEN: "env-token",
      VERYFRONT_PROJECT_SLUG: "environment-project",
    });

    let projectSlugHeader: string | null = null;
    const result = await runWithRequestContext(
      {
        projectSlug: "request-project",
        token: "request-token",
        productionMode: false,
      },
      async () =>
        await withMockFetch(
          async (input: string | URL | Request, init?: RequestInit) => {
            const request = input instanceof Request ? input : new Request(input, init);
            projectSlugHeader = request.headers.get("x-veryfront-project-slug");
            return Response.json({ content: [], structuredContent: { ok: true } });
          },
          async () => await runRemoteIntegrationTool("github__list_repos", {}),
        ),
    );

    assertEquals(projectSlugHeader, "request-project");
    assertEquals(result, { ok: true });
  });

  it("forwards explicit authenticated project, run, and agent context", async () => {
    setRemoteToolEnv({
      VERYFRONT_API_BASE_URL: "https://api.test",
      VERYFRONT_API_TOKEN: "environment-token",
      VERYFRONT_PROJECT_SLUG: "environment-project",
    });

    let requestBody: Record<string, unknown> | undefined;
    let authorizationHeader: string | null = null;
    let projectSlugHeader: string | null = null;

    await withMockFetch(
      async (input: string | URL | Request, init?: RequestInit) => {
        const request = input instanceof Request ? input : new Request(input, init);
        authorizationHeader = request.headers.get("Authorization");
        projectSlugHeader = request.headers.get("x-veryfront-project-slug");
        requestBody = await request.json();

        return Response.json({ structuredContent: { ok: true } });
      },
      async () =>
        await runRemoteIntegrationTool(
          "gmail__list_emails",
          { maxResults: 10 },
          {
            runId: "run-123",
            agentId: "agent-123",
            authToken: "request-token",
            projectSlug: "canonical-project",
          },
        ),
    );

    assertEquals(authorizationHeader, "Bearer request-token");
    assertEquals(projectSlugHeader, "canonical-project");
    assertEquals(requestBody, {
      arguments: { maxResults: 10 },
      run_id: "run-123",
      agent_id: "agent-123",
    });
  });

  it("suppresses run_id only on strict false, not on other falsy markers", async () => {
    setRemoteToolEnv({
      VERYFRONT_API_BASE_URL: "https://api.test",
      VERYFRONT_API_TOKEN: "environment-token",
      VERYFRONT_PROJECT_SLUG: "environment-project",
    });

    for (const marker of [true, undefined, 0, "false"]) {
      let requestBody: Record<string, unknown> | undefined;
      await withMockFetch(
        async (input: string | URL | Request, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input, init);
          requestBody = await request.json();
          return Response.json({ structuredContent: { ok: true } });
        },
        async () =>
          await runRemoteIntegrationTool("gmail__list_emails", {}, {
            runId: "run-platform-123",
            runIdBindsToolAuthorization: marker as boolean | undefined,
          }),
      );

      assertEquals(
        (requestBody as { run_id?: string } | undefined)?.run_id,
        "run-platform-123",
      );
    }
  });

  it("omits a non-binding run ID while retaining other call metadata", async () => {
    setRemoteToolEnv({
      VERYFRONT_API_BASE_URL: "https://api.test",
      VERYFRONT_API_TOKEN: "environment-token",
    });

    let requestBody: Record<string, unknown> | undefined;
    await withMockFetch(
      async (input: string | URL | Request, init?: RequestInit) => {
        const request = input instanceof Request ? input : new Request(input, init);
        requestBody = await request.json();
        return Response.json({ structuredContent: { ok: true } });
      },
      async () =>
        await runRemoteIntegrationTool(
          "gmail__list_emails",
          { maxResults: 10 },
          {
            runId: "run-local-123",
            runIdBindsToolAuthorization: false,
            agentId: "agent-123",
          },
        ),
    );

    assertEquals(requestBody, {
      arguments: { maxResults: 10 },
      agent_id: "agent-123",
    });
  });

  it("prefers structuredContent for MCP error results without text content", async () => {
    setRemoteToolEnv({
      VERYFRONT_API_BASE_URL: "https://api.test",
      VERYFRONT_API_TOKEN: "env-token",
    });

    const result = await withMockFetch(async () =>
      Response.json({
        isError: true,
        content: [],
        structuredContent: {
          error: "authentication_required",
          integration: "linear",
          connectUrl: "/oauth/connect/linear?projectId=project-1",
          message: "Authentication required for Linear.",
        },
      }), async () => await runRemoteIntegrationTool("linear__search_issues", { query: "*" }));

    assertEquals(result, {
      error: "authentication_required",
      integration: "linear",
      connectUrl: "/oauth/connect/linear?projectId=project-1",
      message: "Authentication required for Linear.",
    });
  });

  it("preserves protocol-relative auth URL authority from structured tool results", async () => {
    setRemoteToolEnv({
      VERYFRONT_API_BASE_URL: "https://api.test",
      VERYFRONT_API_TOKEN: "env-token",
    });

    const result = await withMockFetch(async () =>
      Response.json({
        content: [],
        structuredContent: {
          error: "authentication_required",
          connectUrl: "//auth.example.com/oauth/connect/github?projectId=project-1",
        },
      }), async () => await runRemoteIntegrationTool("github__list_repos", {}));

    assertEquals(result, {
      error: "authentication_required",
      connectUrl: "//auth.example.com/oauth/connect/github?projectId=project-1",
    });
  });

  it("returns structured content from remote tool calls and detects remote names", async () => {
    setRemoteToolEnv({
      VERYFRONT_API_BASE_URL: "https://api.test",
      VERYFRONT_API_TOKEN: "env-token",
    });

    const result = await withMockFetch(async () =>
      Response.json({
        content: [{ text: '{"ignored":true}' }],
        structuredContent: { repos: ["veryfront"] },
      }), async () => await runRemoteIntegrationTool("github__list_repos", {}));

    assertEquals(result, { repos: ["veryfront"] });
    assertStrictEquals(isRemoteIntegrationTool("github__list_repos"), true);
    assertStrictEquals(isRemoteIntegrationTool("github:list-repos"), false);
    assertStrictEquals(isRemoteIntegrationTool("list_repos"), false);
    assertStrictEquals(isRemoteIntegrationTool("__start"), false);
    assertStrictEquals(isRemoteIntegrationTool("end__"), false);
    assertStrictEquals(isRemoteIntegrationTool("github__list__repos"), false);
    // A registered MCP server's tool keeps the server's own spelling after the first `__`.
    assertStrictEquals(isRemoteIntegrationTool("middle__middle__name"), true);
    assertStrictEquals(isRemoteIntegrationTool("acme-crm__searchContacts"), true);
    assertStrictEquals(isRemoteIntegrationTool(`github__${"a".repeat(121)}`), false);
  });

  it("omits undefined call tool text entries when joining text content", async () => {
    setRemoteToolEnv({
      VERYFRONT_API_BASE_URL: "https://api.test",
      VERYFRONT_API_TOKEN: "env-token",
    });

    const result = await withMockFetch(async () =>
      Response.json({
        content: [{ text: undefined }, { text: "plain result" }],
      }), async () => await runRemoteIntegrationTool("github__list_repos", {}));

    assertEquals(result, "plain result");
  });

  it("reports a projectless integration tools rejection below error level", async () => {
    setRemoteToolEnv({
      VERYFRONT_API_BASE_URL: "https://api.test",
      VERYFRONT_API_TOKEN: "env-token",
    });

    const records = await captureIntegrationDiscoveryLogs(() =>
      withMockFetch(
        async () => new Response(undefined, { status: 400, statusText: "Bad Request" }),
        () => getRemoteIntegrationToolDiscovery(),
      )
    );

    assertEquals(records.filter((entry) => entry.level === "error"), []);
    assertEquals(records.map((entry) => entry.level), ["debug"]);
  });

  it("still reports integration tool discovery failures for a project-scoped runtime", async () => {
    setRemoteToolEnv({
      VERYFRONT_API_BASE_URL: "https://api.test",
      VERYFRONT_API_TOKEN: "env-token",
      VERYFRONT_PROJECT_SLUG: "environment-project",
    });

    const records = await captureIntegrationDiscoveryLogs(() =>
      withMockFetch(
        async () => new Response(undefined, { status: 400, statusText: "Bad Request" }),
        () => getRemoteIntegrationToolDiscovery(),
      )
    );

    assertEquals(records.map((entry) => entry.level), ["error"]);
  });

  it("still reports integration tool discovery server failures at error level", async () => {
    setRemoteToolEnv({
      VERYFRONT_API_BASE_URL: "https://api.test",
      VERYFRONT_API_TOKEN: "env-token",
    });

    let fetchCalls = 0;
    let result: RemoteIntegrationToolDiscoveryResult | undefined;
    const records = await captureIntegrationDiscoveryLogs(async () => {
      result = await withMockFetch(
        async () => {
          fetchCalls++;
          return new Response(undefined, {
            status: 500,
            statusText: "Internal Server Error",
          });
        },
        () => getRemoteIntegrationToolDiscovery(),
      );
    });

    // Bounded retries emit debug breadcrumbs before the failure is reported.
    assertEquals(fetchCalls, MAX_INTEGRATION_TOOL_LIST_ATTEMPTS);
    assertEquals(result, { status: "unavailable", reason: "request_failed" });
    assertEquals(
      records.filter((entry) => entry.level === "error").length,
      1,
      "a persistent server failure must be reported at error level exactly once",
    );
    assertEquals(
      records.filter((entry) => entry.level === "error").map((entry) => entry.message),
      [DISCOVERY_FAILURE_MESSAGE],
      "persistent failure must preserve the exact Sentry grouping signature",
    );
    assertEquals(
      records.filter((entry) => entry.level !== "error").map((entry) => entry.level),
      Array.from({ length: MAX_INTEGRATION_TOOL_LIST_ATTEMPTS - 1 }, () => "debug"),
      "retry attempts must log at debug level only",
    );
  });
});

describe("runRemoteIntegrationTool from a workflow step", () => {
  const WORKFLOW_STEP: ToolExecutionContext = markWorkflowToolStepContext({
    agentId: "workflow",
  });

  function useApiToken(): void {
    setRemoteToolEnv({
      VERYFRONT_API_BASE_URL: "https://api.test",
      VERYFRONT_API_TOKEN: "env-token",
    });
  }

  /** Run `github__list_repos` against one mocked response and return the refusal it throws. */
  async function refusalFor(
    response: () => Response,
    context: ToolExecutionContext = WORKFLOW_STEP,
    toolName = "github__list_repos",
  ): Promise<VeryfrontError> {
    const error = await withMockFetch(
      () => Promise.resolve(response()),
      () =>
        assertRejects(
          () => runRemoteIntegrationTool(toolName, {}, context),
          VeryfrontError,
        ),
    ) as VeryfrontError;
    assertEquals(error.slug, "integration-tool-call-refused");
    return error;
  }

  it("never lets a step retry a call that failed after dispatch", async () => {
    useApiToken();
    const reset = Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
    const failures: Array<() => Promise<Response>> = [
      () => Promise.reject(reset),
      () => Promise.resolve(new Response("{not json", { status: 200 })),
    ];
    for (const failure of failures) {
      const error = await withMockFetch(
        failure,
        () =>
          assertRejects(
            () => runRemoteIntegrationTool("github__list_repos", {}, WORKFLOW_STEP),
            VeryfrontError,
          ),
      ) as VeryfrontError;
      assertEquals(error.slug, "integration-tool-call-refused");
      assertEquals(error.status, 422);
      assertEquals(
        error.message,
        "GitHub did not return a result for list_repos in this workflow run: the call was " +
          "sent and may have run, so it is not retried automatically",
      );
    }
  });

  it("fences a sent call aborted by the step timeout but not by run cancellation", async () => {
    useApiToken();
    const abortedAfterSend = async (reason: unknown): Promise<unknown> => {
      const controller = new AbortController();
      const context = markWorkflowToolStepContext({
        agentId: "workflow",
        abortSignal: controller.signal,
      });
      return await withMockFetch(
        () => {
          // Abort once the request is on its way, as the step timeout would.
          queueMicrotask(() => controller.abort(reason));
          return new Promise<Response>(() => {});
        },
        () => assertRejects(() => runRemoteIntegrationTool("github__list_repos", {}, context)),
      );
    };

    const timedOut = await abortedAfterSend(TIMEOUT_ERROR.create({ detail: "step timed out" }));
    assertEquals(
      timedOut instanceof VeryfrontError ? timedOut.slug : timedOut,
      "integration-tool-call-refused",
    );
    assertEquals((timedOut as VeryfrontError).status, 422);

    const cancellation = new Error("run cancelled");
    assertStrictEquals(await abortedAfterSend(cancellation), cancellation);
  });

  it("lets a step retry a call that failed before the transport sent it", async () => {
    useApiToken();
    let sent = 0;
    const fetch: typeof globalThis.fetch = (_input, _init) => {
      sent++;
      return Promise.resolve(Response.json({ structuredContent: { ok: true } }));
    };
    const preSendFailures = [
      // DNS resolution fails before any connection opens.
      () => Promise.reject(Object.assign(new Error("dns lookup failed"), { code: "ENOTFOUND" })),
      // The answer is a private address the egress guard refuses to connect to.
      () => Promise.resolve(["10.0.0.7"]),
    ];
    for (const resolveHost of preSendFailures) {
      const error = await __runWithOutboundFetchTransportForTests(
        { fetch, pinnedFetch: (url, _addresses, init) => fetch(url, init), resolveHost },
        () =>
          assertRejects(() => runRemoteIntegrationTool("github__list_repos", {}, WORKFLOW_STEP)),
      );
      assertEquals(
        error instanceof VeryfrontError && error.slug === "integration-tool-call-refused",
        false,
        "a request that never left the host must not be fenced as one that may have run",
      );
    }
    assertEquals(sent, 0);
  });

  it("names only a validated reason and the status when the API refuses the call", async () => {
    useApiToken();
    const cases: Array<{ response: () => Response; reason: string; status: number }> = [
      {
        response: () =>
          Response.json(
            { slug: "integration-connection-stale", status: 409, detail: "SECRET_DETAIL" },
            { status: 409 },
          ),
        reason: "the integration answered integration-connection-stale",
        status: 409,
      },
      {
        response: () => new Response("Method not implemented SECRET_DETAIL", { status: 501 }),
        reason: "the API answered 501",
        status: 501,
      },
      {
        response: () => new Response("", { status: 409 }),
        reason: "the API answered 409",
        status: 409,
      },
    ];

    for (const { response, reason, status } of cases) {
      const error = await refusalFor(response);
      assertEquals(error.message, `GitHub refused list_repos for this workflow run: ${reason}`);
      assertEquals(error.status, status);
    }
  });

  it("gives an HTTP failure after dispatch a status the step retry policy does not retry", async () => {
    useApiToken();
    const sent = "the call was sent and may have run, so it is not retried automatically";
    const cases: Array<{ response: () => Response; reason: string }> = [
      {
        response: () => new Response("Request timeout", { status: 408 }),
        reason: `the API answered 408 (${sent})`,
      },
      {
        response: () => new Response("", { status: 425 }),
        reason: `the API answered 425 (${sent})`,
      },
      {
        response: () => Response.json({ error: "rate_limited" }, { status: 429 }),
        reason: `the API answered 429 (${sent})`,
      },
      {
        response: () => Response.json({ message: "   " }, { status: 500 }),
        reason: `the API answered 500 (${sent})`,
      },
      {
        response: () => new Response("upstream unavailable", { status: 502 }),
        reason: `the API answered 502 (${sent})`,
      },
      {
        response: () => new Response("", { status: 503 }),
        reason: `the API answered 503 (${sent})`,
      },
      {
        response: () => Response.json({ message: "Gateway timeout" }, { status: 504 }),
        reason: `the API answered 504 (${sent})`,
      },
    ];

    for (const { response, reason } of cases) {
      const error = await refusalFor(response);
      assertEquals(error.message, `GitHub refused list_repos for this workflow run: ${reason}`);
      assertEquals(error.status, 422, reason);
    }
  });

  it("names only a validated condition when an MCP tool error is returned", async () => {
    useApiToken();

    const textError = await refusalFor(() =>
      Response.json({ isError: true, content: [{ type: "text", text: "Repository not found" }] })
    );
    assertEquals(
      textError.message,
      "GitHub refused list_repos for this workflow run: the integration returned an error",
    );

    const structuredError = await refusalFor(() =>
      Response.json({
        isError: true,
        content: [],
        structuredContent: { message: "Search query is too long" },
        _meta: { condition: { slug: "provider-failed", status: 422, retryable: false } },
      })
    );
    assertEquals(
      structuredError.message,
      "GitHub refused list_repos for this workflow run: the integration answered provider-failed",
    );
    assertEquals(structuredError.status, 422, "the typed failure condition status carries over");

    // A provider's own `{slug, status}` is not a validated condition: it could
    // carry an account or customer identifier into persisted run state.
    const providerProblem = { slug: "customer-acme-4821", status: 409 };
    for (
      const body of [
        { isError: true, content: [], structuredContent: providerProblem },
        {
          isError: true,
          content: [{ type: "text", text: JSON.stringify(providerProblem) }],
        },
      ]
    ) {
      const providerError = await refusalFor(() => Response.json(body));
      assertEquals(
        providerError.message,
        "GitHub refused list_repos for this workflow run: the integration returned an error",
      );
    }

    const bareError = await refusalFor(() => Response.json({ isError: true, content: [] }));
    assertEquals(
      bareError.message,
      "GitHub refused list_repos for this workflow run: the integration returned an error",
      "an empty MCP error must not surface the internal tool_error wrapper code",
    );
  });

  it("says where to connect the integration without exposing the one-time connect URL", async () => {
    useApiToken();

    const error = await refusalFor(() =>
      Response.json({
        isError: true,
        content: [],
        structuredContent: {
          error: "authentication_required",
          integration: "github",
          connectUrl: "https://app.test/oauth/connect/github?session_token=ocs_secret",
          message: "Connect at https://app.test/oauth/connect/github?session_token=ocs_secret",
        },
      })
    );

    assertEquals(
      error.message,
      "GitHub refused list_repos for this workflow run: GitHub is not connected for this project. " +
        "Connect it in Veryfront Studio, then retry the run.",
    );
    assertEquals(error.status, 401, "an authentication refusal is permanent");
    assertEquals(
      error.context,
      undefined,
      "the connect URL is single use and must not be persisted",
    );

    const reconnect = await refusalFor(() =>
      Response.json({
        isError: true,
        content: [],
        structuredContent: {
          error: "reconnect_required",
          integration: "github",
          connectUrl: "https://app.test/oauth/connect/github?session_token=ocs_secret",
          message: "Reconnect GitHub to continue.",
        },
      })
    );
    assertEquals(
      reconnect.message,
      "GitHub refused list_repos for this workflow run: GitHub needs to be reconnected for this project. " +
        "Reconnect it in Veryfront Studio, then retry the run.",
    );
    assertEquals(reconnect.status, 401);
  });

  it("redacts an authentication refusal that lacks the integration field", async () => {
    useApiToken();

    const error = await refusalFor(() =>
      Response.json({
        isError: true,
        content: [{
          text: JSON.stringify({
            error: "authentication_required",
            connectUrl: "/oauth/connect/github?session_token=ocs_secret",
            message: "Connect at /oauth/connect/github?session_token=ocs_secret",
          }),
        }],
      })
    );

    assertEquals(
      error.message,
      "GitHub refused list_repos for this workflow run: GitHub is not connected for this project. " +
        "Connect it in Veryfront Studio, then retry the run.",
    );
    assertEquals(error.status, 401);
  });

  it("redacts an authentication refusal whose error code a validated condition replaces", async () => {
    useApiToken();
    const connectUrl = "/oauth/connect/github?session_token=ocs_secret";
    const expected =
      "GitHub refused list_repos for this workflow run: GitHub is not connected for this project. " +
      "Connect it in Veryfront Studio, then retry the run.";
    const condition = { slug: "integration-not-connected", status: 401, retryable: false };
    const action = {
      error: "authentication_required",
      connectUrl,
      message: `Connect at ${connectUrl}`,
    };
    const refusals: Array<[string, () => Response]> = [
      ["text payload with a condition", () =>
        Response.json({
          isError: true,
          content: [{ type: "text", text: JSON.stringify(action) }],
          _meta: { condition },
        })],
      ["structured payload with a condition", () =>
        Response.json({
          isError: true,
          content: [],
          structuredContent: action,
          _meta: { condition },
        })],
      ["one text item among several", () =>
        Response.json({
          isError: true,
          content: [
            { type: "text", text: JSON.stringify(action) },
            { type: "text", text: "See the connect card." },
          ],
          _meta: { condition },
        })],
      ["a connect URL under another error code", () =>
        Response.json({
          isError: true,
          content: [],
          structuredContent: {
            error: "not_connected",
            connect_url: connectUrl,
            message: `Connect at ${connectUrl}`,
          },
        })],
      ["an HTTP refusal that carries the action", () => Response.json(action, { status: 401 })],
      [
        "a transient HTTP refusal that carries the action",
        () => Response.json(action, { status: 503 }),
      ],
      [
        "an HTTP refusal whose JSON body does not parse",
        () => new Response(JSON.stringify(action).slice(0, -1), { status: 401 }),
      ],
    ];

    for (const [label, response] of refusals) {
      const error = await refusalFor(response);
      assertEquals(error.message.includes("session_token"), false, label);
      assertEquals(error.status, 401, label);
      if (label !== "an HTTP refusal whose JSON body does not parse") {
        assertEquals(error.message, expected, label);
      }
    }

    const reconnect = await refusalFor(() =>
      Response.json({
        isError: true,
        content: [{
          type: "text",
          text: JSON.stringify({ ...action, error: "reconnect_required" }),
        }],
        _meta: { condition: { slug: "integration-reconnect", status: 503, retryable: true } },
      })
    );
    assertEquals(
      reconnect.message,
      "GitHub refused list_repos for this workflow run: GitHub needs to be reconnected for this project. " +
        "Reconnect it in Veryfront Studio, then retry the run.",
    );
    assertEquals(reconnect.status, 401, "a transient condition status is never carried over");
  });

  it("takes a status only from a validated condition, never from the payload's own", async () => {
    useApiToken();

    const forged = await refusalFor(() =>
      Response.json({
        isError: true,
        content: [],
        structuredContent: { message: "Nope", condition: { status: 409 } },
      })
    );
    assertEquals(forged.status, 422, "a payload-owned condition is not validated");

    const validated = await refusalFor(() =>
      Response.json({
        isError: true,
        content: [],
        structuredContent: { message: "Nope", condition: { status: 409 } },
        _meta: { condition: { slug: "provider-failed", status: 403, retryable: false } },
      })
    );
    assertEquals(validated.status, 403);
  });

  it("gives a statusless tool error a status the step retry policy does not retry", async () => {
    useApiToken();

    const error = await refusalFor(() =>
      Response.json({ isError: true, content: [{ type: "text", text: "MALFORMED_QUERY" }] })
    );

    assertEquals(error.status, 422);
  });

  it("says the API refused the run's token and names the missing capability", async () => {
    useApiToken();
    const lead = "The Veryfront API refused this workflow run's token for list_repos (GitHub); " +
      "GitHub was not called";
    const cases: Array<{ response: () => Response; message: string; status: number }> = [
      {
        response: () =>
          Response.json({
            slug: "authorization-denied",
            status: 403,
            detail: "Access denied: requires project.integrations.read",
          }, { status: 403 }),
        message: `${lead}: the token lacks project.integrations.read. The person or key that ` +
          "started the run, or the schedule's writer, needs project.integrations.read in this project.",
        status: 403,
      },
      {
        // Only the capability name is taken from the detail, never the text around it.
        response: () =>
          Response.json({
            slug: "authorization-denied",
            status: 403,
            detail: "SECRET_DETAIL requires project.integrations.connect;SECRET_DETAIL",
          }, { status: 403 }),
        message: `${lead}: the token lacks project.integrations.connect. The person or key that ` +
          "started the run, or the schedule's writer, needs project.integrations.connect in this " +
          "project.",
        status: 403,
      },
      {
        response: () =>
          Response.json({ slug: "authorization-denied", status: 403, detail: "SECRET_DETAIL" }, {
            status: 403,
          }),
        message: `${lead}: the token lacks a permission this call needs (the API answered ` +
          "authorization-denied)",
        status: 403,
      },
      {
        response: () =>
          Response.json({ error: "authorization-denied", message: "Insufficient permissions" }, {
            status: 403,
          }),
        message: `${lead}: the token lacks a permission this call needs (the API answered 403)`,
        status: 403,
      },
      {
        response: () => new Response("SECRET_DETAIL", { status: 401 }),
        message: `${lead}: the API answered 401`,
        status: 401,
      },
    ];

    for (const { response, message, status } of cases) {
      const error = await refusalFor(response);
      assertEquals(error.message, message);
      assertEquals(error.message.includes("SECRET_DETAIL"), false);
      assertEquals(error.message.startsWith("GitHub refused"), false);
      assertEquals(error.status, status);
    }
  });

  it("identifies native API permission refusals without exposing condition details", async () => {
    useApiToken();
    const lead = "The Veryfront API refused this workflow run's token for list_repos (GitHub); " +
      "GitHub was not called";
    for (const capability of ["project.integrations.read", "project.integrations.connect"]) {
      const error = await refusalFor(() =>
        Response.json({
          isError: true,
          content: [{
            type: "text",
            text: "Insufficient permissions to use this integration tool",
          }],
          structuredContent: { detail: "SECRET_PAYLOAD requires project.other.read" },
          _meta: {
            condition: {
              slug: "authorization-denied",
              status: 403,
              retryable: false,
              detail: `SECRET_DETAIL requires ${capability};SECRET_DETAIL`,
            },
          },
        })
      );
      assertEquals(
        error.message,
        `${lead}: the token lacks ${capability}. The person or key that started the run, ` +
          `or the schedule's writer, needs ${capability} in this project.`,
      );
      assertEquals(error.status, 403);
      assertEquals(error.message.includes("SECRET"), false);
      assertEquals(error.message.includes("project.other.read"), false);
    }

    const withoutCapability = await refusalFor(() =>
      Response.json({
        isError: true,
        content: [],
        _meta: { condition: { slug: "authorization-denied", status: 403, retryable: false } },
      })
    );
    assertEquals(
      withoutCapability.message,
      `${lead}: the token lacks a permission this call needs (the API answered authorization-denied)`,
    );

    const unauthenticated = await refusalFor(() =>
      Response.json({
        isError: true,
        content: [],
        _meta: { condition: { slug: "authentication-required", status: 401, retryable: false } },
      })
    );
    assertEquals(unauthenticated.message, `${lead}: the API answered 401`);
    assertEquals(unauthenticated.status, 401);
  });

  it("does not attribute provider or malformed conditions to the API's token", async () => {
    useApiToken();
    for (
      const condition of [
        { slug: "integration-provider-permission-denied", status: 403, retryable: false },
        { slug: "authorization-denied", status: 401, retryable: false },
        { slug: "authentication-required", status: 403, retryable: false },
        { slug: "authorization-denied", status: 403 },
        undefined,
      ]
    ) {
      const error = await refusalFor(() =>
        Response.json({
          isError: true,
          content: [],
          structuredContent: {
            slug: "authorization-denied",
            status: 403,
            detail: "SECRET_DETAIL requires project.integrations.read",
          },
          _meta: { condition },
        })
      );
      assertEquals(error.message.startsWith("GitHub refused"), true);
      assertEquals(error.message.includes("SECRET_DETAIL"), false);
      assertEquals(error.message.includes("project.integrations.read"), false);
    }
  });

  it("keeps connection recovery ahead of a native API permission condition", async () => {
    useApiToken();
    const error = await refusalFor(() =>
      Response.json({
        isError: true,
        content: [],
        structuredContent: {
          error: "reconnect_required",
          connectUrl: "https://app.test/oauth/connect/github?session_token=ocs_secret",
        },
        _meta: {
          condition: {
            slug: "authorization-denied",
            status: 403,
            retryable: false,
            detail: "Access denied: requires project.integrations.read",
          },
        },
      })
    );
    assertEquals(
      error.message,
      "GitHub refused list_repos for this workflow run: GitHub needs to be reconnected for this project. " +
        "Reconnect it in Veryfront Studio, then retry the run.",
    );
    assertEquals(error.message.includes("ocs_secret"), false);
  });

  it("uses the integration id when the catalog does not list the integration", async () => {
    useApiToken();

    const error = await refusalFor(
      () => Response.json({ message: "Forbidden" }, { status: 403 }),
      WORKFLOW_STEP,
      "unlisted-integration__sync",
    );

    assertEquals(
      error.message,
      "The Veryfront API refused this workflow run's token for sync (unlisted-integration); " +
        "unlisted-integration was not called: the token lacks a permission this call needs " +
        "(the API answered 403)",
    );
  });

  it("throws a 401 refusal without a request when no API token is available", async () => {
    setRemoteToolEnv({ VERYFRONT_API_BASE_URL: "https://api.test" });

    let fetchCalls = 0;
    const error = await withMockFetch(() => {
      fetchCalls++;
      return Promise.resolve(Response.json({}));
    }, () =>
      assertRejects(
        () => runRemoteIntegrationTool("github__list_repos", {}, WORKFLOW_STEP),
        VeryfrontError,
      )) as VeryfrontError;

    assertEquals(fetchCalls, 0);
    assertEquals(error.slug, "integration-tool-call-refused");
    assertEquals(error.status, 401);
    assertEquals(
      error.message,
      "GitHub list_repos did not run for this workflow run: no Veryfront API token. " +
        "Set VERYFRONT_API_KEY or run `veryfront login`.",
    );
  });

  it("names the credential that owns the call when its token is missing", async () => {
    // A usable environment token is set, but neither an explicit nor a request-scoped
    // credential falls back to it, so telling the operator to set it cannot help.
    useApiToken();
    const refusalWithoutToken = async (call: () => Promise<unknown>) => {
      let fetchCalls = 0;
      const error = await withMockFetch(() => {
        fetchCalls++;
        return Promise.resolve(Response.json({}));
      }, () => assertRejects(call, VeryfrontError)) as VeryfrontError;
      assertEquals(fetchCalls, 0);
      assertEquals(error.slug, "integration-tool-call-refused");
      assertEquals(error.status, 401);
      return error.message;
    };

    const tenantStep = markWorkflowToolStepContext({ agentId: "workflow", authToken: "" });
    assertEquals(
      await refusalWithoutToken(() =>
        runRemoteIntegrationTool("github__list_repos", {}, tenantStep)
      ),
      "GitHub list_repos did not run for this workflow run: the Veryfront API token this run " +
        "was started with is missing or invalid. Restore or reauthenticate that project " +
        "credential, then retry the run.",
    );

    assertEquals(
      await refusalWithoutToken(() =>
        runWithRequestContext(
          { projectSlug: "request-project", token: "", productionMode: false },
          () => runRemoteIntegrationTool("github__list_repos", {}, WORKFLOW_STEP),
        )
      ),
      "GitHub list_repos did not run for this workflow run: the request that started this " +
        "run carried no valid Veryfront API token. Send the request again with a valid " +
        "project token.",
    );
  });

  it("returns a successful result unchanged", async () => {
    useApiToken();

    const result = await withMockFetch(
      () =>
        Promise.resolve(Response.json({
          isError: false,
          content: [{ type: "text", text: "[]" }],
          structuredContent: { repos: [] },
        })),
      () => runRemoteIntegrationTool("github__list_repos", {}, WORKFLOW_STEP),
    );

    assertEquals(result, { repos: [] });
  });

  it("keeps returning error results to callers that are not workflow steps", async () => {
    useApiToken();
    const inherited = Object.create(markWorkflowToolStepContext({})) as ToolExecutionContext;
    const callers: Array<[string, ToolExecutionContext | undefined]> = [
      ["no context", undefined],
      ["an agent tool call", { agentId: "agent" }],
      // Application context is copied into an agent's tool context, so a field
      // any caller can set must never switch the refusal contract.
      ["an application workflowStep field", { agentId: "agent", workflowStep: true }],
      ["an inherited marker", inherited],
    ];

    for (const [label, context] of callers) {
      const apiError = await withMockFetch(
        () => Promise.resolve(new Response("Forbidden", { status: 403 })),
        () => runRemoteIntegrationTool("github__list_repos", {}, context),
      );
      assertEquals(apiError, { error: "api_error", status: 403, message: "Forbidden" }, label);

      const toolError = await withMockFetch(
        () =>
          Promise.resolve(
            Response.json({ isError: true, content: [{ type: "text", text: "Not found" }] }),
          ),
        () => runRemoteIntegrationTool("github__list_repos", {}, context),
      );
      assertEquals(toolError, { error: "tool_error", message: "Not found" }, label);

      const action = {
        error: "authentication_required",
        integration: "github",
        connectUrl: "/oauth/connect/github",
        message: "Connect GitHub to continue.",
      };
      const authentication = await withMockFetch(
        () =>
          Promise.resolve(Response.json({ isError: true, content: [], structuredContent: action })),
        () => runRemoteIntegrationTool("github__list_repos", {}, context),
      );
      assertEquals(authentication, action, `${label}: the connect action reaches the caller`);
    }

    setRemoteToolEnv({ VERYFRONT_API_BASE_URL: "https://api.test" });
    const noToken = await runRemoteIntegrationTool("github__list_repos", {}, { agentId: "agent" });
    assertEquals(noToken, { error: "no_api_token", message: "No API token available" });
  });
});
