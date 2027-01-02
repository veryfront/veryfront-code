import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { afterEach, beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import { deleteEnv, setEnv } from "#veryfront/testing/deno-compat.ts";
import { runWithRuntimeRequestContext } from "#veryfront/platform/runtime-request-context.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { createAgentHostService } from "#veryfront/agent/hosted/worker-agent-host-service.ts";
import { runWithTrustedProjectEnv } from "#veryfront/server/project-env/storage.ts";
import { MAX_PROJECT_WORK_JSON_BYTES } from "#veryfront/security/sandbox/worker-types.ts";
import {
  createWorkerSandboxServices,
  runWorkerKnowledgeSearch,
  runWorkerSandboxRequest,
} from "#veryfront/agent/hosted/worker-agent-project-services.ts";
import {
  requireRunContext,
  runWithWorkerProjectCredential,
  runWithWorkflowStepCredential,
} from "#veryfront/agent/hosted/worker-run-credential.ts";

const RUN = { authToken: "run-token" };
const { signal } = new AbortController();

describe("agent/hosted/worker-agent-project-services", () => {
  // Nothing listens here: a request that gets this far fails to connect.
  beforeEach(() => setEnv("VERYFRONT_API_URL", "http://127.0.0.1:1/api"));
  afterEach(() => deleteEnv("VERYFRONT_API_URL"));

  it("sends sandbox requests only below the sandbox path", async () => {
    for (
      const path of [
        "/projects",
        "/sandboxes/../projects",
        "/sandboxes/%2e%2e/projects",
        "/sandboxes/a%2F..%2F..%2Fprojects",
        "/sandboxes\\..\\projects",
        "/sandboxes-other",
        "@example.com/sandboxes",
        "//example.com/sandboxes",
      ]
    ) {
      const error = await assertRejects(
        () => runWorkerSandboxRequest({ method: "GET", path }, RUN, signal),
        Error,
      );
      assertEquals([path, (error as { detail?: string }).detail], [
        path,
        "Invalid sandbox request path",
      ]);
    }
  });

  it("refuses malformed input and calls without a credential", async () => {
    const detailOf = (run: () => Promise<unknown>) =>
      run().then(() => "no error", (error: { detail?: string }) => error.detail);
    assertEquals(
      await detailOf(() =>
        runWorkerSandboxRequest({ method: "TRACE", path: "/sandboxes" }, RUN, signal)
      ),
      "Invalid sandbox request",
    );
    assertEquals(
      await detailOf(() =>
        runWorkerKnowledgeSearch({ input: {}, config: { projectDir: "/" } }, RUN, signal)
      ),
      "Invalid knowledge search",
    );
    const missing = "This call has no credential for the project";
    assertEquals(
      await detailOf(() =>
        runWorkerSandboxRequest({ method: "GET", path: "/sandboxes" }, {}, signal)
      ),
      missing,
    );
    assertEquals(
      await detailOf(() =>
        runWorkerKnowledgeSearch({ input: { query: "a" }, config: {} }, undefined, signal)
      ),
      missing,
    );
  });

  it("isolates concurrent host credentials and never falls back to the server identity", async () => {
    await withMockFetch((input, init) => {
      const request = new Request(input, init);
      return Promise.resolve(new Response(request.headers.get("authorization")));
    }, async () => {
      const call = () =>
        runWorkerSandboxRequest(
          { method: "GET", path: "/sandboxes" },
          { projectId: "project-1" },
          signal,
        );
      const results = await Promise.all(
        ["run-one", "run-two"].map((token) =>
          runWithWorkerProjectCredential(token, async () => {
            await Promise.resolve();
            return (await call()).body;
          })
        ),
      );
      assertEquals(results, ["Bearer run-one", "Bearer run-two"]);
      await runWithRuntimeRequestContext({
        projectSlug: "server",
        token: "server-token",
        productionMode: false,
      }, async () => {
        const error = await assertRejects(call, Error);
        assertEquals(
          (error as { detail?: string }).detail,
          "This call has no credential for the project",
        );
      });
    });
  });

  it("holds the credential of a workflow step only while the step runs", async () => {
    const tenant = { projectId: "project-1", projectSlug: "one", productionMode: false };
    const read = () => {
      try {
        return requireRunContext({ projectSlug: "two", runId: "other" });
      } catch (error) {
        return (error as { detail?: string }).detail;
      }
    };
    const missing = "This call has no credential for the project";
    const held = {
      projectId: "project-1",
      projectSlug: "one",
      productionMode: false,
      releaseId: undefined,
      branch: undefined,
      environmentName: undefined,
      runId: undefined,
      authToken: "step-token",
    };
    const stop = new AbortController();
    for (const end of ["returned", "failed", "aborted"]) {
      const later = Promise.withResolvers<void>();
      let leftover: Promise<unknown> | undefined;
      const step = runWithWorkflowStepCredential(
        { ...tenant, token: "step-token" },
        stop.signal,
        async () => {
          assertEquals(read(), held);
          leftover = later.promise.then(read);
          await Promise.resolve();
          if (end === "failed") throw new Error("failed");
          if (end !== "aborted") return;
          stop.abort();
          assertEquals(read(), missing);
        },
      );
      await step.catch(() => {});
      later.resolve();
      assertEquals([end, await leftover, read()], [end, missing, missing]);
    }
    // The agent run around a workflow may be of another project.
    await runWithWorkerProjectCredential(
      "run-token",
      () =>
        runWithWorkflowStepCredential({ ...tenant, token: "step-token" }, undefined, () => {
          assertEquals(read(), held);
          return Promise.resolve();
        }),
    );
  });

  it("keeps the sandbox requests of a workflow step in the project of its run", async () => {
    const tenant = { projectId: "project-1", projectSlug: "one", productionMode: false };
    const create = (project: string) =>
      runWithWorkflowStepCredential(
        { ...tenant, token: "step-token" },
        undefined,
        () =>
          runWorkerSandboxRequest(
            {
              method: "POST",
              path: "/sandboxes",
              body: JSON.stringify({ project_reference: project }),
            },
            { projectSlug: "two" },
            signal,
          ),
      ).then(
        ({ status }) => status,
        (error: { slug?: string }) => error.slug,
      );
    await withMockFetch(() => Promise.resolve(Response.json({})), async () => {
      assertEquals([await create("two"), await create("one")], ["permission-denied", 200]);
    });
  });

  it("never searches the server's own files", async () => {
    const error = await assertRejects(
      () =>
        runWorkerKnowledgeSearch(
          { input: { query: "a" }, config: { contentDir: "/" } },
          RUN,
          signal,
        ),
      Error,
    );
    assertEquals((error as { detail?: string }).detail, "This tool call has no project to search");
  });

  it("refuses sandbox requests that name another project", async () => {
    const run = { ...RUN, projectId: "project-1", projectSlug: "one" };
    const send = (request: Record<string, unknown>) =>
      runWorkerSandboxRequest(request, run, signal).then(
        () => "sent",
        (error: { slug?: string }) => error.slug === "permission-denied" ? "refused" : "sent",
      );
    const create = (body: unknown) =>
      send({ method: "POST", path: "/sandboxes", body: JSON.stringify(body) });
    assertEquals(await create({ project_reference: "two" }), "refused");
    assertEquals(await create({ project_reference: "one" }), "sent");
    assertEquals(await create({}), "sent");
    // A run whose context has only the id takes the slug of its own project's environment.
    const byIdentity = (projectId: string) =>
      runWithTrustedProjectEnv({}, { projectId, projectSlug: "one" }, () =>
        runWorkerSandboxRequest(
          { method: "POST", path: "/sandboxes", body: '{"project_reference":"one"}' },
          { ...RUN, projectId: "project-1" },
          signal,
        ).then(() => "sent", (error) => error.slug === "permission-denied" ? "refused" : "sent"));
    assertEquals([await byIdentity("project-1"), await byIdentity("project-2")], [
      "sent",
      "refused",
    ]);
    const list = (query: string) => send({ method: "GET", path: `/sandboxes?${query}` });
    assertEquals(await list("project_reference=one&project_reference=two"), "refused");
    assertEquals(await list("project_reference=project-1"), "sent");
  });

  it("stops a sandbox request that the worker cancels, also ahead of its start", async () => {
    const arrived = Promise.withResolvers<void>();
    const stopped = Promise.withResolvers<void>();
    const api = Deno.serve({ port: 0, hostname: "127.0.0.1", onListen: () => {} }, (request) => {
      arrived.resolve();
      return new Promise<Response>((resolve) => {
        request.signal.addEventListener("abort", () => {
          stopped.resolve();
          resolve(new Response());
        });
      });
    });
    setEnv("VERYFRONT_API_URL", `http://127.0.0.1:${api.addr.port}`);
    const sandbox = createWorkerSandboxServices(RUN);
    const request = { method: "GET", path: "/sandboxes" };
    const id = crypto.randomUUID();
    const sent = sandbox.send({ id, request }, signal);
    sent.catch(() => {});
    await arrived.promise;
    await sandbox.cancel({ id });
    await assertRejects(() => sent);
    await stopped.promise;

    const early = crypto.randomUUID();
    await sandbox.cancel({ id: early });
    await assertRejects(() => sandbox.send({ id: early, request }, signal));
    await api.shutdown();
  });

  it("limits the size of a result", async () => {
    // Two bytes per character, so the text is below the limit and its bytes are not.
    const large = "\u00e9".repeat(MAX_PROJECT_WORK_JSON_BYTES / 2 + 1);
    const service = createAgentHostService(() => Promise.resolve(large));
    const answer = await service("{}", { signal } as never) as string;
    assertEquals(
      JSON.parse(answer).error.problem.detail,
      "The call's result is not JSON of a valid size",
    );
  });
});
