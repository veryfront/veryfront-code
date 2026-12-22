import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { type ApiConfig, callOperation } from "./client.ts";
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
