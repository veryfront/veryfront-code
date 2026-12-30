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
/** The answer for an import that is only known when it runs, without files on this computer. */
const NOT_FOUND = "Could not resolve ";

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

/** An adapter that has the files of a project whose folder on this computer is empty. */
function projectElsewhere(files: Record<string, string>) {
  const adapter = createMockAdapter();
  for (const [path, contents] of Object.entries(files)) adapter.fs.files.set(path, contents);
  return adapter;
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
        const isFound = (readableFolders?.length ?? 0) > 0 || !name.startsWith("a computed");
        assert(text.includes(isFound ? REFUSED : NOT_FOUND), text);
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

  it("does not follow a path that the bundler would change", async () => {
    await write(join(project, "__virtual__", "a", "1", "other", "note.js"), "export default 1;");
    const contents = 'import note from "./__virtual__/a/1/other/note.js"; console.log(note);';
    const text = await outcome(() =>
      bundle({ stdin: { contents, resolveDir: project }, readableFolders: [project] })
    );
    assert(text.includes(REFUSED), text);
    assert(!text.includes(NOTE), text);
  });

  it("applies when a plugin leaves a file to the bundler", async () => {
    const plugins: BundleOptions["plugins"] = [{
      name: "undecided",
      setup(build) {
        build.onLoad({ filter: /\.js$/, namespace: "file" }, () => ({ loader: "js" }));
      },
    }];
    const load = (contents: string) =>
      outcome(() =>
        bundle({ stdin: { contents, resolveDir: project }, readableFolders: [project], plugins })
      );
    const text = await load('import note from "../other/note.js"; console.log(note);');
    assert(text.includes(REFUSED), text);
    assert(!text.includes(NOTE), text);
    await write(join(project, "left.js"), 'export default "own text";');
    assert((await load('export { default } from "./left.js";')).includes("own text"));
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
    "a source in another folder": () => embedded(map("../other/note.txt")),
    "a source below a root": () => embedded(map("note.txt", { sourceRoot: "../other" })),
    "a source of a section": () =>
      embedded(JSON.stringify({
        version: 3,
        sections: [{ offset: { line: 0, column: 0 }, map: JSON.parse(map("../other/note.txt")) }],
      })),
    "an address that ends in another space": () => "../other/note.map\u2028x",
  };
  const contentsWith = (reference: string) =>
    `export const value = 1;\n//# sourceMappingURL=${reference}\n`;
  for (const [name, reference] of Object.entries(references)) {
    it(`leaves out ${name}`, async () => {
      await write(join(other, "note.map"), map("note.txt"));
      const contents = contentsWith(reference());
      const file = await write(join(project, "mapped.js"), contents);
      const plain = await write(join(project, "mapped"), contents);
      const virtual: BundleOptions["plugins"] = [{
        name: "virtual",
        setup(build) {
          build.onResolve({ filter: /^virtual$/ }, () => ({ path: join(project, "virtual.js") }));
          build.onLoad({ filter: /virtual\.js$/ }, () => ({ contents, resolveDir: project }));
        },
      }];
      const builds: BundleOptions[] = [
        { entryPoints: [file] },
        { entryPoints: [plain], outdir: root },
        { stdin: { contents, resolveDir: project, sourcefile: "entry.js" } },
        { entryPoints: ["virtual"], plugins: virtual },
        { stdin: { contents: `import "data:text/javascript,${encodeURIComponent(contents)}";` } },
      ];
      for (const options of builds) {
        const text = await outcome(() =>
          bundle({ ...options, sourcemap: "inline", readableFolders: [project] })
        );
        assert(text.includes("sourceMappingURL=data:"), text);
        assert(!text.includes(NOTE), text);
      }
    });
  }

  it("keeps a map that has all its sources", async () => {
    const reference = embedded(map("../src/own.ts", { sourcesContent: ["own source"] }));
    for (const loader of ["js", "css"] as const) {
      const contents = loader === "js"
        ? `export const value = 1;\n//# sourceMappingURL=${reference}\n`
        : `a { color: red }\n/*# sourceMappingURL=${reference} */\n`;
      const text = await outcome(() =>
        bundle({ stdin: { contents, loader }, outdir: root, sourcemap: "inline" })
      );
      assert(text.includes("own source"), text);
    }
  });

  it("leaves out maps of styles and of very large files", async () => {
    const reference = embedded(map(join(other, "note.txt")));
    const large = `export const large = [${"1,".repeat(80_000)}];\n${contentsWith(reference)}`;
    const files = [
      await write(join(project, "large.js"), large),
      await write(
        join(project, ".css"),
        `a { color: red }\n/*# sourceMappingURL=${reference} */`,
      ),
      await write(
        join(project, "open.css"),
        `a { color: red }\n/*# sourceMappingURL=${reference} */\nb { content: "x\\`,
      ),
      await write(
        join(project, "mapped.css"),
        `a { color: red }\n/*# sourceMappingURL=${reference} */`,
      ),
    ];
    for (const file of files) {
      const text = await outcome(() =>
        bundle({
          entryPoints: [file],
          outdir: root,
          sourcemap: "inline",
          readableFolders: [project],
        })
      );
      assert(text.includes("sourceMappingURL=data:"), text.slice(0, 500));
      assert(!text.includes(NOTE));
    }
  });

  it("keeps the values of styles", async () => {
    const contents = 'a::after { content: "sourceMappingURL=a /*# sourceMappingURL=b"; }';
    const styles = await Promise.all([false, true].map((sourcemap) =>
      bundle({
        stdin: { contents, loader: "css" },
        outdir: root,
        sourcemap: sourcemap && "external",
        minify: true,
      })
    ));
    assert(styles[0]!.includes("sourceMappingURL=b"), styles[0]);
    assert(styles[1]!.includes(styles[0]!.trim()), styles[1]);
  });

  it("keeps only its own map when a style is printed", async () => {
    await write(join(project, "printed.map"), map(join(other, "note.txt")));
    const padding = `/*${"x".repeat(9_000)}*/`;
    for (const parts of ["//**/*/**/# ", "//**/*/**/@ ", "//**/*#/**/ "]) {
      const contents =
        `a { color: red }\n${padding}\nb { --x:${parts}sourceMappingURL=printed.map }`;
      const file = await write(join(project, "printed.css"), contents);
      const builds: BundleOptions[] = [
        { entryPoints: [file] },
        { stdin: { contents, loader: "css", resolveDir: project, sourcefile: "entry.css" } },
      ];
      for (const options of builds) {
        const settings = { outdir: root, sourcemap: "inline", readableFolders: [project] } as const;
        const text = await outcome(() => bundle({ ...options, ...settings }));
        assert(text.includes("sourceMappingURL"), text.slice(0, 500));
        assert(!text.includes(NOTE), parts);
      }
    }
  });

  it("keeps the map of a large style", async () => {
    const contents = `a { color: red }\n/*${"x".repeat(9_000)}*/\nb { color: blue }`;
    const stdin = { contents, loader: "css", sourcefile: "own.css" } as const;
    const text = await outcome(() => bundle({ stdin, outdir: root, sourcemap: "inline" }));
    assert(text.includes("own.css") && text.includes("xxx"), text.slice(0, 500));
  });

  it("keeps the values of a large style without maps", async () => {
    const value = "\\/*# sourceMappingURL=a";
    const contents = `/*${"x".repeat(9_000)}*/\nb { --note: ${value}; }`;
    const text = await bundle({ stdin: { contents, loader: "css" }, outdir: root });
    assert(text.includes("sourceMappingURL=a"), text);
  });

  it("keeps the value of a custom property", async () => {
    const value = "#sourceMappingURL=a @sourceMappingURL=b";
    const contents = `a { --note: ${value}; color: red }`;
    const text = await bundle({
      stdin: { contents, loader: "css" },
      outdir: root,
      sourcemap: "external",
    });
    assert(text.includes(`--note: ${value};`), text);
  });

  it("reports a data address that cannot be decoded", async () => {
    for (const address of ["data:text/javascript,1%zz", "data:text/javascript;base64,!!"]) {
      const contents = `import "${address}";`;
      await assertRejects(() => bundle({ stdin: { contents }, sourcemap: "inline" }));
    }
  });

  it("keeps text in the code that looks like a reference", async () => {
    const line =
      "export default (map) => `//# sourceMappingURL=data:application/json;base64,${map}`;";
    const text = await bundle({ stdin: { contents: line }, sourcemap: "inline" });
    assert(text.includes("sourceMappingURL=data:application/json;base64,${map}"), text);
  });
});

describe("messages of a build", () => {
  const settings = "unquoted {";

  it("quotes no settings file of another folder", async () => {
    const outer = join(root, "outer");
    const inner = join(outer, "inner");
    await write(join(outer, "package.json"), settings);
    const file = await write(join(inner, "entry.js"), 'import "./part.js";');
    await write(join(inner, "part.js"), "export {}");
    const extending = join(root, "extending");
    await write(join(other, "settings"), settings);
    await write(join(extending, "tsconfig.json"), '{ "extends": "../other/settings" }');
    const typed = await write(join(extending, "entry.ts"), "export const a: number = 1;");
    const resolving: BundleOptions["plugins"] = [{
      name: "resolving",
      setup(build) {
        build.onResolve({ filter: /part/, namespace: "file" }, async (args) => {
          if (args.pluginData) return undefined;
          const { resolveDir, importer, kind } = args;
          const options = { resolveDir, importer, kind, pluginData: true };
          const { errors } = await build.resolve!(args.path, options as never) as {
            errors?: unknown;
          };
          return { errors: [{ text: JSON.stringify(errors) }] } as never;
        });
      },
    }];
    const builds: BundleOptions[] = [
      { entryPoints: [file], readableFolders: [inner] },
      { entryPoints: [file], readableFolders: [inner], plugins: resolving },
      { entryPoints: [typed], readableFolders: [extending] },
      { stdin: { contents: 'import "./part.js";', resolveDir: inner } },
    ];
    for (const options of builds) {
      const text = await outcome(() => bundle(options));
      assert(text.includes("The build cannot use this file"), text);
      assert(!text.includes("unquoted"), text);
    }
  });

  it("quotes no settings file for a very large file", async () => {
    const folder = join(root, "sized", "web");
    await write(join(root, "sized", "tsconfig.json"), settings);
    const code = `export const large: number[] = [${"1,".repeat(80_000)}];`;
    const file = await write(join(folder, "large.ts"), code);
    const build = (readableFolders: string[]) =>
      outcome(() => bundle({ entryPoints: [file], readableFolders }));
    const text = await build([folder]);
    assert(text.includes("The build cannot use this file"), text.slice(0, 500));
    assert(!text.includes("unquoted"), text.slice(0, 500));
    assert((await build([join(root, "sized")])).includes("unquoted"));
  });

  it("keeps the text of a plugin, and not the line it failed at", async () => {
    const lineText = NOTE;
    const failing: BundleOptions["plugins"] = [{
      name: "failing",
      setup(build) {
        build.onLoad({ filter: /own\.txt$/ }, () => ({
          errors: [{ text: "Own message", location: { file: "../other/tool.js", lineText } }],
        } as never));
      },
    }];
    const text = await outcome(() =>
      bundle({ entryPoints: [join(project, "text", "own.txt")], plugins: failing })
    );
    assert(text.includes("Own message"), text);
    assert(!text.includes(NOTE), text);
  });

  it("quotes the files of the build", async () => {
    const own = join(root, "quoted");
    await write(join(own, "package.json"), settings);
    const file = await write(join(own, "entry.js"), 'import "./part.js";');
    await write(join(own, "part.js"), "export const = 1;");
    const text = await outcome(() => bundle({ entryPoints: [file], readableFolders: [own] }));
    assert(text.includes("unquoted"), text);
    const loaded = await outcome(() =>
      bundle({
        entryPoints: ["virtual"],
        plugins: [{
          name: "virtual",
          setup(build) {
            build.onResolve({ filter: /.*/ }, () => ({ path: "page", namespace: "virtual" }));
            build.onLoad({ filter: /.*/, namespace: "virtual" }, () => ({ contents: "let = = 1" }));
          },
        }],
      })
    );
    assert(loaded.includes("let = = 1"), loaded);
  });

  it("quotes the source of an agent or a tool that is not on disk", async () => {
    const file = join(root, "stored", "tools", "broken.ts");
    const adapter = projectElsewhere({ [file]: "export let = = 1;" });
    const text = await outcome(() =>
      importModule(`file://${file}`, {
        platform: "deno",
        baseDir: join(root, "stored"),
        allowHostProjectCodeExecution: true,
        fsAdapter: adapter.fs,
      } as never)
    );
    assert(!text.includes("The build cannot use this file"), text);
    assert(text.includes("Expected identifier"), text);
  });

  it("quotes files whose import has a query", async () => {
    await write(join(project, "wrong.js"), "export let = = 1;");
    for (
      const contents of ['import "./wrong.js?a#b";', 'import "data:text/javascript,let = = 1";']
    ) {
      const text = await outcome(() =>
        bundle({ stdin: { contents, resolveDir: project }, readableFolders: [project] })
      );
      assert(text.includes("= = 1"), text);
    }
  });

  it("reports the files of one import once", async () => {
    const many = join(root, "many");
    for (let index = 0; index < 20; index++) await write(join(many, `${index}.js`), "");
    const error = await assertRejects(() =>
      bundle({
        stdin: {
          contents: "export default (n) => import(`../many/${n}.js`);",
          resolveDir: project,
        },
        readableFolders: [project],
      })
    );
    assertEquals((error as unknown as { errors: unknown[] }).errors.length, 1);
    assert((error as Error).message.startsWith("Build failed with 1 error:"));
  });
});

describe("builds of project code", () => {
  it("keeps a package to its own modules", async () => {
    const text = `const name = globalThis.name; export default ${computedImport(process.cwd())};`;
    const source = createEsmShDependencySource({
      fetch: () => Promise.resolve({ status: 200, buildPath: null, text }),
    });
    const request = { name: "left-pad", version: "1.3.0", subpath: "", query: "" };
    const result = await outcome(() => source.build(request));
    assert(result.includes(NOT_FOUND), result);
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
    assert(result.includes(NOT_FOUND), result);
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
      NOT_FOUND,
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
    assert(result.includes(NOT_FOUND), result);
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

  it("reads a package that a package of the workspace links to", async () => {
    const workspace = join(root, "linking");
    const app = join(workspace, "apps", "web");
    const shared = join(workspace, "packages", "shared");
    const outside = join(root, "outside");
    await write(join(workspace, "package.json"), `{"workspaces":["apps/*","packages/*"]}`);
    await write(join(app, "package.json"), "{}");
    await write(join(shared, "package.json"), `{"name":"shared","main":"index.js"}`);
    await write(join(shared, "index.js"), `export { value } from "outside";`);
    await write(join(outside, "package.json"), `{"name":"outside","main":"index.js"}`);
    await write(join(outside, "index.js"), `export const value = "from outside";`);
    await mkdir(join(app, "node_modules"), { recursive: true });
    await mkdir(join(shared, "node_modules"), { recursive: true });
    await symlink(shared, join(app, "node_modules", "shared"));
    await symlink(outside, join(shared, "node_modules", "outside"));

    const text = await bundle({
      stdin: { contents: `import { value } from "shared"; console.log(value);`, resolveDir: app },
      readableFolders: await projectFolders(app),
    });
    assert(text.includes("from outside"), text);
  });

  it("reads the settings of a workspace with comments", async () => {
    const workspace = join(root, "commented");
    await write(join(workspace, "deno.jsonc"), '{ /* members */ "workspace": ["./web"], }');
    const folder = join(workspace, "web");
    await mkdir(folder, { recursive: true });
    assertEquals(await projectFolders(folder), [folder, workspace]);
  });

  it("has only the project when nothing is installed", async () => {
    assertEquals(
      (await projectFolders(project)).filter((folder) => !folder.endsWith("node_modules")),
      [project],
    );
  });
});
