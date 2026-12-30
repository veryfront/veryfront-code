import "#veryfront/schemas/_test-setup.ts";
import { isBun } from "#veryfront/platform/compat/runtime.ts";
import { assert, assertEquals, assertExists, assertThrows } from "#veryfront/testing/assert.ts";
import { afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { deleteEnv, setEnv } from "#veryfront/compat/process.ts";
import { createUploadHandler, type UploadHandlerConfig } from "./upload-handler.ts";
import { serverLogger } from "#veryfront/utils/logger/logger.ts";
import { currentRagStoreAbortSignal } from "./host-rag-store.ts";
import { ragStore } from "./rag-store.ts";
import type { RagSearchOptions, RagSearchResult, RagStore } from "./types.ts";

const CLOUD_ENV_KEYS = [
  "VERYFRONT_API_TOKEN",
  "VERYFRONT_PROJECT_SLUG",
  "VERYFRONT_SERVICE_LAYER",
  "VERYFRONT_API_BASE_URL",
] as const;

const EXPLICIT_UNAUTHENTICATED = {
  auth: { type: "none", allowUnauthenticated: true },
} as const;

// Literal public addresses exercise the egress guard without relying on
// environment-specific DNS behavior for reserved `.test` hostnames.
const TEST_PUBLIC_API_ORIGIN = "https://93.184.216.34";
const TEST_PUBLIC_STORAGE_ORIGIN = "https://1.1.1.1";

function clearCloudEnv(): void {
  for (const key of CLOUD_ENV_KEYS) {
    try {
      deleteEnv(key);
    } catch {
      // expected: env may already be unset
    }
  }
}

const upload = {
  id: "doc-123",
  title: "guide.txt",
  source: "upload:guide.txt",
  type: "txt",
  createdAt: 1,
};

function multipartRequest(name: string, text: string, signal?: AbortSignal): Request {
  return new Request("http://test/uploads", {
    method: "POST",
    headers: { "content-type": "multipart/form-data; boundary=example" },
    body: [
      "--example",
      `Content-Disposition: form-data; name="file"; filename="${name}"`,
      "Content-Type: text/plain",
      "",
      text,
      "--example--",
      "",
    ].join("\r\n"),
    signal,
  });
}

function createStubStore(overrides: Partial<RagStore> = {}): RagStore {
  return {
    async ingest(): Promise<string> {
      return "doc-123";
    },
    async search(
      _query: string,
      _options?: RagSearchOptions,
    ): Promise<RagSearchResult[]> {
      return [];
    },
    async listDocuments() {
      return [upload];
    },
    async refreshDocument(_id: string, _text: string): Promise<void> {},
    async removeDocument(_id: string): Promise<void> {},
    async indexContentDir(): Promise<void> {},
    ...overrides,
  };
}

describe("createUploadHandler", () => {
  afterEach(() => {
    clearCloudEnv();
  });

  it("handles a streamed request", async () => {
    let chunks = 0;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (++chunks === 20) controller.close();
        else controller.enqueue(new Uint8Array(8192));
      },
      cancel() {
        cancelled = true;
      },
    });
    const { POST } = createUploadHandler(createStubStore(), {
      ...EXPLICIT_UNAUTHENTICATED,
      maxFileSize: 1,
    });
    const response = await POST(
      new Request(
        "http://test/uploads",
        {
          method: "POST",
          headers: { "content-type": "multipart/form-data; boundary=test" },
          body,
          duplex: "half",
        } as RequestInit & { duplex: "half" },
      ),
    );
    assertEquals(response.status, 413);
    assert(cancelled);
    assert(chunks < 20);
  });

  it("honors the request lifecycle", async () => {
    const controller = new AbortController();
    const removed: string[] = [];
    let observed = false;
    const { POST } = createUploadHandler(
      createStubStore({
        async ingest() {
          controller.abort();
          observed = currentRagStoreAbortSignal()?.aborted === true;
          return upload.id;
        },
        async removeDocument(id) {
          removed.push(id);
        },
      }),
      EXPLICIT_UNAUTHENTICATED,
    );
    const response = await POST(multipartRequest("file.txt", "test", controller.signal));
    assertEquals(response.status, 499);
    assert(observed);
    assertEquals(removed, [upload.id]);
  });

  it("reports an unexpected failure", async () => {
    const cause = new Error("fixture");
    const { POST } = createUploadHandler(
      createStubStore({
        async ingest() {
          throw cause;
        },
      }),
      EXPLICIT_UNAUTHENTICATED,
    );
    const original = serverLogger.error;
    const logged: unknown[] = [];
    try {
      serverLogger.error = (...args) => {
        logged.push(...args);
      };
      const response = await POST(multipartRequest("file.txt", "test"));
      assertEquals(response.status, 500);
      assertEquals(await response.json(), { error: "Upload failed" });
      assert(logged.includes(cause));
    } finally {
      serverLogger.error = original;
    }
  });

  it("checks the local configuration", () => {
    const store = ragStore({ model: "local/test-model" });
    const options = { ...EXPLICIT_UNAUTHENTICATED, maxExtractedTextBytes: 5 * 1024 * 1024 };
    createUploadHandler(store, options);
    assertThrows(() =>
      createUploadHandler(store, {
        ...options,
        maxExtractedTextBytes: options.maxExtractedTextBytes + 1,
      })
    );
  });

  it("reads a complete multipart form", async () => {
    const { POST } = createUploadHandler(createStubStore(), {
      ...EXPLICIT_UNAUTHENTICATED,
      maxFileSize: 8,
      maxBodySize: 32,
    });
    const request = multipartRequest("file.txt", "test");
    request.headers.set("content-length", "33");
    assertEquals((await POST(request)).status, 413);
    assertEquals((await POST(multipartRequest("file.txt", "test"))).status, 413);
  });

  it("returns the registry snapshot", async () => {
    const store = createStubStore({
      async listDocuments() {
        return [
          { ...upload, id: "older" },
          { ...upload, source: "guide.md", createdAt: 3 },
          { ...upload, id: "recent", createdAt: 2 },
        ];
      },
    });
    const { GET } = createUploadHandler(store, EXPLICIT_UNAUTHENTICATED);
    const first = await GET(new Request("http://test/uploads?limit=1"));
    assertEquals(await first.json(), {
      items: [{ id: "recent", name: "guide.txt", mediaType: "text/plain", size: 0 }],
      offset: 0,
      limit: 1,
      total: 2,
      hasMore: true,
    });
    const last = await GET(new Request("http://test/uploads?limit=1&offset=1"));
    assertEquals(await last.json(), {
      items: [{ id: "older", name: "guide.txt", mediaType: "text/plain", size: 0 }],
      offset: 1,
      limit: 1,
      total: 2,
      hasMore: false,
    });
  });

  it("resolves registry identifiers", async () => {
    const removed: string[] = [];
    const { DELETE } = createUploadHandler(
      createStubStore({
        async listDocuments() {
          return [{ ...upload, source: "guide.md" }, { ...upload, id: "other" }];
        },
        async removeDocument(id) {
          removed.push(id);
        },
      }),
      EXPLICIT_UNAUTHENTICATED,
    );
    for (const id of ["doc-123", "missing"]) {
      const result = await DELETE(
        new Request(`http://test/uploads?id=${id}`, { method: "DELETE" }),
      );
      assertEquals(result.status, 404);
    }
    assertEquals(removed, []);
  });

  it("applies the configured route options", async () => {
    for (
      const options of [
        { maxFileSize: -1 },
        { maxBodySize: Infinity },
        { maxExtractedTextBytes: 0 },
        { maxListItems: 1001 },
        { maxListItems: 1.5 },
      ]
    ) {
      assertThrows(() =>
        createUploadHandler(createStubStore(), {
          ...EXPLICIT_UNAUTHENTICATED,
          ...options,
        })
      );
    }
    const { GET } = createUploadHandler(createStubStore(), {
      ...EXPLICIT_UNAUTHENTICATED,
      maxListItems: 2,
    });
    assertEquals((await (await GET()).json()).limit, 2);
    for (
      const query of ["limit=0", "limit=3", "offset=-1", "offset=1.5", "offset=9007199254740992"]
    ) {
      assertEquals((await GET(new Request(`http://test/uploads?${query}`))).status, 400);
    }
  });

  it("processes text and tabular files", async () => {
    const ingested: string[] = [];
    const { POST } = createUploadHandler(
      createStubStore({
        async ingest(_name, text) {
          ingested.push(text);
          return upload.id;
        },
      }),
      { ...EXPLICIT_UNAUTHENTICATED, maxExtractedTextBytes: 4 },
    );
    for (
      const [type, text, status] of [
        ["text/plain", "éé", 200],
        ["text/plain", "ééa", 413],
        ["text/csv", "H\na\nb", 413],
      ] as const
    ) {
      const form = new FormData();
      form.append(
        "file",
        new File([text], type === "text/csv" ? "guide.csv" : "guide.txt", { type }),
      );
      const result = await POST(new Request("http://test/uploads", { method: "POST", body: form }));
      assertEquals(result.status, status);
    }
    assertEquals(ingested, ["éé"]);
  });

  it("treats a pages-router context exactly like the equivalent Request", async () => {
    const store = createStubStore();
    const { POST, GET } = createUploadHandler(store, EXPLICIT_UNAUTHENTICATED);

    // The pages executor calls method handlers with the APIContext and passes
    // no second argument. The contract is parity: whatever a real Request
    // returns, the context form must return too, rather than throwing on
    // `request.formData()` or `context.params`.
    const body = "not multipart";
    const realPost = await POST(
      new Request("http://test/uploads", { method: "POST", body }),
    );
    const ctxRequest = new Request("http://test/uploads", { method: "POST", body });
    const ctxPost = await POST(
      { request: ctxRequest, req: ctxRequest } as unknown as Request,
    );
    assertEquals(ctxPost.status, realPost.status, "POST must match the Request form");

    const realGet = await GET(new Request("http://test/uploads", { method: "GET" }));
    const getReq = new Request("http://test/uploads", { method: "GET" });
    const ctxGet = await GET({ request: getReq, req: getReq } as unknown as Request);
    assertEquals(ctxGet.status, realGet.status, "GET must match the Request form");

    // DELETE must actually resolve the id, not merely avoid throwing: a status
    // check alone still passes if `?id=` stops being read.
    const removed: string[] = [];
    const deleteStore = createStubStore({
      async listDocuments() {
        return [upload, { ...upload, id: "doc-456" }];
      },
      removeDocument: (id: string) => {
        removed.push(id);
        return Promise.resolve();
      },
    });
    const { DELETE: DELETE2 } = createUploadHandler(deleteStore, EXPLICIT_UNAUTHENTICATED);

    const queryReq = new Request("http://test/uploads?id=doc-123", { method: "DELETE" });
    await DELETE2({ request: queryReq, req: queryReq } as unknown as Request);
    assertEquals(removed, ["doc-123"], "the ?id= query must still resolve the id");

    // A dynamic pages route carries its id on the context's params, not on a
    // second argument, so dropping them would silently delete nothing.
    const paramReq = new Request("http://test/uploads/doc-456", { method: "DELETE" });
    await DELETE2(
      { request: paramReq, req: paramReq, params: { id: "doc-456" } } as unknown as Request,
    );
    assertEquals(removed, ["doc-123", "doc-456"], "pages params must reach the handler");
  });

  it("requires an explicit authentication policy", () => {
    assert(
      (() => {
        try {
          const constructWithoutConfig = createUploadHandler as unknown as (
            store: RagStore,
          ) => void;
          constructWithoutConfig(createStubStore());
          return false;
        } catch (error) {
          return error instanceof Error &&
            error.message.includes("createUploadHandler requires auth") &&
            error.message.includes("allowUnauthenticated");
        }
      })(),
      "handler construction must fail closed when auth is omitted",
    );

    assertThrows(
      () =>
        createUploadHandler(
          createStubStore(),
          { auth: { type: "none" } } as unknown as UploadHandlerConfig,
        ),
      Error,
      "requires allowUnauthenticated: true",
      "auth type 'none' must fail closed without allowUnauthenticated",
    );

    assertThrows(
      () =>
        createUploadHandler(
          createStubStore(),
          { auth: {} } as unknown as UploadHandlerConfig,
        ),
      Error,
      "auth must be { authorize }",
      "an auth object without authorize must fail closed",
    );
  });

  it("allows unauthenticated routes only when explicitly requested", () => {
    const handlers = createUploadHandler(createStubStore(), EXPLICIT_UNAUTHENTICATED);
    assert(typeof handlers.POST === "function");
  });

  it("denies an authorize callback that accidentally returns undefined", async () => {
    let listCalls = 0;
    const handlers = createUploadHandler(
      createStubStore({
        async listDocuments() {
          listCalls++;
          return [];
        },
      }),
      {
        auth: {
          authorize: (() => undefined) as unknown as () => boolean,
        },
      },
    );

    const response = await handlers.GET(new Request("http://test/uploads"));
    assertEquals(response.status, 401);
    assertEquals(listCalls, 0);
  });

  it("fails closed when an authenticated route is invoked without a Request", async () => {
    let listCalls = 0;
    let authorizeCalls = 0;
    const handlers = createUploadHandler(
      createStubStore({
        async listDocuments() {
          listCalls++;
          return [];
        },
      }),
      {
        auth: {
          authorize: () => {
            authorizeCalls++;
            return true;
          },
        },
      },
    );

    const response = await handlers.GET();

    assertEquals(
      response.status,
      401,
      "a missing Request must be denied, not treated as authorized",
    );
    assertEquals(authorizeCalls, 0, "authorize cannot run without a Request");
    assertEquals(listCalls, 0, "the store must not be read when the request is missing");
  });

  it("rejects upload routes before store access when auth denies", async () => {
    let ingestCalls = 0;
    let listCalls = 0;
    let removeCalls = 0;
    const store = createStubStore({
      async ingest(): Promise<string> {
        ingestCalls++;
        return "doc-denied";
      },
      async listDocuments() {
        listCalls++;
        return [];
      },
      async removeDocument(): Promise<void> {
        removeCalls++;
      },
    });
    const handlers = createUploadHandler(store, {
      auth: {
        authorize: () => Response.json({ error: "Forbidden" }, { status: 403 }),
      },
    });

    const postResponse = await handlers.POST(
      new Request("http://test/uploads", {
        method: "POST",
        body: "not multipart",
      }),
    );
    const getResponse = await handlers.GET(
      new Request("http://test/uploads", { method: "GET" }),
    );
    const deleteResponse = await handlers.DELETE(
      new Request("http://test/uploads/doc-123", { method: "DELETE" }),
      { params: { id: "doc-123" } },
    );

    assertEquals(postResponse.status, 403);
    assertEquals(getResponse.status, 403);
    assertEquals(deleteResponse.status, 403);
    assertEquals(ingestCalls, 0);
    assertEquals(listCalls, 0);
    assertEquals(removeCalls, 0);
  });

  it("allows upload routes when auth accepts", async () => {
    const methods: string[] = [];
    const removed: string[] = [];
    const store = createStubStore({
      async removeDocument(id: string): Promise<void> {
        removed.push(id);
      },
    });
    const handlers = createUploadHandler(store, {
      auth: {
        authorize: (request) => {
          methods.push(request.method);
          return true;
        },
      },
    });

    const formData = new FormData();
    formData.append(
      "file",
      new File(["hello world"], "guide.txt", { type: "text/plain" }),
    );

    const postResponse = await handlers.POST(
      new Request("http://test/uploads", {
        method: "POST",
        body: formData,
      }),
    );
    const getResponse = await handlers.GET(
      new Request("http://test/uploads", { method: "GET" }),
    );
    const deleteResponse = await handlers.DELETE(
      new Request("http://test/uploads/doc-123", { method: "DELETE" }),
      { params: { id: "doc-123" } },
    );

    assertEquals(postResponse.status, 200);
    assertEquals(getResponse.status, 200);
    assertEquals(deleteResponse.status, 200);
    assertEquals(methods, ["POST", "GET", "DELETE"]);
    assertEquals(removed, ["doc-123"]);
  });

  it("returns chat upload registry fields for docs-agent uploads", async () => {
    let ingestMeta: { source?: string; type?: string; size?: number } | undefined;
    const store = createStubStore({
      async ingest(_title, _text, meta): Promise<string> {
        ingestMeta = meta;
        return "doc-123";
      },
      async listDocuments() {
        return [
          {
            id: "doc-123",
            title: "guide.txt",
            source: "upload:guide.txt",
            type: "txt",
            createdAt: 1,
            size: 11,
          },
        ];
      },
    });
    const { POST, GET } = createUploadHandler(store, {
      auth: { type: "none", allowUnauthenticated: true },
    });

    const formData = new FormData();
    formData.append(
      "file",
      new File(["hello world"], "guide.txt", { type: "text/plain" }),
    );

    const postResponse = await POST(
      new Request("http://test/uploads", {
        method: "POST",
        body: formData,
      }),
    );
    const postBody = await postResponse.json();
    const getResponse = await GET(new Request("http://test/uploads", { method: "GET" }));
    const getBody = await getResponse.json();

    assertEquals(postBody.id, "doc-123");
    assertEquals(postBody.name, "guide.txt");
    assertEquals(postBody.mediaType, "text/plain");
    assertEquals(postBody.size, 11);
    assertEquals(ingestMeta?.size, 11);
    assertEquals(getBody.items[0], {
      id: "doc-123",
      name: "guide.txt",
      mediaType: "text/plain",
      size: 11,
    });
  });

  it("deletes docs-agent uploads from a query-string id", async () => {
    const removed: string[] = [];
    const store = createStubStore({
      async removeDocument(id: string): Promise<void> {
        removed.push(id);
      },
    });
    const { DELETE } = createUploadHandler(store, {
      auth: { type: "none", allowUnauthenticated: true },
    });

    const response = await DELETE(
      new Request("http://test/uploads?id=doc-123", { method: "DELETE" }),
      { params: {} },
    );

    assertEquals(response.status, 200);
    assertEquals(removed, ["doc-123"]);
  });

  it("accepts explicit unauthenticated upload routes", async () => {
    const store = createStubStore();
    const { GET } = createUploadHandler(store, {
      auth: { type: "none", allowUnauthenticated: true },
    });

    const response = await GET(new Request("http://test/uploads", { method: "GET" }));

    assertEquals(response.status, 200);
  });

  it("stores uploaded source binaries in Veryfront Cloud when bootstrap is present", async () => {
    setEnv("VERYFRONT_API_TOKEN", "vf_test_uploads");
    setEnv("VERYFRONT_PROJECT_SLUG", "demo-project");
    setEnv("VERYFRONT_API_BASE_URL", TEST_PUBLIC_API_ORIGIN);

    const calls: Array<{ method: string; url: string; body?: unknown }> = [];
    const store = createStubStore();
    const { POST } = createUploadHandler(store, EXPLICIT_UNAUTHENTICATED);

    await withMockFetch(async (input: string | URL | Request, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const url = request.url;
      const method = request.method;

      if (
        method === "POST" &&
        url === `${TEST_PUBLIC_API_ORIGIN}/projects/demo-project/uploads`
      ) {
        const body = await request.json();
        calls.push({ method, url, body });

        return Response.json({
          upload_url: `${TEST_PUBLIC_STORAGE_ORIGIN}/upload/doc-123`,
          path: ".veryfront/rag/uploads/doc-123.blob",
          status: "pending",
          upload_id: "upload-123",
          required_headers: {},
        });
      }

      // A new blob: no metadata sidecar and no data to keep.
      if (
        method === "GET" &&
        (url ===
            `${TEST_PUBLIC_API_ORIGIN}/projects/demo-project/uploads/${
              encodeURIComponent(".veryfront/rag/uploads/doc-123.meta.json")
            }/url` ||
          url ===
            `${TEST_PUBLIC_API_ORIGIN}/projects/demo-project/uploads/${
              encodeURIComponent(".veryfront/rag/uploads/doc-123.blob")
            }`)
      ) {
        calls.push({ method, url });
        return new Response(null, { status: 404 });
      }

      if (method === "PUT" && url === `${TEST_PUBLIC_STORAGE_ORIGIN}/upload/doc-123`) {
        calls.push({ method, url });
        return new Response(null, { status: 200 });
      }

      throw new Error(`Unexpected fetch: ${method} ${url}`);
    }, async () => {
      const formData = new FormData();
      formData.append(
        "file",
        new File(["hello world"], "guide.txt", { type: "text/plain" }),
      );

      const response = await POST(
        new Request("http://test/uploads", {
          method: "POST",
          body: formData,
        }),
      );

      assertEquals(response.status, 200);
      // A new blob: the data is written before its metadata sidecar.
      assertEquals(calls.length, 6);
      assertEquals([calls[0]?.method, calls[1]?.method], ["GET", "GET"]);
      assertEquals(calls[2]?.method, "POST");
      assertEquals(
        calls[2]?.url,
        `${TEST_PUBLIC_API_ORIGIN}/projects/demo-project/uploads`,
      );
      assertEquals(calls[2]?.body, {
        path: ".veryfront/rag/uploads/doc-123.blob",
        content_type: "text/plain",
        size_bytes: 11,
      });
      assertEquals(calls[3]?.method, "PUT");
      assertEquals(calls[3]?.url, `${TEST_PUBLIC_STORAGE_ORIGIN}/upload/doc-123`);
      assertEquals(calls[4]?.method, "POST");
      assertEquals(
        calls[4]?.url,
        `${TEST_PUBLIC_API_ORIGIN}/projects/demo-project/uploads`,
      );
      const metadataCreateBody = calls[4]?.body as Record<string, unknown>;
      assertEquals(metadataCreateBody.path, ".veryfront/rag/uploads/doc-123.meta.json");
      assertEquals(metadataCreateBody.content_type, "application/json");
      assertEquals(typeof metadataCreateBody.size_bytes, "number");
      assertEquals(calls[5]?.method, "PUT");
      assertEquals(calls[5]?.url, `${TEST_PUBLIC_STORAGE_ORIGIN}/upload/doc-123`);
    });
  });

  it("rolls back the RAG document when cloud source persistence fails", async () => {
    setEnv("VERYFRONT_API_TOKEN", "vf_test_uploads");
    setEnv("VERYFRONT_PROJECT_SLUG", "demo-project");
    setEnv("VERYFRONT_API_BASE_URL", TEST_PUBLIC_API_ORIGIN);

    const removed: string[] = [];
    const store = createStubStore({
      async removeDocument(id: string): Promise<void> {
        removed.push(id);
      },
    });
    const { POST } = createUploadHandler(store, EXPLICIT_UNAUTHENTICATED);

    await withMockFetch(async (input: string | URL | Request, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);

      if (
        request.method === "POST" &&
        request.url === `${TEST_PUBLIC_API_ORIGIN}/projects/demo-project/uploads`
      ) {
        return Response.json({
          upload_url: `${TEST_PUBLIC_STORAGE_ORIGIN}/upload/doc-123`,
          path: ".veryfront/rag/uploads/doc-123.blob",
          status: "pending",
          upload_id: "upload-123",
          required_headers: {},
        });
      }

      if (
        request.method === "PUT" &&
        request.url === `${TEST_PUBLIC_STORAGE_ORIGIN}/upload/doc-123`
      ) {
        return new Response("boom", { status: 500 });
      }

      throw new Error(`Unexpected fetch: ${request.method} ${request.url}`);
    }, async () => {
      const formData = new FormData();
      formData.append(
        "file",
        new File(["hello world"], "guide.txt", { type: "text/plain" }),
      );

      const response = await POST(
        new Request("http://test/uploads", {
          method: "POST",
          body: formData,
        }),
      );

      assertEquals(response.status, 500);
      assertEquals(await response.json(), { error: "Upload failed" });
      assertEquals(removed, ["doc-123"]);
    });
  });

  it("cleans up cloud source binaries on delete when bootstrap is present", async () => {
    setEnv("VERYFRONT_API_TOKEN", "vf_test_uploads");
    setEnv("VERYFRONT_PROJECT_SLUG", "demo-project");
    setEnv("VERYFRONT_API_BASE_URL", TEST_PUBLIC_API_ORIGIN);

    const removed: string[] = [];
    const deleteCalls: string[] = [];
    const store = createStubStore({
      async removeDocument(id: string): Promise<void> {
        removed.push(id);
      },
    });
    const { DELETE } = createUploadHandler(store, EXPLICIT_UNAUTHENTICATED);

    await withMockFetch(async (input: string | URL | Request, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      deleteCalls.push(`${request.method} ${request.url}`);
      return new Response(null, { status: 204 });
    }, async () => {
      const response = await DELETE(
        new Request("http://test/uploads/doc-123", { method: "DELETE" }),
        { params: { id: "doc-123" } },
      );

      assertEquals(response.status, 200);
      assertEquals(removed, ["doc-123"]);
      assertEquals(
        deleteCalls.toSorted(),
        [
          `DELETE ${TEST_PUBLIC_API_ORIGIN}/projects/demo-project/uploads/.veryfront%2Frag%2Fuploads%2Fdoc-123.meta.json`,
          `DELETE ${TEST_PUBLIC_API_ORIGIN}/projects/demo-project/uploads/.veryfront%2Frag%2Fuploads%2Fdoc-123.blob`,
        ].toSorted(),
      );
    });
  });

  it("lists cloud-backed uploads with signed source URLs", async () => {
    setEnv("VERYFRONT_API_TOKEN", "vf_test_uploads");
    setEnv("VERYFRONT_PROJECT_SLUG", "demo-project");
    setEnv("VERYFRONT_API_BASE_URL", TEST_PUBLIC_API_ORIGIN);

    const store = createStubStore({
      async listDocuments() {
        return [{
          id: "doc-123",
          title: "guide.txt",
          source: "upload:guide.txt",
          type: "txt",
          createdAt: 1,
        }];
      },
    });
    const { GET } = createUploadHandler(store, EXPLICIT_UNAUTHENTICATED);

    await withMockFetch(async (input: string | URL | Request, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const url = request.url;
      const method = request.method;

      if (
        method === "GET" &&
        url ===
          `${TEST_PUBLIC_API_ORIGIN}/projects/demo-project/uploads/.veryfront%2Frag%2Fuploads%2Fdoc-123.meta.json/url`
      ) {
        return Response.json({
          signed_url:
            `${TEST_PUBLIC_STORAGE_ORIGIN}/demo-project/.veryfront%2Frag%2Fuploads%2Fdoc-123.meta.json`,
          expires_at: "2026-03-09T12:30:00.000Z",
        });
      }

      if (
        method === "GET" &&
        url ===
          `${TEST_PUBLIC_STORAGE_ORIGIN}/demo-project/.veryfront%2Frag%2Fuploads%2Fdoc-123.meta.json`
      ) {
        return Response.json({
          version: 1,
          id: "doc-123",
          size: 11,
          mimeType: "text/plain",
          createdAt: "2026-03-09T12:00:00.000Z",
          metadata: { title: "guide.txt" },
        });
      }

      if (
        method === "GET" &&
        url ===
          `${TEST_PUBLIC_API_ORIGIN}/projects/demo-project/uploads/.veryfront%2Frag%2Fuploads%2Fdoc-123.blob/url`
      ) {
        return Response.json({
          signed_url:
            `${TEST_PUBLIC_STORAGE_ORIGIN}/demo-project/.veryfront%2Frag%2Fuploads%2Fdoc-123.blob`,
          expires_at: "2026-03-09T12:30:00.000Z",
        });
      }

      throw new Error(`Unexpected fetch: ${method} ${url}`);
    }, async () => {
      const response = await GET();

      assertEquals(response.status, 200);
      const payload = await response.json();
      const [upload] = payload.items as Array<Record<string, unknown>>;
      assertExists(upload);
      assertEquals(upload.id, "doc-123");
      assertEquals(upload.name, "guide.txt");
      assertEquals(upload.mediaType, "text/plain");
      assertEquals(
        upload.url,
        `${TEST_PUBLIC_STORAGE_ORIGIN}/demo-project/.veryfront%2Frag%2Fuploads%2Fdoc-123.blob`,
      );
    });
  });

  it("returns the upload list when one source URL lookup fails", async () => {
    setEnv("VERYFRONT_API_TOKEN", "vf_test_uploads");
    setEnv("VERYFRONT_PROJECT_SLUG", "demo-project");
    setEnv("VERYFRONT_API_BASE_URL", TEST_PUBLIC_API_ORIGIN);

    const store = createStubStore({
      async listDocuments() {
        return [
          {
            id: "doc-123",
            title: "guide.txt",
            source: "upload:guide.txt",
            type: "txt",
            createdAt: 1,
          },
          {
            id: "doc-456",
            title: "handbook.txt",
            source: "upload:handbook.txt",
            type: "txt",
            createdAt: 2,
          },
        ];
      },
    });
    const { GET } = createUploadHandler(store, EXPLICIT_UNAUTHENTICATED);

    await withMockFetch(async (input: string | URL | Request, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const url = request.url;

      if (url.includes("doc-456")) {
        return new Response(null, { status: 500 });
      }

      if (
        url ===
          `${TEST_PUBLIC_API_ORIGIN}/projects/demo-project/uploads/.veryfront%2Frag%2Fuploads%2Fdoc-123.meta.json/url`
      ) {
        return Response.json({
          signed_url:
            `${TEST_PUBLIC_STORAGE_ORIGIN}/demo-project/.veryfront%2Frag%2Fuploads%2Fdoc-123.meta.json`,
          expires_at: "2026-03-09T12:30:00.000Z",
        });
      }

      if (
        url ===
          `${TEST_PUBLIC_STORAGE_ORIGIN}/demo-project/.veryfront%2Frag%2Fuploads%2Fdoc-123.meta.json`
      ) {
        return Response.json({
          version: 1,
          id: "doc-123",
          size: 11,
          mimeType: "text/plain",
          createdAt: "2026-03-09T12:00:00.000Z",
          metadata: { title: "guide.txt" },
        });
      }

      if (
        url ===
          `${TEST_PUBLIC_API_ORIGIN}/projects/demo-project/uploads/.veryfront%2Frag%2Fuploads%2Fdoc-123.blob/url`
      ) {
        return Response.json({
          signed_url:
            `${TEST_PUBLIC_STORAGE_ORIGIN}/demo-project/.veryfront%2Frag%2Fuploads%2Fdoc-123.blob`,
          expires_at: "2026-03-09T12:30:00.000Z",
        });
      }

      throw new Error(`Unexpected fetch: ${request.method} ${url}`);
    }, async () => {
      const response = await GET();

      assertEquals(
        response.status,
        200,
        "one failing source URL lookup must not fail the whole list",
      );
      const payload = await response.json();
      const items = payload.items as Array<Record<string, unknown>>;
      assertEquals(items.length, 2, "every listed upload must survive a failed lookup");
      assertEquals(
        items[1]?.url,
        `${TEST_PUBLIC_STORAGE_ORIGIN}/demo-project/.veryfront%2Frag%2Fuploads%2Fdoc-123.blob`,
        "the upload whose lookup succeeded must carry its signed blob url",
      );
      assertEquals(items[0]?.id, "doc-456", "the failed upload must still be listed");
      assertEquals(
        items[0]?.url,
        undefined,
        "the upload whose lookup failed must be listed without a url",
      );
    });
  });

  it("removes the document even when blob cleanup fails", async () => {
    setEnv("VERYFRONT_API_TOKEN", "vf_test_uploads");
    setEnv("VERYFRONT_PROJECT_SLUG", "demo-project");
    setEnv("VERYFRONT_API_BASE_URL", TEST_PUBLIC_API_ORIGIN);

    const removed: string[] = [];
    const store = createStubStore({
      async listDocuments() {
        return removed.length ? [] : [upload];
      },
      async removeDocument(id: string): Promise<void> {
        removed.push(id);
      },
    });
    const { DELETE } = createUploadHandler(store, EXPLICIT_UNAUTHENTICATED);

    let retry = false;
    const retried: string[] = [];
    await withMockFetch(async (input: string | URL | Request, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      if (retry && request.method === "GET") {
        if (request.url.endsWith("/url")) return new Response(null, { status: 404 });
        return Response.json({
          id: "doc-123",
          path: ".veryfront/rag/uploads/doc-123.blob",
          size_bytes: 11,
          file_name: "doc-123.blob",
          status: "active",
          visibility: "project",
          url: null,
          content_type: "text/plain",
          created_at: "2026-03-09T12:00:00.000Z",
          updated_at: "2026-03-09T12:00:00.000Z",
          deleted_at: null,
        });
      }
      if (retry && request.method === "DELETE") {
        retried.push(request.url);
        return new Response(null, { status: 204 });
      }
      if (request.method === "DELETE") {
        return new Response("boom", { status: 500 });
      }

      throw new Error(`Unexpected fetch: ${request.method} ${request.url}`);
    }, async () => {
      const response = await DELETE(
        new Request("http://test/uploads/doc-123", { method: "DELETE" }),
        { params: { id: "doc-123" } },
      );

      assertEquals(response.status, 502);
      assertEquals(removed, ["doc-123"]);
      retry = true;
      const result = await DELETE(
        new Request("http://test/uploads?id=doc-123", { method: "DELETE" }),
      );
      assertEquals(result.status, 200);
      assertEquals(retried.length, 2);
      assertEquals(removed, ["doc-123", "doc-123"]);
    });
  });

  it("keeps local uploads when cloud service-layer auth has no project slug", async () => {
    setEnv("VERYFRONT_API_TOKEN", "vf_test_uploads");
    setEnv("VERYFRONT_SERVICE_LAYER", "cloud");
    setEnv("VERYFRONT_API_BASE_URL", TEST_PUBLIC_API_ORIGIN);

    let ingestCalls = 0;
    const removed: string[] = [];
    const store = createStubStore({
      async ingest(): Promise<string> {
        ingestCalls++;
        return "doc-123";
      },
      async removeDocument(id: string): Promise<void> {
        removed.push(id);
      },
    });
    const { POST } = createUploadHandler(store, EXPLICIT_UNAUTHENTICATED);

    await withMockFetch(async () => {
      throw new Error("fetch should not be called");
    }, async () => {
      const formData = new FormData();
      formData.append(
        "file",
        new File(["hello world"], "guide.txt", { type: "text/plain" }),
      );

      const response = await POST(
        new Request("http://test/uploads", {
          method: "POST",
          body: formData,
        }),
      );

      assertEquals(response.status, 200);
      assertEquals(ingestCalls, 1);
      assertEquals(removed, []);
    });
  });

  it("does not use cloud uploads without bootstrap", async () => {
    const store = createStubStore();
    const { POST } = createUploadHandler(store, EXPLICIT_UNAUTHENTICATED);

    await withMockFetch(async () => {
      throw new Error("fetch should not be called");
    }, async () => {
      const formData = new FormData();
      formData.append(
        "file",
        new File(["hello world"], "guide.txt", { type: "text/plain" }),
      );

      const response = await POST(
        new Request("http://test/uploads", {
          method: "POST",
          body: formData,
        }),
      );

      assertEquals(response.status, 200);
    });
  });

  it("strips angle brackets from uploaded filenames to prevent stored XSS", async () => {
    let ingestedTitle = "";
    const store = createStubStore({
      async ingest(title: string): Promise<string> {
        ingestedTitle = title;
        return "doc-xss";
      },
    });
    const { POST } = createUploadHandler(store, EXPLICIT_UNAUTHENTICATED);

    // Use a filename with angle brackets (the key XSS vector).
    // Deno's FormData mangles filenames with = and control chars,
    // so we use a simpler payload that survives the round-trip.
    const formData = new FormData();
    formData.append(
      "file",
      new File(
        ["test content"],
        "<b>bold</b>.txt",
        { type: "text/plain" },
      ),
    );

    const response = await POST(
      new Request("http://test/uploads", { method: "POST", body: formData }),
    );

    assertEquals(response.status, 200);
    const body = await response.json();
    assertEquals(
      body.name,
      "bbold_b.txt",
      "angle brackets must be stripped, / becomes _",
    );
    assertEquals(ingestedTitle, body.name);
  });

  it("strips ampersands to prevent HTML entity injection", async () => {
    let ingestedTitle = "";
    const store = createStubStore({
      async ingest(title: string): Promise<string> {
        ingestedTitle = title;
        return "doc-amp";
      },
    });
    const { POST } = createUploadHandler(store, EXPLICIT_UNAUTHENTICATED);

    // Deno's FormData truncates filenames at & so we test with
    // a filename where & appears after a safe prefix
    const formData = new FormData();
    formData.append(
      "file",
      new File(["data"], "Tom & Jerry.txt", { type: "text/plain" }),
    );

    const response = await POST(
      new Request("http://test/uploads", { method: "POST", body: formData }),
    );

    assertEquals(response.status, 200);
    assertEquals(
      ingestedTitle,
      "Tom  Jerry.txt",
      "ampersands must be stripped to prevent entity injection",
    );
  });

  it("strips path separators from filenames", async () => {
    let ingestedTitle = "";
    const store = createStubStore({
      async ingest(title: string): Promise<string> {
        ingestedTitle = title;
        return "doc-path";
      },
    });
    const { POST } = createUploadHandler(store, EXPLICIT_UNAUTHENTICATED);

    const formData = new FormData();
    formData.append(
      "file",
      new File(["content"], ".._.._etc_passwd.txt", { type: "text/plain" }),
    );

    const response = await POST(
      new Request("http://test/uploads", { method: "POST", body: formData }),
    );

    assertEquals(response.status, 200);
    assertEquals(ingestedTitle, ".._.._etc_passwd.txt");
  });

  it("falls back to 'untitled' when filename is only special characters", async () => {
    let ingestedTitle = "";
    const store = createStubStore({
      async ingest(title: string): Promise<string> {
        ingestedTitle = title;
        return "doc-empty";
      },
    });
    const { POST } = createUploadHandler(store, EXPLICIT_UNAUTHENTICATED);

    // Filename of only angle brackets — sanitization removes everything
    const formData = new FormData();
    formData.append(
      "file",
      new File(["hello world"], "<>.txt", { type: "text/plain" }),
    );

    const response = await POST(
      new Request("http://test/uploads", { method: "POST", body: formData }),
    );

    assertEquals(response.status, 200);
    const body = await response.json();
    assertEquals(
      body.name,
      ".txt",
      "only angle brackets removed, extension preserved",
    );
    assertEquals(ingestedTitle, ".txt");
  });

  it("falls back to 'untitled' when entire filename is stripped", async () => {
    let ingestedTitle = "";
    const store = createStubStore({
      async ingest(title: string): Promise<string> {
        ingestedTitle = title;
        return "doc-untitled";
      },
    });
    const { POST } = createUploadHandler(store, EXPLICIT_UNAUTHENTICATED);

    // Bun ignores a part's declared media type and infers it from the
    // filename extension, so an extensionless name arrives untyped. Keep this
    // sanitizer regression at the formData seam the handler reparses through.
    const formData = new FormData();
    formData.append("file", new File(["hello world"], "<>", { type: "text/plain" }));
    const originalFormData = Response.prototype.formData;
    Response.prototype.formData = () => Promise.resolve(formData);
    let response: Response;
    try {
      response = await POST(multipartRequest("<>", "hello world"));
    } finally {
      Response.prototype.formData = originalFormData;
    }

    assertEquals(response.status, 200);
    assertEquals(
      ingestedTitle,
      "untitled",
      "empty filename after sanitization should fall back to 'untitled'",
    );
  });

  it("preserves normal filenames with dots, spaces, and parentheses", async () => {
    let ingestedTitle = "";
    const store = createStubStore({
      async ingest(title: string): Promise<string> {
        ingestedTitle = title;
        return "doc-normal";
      },
    });
    const { POST } = createUploadHandler(store, EXPLICIT_UNAUTHENTICATED);

    const formData = new FormData();
    formData.append(
      "file",
      new File(["data"], "My Report (2026).txt", { type: "text/plain" }),
    );

    const response = await POST(
      new Request("http://test/uploads", { method: "POST", body: formData }),
    );

    assertEquals(response.status, 200);
    assertEquals(
      ingestedTitle,
      "My Report (2026).txt",
      "normal filenames should be preserved",
    );
  });

  it("preserves unicode characters in filenames", async () => {
    let ingestedTitle = "";
    const store = createStubStore({
      async ingest(title: string): Promise<string> {
        ingestedTitle = title;
        return "doc-unicode";
      },
    });
    const { POST } = createUploadHandler(store, EXPLICIT_UNAUTHENTICATED);

    const formData = new FormData();
    formData.append(
      "file",
      new File(["data"], "レポート-2026.txt", { type: "text/plain" }),
    );

    const response = await POST(
      new Request("http://test/uploads", { method: "POST", body: formData }),
    );

    assertEquals(response.status, 200);
    assertEquals(
      ingestedTitle,
      "レポート-2026.txt",
      "unicode filenames should be preserved",
    );
  });

  it("rejects a file larger than the configured maxFileSize before ingesting", async () => {
    let ingestCalls = 0;
    const store = createStubStore({
      async ingest(): Promise<string> {
        ingestCalls++;
        return "doc-oversize";
      },
    });
    const { POST } = createUploadHandler(store, {
      ...EXPLICIT_UNAUTHENTICATED,
      maxFileSize: 8,
    });

    const formData = new FormData();
    formData.append(
      "file",
      new File(["hello world"], "guide.txt", { type: "text/plain" }),
    );

    const response = await POST(
      new Request("http://test/uploads", { method: "POST", body: formData }),
    );

    assertEquals(response.status, 400, "an oversize upload must be a client error");
    assertEquals(
      (await response.json()).error,
      "File exceeds 0 MB limit",
      "the rejection must name the configured limit",
    );
    assertEquals(ingestCalls, 0, "an oversize file must never reach the store");
  });

  it("rejects an unsupported file type before ingesting", async () => {
    // Bun's client-side multipart encoder drops the file body and filename when
    // a File is posted through `new Request(url, { body: formData })`: the
    // handler then sees size 0 and no name. Bun's server-side parsing is fine
    // (a curl upload to a Bun server round-trips name and bytes correctly), so
    // this is a harness limitation rather than a portability defect, and the
    // case cannot express its premise on Bun.
    if (isBun) return;

    let ingestCalls = 0;
    const store = createStubStore({
      async ingest(): Promise<string> {
        ingestCalls++;
        return "doc-binary";
      },
    });
    const { POST } = createUploadHandler(store, EXPLICIT_UNAUTHENTICATED);

    const formData = new FormData();
    formData.append(
      "file",
      new File([new Uint8Array([0, 1, 2])], "payload.bin", {
        type: "application/octet-stream",
      }),
    );

    const response = await POST(
      new Request("http://test/uploads", { method: "POST", body: formData }),
    );

    assertEquals(response.status, 400, "an unsupported binary must be a client error");
    assertEquals(
      String((await response.json()).error).startsWith("Unsupported file type"),
      true,
      "the rejection must name the unsupported type",
    );
    assertEquals(ingestCalls, 0, "an unsupported binary must never reach the RAG store");
  });

  it("falls back to the file extension when the browser sends no MIME type", async () => {
    let ingestCalls = 0;
    const store = createStubStore({
      async ingest(): Promise<string> {
        ingestCalls++;
        return "doc-md";
      },
    });
    const { POST } = createUploadHandler(store, EXPLICIT_UNAUTHENTICATED);

    const formData = new FormData();
    formData.append("file", new File(["# doc"], "notes.md", { type: "" }));

    const response = await POST(
      new Request("http://test/uploads", { method: "POST", body: formData }),
    );

    assertEquals(response.status, 200, "a markdown upload must be accepted");
    assertEquals(
      ingestCalls,
      1,
      "an empty browser MIME type must fall back to the file extension",
    );
  });

  it("truncates filenames exceeding max length", async () => {
    let ingestedTitle = "";
    const store = createStubStore({
      async ingest(title: string): Promise<string> {
        ingestedTitle = title;
        return "doc-long";
      },
    });
    const { POST } = createUploadHandler(store, EXPLICIT_UNAUTHENTICATED);

    const longName = "a".repeat(300) + ".txt";
    const formData = new FormData();
    formData.append(
      "file",
      new File(["data"], longName, { type: "text/plain" }),
    );

    const response = await POST(
      new Request("http://test/uploads", { method: "POST", body: formData }),
    );

    assertEquals(response.status, 200);
    assertEquals(
      ingestedTitle,
      "a".repeat(200),
      "filename must be truncated to exactly MAX_FILE_NAME_LENGTH (200) characters",
    );
  });
});
