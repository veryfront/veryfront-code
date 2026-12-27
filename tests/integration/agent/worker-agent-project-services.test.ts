import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { afterEach, beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import { deleteEnv, setEnv } from "#veryfront/testing/deno-compat.ts";
import {
  runWorkerKnowledgeSearch,
  runWorkerSandboxRequest,
} from "#veryfront/agent/hosted/worker-agent-project-services.ts";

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
        runWorkerKnowledgeSearch({ input: {}, config: { projectDir: "/" } }, RUN)
      ),
      "Invalid knowledge search",
    );
    const missing = "This tool call has no credential for the project";
    assertEquals(
      await detailOf(() =>
        runWorkerSandboxRequest({ method: "GET", path: "/sandboxes" }, {}, signal)
      ),
      missing,
    );
    assertEquals(
      await detailOf(() =>
        runWorkerKnowledgeSearch({ input: { query: "a" }, config: {} }, undefined)
      ),
      missing,
    );
  });
});
