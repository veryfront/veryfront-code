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

describe("analyzeSourceCapabilities: module value classifications", () => {
  it("retains classifications across supported source forms", async () => {
    const sources = [
      "import { getBuiltinModule as load } from 'node:process'; load('vm');",
      "import { getBuiltinModule as load } from 'process'; load('vm');",
      "import { getBuiltinModule as load } from 'node:process'; const alias = load; alias('vm');",
      "import { getBuiltinModule as load } from 'node:process'; load(name);",
      "import { 'getBuiltinModule' as load } from 'node:process'; load('vm');",
      "export { getBuiltinModule } from 'node:process';",
      "export { getBuiltinModule as load } from 'process';",
      "export * from 'node:process';",
      "const method = process.getBuiltinModule.call;",
      "import { getBuiltinModule as load } from 'process'; use(load[key]);",
      "export * as runtime from 'process';",
      "import { getBuiltinModule as load } from 'process'; export { load };",
      "['vm'].map(process.getBuiltinModule);",
      "const load = process.getBuiltinModule; ['vm'].map(load);",
      "const o = { load: process.getBuiltinModule }; o.load('vm');",
      "const o = {}; o.load = process.getBuiltinModule; o.load('vm');",
      "const use = (load) => load('vm'); use(process.getBuiltinModule);",
      "const loads = [process.getBuiltinModule]; loads[0]('vm');",
      "import { getBuiltinModule as load } from 'process'; use(load);",
      "const { getBuiltinModule: load } = process; ['vm'].map(load);",
      "import { getBuiltinModule as load } from 'process'; load.call(process, 'vm');",
      "import { getBuiltinModule as load } from 'process'; (load as any)?.('vm');",
      "import { getBuiltinModule as load } from 'process'; export default load;",
      "export { default as runtime } from 'node:process';",
      "export { 'getBuiltinModule' as load } from 'node:process';",
    ];
    for (const source of sources) {
      assertEquals(await dynamicCodeGeneration(source), true, source);
    }
  });

  it("retains module resolution classifications for value arguments", async () => {
    for (
      const source of [
        "['vm'].map(require);",
        "const load = require; ['vm'].map(load);",
        "const use = (load) => load('vm'); use(require);",
      ]
    ) {
      const analysis = await analyzeSourceCapabilities(source, {}, parser);
      assert(analysis !== null, "source must parse");
      assertEquals(analysis.hasUnconstrainedDynamicImport, true, source);
    }
  });

  it("preserves supported fixed calls and inert source forms", async () => {
    const sources = [
      "process.getBuiltinModule('node:async_hooks');",
      "process.getBuiltinModule('node:events');",
      "process.getBuiltinModule?.('node:events');",
      "process.getBuiltinModule.call(process, 'node:events');",
      "const load = process.getBuiltinModule; load('node:events');",
      "import { getBuiltinModule as load } from 'node:process'; load('node:events');",
      "import { getBuiltinModule as load } from 'process'; load('node:events');",
      "typeof process.getBuiltinModule === 'function' && process.getBuiltinModule('node:events');",
      "const supported = !!process.getBuiltinModule;",
      "const name = process.getBuiltinModule.name;",
      "const arity = process.getBuiltinModule.length;",
      "const load = process.getBuiltinModule; const name = load?.['name'];",
      "import { getBuiltinModule as load } from 'process'; const arity = (load as any).length;",
      "const load = process.getBuiltinModule; export const supported = typeof load === 'function';",
      "import { getBuiltinModule as load } from 'elsewhere'; load('vm');",
      "import type { getBuiltinModule as load } from 'node:process';",
      "export type { getBuiltinModule } from 'node:process';",
      "export { type getBuiltinModule } from 'node:process';",
      "export { env } from 'node:process';",
      "const require = (name) => name; ['vm'].map(require);",
      "const source = { constructor: 'ordinary' }; const key = 'constructor'; const { [key]: value } = source; use(value);",
      "require('node:events');",
      "require.resolve('node:events');",
      "const cache = require.cache;",
      "const supported = typeof require === 'function';",
      "import { type getBuiltinModule as Load } from 'node:process';",
    ];
    for (const source of sources) {
      const analysis = await analyzeSourceCapabilities(source, {}, parser);
      assert(analysis !== null, "source must parse");
      assertEquals(analysis.hasDynamicCodeGeneration, false, source);
      assertEquals(analysis.hasUnconstrainedDynamicImport, false, source);
    }
  });
});
