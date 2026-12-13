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

const STRING_LITERAL = /^"(?:[^"\\\r\n]|\\[\s\S])*"$|^'(?:[^'\\\r\n]|\\[\s\S])*'$/;

/**
 * es-module-lexer decodes each specifier with an indirect `eval` and swallows
 * the error, so where the runtime disallows code generation from strings every
 * import comes back without a name. A string-literal specifier without escape
 * sequences is its own source text, so its name is restored from there. One
 * with escape sequences cannot be decoded here and throws: returning it
 * unnamed would report a literal import as a non-literal one. A dynamic import
 * whose argument is not a string literal stays unnamed, as the lexer reports
 * it.
 */
export function restoreSpecifierNames(
  code: string,
  specifiers: ReadonlyArray<{ n?: string; s: number; e: number; d: number }>,
): void {
  for (let index = 0; index < specifiers.length; index++) { // NOSONAR: callers may run with a replaced array iterator; traversal must stay index-based.
    const specifier = specifiers[index]!;
    if (specifier.n !== undefined || specifier.d === -2) continue;
    const raw = code.slice(specifier.s, specifier.e);
    // A static specifier spans the text between its quotes; a dynamic one
    // spans the whole argument expression.
    const isDynamic = specifier.d > -1;
    if (isDynamic && !STRING_LITERAL.test(raw)) continue;
    const text = isDynamic ? raw.slice(1, -1) : raw;
    if (text.includes("\\")) {
      throw new TypeError(
        `Cannot decode import specifier ${raw} at offset ${specifier.s}: it uses escape ` +
          "sequences and this runtime disallows code generation from strings. " +
          "Write the specifier without escape sequences.",
      );
    }
    specifier.n = text;
  }
}
