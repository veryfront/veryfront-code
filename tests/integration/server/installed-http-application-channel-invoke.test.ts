import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { afterAll, beforeAll, describe, it } from "#veryfront/testing/bdd.ts";
import { makeTempDir, withEnv } from "#veryfront/testing";
import { createExecutorHttpApplicationRuntime } from "#veryfront/server/isolated-http/application-runtime.ts";
import type { ExecutorHttpInstall } from "#veryfront/agent/hosted/executor-runtime-install-schema.ts";
import { csrfMutationHeadersFor } from "#veryfront/security/csrf/browser-mutation-headers.ts";
import { mkdir, remove, writeTextFile } from "#veryfront/testing/deno-compat.ts";
import { __setProjectBuildLimiterForTests } from "#veryfront/routing/api/module-loader/source-analysis-pool.ts";
import { __resetPoolForTests } from "#veryfront/security/sandbox/worker-pool.ts";
import { cleanupBundler } from "#veryfront/rendering/cleanup.ts";

const origin = "https://installed.example.test";
const installation: ExecutorHttpInstall = {
  version: 1,
  mode: "http",
  root: "project",
  owner: { scopeKind: "project", projectId: "project-one" },
  source: { type: "release", releaseId: "release-one" },
  binding: {
    allocationId: "allocation-one",
    invocationId: "invocation-one",
    generation: 1,
  },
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

describe("installed HTTP application channel invoke surface", () => {
  let projectDir: string;
  let runtime: Awaited<ReturnType<typeof createExecutorHttpApplicationRuntime>>;

  beforeAll(async () => {
    projectDir = await makeTempDir({ prefix: "installed-http-channel-invoke-" });
    await mkdir(`${projectDir}/dist/_veryfront`, { recursive: true });
    await writeTextFile(
      `${projectDir}/veryfront.config.ts`,
      `export default { fs: { type: "local" } };`,
    );
    runtime = await withEnv(
      { PROXY_MODE: "0" },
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
      await __resetPoolForTests();
      __setProjectBuildLimiterForTests(undefined)?.close();
      await cleanupBundler();
      if (projectDir) await remove(projectDir, { recursive: true });
    }
  });

  async function mutationHeaders(url: string): Promise<Headers> {
    const initial = await runtime.handle(
      new Request(`${origin}/missing-page`, { headers: { accept: "text/html" } }),
    );
    const cookie = initial.headers.getSetCookie().map((value) => value.split(";", 1)[0]).join(
      "; ",
    );
    await initial.text();
    const headers = csrfMutationHeadersFor(url, {
      cookie,
      baseURI: `${origin}/`,
      origin,
    }, { headers: { cookie, origin, "content-type": "application/json" } });
    assert(headers.has("x-csrf-token"), "The POST must pass CSRF validation");
    return headers;
  }

  const payload = {
    dispatchId: "dispatch-one",
    conversationId: "conversation-one",
    projectId: "project-one",
    assistantId: "assistant-one",
    platform: "slack",
    inboundMessage: {
      text: "Hello",
      userId: "user-one",
      userName: "Test user",
      isDirectMessage: true,
    },
    conversationHistory: [],
  };

  for (
    const [name, body] of [
      ["a well-formed body", JSON.stringify(payload)],
      ["malformed JSON", '{"dispatchId":'],
    ] as const
  ) {
    it(`answers POST with ${name} with the unconfigured dispatch response`, async () => {
      const url = `${origin}/channels/invoke`;
      const headers = await mutationHeaders(url);
      // This fixture has no host dispatch key. Configuration is checked before body parsing.
      const response = await withEnv(
        { CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY: "" },
        async () => await runtime.handle(new Request(url, { method: "POST", headers, body })),
      );
      assertEquals(response.status, 500);
      assertEquals(response.headers.get("content-type"), "application/json; charset=utf-8");
      assertEquals(await response.json(), {
        error: "Channel dispatch verification is not configured",
      });
    });
  }

  it("reaches the dispatch response with a dispatch header and no browser cookies", async () => {
    const response = await withEnv(
      { CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY: "" },
      async () =>
        await runtime.handle(
          new Request(`${origin}/channels/invoke`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-veryfront-dispatch-jws": "invalid-test-signature",
            },
            body: JSON.stringify(payload),
          }),
        ),
    );
    assertEquals(response.status, 500);
    assertEquals(response.headers.get("content-type"), "application/json; charset=utf-8");
    assertEquals(await response.json(), {
      error: "Channel dispatch verification is not configured",
    });
  });

  for (
    const [method, path] of [
      ["GET", "/channels/invoke"],
      ["GET", "/channels/unknown"],
      ["POST", "/channels/unknown"],
    ] as const
  ) {
    it(`leaves ${method} ${path} to the application's unknown-path response`, async () => {
      const init = method === "POST"
        ? {
          method,
          headers: await mutationHeaders(`${origin}${path}`),
          body: JSON.stringify(payload),
        }
        : { method };
      const unknown = await runtime.handle(new Request(`${origin}/missing-page`, init));
      const response = await runtime.handle(new Request(`${origin}${path}`, init));
      assertEquals(unknown.status, 404);
      assertEquals(response.status, unknown.status);
      assertEquals(response.headers.get("content-type"), "text/html; charset=utf-8");
      assertEquals(response.headers.get("content-type"), unknown.headers.get("content-type"));
      const heading = '<h1 class="title">Not Found</h1>';
      assertStringIncludes(await unknown.text(), heading);
      const html = await response.text();
      assertStringIncludes(html, heading);
      assertStringIncludes(html, `The page &quot;${path.slice(1)}&quot; could not be found.`);
    });
  }
});
