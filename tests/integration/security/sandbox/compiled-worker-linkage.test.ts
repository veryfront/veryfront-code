import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertMatch } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { isDeno } from "#veryfront/platform/compat/runtime.ts";
import { computeHash } from "#veryfront/utils";
import { withTempDir } from "#veryfront/testing/deno-compat.ts";
import { rewriteExternalImports } from "#veryfront/routing/api/module-loader/external-import-rewriter.ts";
import { ProjectWorker } from "#veryfront/security/sandbox/project-worker.ts";
import { buildWorkerPermissions } from "#veryfront/security/sandbox/worker-permissions.ts";
import type { WorkerResponse } from "#veryfront/security/sandbox/worker-types.ts";

const testSuite = isDeno ? describe : describe.skip;
const TEST_SOURCE_INTEGRATION_POLICY = { schemaVersion: 1, mode: "unrestricted" } as const;

// Bundled route output as esbuild leaves it: framework imports stay external.
const ROUTE_SOURCE = `
import { UNKNOWN_ERROR } from "veryfront/errors/general";
import { cors } from "veryfront/middleware";
export function GET() {
  return Response.json({ linked: typeof UNKNOWN_ERROR.create, middleware: typeof cors });
}
`;

const noFiles = {
  readTextFile: () => Promise.reject(new Deno.errors.NotFound("no package.json")),
};

function executeCompiledRoute(
  frameworkLinkage: "host" | "worker",
): Promise<WorkerResponse> {
  return withTempDir(async (projectDir) => {
    const source = await rewriteExternalImports(ROUTE_SOURCE, projectDir, noFiles, new Map(), {
      compiled: true,
      frameworkLinkage,
    });
    const worker = new ProjectWorker({
      projectId: `test-compiled-linkage-${frameworkLinkage}`,
      // The read scope a compiled binary grants: the project plus framework source.
      permissions: buildWorkerPermissions([projectDir], { isCompiledBinary: true }),
      requestTimeoutMs: 30_000,
      allowInternalEgress: false,
    });
    worker.start();
    try {
      assertEquals(await worker.isHealthy(30_000), true);
      return await worker.execute({
        type: "execute-app-route",
        id: `compiled-linkage-${frameworkLinkage}`,
        module: { source, sha256: await computeHash(source) },
        modulePath: `${projectDir}/app/api/linked/route.ts`,
        method: "GET",
        request: {
          url: "http://localhost/api/linked",
          method: "GET",
          headers: [],
          body: null,
        },
        params: {},
        projectDir,
        sourceIntegrationPolicy: TEST_SOURCE_INTEGRATION_POLICY,
        applicationIdentity: null,
      });
    } finally {
      worker.terminate();
    }
  });
}

testSuite("compiled-binary worker linkage", () => {
  it("runs prepared route source linked for a worker under compiled permissions", async () => {
    const response = await executeCompiledRoute("worker");

    assertEquals(response.type, "result");
    if (response.type !== "result") throw new Error("expected result response");
    assertEquals(
      JSON.parse(new TextDecoder().decode(response.response.body ?? new Uint8Array())),
      { linked: "function", middleware: "function" },
    );
  });

  it("cannot run host-linked source, whose relative sidecars a data: URL cannot resolve", async () => {
    const response = await executeCompiledRoute("host");

    assertEquals(response.type, "error");
    if (response.type !== "error") throw new Error("expected error response");
    assertMatch(response.error.message, /_vf_(errors_general|middleware)\.mjs/);
  });
});
