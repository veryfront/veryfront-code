import type { ModuleLexer } from "#veryfront/extensions/bundler/module-lexer.ts";
import { assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { rewriteDynamicProjectConfigImports } from "./loader-bun-dynamic-imports.ts";

describe("Bun config dynamic import rewriting", () => {
  it("leaves a config with no dynamic imports unchanged", async () => {
    const source = "export default {};\n";
    const getLexer = (): Promise<ModuleLexer> => Promise.resolve({ parse: () => [] });
    assertEquals(await rewriteDynamicProjectConfigImports(source, "observer", getLexer), source);
  });

  it("preserves a hashbang and wraps the dynamic import argument and result", async () => {
    const hashbang = "#!/usr/bin/env bun\n";
    const expression = "import(specifier)";
    const source = hashbang + `export const load = () => ${expression};\n`;
    const start = source.indexOf(expression);
    const argumentStart = start + "import(".length;
    const getLexer = (): Promise<ModuleLexer> =>
      Promise.resolve({
        parse: () => [{
          n: undefined,
          s: argumentStart,
          e: argumentStart + "specifier".length,
          ss: start,
          se: start + expression.length,
          d: start + "import".length,
          a: -1,
        }],
      });

    const rewritten = await rewriteDynamicProjectConfigImports(source, "observer", getLexer);
    assertEquals(
      rewritten.startsWith(`${hashbang}import observer from "data:text/javascript,`),
      true,
    );
    assertStringIncludes(
      rewritten,
      "export const load = () => observer.settle(import(observer.resolve(specifier)));\n",
    );
  });
});
