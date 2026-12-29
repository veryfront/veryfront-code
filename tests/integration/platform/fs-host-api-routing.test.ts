import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { MultiProjectFSAdapter } from "#veryfront/platform/adapters/fs/veryfront/multi-project-adapter.ts";
import {
  captureHostApiOrigin,
  clearEnvFileValueSource,
  deleteEnv,
  deleteHostSecret,
  getHostEnv,
  getHostSecret,
  markEnvFileValue,
  resetHostApiOriginSnapshot,
  setEnv,
  setHostSecret,
} from "#veryfront/platform/compat/process/env.ts";
import { runWithRuntimeRequestContext } from "#veryfront/platform/runtime-request-context.ts";
import { createFSAdapter } from "#veryfront/platform/adapters/fs/factory.ts";

describe("hosted filesystem API routing", () => {
  for (
    const internalUrl of [
      "http://internal-api.example",
      "https://internal-api.example",
      "  http://internal-api.example///  ",
      undefined,
      "   ",
    ]
  ) {
    for (const sharedSource of [false, true]) {
      it(`reads cold ${sharedSource ? "shared source" : "project"} metadata through ${internalUrl?.trim() ? internalUrl.trim() : "the configured API"}`, async () => {
        const key = "VERYFRONT_API_INTERNAL_URL";
        const previous = getHostEnv(key);
        const previousBase = getHostEnv("VERYFRONT_API_BASE_URL");
        setEnv("VERYFRONT_API_BASE_URL", "https://public-api.example");
        resetHostApiOriginSnapshot();
        if (internalUrl === undefined) deleteEnv(key);
        else setEnv(key, internalUrl);
        const urls: string[] = [];
        let adapter: MultiProjectFSAdapter | undefined;
        try {
          await withMockFetch((input, init) => {
            urls.push(String(input));
            assertEquals(new Headers(init?.headers).get("authorization"), "Bearer test-token");
            return Promise.resolve(new Response("not found", { status: 404 }));
          }, async () => {
            adapter = await createFSAdapter({
              type: "veryfront-api",
              veryfront: {
                proxyMode: true,
                apiBaseUrl: "https://public-api.example",
                retry: { maxRetries: 0 },
                cache: { enabled: false },
              },
            }) as MultiProjectFSAdapter;
            await assertRejects(() =>
              runWithRuntimeRequestContext({
                projectSlug: "consumer",
                token: sharedSource ? "consumer-token" : "test-token",
                productionMode: false,
              }, () =>
                adapter!.runWithContext(
                  "test-project",
                  "test-token",
                  () => adapter!.exists("/page.tsx"),
                  "project-id",
                ))
            );
          });
          assertEquals(urls, [
            `${
              internalUrl?.trim()
                ? internalUrl.trim().replace(/\/+$/, "")
                : "https://public-api.example"
            }/projects/project-id`,
          ]);
        } finally {
          adapter?.dispose();
          if (previousBase === undefined) deleteEnv("VERYFRONT_API_BASE_URL");
          else setEnv("VERYFRONT_API_BASE_URL", previousBase);
          if (previous === undefined) deleteEnv(key);
          else setEnv(key, previous);
          resetHostApiOriginSnapshot();
        }
      });
    }
  }
});

describe("single-project filesystem API routing", () => {
  it("keeps the configured API even when the host has an internal URL", async () => {
    const key = "VERYFRONT_API_INTERNAL_URL";
    const previous = getHostEnv(key);
    resetHostApiOriginSnapshot();
    setEnv(key, "http://internal-api.example");
    const urls: string[] = [];
    try {
      await withMockFetch((input) => {
        urls.push(String(input));
        return Promise.resolve(new Response("not found", { status: 404 }));
      }, async () => {
        await assertRejects(() =>
          createFSAdapter({
            type: "veryfront-api",
            veryfront: {
              proxyMode: false,
              apiBaseUrl: "https://public-api.example",
              apiToken: "test-token",
              projectId: "project-id",
              projectSlug: "test-project",
              retry: { maxRetries: 0 },
              cache: { enabled: false },
            },
          })
        );
      });
      assertEquals(urls, ["https://public-api.example/projects/project-id"]);
    } finally {
      if (previous === undefined) deleteEnv(key);
      else setEnv(key, previous);
      resetHostApiOriginSnapshot();
    }
  });
});

describe("private source internal API boundary", () => {
  for (const internalUrl of ["http://internal-api.example", "https://internal-api.example"]) {
    it(`keeps source credentials on the captured ${internalUrl} origin`, async () => {
      const key = "VERYFRONT_API_INTERNAL_URL";
      const previous = getHostEnv(key);
      const previousToken = getHostSecret("VERYFRONT_API_TOKEN");
      const urls: string[] = [];
      resetHostApiOriginSnapshot();
      try {
        setEnv(key, internalUrl);
        captureHostApiOrigin(key);
        // A later process write, including a project env file, cannot move the boundary.
        setEnv(key, "https://caller.example");
        markEnvFileValue(key);
        const { VeryfrontApiClient } = await import(
          "#veryfront/platform/adapters/veryfront-api-client/index.ts"
        );
        const { enablePrivateVeryfrontApiClientSourceContext } = await import(
          "#veryfront/platform/adapters/veryfront-api-client/client.ts"
        );
        const { runWithRequestContext } = await import(
          "#veryfront/platform/adapters/fs/veryfront/request-context.ts"
        );
        await withMockFetch(
          (input, init) => {
            urls.push(String(input));
            assertEquals(new Headers(init?.headers).get("authorization"), "Bearer source-token");
            return Promise.resolve(
              Response.json({
                id: "20000000-1000-4000-8000-100000000005",
                slug: "source",
                name: "Source",
              }),
            );
          },
          () =>
            runWithRequestContext({
              projectSlug: "source",
              token: "source-token",
              productionMode: true,
            }, () =>
              runWithRuntimeRequestContext({
                projectSlug: "consumer",
                token: "consumer-token",
                productionMode: false,
              }, async () => {
                for (
                  const apiBaseUrl of [
                    internalUrl,
                    "https://caller.example",
                    `${internalUrl}:8443`,
                    "http://caller.example",
                  ]
                ) {
                  const client = new VeryfrontApiClient({
                    apiBaseUrl,
                    projectSlug: "source",
                    retry: { maxRetries: 0 },
                  });
                  enablePrivateVeryfrontApiClientSourceContext(client);
                  client.enableContextualToken();
                  if (apiBaseUrl === internalUrl) {
                    assertEquals((await client.getProject()).slug, "source");
                  } else await assertRejects(() => client.getProject());
                }
                // Even when a stored login equals the source token, its stricter origin policy wins.
                setHostSecret("VERYFRONT_API_TOKEN", "source-token");
                const client = new VeryfrontApiClient({
                  apiBaseUrl: internalUrl,
                  projectSlug: "source",
                  retry: { maxRetries: 0 },
                });
                enablePrivateVeryfrontApiClientSourceContext(client);
                client.enableContextualToken();
                await assertRejects(() => client.getProject());
              })),
        );
        assertEquals(urls, [`${internalUrl}/projects/source`]);
      } finally {
        clearEnvFileValueSource(key);
        if (previousToken === undefined) deleteHostSecret("VERYFRONT_API_TOKEN");
        else setHostSecret("VERYFRONT_API_TOKEN", previousToken);
        if (previous === undefined) deleteEnv(key);
        else setEnv(key, previous);
        resetHostApiOriginSnapshot();
      }
    });
  }
});
