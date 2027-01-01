// @veryfront-test runtime-guarded-deno
import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { afterEach, beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import { join } from "#veryfront/compat/path";
import type { VeryfrontConfig } from "#veryfront/config";
import { createMockAdapter } from "#veryfront/platform/adapters/mock.ts";
import {
  type RequestContext,
  runWithRequestContext,
} from "#veryfront/platform/adapters/fs/veryfront/request-context.ts";
import {
  __clearTranspiledModuleSourceCacheForTests,
  prepareDataModule,
  prepareRenderModule,
} from "#veryfront/routing/api/module-loader/loader.ts";
import {
  analyzeAndFindPatterns,
  analyzePatterns,
} from "#veryfront/routing/api/module-loader/pattern-check.ts";
import {
  __setProjectBuildLimiterForTests,
  ProjectBuildLimiter,
} from "#veryfront/routing/api/module-loader/source-analysis-pool.ts";
import { locateImportMetaSites } from "#veryfront/routing/api/module-loader/source-capability-analyzer.ts";

const projectDir = "/virtual/shared-source-checks";
const FILES = {
  "package.json": "{}",
  "lib/names.ts": `export const first = ([name]: string[]) => name;
export const { length: size } = ["Ada"];`,
  "components/card.tsx": `import { first } from "../lib/names.ts";
export const Card = () => <b>{first(["Ada"])}</b>;`,
  "app/one/page.tsx": `import { Card } from "../../components/card.tsx";
export const getServerData = () => ({ props: { card: typeof Card } });
export default function One() { return <Card />; }`,
  "app/two/page.tsx": `import { Card } from "../../components/card.tsx";
export default function Two() { return <p><Card /></p>; }`,
};
const RELEASE = {
  projectSlug: "one",
  projectId: "project-1",
  token: "invented",
  productionMode: true,
  releaseId: "release-1",
};

describe("integration/routing/api shared source checks", () => {
  /** The checks that ran, each named by the first line of what it read. */
  let checked: string[] = [];
  let previous: ReturnType<typeof __setProjectBuildLimiterForTests>;
  let limiter: ProjectBuildLimiter;

  beforeEach(() => {
    __clearTranspiledModuleSourceCacheForTests();
    checked = [];
    limiter = new ProjectBuildLimiter({}, () => ({
      analyze: (source, options) => {
        checked.push(source.split("\n")[0]!);
        return analyzeAndFindPatterns(source, options);
      },
      analyzePatterns: (source, options) => {
        checked.push(`patterns: ${source.split("\n")[0]}`);
        return analyzePatterns(source, options);
      },
      locateImportMeta: (source) => locateImportMetaSites(source),
      terminate() {},
    }));
    previous = __setProjectBuildLimiterForTests(limiter);
  });
  afterEach(() => {
    __setProjectBuildLimiterForTests(previous);
    limiter.close();
    __clearTranspiledModuleSourceCacheForTests();
  });

  const timesChecked = (path: keyof typeof FILES) =>
    checked.filter((line) => line === FILES[path].split("\n")[0]).length;

  /** Build one page, or its data function, and return the module's source. */
  function build(
    name: string,
    { files = {}, request = RELEASE, config, kind = "page", giveWay }: {
      files?: Record<string, string>;
      request?: RequestContext;
      config?: VeryfrontConfig;
      kind?: "page" | "data";
      giveWay?: () => Promise<void>;
    } = {},
  ): Promise<string> {
    const adapter = createMockAdapter();
    for (const [path, source] of Object.entries({ ...FILES, ...files })) {
      adapter.fs.files.set(join(projectDir, path), source);
    }
    const modulePath = join(projectDir, `app/${name}/page.tsx`);
    const options = { projectDir, modulePath, adapter, config };
    return runWithRequestContext(
      request,
      async () =>
        kind === "data"
          ? (await prepareDataModule(options)).source
          : (await prepareRenderModule({ ...options, giveWay })).module.source,
    );
  }

  it("checks a file once for the pages and page data of a release", async () => {
    const pages = [await build("one"), await build("two")];
    const data = await build("one", { kind: "data" });
    assertEquals(timesChecked("components/card.tsx"), 1);
    assertEquals(timesChecked("lib/names.ts"), 1);
    const patterns = `patterns: ${FILES["lib/names.ts"].split("\n")[0]}`;
    assertEquals(checked.filter((line) => line === patterns).length, 1);

    for (const [name, expected] of [["one", pages[0]], ["two", pages[1]]] as const) {
      __clearTranspiledModuleSourceCacheForTests();
      assertEquals(await build(name), expected);
    }
    __clearTranspiledModuleSourceCacheForTests();
    assertEquals(await build("one", { kind: "data" }), data);
  });

  it("checks a changed file again, and no other", async () => {
    await build("one");
    const changed = `export const first = () => "Grace";\n`;
    assertStringIncludes(await build("two", { files: { "lib/names.ts": changed } }), "Grace");
    assertEquals(checked.filter((line) => line === changed.trim()).length, 1);
    assertEquals(timesChecked("components/card.tsx"), 1);
  });

  const OTHERS: Record<string, RequestContext> = {
    "another release": { ...RELEASE, releaseId: "release-2" },
    "another project": { ...RELEASE, projectId: "project-2" },
    "a preview": { ...RELEASE, productionMode: false, branch: "main" },
  };
  for (const [name, request] of Object.entries(OTHERS)) {
    it(`checks the same files again for ${name}`, async () => {
      await build("one");
      await build("two", { request });
      assertEquals(timesChecked("components/card.tsx"), 2);
    });
  }

  it("refuses a file on every page that uses it, with the same message", async () => {
    const files = {
      "lib/names.ts": `export const first = (names: string[]) => eval(names[0]!);`,
    };
    const messages = [];
    for (const name of ["one", "two"]) {
      const error = await assertRejects(() => build(name, { files })) as Error;
      messages.push(error.message);
    }
    assertStringIncludes(messages[0]!, "dynamic code generation");
    assertEquals(messages[1], messages[0]);
    assertEquals(checked.filter((line) => line === files["lib/names.ts"]).length, 1);
  });

  it("gives way as often with earlier results as without", async () => {
    const turns = async (request: RequestContext) => {
      let count = 0;
      const giveWay = () => {
        count++;
        return Promise.resolve();
      };
      await build("two", { giveWay, request });
      return count;
    };
    const without = await turns(OTHERS["a preview"]!);
    await build("one");
    assertEquals(await turns(RELEASE), without);
  });

  it("decides about remote hosts on every page", async () => {
    const files = {
      "lib/names.ts": `import "https://modules.example/a.js"; export const first = () => "Ada";`,
    };
    const blocked = { security: { remoteHosts: ["https://other.example"] } };
    const allowed = { security: { remoteHosts: ["https://modules.example"] } };
    // The module itself is never there: only the reason differs.
    const reason = async (name: string, config: VeryfrontConfig) =>
      (await assertRejects(() => build(name, { files, config })) as Error).message
        .includes("blocked by allow-list");
    assertEquals(await reason("one", blocked), true);
    assertEquals(checked.filter((line) => line === files["lib/names.ts"]).length, 1);
    assertEquals(await reason("two", allowed), false);
    assertEquals(await reason("two", blocked), true);
    assertEquals(checked.filter((line) => line === files["lib/names.ts"]).length, 1);
  });
});
