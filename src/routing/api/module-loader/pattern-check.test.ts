import "#veryfront/schemas/_test-setup.ts";
import { BabelParseOnlyParser } from "@veryfront/ext-parser-babel/parser-only";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  __resetPatternCheckWarningForTests,
  type SourceAnalyzer,
  validateHTTPImports,
} from "./http-validator.ts";
import { analyzeAndFindPatterns, analyzePatterns } from "./pattern-check.ts";
import type { SourceCapabilityAnalysis } from "./source-capability-analyzer.ts";
import { __setStepLimitForTests } from "./value-resolution.ts";

const ACCEPTED: SourceCapabilityAnalysis = {
  hasDynamicCodeGeneration: false,
  onlyReadsVariableKeys: false,
  workers: [],
  moduleSpecifiers: ["./a.ts"],
  hasUnconstrainedDynamicImport: false,
  hasDynamicImport: false,
  usesImportMeta: false,
  usesJsx: false,
};

const REFUSED: Record<string, SourceCapabilityAnalysis> = {
  "generated code": { ...ACCEPTED, hasDynamicCodeGeneration: true },
  "a remote import": { ...ACCEPTED, moduleSpecifiers: ["https://blocked.example/a.js"] },
  "a runtime module": { ...ACCEPTED, moduleSpecifiers: ["node:vm"] },
  "a worker": { ...ACCEPTED, workers: [{ kind: "dynamic" }] },
  "a dynamic import": { ...ACCEPTED, hasUnconstrainedDynamicImport: true },
  "a complex module": { ...ACCEPTED, tooComplex: true },
};

type SecondCheck = () => Promise<SourceCapabilityAnalysis | null>;

const SECOND: Record<string, SecondCheck> = {
  "accepts": () => Promise.resolve(ACCEPTED),
  "has nothing to add": () => Promise.resolve(null),
  "reaches a limit": () => Promise.resolve({ ...REFUSED["generated code"]!, tooComplex: true }),
  "fails": () => Promise.reject(new TypeError("secret source text")),
  "throws": () => {
    throw new TypeError("secret source text");
  },
  "refuses": () => Promise.resolve(REFUSED["generated code"]!),
};

async function answer(
  first: SourceCapabilityAnalysis | null,
  analyzeSecond: SecondCheck,
): Promise<{ answer: string; asked: number }> {
  let asked = 0;
  const analyze: SourceAnalyzer = Object.assign(() => Promise.resolve(first), {
    analyzePatterns: () => {
      asked++;
      return analyzeSecond();
    },
  });
  try {
    const scan = await validateHTTPImports("export {};", [], { analyze, path: "route.ts" });
    return { answer: JSON.stringify(scan), asked };
  } catch (error) {
    return { answer: error instanceof Error ? error.message : "", asked };
  }
}

describe("routing/api/module-loader the second source check", () => {
  for (const [name, first] of Object.entries({ ...REFUSED, "an unreadable module": null })) {
    it(`never changes the first check's refusal of ${name}`, async () => {
      const alone = await answer(first, SECOND["has nothing to add"]!);
      assertEquals(alone.answer.includes("handler build failed"), true);
      for (const second of Object.values(SECOND)) {
        assertEquals(await answer(first, second), { answer: alone.answer, asked: 0 });
      }
    });
  }

  it("can only refuse a module that the first check accepts", async () => {
    const alone = await answer(ACCEPTED, SECOND["has nothing to add"]!);
    assertEquals(JSON.parse(alone.answer).specifiers, ["./a.ts"]);
    for (const [name, second] of Object.entries(SECOND)) {
      const both = await answer(ACCEPTED, second);
      if (name === "refuses") {
        assertEquals(both.answer.includes("dynamic code generation"), true);
      } else assertEquals(both, alone, name);
    }
    for (const refusal of Object.values(REFUSED)) {
      const both = await answer(ACCEPTED, () => Promise.resolve(refusal));
      if (refusal.tooComplex) assertEquals(both, alone);
      else assertEquals(both.answer, (await answer(refusal, SECOND["accepts"]!)).answer);
    }
  });

  it("does not run for a module without patterns", async () => {
    const first = { ...ACCEPTED, hasPatterns: false };
    assertEquals((await answer(first, SECOND["refuses"]!)).asked, 0);
  });

  it("logs a failure once, without the module's text", async () => {
    const warnings: string[] = [];
    const original = console.warn;
    console.warn = (...values: unknown[]) => warnings.push(values.map(String).join(" "));
    __resetPatternCheckWarningForTests();
    try {
      await answer(ACCEPTED, SECOND["fails"]!);
      await answer(ACCEPTED, SECOND["throws"]!);
    } finally {
      console.warn = original;
    }
    assertEquals(warnings.length, 1);
    assertEquals(warnings[0]!.includes("TypeError"), true);
    assertEquals(warnings[0]!.includes("secret"), false);
  });

  it("has nothing to add at its step limit", async () => {
    const source = "const { a: { b } } = { a: { b: require } }; export { b };";
    assertEquals((await analyzePatterns(source, {}))?.hasDynamicCodeGeneration, true);
    __setStepLimitForTests(3);
    try {
      assertEquals(await analyzePatterns(source, {}), null);
    } finally {
      __setStepLimitForTests();
    }
    assertEquals(await analyzePatterns("export const { a } = 1, b = 2;", {}) === null, false);
    assertEquals(await analyzePatterns("export const b = 2;", {}), null);
  });

  it("has nothing to add when the reads would take too much memory", async () => {
    for (
      const [list, pattern] of [
        ["1,".repeat(5_000), "[x, ...r]"],
        [",".repeat(5_000), "[x, ...r]"],
        ["1,".repeat(5_000), "[x, ...[y, ...[z, ...r]]]"],
      ]
    ) {
      const blocks = `{ const ${pattern} = a; }`.repeat(1_000);
      const source = `const a = [${list}];${blocks}`;
      const started = performance.now();
      assertEquals(await analyzePatterns(source, {}), null);
      assertEquals(performance.now() - started < 5_000, true);
    }
  });

  it("has nothing to add when copies of copies would take too much memory", async () => {
    let loops = `[${",".repeat(100_000)}]`;
    let rests = loops;
    for (let depth = 0; depth < 13; depth++) {
      loops = `[() => { for (const { x } of ${loops}); }]`;
      rests = `() => { const { a, ...r } = { a: 1, b: ${rests} }; }`;
    }
    for (const value of [loops, rests]) {
      const started = performance.now();
      assertEquals(await analyzePatterns(`export const f = ${value};`, {}), null);
      assertEquals(performance.now() - started < 5_000, true);
    }
  });

  it("looks behind names once", async () => {
    const names = Array.from({ length: 60 }, (_, index) => index + 1);
    const chains = [
      names.map((n) => `export function z${n}() { const a${n} = a${n - 1} || a${n - 1}; }`),
      names.map((n) => `export function z${n}() { const a${n} = { ...a${n - 1}, ...a${n - 1} }; }`),
      names.map((n) =>
        `export function z${n}() { const a${n} = { env: a${n - 1}.env || a${n - 1}.env }; }`
      ),
    ];
    for (const chain of chains) {
      const started = performance.now();
      await analyzePatterns(
        `${chain.join("\n")} export const f = () => { let { env } = a60; return env; };`,
        {},
      );
      assertEquals(performance.now() - started < 5_000, true);
    }
  });

  it("has nothing to add when many defaults share many possible values", async () => {
    const takes = Array.from({ length: 20_000 }, (_, n) => `let { z: q${n} = A } = l;`);
    const source = `const o = { ${"p: {}, ".repeat(100_000)} };
      export function z() { const A = o.p; }
      export function w(l) { ${takes.join(" ")} }`;
    const started = performance.now();
    assertEquals(await analyzePatterns(source, {}), null);
    assertEquals(performance.now() - started < 10_000, true);
  });

  it("has nothing to add when many reads look through a very large class", async () => {
    const takes = Array.from({ length: 20_000 }, (_, n) => `let { q${n} } = K;`);
    const source = `class K { ${"a; ".repeat(100_000)} }
      export function w() { ${takes.join(" ")} }`;
    const started = performance.now();
    assertEquals(await analyzePatterns(source, {}), null);
    assertEquals(performance.now() - started < 10_000, true);
  });

  it("does not stand in the way of a very long list", async () => {
    const source = `export const words = [${"1,".repeat(150_000)}];`;
    const analysis = await analyzeAndFindPatterns(source, {}, new BabelParseOnlyParser());
    assertEquals([analysis?.hasPatterns, analysis?.hasDynamicCodeGeneration], [false, false]);
    assertEquals(await analyzePatterns(source, {}), null);
  });

  it("answers for names that stand for each other", async () => {
    const source = "var a = b.c.d; var b = a.c.d; var { x, ...r } = a; export { r }; require.main;";
    assertEquals(await analyzePatterns(source, {}) === null, false);
  });

  it("names the place in the module and none of its own names", async () => {
    const read = (await analyzePatterns(
      "export const f = (o, k) => {\n  const { a: { [k]: v } = o } = o;\n  return v;\n};",
      {},
    ))?.unresolvedComputedRead;
    assertEquals([read?.line, read?.expression], [2, "…[k]"]);
  });
});
