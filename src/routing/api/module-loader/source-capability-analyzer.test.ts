import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { BabelParseOnlyParser } from "@veryfront/ext-parser-babel/parser-only";
import { analyzeSourceCapabilities } from "./source-capability-analyzer.ts";

const parser = new BabelParseOnlyParser();

async function dynamicCodeGeneration(source: string): Promise<boolean> {
  const analysis = await analyzeSourceCapabilities(source, {}, parser);
  assert(analysis !== null, "source must parse");
  return analysis.hasDynamicCodeGeneration;
}

describe("analyzeSourceCapabilities: object literal bindings", () => {
  it("keeps property writes, spreads and class reassignments visible", async () => {
    const sources = [
      "const o = {}; o.run = eval; o.run('1');",
      "const a = { run: eval }; const b = { ...a }; b.run('1');",
      "let o = {}; o = class { static run = eval }; o.run('1');",
    ];
    for (const source of sources) {
      assertEquals(await dynamicCodeGeneration(source), true, source);
    }
    assertEquals(
      await dynamicCodeGeneration("const a = { run: () => 1 }; const b = { ...a }; b.run();"),
      false,
    );
  });
});

describe("analyzeSourceCapabilities: a property whose value reads itself", () => {
  it("finishes on benign self-reading properties", async () => {
    const sources = [
      "const o = {};\no.p = o.p || function () {};\no.p();\n",
      "const o = {};\no.p = o.p ? o.p : function () {};\no.p();\n",
      "const o = {};\no.a = o.b || function () {};\no.b = o.a;\no.b();\n",
      // The shape TypeScript emits for a namespace.
      "var ns;\n(function (ns) { ns.f = ns.f || function () {}; })(ns || (ns = {}));\nns.f();\n",
    ];
    for (const source of sources) {
      assertEquals(await dynamicCodeGeneration(source), false, source);
    }
  });

  it("still reports dynamic code generation reached through a self-reading property", async () => {
    const sources = [
      "const o = {};\no.p = o.p || eval;\no.p('1');\n",
      "const o = {};\no.p = o.p ? o.p : Function;\no.p('return 1')();\n",
      "const o = {};\no.a = o.b || eval;\no.b = o.a;\no.b('1');\n",
      "const o = {};\no.a = o.b || eval;\no.b = o.a;\no.a('1');\n",
      "const o = {};\nconst a = o.p || eval;\no.p = a;\no.p('1');\n",
      "const o = {};\nconst a = o.p || eval;\no.p = a;\na('1');\n",
      "const o = {};\no.p = o.p || function () {};\no.p = eval;\no.p('1');\n",
    ];
    for (const source of sources) {
      assertEquals(await dynamicCodeGeneration(source), true, source);
    }
  });

  it("still reports process.execve reached through a self-reading property", async () => {
    const source =
      "import process from 'node:process';\nconst o = {};\no.p = o.p || process.execve;\no.p('/bin/sh', [], {});\n";
    const guarded = await analyzeSourceCapabilities(source, {}, parser);
    const direct = await analyzeSourceCapabilities(
      "import process from 'node:process';\nprocess.execve('/bin/sh', [], {});\n",
      {},
      parser,
    );
    assert(guarded !== null && direct !== null, "sources must parse");
    assertEquals(guarded, direct);
  });
});
