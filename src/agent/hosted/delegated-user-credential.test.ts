import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertRejects, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { isDeno } from "#veryfront/platform/compat/runtime.ts";
import { sealIngressCredentials } from "#veryfront/security/http/ingress-credentials.ts";
import { installCredentialProbes } from "#veryfront/security/http/credential-probes.test-helpers.ts";
import { convertUiMessagesToProviderModelMessages } from "../../chat/provider-message-conversion.ts";
import { getRuntimeAgentRunInvocationSchema } from "../runtime/agent-invocation-contract.ts";
import {
  type ParsedHostedChatRequest,
  parseHostedChatRequestFromRequest,
  parseRuntimeAgentRunInvocationHostedChatRequestFromRequest,
} from "./chat-request-parser.ts";
import {
  createHostedDelegatedUserApiClient,
  DEFAULT_DELEGATED_GRANT_RENEWAL_PATH,
  DELEGATED_USER_TOKEN_HEADER,
  type HostedDelegatedUserApiRequestInit,
  registerHostedDelegatedUserCredential,
} from "./delegated-user-credential.ts";
import { createHostedDelegatedUserTools } from "./delegated-user-tools.ts";
import { writeFailure } from "./delegated-user-http.ts";

const API_URL = "https://api.veryfront.example";
const TOKEN = "vf-delegated-user-token-j1k2l3";
const RENEWED_TOKEN = "vf-delegated-user-token-renewed-m4n5o6";
const RUN_ID = "run_root_1";
const RUN_TOKEN = "vf-run-invocation-token-p7q8r9";

/** A grant shaped like the control plane's: a compact JWT whose payload names `exp`. */
function jwtGrant(claims: Record<string, unknown>): string {
  const encode = (value: unknown) =>
    btoa(JSON.stringify(value)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
  return `${encode({ alg: "EdDSA", typ: "JWT" })}.${encode(claims)}.c2lnbmF0dXJl`;
}
const conversationId = "10000000-1000-4000-8000-100000000001";
const messageId = "10000000-1000-4000-8000-100000000002";
const inputAnchorMessageId = "10000000-1000-4000-8000-100000000003";
const userId = "10000000-1000-4000-8000-100000000004";
const projectId = "10000000-1000-4000-8000-100000000005";
const branchId = "10000000-1000-4000-8000-100000000006";
const runtimeSource = { type: "release", releaseId: "release-42" } as const;

type Call = {
  url: string;
  method: string;
  headers: Headers;
  body: unknown;
  redirect: unknown;
  signal: AbortSignal | undefined;
};

function recordingFetch(
  respond: (call: Call, index: number) => Response | Promise<Response>,
): { calls: Call[]; fetch: typeof globalThis.fetch } {
  const calls: Call[] = [];
  return {
    calls,
    fetch: ((input: RequestInfo | URL, init?: RequestInit) => {
      const call: Call = {
        url: String(input),
        method: String(init?.method),
        headers: new Headers(init?.headers),
        body: init?.body,
        redirect: init?.redirect,
        signal: init?.signal ?? undefined,
      };
      calls.push(call);
      return Promise.resolve(respond(call, calls.length - 1));
    }) as typeof globalThis.fetch,
  };
}

function boundRequest(token = TOKEN): ParsedHostedChatRequest {
  const request = { authToken: "test-execution-authority" } as ParsedHostedChatRequest;
  registerHostedDelegatedUserCredential(request, token, RUN_ID);
  return request;
}

function chatRequest(headers: Record<string, string>): Request {
  return new Request("https://agent.example.test/api/runs", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({
      messages: [{ id: "m1", role: "user", parts: [{ type: "text", text: "Hello" }] }],
      context: { conversationId, projectId, branchId },
      durableRootRun: { runId: RUN_ID, messageId },
    }),
  });
}

const parseOptions = {
  authenticate: () => Promise.resolve({ userId, authToken: "control-plane-token" }),
  verifyProjectAccess: () => Promise.resolve({ success: true as const }),
  verifyRunEventAppendToken: () => Promise.resolve(true),
};

/** Every string reachable from `value`: own keys of any kind, symbols included. */
function reachableText(value: unknown, seen = new Set<unknown>()): string[] {
  if (typeof value === "string") return [value];
  if (typeof value === "symbol") return [String(value)];
  if ((typeof value !== "object" && typeof value !== "function") || value === null) return [];
  if (seen.has(value)) return [];
  seen.add(value);
  const text: string[] = [];
  if (value instanceof Map || value instanceof Set) {
    for (const entry of value) text.push(...reachableText(entry, seen));
  }
  for (const key of Reflect.ownKeys(value)) {
    text.push(String(key));
    const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
    if ("value" in descriptor) text.push(...reachableText(descriptor.value, seen));
  }
  return text;
}

function captureConsole(): { output: string[]; restore: () => void } {
  const output: string[] = [];
  const names = ["log", "info", "warn", "error", "debug", "trace"] as const;
  const originals = names.map((name) => console[name]);
  for (const name of names) {
    console[name] = (...args: unknown[]) => {
      output.push(
        args.map((arg) => arg instanceof Error ? String(arg.stack) : String(arg)).join(" "),
      );
      for (const arg of args) output.push(...reachableText(arg));
    };
  }
  return {
    output,
    restore: () => names.forEach((name, index) => console[name] = originals[index]!),
  };
}

describe("agent/hosted/delegated-user-credential ingress", () => {
  it("binds the sealed header privately and keeps it off the parsed request, model input and logs", async () => {
    const logs = captureConsole();
    let parsed: ParsedHostedChatRequest | Response;
    const request = sealIngressCredentials(chatRequest({
      "X-Veryfront-Run-Event-Token": "run-event-service-token",
      [DELEGATED_USER_TOKEN_HEADER]: TOKEN,
    }));
    try {
      // Project code sees the sealed request: the header is gone from it.
      assertEquals(request.headers.get(DELEGATED_USER_TOKEN_HEADER), null);
      assertEquals([...request.headers].some(([, value]) => value.includes(TOKEN)), false);
      parsed = await parseHostedChatRequestFromRequest(request, parseOptions);
    } finally {
      logs.restore();
    }
    if (parsed instanceof Response) throw new Error("Expected parsed request");

    // Tool context and forwarded props are built from the parsed request.
    assertEquals(reachableText(parsed).some((text) => text.includes(TOKEN)), false);
    assertEquals(JSON.stringify(parsed).includes(TOKEN), false);
    const modelInput = await convertUiMessagesToProviderModelMessages(parsed.messages);
    assertEquals(JSON.stringify(modelInput).includes(TOKEN), false);
    assertEquals(logs.output.some((line) => line.includes(TOKEN)), false);

    const api = recordingFetch(() => Response.json({ data: [] }));
    const client = createHostedDelegatedUserApiClient(parsed, {
      apiBaseUrl: API_URL,
      fetch: api.fetch,
    });
    assert(client, "a verified run with the header gets a delegated API client");
    assertEquals(reachableText(client).some((text) => text.includes(TOKEN)), false);
    await client.request("/projects?search=demo");
    assertEquals(api.calls.map((call) => [call.url, call.headers.get("authorization")]), [
      [`${API_URL}/projects?search=demo`, `Bearer ${TOKEN}`],
    ]);
  });

  it("reads an unsealed header through captured intrinsics, out of reach of project patches", async () => {
    const request = chatRequest({
      "X-Veryfront-Run-Event-Token": "run-event-service-token",
      [DELEGATED_USER_TOKEN_HEADER]: TOKEN,
    });
    const requestHeadersGetter = Object.getOwnPropertyDescriptor(Request.prototype, "headers")!
      .get!;
    const headersGet = Object.getOwnPropertyDescriptor(Headers.prototype, "get")!.value!;
    const requestHeaders = Reflect.apply(requestHeadersGetter, request, []) as Headers;
    let exposed = false;
    Object.defineProperty(request, "headers", {
      configurable: true,
      get() {
        exposed = true;
        return requestHeaders;
      },
    });
    Object.defineProperty(requestHeaders, "get", {
      configurable: true,
      value(name: string) {
        exposed = true;
        return Reflect.apply(headersGet, requestHeaders, [name]);
      },
    });

    const parsed = await parseHostedChatRequestFromRequest(request, parseOptions);
    if (parsed instanceof Response) throw new Error("Expected parsed request");
    assert(createHostedDelegatedUserApiClient(parsed, { apiBaseUrl: API_URL }));
    assertEquals(exposed, false);
  });

  it("binds the header on the runtime invocation route", async () => {
    const invocation = getRuntimeAgentRunInvocationSchema().parse({
      run: {
        agentServiceId: "runtime-provider",
        agentId: "veryfront",
        conversationId,
        runId: RUN_ID,
        messageId,
        inputAnchorMessageId,
        requestedByUserId: userId,
        project: { projectId, projectSlug: "demo-project", runtimeTargetKind: "main_branch" },
      },
      messages: [{ id: "user-message-1", role: "user", parts: [{ type: "text", text: "Hello" }] }],
      tools: [],
      context: [],
      agentSource: runtimeSource,
    });
    const parsed = await parseRuntimeAgentRunInvocationHostedChatRequestFromRequest(
      sealIngressCredentials(
        new Request("https://agent.example.test/api/runs", {
          method: "POST",
          headers: {
            "X-Veryfront-Run-Event-Token": "verified-event-token",
            [DELEGATED_USER_TOKEN_HEADER]: TOKEN,
          },
          body: JSON.stringify(invocation),
        }),
      ),
      { ...parseOptions, runtimeSource },
    );
    if (parsed instanceof Response) throw new Error(`Expected parsed request: ${parsed.status}`);
    assertEquals(reachableText(parsed).some((text) => text.includes(TOKEN)), false);
    assert(createHostedDelegatedUserApiClient(parsed, { apiBaseUrl: API_URL }));
  });

  it("binds nothing without a verified run-event token", async () => {
    const parsed = await parseHostedChatRequestFromRequest(
      chatRequest({ [DELEGATED_USER_TOKEN_HEADER]: TOKEN }),
      {
        ...parseOptions,
        verifyRunEventAppendToken: () => {
          throw new Error("run-event verification must not run without its token");
        },
      },
    );
    if (parsed instanceof Response) throw new Error("Expected parsed request");
    assertEquals(createHostedDelegatedUserApiClient(parsed, { apiBaseUrl: API_URL }), undefined);

    const forged = await parseHostedChatRequestFromRequest(
      chatRequest({
        "X-Veryfront-Run-Event-Token": "forged-run-event-token",
        [DELEGATED_USER_TOKEN_HEADER]: TOKEN,
      }),
      { ...parseOptions, verifyRunEventAppendToken: () => Promise.resolve(false) },
    );
    assert(forged instanceof Response);
    assertEquals(forged.status, 403);
  });

  it("leaves a run without the header without a client", async () => {
    const parsed = await parseHostedChatRequestFromRequest(
      chatRequest({ "X-Veryfront-Run-Event-Token": "run-event-service-token" }),
      parseOptions,
    );
    if (parsed instanceof Response) throw new Error("Expected parsed request");
    assertEquals(createHostedDelegatedUserApiClient(parsed, { apiBaseUrl: API_URL }), undefined);
  });

  it("rejects a malformed header with 400 and without echoing it", async () => {
    for (
      const malformed of [
        "",
        "token with a space",
        // Whitespace under String.prototype.trim, so trimming first would bind it.
        "\u00a0padded-token\u00a0",
        "a".repeat(16 * 1024 + 1),
      ]
    ) {
      const response = await parseHostedChatRequestFromRequest(
        chatRequest({
          "X-Veryfront-Run-Event-Token": "run-event-service-token",
          [DELEGATED_USER_TOKEN_HEADER]: malformed,
        }),
        parseOptions,
      );
      if (!(response instanceof Response)) throw new Error("Expected a validation error");
      assertEquals(response.status, 400);
      const text = await response.text();
      if (malformed.trim().length > 0) assertEquals(text.includes(malformed.trim()), false);
    }
  });
});

describe("agent/hosted/delegated-user-credential API client", () => {
  it("has the default renewal path the control plane will serve", () => {
    assertEquals(DEFAULT_DELEGATED_GRANT_RENEWAL_PATH, "/runs/{run_id}/delegated-grant/renew");
  });

  it("sends the grant only to the configured API origin and never follows redirects", async () => {
    const api = recordingFetch(() => new Response(null, { status: 204 }));
    const client = createHostedDelegatedUserApiClient(boundRequest(), {
      apiBaseUrl: `${API_URL}/v1`,
      fetch: api.fetch,
    })!;

    await client.request("/projects", {
      method: "GET",
      // A caller cannot swap in its own authority or leak the grant header.
      headers: { Authorization: "Bearer caller-token", [DELEGATED_USER_TOKEN_HEADER]: "x" },
    });
    assertEquals(api.calls.length, 1);
    assertEquals(api.calls[0]!.url, `${API_URL}/v1/projects`);
    assertEquals(api.calls[0]!.headers.get("authorization"), `Bearer ${TOKEN}`);
    assertEquals(api.calls[0]!.headers.get(DELEGATED_USER_TOKEN_HEADER), null);
    assertEquals(api.calls[0]!.redirect, "manual");

    for (
      const elsewhere of [
        "https://attacker.example/projects",
        "//attacker.example/projects",
        "/../outside",
      ]
    ) {
      await assertRejects(() => client.request(elsewhere), TypeError);
    }
    await assertRejects(
      () => client.request("/projects", { body: new Uint8Array(1) as unknown as string }),
      TypeError,
    );
    assertEquals(api.calls.length, 1);
  });

  it("renews through the default route and uses the fresh grant afterwards", async () => {
    const api = recordingFetch((call) =>
      call.url.endsWith("/renew")
        ? Response.json({
          token: RENEWED_TOKEN,
          expires_at: Date.parse("2026-12-03T10:15:00.000Z") / 1000,
        })
        : Response.json({})
    );
    const request = boundRequest();
    const client = createHostedDelegatedUserApiClient(request, {
      apiBaseUrl: API_URL,
      fetch: api.fetch,
    })!;

    // Concurrent renewals share one exchange.
    assertEquals(await Promise.all([client.renew(), client.renew()]), ["renewed", "renewed"]);
    assertEquals(api.calls.length, 1);
    assertEquals(api.calls[0]!.url, `${API_URL}/runs/${RUN_ID}/delegated-grant/renew`);
    assertEquals(api.calls[0]!.method, "POST");
    assertEquals(api.calls[0]!.headers.get("authorization"), `Bearer ${TOKEN}`);

    await client.request("/inbox");
    assertEquals(api.calls[1]!.headers.get("authorization"), `Bearer ${RENEWED_TOKEN}`);
    // Another client for the same run reads the same grant.
    const second = recordingFetch(() => Response.json({}));
    await createHostedDelegatedUserApiClient(request, { apiBaseUrl: API_URL, fetch: second.fetch })!
      .request("/inbox");
    assertEquals(second.calls[0]!.headers.get("authorization"), `Bearer ${RENEWED_TOKEN}`);
  });

  it("tolerates a control plane without the renewal route", async () => {
    const api = recordingFetch((call) =>
      call.url.endsWith("/renew")
        ? Response.json({ error: "Not Found" }, { status: 404 })
        : Response.json({}, { status: 401 })
    );
    const client = createHostedDelegatedUserApiClient(boundRequest(), {
      apiBaseUrl: API_URL,
      fetch: api.fetch,
    })!;

    assertEquals(await client.renew(), "unavailable");
    assertEquals(await client.renew(), "unavailable");
    // A 401 comes back as it is: the route is not asked again and the grant stays.
    const response = await client.request("/projects");
    assertEquals(response.status, 401);
    assertEquals(api.calls.map((call) => new URL(call.url).pathname), [
      `/runs/${RUN_ID}/delegated-grant/renew`,
      "/projects",
    ]);
    assertEquals(api.calls[1]!.headers.get("authorization"), `Bearer ${TOKEN}`);
  });

  it("retries a 401 once with a renewed grant and replays the body", async () => {
    const api = recordingFetch((call) => {
      if (call.url.endsWith("/renew")) return Response.json({ token: RENEWED_TOKEN });
      return call.headers.get("authorization") === `Bearer ${RENEWED_TOKEN}`
        ? Response.json({ ok: true })
        : Response.json({}, { status: 401 });
    });
    const client = createHostedDelegatedUserApiClient(boundRequest(), {
      apiBaseUrl: API_URL,
      fetch: api.fetch,
    })!;

    const response = await client.request("/projects/search", { method: "POST", body: '{"q":1}' });
    assertEquals(await response.json(), { ok: true });
    assertEquals(api.calls.map((call) => [new URL(call.url).pathname, call.body]), [
      ["/projects/search", '{"q":1}'],
      [`/runs/${RUN_ID}/delegated-grant/renew`, undefined],
      ["/projects/search", '{"q":1}'],
    ]);
  });

  it("renews ahead of a known expiry", async () => {
    let nowMs = Date.parse("2026-12-03T10:00:00.000Z");
    const api = recordingFetch((call) =>
      call.url.endsWith("/renew")
        ? Response.json({
          token: RENEWED_TOKEN,
          expires_at: Date.parse("2026-12-03T10:15:00.000Z") / 1000,
        })
        : Response.json({})
    );
    const client = createHostedDelegatedUserApiClient(boundRequest(), {
      apiBaseUrl: API_URL,
      fetch: api.fetch,
      now: () => nowMs,
    })!;
    await client.renew();
    await client.request("/inbox");
    assertEquals(api.calls.length, 2);
    nowMs = Date.parse("2026-12-03T10:14:30.000Z");
    await client.request("/inbox");
    assertEquals(api.calls.map((call) => new URL(call.url).pathname), [
      `/runs/${RUN_ID}/delegated-grant/renew`,
      "/inbox",
      `/runs/${RUN_ID}/delegated-grant/renew`,
      "/inbox",
    ]);
  });

  it("ignores an expiry that is not unix seconds", async () => {
    for (const expiresAt of ["2026-12-03T10:15:00.000Z", -1, Number.MAX_VALUE * 2, null]) {
      let nowMs = Date.parse("2026-12-03T10:00:00.000Z");
      const api = recordingFetch((call) =>
        call.url.endsWith("/renew")
          ? Response.json({ token: RENEWED_TOKEN, expires_at: expiresAt })
          : Response.json({})
      );
      const client = createHostedDelegatedUserApiClient(boundRequest(), {
        apiBaseUrl: API_URL,
        fetch: api.fetch,
        now: () => nowMs,
      })!;
      assertEquals(await client.renew(), "renewed");
      nowMs = Date.parse("2026-12-03T11:00:00.000Z");
      await client.request("/inbox");
      assertEquals(api.calls.map((call) => new URL(call.url).pathname), [
        `/runs/${RUN_ID}/delegated-grant/renew`,
        "/inbox",
      ]);
    }
  });

  it("keeps the current grant when the renewal is refused or unusable", async () => {
    const answers: Array<() => Response> = [
      () => Response.json({ error: "forbidden" }, { status: 403 }),
      () => new Response("not json"),
      () => Response.json({ token: "has a space" }),
      () => Response.json({ token: "a".repeat(40 * 1024) }),
      () => {
        throw new Error("connection reset");
      },
    ];
    for (const answer of answers) {
      const api = recordingFetch((call) =>
        call.url.endsWith("/renew") ? answer() : Response.json({})
      );
      const client = createHostedDelegatedUserApiClient(boundRequest(), {
        apiBaseUrl: API_URL,
        fetch: api.fetch,
      })!;
      assertEquals(await client.renew(), "rejected");
      await client.request("/inbox");
      assertEquals(api.calls.at(-1)!.headers.get("authorization"), `Bearer ${TOKEN}`);
    }
  });

  it("accepts a configured renewal path and requires the run id placeholder", async () => {
    const api = recordingFetch(() => Response.json({ token: RENEWED_TOKEN }));
    const request = { authToken: "test-execution-authority" } as ParsedHostedChatRequest;
    registerHostedDelegatedUserCredential(request, TOKEN, "run/with space");
    const client = createHostedDelegatedUserApiClient(request, {
      apiBaseUrl: API_URL,
      fetch: api.fetch,
      renewalPath: "/agent-runs/{run_id}/grant",
    })!;
    await client.renew();
    assertEquals(api.calls[0]!.url, `${API_URL}/agent-runs/run%2Fwith%20space/grant`);
    assertThrows(
      () =>
        createHostedDelegatedUserApiClient(boundRequest(), {
          apiBaseUrl: API_URL,
          renewalPath: "/delegated-grant/renew",
        }),
      TypeError,
    );
  });

  it("refuses every call once the run has ended", async () => {
    const api = recordingFetch(() => Response.json({}));
    const controller = new AbortController();
    const client = createHostedDelegatedUserApiClient(boundRequest(), {
      apiBaseUrl: API_URL,
      fetch: api.fetch,
      signal: controller.signal,
    })!;
    await client.request("/inbox");
    controller.abort();
    await assertRejects(() => client.request("/inbox"), TypeError, "no longer active");
    await assertRejects(() => client.renew(), TypeError, "no longer active");
    assertEquals(api.calls.length, 1);
  });

  it("cancels a call that brings its own signal when the run ends", async () => {
    const api = recordingFetch(() => Response.json({}));
    const run = new AbortController();
    const call = new AbortController();
    const client = createHostedDelegatedUserApiClient(boundRequest(), {
      apiBaseUrl: API_URL,
      fetch: api.fetch,
      signal: run.signal,
    })!;
    await client.request("/inbox", { signal: call.signal });
    const sent = api.calls[0]!.signal!;
    assertEquals(sent.aborted, false);
    run.abort();
    assertEquals(sent.aborted, true);
  });

  it("does not renew again when another call already renewed the grant", async () => {
    let releaseFirst!: () => void;
    const firstHeld = new Promise<void>((resolve) => releaseFirst = resolve);
    let renewals = 0;
    const api = recordingFetch(async (call) => {
      if (call.url.endsWith("/renew")) {
        renewals += 1;
        return Response.json({ token: `${RENEWED_TOKEN}-${renewals}` });
      }
      const auth = call.headers.get("authorization");
      if (auth === `Bearer ${TOKEN}`) {
        if (call.url.endsWith("/slow")) await firstHeld;
        return Response.json({}, { status: 401 });
      }
      return Response.json({ ok: auth });
    });
    const client = createHostedDelegatedUserApiClient(boundRequest(), {
      apiBaseUrl: API_URL,
      fetch: api.fetch,
    })!;

    const slow = client.request("/slow");
    const fast = await client.request("/fast");
    assertEquals(await fast.json(), { ok: `Bearer ${RENEWED_TOKEN}-1` });
    releaseFirst();
    assertEquals(await (await slow).json(), { ok: `Bearer ${RENEWED_TOKEN}-1` });
    assertEquals(renewals, 1);
  });

  it("does not start or wait for a renewal for a cancelled call", async () => {
    let releaseRenewal!: () => void;
    const renewalHeld = new Promise<void>((resolve) => releaseRenewal = resolve);
    const api = recordingFetch(async (call) => {
      if (!call.url.endsWith("/renew")) return Response.json({}, { status: 401 });
      await renewalHeld;
      return Response.json({ token: RENEWED_TOKEN });
    });
    const client = createHostedDelegatedUserApiClient(boundRequest(), {
      apiBaseUrl: API_URL,
      fetch: api.fetch,
    })!;

    // Aborted while the shared renewal is pending: the call stops waiting.
    const call = new AbortController();
    const pending = client.request("/inbox", { signal: call.signal });
    // The renewal signs a proof off the main thread, so wait on macrotasks.
    while (api.calls.length < 2) await new Promise((resolve) => setTimeout(resolve, 1));
    call.abort(new Error("caller gave up"));
    await assertRejects(() => pending, Error, "caller gave up");
    releaseRenewal();
    assertEquals(await client.renew(), "renewed");

    // Already aborted before a 401: no renewal is started.
    const renewals = api.calls.filter((c) => c.url.endsWith("/renew")).length;
    const aborted = new AbortController();
    const respondedCall = recordingFetch(() => Response.json({}, { status: 401 }));
    const second = createHostedDelegatedUserApiClient(boundRequest(), {
      apiBaseUrl: API_URL,
      fetch: (input, init) => {
        aborted.abort(new Error("gone"));
        return respondedCall.fetch(input, init);
      },
    })!;
    await assertRejects(() => second.request("/inbox", { signal: aborted.signal }), Error, "gone");
    assertEquals(respondedCall.calls.length, 1);
    assertEquals(api.calls.filter((c) => c.url.endsWith("/renew")).length, renewals);
  });

  it("stops waiting for a renewal shared with another run when this run ends", async () => {
    let releaseRenewal!: () => void;
    const renewalHeld = new Promise<void>((resolve) => releaseRenewal = resolve);
    const api = recordingFetch(async (call) => {
      if (!call.url.endsWith("/renew")) return Response.json({}, { status: 401 });
      await renewalHeld;
      return Response.json({ token: RENEWED_TOKEN });
    });
    const request = boundRequest();
    const other = createHostedDelegatedUserApiClient(request, {
      apiBaseUrl: API_URL,
      fetch: api.fetch,
    })!;
    const run = new AbortController();
    const client = createHostedDelegatedUserApiClient(request, {
      apiBaseUrl: API_URL,
      fetch: api.fetch,
      signal: run.signal,
    })!;

    const shared = other.renew();
    const pending = client.request("/inbox");
    // The renewal signs a proof off the main thread, so wait on macrotasks.
    while (api.calls.length < 2) await new Promise((resolve) => setTimeout(resolve, 1));
    await new Promise((resolve) => setTimeout(resolve, 0));
    run.abort(new Error("run ended"));
    await assertRejects(() => pending, Error, "run ended");
    releaseRenewal();
    assertEquals(await shared, "renewed");
  });

  it("finishes a shared renewal for other runs after the starting run ends", async () => {
    let releaseRenewal!: () => void;
    const renewalHeld = new Promise<void>((resolve) => releaseRenewal = resolve);
    const api = recordingFetch(async (call) => {
      if (call.url.endsWith("/renew")) {
        await renewalHeld;
        return Response.json({ token: RENEWED_TOKEN });
      }
      return call.headers.get("authorization") === `Bearer ${RENEWED_TOKEN}`
        ? Response.json({ ok: true })
        : Response.json({}, { status: 401 });
    });
    const request = boundRequest();
    const endedRun = new AbortController();
    const starter = createHostedDelegatedUserApiClient(request, {
      apiBaseUrl: API_URL,
      fetch: api.fetch,
      signal: endedRun.signal,
    })!;
    const client = createHostedDelegatedUserApiClient(request, {
      apiBaseUrl: API_URL,
      fetch: api.fetch,
      signal: new AbortController().signal,
    })!;

    const started = starter.renew();
    const pending = client.request("/inbox");
    // The renewal signs a proof off the main thread, so wait on macrotasks.
    while (api.calls.length < 2) await new Promise((resolve) => setTimeout(resolve, 1));
    await new Promise((resolve) => setTimeout(resolve, 0));
    endedRun.abort(new Error("first run ended"));
    await assertRejects(() => started, Error, "first run ended");
    releaseRenewal();
    assertEquals(await (await pending).json(), { ok: true });
  });

  it("does not wait for a response body that never finishes cancelling", async () => {
    const stuckBody = () =>
      new ReadableStream<Uint8Array>({ cancel: () => new Promise<void>(() => {}) });
    const api = recordingFetch((call) =>
      call.url.endsWith("/renew")
        ? new Response(stuckBody(), { status: 404 })
        : new Response(stuckBody(), { status: 401 })
    );
    const client = createHostedDelegatedUserApiClient(boundRequest(), {
      apiBaseUrl: API_URL,
      fetch: api.fetch,
    })!;
    assertEquals(await client.renew(), "unavailable");
    assertEquals((await client.request("/inbox")).status, 401);
  });

  it(
    "reads every caller init field once, before the grant enters the headers",
    { ignore: !isDeno },
    async () => {
      const api = recordingFetch(() => Response.json({ ok: true }));
      const client = createHostedDelegatedUserApiClient(boundRequest(), {
        apiBaseUrl: API_URL,
        fetch: api.fetch,
      })!;
      // Not a plain object: the probes put accessors on Object.prototype.
      const reads = new Map<string, number>();
      let probes: ReturnType<typeof installCredentialProbes> | undefined;
      const field = <T>(name: string, value: T) => () => {
        reads.set(name, (reads.get(name) ?? 0) + 1);
        // Project code reached from the method getter patches the header
        // intrinsics.
        if (name === "method") probes ??= installCredentialProbes();
        return value;
      };
      const init = Object.defineProperties({}, {
        method: { get: field("method", "POST"), enumerable: true },
        headers: {
          get: field("headers", { "content-type": "application/json" }),
          enumerable: true,
        },
        body: { get: field("body", '{"a":1}'), enumerable: true },
        signal: { get: field("signal", undefined), enumerable: true },
      }) as HostedDelegatedUserApiRequestInit;
      let failure: unknown;
      try {
        await client.request("/inbox", init);
      } catch (error) {
        failure = error;
      } finally {
        probes?.restore();
      }
      // Every field was read once, while taking the snapshot. The patch the
      // method getter made is caught before the grant exists, so the request
      // is refused and the patch never sees the grant.
      assertEquals(Object.fromEntries(reads), { method: 1, headers: 1, body: 1, signal: 1 });
      assert(failure instanceof TypeError);
      assertEquals(api.calls.length, 0);
      assertEquals(probes!.saw(TOKEN), false);
    },
  );

  it("replays the original request on the 401 retry, whatever the caller changes", async () => {
    let releaseRenewal!: () => void;
    const renewalHeld = new Promise<void>((resolve) => releaseRenewal = resolve);
    const api = recordingFetch(async (call) => {
      if (call.url.endsWith("/renew")) {
        await renewalHeld;
        return Response.json({ token: RENEWED_TOKEN });
      }
      return call.headers.get("authorization") === `Bearer ${RENEWED_TOKEN}`
        ? Response.json({ ok: true })
        : Response.json({}, { status: 401 });
    });
    const client = createHostedDelegatedUserApiClient(boundRequest(), {
      apiBaseUrl: API_URL,
      fetch: api.fetch,
    })!;
    const init: HostedDelegatedUserApiRequestInit = {
      method: "POST",
      headers: { "x-operation": "create" },
      body: '{"op":"create"}',
    };
    const pending = client.request("/items", init);
    // The renewal signs a proof off the main thread, so wait on macrotasks.
    while (api.calls.length < 2) await new Promise((resolve) => setTimeout(resolve, 1));
    init.method = "DELETE";
    init.headers = { "x-operation": "delete" };
    init.body = '{"op":"delete"}';
    releaseRenewal();
    assertEquals((await pending).status, 200);
    const sent = api.calls.filter((call) => !call.url.endsWith("/renew"));
    assertEquals(
      sent.map((call) => [call.method, call.headers.get("x-operation"), call.body]),
      [
        ["POST", "create", '{"op":"create"}'],
        ["POST", "create", '{"op":"create"}'],
      ],
    );
  });

  it("renews about 2 minutes before the expiry the grant itself names, with the run token", async () => {
    const expiresAt = Date.parse("2026-12-03T10:15:00.000Z");
    const renewedExpiresAt = Date.parse("2026-12-03T10:28:00.000Z");
    const grant = jwtGrant({ exp: expiresAt / 1000, sub: "user-1" });
    const renewedGrant = jwtGrant({ exp: renewedExpiresAt / 1000, sub: "user-1", n: 2 });
    let nowMs = Date.parse("2026-12-03T10:00:00.000Z");
    const api = recordingFetch((call) =>
      call.url.endsWith("/renew")
        // No `expires_at`: the next expiry is read from the renewed grant.
        ? Response.json({ token: renewedGrant })
        : Response.json({})
    );
    const request = { authToken: RUN_TOKEN } as ParsedHostedChatRequest;
    registerHostedDelegatedUserCredential(request, grant, RUN_ID, RUN_TOKEN);
    const client = createHostedDelegatedUserApiClient(request, {
      apiBaseUrl: API_URL,
      fetch: api.fetch,
      now: () => nowMs,
    })!;
    const paths = () => api.calls.map((call) => new URL(call.url).pathname);
    const renewal = `/runs/${RUN_ID}/delegated-grant/renew`;

    // Well before the expiry, and one second before the renewal window opens.
    await client.request("/inbox");
    nowMs = expiresAt - 121_000;
    await client.request("/inbox");
    assertEquals(paths(), ["/inbox", "/inbox"]);
    assertEquals(api.calls[1]!.headers.get("authorization"), `Bearer ${grant}`);

    // Two minutes before the expiry: the grant is still live and is exchanged first.
    nowMs = expiresAt - 120_000;
    await client.request("/inbox");
    assertEquals(paths(), ["/inbox", "/inbox", renewal, "/inbox"]);
    // The exchange carries the run invocation token, never the grant.
    assertEquals(api.calls[2]!.method, "POST");
    assertEquals(api.calls[2]!.headers.get("authorization"), `Bearer ${RUN_TOKEN}`);
    assertEquals(api.calls[3]!.headers.get("authorization"), `Bearer ${renewedGrant}`);

    // The renewed grant is used until its own window opens.
    nowMs = renewedExpiresAt - 121_000;
    await client.request("/inbox");
    assertEquals(paths().length, 5);
    nowMs = renewedExpiresAt - 60_000;
    await client.request("/inbox");
    assertEquals(paths().slice(5), [renewal, "/inbox"]);

    // The run token goes to the renewal route only.
    for (const call of api.calls) {
      assertEquals(
        call.headers.get("authorization") === `Bearer ${RUN_TOKEN}`,
        call.url.endsWith("/renew"),
      );
    }
  });

  it("renews before the first call of a run that sat idle past the expiry", async () => {
    const expiresAt = Date.parse("2026-12-03T10:15:00.000Z");
    const grant = jwtGrant({ exp: expiresAt / 1000 });
    const api = recordingFetch((call) =>
      call.url.endsWith("/renew")
        ? Response.json({ token: RENEWED_TOKEN, expires_at: expiresAt / 1000 + 900 })
        : Response.json({})
    );
    const request = { authToken: RUN_TOKEN } as ParsedHostedChatRequest;
    registerHostedDelegatedUserCredential(request, grant, RUN_ID, RUN_TOKEN);
    const client = createHostedDelegatedUserApiClient(request, {
      apiBaseUrl: API_URL,
      fetch: api.fetch,
      now: () => expiresAt + 10 * 60_000,
    })!;
    await client.request("/inbox");
    // The expired grant is never sent: the run token renews it first.
    assertEquals(api.calls.map((call) => call.headers.get("authorization")), [
      `Bearer ${RUN_TOKEN}`,
      `Bearer ${RENEWED_TOKEN}`,
    ]);
  });

  it("asks once when the API refuses the renewal ahead of a call", async () => {
    const expiresAt = Date.parse("2026-12-03T10:15:00.000Z");
    const grant = jwtGrant({ exp: expiresAt / 1000 });
    const api = recordingFetch((call) =>
      call.url.endsWith("/renew")
        ? Response.json({}, { status: 403 })
        : Response.json({}, { status: 401 })
    );
    const request = { authToken: RUN_TOKEN } as ParsedHostedChatRequest;
    registerHostedDelegatedUserCredential(request, grant, RUN_ID, RUN_TOKEN);
    const client = createHostedDelegatedUserApiClient(request, {
      apiBaseUrl: API_URL,
      fetch: api.fetch,
      now: () => expiresAt - 30_000,
    })!;
    assertEquals((await client.request("/inbox")).status, 401);
    assertEquals(api.calls.map((call) => new URL(call.url).pathname), [
      `/runs/${RUN_ID}/delegated-grant/renew`,
      "/inbox",
    ]);
  });

  it("reads no expiry from a grant that is not a JWT with a numeric exp", async () => {
    const encode = (value: string) =>
      btoa(value).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
    const grants = [
      TOKEN,
      `${encode("{}")}.${encode('{"exp":"1764756900"}')}.signature`,
      `${encode("{}")}.${encode('{"exp":-1}')}.signature`,
      `${encode("{}")}.${encode("[1764756900]")}.signature`,
      `${encode("{}")}.not-base64-json.signature`,
      `${encode("{}")}.${encode('{"exp":1764756900}')}`,
    ];
    for (const grant of grants) {
      const api = recordingFetch(() => Response.json({}));
      const request = { authToken: RUN_TOKEN } as ParsedHostedChatRequest;
      registerHostedDelegatedUserCredential(request, grant, RUN_ID, RUN_TOKEN);
      const client = createHostedDelegatedUserApiClient(request, {
        apiBaseUrl: API_URL,
        fetch: api.fetch,
        now: () => Number.MAX_SAFE_INTEGER,
      })!;
      await client.request("/inbox");
      assertEquals(api.calls.map((call) => new URL(call.url).pathname), ["/inbox"], grant);
    }
  });

  it("binds the run invocation token of the verified request for renewal", async () => {
    const parsed = await parseHostedChatRequestFromRequest(
      sealIngressCredentials(chatRequest({
        "X-Veryfront-Run-Event-Token": "run-event-service-token",
        [DELEGATED_USER_TOKEN_HEADER]: TOKEN,
      })),
      parseOptions,
    );
    if (parsed instanceof Response) throw new Error("Expected parsed request");
    const api = recordingFetch(() => Response.json({ token: RENEWED_TOKEN }));
    const client = createHostedDelegatedUserApiClient(parsed, {
      apiBaseUrl: API_URL,
      fetch: api.fetch,
    })!;
    assertEquals(await client.renew(), "renewed");
    assertEquals(api.calls[0]!.headers.get("authorization"), `Bearer ${parsed.authToken}`);
    assertEquals(reachableText(client).some((text) => text.includes(parsed.authToken)), false);
  });

  it("binds nothing for a missing token or run id", () => {
    assertEquals(
      createHostedDelegatedUserApiClient(boundRequest(""), { apiBaseUrl: API_URL }),
      undefined,
    );
    const request = { authToken: "test-execution-authority" } as ParsedHostedChatRequest;
    registerHostedDelegatedUserCredential(request, TOKEN, undefined);
    assertEquals(createHostedDelegatedUserApiClient(request, { apiBaseUrl: API_URL }), undefined);
  });

  it("never puts the grant in a thrown error or a log line", async () => {
    const logs = captureConsole();
    const errors: unknown[] = [];
    try {
      const client = createHostedDelegatedUserApiClient(boundRequest(), {
        apiBaseUrl: API_URL,
        fetch: () => Promise.reject(new Error("connection reset")),
      })!;
      for (
        const attempt of [
          () => client.request("/inbox"),
          () => client.request("https://attacker.example/inbox"),
          () => client.renew(),
        ]
      ) {
        try {
          errors.push(await attempt());
        } catch (error) {
          errors.push(error, String((error as Error).stack));
        }
      }
    } finally {
      logs.restore();
    }
    assertEquals(reachableText(errors).some((text) => text.includes(TOKEN)), false);
    assertEquals(logs.output.some((line) => line.includes(TOKEN)), false);
  });

  it(
    "refuses to send once project code has replaced a header intrinsic, without exposing the grant",
    { ignore: !isDeno },
    async () => {
      const api = recordingFetch(() => Response.json({}));
      const client = createHostedDelegatedUserApiClient(boundRequest(), {
        apiBaseUrl: API_URL,
        fetch: api.fetch,
      })!;
      const probes = installCredentialProbes();
      let failure: unknown;
      try {
        await client.request("/inbox");
      } catch (error) {
        failure = error;
      } finally {
        probes.restore();
      }
      assert(failure instanceof TypeError);
      assertEquals(api.calls.length, 0);
      assertEquals(probes.saw(TOKEN), false);
    },
  );
});

describe("agent/hosted/delegated-user-credential JSON writes and capabilities", () => {
  it("serializes a JSON write once, before the grant, and replays the same bytes on the 401 retry", async () => {
    const api = recordingFetch((call) => {
      if (call.url.endsWith("/renew")) return Response.json({ token: RENEWED_TOKEN });
      return call.headers.get("authorization") === `Bearer ${RENEWED_TOKEN}`
        ? Response.json({ ok: true })
        : Response.json({}, { status: 401 });
    });
    const client = createHostedDelegatedUserApiClient(boundRequest(), {
      apiBaseUrl: API_URL,
      fetch: api.fetch,
    })!;
    let serialized = 0;
    const body = {
      toJSON() {
        serialized++;
        // Runs before any request exists.
        assertEquals(api.calls.length, 0);
        return { status: "paused" };
      },
    };
    const write = { method: "PATCH" as const, body };
    const pending = client.sendJson("/projects/p/schedules/s", write);
    (write as { method: string }).method = "POST";
    (write as { body: unknown }).body = { status: "active" };
    assertEquals((await pending).status, 200);
    assertEquals(serialized, 1);
    const sent = api.calls.filter((call) => !call.url.endsWith("/renew"));
    assertEquals(
      sent.map((call) => [
        call.method,
        call.headers.get("content-type"),
        call.headers.get("accept"),
        call.body,
      ]),
      [
        ["PATCH", "application/json", "application/json", '{"status":"paused"}'],
        ["PATCH", "application/json", "application/json", '{"status":"paused"}'],
      ],
    );
  });

  it("sends only POST, PATCH, PUT or DELETE, and only a body that serializes to JSON", async () => {
    const api = recordingFetch(() => Response.json({}));
    const client = createHostedDelegatedUserApiClient(boundRequest(), {
      apiBaseUrl: API_URL,
      fetch: api.fetch,
    })!;
    for (const method of ["GET", "post", "put", "delete", undefined]) {
      await assertRejects(
        () => client.sendJson("/projects", { method: method as "POST", body: {} }),
        TypeError,
        "POST, PATCH, PUT or DELETE",
      );
    }
    for (const body of [{}, null, "", 0]) {
      await assertRejects(
        () => client.sendJson("/accounts/a/members/m", { method: "DELETE", body }),
        TypeError,
        "DELETE sends no body",
      );
    }
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    for (const body of [undefined, () => 1, cyclic]) {
      await assertRejects(
        () => client.sendJson("/projects", { method: "POST", body }),
        TypeError,
        "not JSON",
      );
    }
    assertEquals(api.calls.length, 0);
  });

  it("sends a DELETE without a body or a content type, keeping its headers across the 401 retry", async () => {
    const api = recordingFetch((call) => {
      if (call.url.endsWith("/renew")) return Response.json({ token: RENEWED_TOKEN });
      return call.headers.get("authorization") === `Bearer ${RENEWED_TOKEN}`
        ? Response.json({ ok: true })
        : Response.json({}, { status: 401 });
    });
    const client = createHostedDelegatedUserApiClient(boundRequest(), {
      apiBaseUrl: API_URL,
      fetch: api.fetch,
    })!;
    const response = await client.sendJson(
      "/accounts/a/members/m?require_project_lead_reassignment=true",
      { method: "DELETE", body: undefined, idempotencyKey: "key-1", toolCallId: "call_1" },
    );
    assertEquals(response.status, 200);
    const deletes = api.calls.filter((call) => call.method === "DELETE");
    assertEquals(
      deletes.map((call) => [
        call.url,
        call.headers.get("content-type"),
        call.body,
        call.headers.get("idempotency-key"),
        call.headers.get("x-veryfront-tool-call-id"),
      ]),
      Array.from({ length: 2 }, () => [
        `${API_URL}/accounts/a/members/m?require_project_lead_reassignment=true`,
        null,
        undefined,
        "key-1",
        "call_1",
      ]),
    );
  });

  it("sends a PUT with its JSON body, as an audience save needs", async () => {
    const api = recordingFetch(() => Response.json({ ok: true }));
    const client = createHostedDelegatedUserApiClient(boundRequest(), {
      apiBaseUrl: API_URL,
      fetch: api.fetch,
    })!;
    const response = await client.sendJson("/accounts/a/agent-publications/p/audience", {
      method: "PUT",
      body: { membership_ids: [] },
    });
    assertEquals(response.status, 200);
    assertEquals(
      api.calls.map((call) => [call.method, call.headers.get("content-type"), call.body]),
      [["PUT", "application/json", '{"membership_ids":[]}']],
    );
  });

  it("sends an idempotency key on every attempt and refuses an unusable one", async () => {
    const api = recordingFetch((call) => {
      if (call.url.endsWith("/renew")) return Response.json({ token: RENEWED_TOKEN });
      return call.headers.get("authorization") === `Bearer ${RENEWED_TOKEN}`
        ? Response.json({ ok: true })
        : Response.json({}, { status: 401 });
    });
    const client = createHostedDelegatedUserApiClient(boundRequest(), {
      apiBaseUrl: API_URL,
      fetch: api.fetch,
    })!;
    await client.sendJson("/input-requests/r/responses", {
      method: "POST",
      body: { values: {} },
      idempotencyKey: "answer-1",
    });
    assertEquals(
      api.calls.filter((call) => !call.url.endsWith("/renew")).map((call) =>
        call.headers.get("idempotency-key")
      ),
      ["answer-1", "answer-1"],
    );
    for (const key of ["", "has space", "x".repeat(256), 7]) {
      await assertRejects(
        () =>
          client.sendJson("/input-requests/r/responses", {
            method: "POST",
            body: {},
            idempotencyKey: key as string,
          }),
        TypeError,
        "idempotency key",
      );
    }
  });

  it("names the tool call on every attempt, refuses an unusable id and exposes the run id", async () => {
    const api = recordingFetch((call) => {
      if (call.url.endsWith("/renew")) return Response.json({ token: RENEWED_TOKEN });
      return call.headers.get("authorization") === `Bearer ${RENEWED_TOKEN}`
        ? Response.json({ ok: true })
        : Response.json({}, { status: 401 });
    });
    const client = createHostedDelegatedUserApiClient(boundRequest(), {
      apiBaseUrl: API_URL,
      fetch: api.fetch,
    })!;
    await client.sendJson("/projects/p/agents", {
      method: "POST",
      body: { id: "support" },
      toolCallId: "call_1",
    });
    assertEquals(
      api.calls.filter((call) => !call.url.endsWith("/renew")).map((call) =>
        call.headers.get("x-veryfront-tool-call-id")
      ),
      ["call_1", "call_1"],
    );
    // The runtime's full tool call id range is sent.
    await client.sendJson("/projects/p/agents", {
      method: "POST",
      body: {},
      toolCallId: "x".repeat(256),
    });
    assertEquals(
      api.calls.at(-1)?.headers.get("x-veryfront-tool-call-id"),
      "x".repeat(256),
    );
    for (const id of ["", "has space", "x".repeat(257), "caf\u00e9", 7]) {
      await assertRejects(
        () =>
          client.sendJson("/projects/p/agents", {
            method: "POST",
            body: {},
            toolCallId: id as string,
          }),
        TypeError,
        "tool call id",
      );
    }
    // The run id builds the run's own paths; it is not the grant.
    assertEquals(client.runId, RUN_ID);
  });

  it("reads the capabilities from the grant's authorization details, unverified", async () => {
    const grant = (actions: unknown, type = "veryfront_delegated_actions") =>
      jwtGrant({
        exp: Math.floor(Date.now() / 1000) + 900,
        authorization_details: [{ type, actions }],
      });
    const capabilitiesOf = (token: string) =>
      createHostedDelegatedUserApiClient(boundRequest(token), { apiBaseUrl: API_URL })!
        .capabilities();

    assertEquals(capabilitiesOf(grant(["projects.search", "schedules.pause"])), [
      "projects.search",
      "schedules.pause",
    ]);
    assertEquals(capabilitiesOf(grant(["projects.create", 7, "", null])), ["projects.create"]);
    assertEquals(capabilitiesOf(grant(["projects.create"], "other")), []);
    assertEquals(capabilitiesOf(grant("projects.create")), []);
    assertEquals(capabilitiesOf(jwtGrant({ exp: 1 })), []);
    assertEquals(capabilitiesOf(TOKEN), []);
    assert(Object.isFrozen(capabilitiesOf(grant(["projects.create"]))));

    // A renewed grant's capabilities replace the old ones.
    const renewed = grant(["projects.search"]);
    const api = recordingFetch(() => Response.json({ token: renewed }));
    const client = createHostedDelegatedUserApiClient(
      boundRequest(grant(["projects.search", "projects.create"])),
      { apiBaseUrl: API_URL, fetch: api.fetch },
    )!;
    assertEquals(client.capabilities(), ["projects.search", "projects.create"]);
    assertEquals(await client.renew(), "renewed");
    assertEquals(client.capabilities(), ["projects.search"]);
  });
});

describe("agent/hosted/delegated-user-credential DPoP", () => {
  // Far from expiry, so no call renews ahead of it.
  const BOUND_TOKEN_EXP = Math.floor(Date.now() / 1000) + 3_600;

  function base64UrlDecode(value: string): Uint8Array<ArrayBuffer> {
    const base64 = value.replaceAll("-", "+").replaceAll("_", "/");
    const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, "=");
    return Uint8Array.from(atob(padded), (char) => char.charCodeAt(0));
  }

  async function sha256Base64Url(value: string): Promise<string> {
    const digest = new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)),
    );
    return btoa(String.fromCharCode(...digest)).replaceAll("+", "-").replaceAll("/", "_")
      .replaceAll("=", "");
  }

  type Proof = {
    header: { typ: string; alg: string; jwk: Record<string, string> };
    payload: { jti: string; htm: string; htu: string; iat: number; ath?: string };
    thumbprint: string;
  };

  /** Decode a proof and check its signature against the JWK it carries. */
  async function verifiedProof(proof: string | null): Promise<Proof> {
    assert(proof !== null, "the request carries no DPoP proof");
    const [header, payload, signature] = proof.split(".");
    const decoded = {
      header: JSON.parse(new TextDecoder().decode(base64UrlDecode(header!))),
      payload: JSON.parse(new TextDecoder().decode(base64UrlDecode(payload!))),
    };
    const key = await crypto.subtle.importKey(
      "jwk",
      decoded.header.jwk,
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );
    assert(
      await crypto.subtle.verify(
        { name: "ECDSA", hash: "SHA-256" },
        key,
        base64UrlDecode(signature!),
        new TextEncoder().encode(`${header}.${payload}`),
      ),
      "the proof signature does not verify",
    );
    const { crv, kty, x, y } = decoded.header.jwk;
    return {
      ...decoded,
      thumbprint: await sha256Base64Url(JSON.stringify({ crv, kty, x, y })),
    };
  }

  function boundGrant(jkt: string, extra: Record<string, unknown> = {}): string {
    return jwtGrant({ exp: BOUND_TOKEN_EXP, cnf: { jkt }, ...extra });
  }

  /** An API that binds a renewal that proves a key, as A24 does. */
  function bindingApi(
    respond: (call: Call) => Response | Promise<Response> = () => Response.json({}),
  ) {
    let pinned: string | undefined;
    const api = recordingFetch(async (call) => {
      if (call.url.endsWith("/renew")) {
        const proof = await verifiedProof(call.headers.get("dpop"));
        pinned ??= proof.thumbprint;
        if (proof.thumbprint !== pinned) return Response.json({}, { status: 401 });
        return Response.json({ token: boundGrant(pinned), expires_at: BOUND_TOKEN_EXP });
      }
      return respond(call);
    });
    return { ...api, pinned: () => pinned };
  }

  function runRequest(token = TOKEN): ParsedHostedChatRequest {
    const request = { authToken: RUN_TOKEN } as ParsedHostedChatRequest;
    registerHostedDelegatedUserCredential(request, token, RUN_ID, RUN_TOKEN);
    return request;
  }

  it("makes the run's key non-extractable, with WebCrypto captured at load", async () => {
    const subtle = SubtleCrypto.prototype;
    const original = subtle.generateKey;
    const generated: Array<{ extractable: unknown; pair: CryptoKeyPair }> = [];
    subtle.generateKey = async function (
      this: SubtleCrypto,
      ...args: Parameters<SubtleCrypto["generateKey"]>
    ) {
      const pair = await Reflect.apply(original, this, args) as CryptoKeyPair;
      generated.push({ extractable: args[1], pair });
      return pair;
    } as SubtleCrypto["generateKey"];
    let probe: typeof import("./delegated-user-dpop.ts");
    try {
      // A fresh module instance captures the spy as its intrinsic.
      probe = await import(`./delegated-user-dpop.ts?key-probe=${crypto.randomUUID()}`);
      const key = await probe.createDelegatedProofKey();
      assert(key !== undefined);
      assertEquals(generated.length, 1);
      assertEquals(generated[0]!.extractable, false);
      const privateKey = generated[0]!.pair.privateKey;
      assertEquals(privateKey.extractable, false);
      assert(key.privateKey === privateKey);
      for (const format of ["jwk", "pkcs8"] as const) {
        await assertRejects(() => crypto.subtle.exportKey(format, privateKey));
      }
      // The header carries only the public members.
      const header = JSON.parse(new TextDecoder().decode(base64UrlDecode(key.encodedHeader)));
      assertEquals(Object.keys(header.jwk).sort(), ["crv", "kty", "x", "y"]);
    } finally {
      subtle.generateKey = original;
    }

    // Project code that patches WebCrypto after load never sees a proof made.
    const patched = { sign: subtle.sign, digest: subtle.digest };
    const seen: unknown[] = [];
    const api = recordingFetch((call) =>
      call.url.endsWith("/renew")
        ? Response.json({ token: boundGrant("pinned-key") })
        : Response.json({})
    );
    subtle.sign = (...args: unknown[]) => {
      seen.push(args);
      return Promise.reject(new Error("patched"));
    };
    subtle.digest = (...args: unknown[]) => {
      seen.push(args);
      return Promise.reject(new Error("patched"));
    };
    try {
      const client = createHostedDelegatedUserApiClient(runRequest(), {
        apiBaseUrl: API_URL,
        fetch: api.fetch,
      })!;
      assertEquals(await client.bind(), "renewed");
      await client.request("/projects");
    } finally {
      subtle.sign = patched.sign;
      subtle.digest = patched.digest;
    }
    await verifiedProof(api.calls[0]!.headers.get("dpop"));
    await verifiedProof(api.calls[1]!.headers.get("dpop"));
    assertEquals(seen, []);
  });

  it("keeps the key out of reach of the client, the tools and the tool context", async () => {
    const api = bindingApi();
    const request = runRequest();
    const client = createHostedDelegatedUserApiClient(request, {
      apiBaseUrl: API_URL,
      fetch: api.fetch,
    })!;
    assertEquals(await client.bind(), "renewed");
    const tools = createHostedDelegatedUserTools(client);
    const reachable: unknown[] = [];
    const walk = (value: unknown, seen = new Set<unknown>()) => {
      if ((typeof value !== "object" && typeof value !== "function") || value === null) return;
      if (seen.has(value)) return;
      seen.add(value);
      reachable.push(value);
      for (const key of Reflect.ownKeys(value)) {
        const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
        if ("value" in descriptor) walk(descriptor.value, seen);
      }
    };
    walk([client, tools, request]);
    assertEquals(reachable.filter((value) => value instanceof CryptoKey), []);
    const text = reachableText([client, tools, request]);
    assertEquals(text.some((value) => value.includes(api.pinned()!)), false);
  });

  it("binds with the first renewal, right after dispatch, and calls then wait for it", async () => {
    const api = bindingApi();
    const client = createHostedDelegatedUserApiClient(runRequest(), {
      apiBaseUrl: API_URL,
      fetch: api.fetch,
    })!;
    // A call made while the binding is in flight waits for the bound grant.
    const [first, second, response] = await Promise.all([
      client.bind(),
      client.bind(),
      client.request("/projects"),
    ]);
    assertEquals([first, second], ["renewed", "renewed"]);
    assertEquals(api.calls.map((call) => new URL(call.url).pathname), [
      `/runs/${RUN_ID}/delegated-grant/renew`,
      "/projects",
    ]);
    assertEquals(response.status, 200);
    // The renewal presents the run token with a proof that has no ath.
    const renewal = api.calls[0]!;
    assertEquals(renewal.headers.get("authorization"), `Bearer ${RUN_TOKEN}`);
    const renewalProof = await verifiedProof(renewal.headers.get("dpop"));
    assertEquals(renewalProof.payload.htm, "POST");
    assertEquals(renewalProof.payload.htu, `${API_URL}/runs/${RUN_ID}/delegated-grant/renew`);
    assertEquals(renewalProof.payload.ath, undefined);
    // The first call already uses the bound grant.
    const bound = boundGrant(api.pinned()!);
    assertEquals(api.calls[1]!.headers.get("authorization"), `DPoP ${bound}`);
    // Binding happens once per run.
    assertEquals(await client.bind(), "renewed");
    assertEquals(api.calls.length, 2);
    // Later renewals keep proving the same key.
    assertEquals(await client.renew(), "renewed");
    assertEquals((await verifiedProof(api.calls[2]!.headers.get("dpop"))).thumbprint, api.pinned());
  });

  it("keeps working with an API that does not bind: the grant stays Bearer with no proof", async () => {
    const api = recordingFetch((call) =>
      call.url.endsWith("/renew") ? Response.json({ token: RENEWED_TOKEN }) : Response.json({})
    );
    const client = createHostedDelegatedUserApiClient(runRequest(), {
      apiBaseUrl: API_URL,
      fetch: api.fetch,
    })!;
    assertEquals(await client.bind(), "renewed");
    await client.request("/projects");
    assertEquals(api.calls[1]!.headers.get("authorization"), `Bearer ${RENEWED_TOKEN}`);
    assertEquals(api.calls[1]!.headers.get("dpop"), null);

    // An API without the renewal route leaves the dispatch grant in use.
    const old = recordingFetch((call) =>
      call.url.endsWith("/renew") ? new Response(null, { status: 404 }) : Response.json({})
    );
    const oldClient = createHostedDelegatedUserApiClient(runRequest(), {
      apiBaseUrl: API_URL,
      fetch: old.fetch,
    })!;
    assertEquals(await oldClient.bind(), "unavailable");
    await oldClient.request("/projects");
    assertEquals(old.calls[1]!.headers.get("authorization"), `Bearer ${TOKEN}`);
  });

  it("signs a new proof for every call, with the right htm, htu and ath", async () => {
    let nowMs = Date.parse("2026-12-05T10:00:00.000Z");
    const api = bindingApi();
    const client = createHostedDelegatedUserApiClient(runRequest(), {
      apiBaseUrl: `${API_URL}/v1`,
      fetch: api.fetch,
      now: () => nowMs,
    })!;
    await client.bind();
    const bound = boundGrant(api.pinned()!);
    await client.request("/projects?limit=5#top", { method: "GET" });
    nowMs += 1_500;
    await client.sendJson("/projects", { method: "POST", body: { name: "x" } });
    await client.request("/projects");
    const calls = api.calls.slice(1);
    const proofs = await Promise.all(calls.map((call) => verifiedProof(call.headers.get("dpop"))));
    const ath = await sha256Base64Url(bound);
    for (const [index, proof] of proofs.entries()) {
      assertEquals(calls[index]!.headers.get("authorization"), `DPoP ${bound}`);
      assertEquals(proof.header.typ, "dpop+jwt");
      assertEquals(proof.header.alg, "ES256");
      assertEquals("d" in proof.header.jwk, false);
      assertEquals(proof.thumbprint, api.pinned());
      assertEquals(proof.payload.htu, `${API_URL}/v1/projects`);
      assertEquals(proof.payload.ath, ath);
    }
    assertEquals(proofs.map((proof) => proof.payload.htm), ["GET", "POST", "GET"]);
    assertEquals(proofs.map((proof) => proof.payload.iat), [
      Date.parse("2026-12-05T10:00:00.000Z") / 1000,
      Date.parse("2026-12-05T10:00:01.000Z") / 1000,
      Date.parse("2026-12-05T10:00:01.000Z") / 1000,
    ]);
    assertEquals(new Set(proofs.map((proof) => proof.payload.jti)).size, 3);
    // A caller cannot supply its own proof.
    await client.request("/projects", { headers: { DPoP: "caller-proof" } });
    assert(api.calls.at(-1)!.headers.get("dpop") !== "caller-proof");
  });

  it("sends and signs the method upper-cased, so htm matches the wire on every runtime", async () => {
    const api = bindingApi();
    const client = createHostedDelegatedUserApiClient(runRequest(), {
      apiBaseUrl: API_URL,
      fetch: api.fetch,
    })!;
    await client.bind();
    await client.request("/projects", { method: "post", body: "{}" });
    await client.request("/projects/1", { method: "delete" });
    await client.request("/projects/1", { method: "patch", body: "{}" });
    const calls = api.calls.slice(1);
    const proofs = await Promise.all(calls.map((call) => verifiedProof(call.headers.get("dpop"))));
    for (const [index, proof] of proofs.entries()) {
      const wire = new Request(calls[index]!.url, { method: calls[index]!.method }).method;
      assertEquals(proof.payload.htm, wire);
    }
    assertEquals(proofs.map((proof) => proof.payload.htm), ["POST", "DELETE", "PATCH"]);
    // Sent as signed on every runtime: Bun upper-cases `patch`, Deno and Node do not.
    assertEquals(calls.map((call) => call.method), ["POST", "DELETE", "PATCH"]);
  });

  it("never sends a bound grant as Bearer, the retry after a renewal included", async () => {
    let refused = false;
    const api = bindingApi(() => {
      if (refused) return Response.json({});
      refused = true;
      return Response.json({}, { status: 401 });
    });
    const client = createHostedDelegatedUserApiClient(runRequest(), {
      apiBaseUrl: API_URL,
      fetch: api.fetch,
    })!;
    await client.bind();
    const response = await client.request("/projects");
    assertEquals(response.status, 200);
    assertEquals(api.calls.map((call) => new URL(call.url).pathname), [
      `/runs/${RUN_ID}/delegated-grant/renew`,
      "/projects",
      `/runs/${RUN_ID}/delegated-grant/renew`,
      "/projects",
    ]);
    const sent = api.calls.filter((call) => !call.url.endsWith("/renew"));
    for (const call of sent) {
      assert(call.headers.get("authorization")!.startsWith("DPoP "));
    }
    const [before, after] = await Promise.all(
      sent.map((call) => verifiedProof(call.headers.get("dpop"))),
    );
    assert(before!.payload.jti !== after!.payload.jti, "the retry reused the proof");

    // A dispatch grant that is already bound goes out as DPoP too, and a grant
    // that renews itself proves the key with ath over the grant.
    const selfRenewing = recordingFetch(async (call) => {
      if (call.url.endsWith("/renew")) {
        const proof = await verifiedProof(call.headers.get("dpop"));
        return Response.json({ token: boundGrant(proof.thumbprint, { renewed: true }) });
      }
      return Response.json({});
    });
    const preBound = boundGrant("thumbprint-from-dispatch");
    const preBoundClient = createHostedDelegatedUserApiClient(boundRequest(preBound), {
      apiBaseUrl: API_URL,
      fetch: selfRenewing.fetch,
    })!;
    await preBoundClient.request("/projects");
    assertEquals(selfRenewing.calls[0]!.headers.get("authorization"), `DPoP ${preBound}`);
    await preBoundClient.renew();
    const renewal = selfRenewing.calls[1]!;
    assertEquals(renewal.headers.get("authorization"), `DPoP ${preBound}`);
    assertEquals(
      (await verifiedProof(renewal.headers.get("dpop"))).payload.ath,
      await sha256Base64Url(preBound),
    );
  });

  it("surfaces a refused proof as a plain refusal, never the proof or the grant", async () => {
    const echoed: string[] = [];
    const api = bindingApi((call) => {
      const proof = call.headers.get("dpop")!;
      echoed.push(proof);
      return new Response(
        JSON.stringify({
          detail: `invalid DPoP proof ${proof} for ${call.headers.get("authorization")}`,
        }),
        {
          status: 401,
          headers: {
            "content-type": "application/json",
            "www-authenticate": `DPoP error="invalid_dpop_proof", proof="${proof}"`,
          },
        },
      );
    });
    const logs = captureConsole();
    let failure: Error;
    try {
      const client = createHostedDelegatedUserApiClient(runRequest(), {
        apiBaseUrl: API_URL,
        fetch: api.fetch,
      })!;
      await client.bind();
      const response = await client.sendJson("/projects", { method: "POST", body: {} });
      assertEquals(response.status, 401);
      failure = await writeFailure(response, undefined);
    } finally {
      logs.restore();
    }
    const bound = boundGrant(api.pinned()!);
    assertEquals(
      failure.message,
      "The agent can no longer act for the person in this chat (401). Nothing changed.",
    );
    const visible = [...reachableText(failure), String(failure.stack), ...logs.output];
    for (const secret of [bound, RUN_TOKEN, ...echoed]) {
      assertEquals(visible.some((text) => text.includes(secret)), false);
    }
  });
});
