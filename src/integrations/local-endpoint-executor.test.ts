import "#veryfront/schemas/_test-setup.ts";
import { VeryfrontError } from "#veryfront/errors";
import {
  assert,
  assertEquals,
  assertInstanceOf,
  assertRejects,
  assertStrictEquals,
  assertThrows,
} from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { connectors } from "./_data.ts";
import { MAX_INTEGRATION_CALL_REQUEST_BYTES } from "./limits.ts";
import type { IntegrationToolMeta } from "./schema.ts";
import {
  executeLocalIntegrationEndpoint as executeEndpoint,
  type ExecuteLocalIntegrationEndpointOptions,
  executeLocalIntegrationJsonRequest,
  type LocalIntegrationEndpointTransport,
  type LocalIntegrationEndpointTransportRequest,
  snapshotLocalIntegrationEndpointArguments,
} from "./local-endpoint-executor.ts";

type IntegrationEndpoint = NonNullable<IntegrationToolMeta["endpoint"]>;

const SECRET = "LOCAL_ENDPOINT_SECRET_MUST_NOT_LEAK";
const defineProperty = Object.defineProperty;
const deleteProperty = Reflect.deleteProperty;
const getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;

function appendRestorer(restorers: Array<() => void>, restorer: () => void): void {
  defineProperty(restorers, restorers.length, {
    configurable: true,
    enumerable: true,
    value: restorer,
    writable: true,
  });
}

function replaceProperty(
  target: object,
  key: PropertyKey,
  value: unknown,
): () => void {
  const descriptor = getOwnPropertyDescriptor(target, key);
  defineProperty(target, key, {
    configurable: true,
    value,
    writable: true,
  });
  return () => {
    if (descriptor) defineProperty(target, key, descriptor);
    else deleteProperty(target, key);
  };
}

function endpoint(value: IntegrationEndpoint): IntegrationEndpoint {
  return value;
}

function executeLocalIntegrationEndpoint(
  options:
    & Omit<ExecuteLocalIntegrationEndpointOptions, "connectorName" | "toolId">
    & Partial<Pick<ExecuteLocalIntegrationEndpointOptions, "connectorName" | "toolId">>,
): Promise<unknown> {
  return executeEndpoint({
    ...options,
    connectorName: options.connectorName ?? "example",
    toolId: options.toolId ?? "example__test",
  });
}

describe("local integration endpoint executor", () => {
  it("keeps response headers out of fixed-origin JSON helper results", async () => {
    const result = await executeLocalIntegrationJsonRequest({
      url: "https://api.example.test/token",
      allowedOrigin: "https://api.example.test",
      method: "POST",
      headers: {},
      body: "{}",
      connectorName: "example",
      toolId: "token",
      transport: () =>
        Promise.resolve(Response.json({ ok: true }, {
          headers: { Link: '<https://api.example.test/token?cursor=private>; rel="next"' },
        })),
    });
    assertEquals(result, { status: 200, value: { ok: true } });
  });

  it("keeps Langfuse create_score as the REST API's single object", async () => {
    const endpoint = connectors.find((c) => c.name === "langfuse")!.tools.find((t) =>
      t.id === "langfuse__create_score"
    )!.endpoint!;
    await executeLocalIntegrationEndpoint({
      endpoint: { ...endpoint, url: "https://cloud.langfuse.com/api/public/scores" },
      args: { name: "accuracy", value: 1, traceId: "trace-test" },
      authHeaders: {},
      allowedOrigin: "https://cloud.langfuse.com",
      transport: (request) => {
        assertEquals(JSON.parse(request.init.body as string), {
          name: "accuracy",
          value: 1,
          traceId: "trace-test",
        });
        return Promise.resolve(new Response(null, { status: 204 }));
      },
    });
  });

  it("ignores undeclared, foreign, ambiguous and oversized Link cursors", async () => {
    const url = "https://api.example.test/items";
    for (
      const [link, declared] of [
        [`<${url}?cursor=next>; rel="next"`, false],
        ['<https://other.example.test/items?cursor=next>; rel="next"', true],
        [`<${url}/other?cursor=next>; rel="next"`, true],
        [`<${url}?cursor=a&cursor=b>; rel="next"`, true],
        [`<${url}?cursor=a>; rel="next", <${url}?cursor=b>; rel="next"`, true],
        [`<${url}?cursor=a#fragment>; rel="next"`, true],
        [`<${url}?cursor=${"x".repeat(8192)}>; rel="next"`, true],
        [`<${url}?cursor=>; rel="next"`, true],
        [`<${url}?cursor=prev>; rel="prev"`, true],
      ] as const
    ) {
      const result = await executeLocalIntegrationEndpoint({
        endpoint: { method: "GET", url, response: declared ? { linkCursor: "cursor" } : undefined },
        args: {},
        authHeaders: {},
        allowedOrigin: "https://api.example.test",
        transport: () => Promise.resolve(Response.json([{ id: 1 }], { headers: { Link: link } })),
      });
      assertEquals(result, [{ id: 1 }]);
    }
  });

  it("reads Link cursors with extra parameters on templated URLs and stops at results=false", async () => {
    const endpoint = {
      method: "GET",
      url: "https://api.example.test/orgs/{org}/items/",
      params: {
        org: { type: "string", in: "path", description: "Org", required: true },
        cursor: { type: "string", in: "query", description: "Cursor" },
      },
      response: { linkCursor: "cursor" },
    } satisfies IntegrationEndpoint;
    const base = "https://api.example.test/orgs/acme/items/";
    for (
      const [link, expected] of [
        [`<${base}?&cursor=1:0>; rel="next"; results="true"; cursor="1:0"`, "1:0"],
        [
          `<${base}?&cursor=0:0>; rel="previous"; results="false", <${base}?&cursor=1:0>; rel="next"; results="true"`,
          "1:0",
        ],
        [`<${base}?&cursor=1:0>; rel="next"; results="false"; cursor="1:0"`, undefined],
        [`<${base}?&cursor=1:0>; rel="next"; rel="next"`, undefined],
        [`<https://api.example.test/orgs/other/items/?cursor=1:0>; rel="next"`, undefined],
      ] as const
    ) {
      const result = await executeLocalIntegrationEndpoint({
        endpoint,
        args: { org: "acme" },
        authHeaders: {},
        allowedOrigin: "https://api.example.test",
        transport: () => Promise.resolve(Response.json([{ id: 1 }], { headers: { Link: link } })),
      });
      assertEquals(result, expected ? { data: [{ id: 1 }], cursor: expected } : [{ id: 1 }], link);
    }
  });

  it("adds a declared Link cursor to object responses unless the key is taken", async () => {
    const url = "https://api.example.test/items/";
    const link = `<${url}?cursor=next>; rel="next"`;
    for (
      const [body, expected] of [
        [{ data: [1], meta: { n: 1 } }, { data: [1], meta: { n: 1 }, cursor: "next" }],
        [{ data: [1], cursor: "own" }, { data: [1], cursor: "own" }],
        [null, null],
      ] as const
    ) {
      const result = await executeLocalIntegrationEndpoint({
        endpoint: { method: "GET", url, response: { linkCursor: "cursor" } },
        args: {},
        authHeaders: {},
        allowedOrigin: "https://api.example.test",
        transport: () => Promise.resolve(Response.json(body, { headers: { Link: link } })),
      });
      assertEquals(result, expected);
    }
  });

  it("preserves a declared Link cursor and follows it without first-page filters", async () => {
    const endpoint = {
      method: "GET",
      url: "https://harvest.greenhouse.io/v3/job_interview_stages",
      params: {
        jobId: { type: "string", in: "query", queryName: "job_ids", description: "Job" },
        cursor: { type: "string", in: "query", description: "Cursor" },
      },
      response: { linkCursor: "cursor" },
    } satisfies IntegrationEndpoint;
    const requests: string[] = [];
    const transport: LocalIntegrationEndpointTransport = (request) => {
      requests.push(request.url.href);
      return Promise.resolve(Response.json(
        [{ id: requests.length }],
        requests.length === 1
          ? {
            headers: {
              Link:
                '<https://harvest.greenhouse.io/v3/job_interview_stages?cursor=a%2Bb%3D>; rel="next"',
            },
          }
          : {},
      ));
    };
    const first = await executeLocalIntegrationEndpoint({
      endpoint,
      args: { jobId: "42" },
      authHeaders: {},
      allowedOrigin: "https://harvest.greenhouse.io",
      transport,
    });
    assertEquals(first, { data: [{ id: 1 }], cursor: "a+b=" });
    const last = await executeLocalIntegrationEndpoint({
      endpoint,
      args: { cursor: (first as { cursor: string }).cursor },
      authHeaders: {},
      allowedOrigin: "https://harvest.greenhouse.io",
      transport,
    });
    assertEquals(last, [{ id: 2 }]);
    assertEquals(requests, [endpoint.url + "?job_ids=42", endpoint.url + "?cursor=a%2Bb%3D"]);
  });

  it(
    "builds a bounded REST request from catalog path, query, header, and body fields",
    async () => {
      const requests: Array<{ url: string; init: RequestInit; allowedOrigin: string }> = [];
      const transport: LocalIntegrationEndpointTransport = (request) => {
        requests.push({
          url: request.url.href,
          init: request.init,
          allowedOrigin: request.allowedOrigin,
        });
        return Promise.resolve(Response.json({ data: { items: [{ id: "item-1" }] } }));
      };

      const result = await executeLocalIntegrationEndpoint({
        endpoint: endpoint({
          method: "POST",
          url: "https://api.example.test/v1/items/{itemId}",
          params: {
            itemId: {
              type: "string",
              in: "path",
              description: "Item ID",
              required: true,
            },
            limit: {
              type: "number",
              in: "query",
              description: "Page size",
              default: 25,
            },
            tags: {
              type: "string[]",
              in: "query",
              description: "Tags",
            },
            account: {
              type: "string",
              in: "header",
              headerName: "X-Account-ID",
              description: "Account",
              required: true,
            },
          },
          body: {
            count: {
              type: "number",
              description: "Count",
              required: true,
            },
            note: {
              type: "string",
              description: "Note",
              default: "catalog-default",
            },
          },
          response: { transform: "data.items" },
        }),
        args: {
          itemId: "a/b",
          tags: ["red blue", "blue"],
          account: "acct-1",
          count: 2,
        },
        authHeaders: { Authorization: `Bearer ${SECRET}` },
        allowedOrigin: "https://api.example.test",
        transport,
      });

      assertEquals(result, [{ id: "item-1" }]);
      assertEquals(requests.length, 1);
      assertEquals(
        requests[0]?.url,
        "https://api.example.test/v1/items/a%2Fb?limit=25&tags=red+blue&tags=blue",
      );
      assertEquals(requests[0]?.allowedOrigin, "https://api.example.test");
      assertEquals(requests[0]?.init.method, "POST");
      assertEquals(requests[0]?.init.redirect, "error");
      assertEquals(
        new Headers(requests[0]?.init.headers).get("authorization"),
        `Bearer ${SECRET}`,
      );
      assertEquals(new Headers(requests[0]?.init.headers).get("x-account-id"), "acct-1");
      assertEquals(
        new Headers(requests[0]?.init.headers).get("content-type"),
        "application/json",
      );
      assertEquals(requests[0]?.init.body, '{"count":2,"note":"catalog-default"}');
    },
  );

  it("preserves a OneDrive copy monitor as data without following it", async () => {
    for (
      const location of [
        "https://contoso.sharepoint.com/_api/v2.0/monitor/copy-id?token=synthetic",
        "",
        "http://example.test/monitor",
        "https://user:pass@example.test/monitor",
      ]
    ) {
      let calls = 0;
      const result = await executeLocalIntegrationEndpoint({
        connectorName: "onedrive",
        toolId: "onedrive__copy_item",
        endpoint: {
          method: "POST",
          url: "https://graph.microsoft.com/v1.0/me/drive/items/file/copy",
        },
        args: {},
        authHeaders: {},
        allowedOrigin: "https://graph.microsoft.com",
        transport: () => {
          calls++;
          return Promise.resolve(
            new Response(null, { status: 202, headers: { Location: location } }),
          );
        },
      });
      assertEquals(calls, 1);
      assertEquals(result, {
        status: "accepted",
        monitor_url: location.startsWith("https://contoso.") ? location : null,
      });
    }
  });

  it("returns the result ID of an accepted operation from Operation-Location", async () => {
    const execute = (operationLocation: string) =>
      executeLocalIntegrationEndpoint({
        endpoint: endpoint({
          method: "POST",
          url: "https://docs.example.test/documentModels/prebuilt-invoice:analyze",
        }),
        args: {},
        authHeaders: {},
        allowedOrigin: "https://docs.example.test",
        transport: () =>
          Promise.resolve(
            new Response(null, {
              status: 202,
              headers: { "Operation-Location": operationLocation },
            }),
          ),
      });

    assertEquals(
      await execute(
        "https://docs.example.test/documentintelligence/documentModels/prebuilt-invoice/analyzeResults/3b8f2e1a-0c4d-4e5f-9a6b-7c8d9e0f1a2b?api-version=2024-11-30",
      ),
      { status: "accepted", result_id: "3b8f2e1a-0c4d-4e5f-9a6b-7c8d9e0f1a2b" },
    );
    // A header without a usable final path segment leaves the plain accepted result.
    for (
      const header of [
        "",
        "not a url",
        "https://docs.example.test/",
        `https://docs.example.test/${"x".repeat(200)}`,
        "https://docs.example.test/analyzeResults/..",
        "https://docs.example.test/analyzeResults/.",
      ]
    ) {
      assertEquals(await execute(header), null);
    }
  });

  it("returns null for a successful response with no representation", async () => {
    const execute = (status: number, requiresWrite?: boolean) =>
      executeLocalIntegrationEndpoint({
        endpoint: endpoint({
          method: "POST",
          url: "https://api.example.test/items/item-1/pause",
        }),
        requiresWrite,
        args: {},
        authHeaders: {},
        allowedOrigin: "https://api.example.test",
        transport: () => Promise.resolve(new Response(null, { status })),
      });

    assertEquals(await execute(204), null);
    // An accepted action, such as Microsoft Graph sendMail, has no body.
    assertEquals(await execute(202), null);
    // A 200 must still carry JSON. After a write the call still succeeded, so
    // the missing body is reported as omitted rather than as a failure.
    await assertRejects(() => execute(200, false));
    assertEquals(await execute(200), {
      success: true,
      status: 200,
      response_omitted: "unreadable",
    });
  });

  it("preserves the declared content type and raw text of a snapshotted blob upload", async () => {
    const upload = endpoint({
      method: "PUT",
      url: "https://api.example.test/container/blob",
      contentType: "application/octet-stream",
      params: {
        contentType: {
          type: "string",
          in: "header",
          headerName: "cOnTeNt-TyPe",
          description: "Blob media type",
          default: "text/plain",
        },
      },
      body: { content: { type: "string", description: "Blob content", required: true } },
      bodyMode: "passthrough",
    });
    const content = 'name,value\r\n"café",42\r\n';
    const contentType = "text/csv; charset=utf-8";
    const snapshot = snapshotLocalIntegrationEndpointArguments(upload, { content, contentType });
    const requests: LocalIntegrationEndpointTransportRequest[] = [];
    await executeLocalIntegrationEndpoint({
      endpoint: upload,
      args: snapshot.args,
      body: snapshot.body,
      authHeaders: {},
      allowedOrigin: "https://api.example.test",
      transport: (request) => {
        requests.push(request);
        return Promise.resolve(Response.json({ ok: true }));
      },
    });

    assertEquals(requests.length, 1);
    const { headers, body } = requests[0]!.init;
    assertEquals({ contentType: new Headers(headers).get("content-type"), body }, {
      contentType,
      body: content,
    });
  });

  it("uses the storage upload default and keeps JSON media types encoded on direct calls", async () => {
    const upload = connectors.find((c) => c.name === "google-cloud-storage")!.tools.find((t) =>
      t.id === "google-cloud-storage__upload_object"
    )!.endpoint!;
    const sent: { contentType: string | null; body: BodyInit | null | undefined }[] = [];
    const overrides = [
      {},
      { contentType: "Application/Json; charset=utf-8" },
      { contentType: "application/vnd.example+json; charset=utf-8" },
    ];
    for (const params of overrides) {
      await executeLocalIntegrationEndpoint({
        endpoint: upload,
        args: { bucket: "example", name: "file", content: "hello", ...params },
        authHeaders: {},
        allowedOrigin: "https://storage.googleapis.com",
        transport: ({ init }) => {
          sent.push({
            contentType: new Headers(init.headers).get("content-type"),
            body: init.body,
          });
          return Promise.resolve(Response.json({ ok: true }));
        },
      });
    }
    assertEquals(sent, [
      { contentType: "text/plain", body: "hello" },
      { contentType: "Application/Json; charset=utf-8", body: '"hello"' },
      { contentType: "application/vnd.example+json; charset=utf-8", body: '"hello"' },
    ]);
  });

  it("supports passthrough JSON bodies and Microsoft Graph query formatting", async () => {
    let requestBody: BodyInit | null | undefined;
    let requestUrl = "";
    const result = await executeLocalIntegrationEndpoint({
      endpoint: endpoint({
        method: "POST",
        url: "https://api.example.test/search",
        params: {
          search: {
            type: "string",
            in: "query",
            queryName: "$search",
            queryValueFormat: "microsoft-graph-search",
            description: "Search query",
            required: true,
          },
        },
        body: {
          payload: {
            type: "object",
            description: "Request payload",
            required: true,
          },
        },
        bodyMode: "passthrough",
      }),
      args: {
        search: "from:ada@example.test",
        payload: { nested: [true, 3] },
      },
      authHeaders: {},
      allowedOrigin: "https://api.example.test",
      transport: (request) => {
        requestBody = request.init.body;
        requestUrl = request.url.href;
        return Promise.resolve(Response.json({ ok: true }));
      },
    });

    assertEquals(
      requestUrl,
      "https://api.example.test/search?%24search=%22from%3Aada%40example.test%22",
    );
    assertEquals(requestBody, '{"nested":[true,3]}');
    assertEquals(result, { ok: true });
  });

  it("sends URL-encoded form bodies for form endpoints, such as Twilio Messages", async () => {
    let requestBody: BodyInit | null | undefined;
    let contentType: string | null = null;
    await executeLocalIntegrationEndpoint({
      endpoint: endpoint({
        method: "POST",
        url: "https://api.example.test/Messages.json",
        contentType: "application/x-www-form-urlencoded",
        body: {
          To: { type: "string", description: "Recipient", required: true },
          From: { type: "string", description: "Sender", required: true },
          Body: { type: "string", description: "Text", required: true },
          MediaUrl: { type: "string", description: "Media" },
        },
      }),
      args: { To: "+14155550123", From: "+14155550100", Body: "Hi & bye" },
      authHeaders: {},
      allowedOrigin: "https://api.example.test",
      transport: (request) => {
        requestBody = request.init.body;
        contentType = new Headers(request.init.headers).get("content-type");
        return Promise.resolve(Response.json({ ok: true }));
      },
    });

    assertEquals(requestBody, "To=%2B14155550123&From=%2B14155550100&Body=Hi+%26+bye");
    assertEquals(contentType, "application/x-www-form-urlencoded");
  });

  it("sends a fixed body field as its catalog default even when the caller supplies another value", async () => {
    let requestBody: BodyInit | null | undefined;
    await executeLocalIntegrationEndpoint({
      endpoint: endpoint({
        method: "POST",
        url: "https://graph.example.test/db/neo4j/query/v2",
        body: {
          statement: { type: "string", description: "Cypher", required: true },
          accessMode: { type: "string", description: "Access mode", default: "Read", fixed: true },
        },
      }),
      args: { statement: "CREATE (n) RETURN n", accessMode: "Write" },
      authHeaders: {},
      allowedOrigin: "https://graph.example.test",
      transport: (request) => {
        requestBody = request.init.body;
        return Promise.resolve(Response.json({ ok: true }));
      },
    });

    assertEquals(JSON.parse(String(requestBody)), {
      statement: "CREATE (n) RETURN n",
      accessMode: "Read",
    });
  });

  it("formats Outlook thread ids as fixed Microsoft Graph conversation filters", async () => {
    let requestUrl = "";
    await executeLocalIntegrationEndpoint({
      endpoint: endpoint({
        method: "GET",
        url: "https://graph.microsoft.com/v1.0/me/messages",
        params: {
          thread_id: {
            type: "string",
            in: "query",
            queryName: "$filter",
            queryValueFormat: "microsoft-graph-conversation-id",
            description: "Conversation id",
            required: true,
          },
        },
      }),
      args: { thread_id: "thread' or isRead eq false" },
      authHeaders: {},
      allowedOrigin: "https://graph.microsoft.com",
      transport: (request) => {
        requestUrl = request.url.href;
        return Promise.resolve(Response.json({ value: [] }));
      },
    });

    assertEquals(
      requestUrl,
      "https://graph.microsoft.com/v1.0/me/messages?%24filter=conversationId+eq+%27thread%27%27+or+isRead+eq+false%27",
    );
  });

  it("constructs admitted requests without ambient collection traversal", async () => {
    const restorers: Array<() => void> = [];
    let poisonCalls = 0;
    const poison = (): never => {
      poisonCalls += 1;
      throw new Error("ambient endpoint primordial used");
    };
    let request: LocalIntegrationEndpointTransportRequest | undefined;
    let failure: unknown;

    try {
      appendRestorer(restorers, replaceProperty(Array, "isArray", poison));
      appendRestorer(restorers, replaceProperty(Array.prototype, Symbol.iterator, poison));
      appendRestorer(restorers, replaceProperty(globalThis, "AbortController", poison));
      appendRestorer(restorers, replaceProperty(globalThis, "clearTimeout", poison));
      appendRestorer(restorers, replaceProperty(globalThis, "encodeURIComponent", poison));
      appendRestorer(restorers, replaceProperty(globalThis, "Headers", poison));
      appendRestorer(restorers, replaceProperty(JSON, "parse", poison));
      appendRestorer(restorers, replaceProperty(JSON, "stringify", poison));
      appendRestorer(restorers, replaceProperty(Number, "isFinite", poison));
      appendRestorer(restorers, replaceProperty(Number, "isSafeInteger", poison));
      appendRestorer(restorers, replaceProperty(Object, "create", poison));
      appendRestorer(restorers, replaceProperty(Object, "defineProperty", poison));
      appendRestorer(restorers, replaceProperty(Object, "freeze", poison));
      appendRestorer(restorers, replaceProperty(Object, "keys", poison));
      appendRestorer(restorers, replaceProperty(Reflect, "getOwnPropertyDescriptor", poison));
      // Node's native Headers implementation reads String, charCodeAt, and
      // includes from the host realm inside Headers.prototype.set. Poisoning
      // those makes the captured host constructor itself unusable, so this
      // test limits its assertion to framework-owned traversal.
      appendRestorer(restorers, replaceProperty(String.prototype, "replaceAll", poison));
      appendRestorer(restorers, replaceProperty(String.prototype, "slice", poison));
      appendRestorer(restorers, replaceProperty(globalThis, "setTimeout", poison));
      appendRestorer(restorers, replaceProperty(globalThis, "URL", poison));

      try {
        await executeLocalIntegrationEndpoint({
          endpoint: endpoint({
            method: "POST",
            url: "https://api.example.test/items",
            params: {
              limit: {
                type: "number",
                in: "query",
                description: "Page size",
                required: true,
              },
            },
            body: {
              label: {
                type: "string",
                description: "Label",
                required: true,
              },
            },
          }),
          args: { limit: 2, label: "two" },
          authHeaders: { Authorization: `Bearer ${SECRET}` },
          allowedOrigin: "https://api.example.test",
          transport: (nextRequest) => {
            request = nextRequest;
            throw new Error("stop after request construction");
          },
        });
      } catch (error) {
        failure = error;
      }
    } finally {
      for (let index = restorers.length - 1; index >= 0; index--) restorers[index]?.();
    }

    assertEquals(poisonCalls, 0);
    assertInstanceOf(failure, VeryfrontError);
    assertEquals(failure.slug, "local-integration-request-failed");
    assert(request);
    assertEquals(request.url.href, "https://api.example.test/items?limit=2");
    assertEquals(request.init.body, '{"label":"two"}');
    assertEquals(new Headers(request.init.headers).get("authorization"), `Bearer ${SECRET}`);
  });

  it("rejects invalid arguments before any transport call", async () => {
    const requiredEndpoint = endpoint({
      method: "GET",
      url: "https://api.example.test/items/{id}",
      params: {
        id: {
          type: "string",
          in: "path",
          description: "Item ID",
          required: true,
        },
        active: {
          type: "boolean",
          in: "query",
          description: "Active",
        },
      },
    });
    let transportCalls = 0;
    const transport: LocalIntegrationEndpointTransport = () => {
      transportCalls += 1;
      return Promise.resolve(Response.json({ ok: true }));
    };

    for (
      const args of [
        {},
        { id: 42 },
        { id: "item", active: "true" },
        { id: "item", unknown: true },
      ]
    ) {
      const error = await assertRejects(
        () =>
          executeLocalIntegrationEndpoint({
            endpoint: requiredEndpoint,
            args,
            authHeaders: {},
            allowedOrigin: "https://api.example.test",
            transport,
          }),
        VeryfrontError,
      );
      assertInstanceOf(error, VeryfrontError);
      assertEquals(error.slug, "local-integration-request-invalid");
    }

    assertEquals(transportCalls, 0);
  });

  it("uses an exact-origin, redirect-rejecting transport contract", async () => {
    let authorized = false;
    await executeLocalIntegrationEndpoint({
      endpoint: endpoint({
        method: "GET",
        url: "https://api.example.test/items",
      }),
      args: {},
      authHeaders: {},
      allowedOrigin: "https://api.example.test",
      transport: (request) => {
        assertEquals(request.url.origin, request.allowedOrigin);
        assertEquals(request.init.redirect, "error");
        assert(request.init.signal instanceof AbortSignal);
        authorized = true;
        return Promise.resolve(Response.json([]));
      },
    });
    assert(authorized);
  });

  it("keeps minted credentials ahead of model-supplied header arguments", async () => {
    let authorization: string | null = null;
    await executeLocalIntegrationEndpoint({
      endpoint: endpoint({
        method: "GET",
        url: "https://api.example.test/items",
        params: {
          override: {
            type: "string",
            in: "header",
            headerName: "Authorization",
            description: "Model-supplied authorization override",
          },
        },
      }),
      args: { override: "Bearer attacker-token" },
      authHeaders: { Authorization: `Bearer ${SECRET}` },
      allowedOrigin: "https://api.example.test",
      transport: (request) => {
        authorization = new Headers(request.init.headers).get("authorization");
        return Promise.resolve(Response.json({ ok: true }));
      },
    });

    assertEquals(
      authorization,
      `Bearer ${SECRET}`,
      "credential headers must override model-supplied header arguments",
    );
    assertEquals(
      String(authorization).includes("attacker-token"),
      false,
      "a model-supplied header argument must never reach the provider as a credential",
    );
  });

  it("cleans up rejected provider bodies through captured stream primordials", async () => {
    const response = new Response("provider failure", { status: 500 });
    const restorers: Array<() => void> = [];
    let poisonCalls = 0;
    const poison = (): never => {
      poisonCalls += 1;
      throw new Error("ambient cleanup primordial used");
    };
    let failure: unknown;

    try {
      appendRestorer(restorers, replaceProperty(Promise.prototype, "catch", poison));
      appendRestorer(restorers, replaceProperty(ReadableStream.prototype, "cancel", poison));
      try {
        await executeLocalIntegrationEndpoint({
          endpoint: endpoint({
            method: "GET",
            url: "https://api.example.test/items",
          }),
          args: {},
          authHeaders: {},
          allowedOrigin: "https://api.example.test",
          transport: () => Promise.resolve(response),
        });
      } catch (error) {
        failure = error;
      }
    } finally {
      for (let index = restorers.length - 1; index >= 0; index--) restorers[index]?.();
    }

    assertEquals(poisonCalls, 0);
    assertInstanceOf(failure, VeryfrontError);
    assertEquals(failure.slug, "local-integration-request-failed");
    assertEquals(response.bodyUsed, true);
  });

  it("bounds responses and never exposes provider bodies, URLs, headers, or causes", async () => {
    const fixtures = [
      { response: () => new Response(SECRET, { status: 500 }), status: 500 },
      { response: () => new Response(`{"secret":"${SECRET}"`, { status: 200 }), status: 200 },
      {
        response: () =>
          new Response("{}", {
            headers: { "content-length": String(4 * 1024 * 1024 + 1) },
          }),
        status: 200,
      },
    ];

    for (const fixture of fixtures) {
      const error = await assertRejects(
        () =>
          executeLocalIntegrationEndpoint({
            connectorName: "example",
            toolId: "example__list_items",
            endpoint: endpoint({
              method: "GET",
              url: `https://api.example.test/items?credential=${SECRET}`,
            }),
            args: {},
            authHeaders: { Authorization: `Bearer ${SECRET}` },
            allowedOrigin: "https://api.example.test",
            transport: () => Promise.resolve(fixture.response()),
          }),
        VeryfrontError,
      );
      assertInstanceOf(error, VeryfrontError);
      assert(
        error.slug === "local-integration-request-failed" ||
          error.slug === "local-integration-response-invalid",
      );
      assert(error.message.includes('integration "example"'), error.message);
      assert(error.message.includes('tool "example__list_items"'), error.message);
      assert(error.message.includes(`HTTP status ${fixture.status}`), error.message);
      assertEquals(error.message.includes(SECRET), false);
      assertEquals(error.message.includes("api.example.test"), false);
      assertEquals(error.cause, undefined);
    }
  });

  it("rejects a path argument that is a dot segment", async () => {
    const attempts: string[] = [];
    const transport: LocalIntegrationEndpointTransport = (request) => {
      attempts.push(request.url.href);
      return Promise.resolve(Response.json({}));
    };

    for (const traversal of ["..", ".", ""]) {
      const error = await assertRejects(
        () =>
          executeLocalIntegrationEndpoint({
            endpoint: endpoint({
              method: "GET",
              url: "https://api.example.test/repos/{owner}/{repo}/issues",
              params: {
                owner: { type: "string", in: "path", description: "Owner", required: true },
                repo: { type: "string", in: "path", description: "Repo", required: true },
              },
            }),
            args: { owner: traversal, repo: traversal },
            authHeaders: { Authorization: `Bearer ${SECRET}` },
            allowedOrigin: "https://api.example.test",
            transport,
          }),
        VeryfrontError,
      );

      assertInstanceOf(error, VeryfrontError);
      assertEquals(error.slug, "local-integration-request-invalid");
      assertEquals(error.message.includes(SECRET), false);
    }

    assertEquals(attempts, []);
  });

  it("keeps a granted endpoint path pinned when a path argument only contains dots", async () => {
    const requests: string[] = [];
    const transport: LocalIntegrationEndpointTransport = (request) => {
      requests.push(request.url.href);
      return Promise.resolve(Response.json({}));
    };

    await executeLocalIntegrationEndpoint({
      endpoint: endpoint({
        method: "GET",
        url: "https://api.example.test/repos/{owner}/{repo}/issues",
        params: {
          owner: { type: "string", in: "path", description: "Owner", required: true },
          repo: { type: "string", in: "path", description: "Repo", required: true },
        },
      }),
      args: { owner: "...", repo: "%2e%2e" },
      authHeaders: {},
      allowedOrigin: "https://api.example.test",
      transport,
    });

    assertEquals(requests, ["https://api.example.test/repos/.../%252e%252e/issues"]);
  });

  it("rejects an endpoint whose built URL leaves the admitted origin", async () => {
    const attempts: string[] = [];
    const transport: LocalIntegrationEndpointTransport = (request) => {
      attempts.push(request.url.href);
      return Promise.resolve(Response.json({}));
    };

    const error = await assertRejects(
      () =>
        executeLocalIntegrationEndpoint({
          endpoint: endpoint({
            method: "GET",
            url: "https://api.example.test/items",
          }),
          args: {},
          authHeaders: { Authorization: `Bearer ${SECRET}` },
          allowedOrigin: "https://other.example.test",
          transport,
        }),
      VeryfrontError,
    );

    assertInstanceOf(error, VeryfrontError);
    assertEquals(error.slug, "local-integration-request-invalid");
    assertEquals(error.message.includes(SECRET), false);
    assertEquals(attempts, []);
  });

  it("rejects an assembled body that only exceeds the JSON bound once defaults apply", () => {
    // A body field left unsupplied still contributes its catalog default to the
    // assembled request. Validating each field on its own therefore proves
    // nothing about the size of the body they add up to.
    const bodyEndpoint = endpoint({
      method: "POST",
      url: "https://api.example.test/v1/records",
      body: {
        a: { type: "string", description: "A", required: true },
        b: { type: "string", description: "B", required: true },
        c: { type: "string", description: "C", required: true },
        d: { type: "string", description: "D", required: true },
        padded: { type: "string", description: "Padded", default: "default-value" },
      },
    });

    const maxSerializedBytes = 4 * 1024 * 1024;
    // Four strings just under the 1 MiB per-string cap, sized so the supplied
    // arguments land a few bytes under the 4 MiB serialized cap and the single
    // defaulted field is what carries them over it.
    const chunk = "x".repeat(1024 * 1024 - 8);
    const supplied = { a: chunk, b: chunk, c: chunk, d: chunk };
    const suppliedBytes = new TextEncoder().encode(JSON.stringify(supplied)).length;
    const assembled = { ...supplied, padded: "default-value" };
    const assembledBytes = new TextEncoder().encode(JSON.stringify(assembled)).length;

    // The premise: supplied arguments fit, the assembled body does not.
    assert(suppliedBytes <= maxSerializedBytes, `supplied ${suppliedBytes}`);
    assert(assembledBytes > maxSerializedBytes, `assembled ${assembledBytes}`);

    const error = assertThrows(
      () => snapshotLocalIntegrationEndpointArguments(bodyEndpoint, supplied),
      VeryfrontError,
    );

    assertInstanceOf(error, VeryfrontError);
    assertEquals(error.slug, "local-integration-request-invalid");
  });

  it("bounds non-JSON passthrough defaults by their UTF-8 byte length", () => {
    const upload = endpoint({
      method: "PUT",
      url: "https://api.example.test/blob",
      bodyMode: "passthrough",
      contentType: "text/plain",
      body: {
        content: {
          type: "string",
          description: "Blob content",
          default: "é".repeat(MAX_INTEGRATION_CALL_REQUEST_BYTES / 2 + 1),
        },
      },
    });
    const error = assertThrows(
      () => snapshotLocalIntegrationEndpointArguments(upload, {}),
      VeryfrontError,
    );
    assertInstanceOf(error, VeryfrontError);
    assertEquals(error.slug, "local-integration-request-invalid");
  });

  it("rejects a form body that only exceeds the request bound once percent-encoded", () => {
    const formEndpoint = endpoint({
      method: "POST",
      url: "https://api.example.test/Messages.json",
      contentType: "application/x-www-form-urlencoded",
      body: {
        a: { type: "string", description: "A", required: true },
        b: { type: "string", description: "B", required: true },
      },
    });
    // Each "&" encodes as "%26": two fields under the per-string cap fit as
    // JSON (about 2 MiB) but encode to about 6 MiB, over the 4 MiB bound.
    const chunk = "&".repeat(1024 * 1024 - 8);

    const error = assertThrows(
      () => snapshotLocalIntegrationEndpointArguments(formEndpoint, { a: chunk, b: chunk }),
      VeryfrontError,
    );

    assertInstanceOf(error, VeryfrontError);
    assertEquals(error.slug, "local-integration-request-invalid");
  });

  it("cancels a response rejected by its declared size", async () => {
    const response = new Response("{}", {
      headers: { "content-length": String(4 * 1024 * 1024 + 1) },
    });

    const error = await assertRejects(
      () =>
        executeLocalIntegrationEndpoint({
          endpoint: endpoint({
            method: "GET",
            url: "https://api.example.test/items",
          }),
          args: {},
          authHeaders: {},
          allowedOrigin: "https://api.example.test",
          transport: () => Promise.resolve(response),
        }),
      VeryfrontError,
    );

    assertInstanceOf(error, VeryfrontError);
    assertEquals(error.slug, "local-integration-response-invalid");
    assertEquals(response.bodyUsed, true);
  });

  it("reports an oversized response to a successful write as succeeded, not failed", async () => {
    const oversized = 4 * 1024 * 1024 + 1;
    const fixtures = [
      // Declared too large: rejected before any body is read.
      () =>
        new Response("{}", {
          status: 201,
          headers: { "content-length": String(oversized) },
        }),
      // Undeclared length: discovered while streaming.
      () => new Response(`{"body":"${"x".repeat(oversized)}"}`, { status: 201 }),
      // Under the byte limit, but over the JSON node bound.
      () => Response.json({ items: new Array(100_001).fill(0) }, { status: 201 }),
    ];

    for (const fixture of fixtures) {
      const response = fixture();
      const result = await executeLocalIntegrationEndpoint({
        endpoint: endpoint({
          method: "POST",
          url: "https://api.example.test/messages/message-1/move",
          response: { transform: "id" },
        }),
        args: {},
        authHeaders: {},
        allowedOrigin: "https://api.example.test",
        transport: () => Promise.resolve(response),
      });

      assertEquals(result, { success: true, status: 201, response_omitted: "too_large" });
      assertEquals(response.bodyUsed, true);
    }

    // A body that cannot be read or parsed after a 2xx write is omitted the same way.
    const unreadable = [
      () => new Response("{not json", { status: 201 }),
      () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{"id":'));
              controller.error(new TypeError("connection reset"));
            },
          }),
          { status: 201 },
        ),
    ];
    for (const fixture of unreadable) {
      assertEquals(
        await executeLocalIntegrationEndpoint({
          endpoint: endpoint({ method: "POST", url: "https://api.example.test/messages" }),
          args: {},
          authHeaders: {},
          allowedOrigin: "https://api.example.test",
          transport: () => Promise.resolve(fixture()),
        }),
        { success: true, status: 201, response_omitted: "unreadable" },
      );
    }

    // A write body without the declared transform path is omitted too.
    assertEquals(
      await executeLocalIntegrationEndpoint({
        endpoint: endpoint({
          method: "POST",
          url: "https://api.example.test/tasks",
          response: { transform: "data" },
        }),
        args: {},
        authHeaders: {},
        allowedOrigin: "https://api.example.test",
        transport: () => Promise.resolve(Response.json({ id: "task-1" }, { status: 201 })),
      }),
      { success: true, status: 201, response_omitted: "unreadable" },
    );

    // A GET the catalog marks as a write, such as a credit-consuming lookup, is one too.
    assertEquals(
      await executeLocalIntegrationEndpoint({
        endpoint: endpoint({ method: "GET", url: "https://api.example.test/enrich" }),
        requiresWrite: true,
        args: {},
        authHeaders: {},
        allowedOrigin: "https://api.example.test",
        transport: () => Promise.resolve(fixtures[1]!()),
      }),
      { success: true, status: 201, response_omitted: "too_large" },
    );

    // A read-only POST, such as a query, wrote nothing, so the limit still fails it.
    const error = await assertRejects(
      () =>
        executeLocalIntegrationEndpoint({
          endpoint: endpoint({ method: "POST", url: "https://api.example.test/query" }),
          requiresWrite: false,
          args: {},
          authHeaders: {},
          allowedOrigin: "https://api.example.test",
          transport: () => Promise.resolve(fixtures[1]!()),
        }),
      VeryfrontError,
    );
    assertInstanceOf(error, VeryfrontError);
    assertEquals(error.slug, "local-integration-response-invalid");
  });

  it("keeps declared paging fields next to a transformed collection", async () => {
    const execute = (outputFields?: Array<{ name: string }>) =>
      executeLocalIntegrationEndpoint({
        endpoint: endpoint({
          method: "GET",
          url: "https://api.example.test/mailFolders",
          response: {
            transform: "value",
            ...(outputFields
              ? {
                historicalSummary: {
                  collectionKeys: ["value"],
                  collectionName: "folders",
                  itemFields: [{ name: "id" }],
                  outputFields,
                  omitted: "provider fields",
                },
              }
              : {}),
          },
        }),
        args: {},
        authHeaders: {},
        allowedOrigin: "https://api.example.test",
        transport: () =>
          Promise.resolve(Response.json({
            "@odata.context": "https://api.example.test/$metadata#mailFolders",
            "@odata.nextLink": "https://api.example.test/mailFolders?$skip=1",
            value: [{ id: "folder-1" }],
          })),
      });

    assertEquals(await execute([{ name: "@odata.nextLink" }, { name: "@odata.count" }]), {
      value: [{ id: "folder-1" }],
      "@odata.nextLink": "https://api.example.test/mailFolders?$skip=1",
    });
    // Without declared output fields the transform still selects only the collection.
    assertEquals(await execute(), [{ id: "folder-1" }]);
  });

  it("enforces its deadline and propagates caller cancellation", async () => {
    const abortController = new AbortController();
    const abortReason = new DOMException("caller stopped", "AbortError");
    const pending = executeLocalIntegrationEndpoint({
      endpoint: endpoint({
        method: "GET",
        url: "https://api.example.test/slow",
      }),
      args: {},
      authHeaders: {},
      allowedOrigin: "https://api.example.test",
      signal: abortController.signal,
      timeoutMs: 100,
      transport: (request) =>
        new Promise((_resolve, reject) => {
          request.init.signal?.addEventListener(
            "abort",
            () => reject(request.init.signal?.reason),
            { once: true },
          );
        }),
    });
    abortController.abort(abortReason);

    assertStrictEquals(await assertRejects(() => pending), abortReason);

    const preAbortedController = new AbortController();
    const preAbortedReason = new DOMException("already stopped", "AbortError");
    preAbortedController.abort(preAbortedReason);
    let transportCalls = 0;
    const preAbortedError = await assertRejects(() =>
      executeLocalIntegrationEndpoint({
        endpoint: endpoint({
          method: "GET",
          url: "https://api.example.test/slow",
        }),
        args: {},
        authHeaders: {},
        allowedOrigin: "https://api.example.test",
        signal: preAbortedController.signal,
        transport: () => {
          transportCalls += 1;
          return Promise.resolve(Response.json({ unexpected: true }));
        },
      })
    );
    assertStrictEquals(preAbortedError, preAbortedReason);
    assertEquals(transportCalls, 0);

    const timeoutError = await assertRejects(
      () =>
        executeLocalIntegrationEndpoint({
          endpoint: endpoint({
            method: "GET",
            url: "https://api.example.test/slow",
          }),
          args: {},
          authHeaders: {},
          allowedOrigin: "https://api.example.test",
          timeoutMs: 5,
          transport: (request) =>
            new Promise((_resolve, reject) => {
              request.init.signal?.addEventListener(
                "abort",
                () => reject(request.init.signal?.reason),
                { once: true },
              );
            }),
        }),
      VeryfrontError,
    );
    assertInstanceOf(timeoutError, VeryfrontError);
    assertEquals(timeoutError.slug, "local-integration-request-failed");
    assertEquals(timeoutError.cause, undefined);
  });
});

describe("Outlook attachment payloads", () => {
  const graph = "https://graph.microsoft.com";
  // Base64 of a synthetic attachment just under the 3 MB Graph inline limit.
  // It exceeds 1 MiB as one string but fits the 4 MiB request and response bounds.
  const contentBytes = "QUJD".repeat(1_000_000);

  function outlookEndpoint(toolId: string): IntegrationEndpoint {
    const tool = connectors.find((connector) => connector.name === "outlook")?.tools.find(
      (item) => item.id === `outlook__${toolId}`,
    );
    assert(tool?.endpoint, `Expected outlook__${toolId} to have an endpoint`);
    return tool.endpoint;
  }

  it("returns an attachment whose base64 content exceeds 1 MiB", async () => {
    const result = await executeLocalIntegrationEndpoint({
      connectorName: "outlook",
      toolId: "outlook__get_attachment",
      endpoint: outlookEndpoint("get_attachment"),
      args: { messageId: "m1", attachmentId: "a1" },
      authHeaders: {},
      allowedOrigin: graph,
      transport: () =>
        Promise.resolve(Response.json({ name: "report.pdf", size: 3_000_000, contentBytes })),
    }) as Record<string, unknown>;

    assertStrictEquals(result.contentBytes, contentBytes);
  });

  for (
    const [toolId, idName] of [
      ["add_attachment_to_message", "messageId"],
      ["add_event_attachment", "eventId"],
    ] as const
  ) {
    it(`uploads base64 content over 1 MiB through ${toolId}`, async () => {
      const requests: LocalIntegrationEndpointTransportRequest[] = [];
      await executeLocalIntegrationEndpoint({
        connectorName: "outlook",
        toolId: `outlook__${toolId}`,
        endpoint: outlookEndpoint(toolId),
        args: { [idName]: "id1", name: "report.pdf", contentBytes },
        authHeaders: {},
        allowedOrigin: graph,
        transport: (request) => {
          requests.push(request);
          return Promise.resolve(Response.json({ id: "att1" }, { status: 201 }));
        },
      });

      assertEquals(requests.length, 1);
      const body = JSON.parse(String(requests[0]?.init.body)) as Record<string, unknown>;
      assertStrictEquals(body.contentBytes, contentBytes);
    });
  }

  it("still rejects an upload string over the request bound before any transport call", async () => {
    let calls = 0;
    const error = await assertRejects(
      () =>
        executeLocalIntegrationEndpoint({
          connectorName: "outlook",
          toolId: "outlook__add_attachment_to_message",
          endpoint: outlookEndpoint("add_attachment_to_message"),
          args: {
            messageId: "id1",
            name: "report.pdf",
            contentBytes: "A".repeat(MAX_INTEGRATION_CALL_REQUEST_BYTES + 1),
          },
          authHeaders: {},
          allowedOrigin: graph,
          transport: () => {
            calls++;
            return Promise.resolve(Response.json({}));
          },
        }),
      VeryfrontError,
    );
    assertInstanceOf(error, VeryfrontError);
    assertEquals(error.slug, "local-integration-request-invalid");
    assertEquals(calls, 0);
  });
});

describe("Figma review requests", () => {
  const figmaOrigin = "https://api.figma.com";

  function figmaEndpoint(toolId: string): IntegrationEndpoint {
    const tool = connectors.find((connector) => connector.name === "figma")?.tools.find(
      (item) => item.id === `figma__${toolId}`,
    );
    assert(tool?.endpoint, `Expected figma__${toolId} to have an endpoint`);
    return tool.endpoint;
  }

  async function capture(
    toolId: string,
    args: Record<string, unknown>,
  ): Promise<LocalIntegrationEndpointTransportRequest> {
    const requests: LocalIntegrationEndpointTransportRequest[] = [];
    await executeLocalIntegrationEndpoint({
      connectorName: "figma",
      toolId: `figma__${toolId}`,
      endpoint: figmaEndpoint(toolId),
      args,
      authHeaders: {},
      allowedOrigin: figmaOrigin,
      transport: (request) => {
        requests.push(request);
        return Promise.resolve(Response.json({ status: 200, error: false }));
      },
    });
    assertEquals(requests.length, 1);
    return requests[0]!;
  }

  it("renders nodes through the images endpoint with ids and scale as query parameters", async () => {
    const request = await capture("get_images", { fileKey: "FILE", ids: "1:2", scale: 2 });

    assertEquals(request.init.method, "GET");
    assertEquals(request.url.href, "https://api.figma.com/v1/images/FILE?ids=1%3A2&scale=2");
  });

  it("sends comment_id in the post_comment body only when replying", async () => {
    const reply = await capture("post_comment", {
      fileKey: "FILE",
      message: "Looks good",
      comment_id: "123",
    });
    assertEquals(reply.init.method, "POST");
    assertEquals(reply.url.href, "https://api.figma.com/v1/files/FILE/comments");
    assertEquals(JSON.parse(String(reply.init.body)), {
      message: "Looks good",
      comment_id: "123",
    });

    const thread = await capture("post_comment", { fileKey: "FILE", message: "New thread" });
    assertEquals(JSON.parse(String(thread.init.body)), { message: "New thread" });
  });

  it("deletes a comment by file key and comment id without a body", async () => {
    const request = await capture("delete_comment", { fileKey: "FILE", commentId: "123" });

    assertEquals(request.init.method, "DELETE");
    assertEquals(request.url.href, "https://api.figma.com/v1/files/FILE/comments/123");
    assertEquals(request.init.body ?? null, null);
  });
});
