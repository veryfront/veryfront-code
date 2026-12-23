import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import {
  type ApiConfig,
  callOperation,
  createApiConfig,
  readVeryfrontApiProblem,
} from "./client.ts";
import { createAgentsApi } from "./agents.generated.ts";
import { createProjectsApi } from "./projects.generated.ts";
import type { TransportRequestInit } from "#veryfront/platform/adapters/veryfront-api-transport.ts";

function recorder() {
  const calls: { path: string; init?: TransportRequestInit }[] = [];
  const config: ApiConfig = {
    transport: {
      request(path, init) {
        calls.push({ path, init });
        return Promise.resolve({ id: "test" });
      },
    },
  };
  return { calls, config };
}
describe("generated API request transport", () => {
  it("routes a generated method through the host transport and encodes path segments", async () => {
    const { config, calls } = recorder();
    const api = createProjectsApi(config);
    const signal = new AbortController().signal;
    await api.getProject({ path: { project_reference: "account/project ?#" } }, {
      signal,
      maxResponseBytes: 1024,
    });
    assert(calls[0]);
    assertEquals(calls[0].path, "/projects/account%2Fproject%20%3F%23");
    assertEquals(calls[0].init?.method, "GET");
    assertEquals(calls[0].init?.signal, signal);
    assertEquals(calls[0].init?.maxResponseBytes, 1024);
  });
  it("rejects missing path inputs and dot segments before dispatch", async () => {
    const { config, calls } = recorder();
    const api = createProjectsApi(config);
    // Runtime checks also protect JavaScript callers.
    await assertRejects(() => api.getProject({ path: {} } as never), TypeError, "Missing");
    await assertRejects(
      () => api.getProject({ path: { project_reference: ".." } }),
      TypeError,
      "Invalid",
    );
    assertEquals(calls.length, 0);
  });
  it("serializes repeated query values, false and zero, and contract headers", async () => {
    const { config, calls } = recorder();
    await callOperation(
      config,
      {
        route: "/example",
        method: "GET",
        bodyRequired: false,
        media: [],
        raw: false,
        parameters: [
          { in: "query", name: "scope[]", explode: true },
          { in: "query", name: "enabled" },
          { in: "query", name: "offset" },
          { in: "query", name: "absent" },
          { in: "header", name: "If-Match", required: true },
        ],
      },
      {
        query: { "scope[]": ["a", "b"], enabled: false, offset: 0, absent: null },
        headers: { "If-Match": '"v1"' },
      } as never,
    );
    assert(calls[0]);
    assertEquals(calls[0].path, "/example?scope%5B%5D=a&scope%5B%5D=b&enabled=false&offset=0");
    assertEquals(new Headers(calls[0].init?.headers).get("If-Match"), '"v1"');
  });
  it("sends JSON bodies and rejects missing bodies and invalid media types", async () => {
    const { config, calls } = recorder();
    const descriptor = {
      route: "/example",
      method: "POST",
      parameters: [],
      bodyRequired: true,
      media: ["application/json"],
      raw: false,
    };
    await callOperation(config, descriptor, { body: { text: "hello" } } as never);
    assert(calls[0]);
    assertEquals(calls[0].init?.body, '{"text":"hello"}');
    assertEquals(new Headers(calls[0].init?.headers).get("Content-Type"), "application/json");
    await assertRejects(
      () => callOperation(config, descriptor),
      TypeError,
      "Missing API request body",
    );
    await assertRejects(
      () => callOperation(config, descriptor, { body: "x", contentType: "text/plain" } as never),
      TypeError,
      "Unsupported",
    );
  });
  it("preserves binary bodies and exposes streams only through an explicit response transport", async () => {
    const { config, calls } = recorder();
    const descriptor = {
      route: "/example",
      method: "POST",
      parameters: [],
      bodyRequired: true,
      media: ["application/octet-stream"],
      raw: true,
    };
    const bytes = new Uint8Array([0, 255]);
    const input = { body: bytes, contentType: "application/octet-stream" } as never;
    await assertRejects(
      () => callOperation(config, descriptor, input),
      TypeError,
      "responseTransport",
    );
    assertEquals(calls.length, 0);
    const response = new Response("data: hello\n\n", {
      headers: { "content-type": "text/event-stream" },
    });
    config.responseTransport = {
      request(_path, init) {
        assertEquals(init?.body, bytes);
        return Promise.resolve(response);
      },
    };
    assertEquals(await callOperation(config, descriptor, input), response);
    assertEquals(response.bodyUsed, false);
    await response.body?.cancel();
  });
  it("preserves transport errors and empty success bodies", async () => {
    const { config } = recorder();
    const descriptor = {
      route: "/example",
      method: "DELETE",
      parameters: [],
      bodyRequired: false,
      media: [],
      raw: false,
    };
    config.transport = {
      request() {
        return Promise.resolve(undefined);
      },
    };
    assertEquals(await callOperation(config, descriptor), undefined);
    const error = new Error("host transport refusal");
    config.transport = {
      request() {
        return Promise.reject(error);
      },
    };
    assertEquals(await assertRejects(() => callOperation(config, descriptor)), error);
  });
});

// Compile-time request and response checks run in the SDK CI lane.
function checkTypes(config: ApiConfig) {
  const projects = createProjectsApi(config);
  // @ts-expect-error A path parameter is required by the contract.
  projects.getProject();
  // @ts-expect-error A misspelled query parameter is not in the contract.
  projects.listProjects({ query: { limti: 1 } });
  // @ts-expect-error A project body requires its name when supplied.
  projects.createProject({ body: { description: "missing name" } });
  const result = projects.getProject({ path: { project_reference: "example" } });
  const id: Promise<string> = result.then((project) => project.id);
  return id;
}
void checkTypes;

// Exercise the canonical decoder boundary rather than a transport that already decoded emptiness.
describe("contract response decoding", () => {
  it("accepts bodyless 200 successes with the canonical decoder", async () => {
    const { readVeryfrontApiResponse } = await import(
      "#veryfront/platform/adapters/veryfront-api-transport.ts"
    );
    const { createIdentityAccessApi } = await import("./identity-access.generated.ts");
    const config: ApiConfig = {
      transport: {
        request(path, init = {}) {
          const response = new Response(null, { status: 200 });
          return (init.onResponse ?? readVeryfrontApiResponse)(
            response,
            init,
            "https://api.veryfront.org" + path,
          );
        },
      },
    };
    assertEquals(
      await createIdentityAccessApi(config).probeMagicLink(
        { query: { token: "example" } } as never,
      ),
      undefined,
    );
  });
  it("accepts concrete types for wildcard asset bodies and rejects literal ranges", async () => {
    const { createInternalApi } = await import("./internal.generated.ts");
    const { config, calls } = recorder();
    const api = createInternalApi(config);
    const path = { artifact_id: "example", attempt_count: 1, content_hash: "example" };
    await api.writeDependencyArtifactAsset(
      { path, contentType: "text/javascript", body: "export {};" },
    );
    assertEquals(new Headers(calls[0]?.init?.headers).get("Content-Type"), "text/javascript");
    await api.writeDependencyArtifactAsset({
      path,
      contentType: "application/json",
      body: '{"asset":true}',
    });
    assertEquals(calls[1]?.init?.body, '{"asset":true}');
    await assertRejects(
      () => api.writeDependencyArtifactAsset({ path, contentType: "*/*", body: "x" } as never),
      TypeError,
      "Unsupported",
    );
  });
  it("exposes ETag for a contract-required If-Match update", async () => {
    const { readVeryfrontApiResponse } = await import(
      "#veryfront/platform/adapters/veryfront-api-transport.ts"
    );
    const { createExecutionApi } = await import("./execution.generated.ts");
    const calls: TransportRequestInit[] = [];
    const config: ApiConfig = {
      transport: {
        request(path, init = {}) {
          calls.push(init);
          const response = new Response("{}", {
            headers: { "content-type": "application/json", etag: '"v1"' },
          });
          return (init.onResponse ?? readVeryfrontApiResponse)(
            response,
            init,
            "https://api.veryfront.org" + path,
          );
        },
      },
    };
    const api = createExecutionApi(config);
    let etag = "";
    await api.getRun({ path: { run_id: "example" } }, {
      onHeaders: (headers: Headers) => {
        etag = headers.get("etag") ?? "";
      },
    });
    assertEquals(etag, '"v1"');
    await api.updateRun({ path: { run_id: "example" }, headers: { "If-Match": etag }, body: {} });
    assertEquals(new Headers(calls[1]?.headers).get("If-Match"), etag);
  });
});

describe("generated API failures", () => {
  it("hands a caught 404 the server's problem and writes nothing to the console", async () => {
    const original = {
      debug: console.debug,
      log: console.log,
      warn: console.warn,
      error: console.error,
    };
    const lines: string[] = [];
    const capture = (...args: unknown[]) => {
      lines.push(args.map((argument) => String(argument)).join(" "));
    };
    console.debug = capture;
    console.log = capture;
    console.warn = capture;
    console.error = capture;
    try {
      await withMockFetch(
        () =>
          Promise.resolve(
            new Response(
              JSON.stringify({
                type: "https://api.veryfront.com/errors/resource-not-found",
                title: "Resource Not Found",
                status: 404,
                detail: "Agent agent-7 not found",
                instance: "/projects/example/agents/agent-7",
                slug: "resource-not-found",
                category: "RESOURCE",
              }),
              { status: 404, headers: { "Content-Type": "application/problem+json" } },
            ),
          ),
        async () => {
          const agents = createAgentsApi(
            createApiConfig({ baseUrl: "https://api.example.com", getToken: () => "token" }),
          );
          // An existence check: the caller handles the 404 itself.
          const error = await assertRejects(() =>
            agents.getAgentSource({
              path: { project_reference: "example", agent_id: "agent-7" },
            })
          );
          assertEquals(readVeryfrontApiProblem(error)?.slug, "resource-not-found");
          assertEquals(readVeryfrontApiProblem(error)?.detail, "Agent agent-7 not found");
        },
      );
    } finally {
      console.debug = original.debug;
      console.log = original.log;
      console.warn = original.warn;
      console.error = original.error;
    }
    assertEquals(lines, [], "a handled API failure must not log");
  });

  it("keeps the problem when a retryable response ends a JSON or binary call", async () => {
    for (const status of [429, 503]) {
      const problem = { slug: "service-unavailable", status, detail: "Service unavailable" };
      await withMockFetch(
        () => Promise.resolve(Response.json(problem, { status })),
        async () => {
          const projects = createProjectsApi(
            createApiConfig({ baseUrl: "https://api.example.com", getToken: () => "token" }),
          );
          const path = { project_reference: "example" };
          const json = await assertRejects(() => projects.getProject({ path }));
          const binary = await assertRejects(() =>
            projects.getFile({ path: { ...path, file_path: "file.txt" } })
          );
          for (const error of [json, binary]) {
            assertEquals(readVeryfrontApiProblem(error)?.slug, problem.slug);
            assertEquals(readVeryfrontApiProblem(error)?.status, status);
          }
        },
      );
    }
  });

  it("tells the transport that the caller receives every error", async () => {
    const { config, calls } = recorder();
    await createProjectsApi(config).getProject({ path: { project_reference: "example" } });
    assertEquals(calls[0]?.init?.errorResponseMode, "problem");
  });
});

describe("contract query scope and response negotiation", () => {
  it("keeps explicit-main embedding reads distinct from project-wide reads", async () => {
    const { createKnowledgeApi } = await import("./knowledge.generated.ts");
    const { config, calls } = recorder();
    const api = createKnowledgeApi(config);
    const path = { project_reference: "example", chunk_id: "chunk" };
    await api.listEmbeddings({ path, query: { dimension: "768", branch_id: null } });
    await api.getChunkEmbedding({ path, query: { dimension: "768", branch_id: null } });
    await api.listEmbeddings({ path, query: { dimension: "768" } });
    await api.getChunkEmbedding({
      path,
      query: { dimension: "768", environment: "PREVIEW", branch_id: null },
    });
    await api.getChunkEmbedding({ path, query: { dimension: "768", branch_id: "branch" } });
    for (const index of [0, 1, 3]) {
      const query = new URL("https://example.test" + calls[index]!.path).searchParams;
      assertEquals(query.get("environment"), "PREVIEW");
      assertEquals(query.has("branch_id"), false);
    }
    assertEquals(
      new URL("https://example.test" + calls[2]!.path).searchParams.has("environment"),
      false,
    );
    assertEquals(
      new URL("https://example.test" + calls[4]!.path).searchParams.get("branch_id"),
      "branch",
    );
  });
});
