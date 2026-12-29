/**
 * Very large generated files must compile or fail on their own, without an
 * effect on other work of the same bundler.
 *
 * @module tests/integration/extensions/ext-bundler-esbuild/large-files.test
 */

import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { afterAll, describe, it } from "#veryfront/testing/bdd.ts";
import { makeTempDir } from "#veryfront/testing/deno-compat.ts";
import { isEsbuildSourceDiagnostic } from "#veryfront/transforms/shared/source-diagnostics.ts";
import type { Logger } from "#veryfront/utils/logger/index.ts";
import { runWithRequestContextAsync } from "#veryfront/utils/logger/request-context.ts";
import { Buffer } from "node:buffer";
import type { BundleOptions, BundlerPlugin, TransformOptions } from "veryfront/extensions/bundler";

import {
  __getServiceGenerationForTests,
  __markEsbuildSourceDiagnosticForTests,
  __setAnswerLimitsForTests,
  EsbuildBundler,
} from "../../../../extensions/ext-bundler-esbuild/src/esbuild-bundler.ts";
import { ShortLines } from "../../../../extensions/ext-bundler-esbuild/src/short-lines.ts";
import {
  checkSource,
  needsSourceCheck,
  runCheck,
} from "../../../../extensions/ext-bundler-esbuild/src/source-check.ts";

const bundler = new EsbuildBundler();
const list = (count: number, item: (index: number) => string, separator = "") =>
  Array.from({ length: count }, (_, index) => item(index)).join(separator);
const REQUIRES = list(4_000, (i) => `require("../lib/a${i}");`) + "export default () => null;";
const ERRORS = "let " + list(4_500, () => "a", ",");
const DECLARED = 'The symbol "a" has already been declared';

function files(contents: Record<string, string>): BundlerPlugin {
  return {
    name: "files",
    setup(build) {
      build.onResolve({ filter: /^[^:]*$/ }, ({ path }) => ({ path, namespace: "test" }));
      build.onLoad({ filter: /.*/, namespace: "test" }, ({ path }) => ({
        contents: contents[path] ?? "",
        loader: "default",
      }));
    },
  };
}

function build(contents: Record<string, string>, options: BundleOptions = {}) {
  return bundler.bundle({
    entryPoints: [Object.keys(contents)[0]!],
    bundle: true,
    write: false,
    outdir: "/out",
    logLevel: "silent",
    plugins: [files(contents)],
    ...options,
  });
}

/** Keep another build open while `work` runs, and compile once more after it. */
async function besideOtherWork<T>(work: () => Promise<T>): Promise<PromiseSettledResult<T>> {
  let started = () => {};
  let finish = () => {};
  const isOpen = new Promise<void>((resolve) => started = resolve);
  const isDone = new Promise<void>((resolve) => finish = resolve);
  const other = bundler.bundle({
    entryPoints: ["other"],
    write: false,
    logLevel: "silent",
    plugins: [{
      name: "open",
      setup(build) {
        build.onResolve({ filter: /.*/ }, ({ path }) => ({ path, namespace: "test" }));
        build.onLoad({ filter: /.*/, namespace: "test" }, async () => {
          started();
          await isDone;
          return { contents: "export const other = 1;" };
        });
      },
    }],
  });
  await isOpen;
  const generation = __getServiceGenerationForTests();
  const [result] = await Promise.allSettled([work()]);
  finish();
  assert((await other).outputFiles[0]!.text.includes("other"));
  const { code } = await bundler.transform({
    code: "export const after: number = 1;",
    loader: "ts",
  });
  assert(code.includes("after"));
  assertEquals(__getServiceGenerationForTests(), generation, "the compiler had to restart");
  return result!;
}

/** A check that does not end by itself. */
function slowCheck(signal?: AbortSignal): Promise<string> {
  const command = [Deno.execPath(), "eval", "setTimeout(() => {}, 60_000)"];
  return runCheck({ command, args: [], size: 0, signal });
}

async function errorsOf(work: Promise<unknown>): Promise<string[]> {
  const error = await assertRejects(() => work);
  return (error as unknown as { errors: { text: string }[] }).errors.map(({ text }) => text);
}

// deno-lint-ignore require-await
async function settle<T>(result: PromiseSettledResult<T>): Promise<T> {
  if (result.status === "rejected") throw result.reason;
  return result.value;
}

describe("large generated files", () => {
  afterAll(() => bundler.stop());

  it("compiles a file with many warnings on one line", async () => {
    const work = () => bundler.transform({ code: REQUIRES, loader: "tsx", format: "esm" });
    assert((await settle(await besideOtherWork(work))).code.includes("../lib/a3999"));
  });

  it("reports one error for a file with many errors on one line", async () => {
    const work = () => bundler.transform({ code: ERRORS, loader: "tsx" });
    assertEquals(await errorsOf(settle(await besideOtherWork(work))), [DECLARED]);
  });

  it("reports one error for a file that has errors only with some settings", async () => {
    const code = "export const a = 1;" + "a = 2;".repeat(3_000);
    const refused = 'Cannot assign to "a" because it is a constant';
    for (const settings of [{ minify: true }, { minifySyntax: true, treeShaking: false }]) {
      const work = () => bundler.transform({ code, loader: "tsx", format: "esm", ...settings });
      assertEquals(await errorsOf(settle(await besideOtherWork(work))), [refused]);
    }
    const { code: kept } = await bundler.transform({ code, loader: "tsx", format: "esm" });
    assertEquals(kept.split("a = 2").length, 3_001);
  });

  it("compiles a large file the same with a check and without one", async () => {
    const values = list(3_000, (i) => `export const v${i}=[${i},"a"];log(v${i});`);
    const code = `${values}let x=1;x=2;log(x);export default()=><p>{x}</p>;`;
    const lines = code.replaceAll(";", ";\n");
    assertEquals([needsSourceCheck(code), needsSourceCheck(lines)], [true, false]);
    for (
      const settings of [
        { minify: true },
        { minify: true, treeShaking: true, keepNames: true, target: "es2022" },
        { minify: true, treeShaking: false, pure: ["log"], drop: ["debugger"] },
        { minifySyntax: true, minifyWhitespace: true, mangleProps: /^_/ },
        { format: "iife", globalName: "app", ignoreAnnotations: true },
      ] as Partial<TransformOptions>[]
    ) {
      const compile = async (code: string) =>
        (await bundler.transform({ code, loader: "tsx", format: "esm", ...settings })).code;
      assertEquals(await compile(code), await compile(lines), JSON.stringify(settings));
    }
  });

  const names = list(3_000, (i) => `n${i}`, ",");
  const encoded = Buffer.from(ERRORS).toString("base64");
  for (
    const [name, contents, errors] of [
      ["errors in a script", { "a.js": ERRORS }, [DECLARED]],
      [
        "errors in many scripts",
        { "a.js": 'import "b.js"; import "c.js";', "b.js": ERRORS, "c.js": ERRORS },
        [DECLARED, DECLARED],
      ],
      ["errors in an address", { "a.js": `import "data:text/javascript,${ERRORS}"` }, [DECLARED]],
      [
        "errors in an encoded address",
        { "a.js": `import "data:text/javascript;base64,${encoded}"` },
        [DECLARED],
      ],
      [
        "duplicate names in data",
        {
          "a.js": 'import a from "b.json"; x = a',
          "b.json": `{${list(3_000, () => '"a":1', ",")}}`,
        },
        null,
      ],
      ["comparisons in a script", { "a.js": "x==-0;".repeat(6_000) }, null],
      ["icons in a stylesheet", {
        "a.css": list(
          800,
          (i) => `.a${i}{background:url(data:image/png;base64,${"A".repeat(1_800)})}`,
        ),
      }, null],
      ["calls in a script", { "a.js": `require("b.js");${"x=1;".repeat(200)}`.repeat(800) }, null],
    ] as [string, Record<string, string>, string[] | null][]
  ) {
    it(`builds or refuses a file with many ${name}`, async () => {
      const result = settle(await besideOtherWork(() => build(contents)));
      if (errors) assertEquals(await errorsOf(result), errors);
      else assert((await result).outputFiles.length > 0);
    });
  }

  for (
    const [name, contents] of [
      ["script", {
        "a.js": `import {/*{*/${names}} from "b.js"; x = [${names}]`,
        "b.js": "export {}",
      }],
      ["stylesheet", {
        "a.js": 'import "a.module.css"',
        "a.module.css": `.a{composes:${names.replaceAll(",", " ")} from "b.module.css"}`,
        "b.module.css": "",
      }],
    ] as [string, Record<string, string>][]
  ) {
    it(`reports every missing name that a ${name} imports`, async () => {
      const result = settle(await besideOtherWork(() => build(contents)));
      assertEquals((await errorsOf(result)).length, 3_000);
    });
  }

  it("uses resolved decorator flags in large-source preprocessing and preserves raw settings", async () => {
    const contents =
      "function d(...a: unknown[]) {} class A { field = 1; m(@d x: number) {} } export { A };" +
      "var a;".repeat(4_000);
    assert(needsSourceCheck(contents));
    for (
      const tsconfigRaw of [
        { compilerOptions: { experimentalDecorators: false, useDefineForClassFields: false } },
        '{ /* project settings */ "compilerOptions": { "experimentalDecorators": false, "useDefineForClassFields": false } }',
      ]
    ) {
      const { outputFiles } = await bundler.bundle({
        stdin: { contents, loader: "ts" },
        format: "esm",
        write: false,
        logLevel: "silent",
        tsconfigRaw,
        typescriptDecoratorOptions: { experimentalDecorators: true, emitDecoratorMetadata: false },
      });
      assert(outputFiles[0]!.text.includes("__decorateParam"));
      assert(outputFiles[0]!.text.includes("this.field = 1"));
    }
  });

  it("compiles files with the settings of their project", async () => {
    const dir = await Deno.realPath(await makeTempDir());
    const contents = "function d(...a: unknown[]) {} class A { m(@d x: number) {} } export { A };" +
      "var a;".repeat(4_000);
    const load: BundlerPlugin = {
      name: "load",
      setup: ({ onLoad }) => onLoad({ filter: /main/ }, () => ({ contents, loader: "ts" })),
    };
    try {
      await Deno.mkdir(`${dir}/src`);
      const settings = JSON.stringify({ compilerOptions: { experimentalDecorators: true } });
      await Deno.writeTextFile(`${dir}/base.json`, settings);
      await Deno.writeTextFile(`${dir}/tsconfig.json`, '{ "extends": "./base.json" }');
      await Deno.writeTextFile(`${dir}/src/main.ts`, contents);
      await Deno.writeTextFile(`${dir}/src/broken-main.ts`, "let a, a;");
      const options = {
        write: false,
        logLevel: "silent" as const,
        absWorkingDir: dir,
        readableFolders: [dir],
      };
      const stdin = { contents, loader: "ts" as const };
      const main = { ...options, entryPoints: [`${dir}/src/main.ts`] };
      for (
        const next of [
          main,
          { ...main, bundle: true },
          { ...main, bundle: true, plugins: [load] },
          { ...main, entryPoints: [`${dir}/src/broken-main.ts`], plugins: [load] },
          { ...options, stdin, tsconfig: "tsconfig.json" },
        ]
      ) assertEquals((await bundler.bundle(next)).outputFiles.length, 1);
      const code = "await 1;" + "var a;".repeat(4_000);
      const supported = { "top-level-await": true };
      await bundler.transform({ code, format: "esm", target: "es2020", supported });
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  });

  it("keeps expanded nested statements with an inline source map", async () => {
    const contents = "{".repeat(12) + "a;".repeat(100_000) + "}".repeat(12);
    assert(needsSourceCheck(contents));
    const { outputFiles } = await bundler.bundle({
      stdin: { contents, sourcefile: "nested.js" },
      write: false,
      logLevel: "silent",
      sourcemap: "inline",
    });
    const output = outputFiles[0]!.text;
    assert(output.includes("a;"));
    const map = JSON.parse(Buffer.from(output.split("base64,")[1]!, "base64").toString());
    assertEquals(map.sourcesContent, [contents]);
  });

  it("names the original in a source map", async () => {
    const contents = "\nexport const first = 1;" + "a = 1;".repeat(4_000);
    for (
      const options of [
        { stdin: { contents, sourcefile: "original.js" } },
        { entryPoints: ["original.js"], plugins: [files({ "original.js": contents })] },
      ]
    ) {
      const settings = { write: false, logLevel: "silent", sourcemap: "inline" } as const;
      const { outputFiles } = await bundler.bundle({ ...options, ...settings, outdir: "/out" });
      const encoded = outputFiles[0]!.text.split("base64,")[1]!;
      const map = JSON.parse(Buffer.from(encoded, "base64").toString());
      assertEquals(map.sources.length, 1);
      assert(map.sources[0].endsWith("original.js"), map.sources[0]);
      assertEquals(map.sourcesContent, [contents]);
    }
  });

  it("keeps the sources of a source map that a file has", async () => {
    const dir = await Deno.realPath(await makeTempDir());
    try {
      await Deno.mkdir(`${dir}/from`);
      await Deno.mkdir(`${dir}/dist`);
      await Deno.writeTextFile(`${dir}/tsconfig.json`, "{}");
      const texts = ["a", "b"].map((name) => `export const ${name}: number = 1;\n`);
      await Deno.writeTextFile(`${dir}/from/a.ts`, texts[0]! + 'export * from "./b";');
      await Deno.writeTextFile(`${dir}/from/b.ts`, texts[1]!);
      const settings = { bundle: true, write: false, format: "esm", sourcemap: "inline" } as const;
      const run = async (options: BundleOptions) => {
        const { outputFiles } = await bundler.bundle({
          ...settings,
          ...options,
          readableFolders: [dir],
        });
        const text = outputFiles[0]!.text;
        const encoded = text.split("base64,")[1]!;
        return { text, map: JSON.parse(Buffer.from(encoded, "base64").toString()) };
      };
      const outfile = `${dir}/dist/generated.js`;
      const { text, map } = await run({ entryPoints: [`${dir}/from/a.ts`], outfile });
      const generated = text.replace("//# source", `${"a = 1;".repeat(4_000)}\n//# source`);
      await Deno.writeTextFile(outfile, generated);
      const load: BundlerPlugin = {
        name: "load",
        setup: ({ onLoad }) => onLoad({ filter: /generated/ }, () => ({ contents: generated })),
      };
      for (const plugins of [[], [load]]) {
        const again = await run({ entryPoints: [outfile], outfile: `${dir}/dist/out.js`, plugins });
        assertEquals(again.map.sources.toSorted(), map.sources.toSorted());
        assertEquals(again.map.sourcesContent.toSorted(), map.sourcesContent.toSorted());
      }
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  });

  it("prints a file without a change to what it does", async () => {
    const padding = "a = 1;".repeat(4_000);
    const numbers = `{"a":-0,"b":1e400,"c":"x,\\",y","d":[${"1,".repeat(9_000)}1]}`;
    const contents = {
      "a.tsx": `import data from "b.json"; import { jsxDEV } from "react/jsx-dev-runtime";
        export const Foo = class { static field = 1 };
        export default { data, element: <a>{jsxDEV}</a> };${padding}`,
      "b.json": numbers,
      "react/jsx-dev-runtime": "export const jsxDEV = (...values) => values[4];",
    };
    const { outputFiles } = await build(contents, {
      format: "esm",
      target: "es2015",
      keepNames: true,
      jsx: "automatic",
      jsxDev: true,
      plugins: [files(contents)],
    });
    const url = `data:text/javascript,${encodeURIComponent("var a;" + outputFiles[0]!.text)}`;
    const { Foo, default: value } = await import(url);
    assertEquals(Foo.name, "Foo");
    assertEquals(value.element.fileName, "a.tsx");
    assert(Object.is(value.data.a, -0));
    assertEquals([value.data.b, value.data.c, value.data.d.length], [Infinity, 'x,",y', 9_001]);
  });

  it("keeps warnings, and the errors that a caller asks for", async () => {
    const contents = 'x = typeof a === "b";';
    const large = contents.repeat(600);
    const logOverride = { "impossible-typeof": "error" };
    const text = 'The "typeof" operator will never evaluate to "b"';
    assertEquals((await build({ "a.js": contents })).warnings.length, 1);
    assertEquals((await build({ "a.js": large })).warnings.length, 600);
    const context = await bundler.context({
      stdin: { contents },
      write: false,
      logLevel: "silent",
    });
    assertEquals((await context.rebuild()).warnings.length, 1);
    await context.dispose();
    for (const code of [contents, large]) {
      assertEquals((await errorsOf(build({ "a.js": code }, { logOverride })))[0], text);
      const work = bundler.transform({ code, logOverride });
      assertEquals((await errorsOf(work))[0], text);
    }
  });

  it("stops a check when its build is stopped, also while it waits", async () => {
    const running = new AbortController();
    const checks = Promise.allSettled(Array.from({ length: 8 }, () => slowCheck(running.signal)));
    await new Promise((resolve) => setTimeout(resolve, 300));
    const own = new AbortController();
    let start = performance.now();
    setTimeout(() => own.abort(new Error("stopped")), 50);
    await assertRejects(() => slowCheck(own.signal), Error, "stopped");
    assert(performance.now() - start < 1_000);
    start = performance.now();
    running.abort();
    for (const { status } of await checks) assertEquals(status, "rejected");
    assert(performance.now() - start < 1_000);
  });

  it("lets other files pass when some take long", async () => {
    const results = Promise.allSettled(Array.from({ length: 6 }, () => slowCheck()));
    const start = performance.now();
    await bundler.transform({ code: REQUIRES, loader: "tsx" });
    assert(performance.now() - start < 6_000);
    for (const result of await results) {
      assert(result.status === "rejected" && String(result.reason).includes("too long"));
    }
  });

  it("shortens long answers, and keeps the compiler running", async () => {
    await bundler.stop();
    __setAnswerLimitsForTests({ longAnswer: 100_000, maxMessagesSize: 10_000 });
    try {
      const warnings = "x == -0;\n".repeat(2_000);
      const { signal } = new AbortController();
      const context = await bundler.context({
        stdin: { contents: warnings },
        write: false,
        logLevel: "silent",
      });
      const works = [
        () => build({ "a.js": warnings }),
        () => build({ "a.js": warnings }, { signal }),
        () => bundler.transform({ code: warnings }),
        () => context.rebuild(),
      ];
      const results: { warnings?: unknown[] }[] = [];
      for (const work of works) {
        results.push(await settle(await besideOtherWork<{ warnings?: unknown[] }>(work)));
      }
      for (const { warnings = [] } of results) {
        assert(warnings.length > 10 && warnings.length < 200, String(warnings.length));
      }
      const errors = await errorsOf(build({ "a.js": "let " + list(2_000, () => "a", ",\n") }));
      assert(errors.length > 10 && errors.length < 200, String(errors.length));
      const text = `export const text = "${"a".repeat(500_000)}";`;
      assert((await build({ "a.js": text })).outputFiles[0]!.text.includes("a".repeat(500_000)));
      await context.dispose();
    } finally {
      __setAnswerLimitsForTests();
      await bundler.stop();
    }
  });

  it("keeps many small messages small", async () => {
    const inputs = [
      `[${"/**/".repeat(3_500)}1]`,
      `[${"[1,],".repeat(3_000)}1]`,
      `['"',${list(3_000, () => "'a'", ",")}]`,
      `\uFEFF{${list(2_000, () => '"a":1', ",")}}`,
      `{${list(2_000, () => '"a":1', ",")},"b":${"[".repeat(2_000)}${"]".repeat(2_000)}}`,
    ];
    for (const json of inputs) {
      const contents = { "a.js": 'import "b.json"', "b.json": json };
      const { status } = await besideOtherWork(() => build(contents));
      assert(status === "fulfilled" || status === "rejected");
    }
  });

  it("reads a large file as the type that its import names", async () => {
    const dir = await Deno.realPath(await makeTempDir());
    try {
      const text = "a = 1;".repeat(4_000) + "not code";
      await Deno.writeTextFile(`${dir}/big.js`, text);
      const entry = 'import text from "./big.js" with { type: "text" }; export default text;';
      await Deno.writeTextFile(`${dir}/a.js`, entry);
      const { outputFiles } = await bundler.bundle({
        entryPoints: [`${dir}/a.js`],
        readableFolders: [dir],
        bundle: true,
        write: false,
        format: "esm",
        logLevel: "silent",
      });
      const url = `data:text/javascript,${encodeURIComponent(outputFiles[0]!.text)}`;
      assertEquals((await import(url)).default, text);
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  });

  it("keeps a file with type exports a module", async () => {
    const contents = {
      "a.ts": 'import * as types from "b.ts"; export const names = Object.keys(types);',
      "b.ts": '/* types */ export type A = 1; globalThis.tag = "require";\n' +
        "a = 1;".repeat(4_000),
    };
    const { outputFiles } = await build(contents, { format: "esm" });
    const url = `data:text/javascript,${encodeURIComponent("var a;" + outputFiles[0]!.text)}`;
    assertEquals((await import(url)).names, []);
  });

  it("keeps a CommonJS file a CommonJS file", async () => {
    const padding = "\n" + "a = 1;".repeat(4_000);
    const sources = [
      "const value = { v: 1 }; export = value;",
      'import other = require("other.cjs"); exports.v = other.v;',
      'import type { T } from "types.ts"; module.exports = { v: 1 as T };',
      'module.exports = { v: 1 };\n/*\nimport old from "old";\n*/',
      'module.exports = { v: 1 };\n// was: a(); import x from "x"',
    ];
    for (const source of sources) {
      const contents = {
        "a.js": 'import file from "b.ts"; export const { v } = file;',
        "b.ts": source + padding,
        "other.cjs": "exports.v = 1;",
      };
      const { outputFiles } = await build(contents, { format: "esm" });
      const url = `data:text/javascript,${encodeURIComponent("var a;" + outputFiles[0]!.text)}`;
      assertEquals((await import(url)).v, 1, source);
    }
  });

  it("builds TypeScript that exports types and defined values", async () => {
    const padding = "\n" + "a = 1;".repeat(4_000);
    const run = async (source: string, name = "a.ts") => {
      const contents = {
        [name]: source + padding,
        "t.ts": "export type T = 1; export const v = 1;",
      };
      const define = { VALUE: '"hello"' };
      const { outputFiles } = await build(contents, { format: "esm", define });
      return await import(
        `data:text/javascript,${encodeURIComponent("var a;" + outputFiles[0]!.text)}`
      );
    };
    for (const name of ["a.ts", "a.tsx"]) {
      assertEquals((await run('export { T, v } from "t.ts";', name)).v, 1);
      assertEquals((await run('import { T, v } from "t.ts"; export { T, v };', name)).v, 1);
    }
    // Texts that only look like type arguments of a call.
    for (
      const text of [
        'const text = "<p>(x)</p>";',
        "const text = /<p>(x)/;",
        "const text = <p>(x)</p>;",
      ]
    ) {
      for (const jsx of ["automatic", "preserve"] as const) {
        const contents = {
          "a.tsx": `import { T, v } from "t.ts"; export { T, v }; export ${text}${padding}`,
          "t.ts": "export type T = 1; export const v = 1;",
        };
        const { outputFiles } = await build(contents, {
          format: "esm",
          jsx,
          external: ["react/*"],
        });
        assert(outputFiles[0]!.text.includes("(x)"), text);
      }
    }
    // Printed as "c < b > (d, 0)", which calls a function in TypeScript.
    const compared = 'export { v } from "t.ts"; const b = 3, c = 2, d = 1;' +
      `export const isLess = [(c < b) > (d, 0), (c < b) > ${"b + ".repeat(40)}b];`;
    assertEquals((await run(compared)).isLess, [true, false]);
    assertEquals((await run("export enum E { A = VALUE }")).E, { A: "hello" });
  });

  it("builds a printed file as JavaScript when the comparison fails", async () => {
    const code = 'export { v } from "t.ts"; const text = "<p>(x)</p>";' + "a = 1;".repeat(4_000);
    const print = `if (Deno.args.some((arg) => arg.includes("verbatimModuleSyntax"))) Deno.exit(1);
      await Deno.stdin.readable.pipeTo(Deno.stdout.writable);`;
    const lines = new ShortLines(
      { tsconfigRaw: {} },
      () => Promise.resolve([Deno.execPath(), "eval", print]),
    );
    const args = { path: "a.ts", namespace: "test", suffix: "", pluginData: undefined };
    const result = await lines.ofPlugin(
      { contents: code.replace("; ", ";\n"), loader: "ts" },
      args,
    );
    assertEquals(result.loader, "js");
  });

  it("logs a failed build with a large file, without its names or text", async () => {
    const logged: unknown[][] = [];
    const logger = { warn: (...args: unknown[]) => logged.push(args) } as unknown as Logger;
    const padding = "\n" + "a = 1;".repeat(4_000);
    const message = "[ext-bundler-esbuild] Build with a very large file failed";
    const large = { "a.js": 'import { secret } from "b.js"; secret();' + padding };
    const small = { "a.js": 'import { secret } from "b.js"; secret();' };
    const run = async (work: () => Promise<unknown>) => {
      logged.length = 0;
      await runWithRequestContextAsync({ logger, requestId: "test" }, async () => {
        await assertRejects(work);
      });
      return logged.slice();
    };
    assertEquals(await run(() => build({ ...large, "b.js": "export {};" })), [
      [message, { reason: "missing-export" }],
    ]);
    assertEquals(await run(() => build({ "a.js": ERRORS })), [[message, { reason: "other" }]]);
    assertEquals(await run(() => bundler.transform({ code: ERRORS, loader: "js" })), [
      [message, { reason: "other" }],
    ]);
    assertEquals(await run(() => build({ ...small, "b.js": "export {};" })), []);

    // A rebuild logs where its build context was created, whoever asks for it.
    const context = await runWithRequestContextAsync(
      { logger, requestId: "test" },
      () =>
        bundler.context({
          entryPoints: ["a.js"],
          bundle: true,
          write: false,
          logLevel: "silent",
          plugins: [files({ "a.js": ERRORS })],
        }),
    );
    try {
      logged.length = 0;
      const elsewhere: unknown[][] = [];
      const other = { warn: (...args: unknown[]) => elsewhere.push(args) } as unknown as Logger;
      await runWithRequestContextAsync(
        { logger: other, requestId: "other" },
        () => assertRejects(() => context.rebuild()),
      );
      assertEquals([logged, elsewhere], [[[message, { reason: "other" }]], []]);
    } finally {
      await context.dispose();
    }
  });

  it("prints a file whatever its name is", async () => {
    const dir = await Deno.realPath(await makeTempDir());
    try {
      for (const settings of [false, true]) {
        if (settings) await Deno.writeTextFile(`${dir}/tsconfig.json`, "{}");
        for (const name of ["a=b", "a b"]) {
          const file = `${dir}/${name}.ts`;
          await Deno.writeTextFile(file, "export const named = 1;" + "a = 1;".repeat(4_000));
          const stdin = { contents: `export * from "./${name}.ts"`, resolveDir: dir };
          const { outputFiles } = await bundler.bundle({
            stdin,
            readableFolders: [dir],
            bundle: true,
            format: "esm",
            write: false,
          } as BundleOptions);
          assert(outputFiles[0]!.text.includes("named"));
        }
      }
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  });

  it("leaves the environment of a file to the build", async () => {
    const dir = await Deno.realPath(await makeTempDir());
    try {
      const file = `${dir}/a.js`;
      const contents = "console.log(process.env.NODE_ENV);" + "a = 1;".repeat(4_000);
      await Deno.writeTextFile(file, contents);
      await Deno.writeTextFile(`${dir}/tsconfig.json`, "{}");
      const load: BundlerPlugin = {
        name: "load",
        setup: ({ onLoad }) => onLoad({ filter: /a\.js$/ }, () => ({ contents })),
      };
      const define = { "process.env.NODE_ENV": '"production"' };
      const cases: [BundleOptions, string][] = [
        [{ define }, '"production"'],
        [{ define, plugins: [load] }, '"production"'],
        [{ minify: true, plugins: [] }, '"production"'],
        [{ platform: "node" }, "process.env.NODE_ENV"],
      ];
      for (const [options, expected] of cases) {
        const { outputFiles } = await build({}, {
          entryPoints: [file],
          readableFolders: [dir],
          plugins: [],
          ...options,
        });
        assert(outputFiles[0]!.text.includes(`console.log(${expected})`), JSON.stringify(options));
      }
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  });

  it("follows the settings of a build when it prints a file", async () => {
    const dir = await Deno.realPath(await makeTempDir());
    try {
      const padding = "\n" + "a = 1;".repeat(4_000);
      const commented = { "a.js": "<!-- comment" + padding };
      const logOverride = { "html-comment-in-js": "error" };
      await assertRejects(() => build(commented, { logOverride } as BundleOptions));

      const outer = { "a.js": "console.log(this); export {};" + padding };
      const { outputFiles } = await build(outer, { define: { this: "globalThis" } });
      assert(outputFiles[0]!.text.includes("console.log(globalThis)"));

      const dropped = "console.log(await other());" + padding;
      const options = { code: dropped, target: "es2015", drop: ["console"] };
      assert(!(await bundler.transform(options as TransformOptions)).code.includes("await"));

      const element = { "a.jsx": "<div />;" + padding };
      const jsx = { jsxSideEffects: true } as BundleOptions;
      assert((await build(element, jsx)).outputFiles[0]!.text.includes("createElement"));

      const file = `${dir}/a.ts`;
      await Deno.writeTextFile(file, "export class A { value: number }" + padding);
      const settings = '{ "compilerOptions": { "useDefineForClassFields": false } }';
      await Deno.writeTextFile(`${dir}/tsconfig.json`, settings);
      const resolver: BundlerPlugin = {
        name: "resolver",
        setup: ({ onResolve }) => onResolve({ filter: /.*/ }, () => ({ path: file })),
      };
      for (const plugins of [[], [resolver]]) {
        const { outputFiles } = await build({}, {
          entryPoints: [file],
          readableFolders: [dir],
          format: "esm",
          plugins,
        });
        const { A } = await import(
          `data:text/javascript,${encodeURIComponent("var a;" + outputFiles[0]!.text)}`
        );
        assertEquals(Object.hasOwn(new A(), "value"), plugins.length > 0);
      }
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  });

  it("checks only files whose messages can get large", () => {
    assertEquals(needsSourceCheck("a = 1;\n".repeat(20_000)), false);
    assertEquals(needsSourceCheck("a = 1;".repeat(1_000)), false);
    assertEquals(needsSourceCheck("a = 1;".repeat(3_000)), true);
  });

  it("tells where a refused file has its error", async () => {
    const command = [Deno.execPath(), "eval", "Deno.exit(3)"];
    await assertRejects(() => checkSource(command, "", {}), Error, "Source check ended with");
    const error = await assertRejects(() =>
      bundler.transform({ code: "\n" + ERRORS, sourcefile: "a.js" })
    );
    const { location } = (error as unknown as { errors: { location: object }[] }).errors[0]!;
    assertEquals(location, { file: "a.js", line: 2, column: 6, lineText: "" });
  });

  it("accepts a check that ended while the process was busy", async () => {
    const command = [Deno.execPath(), "eval", "console.log('done')"];
    const check = runCheck({ command, args: [], size: 0, output: true });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const start = performance.now();
    while (performance.now() - start < 5_500);
    assertEquals(await check, "done\n");
  });

  it("does not count a check that takes too long as an error in the source", async () => {
    const isAboutSource = async (work: () => Promise<unknown>) => {
      const error = await assertRejects(work);
      __markEsbuildSourceDiagnosticForTests(error);
      return isEsbuildSourceDiagnostic(error);
    };
    assertEquals(await isAboutSource(() => slowCheck()), false);
    assertEquals(await isAboutSource(() => bundler.transform({ code: ERRORS })), true);
  });
});
