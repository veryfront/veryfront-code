/**
 * A build reads files from the folders that its caller names, and every caller names the
 * folders of its own project.
 *
 * @module tests/integration/extensions/ext-bundler-esbuild/readable-folders.test
 */

import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { afterAll, beforeAll, describe, it } from "#veryfront/testing/bdd.ts";
import { createMockAdapter } from "#veryfront/platform/adapters/mock.ts";
import { makeTempDir } from "#veryfront/testing/deno-compat.ts";
import type { BundleOptions } from "veryfront/extensions/bundler";
import * as bundlerApi from "veryfront/extensions/bundler";
import { mkdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";

import { EsbuildBundler } from "../../../../extensions/ext-bundler-esbuild/src/esbuild-bundler.ts";
import { MdxContentProcessor } from "@veryfront/ext-content-mdx";
import { register } from "#veryfront/extensions/contracts.ts";
import { SwcBundler } from "../../../../extensions/ext-bundler-swc/src/swc-bundler.ts";
import { createCodeSplitter } from "#veryfront/build/bundler/index.ts";
import { buildEmbeddedPreset } from "../../../../src/build/embedded/preset.ts";
import { bundleScript } from "../../../../src/build/renderer/services/script-bundler.ts";
import { projectFolders } from "#veryfront/extensions/bundler/project-folders.ts";
import { ensureDefaultBundlerContracts } from "#veryfront/extensions/bundler/defaults.ts";
import { importModule } from "#veryfront/discovery/transpiler.ts";
import { loadMiddlewareFile } from "#veryfront/server/dev-server/middleware.ts";
import { handleScriptPage } from "#veryfront/rendering/script-page-handling.ts";
import { createEsmShDependencySource } from "#veryfront/transforms/dependency-store/esm-sh-source.ts";
import { materializeDependencyArtifactGraph } from "#veryfront/release-assets/dependency-artifact-graph.ts";

const NOTE = "a note in another folder";
const REFUSED = "The build may not read this file";

let root = "";
let project = "";
let other = "";

async function write(path: string, contents: string): Promise<string> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, contents);
  return path;
}

/** Everything a caller can see of a build, with the source maps in it decoded. */
async function outcome(run: () => Promise<unknown>): Promise<string> {
  let text: string;
  try {
    const result = await run();
    text = typeof result === "string" ? result : JSON.stringify(result);
  } catch (error) {
    text = `${error} ${JSON.stringify((error as { errors?: unknown }).errors ?? "")}`;
  }
  const maps = [...text.matchAll(/base64,([\w+/]+=*)/g)].map((match) => atob(match[1]!));
  return [text, ...maps].join("\n");
}

const bundler = new EsbuildBundler();
const swc = new SwcBundler();

async function bundle(options: BundleOptions, by: EsbuildBundler | SwcBundler = bundler) {
  const { outputFiles } = await by.bundle({
    bundle: true,
    write: false,
    format: "esm",
    logLevel: "silent",
    ...options,
  });
  return outputFiles.map((file) => file.text).join("\n");
}

/** A source with an import whose file is only known when it runs. */
function computedImport(from: string): string {
  const path = relative(from, other).replaceAll("\\", "/");
  return `() => import(\`${path}/\${globalThis.name}.txt\`)`;
}

beforeAll(async () => {
  await ensureDefaultBundlerContracts();
  register("ContentProcessor", new MdxContentProcessor());
  root = await realpath(await makeTempDir({ prefix: "vf-folders-" }));
  project = join(root, "project");
  other = join(root, "other");
  await write(join(other, "note.txt"), NOTE);
  await write(join(other, "note.js"), `export default "${NOTE}";`);
  await write(join(other, "note.ts"), `export default "${NOTE}" as string;`);
  await write(join(project, "text", "own.txt"), "own text");
  await symlink(join(other, "note.txt"), join(project, "linked.txt"));
});

afterAll(async () => {
  await bundler.stop();
  await swc.stop();
  await bundlerApi.stop();
  await rm(root, { recursive: true, force: true });
});

describe("folders that a build reads", () => {
  const imports: Record<string, () => string> = {
    "a computed import": () => `export default ${computedImport(project)};`,
    "a computed require": () => "export default () => require(`../other/${globalThis.name}.txt`);",
    "a relative import": () => `import note from "../other/note.js"; export default note;`,
    "an absolute import": () =>
      `import note from ${JSON.stringify(join(other, "note.txt"))}; export default note;`,
    "a link": () => `import note from "./linked.txt"; export default note;`,
  };
  for (const [name, source] of Object.entries(imports)) {
    it(`does not follow ${name} to a folder that is not named`, async () => {
      const stdin = { contents: source(), resolveDir: project, sourcefile: "entry.js" };
      for (const readableFolders of [undefined, [], [project]]) {
        const text = await outcome(() => bundle({ stdin, readableFolders }));
        assert(text.includes(REFUSED), text);
        assert(!text.includes(NOTE), text);
      }
      const text = await outcome(() => bundle({ stdin, readableFolders: [project, other] }));
      assert(text.includes(NOTE), text);
    });
  }

  it("reads files of every type in a named folder", async () => {
    const files = { "a.json": `{"value":"json"}`, "b.css": "a{color:red}", "c.wasm": "\0asm" };
    const folder = join(project, "assets");
    for (const [name, contents] of Object.entries(files)) await write(join(folder, name), contents);
    const text = await bundle({
      stdin: {
        contents: `import a from "./a.json"; import "./b.css"; import c from "./c.wasm";
          import d from "../text/own.txt";
          export default [a, c, d, () => import(\`../text/\${globalThis.name}.txt\`)];`,
        resolveDir: folder,
      },
      loader: { ".wasm": "binary" },
      outdir: join(root, "out"),
      readableFolders: [project],
    });
    for (const part of ["json", "color: red", "AGFzbQ==", "own text"]) {
      assert(text.includes(part), text);
    }
  });

  it("never reads from the root of the disk or the folder for temporary files", async () => {
    for (const readableFolders of [["/"], [tmpdir()], ["/tmp"]]) {
      const options = { entryPoints: [join(other, "note.js")], readableFolders };
      const error = await outcome(() => bundle(options));
      assert(error.includes(REFUSED), error);
    }
  });

  it("applies to incremental builds and to a single named file", async () => {
    const entry = join(other, "note.js");
    const options: BundleOptions = {
      entryPoints: [entry],
      bundle: true,
      write: false,
      logLevel: "silent",
    };
    const refused = await bundler.context(options);
    const error = await outcome(() => refused.rebuild());
    assert(error.includes(REFUSED), error);
    await refused.dispose();

    const context = await bundler.context({ ...options, readableFolders: [entry] });
    const { outputFiles } = await context.rebuild();
    assert(outputFiles[0]!.text.includes(NOTE));
    await context.dispose();
  });

  it("applies to TypeScript files that another compiler prepares", async () => {
    const options = {
      entryPoints: [join(other, "note.ts")],
      typescriptDecoratorOptions: { experimentalDecorators: true, emitDecoratorMetadata: false },
    };
    const error = await outcome(() => bundle(options, swc));
    assert(error.includes(REFUSED), error);
    assert((await bundle({ ...options, readableFolders: [other] }, swc)).includes(NOTE));
  });
});

describe("source maps that a build reads", () => {
  const map = (source: string, more = {}) =>
    JSON.stringify({ version: 3, sources: [source], names: [], mappings: "AAAA", ...more });
  const embedded = (text: string) => `data:application/json;base64,${btoa(text)}`;

  const references: Record<string, () => string> = {
    "a map in another folder": () => "../other/note.map",
    "an encoded address": () => "..%2Fother%2Fnote.map",
    "a source in another folder": () => embedded(map("../other/note.txt")),
    "a source below a root": () => embedded(map("note.txt", { sourceRoot: "../other" })),
    "a source of a section": () =>
      embedded(JSON.stringify({
        version: 3,
        sections: [{ offset: { line: 0, column: 0 }, map: JSON.parse(map("../other/note.txt")) }],
      })),
  };
  for (const [name, reference] of Object.entries(references)) {
    it(`leaves out ${name}`, async () => {
      await write(join(other, "note.map"), map("note.txt"));
      const contents = `export const value = 1;\n//# sourceMappingURL=${reference()}\n`;
      const file = await write(join(project, "mapped.js"), contents);
      const stdin = { contents, resolveDir: project, sourcefile: "entry.js" };
      for (const source of [{ entryPoints: [file] }, { stdin }]) {
        const options = { ...source, sourcemap: "inline", readableFolders: [project] } as const;
        const text = await outcome(() => bundle(options));
        assert(text.includes("value = 1"), text);
        assert(!text.includes(NOTE), text);
      }
    });
  }

  it("keeps maps and sources of the named folder", async () => {
    await write(join(project, "own.map"), map("text/own.txt"));
    const file = await write(
      join(project, "own.js"),
      "export const value = 1;\n//# sourceMappingURL=own.map\n",
    );
    const options: BundleOptions = {
      entryPoints: [file],
      sourcemap: "inline",
      readableFolders: [project],
    };
    const text = await outcome(() => bundle(options));
    assert(text.includes("own text"), text);
  });

  it("keeps text in the code that looks like a reference", async () => {
    const line =
      "export default (map) => `//# sourceMappingURL=data:application/json;base64,${map}`;";
    const text = await bundle({ stdin: { contents: line }, sourcemap: "inline" });
    assert(text.includes("sourceMappingURL=data:application/json;base64,${map}"), text);
  });
});

describe("builds of project code", () => {
  /** An adapter that has the files of a project whose folder on this computer is empty. */
  function projectElsewhere(files: Record<string, string>) {
    const adapter = createMockAdapter();
    for (const [path, contents] of Object.entries(files)) adapter.fs.files.set(path, contents);
    return adapter;
  }

  it("keeps a package to its own modules", async () => {
    const text = `const name = globalThis.name; export default ${computedImport(process.cwd())};`;
    const source = createEsmShDependencySource({
      fetch: () => Promise.resolve({ status: 200, buildPath: null, text }),
    });
    const request = { name: "left-pad", version: "1.3.0", subpath: "", query: "" };
    const result = await outcome(() => source.build(request));
    assert(result.includes(REFUSED), result);
    assert(!result.includes(NOTE), result);
  });

  it("keeps packages of a release to their own modules", async () => {
    const path = `${relative(process.cwd(), other)}/`.replaceAll("\\", "/");
    const code = {
      entry:
        `import "./second"; export const load = () => require(\`${path}\${globalThis.name}.txt\`);`,
      second: `import "./entry"; export const second = 1;`,
    };
    const modules = new Map(
      Object.entries(code).map(([id, text]) => [
        id,
        { id, code: text, contentType: "text/javascript" as const },
      ]),
    );
    const result = await outcome(async () => {
      const { assets } = await materializeDependencyArtifactGraph({
        modules,
        rootId: "entry",
        maxAssetBytes: 1_000_000,
        resolveImport: (specifier) => ({ kind: "module", moduleId: specifier.slice(2) }),
      });
      return assets.map((asset) => new TextDecoder().decode(asset.bytes)).join("\n");
    });
    assert(!result.includes(NOTE), result);
  });

  it("keeps a script page to its project", async () => {
    const folder = join(project, "pages");
    await mkdir(folder, { recursive: true });
    const path = join(folder, "page.ts");
    const adapter = projectElsewhere({
      [path]: `globalThis.name = "note"; const load = ${computedImport(folder)};
        export default async () => "<p>" + (await load()).default + "</p>";`,
    });
    const result = await outcome(() =>
      handleScriptPage({ entity: { path, frontmatter: {} } } as never, "page", {
        mode: "production",
        projectDir: project,
        adapter,
        config: {},
      } as never)
    );
    assert(result.includes(REFUSED), result);
    assert(!result.includes(NOTE), result);
  });

  it("keeps middleware to its project", async () => {
    const folder = join(project, "served");
    await mkdir(folder, { recursive: true });
    const adapter = projectElsewhere({
      [join(folder, "middleware.ts")]: `const load = ${computedImport(folder)};
        export default async (_c, next) => { await load(); return next(); };`,
    });
    Object.assign(adapter.fs, {
      isVeryfrontAdapter: () => true,
      isMultiProjectMode: () => true,
      getUnderlyingAdapter: () => adapter.fs,
      getAdapterType: () => "MultiProjectFSAdapter",
    });
    await assertRejects(
      () =>
        loadMiddlewareFile(folder, adapter, {
          throwOnError: true,
          allowHostProjectCodeExecution: true,
        }),
      Error,
      REFUSED,
    );
  });

  it("keeps an agent or a tool to its project", async () => {
    const folder = join(project, "tools");
    await mkdir(folder, { recursive: true });
    const source = (from: string) => `export const load = ${from};\nexport default {};`;
    const file = join(folder, "elsewhere.ts");
    const context = { platform: "deno", baseDir: project, allowHostProjectCodeExecution: true };
    const adapter = projectElsewhere({ [file]: source(computedImport(folder)) });
    const result = await outcome(() =>
      importModule(`file://${file}`, { ...context, fsAdapter: adapter.fs } as never)
    );
    assert(result.includes(REFUSED), result);
    assert(!result.includes(NOTE), result);

    // A project on this computer still reads its own files.
    const own = await write(
      join(folder, "own.ts"),
      source("() => import(`../text/${globalThis.name}.txt`)"),
    );
    await importModule(`file://${own}`, context as never);
  });

  it("keeps a static build to its project", async () => {
    const outDir = join(root, "chunks");
    const split = async (contents: string) => {
      const file = await write(join(project, "app", "page.tsx"), contents);
      const { entries } = await createCodeSplitter({
        projectDir: project,
        outDir,
        mode: "production",
        routes: [{ path: "/", file, name: "index" }],
        external: [],
      } as never).split();
      return entries.size;
    };
    const page = "export default () => null;";
    const load = computedImport(join(project, "app"));
    const error = await outcome(() => split(`export const load = ${load}; ${page}`));
    assert(error.includes(REFUSED), error);
    assert(!error.includes(NOTE), error);
    assertEquals(await split(`import text from "../text/own.txt"; console.log(text); ${page}`), 1);
  });

  it("keeps an embedded build to its project", async () => {
    const embedded = join(root, "embedded");
    const run = async (expression: string) => {
      await write(join(embedded, "app", "page.mdx"), `# Page\n\n{String(${expression})}\n`);
      const adapter = createMockAdapter();
      return await outcome(() =>
        buildEmbeddedPreset({
          projectDir: embedded,
          outDir: join(embedded, "out"),
          adapter,
          config: {},
        } as never)
      );
    };
    await write(join(embedded, "text", "own.txt"), "own text");
    const error = await run("require(`../other/${globalThis.name}.txt`)");
    assert(error.includes(REFUSED), error);
    assert(!error.includes(NOTE), error);
    const own = await run("require(`./text/${globalThis.name}.txt`)");
    assert(!own.includes(REFUSED), own);
  });

  it("keeps a bundled script to its project", async () => {
    const path = join(project, "script.ts");
    const content = `export default ${computedImport(project)};`;
    const result = {
      outputs: new Map(),
      dependencies: new Map(),
      assets: new Map(),
      errors: [],
      warnings: [],
    };
    await bundleScript(
      { path, content, type: "script" } as never,
      { projectDir: project, mode: "development" } as never,
      result as never,
      bundlerApi,
      new Map(),
    );
    assertEquals([result.errors.length, result.outputs.size], [1, 0]);
  });
});

describe("folders of a project", () => {
  it("has the workspace, the installed packages and the packages they link to", async () => {
    const workspace = join(root, "workspace");
    const app = join(workspace, "apps", "web");
    await write(join(workspace, "package.json"), `{"workspaces":["apps/*"]}`);
    await write(join(app, "package.json"), "{}");
    const linked = join(root, "linked");
    await write(join(linked, "package.json"), "{}");
    const nested = join(root, "nested");
    await write(join(nested, "package.json"), "{}");
    await mkdir(join(app, "node_modules", "@scope"), { recursive: true });
    await mkdir(join(linked, "node_modules"), { recursive: true });
    await symlink(linked, join(app, "node_modules", "@scope", "linked"));
    await symlink(nested, join(linked, "node_modules", "nested"));
    await symlink(other, join(app, "node_modules", "no-package"));

    const folders = await projectFolders(app);
    for (const folder of [app, workspace, linked, nested]) assert(folders.includes(folder), folder);
    for (const folder of [other, root, "/"]) assert(!folders.includes(folder), folder);
  });

  it("has only the project when nothing is installed", async () => {
    assertEquals(
      (await projectFolders(project)).filter((folder) => !folder.endsWith("node_modules")),
      [project],
    );
  });
});
