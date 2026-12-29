import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertExists, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { MultiProjectFSAdapter } from "./veryfront/multi-project-adapter.ts";
import {
  deleteEnv,
  getHostEnv,
  resetHostApiOriginSnapshot,
  setEnv,
} from "#veryfront/platform/compat/process/env.ts";
import { createFSAdapter } from "./factory.ts";

describe("createFSAdapter", () => {
  it("should export createFSAdapter function", () => {
    assertExists(createFSAdapter);
    assertEquals(typeof createFSAdapter, "function");
  });

  it("should throw for local type", async () => {
    await assertRejects(
      () => createFSAdapter({ type: "local" }),
      Error,
      'FSAdapter type "local" should not use this factory',
    );
  });

  it("should throw for unsupported type", async () => {
    await assertRejects(
      () => createFSAdapter({ type: "unsupported" as any }),
      Error,
      'FSAdapter type "unsupported" is not implemented',
    );
  });

  it("should throw for github type without config", async () => {
    await assertRejects(
      () => createFSAdapter({ type: "github" }),
      Error,
      "GitHub adapter requires github configuration",
    );
  });

  it("should default to local type when type not specified", async () => {
    await assertRejects(
      () => createFSAdapter({}),
      Error,
      'FSAdapter type "local" should not use this factory',
    );
  });

  it("should throw for memory type (not implemented)", async () => {
    await assertRejects(
      () => createFSAdapter({ type: "memory" as any }),
      Error,
      'FSAdapter type "memory" is not implemented',
    );
  });
});

describe("hosted filesystem API routing", () => {
  for (
    const internalUrl of [
      "http://internal-api.example",
      "  http://internal-api.example///  ",
      undefined,
      "   ",
    ]
  ) {
    it(`reads cold project metadata through ${internalUrl?.trim() || "the configured API"}`, async () => {
      const key = "VERYFRONT_API_INTERNAL_URL";
      const previous = getHostEnv(key);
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
            adapter!.runWithContext(
              "test-project",
              "test-token",
              () => adapter!.exists("/page.tsx"),
              "project-id",
            )
          );
        });
        assertEquals(urls, [
          `${
            internalUrl?.trim().replace(/\/+$/, "") || "https://public-api.example"
          }/projects/project-id`,
        ]);
      } finally {
        adapter?.dispose();
        if (previous === undefined) deleteEnv(key);
        else setEnv(key, previous);
        resetHostApiOriginSnapshot();
      }
    });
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
