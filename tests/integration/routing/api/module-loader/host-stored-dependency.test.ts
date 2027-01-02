import "#veryfront/schemas/_test-setup.ts";
import {
  assertEquals,
  assertInstanceOf,
  assertRejects,
  assertStringIncludes,
} from "#veryfront/testing/assert.ts";
import { afterAll, describe, it } from "#veryfront/testing/bdd.ts";
import { withTempDir } from "#veryfront/testing/deno-compat.ts";
import { join } from "#veryfront/compat/path";
import { createMockAdapter } from "#veryfront/platform/adapters/mock.ts";
import {
  loadHandlerModule,
  prepareHandlerModule,
} from "#veryfront/routing/api/module-loader/loader.ts";
import type { AppRouteHandler } from "#veryfront/routing/api/module-loader/types.ts";
import { VeryfrontError } from "#veryfront/errors/types.ts";
import { isApiImportRejection } from "#veryfront/errors/api-import-rejection.ts";
import { computeHash } from "#veryfront/utils";
import {
  __setDependencyStoreForTests,
  DependencyStore,
} from "#veryfront/transforms/dependency-store/index.ts";

describe("host API stored dependency refusal", () => {
  afterAll(async () => {
    const { stop } = await import("veryfront/extensions/bundler");
    await stop();
  });

  for (
    const specifier of [
      "fixture-pkg@1.0.0",
      "npm:fixture-pkg@1.0.0",
      "@fixture/pkg@1.0.0/subpath",
      "react@19.2.4",
      "npm:react@19.2.4",
      "react-dom@19.2.4/server",
    ]
  ) {
    it(`builds ${specifier} with the host policy and worker linking`, () =>
      withTempDir(async (projectDir) => {
        const adapter = createMockAdapter();
        const modulePath = join(projectDir, "app/api/example/route.ts");
        adapter.fs.files.set(
          modulePath,
          `import { value } from "${specifier}"; export function GET() { return new Response(value); }`,
        );
        let builds = 0;
        const values = new Map<string, string>();
        __setDependencyStoreForTests(
          new DependencyStore({
            local: {
              get: (key) => Promise.resolve(values.get(key) ?? null),
              putIfAbsent(key, value) {
                values.set(key, value);
                return Promise.resolve(value);
              },
            },
            source: {
              builderVersion: "test.1",
              resolveVersion: (request) => Promise.resolve(request.version!),
              build() {
                builds++;
                return Promise.resolve('export const value = "stored fixture";');
              },
            },
            maxEntryBytes: 10000,
            hash: computeHash,
          }),
        );
        try {
          const options = { projectDir, adapter, modulePath };
          const hostLinks = specifier.includes("react");
          if (hostLinks) {
            const route = await loadHandlerModule({
              ...options,
              allowHostProjectCodeExecution: true,
            });
            const response = await (route.GET as AppRouteHandler)(
              new Request("http://localhost/"),
              {
                params: {},
                identity: null,
                env: {},
              },
            );
            assertEquals(await response.text(), "stored fixture");
            assertEquals(builds, 1);
          } else {
            const error = await assertRejects(
              () => loadHandlerModule({ ...options, allowHostProjectCodeExecution: true }),
              Error,
              "Stored dependency code is not linked into the host process",
            );
            assertInstanceOf(error, VeryfrontError);
            assertEquals(error.slug, "host-stored-dependency-not-linked");
            assertEquals(error.status, 500);
            assertStringIncludes(
              error.message,
              "Stored dependency code is not linked into the host process",
            );
            assertEquals(isApiImportRejection(error), true);
            assertEquals(builds, 0);
          }
          const prepared = await prepareHandlerModule(options);
          const route = await import(`data:text/javascript;base64,${btoa(prepared.source)}`);
          assertEquals(await route.GET().text(), "stored fixture");
          assertEquals(builds, 1);
        } finally {
          __setDependencyStoreForTests();
        }
      }));
  }
});
