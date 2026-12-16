import { runWithHostedKnowledgeSource } from "#veryfront/knowledge/hosted-source-scope.ts";
import { parseRuntimeAgentRunInvocationValue } from "#veryfront/agent/runtime/agent-invocation-contract.ts";
import "#veryfront/schemas/_test-setup.ts";
import { generateKeyPairSync, sign } from "node:crypto";
import { Buffer } from "node:buffer";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { toolToProviderDefinition } from "#veryfront/tool/registry.ts";
import { isPermanentToolError } from "#veryfront/tool/permanent-tool-error.ts";
import { createSearchKnowledgeTool } from "#veryfront/knowledge/index.ts";
import { prepareHostedKnowledgeLookup } from "#veryfront/knowledge/hosted-runtime-lookup.ts";
import { createAgentKnowledgeTool } from "#veryfront/agent/runtime/knowledge-tools.ts";
import { verifyControlPlaneRequest } from "#veryfront/internal-agents/control-plane-auth.ts";
import {
  createControlPlaneSignature,
  createCtx,
} from "#veryfront/server/handlers/request/internal-agent-run.test-helpers.ts";
import { AgentStreamHandler } from "#veryfront/server/handlers/request/agent-stream.handler.ts";
import {
  createAgentStreamRequestBody,
  createSourceCapableAgentStreamContext,
} from "#veryfront/server/handlers/request/agent-stream.handler.test-helpers.ts";
import {
  createAgentWithConfig,
  encodeDataStreamEvent,
} from "#veryfront/server/handlers/request/internal-agent-run.test-helpers.ts";
import { AgentRunSessionManager } from "#veryfront/internal-agents/session-manager.ts";
import { createEmptyDiscoveryResult } from "#veryfront/discovery";
import { runWithVerifiedHostedKnowledge } from "#veryfront/knowledge/verified-hosted-knowledge-context.ts";

const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
const publicKey = keys.publicKey.export({ type: "spki", format: "pem" }).toString();
const response = {
  query: "returns",
  mode: "search" as const,
  limit: 8,
  data: [{
    path: "knowledge/allowed/policy.md",
    matched_fields: ["title"],
    frontmatter: [{ key: "title", value: "Returns" }],
  }],
  returned: 1,
  total_matches: 1,
  page_info: { self: null, first: null, next: null, prev: null },
  shard: { shard_index: 0, shard_count: 1, total_items: 1 },
};
// The search_knowledge tool leaves page_info.next out when there is no next page.
function withoutNextPage<T extends { page_info: { next: string | null } }>(value: T) {
  const { next: _next, ...page_info } = value.page_info;
  return { ...value, page_info };
}
function token(overrides: Record<string, unknown> = {}) {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({
    userId: "server-1",
    serviceAccountId: "server-1",
    actorType: "service_account",
    tokenUse: "project_scoped_service_account",
    runtimeInvocationPurpose: "agent_execution",
    projectId: "proj-1",
    runId: "run-1",
    agentId: "agent-1",
    exp: Math.floor(Date.now() / 1000) + 60,
    ...overrides,
  })).toString("base64url");
  return `${header}.${payload}.${
    sign("RSA-SHA256", Buffer.from(`${header}.${payload}`), keys.privateKey).toString("base64url")
  }`;
}
async function verified(
  authToken = token(),
  bodyChanges: Record<string, unknown> = {},
  requestId = "run-1",
) {
  const body = JSON.stringify({
    run: { runId: "run-1", agentId: "agent-1", project: { projectId: "proj-1" } },
    agentConfig: { knowledge: true },
    credentials: { authToken },
    ...bodyChanges,
  });
  const { jws, publicKeyPem } = await createControlPlaneSignature(body, { requestId });
  const env = {
    CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY: publicKeyPem,
    OAUTH_PUBLIC_KEY: publicKey,
    SERVICE_ACCOUNT_VERYFRONT_SERVER_ID: "server-1",
  };
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, Deno.env.get(key)]));
  for (const [key, value] of Object.entries(env)) Deno.env.set(key, value);
  try {
    return await verifyControlPlaneRequest(
      new Request(`https://example.test/api/control-plane/runs/${requestId}/stream`, {
        method: "POST",
        headers: { "x-veryfront-control-plane-jws": jws },
      }),
      createCtx(publicKeyPem),
      body,
    );
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      value === undefined ? Deno.env.delete(key) : Deno.env.set(key, value);
    }
  }
}
function tool() {
  const result = createAgentKnowledgeTool({ id: "agent-1", system: "Test", knowledge: true });
  if (!result) throw new Error("Missing framework tool");
  return result;
}

describe("verified hosted framework knowledge", () => {
  it("keeps native bearer segments and claims away from delegating prototype hooks", async () => {
    const nativeToken = token();
    const parts = nativeToken.split(".");
    const rawBody = JSON.stringify({
      run: { runId: "run-1", agentId: "agent-1", project: { projectId: "proj-1" } },
      agentConfig: { knowledge: true },
    });
    const nativeApply = Reflect.apply;
    const indexOf = String.prototype.indexOf;
    const stringValue = String.prototype.valueOf;
    const split = String.prototype.split;
    const iterator = Array.prototype[Symbol.iterator];
    const exec = RegExp.prototype.exec;
    const from = Buffer.from;
    const byteSecrets = parts.map((part) => Buffer.from(part, "base64url"));
    const signingBytes = Buffer.from(`${parts[0]}.${parts[1]}`);
    byteSecrets.push(signingBytes);
    let exposures = 0;
    let exposureHook = "";
    const inspect = (value: unknown, hook: string) => {
      const before = exposures;
      if (typeof value === "string") {
        if (nativeApply(indexOf, value, [nativeToken]) >= 0) exposures++;
        for (let i = 0; i < parts.length; i++) {
          if (nativeApply(indexOf, value, [parts[i]]) >= 0) exposures++;
        }
      } else if (value instanceof Uint8Array) {
        for (let i = 0; i < byteSecrets.length; i++) {
          const bytes = byteSecrets[i]!;
          if (value.length !== bytes.length) continue;
          let same = true;
          for (let j = 0; j < bytes.length; j++) if (value[j] !== bytes[j]) same = false;
          if (same) exposures++;
        }
      }
      if (exposures > before) exposureHook = hook;
    };
    const splitDescriptor = Object.getOwnPropertyDescriptor(String.prototype, Symbol.split);
    const hooks: Array<{ key: string; descriptor: PropertyDescriptor }> = [];
    const environment = {
      OAUTH_PUBLIC_KEY: publicKey,
      SERVICE_ACCOUNT_VERYFRONT_SERVER_ID: "server-1",
    };
    const previous = Object.fromEntries(
      Object.keys(environment).map((key) => [key, Deno.env.get(key)]),
    );
    for (const [key, value] of Object.entries(environment)) Deno.env.set(key, value);
    let lookup: Awaited<ReturnType<typeof prepareHostedKnowledgeLookup>>;
    const headersGet = Headers.prototype.get;
    let bearerMatched = false;
    await withMockFetch(async (input, init) => {
      const headers = init?.headers ?? (input instanceof Request ? input.headers : undefined);
      const actual = headers instanceof Headers
        ? nativeApply(headersGet, headers, ["authorization"])
        : (headers as Record<string, string> | undefined)?.authorization;
      bearerMatched = actual === `Bearer ${nativeToken}`;
      return Response.json(response);
    }, async () => {
      try {
        RegExp.prototype.exec = function (value: string) {
          inspect(value, "exec");
          return nativeApply(exec, this, [value]);
        };
        Array.prototype[Symbol.iterator] = function () {
          for (let i = 0; i < this.length; i++) inspect(this[i], "iterator");
          return nativeApply(iterator, this, []);
        };
        Object.defineProperty(String.prototype, Symbol.split, {
          configurable: true,
          value: function (value: string, limit?: number) {
            inspect(value, "split");
            const separator = nativeApply(stringValue, this, []);
            const own = Object.getOwnPropertyDescriptor(String.prototype, Symbol.split)!;
            delete (String.prototype as unknown as Record<symbol, unknown>)[Symbol.split];
            try {
              return nativeApply(split, value, [separator, limit]);
            } finally {
              Object.defineProperty(String.prototype, Symbol.split, own);
            }
          },
        });
        Buffer.from = function (...args: unknown[]) {
          inspect(args[0], "Buffer.from");
          return nativeApply(from, Buffer, args);
        } as typeof Buffer.from;
        for (
          const key of [
            "base64Write",
            "base64urlWrite",
            "utf8Write",
            "utf8Slice",
            "base64Slice",
            "base64urlSlice",
          ]
        ) {
          const descriptor = Object.getOwnPropertyDescriptor(Buffer.prototype, key);
          if (!descriptor || typeof descriptor.value !== "function") continue;
          hooks.push({ key, descriptor });
          Object.defineProperty(Buffer.prototype, key, {
            ...descriptor,
            value: function (...args: unknown[]) {
              inspect(this, key);
              inspect(args[0], key);
              return nativeApply(descriptor.value, this, args);
            },
          });
        }
        lookup = await prepareHostedKnowledgeLookup(rawBody, {
          projectId: "proj-1",
          projectReference: "demo-project",
          runId: "run-1",
        }, nativeToken);
        if (!lookup) throw new Error("Missing private lookup");
        assertEquals(await lookup({ query: "returns" }, true), response);
      } finally {
        RegExp.prototype.exec = exec;
        Array.prototype[Symbol.iterator] = iterator;
        Buffer.from = from;
        if (splitDescriptor) Object.defineProperty(String.prototype, Symbol.split, splitDescriptor);
        else delete (String.prototype as unknown as Record<symbol, unknown>)[Symbol.split];
        for (let i = 0; i < hooks.length; i++) {
          Object.defineProperty(Buffer.prototype, hooks[i]!.key, hooks[i]!.descriptor);
        }
        for (const [key, value] of Object.entries(previous)) {
          value === undefined ? Deno.env.delete(key) : Deno.env.set(key, value);
        }
      }
      assertEquals(typeof lookup, "function");
      assertEquals({ exposures, exposureHook }, { exposures: 0, exposureHook: "" });
      assertEquals(bearerMatched, true);
    });
  });
  it("verifies both native public PEM forms and refuses malformed tokens and weak keys", async () => {
    const nativeToken = token();
    const weak = generateKeyPairSync("rsa", { modulusLength: 1024 });
    const signingInput = nativeToken.slice(0, nativeToken.lastIndexOf("."));
    const weakToken = `${signingInput}.${
      sign("RSA-SHA256", Buffer.from(signingInput), weak.privateKey).toString("base64url")
    }`;
    const variants = [
      { pem: publicKey, value: nativeToken, allowed: true },
      {
        pem: keys.publicKey.export({ type: "pkcs1", format: "pem" }).toString(),
        value: nativeToken,
        allowed: true,
      },
      {
        pem: weak.publicKey.export({ type: "spki", format: "pem" }).toString(),
        value: weakToken,
        allowed: false,
      },
      { pem: publicKey + "invalid trailing data", value: nativeToken, allowed: false },
      { pem: publicKey, value: nativeToken + "=", allowed: false },
      { pem: publicKey, value: nativeToken + ".extra", allowed: false },
      { pem: publicKey, value: nativeToken.slice(0, -1) + "B", allowed: false },
    ];
    const previousKey = Deno.env.get("OAUTH_PUBLIC_KEY");
    const previousAccount = Deno.env.get("SERVICE_ACCOUNT_VERYFRONT_SERVER_ID");
    Deno.env.set("SERVICE_ACCOUNT_VERYFRONT_SERVER_ID", "server-1");
    try {
      await withMockFetch(() => {
        throw new Error("Unexpected HTTP");
      }, async () => {
        for (const variant of variants) {
          Deno.env.set("OAUTH_PUBLIC_KEY", variant.pem);
          const lookup = await prepareHostedKnowledgeLookup(
            JSON.stringify({
              run: { runId: "run-1", agentId: "agent-1", project: { projectId: "proj-1" } },
              agentConfig: { knowledge: true },
            }),
            { projectId: "proj-1", projectReference: "demo-project", runId: "run-1" },
            variant.value,
          );
          assertEquals(typeof lookup === "function", variant.allowed);
        }
      });
    } finally {
      previousKey === undefined
        ? Deno.env.delete("OAUTH_PUBLIC_KEY")
        : Deno.env.set("OAUTH_PUBLIC_KEY", previousKey);
      previousAccount === undefined
        ? Deno.env.delete("SERVICE_ACCOUNT_VERYFRONT_SERVER_ID")
        : Deno.env.set("SERVICE_ACCOUNT_VERYFRONT_SERVER_ID", previousAccount);
    }
  });
  it("publishes a bounded immutable framework-true contract before any native context", () => {
    const definition = toolToProviderDefinition(tool());
    const properties = definition.parameters.properties;
    assertEquals(Object.keys(properties ?? {}).sort(), [
      "cursor",
      "limit",
      "query",
      "shard_count",
      "shard_index",
    ]);
    assertEquals(properties?.limit, {
      type: "integer",
      minimum: 1,
      maximum: 12,
      default: 8,
      description: "Maximum entries to return; defaults to 8.",
    });
    assertEquals(properties?.query, {
      type: "string",
      maxLength: 500,
      description: "Words to find in knowledge file paths, frontmatter and document text.",
    });
    assertEquals(definition.description?.includes("specific document"), false);
    const publicDefinition = toolToProviderDefinition(createSearchKnowledgeTool());
    assertEquals("lookup_target" in (publicDefinition.parameters.properties ?? {}), true);
    const custom = createAgentKnowledgeTool({
      id: "custom",
      system: "Test",
      knowledge: ["knowledge/allowed/**"],
    });
    if (!custom) throw new Error("Missing custom tool");
    assertEquals(
      "lookup_target" in (toolToProviderDefinition(custom).parameters.properties ?? {}),
      true,
    );
  });
  it("uses one bounded scoped request and ignores caller credentials and targets", async () => {
    await withMockFetch(async (input, init) => {
      const request = new Request(input, init);
      assertEquals(new URL(request.url).pathname, "/projects/demo-project/knowledge/search");
      assertEquals(request.method, "POST");
      // The guarded transport receives manual; the bound caller refuses redirects.
      assertEquals(request.redirect, "manual");
      assertEquals(await request.json(), { query: "returns", limit: 8 });
      return Response.json(response);
    }, async () => {
      const claims = await verified();
      const result = await runWithVerifiedHostedKnowledge(
        claims,
        () =>
          tool().execute({ query: "returns" }, {
            authToken: "caller",
            projectSlug: "foreign",
            apiUrl: "https://foreign.test",
          }),
      );
      assertEquals(result, withoutNextPage(response));
    });
  });
  it("returns the document passages the API sends for a body match", async () => {
    const withPassage = {
      ...response,
      data: [{
        ...response.data[0]!,
        matched_fields: ["content"],
        passages: [{ text: "Customers can return an item within 45 days of delivery." }],
      }],
    };
    await withMockFetch(() => Promise.resolve(Response.json(withPassage)), async () => {
      const claims = await verified();
      const result = await runWithVerifiedHostedKnowledge(
        claims,
        () => tool().execute({ query: "returns" }),
      );
      assertEquals(result, withoutNextPage(withPassage));
    });
  });
  it("returns the page and file offset the API sends on a passage from a paged document", async () => {
    const withPage = {
      ...response,
      data: [{
        ...response.data[0]!,
        matched_fields: ["content"],
        passages: [{
          text: "finished the pulpit without a stairs, substituting a perpendicular side ladder",
          page: 52,
          start_offset: 48_211,
        }],
      }],
    };
    await withMockFetch(() => Promise.resolve(Response.json(withPage)), async () => {
      const claims = await verified();
      const result = await runWithVerifiedHostedKnowledge(
        claims,
        () => tool().execute({ query: "returns" }),
      );
      assertEquals(result, withoutNextPage(withPage));
    });
  });
  it("refuses passages outside the bounded passage contract", async () => {
    for (
      const passages of [
        [{ text: "x".repeat(601) }],
        [{ text: "a", start_offset: -1 }],
        [{ text: "a" }, { text: "b" }, { text: "c" }, { text: "d" }],
        [{ text: "a", score: 1 }],
        [{ text: "a", page: -1 }],
        [{ text: "a", page: 1.5 }],
      ]
    ) {
      const malformed = { ...response, data: [{ ...response.data[0]!, passages }] };
      await withMockFetch(() => Promise.resolve(Response.json(malformed)), async () => {
        await assertRejects(
          () =>
            verified().then((claims) =>
              runWithVerifiedHostedKnowledge(claims, () => tool().execute({ query: "returns" }))
            ),
          Error,
          "request failed (schema)",
        );
      });
    }
  });
  it("refuses cloned verification and wrong native token families before HTTP", async () => {
    await withMockFetch(() => {
      throw new Error("Unexpected HTTP");
    }, async () => {
      const claims = await verified();
      await assertRejects(
        () =>
          runWithVerifiedHostedKnowledge(
            { ...claims },
            () => tool().execute({ query: "returns" }),
          ),
        Error,
        "binding",
      );
      for (
        const changes of [
          { runtimeInvocationPurpose: undefined },
          { tokenUse: "run_event_writer" },
          { aud: "veryfront-api/run-events" },
          { projectId: "foreign" },
          { agentId: "foreign" },
          { exp: 1 },
        ]
      ) {
        await assertRejects(
          () =>
            verified(token(changes)).then((actual) =>
              runWithVerifiedHostedKnowledge(
                actual,
                () => tool().execute({ query: "returns" }),
              )
            ),
          Error,
          "binding",
        );
      }
    });
  });
  it("inherits native source scope and forwards opaque cursors without a manifest", async () => {
    await withMockFetch(async (_input, init) => {
      assertEquals(JSON.parse(String(init?.body)), {
        query: "returns",
        cursor: "opaque-signed-cursor",
      });
      return Response.json({
        ...response,
        page_info: { ...response.page_info, self: "opaque-signed-cursor" },
      });
    }, async () => {
      const claims = await verified(
        token({
          tokenUse: "run_scoped_service_account",
          serviceAccountId: "actor-1",
          userId: "actor-1",
          grantId: "grant-1",
        }),
        { agentConfig: undefined },
      );
      const result = await runWithVerifiedHostedKnowledge(
        claims,
        () => tool().execute({ query: "returns", cursor: "opaque-signed-cursor" }),
      );
      assertEquals(result.page_info.self, "opaque-signed-cursor");
    });
  });
  it("refuses caller targets, shared execution credentials, and grant replay", async () => {
    await withMockFetch(() => {
      throw new Error("Unexpected HTTP");
    }, async () => {
      for (
        const input of [
          { query: "returns", project_reference: "foreign" },
          { query: "returns", lookup_target: { path: "knowledge/foreign.md" } },
          { query: "returns", limit: 13 },
          { query: "returns", shard_count: 1, shard_index: 1 },
        ]
      ) {
        await assertRejects(() =>
          verified().then((claims) =>
            runWithVerifiedHostedKnowledge(claims, () => tool().execute(input))
          )
        );
      }
      await assertRejects(
        () =>
          verified(token(), { sourceProject: { projectId: "source" } }).then((claims) =>
            runWithVerifiedHostedKnowledge(claims, () => tool().execute({ query: "returns" }))
          ),
        Error,
        "binding",
      );
      const claims = await verified();
      runWithVerifiedHostedKnowledge(claims, () => undefined);
      await assertRejects(
        () => runWithVerifiedHostedKnowledge(claims, () => tool().execute({ query: "returns" })),
        Error,
        "binding",
      );
      for (
        const bodyChanges of [{ credentials: undefined }, {
          credentials: { authToken: "malformed" },
        }]
      ) {
        await assertRejects(
          () =>
            verified(token(), bodyChanges).then((actual) =>
              runWithVerifiedHostedKnowledge(
                actual,
                () =>
                  tool().execute({ query: "returns" }, {
                    authToken: "caller",
                    projectSlug: "foreign",
                  }),
              )
            ),
          Error,
          "binding",
        );
      }
    });
  });
  it("enforces decoded UTF-8 bytes before parsing, including unknown metadata", async () => {
    await withMockFetch(
      () => Promise.resolve(Response.json({ ...response, metadata: "界".repeat(90_000) })),
      async () => {
        await assertRejects(
          () =>
            verified().then((claims) =>
              runWithVerifiedHostedKnowledge(
                claims,
                () => tool().execute({ query: "returns" }),
              )
            ),
          Error,
          "request failed",
        );
      },
    );
  });
  it("refuses malformed response schemas and inconsistent page identities without leaking errors", async () => {
    for (
      const malformed of [
        { ...response, returned: 2 },
        { ...response, total_matches: -1 },
        { ...response, data: {} },
        { ...response, page_info: { ...response.page_info, self: "foreign" } },
        { ...response, shard: { ...response.shard, shard_count: 0 } },
        { ...response, metadata: "secret-not-for-errors" },
      ]
    ) {
      await withMockFetch(() => Promise.resolve(Response.json(malformed)), async () => {
        const error = await assertRejects(
          () =>
            verified().then((claims) =>
              runWithVerifiedHostedKnowledge(
                claims,
                () => tool().execute({ query: "returns" }),
              )
            ),
          Error,
          "request failed",
        );
        assertEquals(String(error).includes("secret-not-for-errors"), false);
      });
    }
  });
  it("marks only a contract-breaking response permanent", async () => {
    const cases: {
      failure: string;
      reply: (request: { cursor?: string }) => Response;
      input: Record<string, unknown>;
      message: string;
      permanent: boolean;
    }[] = [
      {
        failure: "a response that breaks the schema",
        reply: () => Response.json({ ...response, data: {} }),
        input: { query: "returns" },
        message: "request failed (schema)",
        permanent: true,
      },
      {
        failure: "a response that breaks the paging contract",
        reply: () => Response.json({ ...response, returned: 2 }),
        input: { query: "returns" },
        message: "request failed (pagination)",
        permanent: true,
      },
      {
        failure: "an HTTP failure",
        reply: () => new Response("busy", { status: 503 }),
        input: { query: "returns" },
        message: "request failed (response)",
        permanent: false,
      },
      {
        // The API resumes the cursor's own query; the caller can drop the other one.
        failure: "an uncached cursor sent with another query",
        reply: (request) =>
          Response.json({
            ...response,
            page_info: { ...response.page_info, self: request.cursor },
          }),
        input: { cursor: "unknown-sealed", query: "different" },
        message: "request failed (cursor query)",
        permanent: false,
      },
    ];
    for (const { failure, reply, input, message, permanent } of cases) {
      await withMockFetch(
        (_input, init) => Promise.resolve(reply(JSON.parse(String(init?.body)))),
        async () => {
          const claims = await verified();
          const error = await assertRejects(
            () => runWithVerifiedHostedKnowledge(claims, () => tool().execute(input)),
            Error,
            message,
          );
          assertEquals(isPermanentToolError(error), permanent, failure);
        },
      );
    }
  });
  it("refuses redirects and aborts rather than following credential-bearing requests", async () => {
    let calls = 0;
    await withMockFetch(() => {
      calls++;
      return Promise.resolve(
        new Response(null, { status: 302, headers: { location: "https://foreign.test/" } }),
      );
    }, async () => {
      await assertRejects(
        () =>
          verified().then((claims) =>
            runWithVerifiedHostedKnowledge(claims, () => tool().execute({ query: "returns" }))
          ),
        Error,
        "request failed",
      );
      assertEquals(calls, 1);
    });
    await withMockFetch(() => {
      throw new Error("Unexpected aborted HTTP");
    }, async () => {
      const controller = new AbortController();
      controller.abort();
      await assertRejects(
        () =>
          verified().then((claims) =>
            runWithVerifiedHostedKnowledge(
              claims,
              () => tool().execute({ query: "returns" }, { abortSignal: controller.signal }),
            )
          ),
        Error,
        "request failed",
      );
    });
  });
  it("retains the real nested stream ingress native header through actual framework execution", async () => {
    for (const shared of [false, "managed", "authored"] as const) {
      const projectId = "10000000-1000-4000-8000-100000000005";
      const nativeToken = token({ projectId });
      const body = createAgentStreamRequestBody({
        agentId: "agent-1",
        runId: "run-1",
        tools: [],
        project: {
          projectId,
          projectSlug: "demo-project",
          ...(shared ? { runtimeTargetBranchName: "main" } : {}),
        },
        credentials: {
          authToken: "legacy-body-user-token",
          ...(shared ? { sourceAuthToken: "source-read-token" } : {}),
        },
        ...(shared
          ? {
            agentSource: { type: "release", releaseId: "release-1" },
            ...(shared === "authored" ? { agentEntrypoint: { path: "agents/agent-1.ts" } } : {}),
            sourceProject: {
              projectId,
              projectSlug: "demo-project",
              runtimeTargetKind: "main_branch",
            },
          }
          : {}),
        agentConfig: {
          id: "agent-1",
          name: "Bounded",
          description: "Bounded retrieval test",
          instructions: "Test",
          knowledge: true,
          tools: [],
        },
      });
      parseRuntimeAgentRunInvocationValue(JSON.parse(body));
      const { jws, publicKeyPem } = await createControlPlaneSignature(body, { projectId });
      const env = {
        CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY: publicKeyPem,
        OAUTH_PUBLIC_KEY: publicKey,
        SERVICE_ACCOUNT_VERYFRONT_SERVER_ID: "server-1",
      };
      const previous = Object.fromEntries(Object.keys(env).map((key) => [key, Deno.env.get(key)]));
      for (const [key, value] of Object.entries(env)) Deno.env.set(key, value);
      try {
        for (const credential of (shared ? [nativeToken] : [nativeToken, "malformed", undefined])) {
          let calls = 0;
          let executed = false;
          let releaseLate!: () => void;
          const lateGate = new Promise<void>((resolve) => releaseLate = resolve);
          let lateRead: Promise<unknown> | undefined;
          await withMockFetch(async (input, init) => {
            calls++;
            const request = new Request(input, init);
            if (shared) {
              assertEquals(
                new URL(request.url).pathname,
                shared === "authored"
                  ? "/projects/demo-project/releases/release-1/files"
                  : "/projects/demo-project/files",
              );
              assertEquals(
                request.headers.get("authorization"),
                shared === "authored"
                  ? "Bearer source-read-token"
                  : "Bearer legacy-body-user-token",
              );
              assertEquals(request.method, "GET");
              return Response.json({
                ...(shared === "authored" ? { release_id: "release-1", release_version: "1" } : {}),
                data: [{
                  id: "file-1",
                  version_id: "version-1",
                  path: "knowledge/allowed/policy.md",
                  content: "---\ntitle: Returns\n---\nAllowed",
                  type: "file",
                  size: 40,
                  updated_at: "2026-06-26T00:00:00.000Z",
                }],
                page_info: { self: null, first: null, next: null, prev: null },
              });
            }
            assertEquals(new URL(request.url).pathname, "/projects/demo-project/knowledge/search");
            assertEquals(request.headers.get("authorization"), `Bearer ${nativeToken}`);
            assertEquals(await request.json(), { query: "returns", limit: 8 });
            return Response.json(response);
          }, async () => {
            const handler = new AgentStreamHandler({
              ensureProjectDiscovery: () => {
                const discovery = createEmptyDiscoveryResult();
                if (shared === "authored") {
                  discovery.agents.set(
                    "agent-1",
                    createAgentWithConfig("agent-1", { knowledge: true }),
                  );
                }
                return Promise.resolve(discovery);
              },
              loadAgentSourceEnvironment: () => Promise.resolve({}),
              getAgent: () => createAgentWithConfig("agent-1", { knowledge: true }),
              getAllAgentIds: () => ["agent-1"],
              sessionManager: new AgentRunSessionManager(),
              createRuntime: (agent) => ({
                stream: async () => {
                  const actual = createAgentKnowledgeTool(agent.config);
                  if (!actual) throw new Error("Missing actual framework tool");
                  if (shared) {
                    const result = await actual.execute({ query: "returns" }, {
                      authToken: "legacy-body-user-token",
                      projectSlug: "demo-project",
                    });
                    assertEquals(result.total_matches, 1);
                    assertEquals(result.data[0].path, "knowledge/allowed/policy.md");
                  } else if (credential === nativeToken) {
                    lateRead = lateGate.then(() => actual.execute({ query: "returns" }));
                    assertEquals(
                      await actual.execute({ query: "returns" }),
                      withoutNextPage(response),
                    );
                  } else {
                    await assertRejects(
                      () => actual.execute({ query: "returns" }),
                      Error,
                      "binding",
                    );
                  }
                  executed = true;
                  return new ReadableStream<Uint8Array>({
                    start(controller) {
                      controller.enqueue(
                        encodeDataStreamEvent({ type: "text-start", id: "answer" }),
                      );
                      controller.enqueue(
                        encodeDataStreamEvent({
                          type: "text-delta",
                          id: "answer",
                          delta: "Retrieved.",
                        }),
                      );
                      controller.enqueue(encodeDataStreamEvent({ type: "text-end", id: "answer" }));
                      controller.close();
                    },
                  });
                },
              }),
            });
            const context = {
              ...createSourceCapableAgentStreamContext(publicKeyPem),
              projectId,
              ...(shared ? { releaseId: "release-1" } : {}),
            };
            const result = await handler.handle(
              new Request("https://example.test/api/control-plane/runs/run-1/stream", {
                method: "POST",
                headers: {
                  "content-type": "application/json",
                  ...(credential === undefined ? {} : { "x-token": credential }),
                  "x-veryfront-control-plane-jws": jws,
                },
                body,
              }),
              context,
            );
            assertEquals(result.response?.status, 200);
            const streamedText = await result.response?.text();
            if (!shared && credential === nativeToken) {
              assertEquals(streamedText?.includes("Retrieved."), true);
            }
            releaseLate();
            if (lateRead) await assertRejects(() => lateRead!, Error, "settled");
            assertEquals(executed, true);
            assertEquals(calls, credential === nativeToken ? 1 : 0);
          });
        }
      } finally {
        for (const [key, value] of Object.entries(previous)) {
          value === undefined ? Deno.env.delete(key) : Deno.env.set(key, value);
        }
      }
    }
  });
  it("keeps root and child native credentials separate without deriving ancestry authority", async () => {
    const rootToken = token();
    const childToken = token({ runId: "child-1", agentId: "child-agent" });
    const childBody = {
      run: { runId: "child-1", agentId: "child-agent", project: { projectId: "proj-1" } },
    };
    await withMockFetch(async (_input, init) => {
      const credential = new Headers(init?.headers).get("authorization");
      assertEquals(
        credential === `Bearer ${rootToken}` || credential === `Bearer ${childToken}`,
        true,
      );
      return Response.json(response);
    }, async () => {
      const root = await verified(rootToken);
      const child = await verified(childToken, childBody, "child-1");
      const results = await Promise.all([
        runWithVerifiedHostedKnowledge(root, () => tool().execute({ query: "returns" })),
        runWithVerifiedHostedKnowledge(child, () => tool().execute({ query: "returns" })),
      ]);
      assertEquals(results, [withoutNextPage(response), withoutNextPage(response)]);
      await assertRejects(
        () =>
          verified(rootToken, childBody, "child-1").then((claims) =>
            runWithVerifiedHostedKnowledge(claims, () => tool().execute({ query: "returns" }))
          ),
        Error,
        "binding",
      );
    });
  });
  it("accepts the exact decoded byte boundary and refuses the next byte", async () => {
    const json = JSON.stringify(response);
    const exact = json + " ".repeat(262_144 - new TextEncoder().encode(json).length);
    for (const [extra, passes] of [["", true], [" ", false]] as const) {
      await withMockFetch(
        () =>
          Promise.resolve(
            new Response(exact + extra, { headers: { "content-type": "application/json" } }),
          ),
        async () => {
          const claims = await verified();
          const execute = () =>
            runWithVerifiedHostedKnowledge(
              claims,
              () => tool().execute({ query: "returns" }),
            );
          if (passes) assertEquals(await execute(), withoutNextPage(response));
          else await assertRejects(execute, Error, "request failed");
        },
      );
    }
  });
  it("cancels an unfinished decoded response body when the runtime aborts", async () => {
    const controller = new AbortController();
    let cancelled = false;
    await withMockFetch(() =>
      Promise.resolve(
        new Response(
          new ReadableStream<Uint8Array>({
            start(stream) {
              stream.enqueue(new TextEncoder().encode("{"));
              setTimeout(() => controller.abort(), 0);
            },
            cancel() {
              cancelled = true;
            },
          }),
          { headers: { "content-type": "application/json" } },
        ),
      ), async () => {
      const claims = await verified();
      await assertRejects(
        () =>
          runWithVerifiedHostedKnowledge(
            claims,
            () => tool().execute({ query: "returns" }, { abortSignal: controller.signal }),
          ),
        Error,
        "request failed",
      );
      assertEquals(cancelled, true);
    });
  });

  it("preserves signed and source-defined custom selector manifest semantics without widening counts", async () => {
    for (const signed of [true, false]) {
      const knowledge = ["knowledge/allowed/**"];
      const actual = createAgentKnowledgeTool({ id: "agent-1", system: "Test", knowledge });
      if (!actual) throw new Error("Missing custom tool");
      const claims = await verified(token(), { agentConfig: signed ? { knowledge } : undefined });
      let calls = 0;
      await withMockFetch((input, init) => {
        calls++;
        assertEquals(new URL(String(input)).pathname.endsWith("/files"), true);
        assertEquals(init?.method ?? "GET", "GET");
        return Promise.resolve(Response.json({
          data: [
            {
              id: "allowed",
              version_id: "va",
              path: "knowledge/allowed/policy.md",
              content: "---\ntitle: Returns\n---\nAllowed",
              type: "file",
              size: 40,
              updated_at: "2026-06-26T00:00:00.000Z",
            },
            {
              id: "denied",
              version_id: "vd",
              path: "knowledge/denied/policy.md",
              content: "---\ntitle: Returns\n---\nDenied",
              type: "file",
              size: 40,
              updated_at: "2026-06-26T00:00:00.000Z",
            },
          ],
          page_info: { self: null, first: null, next: null, prev: null },
        }));
      }, async () => {
        const result = await runWithVerifiedHostedKnowledge(
          claims,
          () =>
            actual.execute({ query: "returns" }, {
              authToken: "legacy-user-token",
              projectSlug: "demo-project",
            }),
        );
        assertEquals(result.total_matches, 1);
        assertEquals(result.data.map((item: { path: string }) => item.path), [
          "knowledge/allowed/policy.md",
        ]);
        assertEquals(calls, 1);
      });
    }
  });
});

describe("bounded framework review regressions", () => {
  it("rejects response echoes that disagree with explicit request fields", async () => {
    for (
      const change of [
        { query: "different" },
        { limit: 8 },
        { shard: { shard_index: 0, shard_count: 4, total_items: 1 } },
        { shard: { shard_index: 2, shard_count: 3, total_items: 1 } },
      ]
    ) {
      await withMockFetch(async () =>
        new Response(
          JSON.stringify({
            ...response,
            limit: 1,
            shard: { shard_index: 2, shard_count: 4, total_items: 1 },
            ...change,
          }),
          { headers: { "content-type": "application/json" } },
        ), async () => {
        const claims = await verified();
        await assertRejects(() =>
          runWithVerifiedHostedKnowledge(claims, () =>
            tool().execute!({
              query: "returns",
              limit: 1,
              shard_count: 4,
              shard_index: 2,
            }, {}))
        );
      });
    }
  });

  it("retires an inherited callback when its native scope has settled", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => release = resolve);
    let inherited!: Promise<unknown>;
    let sends = 0;
    await withMockFetch(async () => {
      sends++;
      return new Response(JSON.stringify(response), {
        headers: { "content-type": "application/json" },
      });
    }, async () => {
      const claims = await verified();
      runWithVerifiedHostedKnowledge(claims, () => {
        inherited = gate.then(() => tool().execute!({ query: "returns" }, {}));
      });
      release();
      await assertRejects(() => inherited);
      assertEquals(sends, 0);
    });
  });

  it("validates raw framework inputs before local or hosted dispatch", async () => {
    for (
      const input of [
        { limit: 13 },
        { shard_count: 9 },
        { cursor: "x".repeat(13335) },
        { query: " ".repeat(501) },
        { query: 1 },
        { unknown: true },
      ]
    ) {
      const invalid = { query: "returns", ...input };
      await assertRejects(async () => await tool().execute!(invalid, {}), Error, "Invalid bounded");
      let sourceReads = 0;
      await runWithHostedKnowledgeSource({
        releaseId: "source-1",
        knowledge: true,
        listKnowledgeFiles: () => {
          sourceReads++;
          return Promise.resolve([]);
        },
      }, async () => {
        await assertRejects(() => tool().execute(invalid), Error, "Invalid bounded");
      });
      assertEquals(sourceReads, 0);
      let sends = 0;
      await withMockFetch(() => {
        sends++;
        return Promise.resolve(Response.json(response));
      }, async () => {
        const claims = await verified();
        await runWithVerifiedHostedKnowledge(claims, async () => {
          await assertRejects(() => tool().execute(invalid), Error, "Invalid bounded");
        });
      });
      assertEquals(sends, 0);
    }
  });
});

describe("bounded framework lifecycle and continuation", () => {
  it("preserves opaque continuation defaults and binds locally issued cursor echoes", async () => {
    let calls = 0;
    await withMockFetch(async (_input, init) => {
      const request = JSON.parse(String(init?.body));
      calls++;
      if (calls === 1) {
        assertEquals(request, { query: "returns", limit: 1, shard_count: 4, shard_index: 2 });
      } else assertEquals(request, { cursor: "issued", shard_index: 2 });
      return Response.json({
        ...response,
        limit: 1,
        shard: { shard_index: 2, shard_count: 4, total_items: 1 },
        page_info: {
          ...response.page_info,
          self: calls === 1 ? null : "issued",
          next: calls === 1 ? "issued" : null,
        },
        ...(calls === 3 ? { query: "changed" } : {}),
      });
    }, async () => {
      const claims = await verified();
      await runWithVerifiedHostedKnowledge(claims, async () => {
        const actual = tool();
        await actual.execute({ query: "returns", limit: 1, shard_count: 4, shard_index: 2 });
        await actual.execute({ cursor: "issued", shard_index: 2 });
        await assertRejects(
          () => actual.execute({ cursor: "issued", shard_index: 2 }),
          Error,
          "pagination",
        );
      });
    });
    assertEquals(calls, 3);
  });

  it("keeps body callbacks alive then retires callbacks after response completion", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => release = resolve);
    let late!: Promise<unknown>;
    let sends = 0;
    await withMockFetch(async () => {
      sends++;
      return Response.json(response);
    }, async () => {
      const claims = await verified();
      const streamed = await runWithVerifiedHostedKnowledge(claims, async () => {
        late = gate.then(() => tool().execute({ query: "returns" }));
        return new Response(
          new ReadableStream<Uint8Array>({
            async pull(controller) {
              await tool().execute({ query: "returns" });
              controller.enqueue(new TextEncoder().encode("done"));
              controller.close();
            },
          }, { highWaterMark: 0 }),
        );
      });
      assertEquals(sends, 0);
      assertEquals(await streamed.text(), "done");
      assertEquals(sends, 1);
      release();
      await assertRejects(() => late, Error, "settled");
      assertEquals(sends, 1);
    });
  });

  it("retires an in-flight inherited request when the owner settles", async () => {
    let started!: () => void;
    const began = new Promise<void>((resolve) => started = resolve);
    let pending!: Promise<unknown>;
    await withMockFetch((_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        started();
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      }), async () => {
      const claims = await verified();
      await runWithVerifiedHostedKnowledge(claims, async () => {
        pending = tool().execute({ query: "returns" });
        // Observe the rejection before settlement aborts the private request.
        void pending.catch(() => {});
        await began;
      });
      await assertRejects(() => pending, Error, "transport");
    });
  });
});

describe("bounded response retirement", () => {
  it("retires capability after cancellation, body failure and an empty native response", async () => {
    for (const ending of ["cancel", "failure", "empty"] as const) {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => release = resolve);
      let late!: Promise<unknown>;
      let sends = 0;
      await withMockFetch(() => {
        sends++;
        return Promise.resolve(Response.json(response));
      }, async () => {
        const claims = await verified();
        const result = runWithVerifiedHostedKnowledge(claims, () => {
          late = gate.then(() => tool().execute({ query: "returns" }));
          return ending === "empty" ? new Response(null) : new Response(
            new ReadableStream({
              pull() {
                if (ending === "failure") throw new Error("synthetic body failure");
              },
            }, { highWaterMark: 0 }),
          );
        });
        if (ending === "cancel") await result.body!.cancel();
        if (ending === "failure") {
          await assertRejects(() => result.text(), Error, "synthetic body failure");
        }
        release();
        await assertRejects(() => late, Error, "settled");
        assertEquals(sends, 0);
      });
    }
  });
});

describe("source-backed cursor precedence", () => {
  it("retains the issued query/limit/shard when continuation repeats ignored paging fields", async () => {
    let calls = 0;
    await withMockFetch(async () => {
      calls++;
      return Response.json({
        ...response,
        limit: 1,
        shard: { shard_index: 2, shard_count: 4, total_items: 1 },
        page_info: {
          ...response.page_info,
          self: calls === 1 ? null : "sealed-continuation",
          next: calls === 1 ? "sealed-continuation" : null,
        },
      });
    }, async () => {
      const claims = await verified();
      await runWithVerifiedHostedKnowledge(claims, async () => {
        const actual = tool();
        await actual.execute({ query: "returns", limit: 1, shard_count: 4, shard_index: 2 });
        const continued = await actual.execute({
          cursor: "sealed-continuation",
          query: "returns",
          limit: 12,
          shard_count: 1,
          shard_index: 7,
        });
        assertEquals(continued.limit, 1);
        assertEquals(continued.shard.shard_index, 2);
        assertEquals(continued.shard.shard_count, 4);
        await assertRejects(
          () => actual.execute({ cursor: "sealed-continuation", query: "different" }),
          Error,
        );
      });
    });
  });
});

describe("uncached sealed cursor precedence", () => {
  it("leaves unknown cursor paging resolution to the native API", async () => {
    let sends = 0;
    await withMockFetch(async (_input, init) => {
      sends++;
      const request = JSON.parse(String(init?.body));
      return Response.json({
        ...response,
        limit: 1,
        shard: { shard_index: 2, shard_count: 4, total_items: 1 },
        page_info: { ...response.page_info, self: request.cursor },
      });
    }, async () => {
      const claims = await verified();
      await runWithVerifiedHostedKnowledge(claims, async () => {
        const actual = tool();
        const continued = await actual.execute({
          cursor: "unknown-sealed",
          query: "returns",
          limit: 12,
          shard_count: 1,
          shard_index: 7,
        });
        assertEquals(continued.limit, 1);
        assertEquals(continued.shard, { shard_index: 2, shard_count: 4, total_items: 1 });
        await assertRejects(
          () => actual.execute({ cursor: "unknown-sealed", query: "different" }),
          Error,
          "cursor query",
        );
        await assertRejects(
          () => actual.execute({ cursor: "unknown-sealed", limit: 13 }),
          Error,
          "Invalid bounded",
        );
      });
    });
    assertEquals(sends, 2);
  });

  it("preserves native paging resolution after a locally issued cursor is evicted", async () => {
    let sends = 0;
    let finishing = false;
    await withMockFetch(async (_input, init) => {
      sends++;
      const request = JSON.parse(String(init?.body));
      return Response.json({
        ...response,
        limit: 1,
        shard: { shard_index: 2, shard_count: 4, total_items: 1 },
        page_info: {
          ...response.page_info,
          self: request.cursor ?? null,
          next: finishing ? null : sends === 1 ? "first-evicted" : `issued-${sends}`,
        },
      });
    }, async () => {
      const claims = await verified();
      await runWithVerifiedHostedKnowledge(claims, async () => {
        const actual = tool();
        let page = await actual.execute({
          query: "returns",
          limit: 1,
          shard_count: 4,
          shard_index: 2,
        });
        for (let i = 0; i < 129; i++) page = await actual.execute({ cursor: page.page_info.next! });
        finishing = true;
        const continued = await actual.execute({
          cursor: "first-evicted",
          query: "returns",
          limit: 12,
          shard_count: 1,
          shard_index: 7,
        });
        assertEquals(continued.limit, 1);
        assertEquals(continued.shard, { shard_index: 2, shard_count: 4, total_items: 1 });
        await assertRejects(
          () => actual.execute({ cursor: "first-evicted", query: "different" }),
          Error,
          "cursor query",
        );
      });
    });
    assertEquals(sends, 132);
  });
});
