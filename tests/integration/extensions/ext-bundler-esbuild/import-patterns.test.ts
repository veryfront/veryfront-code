/**
 * Imports that are only known when they run find files in the folders that the caller named.
 *
 * @module tests/integration/extensions/ext-bundler-esbuild/import-patterns.test
 */

import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { afterAll, beforeAll, describe, it } from "#veryfront/testing/bdd.ts";
import { makeTempDir } from "#veryfront/testing/deno-compat.ts";
import type { BundleOptions, OnLoadResult } from "veryfront/extensions/bundler";
import { chmod, mkdir, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import process from "node:process";

import { EsbuildBundler } from "../../../../extensions/ext-bundler-esbuild/src/esbuild-bundler.ts";
import { ImportPatterns } from "../../../../extensions/ext-bundler-esbuild/src/import-patterns.ts";

const bundler = new EsbuildBundler();
let root = "";
let project = "";

interface Outcome {
  code: string;
  errors: string[];
  warnings: string[];
  /** The files that the bundler asked for. */
  asked: string[];
  /** Everything a caller can see. */
  all: string;
}

/** Build a source from the options, or as a file that a plugin loads. */
async function run(
  contents: string,
  { from = project, by = "options", ...options }: BundleOptions & {
    from?: string;
    by?: "options" | "plugin" | "plugin without a folder" | "plugin with own paths";
  } = {},
): Promise<Outcome> {
  const asked: string[] = [];
  const isOwn = by === "plugin with own paths";
  const namespace = isOwn ? "own" : "file";
  const resolveDir = by === "plugin without a folder" ? undefined : from;
  const main = { contents, loader: "ts", resolveDir } as OnLoadResult;
  const request: BundleOptions = {
    bundle: true,
    write: false,
    format: "esm",
    logLevel: "silent",
    metafile: true,
    ...options,
    ...(by === "options"
      ? { stdin: { contents, loader: "ts", resolveDir: from, sourcefile: "main.ts" } }
      : { entryPoints: ["main"] }),
    plugins: [{
      name: "files",
      setup(it) {
        it.onResolve({ filter: /^main$/ }, () => ({ path: join(from, "main.ts"), namespace }));
        it.onLoad({ filter: /./, namespace: "file" }, ({ path }) => {
          if (path === join(from, "main.ts")) return main;
          asked.push(path.slice(root.length + 1).replaceAll("\\", "/"));
          return { contents: "export const value = 1;" };
        });
        it.onLoad({ filter: /./, namespace: "own" }, () => main);
      },
    }],
  };
  try {
    const { outputFiles, warnings, metafile } = await bundler.bundle(request);
    const code = outputFiles[0]!.text;
    const texts = warnings.map((it) => it.text);
    return {
      code,
      errors: [],
      warnings: texts,
      asked,
      all: JSON.stringify([code, warnings, metafile]),
    };
  } catch (error) {
    const { errors = [] } = error as { errors?: { text: string }[] };
    const all = `${error} ${JSON.stringify(errors)}`;
    return { code: "", errors: errors.map((it) => it.text), warnings: [], asked, all };
  }
}

/** Build a source, and check that nothing names the folder that the bundler starts in. */
async function build(contents: string, options?: Parameters<typeof run>[1]): Promise<Outcome> {
  const result = await run(contents, options);
  assert(!/vf-imports-|veryfront-no-folder/.test(result.all), result.all);
  return result;
}

beforeAll(async () => {
  root = await realpath(await makeTempDir({ prefix: "vf-patterns-" }));
  project = join(root, "project");
  for (const path of ["project/lib/one.js", "project/two.js", "other/three.js", "four.js"]) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), "export const value = 1;");
  }
});

afterAll(async () => {
  await bundler.stop();
  await rm(root, { recursive: true, force: true });
});

const WAYS = ["options", "plugin", "plugin without a folder", "plugin with own paths"] as const;

describe("imports that are only known when they run", () => {
  for (const by of WAYS) {
    it(`find no files for a build without folders: ${by}`, async () => {
      const cases = {
        "import(`./lib/${name}.js`)": 'import("./lib/**/*.js")',
        'import("./lib/" + name)': 'import("./lib/**/*")',
        "require(`../other/${name}.js`)": 'require("../other/**/*.js")',
        "import((name ? `../other/${name}` : name))": 'import("../other/**/*")',
        "import(`./lib/../../other/${name}.js`)": 'import("./lib/../../other/**/*.js")',
      };
      for (const [call, reported] of Object.entries(cases)) {
        const result = await build(`declare const name: string; export const it = () => ${call};`, {
          by,
        });
        assertEquals(result.errors, [`Could not resolve ${reported}`], call);
        assertEquals(result.asked, []);
      }
    });

    it(`have nothing to load when they name no folder: ${by}`, async () => {
      for (const call of ["import(`./${name}.js`)", 'require("../" + name)']) {
        const source = `declare const name: string; export const it = () => ${call};`;
        const result = await build(source, { by });
        assertEquals(result.errors, []);
        assertEquals(result.asked, []);
        assertEquals(result.warnings.length, 1);
        assertStringIncludes(result.warnings[0]!, "did not match any files");
        assertStringIncludes(result.code, "Module not found in bundle");
      }
    });
  }

  it("give the same answer whether a folder exists or not", async () => {
    for (const path of ["./lib/${name}.js", "./none/${name}.js"]) {
      const { errors } = await build(`export const it = (name) => import(\`${path}\`);`);
      assertEquals(errors, [`Could not resolve import("${path.replace("${name}", "**/*")}")`]);
    }
  });

  it("find the files of a project on this computer", async () => {
    const source =
      "export const it = (name) => [import(`./lib/${name}.js`), import(`../${name}-x`)];";
    for (const options of [{ readableFolders: [project] }, { hasLocalFiles: true }]) {
      const { asked, errors } = await build(source, options);
      assertEquals(errors, []);
      assertEquals(asked, ["project/lib/one.js"]);
    }
    const none = await build(source, { readableFolders: [project], hasLocalFiles: false });
    assertEquals(none.asked, []);
    assertEquals(none.errors, ['Could not resolve import("./lib/**/*.js")']);
  });

  it("report the line as it was written", async () => {
    const line = "  const text = 'é'; return [import(`./lib/${name}.js`), import(`./b/${name}`)];";
    const request = `export const it = (name) => {\r\n${line}\n};`;
    const error = await bundler.bundle({
      bundle: true,
      write: false,
      logLevel: "silent",
      stdin: { contents: request, loader: "js", resolveDir: project, sourcefile: "main.js" },
    }).then(() => null, (reason) => reason);
    const places = (error?.errors ?? []).map(
      ({ location }: { location: { line: number; column: number; lineText: string } }) => location,
    );
    assertEquals(places.length, 2);
    for (const place of places) {
      assertEquals(place.line, 2);
      assertEquals(place.lineText, line);
    }
    const bytes = new TextEncoder().encode(line);
    const texts = places.map((place: { column: number; length: number }) =>
      new TextDecoder().decode(bytes.subarray(place.column, place.column + place.length))
    );
    assertEquals(texts, ["`./lib/${name}.js`", "`./b/${name}`"]);
    assert(!String(error).includes("vf-imports-"));
  });

  it("keep other imports as they are", async () => {
    const source = [
      'import { value } from "./lib/one.js";',
      'const folder = "./lib/";',
      "export const all = (name) => [",
      "  value, import(name), import(folder + name), import(`pkg/${name}`), import(`./two.js`),",
      "  new URL(`./lib/${name}`, import.meta.url), import(/* `./lib/${name}` */ 'pkg'),",
      '  "import(`./lib/${name}`)",',
      "];",
    ].join("\n");
    const { errors, warnings, asked, code } = await build(source, { external: ["pkg"] });
    assertEquals(errors, []);
    assertEquals(warnings, []);
    assertEquals(asked.toSorted(), ["project/lib/one.js", "project/two.js"]);
    assertStringIncludes(code, "import(folder + name)");
  });

  it("find no files in unusual forms", async () => {
    const forms = [
      '(require)("../other/" + name)',
      'r\\u0065quire("../other/" + name)',
      'require!("../other/" + name)',
      '(require as any)("../other/" + name)',
      'require<string>("../other/" + name)',
      'import/**/("../other/" + name)',
      'import(/* "x" */ name ? "../other/" + name : `../other/${name}.js`)',
      'import.defer("../other/" + name)',
      "import.source(`../other/${name}`)",
      "LOAD(`../other/${name}`)",
    ];
    for (const form of forms) {
      for (const by of WAYS) {
        const source = `declare const name: string; export const it = () => ${form};`;
        const { asked, errors } = await build(source, { by, define: { LOAD: "require" } });
        assertEquals(asked, [], form);
        assert(errors.length > 0, form);
        assert(errors.every((it) => it.includes('("../other/**/*')), `${form}: ${errors}`);
      }
    }
  });

  it("find no files in a script that is part of an address", async () => {
    const ends = ["", `;"${"x".repeat(100_000)}"`];
    const scripts = ["./", "../", "./lib/"].flatMap((path) =>
      ends.map((end) => ({
        path,
        code: `export const it = (name) => import(\`${path}\${name}.js\`)${end}`,
      }))
    );
    const cases = scripts.flatMap(({ path, code }) =>
      [
        `data:text/javascript,${encodeURIComponent(code)}`,
        `data:text/javascript;base64,${btoa(code)}`,
      ].flatMap((address) => [
        { path, address, sourcemap: false as const },
        { path, address, sourcemap: "inline" as const },
      ])
    );
    assertEquals(cases.length, 24);
    for (const { path, address, sourcemap } of cases) {
      const source = `export * from ${JSON.stringify(address)};`;
      const { asked, code: built, errors } = await build(source, { sourcemap });
      const isNamed = path === "./lib/";
      assertEquals(asked, []);
      assertEquals(errors, isNamed ? ['Could not resolve import("./lib/**/*.js")'] : []);
      assertEquals(built.includes("Module not found in bundle"), !isNamed);
    }
  });

  it("can be in a very long address", async () => {
    const code = `export const it = (name) => import(\`./\${name}.js\`);"${"x".repeat(1_000_000)}"`;
    const source = `export * from "data:text/javascript;base64,${btoa(code)}";`;
    for (const sourcemap of [false, "inline"] as const) {
      const { code: built, errors } = await build(source, { sourcemap });
      assertEquals(errors, []);
      assertStringIncludes(built, "Module not found in bundle");
    }
  });

  it("find no files for a source without a folder", async () => {
    for (const [path, count] of [["../other/", 1], ["./", 0], ["../../../../../../", 0]] as const) {
      const failure = await bundler.bundle({
        bundle: true,
        write: false,
        logLevel: "silent",
        stdin: { contents: `export const it = (name) => import("${path}" + name);`, loader: "js" },
      }).then(() => null, (error) => error);
      assertEquals(failure?.errors.length ?? 0, count);
    }
  });

  it("find no files in a script with mistakes", async () => {
    const load = 'export const it = (name) => import("../../../../../../../../" + name);';
    const mistakes = {
      "let a; let a;": 'The symbol "a" has already been declared',
      "class A { constructor(@D() a: string) {} }": "Parameter decorators only work",
      "let a = ;": 'Unexpected ";"',
    };
    for (const [mistake, reported] of Object.entries(mistakes)) {
      for (const by of WAYS) {
        const { asked, errors } = await build(`${load}\n${mistake}`, { by });
        assertEquals(asked, []);
        assert(errors.length > 0 && errors.every((it) => it.includes(reported)), `${errors}`);
      }
    }
  });

  it("find no files in a script with a mark at its start", async () => {
    const { errors } = await build('\ufeffexport const it = (name) => import("../other/" + name);');
    assertEquals(errors, ['Could not resolve import("../other/**/*")']);
  });

  it("find no files through constants and long paths", async () => {
    const up = "../".repeat(40);
    const sources = [
      `export const it = (name) => import("${up}" + name);`,
      `export const it = (name) => import("." + "./" + ".." + "/other/" + name);`,
      "export const it = (name) => import(`\\x2e\\u002e/other/${name}`);",
      `const enum E { a = "../../../", b = a + a + a, c = b + b + b }
       export const it = (name) => import(E.c + name);`,
    ];
    for (const source of sources) {
      for (const minify of [false, true]) {
        const { asked, code } = await build(source, { minify, by: "plugin" });
        assertEquals(asked, []);
        assert(!code.includes("value"));
      }
    }
    const defined = await build("export const it = (name) => import(UP + name);", {
      define: { UP: JSON.stringify("../other/") },
    });
    assertEquals(defined.asked, []);
    assertEquals(defined.errors, ['Could not resolve import("../other/**/*")']);
  });

  it("can be in a script more than once", async () => {
    const load = (path: string) => `(name) => import(\`${path}\${name}.js\`)`;
    const many = Array.from({ length: 1500 }, (_, index) => load(`./part${index}-`));
    for (const by of WAYS) {
      const twice = `export const a = ${load("./")}; export const b = ${load("./")};`;
      const result = await build(twice, { by });
      assertEquals([result.errors, result.warnings.length], [[], 1]);
      const mixed = await build(
        `export const it = [${load("../../x/")}, ${load("../other/")}, ${load("./")}];`,
        { by },
      );
      assertEquals(mixed.errors, [
        'Could not resolve import("../../x/**/*.js")',
        'Could not resolve import("../other/**/*.js")',
      ]);
    }
    assertEquals((await build(`export const it = [${many}];`)).errors, []);
  });

  it("leave the other imports of a script to its own folder", async () => {
    const source = `import { value } from "./lib/one.js"; import "own";
      let other; try { other = require("missing"); } catch {}
      export const it = (name) => [value, other, import(\`./\${name}.js\`)];`;
    const asked: string[] = [];
    const { outputFiles, warnings, metafile } = await bundler.bundle({
      bundle: true,
      write: false,
      metafile: true,
      logLevel: "silent",
      absWorkingDir: project,
      entryPoints: ["main"],
      plugins: [{
        name: "files",
        setup(it) {
          it.onResolve({ filter: /./ }, ({ path, resolveDir, importer }) => {
            asked.push(`${path} ${resolveDir} ${importer}`);
            return path === "main" || path === "own" ? { path: join(project, path) } : undefined;
          });
          it.onLoad({ filter: /./ }, ({ path }) => ({
            contents: path.endsWith("main") ? source : "export const value = 1;",
          }));
        },
      }],
    });
    const main = join(project, "main");
    assertEquals(asked.filter((it) => !it.startsWith("main ")).sort(), [
      `./lib/one.js ${project} ${main}`,
      `missing ${project} ${main}`,
      `own ${project} ${main}`,
    ]);
    assertEquals(warnings.length, 1);
    assertEquals(Object.keys(metafile!.inputs).sort(), [
      "lib/one.js",
      "main",
      "own",
    ]);
    assert(!outputFiles[0]!.text.includes("vf-imports-"));
  });

  it("find no packages where the bundler starts", async () => {
    const temporary = join(root, "shared");
    await mkdir(join(temporary, "node_modules", "stray"), { recursive: true });
    await writeFile(join(temporary, "node_modules", "stray", "index.js"), "export default 1;");
    const previous = process.env.TMPDIR;
    process.env.TMPDIR = temporary;
    const load = "export const it = (name) => import(`./${name}.js`);";
    try {
      for (const by of WAYS) {
        const missing = await build(`import "stray"; ${load}`, { by });
        assertEquals([missing.errors, missing.asked], [['Could not resolve "stray"'], []]);
        const handled = await build(`try { require("stray"); } catch {} ${load}`, { by });
        assertEquals([handled.errors, handled.asked], [[], []]);
        assertStringIncludes(handled.code, 'require("stray")');
      }
    } finally {
      if (previous === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previous;
    }
  });

  it("leave out no other import that is missing", async () => {
    const load = "export const it = (name) => import(`./${name}.js`);";
    for (const by of WAYS) {
      for (
        const path of ["./gone.js", "gone", './go"ne.js', "./go\\ne.js", "./go\nne.js", "./gö.js"]
      ) {
        const name = JSON.stringify(path);
        for (const call of [`require(${name})`, `import(${name})`]) {
          const { errors } = await build(`export const own = () => ${call}; ${load}`, { by });
          assertEquals(errors, [`Could not resolve ${name}`], `${by}: ${call}`);
          const handled = await build(
            call.startsWith("import")
              ? `export const own = () => ${call}.catch(() => null); ${load}`
              : `try { ${call}; } catch {} ${load}`,
            { by },
          );
          assertEquals(handled.errors, [], `${by}: ${call}`);
        }
      }
    }
  });

  it("leave out no missing import with an unusual name", async () => {
    const load = "export const it = (name) => import(`./${name}.js`);";
    for (const character of ["\x01", "\x07", "\v", "\x7f", "\u2028", "\u{e0001}", "\\x01", "\\a"]) {
      const path = JSON.stringify(`./a${character}b.js`);
      const call = `require(${path})`;
      const { errors } = await build(`export const own = () => ${call}; ${load}`);
      assertEquals(errors.length, 1, JSON.stringify(character));
      assertStringIncludes(errors[0]!, "Could not resolve");
      const handled = await build(`try { ${call}; } catch {} ${load}`);
      assertEquals(handled.errors, [], JSON.stringify(character));
    }
  });

  it("report the errors of other plugins", async () => {
    const failure = await bundler.bundle({
      bundle: true,
      write: false,
      logLevel: "silent",
      stdin: {
        contents: `try { require("own"); } catch {}
          export const it = (name) => import(\`./\${name}.js\`);`,
        resolveDir: project,
      },
      plugins: [{
        name: "strict",
        setup(it) {
          it.onResolve({ filter: /^own$/ }, () => ({ errors: [{ text: "Not allowed here" }] }));
        },
      }],
    }).then(() => null, (error) => error);
    assertEquals(
      failure?.errors.map((it: { text: string; pluginName: string }) => [it.text, it.pluginName]),
      [["Not allowed here", "strict"]],
    );
  });

  it("keep files with the same path apart", async () => {
    const load = "export const it = (name) => import(`./${name}.js`);";
    const contents: Record<string, string> = {
      strict: `export const own = () => require("gone"); ${load}`,
      careful: `try { require("gone"); } catch {} ${load}`,
    };
    for (const first of ["strict", "careful"]) {
      const { promise: isOtherRead, resolve: otherRead } = Promise.withResolvers<void>();
      const failure = await bundler.bundle({
        bundle: true,
        write: false,
        logLevel: "silent",
        stdin: { contents: 'import "strict"; import "careful";' },
        plugins: [{
          name: "files",
          setup(it) {
            it.onResolve({ filter: /^(strict|careful)$/ }, ({ path }) => ({
              path: "/same.js",
              namespace: path,
            }));
            // The first file goes on when the bundler has read the other one.
            it.onResolve({ filter: /^wait$/ }, async ({ path }) => {
              await isOtherRead;
              return { path, external: true };
            });
            it.onResolve({ filter: /^go$/ }, ({ path }) => {
              otherRead();
              return { path, external: true };
            });
            it.onLoad({ filter: /./ }, ({ namespace }) => ({
              contents: `import "${namespace === first ? "wait" : "go"}"; ${contents[namespace]}`,
              resolveDir: project,
            }));
          },
        }],
      }).then(() => null, (error) => error);
      assertEquals(
        failure?.errors.map((it: { text: string }) => it.text),
        ['Could not resolve "gone"'],
        first,
      );
    }
  });

  it("keep the ways to import the same name apart", async () => {
    const load = "export const it = (name) => import(`./${name}.js`);";
    const contents = `try { require("own"); } catch {}
      export const own = () => import("own"); ${load}`;
    for (const found of ["dynamic-import", "require-call"]) {
      const result = await bundler.bundle({
        bundle: true,
        write: false,
        format: "esm",
        logLevel: "silent",
        stdin: { contents, resolveDir: project },
        plugins: [{
          name: "one way",
          setup(it) {
            it.onResolve(
              { filter: /^own$/ },
              ({ kind, path }) => kind === found ? { path, external: true } : null,
            );
          },
        }],
      }).then(() => [], (error) => error.errors.map((it: { text: string }) => it.text));
      assertEquals(result, found === "dynamic-import" ? [] : ['Could not resolve "own"']);
    }
  });

  it("find no files for any name of a script", async () => {
    const contents = "export const it = (name) => import(`../other/${name}.js`);";
    for (
      const [name, loader, loaders] of [
        ["main.data.txt", "default", { ".data.txt": "js" }],
        ["main.worker.js", "default", { ".worker.js": "js", ".js": "text" }],
        ["main.js", "", {}],
        ["main", "default", {}],
        ["main", "default", { "": "ts" }],
      ] as const
    ) {
      const failure = await bundler.bundle({
        bundle: true,
        write: false,
        logLevel: "silent",
        loader: loaders as BundleOptions["loader"],
        stdin: { contents, loader: loader as "js", resolveDir: project, sourcefile: name },
      }).then(() => null, (error) => error);
      assertEquals(
        failure?.errors.map((it: { text: string }) => it.text),
        ['Could not resolve import("../other/**/*.js")'],
      );
      assertEquals(failure.errors[0].location.file.split("/").pop(), name);
    }
  });

  it("keep the notes of a message", async () => {
    const line = "const a = 1; a = 2; export const it = (name) => import('./' + name);";
    const { warnings, errors } = await bundler.bundle({
      bundle: true,
      write: false,
      logLevel: "silent",
      stdin: { contents: line, resolveDir: project, sourcefile: "main.js" },
    }).catch((error) => error);
    const messages = [...errors, ...warnings];
    const notes = messages.flatMap((it) => it.notes ?? []).filter((it) => it.location);
    assertEquals(notes.map((it) => [it.location.lineText, it.location.column]), [[line, 6]]);
    assert(!JSON.stringify(messages).includes("vf-imports-"));
  });

  it("leave no folders behind", async () => {
    const temporary = join(root, "temporary");
    await mkdir(temporary);
    const previous = process.env.TMPDIR;
    process.env.TMPDIR = temporary;
    try {
      const start = await run("export const it = (name) => import(`./${name}.js`);");
      assertStringIncludes(start.code, "Module not found in bundle");
      await run("export const it = (name) => import(`./lib/${name}.js`);");
      assertEquals(await readdir(temporary), []);
    } finally {
      if (previous === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previous;
    }
  });

  it("keep the result of a build when a folder cannot be removed", async () => {
    const temporary = join(root, "locked");
    await mkdir(temporary);
    const previous = process.env.TMPDIR;
    process.env.TMPDIR = temporary;
    try {
      const { outputFiles } = await bundler.bundle({
        bundle: true,
        write: false,
        format: "esm",
        logLevel: "silent",
        stdin: {
          contents: 'import "lock"; export const it = (name) => import(`./${name}.js`);',
          resolveDir: project,
        },
        plugins: [{
          name: "lock",
          setup(it) {
            it.onResolve({ filter: /^lock$/ }, async ({ path }) => {
              await chmod(temporary, 0o500);
              return { path, external: true };
            });
          },
        }],
      });
      assertStringIncludes(outputFiles[0]!.text, "Module not found in bundle");
      // The administrator of a computer can remove it all the same.
      if (process.getuid?.() !== 0) assertEquals((await readdir(temporary)).length, 1);
    } finally {
      await chmod(temporary, 0o700);
      if (previous === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previous;
    }
  });

  it("are not looked for after a build was cancelled", async () => {
    const contents = "export const it = (name) => import(`./${name}.js`);";
    const check = async (isCancelled: boolean) => {
      const stop = new AbortController();
      const patterns = new ImportPatterns({ bundle: true, signal: stop.signal }, () => {
        builds++;
        if (isCancelled) stop.abort(new Error("cancelled"));
        return Promise.resolve({ outputFiles: [{ text: "" }] });
      }, false);
      let builds = 0;
      const result = await patterns.ofPlugin({ contents }, { path: "main", namespace: "own" })
        .then(() => "done", (error) => error.message);
      await patterns.dispose();
      return [result, builds];
    };
    assertEquals(await check(false), ["done", 2]);
    assertEquals(await check(true), ["cancelled", 1]);
  });

  it("stop the first check when the build is cancelled", async () => {
    const stop = new AbortController();
    const { signal } = stop;
    const listen = signal.addEventListener.bind(signal) as (...args: unknown[]) => void;
    signal.addEventListener = (...args: unknown[]) => {
      listen(...args);
      stop.abort(new Error("cancelled"));
    };
    let isStarted = false;
    const result = await bundler.bundle({
      bundle: true,
      write: false,
      logLevel: "silent",
      signal,
      stdin: { contents: "export const it = (name) => import(`./${name}.js`);" },
      plugins: [{
        name: "start",
        setup() {
          isStarted = true;
        },
      }],
    }).then(() => "done", (error) => error.message);
    assertEquals([result, isStarted], ["cancelled", false]);
  });

  it("work in incremental builds", async () => {
    const context = await bundler.context!({
      bundle: true,
      write: false,
      logLevel: "silent",
      stdin: {
        contents: "export const it = (name) => import(`./${name}.js`);",
        loader: "js",
        resolveDir: project,
      },
    });
    try {
      for (let count = 0; count < 2; count++) {
        const { outputFiles } = await context.rebuild();
        assertStringIncludes(outputFiles[0]!.text, "Module not found in bundle");
        assert(!outputFiles[0]!.text.includes("value = 1"));
      }
    } finally {
      await context.dispose();
    }
  });
});
