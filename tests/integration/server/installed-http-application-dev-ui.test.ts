import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { afterAll, beforeAll, describe, it } from "#veryfront/testing/bdd.ts";
import { makeTempDir, withEnv } from "#veryfront/testing";
import { mkdir, remove, writeTextFile } from "#veryfront/testing/deno-compat.ts";
import { createExecutorHttpApplicationRuntime } from "#veryfront/server/isolated-http/application-runtime.ts";
import { recordRequestPeerFromTransport } from "#veryfront/platform/adapters/runtime/shared/request-peer.ts";
import { ErrorPages } from "#veryfront/server/utils/error-html.ts";
import { addNonceToHtmlTags } from "#veryfront/html/nonce-injection.ts";
import { cleanupBundler } from "#veryfront/rendering/cleanup.ts";

const configuration = {
  projectId: "project-dev-ui-id",
  projectSlug: "installed-dev-ui",
  releaseId: "release-dev-ui",
  environmentId: "environment-one",
  environmentName: "staging",
  configurationId: "configuration-one",
  variables: {},
};

describe("installed HTTP application dev UI", () => {
  let projectDir: string;
  let runtime: Awaited<ReturnType<typeof createExecutorHttpApplicationRuntime>>;

  beforeAll(async () => {
    projectDir = await makeTempDir({ prefix: "installed-dev-ui-" });
    await mkdir(`${projectDir}/dist/_veryfront`, { recursive: true });
    await writeTextFile(
      `${projectDir}/veryfront.config.ts`,
      'export default { fs: { type: "local" } };',
    );
    runtime = await withEnv({ PROXY_MODE: "0" }, () =>
      createExecutorHttpApplicationRuntime({
        installation: {
          version: 1,
          mode: "http",
          root: "project",
          owner: { scopeKind: "project", projectId: configuration.projectId },
          source: { type: "release", releaseId: configuration.releaseId },
          binding: {
            allocationId: "allocation-one",
            invocationId: "invocation-one",
            generation: 1,
          },
          environmentId: configuration.environmentId,
          configurationId: configuration.configurationId,
        },
        configuration,
        projectDir,
        signal: new AbortController().signal,
      }));
  });

  afterAll(async () => {
    try {
      await runtime?.close();
    } finally {
      const { projectIsolation } = await import(
        "#veryfront/server/runtime-handler/project-isolation.ts"
      );
      projectIsolation.shutdown();
      await cleanupBundler();
      if (projectDir) await remove(projectDir, { recursive: true });
    }
  });

  for (const path of ["/_dev", "/_dev/api/handlers", "/_projects", "/_vf_debug/context"]) {
    it(`returns the ordinary 404 for GET ${path}`, async () => {
      // A trusted loopback request can reach the same routes on a dev server.
      const request = new Request(`http://localhost:8000${path}`, {
        headers: { host: "localhost:8000" },
      });
      recordRequestPeerFromTransport(request, {
        runtime: "node",
        transport: "tcp",
        hostname: "127.0.0.1",
      });
      const response = await runtime.handle(request);
      const body = await response.text();
      assertEquals(response.status, 404);
      assertEquals(response.headers.get("content-type"), "text/html; charset=utf-8");
      // Only the missing path and CSP nonce vary. Reject any appended handler
      // inventory, registered patterns or request context, even on a 404.
      const nonce = body.match(/<style nonce="([^"]+)"/)?.[1] ?? "";
      const expected = addNonceToHtmlTags(ErrorPages.notFound(path), nonce);
      assertEquals(body === expected, true, "Expected only the standard missing-page HTML");
    });
  }
});
