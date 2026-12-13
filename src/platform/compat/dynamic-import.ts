/**
 * Opaque dynamic import helper.
 *
 * Uses `new Function` to hide the `import()` call from static analysis
 * by bundlers and `deno compile`, preventing them from tracing into
 * the imported specifier.
 *
 * @module platform/compat
 */

type OpaqueImport = <T = unknown>(specifier: string) => Promise<T>;

/**
 * Wrap an import-function builder so it runs on first use, not at module
 * load. Loading this module then never generates code from a string, and a
 * runtime that disallows that (V8 `--disallow-code-generation-from-strings`)
 * can load every module that imports this one; only a call rejects, with the
 * runtime's `EvalError`. A failed build is retried on the next call.
 */
export function createLazyDynamicImport(build: () => OpaqueImport): OpaqueImport {
  let opaqueImport: OpaqueImport | undefined;
  // async, so a refused build is a rejection and never a synchronous throw.
  return async function dynamicImport<T = unknown>(specifier: string): Promise<T> {
    opaqueImport ??= build();
    return await opaqueImport<T>(specifier);
  };
}

export const dynamicImport: OpaqueImport = createLazyDynamicImport(
  () => new Function("specifier", "return import(specifier)") as OpaqueImport,
);
