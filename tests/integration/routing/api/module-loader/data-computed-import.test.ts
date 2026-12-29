import "#veryfront/schemas/_test-setup.ts";
import { EsbuildBundler } from "@veryfront/ext-bundler-esbuild";
import { assertEquals, assertRejects, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { afterAll, describe, it } from "#veryfront/testing/bdd.ts";
import { withTempDir } from "#veryfront/testing/deno-compat.ts";
import { dirname, join } from "#veryfront/compat/path";
import { denoAdapter } from "#veryfront/platform/adapters/deno.ts";
import type { Bundler } from "#veryfront/extensions/bundler/index.ts";
import { register, tryResolve, unregister } from "#veryfront/extensions/contracts.ts";
import { prepareDataModule } from "#veryfront/routing/api/module-loader/loader.ts";
import { __setProjectBuildLimiterForTests } from "#veryfront/routing/api/module-loader/source-analysis-pool.ts";

const REFUSAL = "unconstrained dynamic import cannot be allow-listed statically";

/** Write a project, then prepare `page` as a worker data module. */
function prepare(files: Record<string, string>, page: string) {
  return withTempDir(async (dir) => {
    const projectDir = await Deno.realPath(dir);
    for (const [name, contents] of Object.entries(files)) {
      await Deno.mkdir(dirname(join(projectDir, name)), { recursive: true });
      await Deno.writeTextFile(join(projectDir, name), contents);
    }
    const previous = tryResolve<Bundler>("Bundler");
    const bundler = new EsbuildBundler();
    try {
      register("Bundler", bundler);
      return await prepareDataModule({
        projectDir,
        modulePath: join(projectDir, page),
        adapter: denoAdapter,
      });
    } finally {
      unregister("Bundler");
      if (previous) register("Bundler", previous);
      await bundler.stop();
    }
  });
}

const CLIENT_PICK = [
  '"use client";',
  "export default function Pick() {",
  "  const load = (path: string) => import(path);",
  '  return <button onClick={() => load("/some/module.js")}>Load</button>;',
  "}",
].join("\n");

describe("page data module with a computed import()", () => {
  afterAll(() => __setProjectBuildLimiterForTests(undefined)?.close());

  it("opens an App Router page whose click handler imports a computed path", async () => {
    const prepared = await prepare({ "app/pick/page.tsx": CLIENT_PICK }, "app/pick/page.tsx");
    assertEquals(prepared.source.includes("import(path)"), false);
  });

  it("opens a Pages Router page whose component imports a computed path", async () => {
    await prepare({
      "pages/index.tsx": [
        'import { Picker } from "../components/picker.tsx";',
        "export default function Page() { return <Picker />; }",
      ].join("\n"),
      "components/picker.tsx": [
        "export function Picker({ path = '/a.js' }: { path?: string }) {",
        "  return <button onClick={() => import(path)}>Load</button>;",
        "}",
      ].join("\n"),
    }, "pages/index.tsx");
  });

  it("still refuses a computed import() in a data function", async () => {
    const error = await assertRejects(
      () =>
        prepare({
          "app/pick/page.tsx": [
            "export const getServerData = (path: string) => import(path);",
            "export default function Page() { return null; }",
          ].join("\n"),
        }, "app/pick/page.tsx"),
      Error,
      REFUSAL,
    );
    assertStringIncludes((error as Error).message, "string literal");
  });

  it("still refuses a computed import() in a helper a data function calls", async () => {
    await assertRejects(
      () =>
        prepare({
          "app/pick/page.tsx": [
            'import { load } from "../../lib/load.ts";',
            "export const getServerData = () => load('/x.js');",
            "export default function Page() { return null; }",
          ].join("\n"),
          "lib/load.ts": "export const load = (path: string) => import(path);",
        }, "app/pick/page.tsx"),
      Error,
      REFUSAL,
    );
  });
});
