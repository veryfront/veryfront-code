import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { afterAll, beforeAll, describe, it } from "#veryfront/testing/bdd.ts";
import { makeTempDir, withEnv } from "#veryfront/testing";
import { createExecutorHttpApplicationRuntime } from "#veryfront/server/isolated-http/application-runtime.ts";
import type { ExecutorHttpInstall } from "#veryfront/agent/hosted/executor-runtime-install-schema.ts";
import { mkdir, readTextFile, remove, writeTextFile } from "#veryfront/testing/deno-compat.ts";
import { csrfMutationHeadersFor } from "#veryfront/security/csrf/browser-mutation-headers.ts";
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

describe("installed HTTP application CSRF refusal", () => {
  let projectDir: string;
  let runtime: Awaited<ReturnType<typeof createExecutorHttpApplicationRuntime>>;

  beforeAll(async () => {
    projectDir = await makeTempDir({ prefix: "installed-http-csrf-refusal-" });
    await mkdir(`${projectDir}/pages/api`, { recursive: true });
    // Installed release roots include the build output directory.
    await mkdir(`${projectDir}/dist/_veryfront`, { recursive: true });
    await writeTextFile(
      `${projectDir}/veryfront.config.ts`,
      'export default { fs: { type: "local" } };',
    );
    const calls = `${projectDir}/api-calls.txt`;
    await writeTextFile(calls, "");
    await writeTextFile(
      `${projectDir}/pages/api/probe.ts`,
      `import { appendFileSync } from "node:fs";
       export function POST() {
         appendFileSync(${JSON.stringify(calls)}, "POST");
         return new Response("Route answer");
       }`,
    );
    runtime = await withEnv(
      { PROXY_MODE: "0", VERYFRONT_RENDER_PREWARM_MAX_ROUTES: "0" },
      () =>
        createExecutorHttpApplicationRuntime({
          installation,
          configuration,
          projectDir,
          signal: new AbortController().signal,
        }),
    );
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

  it("refuses a POST without CSRF credentials before running the route", async () => {
    const url = `${origin}/api/probe`;
    const response = await runtime.handle(new Request(url, { method: "POST" }));
    assertEquals(response.status, 403);
    assertEquals(response.headers.get("cache-control"), "no-store");
    const body = await response.text();
    assertEquals(body, "Forbidden: invalid or missing CSRF token");
    assert(!body.includes("Veryfront checks CSRF in local development"));
    assert(!body.includes("security.csrf"));
    assertEquals(await readTextFile(`${projectDir}/api-calls.txt`), "");

    const initial = await runtime.handle(
      new Request(url, { headers: { accept: "text/html" } }),
    );
    const cookie = initial.headers.getSetCookie().map((value) => value.split(";", 1)[0]).join("; ");
    await initial.text();
    const headers = csrfMutationHeadersFor(url, {
      cookie,
      baseURI: `${origin}/`,
      origin,
    }, { headers: { cookie, origin } });
    assert(headers.has("x-csrf-token"), "GET must issue a CSRF token for the mutation");
    const control = await runtime.handle(new Request(url, { method: "POST", headers }));
    assertEquals(control.status, 200);
    assertEquals(await control.text(), "Route answer");
    assertEquals(await readTextFile(`${projectDir}/api-calls.txt`), "POST");
  });
});
