import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  bindImportMeta,
  createStub,
  keepCopyrightLines,
  type ModuleGraph,
  planBundleGroups,
  staticClosure,
} from "../../../scripts/build/npm-framework-bundle.ts";

function graphOf(imports: Record<string, readonly string[]>): ModuleGraph {
  return new Map(
    Object.entries(imports).map(([path, targets]) => [
      path,
      targets.map((target) => {
        const dynamic = target.startsWith("~");
        const imported = dynamic ? target.slice(1) : target;
        return { path: imported, dynamic };
      }),
    ]),
  );
}

describe("planBundleGroups", () => {
  const graph = graphOf({
    "server.js": ["tool.js", "registry.js", "~lazy.js"],
    "tool.js": ["registry.js", "browser.js"],
    "registry.js": [],
    "browser.js": ["browser-util.js"],
    "browser-util.js": [],
    "lazy.js": ["registry.js"],
  });

  const entryPoints = ["server.js", "tool.js", "registry.js"];

  it("groups modules by the exact entry points that reach them", () => {
    const plan = planBundleGroups(graph, {
      startupRoots: ["server.js"],
      entryPoints,
      keepRoots: ["browser.js"],
    });
    assertEquals([...plan.values()], [["registry.js"], ["server.js"], [
      "tool.js",
    ]]);
  });

  it("keeps modules together that every entry point needs together", () => {
    const plan = planBundleGroups(graph, {
      startupRoots: ["server.js"],
      entryPoints: ["server.js"],
      keepRoots: ["browser.js"],
    });
    assertEquals([...plan.values()], [["registry.js", "server.js", "tool.js"]]);
  });

  it("keeps everything that a kept root imports as files", () => {
    const plan = planBundleGroups(graph, {
      startupRoots: ["server.js"],
      entryPoints,
      keepRoots: ["tool.js"],
    });
    assertEquals([...plan.values()], [["server.js"]]);
  });

  it("leaves modules that startup does not load as files", () => {
    const plan = planBundleGroups(graph, {
      startupRoots: ["registry.js"],
      entryPoints,
      keepRoots: [],
    });
    assertEquals([...plan.values()], [["registry.js"]]);
  });

  it("leaves dynamically imported modules out", () => {
    assertEquals(staticClosure(graph, ["server.js"]).has("lazy.js"), false);
  });

  it("rejects a root that the package does not contain", () => {
    assertThrows(
      () => staticClosure(graph, ["renamed.js"]),
      Error,
      "missing: renamed.js",
    );
  });
});

describe("createStub", () => {
  it("re-exports every name from the bundle", () => {
    assertEquals(
      createStub("src/tool/index.js", "_bundle/tool.js", 7, [
        "default",
        "tool",
      ]),
      'export { m7_default as default, m7_tool as tool } from "../../_bundle/tool.js";\n',
    );
  });

  it("still loads the bundle for a module without exports", () => {
    assertEquals(
      createStub("setup.js", "_bundle/cli.js", 0, []),
      'import "./_bundle/cli.js";\nexport {};\n',
    );
  });
});

describe("bindImportMeta", () => {
  const ponyfill = 'globalThis[Symbol.for("import-meta-ponyfill-esmodule")](import.meta)';

  it("resolves URLs against the original file instead of the bundle", async () => {
    const source = bindImportMeta(
      `export const url = ${ponyfill}.url;\nexport const worker = ${ponyfill}.resolve("./worker.js");\n`,
      "src/config/loader.js",
    ).replaceAll("import.meta.url", '"file:///package/esm/_bundle/server.js"');
    const module = await import(
      `data:text/javascript,${encodeURIComponent(source)}`
    );
    assertEquals(module.url, "file:///package/esm/src/config/loader.js");
    assertEquals(module.worker, "file:///package/esm/src/config/worker.js");
  });

  it("leaves other modules unchanged", () => {
    assertEquals(bindImportMeta("export {};\n", "src/a.js"), "export {};\n");
  });
});

describe("keepCopyrightLines", () => {
  it("marks copyright lines as legal comments", () => {
    assertEquals(
      keepCopyrightLines(
        "// Copyright the Deno authors. MIT license.\n// Note\n",
      ),
      "//! Copyright the Deno authors. MIT license.\n// Note\n",
    );
  });
});
