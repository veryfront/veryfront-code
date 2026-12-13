/**
 * es-module-lexer-backed implementation of the {@link ModuleLexer} contract.
 *
 * es-module-lexer@2 exports `init` as a Promise in its ESM build but older
 * typings expect a function. We tolerate both shapes (as the in-tree
 * src/transforms/esm/lexer.ts did).
 *
 * @module extensions/ext-bundler-esbuild/es-module-lexer
 */

import type { ImportSpecifier, ModuleLexer } from "veryfront/extensions/bundler";
// Bare specifier, mapped to the pinned npm package by this extension's
// deno.json -- as `esbuild` is. Writing the `npm:` specifier inline instead
// resolves only under Deno, which is what broke `deno task test:bun`.
import { init, parse } from "es-module-lexer";

/** es-module-lexer-backed {@link ModuleLexer} implementation. */
export class EsModuleLexer implements ModuleLexer {
  private initPromise: Promise<void> | null = null;

  async init(): Promise<void> {
    if (this.initPromise) {
      await this.initPromise;
      return;
    }
    const anyInit = init as unknown;
    this.initPromise = typeof anyInit === "function"
      ? (anyInit as () => Promise<void>)()
      : (anyInit as Promise<void>);
    await this.initPromise;
  }

  parse(code: string): readonly ImportSpecifier[] {
    const imports = parse(code)[0];
    restoreSpecifierNames(code, imports);
    return imports as readonly ImportSpecifier[];
  }
}

const QUOTED_WITHOUT_ESCAPES = /^(["'])[^"'\\\r\n]*\1$/;
const UNQUOTED_WITHOUT_ESCAPES = /^[^"'\\\r\n]*$/;

/**
 * es-module-lexer decodes each specifier with an indirect `eval` and swallows
 * the error, so where the runtime disallows code generation from strings every
 * import comes back without a name. A specifier without escape sequences is
 * its own source text, so the name is restored from there. One with escapes,
 * or a dynamic import whose argument is not a plain string literal, stays
 * unnamed, as the lexer reports a non-literal import.
 */
export function restoreSpecifierNames(
  code: string,
  specifiers: ReadonlyArray<{ n?: string; s: number; e: number; d: number }>,
): void {
  for (const specifier of specifiers) {
    if (specifier.n !== undefined || specifier.d === -2) continue;
    const raw = code.slice(specifier.s, specifier.e);
    if (specifier.d === -1) {
      if (UNQUOTED_WITHOUT_ESCAPES.test(raw)) specifier.n = raw;
    } else if (QUOTED_WITHOUT_ESCAPES.test(raw)) {
      specifier.n = raw.slice(1, -1);
    }
  }
}
