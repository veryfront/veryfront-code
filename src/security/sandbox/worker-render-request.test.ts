import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { DataRecord } from "./worker-request-validation.ts";
import {
  assertIsolatedSsrDependencySnapshotSupported,
  snapshotRenderWorkerRequest,
} from "./worker-render-request.ts";

const TEST_SOURCE_INTEGRATION_POLICY = {
  schemaVersion: 1,
  mode: "unrestricted",
} as const;

function snapshotRequest(value: Record<string, unknown>) {
  const cloned = structuredClone(value) as DataRecord;
  return snapshotRenderWorkerRequest(cloned, cloned);
}

describe("worker render request snapshots", () => {
  it("preserves the legacy render-ssr protocol through strict snapshotting", () => {
    const snapshot = snapshotRequest({
      type: "render-ssr",
      id: "render-ssr",
      pageModulePath: "/project/page.mjs",
      layoutModulePaths: ["/project/layout.mjs"],
      pageProps: { title: "safe", nested: { count: 1 } },
      layoutProps: [{ theme: "dark" }],
      delivery: "string",
      sourceIntegrationPolicy: TEST_SOURCE_INTEGRATION_POLICY,
    });

    assertEquals(snapshot.type, "render-ssr");
    assertEquals(snapshot.pageProps, {
      title: "safe",
      nested: { count: 1 },
    });
    assertEquals(snapshot.layoutProps, [{ theme: "dark" }]);
  });

  it("snapshots a prepared page render only when every prepared field is present", () => {
    const module = { source: "export default 1;", sha256: "a".repeat(64) };
    const base = {
      type: "render-ssr" as const,
      id: "render-ssr-prepared",
      pageModulePath: "/project/pages/index.tsx",
      layoutModulePaths: ["/project/pages/layout.tsx"],
      pageProps: {},
      layoutProps: [{}],
      delivery: "string" as const,
      sourceIntegrationPolicy: TEST_SOURCE_INTEGRATION_POLICY,
    };
    const pageRender = {
      router: {
        domain: "http://localhost",
        path: "/",
        pathname: "/",
        params: { id: "1" },
        query: {},
        isPreview: false,
      },
      pageContext: { slug: "", data: { greeting: "hello" } },
      nonce: "n0nce",
    };

    const snapshot = snapshotRequest({
      ...base,
      pageModule: module,
      layoutModules: [module],
      pageRender,
    });
    assertEquals(snapshot.pageModule, module);
    assertEquals(snapshot.layoutModules, [module]);
    assertEquals(snapshot.pageRender, pageRender);

    for (
      const invalid of [
        { pageModule: module },
        { pageModule: module, layoutModules: [module] },
        { pageModule: module, layoutModules: [], pageRender },
        {
          pageModule: module,
          layoutModules: [module],
          pageRender: { ...pageRender, router: { ...pageRender.router, isPreview: "no" } },
        },
        {
          pageModule: module,
          layoutModules: [module],
          pageRender: { ...pageRender, router: { ...pageRender.router, extra: 1 } },
        },
      ]
    ) {
      assertThrows(() => snapshotRequest({ ...base, ...invalid } as never));
    }
  });

  it("preserves flag-off renderer identity and fails closed for enabled snapshots", () => {
    const flagOff = snapshotRequest({
      type: "render-ssr",
      id: "render-ssr-off",
      pageModulePath: "/project/page.mjs",
      layoutModulePaths: [],
      pageProps: {},
      layoutProps: [],
      delivery: "string",
      dependencyPinningCacheKey: "off",
      sourceIntegrationPolicy: TEST_SOURCE_INTEGRATION_POLICY,
    });
    assertEquals(flagOff.type, "render-ssr");
    assertEquals(
      flagOff.dependencyPinningCacheKey,
      "off",
    );

    assertThrows(
      () =>
        snapshotRequest({
          type: "render-ssr",
          id: "render-ssr-reserved",
          pageModulePath: "/project/page.mjs",
          layoutModulePaths: [],
          pageProps: {},
          layoutProps: [],
          delivery: "string",
          dependencyPinningCacheKey: "on:unknown",
          dependencyPinningDependencies: { react: "19.0.0" },
          sourceIntegrationPolicy: TEST_SOURCE_INTEGRATION_POLICY,
        }),
      TypeError,
      "Invalid worker request dependencyPinningCacheKey",
    );

    const dependencies = { react: "19.0.0" };
    const pinned = snapshotRequest({
      type: "render-ssr",
      id: "render-ssr-pinned",
      pageModulePath: "/project/page.mjs",
      layoutModulePaths: [],
      pageProps: {},
      layoutProps: [],
      delivery: "string",
      dependencyPinningCacheKey: "on:1",
      dependencyPinningDependencies: dependencies,
      sourceIntegrationPolicy: TEST_SOURCE_INTEGRATION_POLICY,
    });
    dependencies.react = "18.2.0";
    assertEquals(pinned.type, "render-ssr");
    assertEquals(pinned.dependencyPinningDependencies, {
      react: "19.0.0",
    });
    assertEquals(
      Object.getPrototypeOf(pinned.dependencyPinningDependencies),
      null,
    );
    assertEquals(
      Object.isFrozen(pinned.dependencyPinningDependencies),
      true,
    );
    assertThrows(
      () => assertIsolatedSsrDependencySnapshotSupported(pinned),
      Error,
      "Isolated SSR does not support enabled dependency snapshots",
    );
  });
});
