import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { createAgentsApi } from "../../../src/api/agents.generated.ts";
import { createApiConfig, readVeryfrontApiProblem } from "../../../src/api/client.ts";
import { createProjectsApi } from "../../../src/api/projects.generated.ts";

describe("canonical SDK configuration", () => {
  it("supplies JSON and raw transports with host credentials and no retry", async () => {
    let calls = 0;
    await withMockFetch((input, init) => {
      calls++;
      assertEquals(new Request(input, init).headers.get("Authorization"), "Bearer example");
      return Promise.resolve(
        new Response('{"id":"example"}', { headers: { "content-type": "application/json" } }),
      );
    }, async () => {
      const config = createApiConfig({
        apiUrl: "https://api.veryfront.org",
        authToken: () => "example",
      });
      assertEquals(await config.transport.request("/projects/example"), { id: "example" });
      const response = await config.responseTransport!.request("/projects/example");
      assertEquals(response.bodyUsed, false);
      await response.body?.cancel();
      assertEquals(calls, 2);
    });
    calls = 0;
    await withMockFetch(() => {
      calls++;
      return Promise.reject(new Error("network refusal"));
    }, async () => {
      const config = createApiConfig({
        apiUrl: "https://api.veryfront.org",
        authToken: () => "example",
      });
      await assertRejects(() =>
        config.transport.request("/projects", { method: "POST", body: "{}" })
      );
      assertEquals(calls, 1);
    });
  });
});

it("selects upload metadata or bytes without permitting redirects", async () => {
  const accepts: (string | null)[] = [];
  await withMockFetch((input, init) => {
    const request = new Request(input, init);
    accepts.push(request.headers.get("accept"));
    assertEquals(request.redirect, "error");
    const binary = request.headers.get("accept") !== "application/json";
    return Promise.resolve(
      new Response(binary ? "bytes" : '{"id":"example"}', {
        headers: { "content-type": binary ? "application/octet-stream" : "application/json" },
      }),
    );
  }, async () => {
    const api = createProjectsApi(
      createApiConfig({ apiUrl: "https://api.veryfront.org", authToken: () => "example" }),
    );
    const input = { path: { project_reference: "example", upload_reference: "upload" } };
    assertEquals(await (await api.getUpload(input)).json(), { id: "example" });
    assertEquals(
      await (await api.getUpload(input, { accept: "application/octet-stream" })).text(),
      "bytes",
    );
    await assertRejects(
      () => api.getUpload(input, { accept: "text/plain" }),
      TypeError,
      "response content type",
    );
    assertEquals(
      await (await api.getFile({ path: { project_reference: "example", file_path: "file.txt" } }))
        .json(),
      { id: "example" },
    );
    assertEquals(
      await (await api.getFile({ path: { project_reference: "example", file_path: "file.txt" } }, {
        accept: "text/plain",
      })).text(),
      "bytes",
    );
    assertEquals(accepts, [
      "application/json",
      "application/octet-stream",
      "application/json",
      "text/plain",
    ]);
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
            createApiConfig({ apiUrl: "https://api.example.com", authToken: () => "token" }),
          );
          // An existence check: the caller handles the 404 itself.
          const error = await assertRejects(() =>
            agents.getAgentSource({
              path: { project_reference: "example", agent_id: "agent-7" },
            })
          );
          const problem = readVeryfrontApiProblem(error);
          assertEquals(problem?.slug, "resource-not-found");
          assertEquals(problem?.title, "Resource Not Found");
          assertEquals(problem?.status, 404);
          assertEquals(problem?.detail, "Agent agent-7 not found");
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
            createApiConfig({ apiUrl: "https://api.example.com", authToken: () => "token" }),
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
});

describe("schedule response decoding", () => {
  it("decodes both reused 200 and created 201 schedule responses", async () => {
    const { createRunsAutomationApi } = await import(
      "../../../src/api/runs-automation.generated.ts"
    );
    const id = "22222222-2222-4222-8222-222222222222";
    const schedule = { id, status: "paused" };
    for (const status of [200, 201]) {
      await withMockFetch(
        () => Promise.resolve(Response.json({ schedule }, { status })),
        async () => {
          const api = createRunsAutomationApi(createApiConfig({
            apiUrl: "https://api.veryfront.org",
            authToken: () => "",
            authMode: "none",
          }));
          const result = await api.createSchedule({
            path: { project_reference: "example" },
            body: {
              definition_source: "source",
              source_trigger_id: "daily",
              source_hash: "example",
            },
          });
          assertEquals(result.schedule.id, id);
          assertEquals(result.schedule.status, "paused");
        },
      );
    }
  });
});
