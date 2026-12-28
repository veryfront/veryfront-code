import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";
import {
  applyComputedDynamicImportPinning,
  applyImportEdits,
  initLexer,
  parseImportEdits,
  replaceImportSpecifiers,
} from "./import-edit.ts";

it("parses and edits a large HTTP module import list with bounded work", async () => {
  await initLexer();
  const code = Array.from(
    { length: 16000 },
    (_, i) => `import "https://example.test/modules/component-${i}.js";`,
  ).join("\n");
  const start = performance.now();
  const parsed = await parseImportEdits(code);
  assertEquals(parsed.imports.length, 16000);
  assertEquals(parsed.imports[15999]!.specifier, "https://example.test/modules/component-15999.js");
  const result = await replaceImportSpecifiers(
    code,
    (specifier) => specifier.replace("example.test", "cdn.test"),
  );
  assertEquals(result, code.replaceAll("example.test", "cdn.test"));
  assertEquals(performance.now() - start < 1000, true, "large import edits stay bounded");
});

it("keeps existing mask-like text and replacement metacharacters intact", async () => {
  const code = `const value = "__VFURL_0__";\nimport "https://example.test/$&/__VFURL_1__";`;
  const parsed = await parseImportEdits(code);
  assertEquals(parsed.imports[0]!.specifier, "https://example.test/$&/__VFURL_1__");
  assertEquals(
    await replaceImportSpecifiers(code, () => "./local.js"),
    `const value = "__VFURL_0__";\nimport "./local.js";`,
  );
});

it("lets an outer statement replacement contain nested import edits", async () => {
  const code = `const p = import("react", { with: { type: import("react-dom") } });`;
  const parsed = await parseImportEdits(code);
  assertEquals(
    applyImportEdits(
      parsed,
      new Map([
        [0, { statement: "Promise.resolve(null)" }],
        [1, { statement: `import("other")` }],
      ]),
    ),
    "const p = Promise.resolve(null);",
  );
  assertEquals(
    applyImportEdits(
      parsed,
      new Map([
        [1, { statement: `import("other")` }],
      ]),
    ),
    `const p = import("react", { with: { type: import("other") } });`,
  );
});

it("retains nested statement edits when only the outer specifier changes", async () => {
  const parsed = await parseImportEdits(
    `const p = import("react", { with: { type: import("react-dom") } });`,
  );
  assertEquals(
    applyImportEdits(
      parsed,
      new Map([
        [0, { specifier: "preact" }],
        [1, { statement: `import("other")` }],
      ]),
    ),
    `const p = import("preact", { with: { type: import("other") } });`,
  );
});

it("preserves nested computed imports while wrapping every expression", async () => {
  const parsed = await parseImportEdits("const loaded = import(await import(target));");
  const result = applyComputedDynamicImportPinning(parsed);
  assertEquals(
    result.slice(0, result.indexOf("\nfunction")),
    "const loaded = import(/*__vf_dependency_pinned__*/__veryfrontPinDynamicImport(await import(/*__vf_dependency_pinned__*/__veryfrontPinDynamicImport(target,import.meta.url,undefined)),import.meta.url,undefined));",
  );
});

it("assembles a large computed import list in one pass", async () => {
  const source = Array.from({ length: 16000 }, (_, i) => `const value${i} = import(target${i});`)
    .join("\n");
  const parsed = await parseImportEdits(source);
  const start = performance.now();
  const result = applyComputedDynamicImportPinning(parsed);
  assertEquals(result.split("/*__vf_dependency_pinned__*/").length - 1, 16000);
  assertEquals(result.includes("(target15999,import.meta.url,undefined)"), true);
  assertEquals(performance.now() - start < 3000, true, "computed import assembly stays bounded");
});
