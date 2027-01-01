import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { SourceCapabilityAnalysis, SourceParseOptions } from "./source-capability-analyzer.ts";
import { SourceCheckStore } from "./source-check-store.ts";

const RESULT: SourceCapabilityAnalysis = {
  hasDynamicCodeGeneration: false,
  onlyReadsVariableKeys: false,
  workers: [],
  moduleSpecifiers: ["./other.ts"],
  hasUnconstrainedDynamicImport: false,
  hasDynamicImport: false,
  usesImportMeta: false,
  usesJsx: true,
};
const ONE = { projectId: "one", releaseId: "release-1" };
const FILE = { kind: ".tsx", own: true };
const OPTIONS: SourceParseOptions = { commonJS: false };

/** A check that lists what it was asked, as `task:source`. */
function checker(answer: (source: string) => SourceCapabilityAnalysis | null = () => RESULT) {
  const asked: string[] = [];
  /** Check `source` through the store, as one build does. */
  const through = (
    store: SourceCheckStore,
    release = ONE,
    file: typeof FILE = FILE,
    task: "analyze" | "patterns" = "analyze",
  ) => {
    const reuse = store.reuse(release, file);
    return (source: string, options = OPTIONS, signal = new AbortController().signal) =>
      reuse(task, source, options, signal, async () => {
        asked.push(`${task}:${source}`);
        return await Promise.resolve(answer(source));
      });
  };
  return { through, asked };
}

const createStore = (maxProjectBytes = 100_000, maxTotalBytes = 1_000_000) =>
  new SourceCheckStore({ maxProjectBytes, maxTotalBytes });

describe("routing/api/module-loader/source-check-store", () => {
  it("checks the same text of a release once", async () => {
    const store = createStore();
    const { through, asked } = checker();
    for (let page = 0; page < 3; page++) {
      assertEquals(await through(store)("a"), RESULT);
      assertEquals(await through(store, ONE, FILE, "patterns")("a"), RESULT);
    }
    assertEquals(asked, ["analyze:a", "patterns:a"]);
  });

  const OTHERS = {
    "another text": [ONE, FILE, "b", OPTIONS],
    "another kind of file": [ONE, { ...FILE, kind: ".ts" }, "a", OPTIONS],
    "a file of a package": [ONE, { ...FILE, own: false }, "a", OPTIONS],
    "another parse option": [ONE, FILE, "a", { commonJS: true }],
    "no parse option": [ONE, FILE, "a", {}],
    "another release": [{ ...ONE, releaseId: "release-2" }, FILE, "a", OPTIONS],
    "another project": [{ ...ONE, projectId: "two" }, FILE, "a", OPTIONS],
  } as const;
  for (const [name, [release, file, source, options]] of Object.entries(OTHERS)) {
    it(`checks again for ${name}`, async () => {
      const store = createStore();
      const { through, asked } = checker();
      await through(store)("a", OPTIONS);
      await through(store, release, file)(source, options);
      assertEquals(asked.length, 2);
    });
  }

  it("keeps no missing, unfinished or failed result", async () => {
    const store = createStore();
    const { through, asked } = checker((source) => {
      if (source === "fails") throw new Error("stopped");
      return source === "none" ? null : { ...RESULT, tooComplex: true };
    });
    const check = through(store);
    for (let page = 0; page < 2; page++) {
      await assertRejects(() => check("fails", OPTIONS), Error, "stopped");
      assertEquals(await check("none", OPTIONS), null);
      assertEquals((await check("complex", OPTIONS))?.tooComplex, true);
    }
    assertEquals(asked.length, 6);
    assertEquals(store.bytes, 0);
  });

  it("gives no kept result to a build that stops during the lookup", async () => {
    const check = checker().through(createStore());
    await check("a");
    const build = new AbortController();
    const late = check("a", OPTIONS, build.signal);
    build.abort(new Error("out of time"));
    await assertRejects(() => late, Error, "out of time");
  });

  it("gives every build a result of its own", async () => {
    const check = checker().through(createStore());
    await check("a", OPTIONS);
    const changed = await check("a", OPTIONS);
    (changed!.moduleSpecifiers as string[]).push("./added.ts");
    assertEquals(await check("a", OPTIONS), RESULT);
  });

  it("does not take two broken texts for the same", async () => {
    const { through, asked } = checker();
    const check = through(createStore());
    await check('"\ud800"', OPTIONS);
    await check('"\ud801"', OPTIONS);
    assertEquals(asked.length, 2);
  });

  it("drops a project's longest unused results and leaves other projects alone", async () => {
    const store = createStore();
    const { through } = checker();
    await through(store)("a", OPTIONS);
    const limited = createStore(store.bytes * 2, store.bytes * 10);
    const { through: again, asked } = checker();
    await again(limited, { ...ONE, projectId: "two" })("a", OPTIONS);
    const check = again(limited);
    for (const source of ["a", "b", "a", "c"]) await check(source, OPTIONS);
    assertEquals(limited.bytes, store.bytes * 3);
    asked.length = 0;
    for (const source of ["a", "c", "b"]) await check(source, OPTIONS);
    await again(limited, { ...ONE, projectId: "two" })("a", OPTIONS);
    assertEquals(asked, ["analyze:b"]);
  });

  it("drops the project that waited longest when all need too much", async () => {
    const store = createStore();
    await checker().through(store)("a", OPTIONS);
    const limited = createStore(store.bytes, store.bytes * 2);
    const { through, asked } = checker();
    const visit = (projectId: string) => through(limited, { ...ONE, projectId })("a", OPTIONS);
    for (const project of ["one", "two", "one", "six"]) await visit(project);
    assertEquals(limited.bytes, store.bytes * 2);
    asked.length = 0;
    for (const project of ["one", "six", "two"]) await visit(project);
    assertEquals(asked.length, 1);
  });
});
