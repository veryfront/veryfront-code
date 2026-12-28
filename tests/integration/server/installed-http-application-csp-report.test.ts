import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { afterAll, beforeAll, describe, it } from "#veryfront/testing/bdd.ts";
import { makeTempDir, withEnv } from "#veryfront/testing";
import { createExecutorHttpApplicationRuntime } from "#veryfront/server/isolated-http/application-runtime.ts";
import type { ExecutorHttpInstall } from "#veryfront/agent/hosted/executor-runtime-install-schema.ts";
import { mkdir, remove, writeTextFile } from "#veryfront/testing/deno-compat.ts";
import { cleanupBundler } from "#veryfront/rendering/cleanup.ts";

const origin = "https://installed.example.test";
const installation: ExecutorHttpInstall = {
  version: 1,
  mode: "http",
  root: "project",
  owner: { scopeKind: "project", projectId: "project-one" },
  source: { type: "release", releaseId: "release-one" },
  binding: { allocationId: "allocation-one", invocationId: "invocation-one", generation: 1 },
  environmentId: "environment-one",
  configurationId: "configuration-one",
};
const configuration = {
  projectId: "project-one",
  projectSlug: "project-one",
  releaseId: "release-one",
  environmentId: "environment-one",
  environmentName: "staging",
  configurationId: "configuration-one",
  variables: {},
};

describe("installed HTTP application CSP reports", () => {
  let projectDir: string;
  let runtime: Awaited<ReturnType<typeof createExecutorHttpApplicationRuntime>>;

  beforeAll(async () => {
    projectDir = await makeTempDir({ prefix: "installed-http-csp-report-" });
    await mkdir(`${projectDir}/dist/_veryfront`, { recursive: true });
    await writeTextFile(
      `${projectDir}/veryfront.config.ts`,
      'export default { fs: { type: "local" } };',
    );
    runtime = await withEnv({ PROXY_MODE: "0" }, () =>
      createExecutorHttpApplicationRuntime({
        installation,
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

  const reports = [
    {
      name: "a well-formed violation report",
      body: JSON.stringify({
        "csp-report": {
          "document-uri": `${origin}/page`,
          "effective-directive": "script-src-elem",
          "blocked-uri": "https://blocked.example.test/script.js",
          disposition: "report",
          "status-code": 200,
        },
      }),
    },
    { name: "an empty body", body: "" },
    { name: "malformed JSON", body: '{"csp-report":' },
    // One byte beyond the handler's 64 KiB budget, without a Content-Length hint.
    { name: "a body over the byte limit", body: "x".repeat(64 * 1024 + 1) },
  ];

  for (const { name, body } of reports) {
    it(`answers ${name} with an empty 204`, async () => {
      const response = await runtime.handle(
        new Request(`${origin}/_vf/csp-report`, {
          method: "POST",
          headers: { "content-type": "application/csp-report" },
          body,
        }),
      );
      assertEquals(response.status, 204);
      assertEquals(await response.text(), "");
    });
  }

  it("lets GET fall through to the application's not-found response", async () => {
    const response = await runtime.handle(new Request(`${origin}/_vf/csp-report`));
    assertEquals(response.status, 404);
    assertEquals(response.headers.get("content-type"), "text/html; charset=utf-8");
    const html = await response.text();
    assertStringIncludes(html, '<h1 class="title">Not Found</h1>');
    assertStringIncludes(html, "The page &quot;/_vf/csp-report&quot; could not be found.");
  });
});
