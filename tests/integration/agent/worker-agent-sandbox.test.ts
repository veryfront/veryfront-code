import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { runWithTrustedProjectEnv } from "#veryfront/server/project-env/storage.ts";
import {
  createWorkerAgentSandbox,
  getWorkerAgentSandboxSchema,
  resolveWorkerAgentSandbox,
} from "#veryfront/agent/hosted/worker-agent-sandbox.ts";

const OWN = "project-1";
const SANDBOXES: Record<string, unknown> = {
  own: { project_id: OWN, access_scope: "project", endpoint: "https://elsewhere.example.test" },
  other: { project_id: "project-2", access_scope: "project" },
  private: { project_id: OWN, access_scope: "private" },
  unowned: { project_id: null, access_scope: "project" },
  unscoped: { project_id: OWN },
  large: { project_id: OWN, access_scope: "project", name: "x".repeat(300 * 1024) },
};

async function withApi<T>(
  run: (apiUrl: string, requests: string[]) => Promise<T>,
): Promise<T> {
  const requests: string[] = [];
  const api = Deno.serve({ port: 0, hostname: "127.0.0.1", onListen: () => {} }, (request) => {
    const { pathname } = new URL(request.url);
    requests.push(`${request.method} ${pathname} ${request.headers.get("Authorization")}`);
    const sandbox = SANDBOXES[pathname.split("/").at(-1)!];
    return sandbox ? Response.json(sandbox) : Response.json({}, { status: 404 });
  });
  try {
    return await run(`http://127.0.0.1:${api.addr.port}/`, requests);
  } finally {
    await api.shutdown();
  }
}

const choose = (selection: Parameters<typeof createWorkerAgentSandbox>[0]) =>
  createWorkerAgentSandbox(selection);

describe("the sandbox of an agent in a project worker", () => {
  it("attaches to a sandbox of the run's project, found with the run's credential", async () => {
    await withApi(async (apiUrl, requests) => {
      const run = { apiUrl, authToken: "run-token", projectId: OWN };
      for (const key of ["id", "sandboxId", "sessionId"]) {
        assertEquals(await resolveWorkerAgentSandbox(choose({ [key]: "own" }), run), {
          sandboxId: "own",
        });
      }
      assertEquals(new Set(requests), new Set(["GET /sandboxes/own Bearer run-token"]));
    });
  });

  it("refuses a sandbox that is not shared in the run's project", async () => {
    await withApi(async (apiUrl) => {
      const run = { apiUrl, authToken: "run-token", projectId: OWN };
      for (const id of ["other", "private", "unowned", "unscoped", "large", "missing"]) {
        await assertRejects(
          () => resolveWorkerAgentSandbox(choose({ id }), run),
          Error,
          `has no shared sandbox "${id}"`,
        );
      }
    });
  });

  it("sends nothing without a project and a credential of the run", async () => {
    await withApi(async (apiUrl, requests) => {
      for (
        const run of [
          undefined,
          { apiUrl, projectId: OWN },
          { apiUrl, authToken: "run-token", projectId: null },
          { authToken: "run-token", projectId: OWN },
        ]
      ) {
        await assertRejects(
          () => resolveWorkerAgentSandbox(choose({ id: "own" }), run),
          Error,
          "no credential",
        );
      }
      assertEquals(requests, []);
    });
  });

  it("accepts only the run's own project by id or slug", async () => {
    const run = { apiUrl: "https://api.example.test", authToken: "run-token", projectId: OWN };
    const resolve = (projectId: string, identity = { projectId: OWN, projectSlug: "docs" }) =>
      runWithTrustedProjectEnv(
        {},
        identity,
        () => resolveWorkerAgentSandbox(choose({ projectId }), run),
      );
    for (const own of [OWN, "docs"]) assertEquals(await resolve(own), {});
    await assertRejects(() => resolve("project-2"), Error, "its own project");
    await assertRejects(
      () => resolve("docs", { projectId: "project-2", projectSlug: "docs" }),
      Error,
      "its own project",
    );
  });

  it("leaves other agents alone and hides the choice from ordinary readers", async () => {
    assertEquals(await resolveWorkerAgentSandbox({ id: "own" }, undefined), undefined);
    assertEquals(await resolveWorkerAgentSandbox(undefined, undefined), undefined);
    assertEquals(Object.keys(choose({ id: "own" })!), []);
  });

  it("has no form for an endpoint or an id that changes the request path", () => {
    for (
      const value of [
        { id: "own", endpoint: "https://elsewhere.example.test" },
        { sandboxEndpoint: "https://elsewhere.example.test" },
        { id: ".." },
        { id: "own/../other" },
        { id: "" },
        "own",
      ]
    ) assertEquals(getWorkerAgentSandboxSchema().safeParse(value).success, false);
  });
});
