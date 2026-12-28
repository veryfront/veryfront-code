import { parseRuntimeAgentRunInvocationValue } from "#veryfront/agent/runtime/agent-invocation-contract.ts";
import "#veryfront/schemas/_test-setup.ts";
import { generateKeyPairSync, sign } from "node:crypto";
import { Buffer } from "node:buffer";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { toolToProviderDefinition } from "#veryfront/tool/registry.ts";
import { isPermanentToolError } from "#veryfront/tool/permanent-tool-error.ts";
import {
  createSearchKnowledgeTool,
  type ProjectKnowledgeLookupItem,
  type ProjectKnowledgeScopeSelector,
} from "#veryfront/knowledge/index.ts";
import { runWithHostedKnowledgeSource } from "#veryfront/knowledge/hosted-source-scope.ts";
import { logger } from "#veryfront/utils/logger/logger.ts";
import { redactSensitive } from "#veryfront/utils/logger/redact.ts";
import { prepareHostedKnowledgeLookup } from "#veryfront/knowledge/hosted-runtime-lookup.ts";
import { runWithWorkerHelper } from "#veryfront/agent/runtime/worker-helper-credential.ts";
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
import { runWithVerifiedHostedKnowledge as runWithVerifiedHostedKnowledgeContext } from "#veryfront/knowledge/verified-hosted-knowledge-context.ts";
import {
  apiTokenBinding,
  SOURCE_READ_BINDING,
} from "#veryfront/agent/service/token-binding.test-helpers.ts";
function runWithVerifiedHostedKnowledge<T>(
  claims: Parameters<typeof runWithVerifiedHostedKnowledgeContext>[0],
  fn: () => T,
  selector: ProjectKnowledgeScopeSelector = true,
): T {
  return runWithVerifiedHostedKnowledgeContext(claims, fn, selector);
}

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
  // Stamped like the API: the binding for the token's use.
  const binding = apiTokenBinding(overrides.tokenUse ?? "project_scoped_service_account");
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: binding?.type ?? "JWT" }))
    .toString("base64url");
  const payload = Buffer.from(JSON.stringify({
    ...(binding ? { aud: binding.audience } : {}),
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
  helperToken?: string,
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
        headers: {
          "x-veryfront-control-plane-jws": jws,
          ...(helperToken === undefined ? {} : { "x-veryfront-helper-token": helperToken }),
        },
      }),
      createCtx(publicKeyPem),
      body,
    );
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      restoreEnv(key, value);
    }
  }
}
function restoreEnv(key: string, value: string | undefined) {
  if (value === undefined) Deno.env.delete(key);
  else Deno.env.set(key, value);
}

// Keep comparison independent of the iterator and Buffer hooks under test.
function countByteExposures(value: Uint8Array, secrets: readonly Uint8Array[]): number {
  let matches = 0;
  for (let i = 0; i < secrets.length; i++) {
    const bytes = secrets[i]!;
    if (value.length !== bytes.length) continue;
    let same = true;
    for (let j = 0; j < bytes.length; j++) if (value[j] !== bytes[j]) same = false;
    if (same) matches++;
  }
  return matches;
}

function tool() {
  const result = createAgentKnowledgeTool({ id: "agent-1", system: "Test", knowledge: true });
  if (!result) throw new Error("Missing framework tool");
  return result;
}

/** Every credential receipt one hosted knowledge action recorded, at either severity. */
async function credentialReceipts(
  action: () => Promise<unknown>,
): Promise<{ info: unknown[]; debug: unknown[] }> {
  const info: unknown[] = [];
  const debug: unknown[] = [];
  const originalInfo = logger.info;
  const originalDebug = logger.debug;
  logger.info = (_message: string, fields?: unknown) => {
    info.push(fields);
  };
  logger.debug = (_message: string, fields?: unknown) => {
    debug.push(fields);
  };
  try {
    await action();
  } finally {
    logger.info = originalInfo;
    logger.debug = originalDebug;
  }
  // Receipts pass through redaction before anyone reads them, so assert what survives it.
  const receipts = (entries: unknown[]) =>
    entries.filter((fields) =>
      typeof fields === "object" && fields !== null && "requestAuthority" in fields
    ).map((fields) => redactSensitive(fields));
  return { info: receipts(info), debug: receipts(debug) };
}

describe("verified hosted framework knowledge", () => {
  it("keeps native bearer segments and claims away from delegating prototype hooks", async () => {
    for (const shared of [false, true]) {
      const nativeToken = shared ? sharedExecutionToken() : token();
      const sourceToken = shared ? sharedSourceToken() : undefined;
      const parts = nativeToken.split(".");
      if (sourceToken) parts.push(...sourceToken.split("."));
      const rawBody = shared
        ? JSON.stringify(sharedBody(nativeToken, sourceToken))
        : JSON.stringify({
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
      if (sourceToken) {
        const sourceParts = sourceToken.split(".");
        byteSecrets.push(Buffer.from(`${sourceParts[0]}.${sourceParts[1]}`));
      }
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
          exposures += countByteExposures(value, byteSecrets);
        }
        if (exposures > before) exposureHook = hook;
      };
      const splitDescriptor = Object.getOwnPropertyDescriptor(String.prototype, Symbol.split);
      const hooks: Array<{ key: string; descriptor: PropertyDescriptor }> = [];
      const environment = {
        OAUTH_PUBLIC_KEY: publicKey,
        SERVICE_ACCOUNT_VERYFRONT_SERVER_ID: shared ? sharedIds.server : "server-1",
        VERYFRONT_PUBLIC_API_BASE_URL: "https://sdk-shared.example.test",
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
        if (shared) {
          const source = headers instanceof Headers
            ? nativeApply(headersGet, headers, ["x-veryfront-source-authorization"])
            : (headers as Record<string, string> | undefined)?.["x-veryfront-source-authorization"];
          bearerMatched = bearerMatched && source === `Bearer ${sourceToken}`;
        }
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
          lookup = await prepareHostedKnowledgeLookup(
            rawBody,
            {
              projectId: shared ? sharedIds.source : "proj-1",
              projectReference: shared ? "source-project" : "demo-project",
              runId: "run-1",
            },
            nativeToken,
            sourceToken ?? null,
          );
          if (!lookup) throw new Error("Missing private lookup");
          assertEquals(await lookup({ query: "returns" }, true), response);
        } finally {
          RegExp.prototype.exec = exec;
          Array.prototype[Symbol.iterator] = iterator;
          Buffer.from = from;
          if (splitDescriptor) {
            Object.defineProperty(String.prototype, Symbol.split, splitDescriptor);
          } else delete (String.prototype as unknown as Record<symbol, unknown>)[Symbol.split];
          for (let i = 0; i < hooks.length; i++) {
            Object.defineProperty(Buffer.prototype, hooks[i]!.key, hooks[i]!.descriptor);
          }
          for (const [key, value] of Object.entries(previous)) {
            restoreEnv(key, value);
          }
        }
        assertEquals(typeof lookup, "function");
        assertEquals({ exposures, exposureHook }, { exposures: 0, exposureHook: "" });
        assertEquals(bearerMatched, true);
      });
    }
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
      restoreEnv("OAUTH_PUBLIC_KEY", previousKey);
      restoreEnv("SERVICE_ACCOUNT_VERYFRONT_SERVER_ID", previousAccount);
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
  it("uses the scoped helper for hosted knowledge without exposing it in the claims", async () => {
    const helper = token({ scope: ["projects:read", "files:read"] });
    const run = token({ scope: ["projects:read", "files:read", "runs:read"] });
    let usedHelper = false;
    await withMockFetch((input, init) => {
      usedHelper = new Request(input, init).headers.get("authorization") === `Bearer ${helper}`;
      return Promise.resolve(Response.json(response));
    }, async () => {
      const claims = await verified(run, {}, "run-1", helper);
      assertEquals(JSON.stringify(claims).includes(helper), false);
      const result = await runWithVerifiedHostedKnowledge(
        claims,
        () => tool().execute({ query: "returns" }),
      );
      assertEquals(result, withoutNextPage(response));
    });
    assertEquals(usedHelper, true);
  });
  // Without a receipt the swap is invisible on a deployment: this consumer recorded nothing
  // about which credential it carried, so a lookup that used the scoped helper and one that
  // fell back to the run credential read the same from outside (veryfront-issue-inbox#4019).
  // The class must also survive redaction, which masks every key containing "credential".
  it("records a readable receipt naming the credential class of each knowledge request", async () => {
    const run = token({ scope: ["projects:read", "files:read", "runs:read"] });
    const search = (helperToken?: string) =>
      credentialReceipts(() =>
        withMockFetch(() => Promise.resolve(Response.json(response)), async () => {
          const claims = await verified(run, {}, "run-1", helperToken);
          await runWithVerifiedHostedKnowledge(
            claims,
            () => tool().execute({ query: "returns" }),
          );
        })
      );

    const swapped = await search(token({ scope: ["projects:read", "files:read"] }));
    assertEquals(swapped.info, [{
      requestAuthority: "scoped-helper",
      phase: "search",
      projectSlug: "demo-project",
    }]);
    assertEquals(swapped.debug, []);

    // The legacy credential is a debug receipt, so a quiet info log is unambiguous.
    const legacy = await search();
    assertEquals(legacy.info, []);
    assertEquals(legacy.debug, [{
      requestAuthority: "run",
      phase: "search",
      projectSlug: "demo-project",
    }]);
  });

  it("names the worker helper class when a connected child dispatches the request", async () => {
    const run = token({ scope: ["projects:read", "files:read", "runs:read"] });
    const helper = token({ scope: ["projects:read", "files:read"] });
    const child = {
      baseUrl: "https://child.example.test",
      inheritedToken: run,
      runToken: "child-invocation",
      token: "child-helper",
    };
    const receipts = await credentialReceipts(() =>
      withMockFetch(() => Promise.resolve(Response.json(response)), async () => {
        const claims = await verified(run, {}, "run-1", helper);
        await runWithVerifiedHostedKnowledge(
          claims,
          () => runWithWorkerHelper(() => child, () => tool().execute({ query: "returns" })),
        );
      })
    );
    assertEquals(receipts.info, [{
      requestAuthority: "worker-helper",
      phase: "search",
      projectSlug: "demo-project",
    }]);
    assertEquals(receipts.debug, []);
  });

  // A receipt counts requests that went out, not credentials that were selected: an input
  // the binding refuses never reaches the API, so it must leave no receipt behind.
  it("records nothing for a lookup the binding refuses before it sends", async () => {
    const run = token({ scope: ["projects:read", "files:read", "runs:read"] });
    const helper = token({ scope: ["projects:read", "files:read"] });
    let requests = 0;
    const receipts = await credentialReceipts(() =>
      withMockFetch(() => {
        requests++;
        return Promise.resolve(Response.json(response));
      }, async () => {
        const claims = await verified(run, {}, "run-1", helper);
        await assertRejects(() =>
          runWithVerifiedHostedKnowledge(
            claims,
            () => tool().execute({ query: "returns", shard_count: 1, shard_index: 1 }),
          )
        );
      })
    );
    assertEquals({ requests, info: receipts.info, debug: receipts.debug }, {
      requests: 0,
      info: [],
      debug: [],
    });
  });

  it("keeps the signed knowledge search bounded and dispatches with child authority", async () => {
    const run = token({ scope: ["projects:read", "files:read", "runs:read"] });
    const helper = token({ scope: ["projects:read", "files:read"] });
    const child = {
      baseUrl: "https://child.example.test",
      inheritedToken: run,
      runToken: "child-invocation",
      token: "child-helper",
    };
    const calls: Array<[string, boolean]> = [];
    await withMockFetch((input, init) => {
      const request = new Request(input, init);
      calls.push([request.url, request.headers.get("authorization") === "Bearer child-helper"]);
      return Promise.resolve(Response.json(response));
    }, async () => {
      const claims = await verified(run, {}, "run-1", helper);
      await runWithVerifiedHostedKnowledge(
        claims,
        () => runWithWorkerHelper(() => child, () => tool().execute({ query: "returns" })),
      );
    });
    assertEquals(calls, [[
      "https://child.example.test/projects/demo-project/knowledge/search",
      true,
    ]]);
  });
  it("never falls back to run authority for a mismatched helper", async () => {
    let requests = 0;
    await withMockFetch(() => {
      requests++;
      return Promise.resolve(Response.json(response));
    }, async () => {
      const run = token({ scope: ["projects:read", "files:read", "runs:read"] });
      const scope = ["projects:read"];
      for (
        const helper of [
          "",
          "invalid",
          token({ scope, runId: "other-run" }),
          token({ scope, projectId: "other-project" }),
          token({ scope, agentId: "other-agent" }),
          token({ scope, exp: 1 }),
          token({ scope, tokenUse: "run_scoped_service_account", grantId: "other-grant" }),
          token({ scope: [] }),
          token({ scope: ["projects:read", "runs:read"] }),
          token({ scope: ["projects:read", "integrations:write"] }),
        ]
      ) {
        const claims = await verified(run, {}, "run-1", helper);
        await assertRejects(
          async () =>
            await runWithVerifiedHostedKnowledge(
              claims,
              () => tool().execute({ query: "returns" }),
            ),
          Error,
          "Verified hosted knowledge binding is required",
        );
      }
    });
    assertEquals(requests, 0);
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
    for (
      const { knowledge, shared } of [
        { knowledge: true, shared: false },
        { knowledge: true, shared: "managed" },
        { knowledge: true, shared: "authored" },
        { knowledge: { "knowledge/allowed/**": true }, shared: false },
        { knowledge: { "knowledge/allowed/**": true }, shared: "managed" },
        { knowledge: { "knowledge/allowed/**": true }, shared: "authored" },
      ] as const
    ) {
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
          knowledge,
          tools: [],
        },
      });
      parseRuntimeAgentRunInvocationValue(JSON.parse(body), {
        inferenceAuthToken: null,
        sourceAuthToken: shared ? "source-read-token" : null,
      });
      const { jws, publicKeyPem } = await createControlPlaneSignature(body, { projectId });
      const env = {
        CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY: publicKeyPem,
        OAUTH_PUBLIC_KEY: publicKey,
        SERVICE_ACCOUNT_VERYFRONT_SERVER_ID: "server-1",
      };
      const previous = Object.fromEntries(
        Object.keys(env).map((key) => [key, Deno.env.get(key)]),
      );
      for (const [key, value] of Object.entries(env)) Deno.env.set(key, value);
      try {
        for (
          const credential of (shared ? [nativeToken] : [nativeToken, "malformed", undefined])
        ) {
          let calls = 0;
          let executed = false;
          let releaseLate!: () => void;
          const lateGate = new Promise<void>((resolve) => releaseLate = resolve);
          let lateRead: Promise<unknown> | undefined;
          await withMockFetch(async (input, init) => {
            calls++;
            const request = new Request(input, init);
            if (shared) throw new Error("Invalid shared credentials must never fetch");
            assertEquals(
              new URL(request.url).pathname,
              "/projects/demo-project/knowledge/search",
            );
            assertEquals(request.headers.get("authorization"), `Bearer ${nativeToken}`);
            assertEquals(await request.json(), {
              query: "returns",
              limit: 8,
              ...(knowledge === true ? {} : { caller_selector: knowledge }),
            });
            return Response.json(response);
          }, async () => {
            const handler = new AgentStreamHandler({
              ensureProjectDiscovery: () => {
                const discovery = createEmptyDiscoveryResult();
                if (shared === "authored") {
                  discovery.agents.set(
                    "agent-1",
                    createAgentWithConfig("agent-1", { knowledge }),
                  );
                }
                return Promise.resolve(discovery);
              },
              loadAgentSourceEnvironment: () => Promise.resolve({}),
              getAgent: () => createAgentWithConfig("agent-1", { knowledge }),
              getAllAgentIds: () => ["agent-1"],
              sessionManager: new AgentRunSessionManager(),
              createRuntime: (agent) => ({
                stream: async () => {
                  const actual = createAgentKnowledgeTool(agent.config);
                  if (!actual) throw new Error("Missing actual framework tool");
                  if (shared) {
                    await assertRejects(
                      () => actual.execute({ query: "returns" }),
                      Error,
                      "binding",
                    );
                  } else if (credential === nativeToken) {
                    if (knowledge !== true) {
                      const nested = tool();
                      await assertRejects(
                        () => nested.execute({ query: "returns" }),
                        Error,
                        "selector does not match",
                      );
                    }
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
                      controller.enqueue(
                        encodeDataStreamEvent({ type: "text-end", id: "answer" }),
                      );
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
                  ...(shared ? { "x-veryfront-source-token": "source-read-token" } : {}),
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
            assertEquals(calls, !shared && credential === nativeToken ? 1 : 0);
          });
        }
      } finally {
        for (const [key, value] of Object.entries(previous)) {
          restoreEnv(key, value);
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

  it("preserves signed and source-defined custom narrowing before server counts", async () => {
    for (const signed of [true, false]) {
      const knowledge = ["knowledge/allowed/**"];
      const actual = createAgentKnowledgeTool({ id: "agent-1", system: "Test", knowledge });
      if (!actual) throw new Error("Missing custom tool");
      let calls = 0;
      const requests: unknown[] = [];
      await withMockFetch(async (input, init) => {
        calls++;
        const request = new Request(input, init);
        requests.push({ path: new URL(request.url).pathname, body: await request.json() });
        return Response.json(response);
      }, async () => {
        const claims = await verified(token(), { agentConfig: signed ? { knowledge } : undefined });
        const result = await runWithVerifiedHostedKnowledge(
          claims,
          () =>
            actual.execute({ query: "returns" }, {
              authToken: "legacy-user-token",
              projectSlug: "foreign",
            }),
          knowledge,
        );
        assertEquals(result.total_matches, 1);
        assertEquals(result.data.map((item: ProjectKnowledgeLookupItem) => item.path), [
          "knowledge/allowed/policy.md",
        ]);
        assertEquals(calls, 1);
        assertEquals(requests, [{
          path: "/projects/demo-project/knowledge/search",
          body: { query: "returns", limit: 8, caller_selector: knowledge },
        }]);
      });
    }
  });
});

describe("bounded native custom knowledge", () => {
  const selector = { "knowledge/allowed/**": true, "knowledge/allowed/private.md": false };
  const runWithVerifiedHostedKnowledge = <T>(
    claims: Parameters<typeof runWithVerifiedHostedKnowledgeContext>[0],
    fn: () => T,
  ) => runWithVerifiedHostedKnowledgeContext(claims, fn, selector);
  const customTool = () => {
    const result = createAgentKnowledgeTool({ id: "agent-1", system: "Test", knowledge: selector });
    if (!result) throw new Error("Missing custom framework tool");
    return result;
  };
  it("sends the authored selector on search and continuation without downloading a manifest", async () => {
    const requests: Record<string, unknown>[] = [];
    await withMockFetch(async (input, init) => {
      assertEquals(new URL(String(input)).pathname, "/projects/demo-project/knowledge/search");
      const body = JSON.parse(String(init?.body));
      requests.push(body);
      return Response.json({
        ...response,
        page_info: {
          ...response.page_info,
          self: body.cursor ?? null,
          next: body.cursor ? null : "sealed-native-cursor",
        },
      });
    }, async () => {
      const claims = await verified(token(), { agentConfig: { knowledge: selector } });
      await runWithVerifiedHostedKnowledge(claims, async () => {
        const first = await customTool().execute({ query: "returns" });
        await customTool().execute({ query: "returns", cursor: first.page_info.next! });
      });
    });
    assertEquals(requests, [{ query: "returns", limit: 8, caller_selector: selector }, {
      query: "returns",
      cursor: "sealed-native-cursor",
      caller_selector: selector,
    }]);
  });
  it("preserves exact-document content and shard semantics through a distinct bounded operation", async () => {
    const path = "knowledge/allowed/policy.md";
    const document = {
      query: path,
      mode: "search",
      data: [{ ...response.data[0], matched_fields: ["path"], content: "# Exact document" }],
      returned: 1,
      total_matches: 1,
      page_info: response.page_info,
      shard: { shard_index: 1, shard_count: 2, total_items: 180 },
    };
    await withMockFetch(async (input, init) => {
      assertEquals(new URL(String(input)).pathname, "/projects/demo-project/knowledge/document");
      assertEquals(JSON.parse(String(init?.body)), {
        path,
        caller_selector: selector,
        shard_count: 2,
        shard_index: 1,
      });
      return Response.json(document);
    }, async () => {
      const claims = await verified(token(), { agentConfig: { knowledge: selector } });
      const result = await runWithVerifiedHostedKnowledge(
        claims,
        () => customTool().execute({ lookup_target: { path }, shard_count: 2, shard_index: 1 }),
      );
      assertEquals(result, withoutNextPage(document));
    });
  });
  // The exact-document lookup is its own request against its own endpoint, so its receipt
  // names that phase rather than the search it is not (veryfront-issue-inbox#4019).
  it("names the document phase in the credential receipt of an exact lookup", async () => {
    const path = "knowledge/allowed/policy.md";
    const run = token({ scope: ["projects:read", "files:read", "runs:read"] });
    const helper = token({ scope: ["projects:read", "files:read"] });
    const document = {
      query: path,
      mode: "search",
      data: [{ ...response.data[0], matched_fields: ["path"], content: "# Exact document" }],
      returned: 1,
      total_matches: 1,
      page_info: response.page_info,
      shard: { shard_index: 0, shard_count: 1, total_items: 180 },
    };
    const receipts = await credentialReceipts(() =>
      withMockFetch(
        () => Promise.resolve(Response.json(document)),
        async () => {
          const claims = await verified(
            run,
            { agentConfig: { knowledge: selector } },
            "run-1",
            helper,
          );
          await runWithVerifiedHostedKnowledge(
            claims,
            () => customTool().execute({ lookup_target: { path } }),
          );
        },
      )
    );
    assertEquals(receipts.info, [{
      requestAuthority: "scoped-helper",
      phase: "document",
      projectSlug: "demo-project",
    }]);
    assertEquals(receipts.debug, []);
  });
});

describe("native custom document refusal and compatibility", () => {
  const path = "knowledge/allowed/policy.md";
  const selector = { "knowledge/allowed/**": true, "knowledge/allowed/private.md": false };
  const runWithVerifiedHostedKnowledge = <T>(
    claims: Parameters<typeof runWithVerifiedHostedKnowledgeContext>[0],
    fn: () => T,
  ) => runWithVerifiedHostedKnowledgeContext(claims, fn, selector);
  const document = {
    query: path,
    mode: "search",
    data: [{ ...response.data[0], matched_fields: ["path"], content: "# Exact document" }],
    returned: 1,
    total_matches: 1,
    page_info: response.page_info,
    shard: { shard_index: 0, shard_count: 1, total_items: 180 },
  };
  const custom = (knowledge = selector) => {
    const result = createAgentKnowledgeTool({ id: "agent-1", system: "Test", knowledge });
    if (!result) throw new Error("Missing custom framework tool");
    return result;
  };
  it("preserves missing and denied empty envelopes with an independently supplied scoped count", async () => {
    const empty = { ...document, data: [], returned: 0, total_matches: 0 };
    await withMockFetch(() => Promise.resolve(Response.json(empty)), async () => {
      const claims = await verified();
      assertEquals(
        await runWithVerifiedHostedKnowledge(
          claims,
          () => custom().execute({ lookup_target: { path } }),
        ),
        withoutNextPage(empty),
      );
    });
  });
  it("preserves safe noncatalog targets and exact-document queries beyond the search limit", async () => {
    const query = "q".repeat(4096);
    for (const target of ["README.md", "knowledge/asset.png", "knowledge/allowed/policy.md"]) {
      let requests = 0;
      const empty = { ...document, query, data: [], returned: 0, total_matches: 0 };
      await withMockFetch(async (input, init) => {
        requests++;
        assertEquals(new URL(String(input)).pathname, "/projects/demo-project/knowledge/document");
        assertEquals(JSON.parse(String(init?.body)), {
          path: target,
          query,
          caller_selector: selector,
        });
        return Response.json(empty);
      }, async () => {
        const claims = await verified();
        assertEquals(
          await runWithVerifiedHostedKnowledge(
            claims,
            () => custom().execute({ lookup_target: { path: target }, query }),
          ),
          withoutNextPage(empty),
        );
      });
      assertEquals(requests, 1);
    }
  });
  it("keeps search queries bounded independently of the exact-document query allowance", async () => {
    let requests = 0;
    await withMockFetch(() => {
      requests++;
      return Promise.resolve(Response.json(response));
    }, async () => {
      const claims = await verified();
      await assertRejects(() =>
        runWithVerifiedHostedKnowledge(claims, () => custom().execute({ query: "q".repeat(501) }))
      );
    });
    assertEquals(requests, 0);
  });
  it("snapshots authored includes and excludes before later configuration mutation", async () => {
    const mutable = { ...selector }, actual = custom(mutable);
    mutable["knowledge/allowed/private.md"] = true;
    await withMockFetch(async (_input, init) => {
      assertEquals(JSON.parse(String(init?.body)).caller_selector, selector);
      return Response.json(response);
    }, async () => {
      const claims = await verified();
      await runWithVerifiedHostedKnowledge(claims, () => actual.execute({ query: "returns" }));
    });
  });
  it("rejects missing native credentials and invalid targets without any manifest fallback", async () => {
    let requests = 0;
    await withMockFetch(() => {
      requests++;
      return Promise.resolve(Response.json(document));
    }, async () => {
      for (const nativeToken of ["", "malformed"]) {
        const claims = await verified(nativeToken, { agentConfig: { knowledge: selector } });
        await assertRejects(
          () =>
            runWithVerifiedHostedKnowledge(
              claims,
              () => custom().execute({ lookup_target: { path } }),
            ),
          Error,
          "binding",
        );
      }
      for (const target of [{ path: "../private.md" }, { kind: "release", release_id: "caller" }]) {
        const claims = await verified();
        await assertRejects(() =>
          runWithVerifiedHostedKnowledge(claims, () => custom().execute({ lookup_target: target }))
        );
      }
    });
    assertEquals(requests, 0);
  });
  it("refuses unavailable companion, malformed association and oversized documents with one request only", async () => {
    const cases = [
      () => new Response("companion unavailable", { status: 404 }),
      () => Response.json({ ...document, query: "wrong" }),
      () =>
        Response.json({ ...document, data: [{ ...document.data[0], path: "knowledge/other.md" }] }),
      () => Response.json({ ...document, total_matches: 0 }),
      () => Response.json({ ...document, shard: { ...document.shard, shard_count: 2 } }),
      () =>
        Response.json({
          ...document,
          data: [{ ...document.data[0], content: "x".repeat(262144) }],
        }),
    ];
    for (const make of cases) {
      let requests = 0;
      await withMockFetch((input) => {
        requests++;
        assertEquals(new URL(String(input)).pathname, "/projects/demo-project/knowledge/document");
        return Promise.resolve(make());
      }, async () => {
        const claims = await verified();
        await assertRejects(
          () =>
            runWithVerifiedHostedKnowledge(
              claims,
              () => custom().execute({ lookup_target: { path } }),
            ),
          Error,
          "request failed",
        );
      });
      assertEquals(requests, 1);
    }
  });
});

describe("private host selector binding", () => {
  it("preserves existing non-native framework selector construction beyond API request bounds", () => {
    const selector = Array.from(
      { length: 1024 },
      (_, i) => `knowledge/allowed/${"a".repeat(80)}/${i}.md`,
    );
    const actual = createAgentKnowledgeTool({
      id: "legacy-agent",
      system: "Test",
      knowledge: selector,
    });
    assertEquals(typeof actual?.execute, "function");
  });
  it("captures host configuration before source mutation and refuses a nested broader tool", async () => {
    const sourceSelector = { "knowledge/allowed/**": true, "knowledge/allowed/private.md": false };
    const actual = createAgentKnowledgeTool({
      id: "agent-1",
      system: "Test",
      knowledge: sourceSelector,
    });
    if (!actual) throw new Error("Missing custom framework tool");
    let requests = 0;
    await withMockFetch(async (_input, init) => {
      requests++;
      assertEquals(JSON.parse(String(init?.body)).caller_selector, {
        "knowledge/allowed/**": true,
        "knowledge/allowed/private.md": false,
      });
      return Response.json(response);
    }, async () => {
      const claims = await verified(token(), { agentConfig: undefined });
      await runWithVerifiedHostedKnowledgeContext(claims, async () => {
        sourceSelector["knowledge/allowed/private.md"] = true;
        await assertRejects(
          () => tool().execute({ query: "returns" }),
          Error,
          "selector does not match",
        );
        const mutated = createAgentKnowledgeTool({
          id: "agent-1",
          system: "Test",
          knowledge: sourceSelector,
        });
        if (!mutated) throw new Error("Missing mutated tool");
        await assertRejects(
          () => mutated.execute({ query: "returns" }),
          Error,
          "selector does not match",
        );
        assertEquals(await actual.execute({ query: "returns" }), withoutNextPage(response));
      }, sourceSelector);
    });
    assertEquals(requests, 1);
  });
});

const sharedIds = {
  source: "10000000-1000-4000-8000-100000000001",
  execution: "10000000-1000-4000-8000-100000000002",
  release: "10000000-1000-4000-8000-100000000003",
  canonical: "10000000-1000-4000-8000-100000000004",
  server: "10000000-1000-4000-8000-100000000005",
};
/**
 * A source read token stamped like the API, with the source read binding.
 * Override `aud` (or set it to `undefined`) and `typ` to sign another shape.
 */
function sharedSourceToken(
  overrides: Record<string, unknown> = {},
  typ = SOURCE_READ_BINDING.type,
) {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ })).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const payload = Buffer.from(JSON.stringify({
    aud: SOURCE_READ_BINDING.audience,
    userId: sharedIds.server,
    serviceAccountId: sharedIds.server,
    actorType: "service_account",
    tokenUse: "managed_source_read",
    projectId: sharedIds.source,
    sourceReleaseId: sharedIds.release,
    scope: ["projects:read", "files:read"],
    iat: now,
    exp: now + 60,
    ...overrides,
  })).toString("base64url");
  return `${header}.${payload}.${
    sign("RSA-SHA256", Buffer.from(`${header}.${payload}`), keys.privateKey).toString("base64url")
  }`;
}
function sharedExecutionToken(overrides: Record<string, unknown> = {}) {
  return token({
    projectId: sharedIds.execution,
    userId: sharedIds.server,
    serviceAccountId: sharedIds.server,
    workerGeneration: {
      runId: "run-1",
      projectId: sharedIds.execution,
      canonicalRunId: sharedIds.canonical,
      dispatchNonce: sharedIds.release,
      workerId: "worker-1",
      transportRecoveryAttempt: 0,
    },
    ...overrides,
  });
}
/**
 * The source credential a shared body travels with. It is sent as the
 * `x-veryfront-source-token` ingress header, never in the body
 * (veryfront-issue-inbox#4594); a symbol key keeps it out of `JSON.stringify`.
 */
const SHARED_SOURCE = Symbol("shared source token");
function sharedBody(
  execution = sharedExecutionToken(),
  source = sharedSourceToken(),
  knowledge: ProjectKnowledgeScopeSelector = true,
) {
  return {
    run: { runId: "run-1", agentId: "agent-1", project: { projectId: sharedIds.execution } },
    sourceProject: { projectId: sharedIds.source, projectSlug: "source-project" },
    executionProject: { projectId: sharedIds.execution, projectSlug: "execution-project" },
    agentSource: { type: "release", releaseId: sharedIds.release },
    agentConfig: { knowledge },
    credentials: { authToken: execution },
    [SHARED_SOURCE]: source,
  };
}
function sharedSourceOf(body: { [SHARED_SOURCE]?: string }): string | null {
  return body[SHARED_SOURCE] ?? null;
}
async function withSharedHost<T>(fn: () => T | Promise<T>): Promise<T> {
  const env = {
    OAUTH_PUBLIC_KEY: publicKey,
    SERVICE_ACCOUNT_VERYFRONT_SERVER_ID: sharedIds.server,
    VERYFRONT_PUBLIC_API_BASE_URL: "https://sdk-shared.example.test",
  };
  const before = Object.fromEntries(Object.keys(env).map((key) => [key, Deno.env.get(key)]));
  for (const [key, value] of Object.entries(env)) Deno.env.set(key, value);
  try {
    return await fn();
  } finally {
    for (const [key, value] of Object.entries(before)) {
      restoreEnv(key, value);
    }
  }
}

describe("dual-authority shared framework knowledge", () => {
  it("matches the source issuer to the host API origin even with an API path", async () => {
    await withSharedHost(async () => {
      Deno.env.set("VERYFRONT_PUBLIC_API_BASE_URL", "https://sdk-shared.example.test/api");
      const source = sharedSourceToken({ iss: "https://sdk-shared.example.test" });
      assertEquals(typeof await prepareShared(sharedBody(undefined, source)), "function");
    });
  });
  it("keeps source authority separate when the helper carries the worker generation", async () => {
    await withSharedHost(async () => {
      const actor = {
        tokenUse: "run_scoped_service_account",
        userId: "actor-1",
        serviceAccountId: "actor-1",
        grantId: "grant-1",
      };
      const run = sharedExecutionToken({
        ...actor,
        workerGeneration: undefined,
        scope: ["projects:read", "files:read", "runs:read"],
      });
      const source = sharedSourceToken();
      const helper = sharedExecutionToken({ ...actor, scope: ["projects:read", "files:read"] });
      let calls = 0;
      await withMockFetch((input, init) => {
        calls++;
        const request = new Request(input, init);
        assertEquals(
          new URL(request.url).pathname,
          `/runs/${sharedIds.canonical}/knowledge/search`,
        );
        assertEquals(request.headers.get("authorization") === `Bearer ${helper}`, true);
        assertEquals(
          request.headers.get("x-veryfront-source-authorization") === `Bearer ${source}`,
          true,
        );
        return Promise.resolve(Response.json(response));
      }, async () => {
        const claims = await verifyShared(sharedBody(run, source), helper);
        const result = await runWithVerifiedHostedKnowledge(
          claims,
          () => tool().execute({ query: "returns" }),
        );
        assertEquals(result, withoutNextPage(response));
      });
      assertEquals(calls, 1);
    });
  });
  it("never pairs a child credential with a source grant bound to the parent", async () => {
    await withSharedHost(async () => {
      const run = sharedExecutionToken();
      const claims = await verifyShared(sharedBody(run));
      const child = {
        baseUrl: "https://child.example.test",
        inheritedToken: run,
        runToken: "child-invocation",
        token: "child-helper",
      };
      let calls = 0;
      await withMockFetch(() => {
        calls++;
        return Promise.resolve(Response.json(response));
      }, async () => {
        await assertRejects(
          async () =>
            await runWithVerifiedHostedKnowledge(
              claims,
              () => runWithWorkerHelper(() => child, () => tool().execute({ query: "returns" })),
            ),
          Error,
          "Child knowledge requires its own source authorization",
        );
      });
      assertEquals(calls, 0);
    });
  });
  it("rejects a helper for a different worker on the same canonical run", async () => {
    await withSharedHost(() =>
      withMockFetch(() => {
        throw new Error("Unexpected request");
      }, async () => {
        const scope = ["projects:read", "files:read"];
        const run = sharedExecutionToken({ scope: [...scope, "runs:read"] });
        const helper = sharedExecutionToken({
          scope,
          workerGeneration: {
            runId: "run-1",
            projectId: sharedIds.execution,
            canonicalRunId: sharedIds.canonical,
            dispatchNonce: sharedIds.release,
            workerId: "worker-2",
            transportRecoveryAttempt: 0,
          },
        });
        const claims = await verifyShared(sharedBody(run), helper);
        await assertRejects(
          async () =>
            await runWithVerifiedHostedKnowledge(
              claims,
              () => tool().execute({ query: "returns" }),
            ),
          Error,
          "Verified hosted knowledge binding is required",
        );
      })
    );
  });
  it("uses execution Authorization plus original source authorization on the canonical run endpoint", async () => {
    await withSharedHost(async () => {
      for (
        const source of [
          sharedSourceToken(),
          sharedSourceToken({ aud: "veryfront-api/source-read" }, "vf-source-read+jwt"),
          sharedSourceToken({
            aud: "veryfront-api/source-read",
            iss: "https://sdk-shared.example.test",
          }, "vf-source-read+jwt"),
          sharedSourceToken({
            tokenUse: "published_source_read",
            iss: "https://sdk-shared.example.test",
            runId: "run-1",
            agentId: "agent-1",
          }),
          sharedSourceToken({
            tokenUse: "published_source_read",
            runId: "run-1",
            agentId: "agent-1",
          }),
        ]
      ) {
        const execution = sharedExecutionToken(), body = sharedBody(execution, source);
        let calls = 0;
        let observed: unknown;
        await withMockFetch(async (input, init) => {
          calls++;
          const request = new Request(input, init);
          observed = {
            origin: new URL(request.url).origin,
            path: new URL(request.url).pathname,
            executionMatches: request.headers.get("authorization") === `Bearer ${execution}`,
            sourceMatches:
              request.headers.get("x-veryfront-source-authorization") === `Bearer ${source}`,
            body: await request.json(),
            redirect: request.redirect,
          };
          return Response.json(response);
        }, async () => {
          const lookup = await prepareHostedKnowledgeLookup(
            JSON.stringify(body),
            {
              projectId: sharedIds.source,
              projectReference: "source-project",
              runId: "run-1",
            },
            null,
            sharedSourceOf(body),
          );
          if (!lookup) throw new Error("Missing genuine shared lookup");
          assertEquals(await lookup({ query: "returns" }, true), response);
        });
        assertEquals(calls, 1);
        assertEquals(observed, {
          origin: "https://sdk-shared.example.test",
          path: `/runs/${sharedIds.canonical}/knowledge/search`,
          executionMatches: true,
          sourceMatches: true,
          body: { query: "returns", limit: 8, caller_selector: true },
          redirect: "manual",
        });
      }
    });
  });
});

async function prepareShared(
  body: ReturnType<typeof sharedBody>,
  execution: string | null = null,
  source: string | null = null,
) {
  return await prepareHostedKnowledgeLookup(
    JSON.stringify(body),
    {
      projectId: sharedIds.source,
      projectReference: "source-project",
      runId: "run-1",
    },
    execution,
    source ?? sharedSourceOf(body),
  );
}
async function verifyShared(body: ReturnType<typeof sharedBody>, helperToken?: string) {
  const raw = JSON.stringify(body);
  const { jws, publicKeyPem } = await createControlPlaneSignature(raw, {
    projectId: sharedIds.source,
    audience: "source-project",
    requestId: body.run.runId,
  });
  const previous = Deno.env.get("CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY");
  Deno.env.set("CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY", publicKeyPem);
  try {
    return await verifyControlPlaneRequest(
      new Request(`https://example.test/api/control-plane/runs/${body.run.runId}/stream`, {
        method: "POST",
        headers: {
          "x-veryfront-control-plane-jws": jws,
          ...(helperToken === undefined ? {} : { "x-veryfront-helper-token": helperToken }),
          ...(sharedSourceOf(body) === null
            ? {}
            : { "x-veryfront-source-token": sharedSourceOf(body)! }),
        },
      }),
      { ...createCtx(publicKeyPem), projectId: sharedIds.source, projectSlug: "source-project" },
      raw,
    );
  } finally {
    restoreEnv("CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY", previous);
  }
}

describe("shared credential and source boundaries", () => {
  it("rejects wrong source families, unknown claims, scopes, signatures and independent source bindings before fetching", async () => {
    await withSharedHost(async () => {
      let calls = 0;
      await withMockFetch(() => {
        calls++;
        throw new Error("Unexpected request");
      }, async () => {
        const now = Math.floor(Date.now() / 1000);
        for (
          const changes of [
            { tokenUse: "project_scoped_service_account" },
            { extra: "unaccepted" },
            { iss: "https://other.example.test" },
            { iss: "https://sdk-shared.example.test/path" },
            { iss: null },
            { scope: ["files:read", "files:read"] },
            { scope: ["projects:read"] },
            { iat: now - 3601, exp: now + 60 },
            { exp: now - 1 },
            { projectId: sharedIds.execution },
            { sourceReleaseId: sharedIds.canonical },
            { userId: sharedIds.execution },
            { serviceAccountId: sharedIds.execution },
            { runId: "run-1" },
            { tokenUse: "published_source_read", runId: "other-run", agentId: "agent-1" },
            { tokenUse: "published_source_read", runId: "run-1", agentId: "other-agent" },
          ]
        ) {
          assertEquals(
            await prepareShared(sharedBody(undefined, sharedSourceToken(changes))),
            null,
          );
        }
        assertEquals(
          await prepareShared(sharedBody(undefined, sharedSourceToken({}, "vf-run+jwt"))),
          null,
        );
        // A source token signed before the API stamped the source read
        // binding, or with only half of it, is refused.
        for (
          const legacy of [
            sharedSourceToken({ aud: undefined }, "JWT"),
            sharedSourceToken({ aud: undefined }),
            sharedSourceToken({}, "JWT"),
          ]
        ) {
          assertEquals(await prepareShared(sharedBody(undefined, legacy)), null);
        }
        assertEquals(
          await prepareShared(sharedBody(undefined, sharedSourceToken({ aud: "veryfront-api" }))),
          null,
        );
        const source = sharedSourceToken();
        assertEquals(
          await prepareShared(sharedBody(undefined, source.slice(0, -8) + "AAAAAAAA")),
          null,
        );
        assertEquals(await prepareShared(sharedBody(source, sharedExecutionToken())), null);
        assertEquals(await prepareShared(sharedBody(undefined, "")), null);
        // veryfront-issue-inbox#4594: a body source credential is refused, even
        // one equal to the header.
        const withBodySource = sharedBody();
        assertEquals(
          await prepareShared({
            ...withBodySource,
            credentials: {
              ...withBodySource.credentials,
              sourceAuthToken: sharedSourceOf(withBodySource)!,
            },
          } as ReturnType<typeof sharedBody>),
          null,
        );
      });
      assertEquals(calls, 0);
    });
  });
  it("requires signed generation and exact execution/source association without treating body locators as authority", async () => {
    await withSharedHost(async () => {
      let calls = 0;
      await withMockFetch(() => {
        calls++;
        throw new Error("Unexpected request");
      }, async () => {
        for (
          const overrides of [
            { workerGeneration: undefined },
            { projectId: sharedIds.source },
            { agentId: "other-agent" },
            { runtimeInvocationPurpose: "inference" },
            {
              workerGeneration: {
                runId: "run-1",
                canonicalRunId: sharedIds.canonical,
                projectId: sharedIds.source,
                dispatchNonce: sharedIds.release,
                workerId: "worker-1",
                transportRecoveryAttempt: 0,
              },
            },
          ]
        ) assertEquals(await prepareShared(sharedBody(sharedExecutionToken(overrides))), null);
        const body = sharedBody();
        body.executionProject.projectId = sharedIds.source;
        assertEquals(await prepareShared(body), null);
        const cursorBody = {
          ...sharedBody(),
          run: { ...sharedBody().run, eventCursor: { canonicalRunId: sharedIds.release } },
        };
        assertEquals(await prepareShared(cursorBody), null);
      });
      assertEquals(calls, 0);
    });
  });
  it("preserves source header-only credentials and run-scoped execution without fabricating source run claims", async () => {
    await withSharedHost(async () => {
      const source = sharedSourceToken(),
        execution = sharedExecutionToken({
          tokenUse: "run_scoped_service_account",
          grantId: "grant-1",
        });
      let calls = 0;
      await withMockFetch((input, init) => {
        calls++;
        const request = new Request(input, init);
        assertEquals(new URL(request.url).origin, "https://sdk-shared.example.test");
        assertEquals(request.headers.get("authorization") === `Bearer ${execution}`, true);
        assertEquals(
          request.headers.get("x-veryfront-source-authorization") === `Bearer ${source}`,
          true,
        );
        return Promise.resolve(Response.json(response));
      }, async () => {
        const raw = sharedBody("unused-body-token", "");
        const body = { ...raw, credentials: { authToken: "unused-body-token" } };
        const lookup = await prepareHostedKnowledgeLookup(
          JSON.stringify(body),
          {
            projectId: sharedIds.source,
            projectReference: "source-project",
            runId: "run-1",
          },
          execution,
          source,
        );
        if (!lookup) throw new Error("Missing shared header capability");
        assertEquals(await lookup({ query: "returns" }, true), response);
      });
      assertEquals(calls, 1);
    });
  });
  it("prefers the one-use verified shared grant to legacy release listing and refuses API failures without fallback", async () => {
    await withSharedHost(async () => {
      for (const status of [200, 404, 413, 302]) {
        let calls = 0, listed = 0;
        await withMockFetch((input) => {
          calls++;
          assertEquals(new URL(String(input)).origin, "https://sdk-shared.example.test");
          return Promise.resolve(
            status === 200 ? Response.json(response) : new Response("", { status }),
          );
        }, async () => {
          const claims = await verifyShared(sharedBody());
          const run = () =>
            runWithVerifiedHostedKnowledge(claims, () => tool().execute({ query: "returns" }));
          const execute = () =>
            runWithHostedKnowledgeSource({
              releaseId: sharedIds.release,
              knowledge: true,
              listKnowledgeFiles: () => {
                listed++;
                throw new Error("No legacy fallback");
              },
            }, run);
          if (status === 200) assertEquals(await execute(), withoutNextPage(response));
          else await assertRejects(execute, Error, "request failed");
          await assertRejects(
            () =>
              runWithVerifiedHostedKnowledge(claims, () => tool().execute({ query: "returns" })),
            Error,
            "binding",
          );
        });
        assertEquals(calls, 1);
        assertEquals(listed, 0);
      }
    });
  });
  it("sends opaque sealed cursors unchanged without injecting omitted shard defaults", async () => {
    await withSharedHost(async () => {
      for (const shard of [{}, { shard_index: 2 }]) {
        let calls = 0;
        await withMockFetch(async (input, init) => {
          calls++;
          const request = new Request(input, init);
          assertEquals(new URL(request.url).origin, "https://sdk-shared.example.test");
          assertEquals(await request.json(), {
            query: "returns",
            cursor: "sealed-native-source-cursor",
            ...shard,
            caller_selector: true,
          });
          return Response.json({
            ...response,
            page_info: { self: "sealed-native-source-cursor", first: null, next: null, prev: null },
            shard: { shard_index: 2, shard_count: 4, total_items: 180 },
          });
        }, async () => {
          const lookup = await prepareShared(sharedBody());
          if (!lookup) throw new Error("Missing shared capability");
          await lookup({ query: "returns", cursor: "sealed-native-source-cursor", ...shard }, true);
        });
        assertEquals(calls, 1);
      }
    });
  });
});

describe("shared exact document and actual stream activation", () => {
  it("preserves raw exact targets for one API normalization on both private endpoints", async () => {
    await withSharedHost(async () => {
      const selector = { "knowledge/allowed/**": true };
      for (const shared of [false, true]) {
        for (
          const path of [
            "././knowledge/allowed/policy.md",
            "./ knowledge/allowed/policy.md",
            "README.md",
            "knowledge/asset.png",
          ]
        ) {
          let calls = 0;
          const normalized = path.trim().replace(/^\.\//, "");
          const expected = {
            query: normalized,
            mode: "search",
            data: [],
            returned: 0,
            total_matches: 0,
            page_info: { self: null, first: null, next: null, prev: null },
            shard: { shard_index: 0, shard_count: 1, total_items: 180 },
          };
          await withMockFetch(async (input, init) => {
            calls++;
            const request = new Request(input, init);
            assertEquals(new URL(request.url).origin, "https://sdk-shared.example.test");
            assertEquals(
              new URL(request.url).pathname,
              shared
                ? `/runs/${sharedIds.canonical}/knowledge/document`
                : "/projects/demo-project/knowledge/document",
            );
            assertEquals(await request.json(), { path, caller_selector: selector });
            return Response.json(expected);
          }, async () => {
            const claims = shared
              ? await verifyShared({ ...sharedBody(), agentConfig: { knowledge: selector } })
              : await verified(token(), { agentConfig: { knowledge: selector } });
            const actual = createAgentKnowledgeTool({
              id: "agent-1",
              system: "Test",
              knowledge: selector,
            });
            if (!actual) throw new Error("Missing custom framework tool");
            assertEquals(
              await runWithVerifiedHostedKnowledge(
                claims,
                () => actual.execute({ lookup_target: { path } }),
                selector,
              ),
              withoutNextPage(expected),
            );
          });
          assertEquals(calls, 1);
        }
      }
    });
  });
  it("rejects oversize untrimmed queries and either bearer expiring during response delivery", async () => {
    await withSharedHost(async () => {
      let calls = 0;
      await withMockFetch(() => {
        calls++;
        throw new Error("Invalid request must not fetch");
      }, async () => {
        const lookup = await prepareShared(sharedBody());
        if (!lookup) throw new Error("Missing shared lookup");
        await assertRejects(() => lookup({ query: " ".repeat(501) }, true));
        await assertRejects(() =>
          lookup(
            { lookup_target: { path: "knowledge/allowed/a.md" }, query: " ".repeat(4097) },
            "knowledge/**",
          )
        );
      });
      assertEquals(calls, 0);
      for (const sourceExpiresFirst of [true, false]) {
        calls = 0;
        // Allow a full second to install both credentials even at a second boundary.
        // Delay only the response until the shorter credential has expired.
        const exp = Math.ceil(Date.now() / 1000) + 1;
        await withMockFetch(async (input) => {
          calls++;
          assertEquals(new URL(String(input)).origin, "https://sdk-shared.example.test");
          await new Promise((resolve) => setTimeout(resolve, exp * 1000 - Date.now() + 50));
          return Response.json(response);
        }, async () => {
          const lookup = await prepareShared(sharedBody(
            sourceExpiresFirst ? sharedExecutionToken() : sharedExecutionToken({ exp }),
            sourceExpiresFirst ? sharedSourceToken({ exp }) : sharedSourceToken(),
          ));
          if (!lookup) throw new Error("Missing short-lived shared lookup");
          await assertRejects(() => lookup({ query: "returns" }, true), Error, "request failed");
        });
        assertEquals(calls, 1);
      }
    });
  });
  it("activates real managed and published stream handlers with immutable custom selectors and distinct tokens", async () => {
    await withSharedHost(async () => {
      for (const published of [false, true]) {
        const selector = { "knowledge/allowed/**": true, "knowledge/allowed/private.md": false };
        const source = sharedSourceToken(
          published
            ? { tokenUse: "published_source_read", runId: "run-1", agentId: "agent-1" }
            : {},
        );
        const execution = sharedExecutionToken();
        const project = {
          projectId: sharedIds.execution,
          projectSlug: "execution-project",
          runtimeTargetBranchName: "main",
        };
        const body = createAgentStreamRequestBody({
          agentId: "agent-1",
          runId: "run-1",
          tools: [],
          project,
          executionProject: { ...project, runtimeTargetKind: "main_branch" },
          sourceProject: {
            projectId: sharedIds.source,
            projectSlug: "source-project",
            runtimeTargetKind: "main_branch",
          },
          agentSource: { type: "release", releaseId: sharedIds.release },
          ...(published ? { agentEntrypoint: { path: "agents/agent-1.md" } } : {}),
          agentConfig: {
            id: "agent-1",
            name: "Bounded",
            description: "Test",
            instructions: "Test",
            knowledge: selector,
            tools: [],
          },
          credentials: { authToken: execution },
        });
        parseRuntimeAgentRunInvocationValue(JSON.parse(body), {
          inferenceAuthToken: null,
          sourceAuthToken: source,
        });
        const { jws, publicKeyPem } = await createControlPlaneSignature(body, {
          projectId: sharedIds.source,
          audience: "source-project",
        });
        const before = Deno.env.get("CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY");
        Deno.env.set("CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY", publicKeyPem);
        let calls = 0, executed = false;
        try {
          await withMockFetch(async (input, init) => {
            calls++;
            const request = new Request(input, init);
            assertEquals(new URL(request.url).origin, "https://sdk-shared.example.test");
            assertEquals(
              new URL(request.url).pathname,
              `/runs/${sharedIds.canonical}/knowledge/search`,
            );
            assertEquals(request.headers.get("authorization") === `Bearer ${execution}`, true);
            assertEquals(
              request.headers.get("x-veryfront-source-authorization") === `Bearer ${source}`,
              true,
            );
            assertEquals(await request.json(), {
              query: "returns",
              limit: 8,
              caller_selector: {
                "knowledge/allowed/**": true,
                "knowledge/allowed/private.md": false,
              },
            });
            return Response.json(response);
          }, async () => {
            const handler = new AgentStreamHandler({
              ensureProjectDiscovery: () => {
                const discovery = createEmptyDiscoveryResult();
                discovery.agents.set(
                  "agent-1",
                  createAgentWithConfig("agent-1", { knowledge: selector }),
                );
                return Promise.resolve(discovery);
              },
              loadAgentSourceEnvironment: () => Promise.resolve({}),
              getAgent: () => createAgentWithConfig("agent-1", { knowledge: selector }),
              getAllAgentIds: () => ["agent-1"],
              sessionManager: new AgentRunSessionManager(),
              createRuntime: (agent) => ({
                stream: async () => {
                  const actual = createAgentKnowledgeTool(agent.config);
                  if (!actual) throw new Error("Missing real custom tool");
                  selector["knowledge/allowed/private.md"] = true;
                  await assertRejects(
                    () => tool().execute({ query: "returns" }),
                    Error,
                    "selector does not match",
                  );
                  assertEquals(
                    await actual.execute({ query: "returns" }),
                    withoutNextPage(response),
                  );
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
              projectId: sharedIds.source,
              projectSlug: "source-project",
              releaseId: sharedIds.release,
            };
            const result = await handler.handle(
              new Request("https://example.test/api/control-plane/runs/run-1/stream", {
                method: "POST",
                headers: {
                  "content-type": "application/json",
                  "x-token": execution,
                  "x-veryfront-source-token": source,
                  "x-veryfront-control-plane-jws": jws,
                },
                body,
              }),
              context,
            );
            assertEquals(result.response?.status, 200);
            await result.response?.text();
          });
          assertEquals(executed, true);
          assertEquals(calls, 1);
        } finally {
          restoreEnv("CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY", before);
        }
      }
    });
  });
});

describe("shared child and cancellation isolation", () => {
  it("keeps actual signed root and child canonical routes and both credentials separate", async () => {
    await withSharedHost(async () => {
      const pairs = [
        { runId: "run-1", agentId: "agent-1", canonical: sharedIds.canonical },
        { runId: "child-1", agentId: "child-agent", canonical: sharedIds.release },
      ].map(({ runId, agentId, canonical }) => ({
        runId,
        agentId,
        canonical,
        execution: sharedExecutionToken({
          runId,
          agentId,
          workerGeneration: {
            runId,
            projectId: sharedIds.execution,
            canonicalRunId: canonical,
            dispatchNonce: sharedIds.release,
            workerId: "worker-1",
            transportRecoveryAttempt: 0,
          },
        }),
        source: sharedSourceToken({ tokenUse: "published_source_read", runId, agentId }),
      }));
      let calls = 0;
      await withMockFetch((input, init) => {
        calls++;
        const request = new Request(input, init);
        assertEquals(new URL(request.url).origin, "https://sdk-shared.example.test");
        const pair = pairs.find((value) =>
          new URL(request.url).pathname === `/runs/${value.canonical}/knowledge/search`
        );
        if (!pair) throw new Error("Unexpected canonical run");
        assertEquals(request.headers.get("authorization") === `Bearer ${pair.execution}`, true);
        assertEquals(
          request.headers.get("x-veryfront-source-authorization") === `Bearer ${pair.source}`,
          true,
        );
        return Promise.resolve(Response.json(response));
      }, async () => {
        const claims = [];
        for (const pair of pairs) {
          const body = sharedBody(pair.execution, pair.source);
          body.run.runId = pair.runId;
          body.run.agentId = pair.agentId;
          claims.push(await verifyShared(body));
        }
        assertEquals(
          await Promise.all(
            claims.map((value) =>
              runWithVerifiedHostedKnowledge(value, () => tool().execute({ query: "returns" }))
            ),
          ),
          [withoutNextPage(response), withoutNextPage(response)],
        );
      });
      assertEquals(calls, 2);
    });
  });
  it("cancels an already selected shared capability without a source or manifest retry", async () => {
    await withSharedHost(async () => {
      let calls = 0;
      await withMockFetch(() => {
        calls++;
        throw new Error("Aborted lookup must not dispatch");
      }, async () => {
        const claims = await verifyShared(sharedBody());
        const controller = new AbortController();
        controller.abort();
        await assertRejects(
          () =>
            runWithVerifiedHostedKnowledge(
              claims,
              () => tool().execute({ query: "returns" }, { abortSignal: controller.signal }),
            ),
          Error,
          "request failed",
        );
      });
      assertEquals(calls, 0);
    });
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

describe("combined shared capability lifecycle and cursor binding", () => {
  it("preserves source credentials, selector and native paging precedence then revokes inherited callbacks", async () => {
    await withSharedHost(async () => {
      let calls = 0;
      const selector = { "knowledge/allowed/**": true };
      const execution = sharedExecutionToken();
      const source = sharedSourceToken();
      await withMockFetch(async (input, init) => {
        calls++;
        const request = new Request(input, init);
        assertEquals(
          new URL(request.url).pathname,
          `/runs/${sharedIds.canonical}/knowledge/search`,
        );
        assertEquals(request.headers.get("authorization"), `Bearer ${execution}`);
        assertEquals(request.headers.get("x-veryfront-source-authorization"), `Bearer ${source}`);
        const body = await request.json();
        assertEquals(body.caller_selector, selector);
        if (calls === 2) {
          assertEquals(body.limit, 12);
          assertEquals(body.shard_count, 1);
          assertEquals(body.shard_index, 7);
        }
        return Response.json({
          ...response,
          limit: 1,
          shard: { shard_index: 2, shard_count: 4, total_items: 180 },
          page_info: {
            self: body.cursor ?? null,
            first: null,
            next: calls === 1 ? "shared-issued" : null,
            prev: null,
          },
        });
      }, async () => {
        const claims = await verifyShared(sharedBody(execution, source, selector));
        let late: (() => Promise<unknown>) | undefined;
        await runWithVerifiedHostedKnowledge(claims, async () => {
          const actual = createAgentKnowledgeTool({
            id: "agent-1",
            system: "Test",
            knowledge: selector,
          });
          if (!actual) throw new Error("Missing shared tool");
          await actual.execute({ query: "returns", limit: 1, shard_count: 4, shard_index: 2 });
          const continued = await actual.execute({
            cursor: "shared-issued",
            limit: 12,
            shard_count: 1,
            shard_index: 7,
          });
          assertEquals(continued.limit, 1);
          assertEquals(continued.shard.shard_index, 2);
          await assertRejects(
            () => actual.execute({ cursor: "shared-issued", query: "different" }),
            Error,
          );
          // Preserve the actual inherited ALS context, rather than calling from an unrelated scope.
          let release!: () => void;
          const gate = new Promise<void>((resolve) => {
            release = resolve;
          });
          const delayed = gate.then(() => actual.execute({ query: "returns" }));
          late = () => {
            release();
            return delayed;
          };
        }, selector);
        if (!late) throw new Error("Missing inherited callback");
        await assertRejects(late, Error, "settled");
      });
      assertEquals(calls, 2);
    });
  });
});

describe("unknown and evicted sealed cursor precedence", () => {
  it("leaves paging echoes to the API for uncached project and shared continuations", async () => {
    await withSharedHost(async () => {
      for (const shared of [false, true]) {
        let calls = 0;
        await withMockFetch(async (_input, init) => {
          calls++;
          const body = JSON.parse(String(init?.body));
          return Response.json({
            ...response,
            limit: 1,
            shard: { shard_index: 2, shard_count: 4, total_items: 180 },
            page_info: {
              self: body.cursor ?? null,
              first: null,
              next: body.cursor ? null : `issued-${calls}`,
              prev: null,
            },
          });
        }, async () => {
          const claims = shared ? await verifyShared(sharedBody()) : await verified();
          await runWithVerifiedHostedKnowledge(claims, async () => {
            const actual = tool();
            const continuation = {
              query: "returns",
              cursor: "unknown-sealed",
              limit: 12,
              shard_count: 1,
              shard_index: 7,
            };
            const unknown = await actual.execute(continuation);
            assertEquals(unknown.limit, 1);
            for (let i = 0; i < 129; i++) {
              await actual.execute({ query: "returns", limit: 1, shard_count: 4, shard_index: 2 });
            }
            // issued-2 has been evicted from the bounded 128-entry cache.
            const evicted = await actual.execute({ ...continuation, cursor: "issued-2" });
            assertEquals(evicted.shard.shard_index, 2);
            await assertRejects(
              () => actual.execute({ ...continuation, query: "different" }),
              Error,
              "cursor query",
            );
          });
        });
        assertEquals(calls, 132);
      }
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

describe("shared search passage compatibility", () => {
  it("preserves bounded native passages under both credentials and refuses malformed passages", async () => {
    await withSharedHost(async () => {
      for (const malformed of [false, true]) {
        let sends = 0;
        await withMockFetch(async (_input, init) => {
          sends++;
          const headers = new Headers(init?.headers);
          assertEquals(headers.has("authorization"), true);
          assertEquals(headers.has("x-veryfront-source-authorization"), true);
          return Response.json({
            ...response,
            data: [{
              ...response.data[0]!,
              passages: [{ text: malformed ? "x".repeat(601) : "A bounded native source passage" }],
            }],
          });
        }, async () => {
          const claims = await verifyShared(sharedBody());
          await runWithVerifiedHostedKnowledge(claims, async () => {
            if (malformed) {
              await assertRejects(() => tool().execute({ query: "returns" }), Error, "schema");
            } else {
              const result = await tool().execute({ query: "returns" });
              assertEquals(result.data[0]?.passages, [{ text: "A bounded native source passage" }]);
            }
          });
        });
        assertEquals(sends, 1);
      }
    });
  });
});
