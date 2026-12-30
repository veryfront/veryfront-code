import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertRejects, assertThrows } from "#veryfront/testing/assert.ts";
import { afterEach, beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import { isDeno } from "#veryfront/platform/compat/runtime.ts";
import { type SourceAnalyzer, validateHTTPImports } from "./http-validator.ts";
import type { SourceAnalysisWorkerResponse } from "./source-analysis-pool.ts";
import {
  analyzeSourceCapabilities,
  rewriteUnboundCommonJsDynamicRequire,
} from "./source-capability-analyzer.ts";
import type { ASTNode } from "#veryfront/extensions/parser/index.ts";
import {
  __setStepLimitForTests,
  type BindingIdentity,
  BindingPath,
  countResolutionSteps,
  enterExpression,
  forgetResolvedValues,
  leaveExpression,
  MAX_LIVE_BYTES,
  MAX_RESOLUTION_STEPS,
  remainingResolutionSteps,
  ResolutionLimitError,
  resolveLookup,
  type ScopeIdentity,
  setThreadMemory,
  startValueResolution,
} from "./value-resolution.ts";

const CHAINS: Record<string, (calls: number) => string> = {
  "a parameter": (n) => `export const f = (s) => s${".replace(/a/g, 'b')".repeat(n)};`,
  "a literal": (n) => `export const f = () => "text"${".replace(/a/g, 'b')".repeat(n)};`,
  "an imported builder": (n) =>
    `import { z } from "zod";\nexport const f = z.string()${".min(1).max(2)".repeat(n / 2)};`,
  "a builder in the same file": (n) =>
    `const b = { x() { return b; } };\nexport const f = b${".x()".repeat(n)};`,
  "a reassigned variable": (n) =>
    `export const f = (q) => { let s = q; do { s = s.trim(); } while (q); return s${
      ".replace(/a/g, 'b')".repeat(n)
    }; };`,
  "properties": (n) => `export const f = (s) => s${".next".repeat(n)}();`,
};

function nestedCalls(depth: number): string {
  let expression = "s";
  for (let i = 0; i < depth; i++) expression = `s.replace(/a/, ${expression}).trim()`;
  return `export const f = (s) => ${expression};`;
}

/** Each line reads every value the variable had before. */
function demandingSource(): string {
  return `export const f = (q) => { let s = q; ${
    "s = s.replace(/a/, 'b').trim();\n".repeat(900)
  } return s; };`;
}

async function stepsFor(source: string): Promise<number> {
  const analysis = await analyzeSourceCapabilities(source);
  assert(analysis !== null && analysis.tooComplex !== true, "the module must be checked");
  assertEquals(analysis.hasDynamicCodeGeneration, false);
  return MAX_RESOLUTION_STEPS - remainingResolutionSteps();
}

describe("source analysis of chained calls", () => {
  for (const [name, chain] of Object.entries(CHAINS)) {
    it(`checks 9, 30 and 200 chained calls on ${name}`, async () => {
      const short = await stepsFor(chain(10));
      const medium = await stepsFor(chain(30));
      const long = await stepsFor(chain(200));
      // At most the cube of the length.
      assert(medium < short * 30, `10 calls: ${short} steps, 30 calls: ${medium}`);
      assert(long < medium * 300, `30 calls: ${medium} steps, 200 calls: ${long}`);
    });
  }

  it("checks calls nested in the arguments of other calls", async () => {
    const small = await stepsFor(nestedCalls(20));
    const large = await stepsFor(nestedCalls(200));
    assert(large < small * 1000, `20 levels: ${small} steps, 200 levels: ${large}`);
  });

  it("checks a large module of ordinary chains", async () => {
    const block = (i: number) =>
      `export const schema${i} = z.object({ name: z.string().min(1).max(${i}).trim().optional() })` +
      `.partial().strict().refine((value) => value.name.trim().split(",").map(Number).length > 0);\n`;
    const module = (blocks: number) =>
      `import { z } from "zod";\n${Array.from({ length: blocks }, (_, i) => block(i)).join("")}`;
    const quarter = await stepsFor(module(60));
    const full = await stepsFor(module(240));
    assert(module(240).length > 40_000);
    assert(full < quarter * 8, `quarter: ${quarter} steps, full: ${full}`);
  });

  it("still follows a value to the end of a long chain", async () => {
    const source = (method: string) =>
      `const b0 = { get() { return ${method}; } };\n` +
      Array.from({ length: 40 }, (_, i) => `const b${i + 1} = { x() { return b${i}; } };\n`)
        .join("") +
      `const run = b40${".x()".repeat(40)}.get();\nrun("ls");`;
    assertEquals(
      (await analyzeSourceCapabilities(source("Deno.run")))?.hasDynamicCodeGeneration,
      true,
    );
    assertEquals(
      (await analyzeSourceCapabilities(source("Math.abs")))?.hasDynamicCodeGeneration,
      false,
    );
  });
});

describe("values recorded while the analysis reads them", () => {
  const source = (value: string) =>
    `const first = {}, second = {}, third = {};
     const alias = third;
     for (let i = 0; i < 2; i++) {
       if (i) alias.x = second.b; else alias.x = second;
       Object.assign(alias.x, { b: first, run: ${value} });
     }
     first.run("ls");`;

  it("follows a value that a later assignment makes reachable", async () => {
    for (const value of ["Deno.run", "process.binding"]) {
      assertEquals(
        (await analyzeSourceCapabilities(source(value)))?.hasDynamicCodeGeneration,
        true,
      );
    }
    assertEquals(
      (await analyzeSourceCapabilities(source("Math.max")))?.hasDynamicCodeGeneration,
      false,
    );
  });

  it("limits what it records about one variable", async () => {
    const levels = Array.from({ length: 26 }, (_, i) => `let s${i + 1} = c ? s${i} : s${i};`);
    const analysis = await analyzeSourceCapabilities(
      `let s0 = {}; ${levels.join(" ")} ${"s26.key = q; ".repeat(60)}`,
    );
    assertEquals(analysis?.tooComplex, true);
  });
});

describe("deeply nested code", () => {
  const lines = (count: number, line: (index: number) => string) =>
    Array.from({ length: count }, (_, index) => line(index)).join("\n");

  it("follows long chains of variables and functions", async () => {
    const aliases = lines(1_000, (i) => `const v${i + 1} = v${i};`);
    const variables = (value: string) => `const v0 = ${value}; ${aliases} v1000("x");`;
    const callers = lines(1_000, (i) => `function f${i + 1}(value) { return f${i}(value); }`);
    const functions = `function f0(value) { return value; }
      ${callers}
      f1000(1).done();`;
    const later = lines(1_500, (i) => `let v${i} = v${i + 1};`);
    const properties = lines(1_000, (i) => `let v${i} = { a: v${i + 1}.a };`);
    for (
      const [source, expected] of [
        [variables("eval"), true],
        [functions, false],
        [`v0(); ${later}`, false],
        [`v0.a(); ${properties}`, false],
      ] as const
    ) {
      const analysis = await analyzeSourceCapabilities(source);
      assertEquals(analysis?.tooComplex, undefined);
      assertEquals(analysis?.hasDynamicCodeGeneration, expected);
    }
  });
});

describe("the step limit", () => {
  it("limits what it keeps for a very long chain", async () => {
    const chain = Array.from({ length: 50_000 }, (_, i) => `let v${i} = v${i + 1};`);
    const analysis = await analyzeSourceCapabilities(`v0(); ${chain.join("\n")}`);
    assertEquals(analysis?.tooComplex, true);
  });

  beforeEach(() => __setStepLimitForTests(1_000_000));
  afterEach(() => __setStepLimitForTests());

  it("refuses a module that needs more work, without its source", async () => {
    const error = await assertRejects(
      () => validateHTTPImports(demandingSource(), [], { path: "app/api/report/route.ts" }),
      Error,
      "app/api/report/route.ts is too complex to check",
    );
    assert(!(error as Error).message.includes("replace"));
  });

  it("refuses an expression nested deeper than the stack allows", async () => {
    await assertRejects(
      () => validateHTTPImports(CHAINS["a parameter"]!(20_000), []),
      Error,
      "too complex to check",
    );
  });

  it("accepts nothing in its result, and does not affect the next module", async () => {
    const analysis = await analyzeSourceCapabilities(demandingSource());
    assertEquals(analysis?.tooComplex, true);
    assertEquals(analysis?.hasDynamicCodeGeneration, true);
    assertEquals(analysis?.onlyReadsVariableKeys, false);
    assertEquals(analysis?.hasUnconstrainedDynamicImport, true);
    const refused: SourceAnalyzer = () => Promise.resolve(analysis);
    await assertRejects(
      () => validateHTTPImports("", [], { acceptVariableKeys: true, analyze: refused }),
      Error,
      "too complex to check",
    );
    await stepsFor("export const f = (s) => s.trim();");
  });

  it("leaves a config module alone when its requires need more work", async () => {
    __setStepLimitForTests(1_000);
    const source = `${demandingSource()}\nmodule.exports = require(f("x"));`;
    assertEquals(await rewriteUnboundCommonJsDynamicRequire(source, "projectRequire"), null);
  });

  const denoIt = isDeno ? it : it.skip;
  denoIt("ends a running analysis in a worker that is stopped", async () => {
    const worker = new Worker(new URL("./source-analysis-worker-entry.ts", import.meta.url), {
      type: "module",
    });
    const ask = (id: number, source: string, stop: Int32Array) =>
      new Promise<SourceAnalysisWorkerResponse>((resolve, reject) => {
        worker.onmessage = (event) => resolve(event.data);
        worker.onerror = reject;
        worker.postMessage({ id, source, stop });
      });
    try {
      const running = new Int32Array(new SharedArrayBuffer(4));
      assertEquals((await ask(1, "export const a = 1;", running)).ok, true);
      const stopped = new Int32Array(new SharedArrayBuffer(4));
      Atomics.store(stopped, 0, 1);
      const response = await ask(2, demandingSource(), stopped);
      assertEquals(response, { id: 2, ok: false, error: "ResolutionStoppedError" });
    } finally {
      worker.terminate();
    }
  });
});

describe("lookups", () => {
  const scope: ScopeIdentity = { kind: "program" };
  const newNode = (): ASTNode => ({ type: "Identifier" });
  const newBinding = (): BindingIdentity => ({ scope });

  function counted<T>(value: T): { resolve: () => T; calls: () => number } {
    let calls = 0;
    const resolve = () => {
      calls++;
      return value;
    };
    return { resolve, calls: () => calls };
  }

  it("answers the same question about the same node once", () => {
    startValueResolution();
    const node = newNode(), answer = counted("value");
    for (let i = 0; i < 3; i++) {
      assertEquals(resolveLookup("q", node, scope, new BindingPath(), answer.resolve), "value");
    }
    assertEquals(answer.calls(), 1);
    resolveLookup("other", node, scope, new BindingPath(), answer.resolve);
    resolveLookup("q", newNode(), scope, new BindingPath(), answer.resolve);
    resolveLookup("q", node, { kind: "block" }, new BindingPath(), answer.resolve);
    assertEquals(answer.calls(), 4);
  });

  it("asks again when a binding it looked for is on the path", () => {
    startValueResolution();
    const node = newNode(), binding = newBinding(), unrelated = newBinding();
    const ask = (path: BindingPath) =>
      resolveLookup("q", node, scope, path, () => path.has(binding));
    assertEquals(ask(new BindingPath()), false);
    const followed = new BindingPath();
    followed.add(binding);
    assertEquals(ask(followed), true);
    const other = new BindingPath();
    other.add(unrelated);
    assertEquals(ask(other), false);
  });

  it("adds the bindings a reused lookup followed to the path", () => {
    startValueResolution();
    const node = newNode(), binding = newBinding();
    for (let i = 0; i < 2; i++) {
      const path = new BindingPath();
      resolveLookup("q", node, scope, path, () => path.add(binding));
      assertEquals(path.has(binding), true);
    }
  });

  it("asks again while an expression it looked for is in progress", () => {
    startValueResolution();
    const node = newNode(), expression = newNode();
    const ask = () =>
      resolveLookup("q", node, scope, new BindingPath(), () => {
        const entered = enterExpression("lookup", "", expression);
        if (entered) leaveExpression("lookup", "", expression);
        return entered;
      });
    assertEquals(ask(), true);
    enterExpression("lookup", "", expression);
    assertEquals(ask(), false);
    leaveExpression("lookup", "", expression);
    assertEquals(ask(), true);
  });

  it("carries what an inner lookup depended on to the outer one", () => {
    startValueResolution();
    const inner = newNode(), outer = newNode(), binding = newBinding();
    const ask = (path: BindingPath) =>
      resolveLookup(
        "outer",
        outer,
        scope,
        path,
        () => resolveLookup("inner", inner, scope, new BindingPath(path), () => path.has(binding)),
      );
    // The inner answer is known before the outer question is first asked.
    resolveLookup("inner", inner, scope, new BindingPath(), () => false);
    assertEquals(ask(new BindingPath()), false);
    const followed = new BindingPath();
    followed.add(binding);
    startValueResolution();
    assertEquals(ask(new BindingPath()), false);
    assertEquals(ask(followed), true);
  });

  it("asks again after a binding changed", () => {
    startValueResolution();
    const node = newNode(), answer = counted(1);
    resolveLookup("q", node, scope, new BindingPath(), answer.resolve);
    forgetResolvedValues();
    resolveLookup("q", node, scope, new BindingPath(), answer.resolve);
    assertEquals(answer.calls(), 2);
  });

  it("stops at the step limit", () => {
    startValueResolution(3);
    countResolutionSteps(3);
    assertThrows(() => countResolutionSteps(), ResolutionLimitError);
    startValueResolution();
  });

  it("counts only the memory in use after collecting garbage", () => {
    let live = 100;
    let garbage = 0;
    let collections = 0;
    setThreadMemory({
      usedBytes: () => live + garbage,
      collectGarbage: () => {
        collections++;
        garbage = 0;
      },
    });
    try {
      const look = () => {
        startValueResolution();
        countResolutionSteps();
      };
      look();
      assertEquals(collections, 0);
      garbage = 2 * MAX_LIVE_BYTES;
      look();
      assertEquals(collections, 1);
      live = MAX_LIVE_BYTES + 1;
      assertThrows(look, ResolutionLimitError);
      // The next module starts afresh.
      live = 100;
      look();
      assertEquals(collections, 2);
    } finally {
      setThreadMemory(undefined);
      startValueResolution();
    }
  });

  it("refuses a module that needs too much memory", async () => {
    setThreadMemory({ usedBytes: () => MAX_LIVE_BYTES + 1, collectGarbage: () => {} });
    try {
      const analysis = await analyzeSourceCapabilities("export const f = (s) => s.trim();");
      assertEquals(analysis?.tooComplex, true);
    } finally {
      setThreadMemory(undefined);
    }
  });

  it("resolves lookups that nest deeper than the stack allows", () => {
    startValueResolution();
    const nodes = Array.from({ length: 3_000 }, newNode);
    const visited = nodes.map(newBinding);
    const ask = (depth: number, path: BindingPath): number =>
      resolveLookup("q", nodes[depth]!, scope, path, (own) => {
        own.add(visited[depth]!);
        return depth + 1 === nodes.length ? own.size : ask(depth + 1, own);
      });
    const path = new BindingPath();
    assertEquals(ask(0, path), nodes.length);
    assertEquals(path.size, nodes.length);
  });

  it("keeps expressions in progress for a lookup it resolves on its own", () => {
    startValueResolution();
    const nodes = Array.from({ length: 500 }, newNode);
    let entered = 0;
    const ask = (depth: number, path: BindingPath): boolean =>
      resolveLookup("q", nodes[depth]!, scope, path, (own) => {
        if (depth + 1 === nodes.length) return enterExpression("e", "", nodes[0]!);
        if (!enterExpression("e", "", nodes[depth]!)) return true;
        entered++;
        try {
          return ask(depth + 1, own);
        } finally {
          leaveExpression("e", "", nodes[depth]!);
        }
      });
    assertEquals(ask(0, new BindingPath()), false);
    assert(entered >= nodes.length - 1);
    // Nothing is left in progress.
    assertEquals(enterExpression("e", "", nodes[0]!), true);
    leaveExpression("e", "", nodes[0]!);
  });
});
