import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { afterAll, beforeAll, describe, it } from "#veryfront/testing/bdd.ts";
import { withTempDir } from "#veryfront/testing/deno-compat.ts";
import { join } from "#veryfront/compat/path";
import { createMockAdapter } from "#veryfront/platform/adapters/mock.ts";
import { prepareHandlerModule } from "#veryfront/routing/api/module-loader/loader.ts";
import {
  __setProjectBuildLimiterForTests,
  ProjectBuildLimiter,
} from "#veryfront/routing/api/module-loader/source-analysis-pool.ts";
import { computeHash } from "#veryfront/utils";
import {
  __setDependencyStoreForTests,
  type DependencyRequest,
  DependencyStore,
} from "#veryfront/transforms/dependency-store/index.ts";

describe("hosted zod API imports", () => {
  const limiter = new ProjectBuildLimiter();
  let previous: ProjectBuildLimiter | undefined;
  beforeAll(() => {
    previous = __setProjectBuildLimiterForTests(limiter);
  });
  afterAll(async () => {
    limiter.close();
    __setProjectBuildLimiterForTests(previous);
    const { stop } = await import("veryfront/extensions/bundler");
    await stop();
  });

  for (
    const { version, mapped } of ["3.25.76", "4.1.12", "^4.1.0"].flatMap((version) =>
      [false, true].map((mapped) => ({ version, mapped }))
    )
  ) {
    it(`bundles zod ${version} once for the route and stored packages (mapped=${mapped})`, () =>
      withTempDir(async (projectDir) => {
        const adapter = createMockAdapter();
        adapter.fs.files.set(
          join(projectDir, "package.json"),
          JSON.stringify({
            dependencies: { zod: version, "schema-helper": "1.0.0" },
          }),
        );
        adapter.fs.files.set(
          join(projectDir, "app/api/schema/route.ts"),
          `
import { z } from "zod";
import { schema } from "schema-helper";
export function GET() { return Response.json({ shared: schema === z, version: z.version }); }
`,
        );
        if (mapped) {
          adapter.fs.files.set(
            join(projectDir, "deno.json"),
            JSON.stringify({
              imports: { zod: `npm:zod@${version}` },
            }),
          );
        }
        const requests: DependencyRequest[] = [];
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
              resolveVersion: (request) =>
                Promise.resolve(request.version === "^4.1.0" ? "4.1.12" : request.version!),
              build(request) {
                requests.push(request);
                return Promise.resolve(
                  request.name === "zod"
                    ? `export const z = { version: "${request.version}" };`
                    : 'import { z } from "zod"; export const schema = z;',
                );
              },
            },
            maxEntryBytes: 10000,
            hash: computeHash,
          }),
        );
        try {
          const prepared = await prepareHandlerModule({
            projectDir,
            adapter,
            modulePath: join(projectDir, "app/api/schema/route.ts"),
          });
          const route = await import(`data:text/javascript;base64,${btoa(prepared.source)}`);
          assertEquals(await route.GET().json(), {
            shared: true,
            version: version === "^4.1.0" ? "4.1.12" : version,
          });
          assertEquals(
            requests.filter(({ name }) => name === "zod").map(({ version }) => version),
            [version === "^4.1.0" ? "4.1.12" : version],
          );
          const helper = requests.find(({ name }) => name === "schema-helper")!;
          assertEquals(
            new URLSearchParams(helper.query).get("external")?.split(",").includes("zod"),
            true,
          );
        } finally {
          __setDependencyStoreForTests();
        }
      }));
  }

  it("explains the required shared version for a stored package's zod import", () =>
    withTempDir(async (projectDir) => {
      const adapter = createMockAdapter();
      adapter.fs.files.set(
        join(projectDir, "package.json"),
        JSON.stringify({ dependencies: { "schema-helper": "1.0.0" } }),
      );
      adapter.fs.files.set(
        join(projectDir, "app/api/schema/route.ts"),
        'import { schema } from "schema-helper"; export function GET() { return Response.json({ ok: !!schema }); }',
      );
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
            build: () => Promise.resolve('import { z } from "zod"; export const schema = z;'),
          },
          maxEntryBytes: 10000,
          hash: computeHash,
        }),
      );
      try {
        await assertRejects(
          () =>
            prepareHandlerModule({
              projectDir,
              adapter,
              modulePath: join(projectDir, "app/api/schema/route.ts"),
            }),
          Error,
          'Declare "zod" in package.json dependencies to select the shared version for this import.',
        );
      } finally {
        __setDependencyStoreForTests();
      }
    }));

  it("explains how to declare a missing zod version", () =>
    withTempDir(async (projectDir) => {
      const adapter = createMockAdapter();
      adapter.fs.files.set(
        join(projectDir, "app/api/schema/route.ts"),
        'import { z } from "zod"; export function GET() { return Response.json({ ok: !!z }); }',
      );
      await assertRejects(
        () =>
          prepareHandlerModule({
            projectDir,
            adapter,
            modulePath: join(projectDir, "app/api/schema/route.ts"),
          }),
        Error,
        'Declare "zod" in package.json dependencies',
      );
    }));
});
