import type { ModuleLexer } from "#veryfront/extensions/bundler/module-lexer.ts";
import {
  EncodeURIComponent,
  IntrinsicMap,
  JSONStringify,
  mapGet,
  mapSet,
  ReflectApply,
  stringIndexOf,
  stringSlice,
  stringStartsWith,
} from "./loader-intrinsics.ts";

function rewriteDynamicConfigImportRanges(
  source: string,
  observerKey: string,
  argumentOpeningCounts: Map<number, number>,
  argumentClosingCounts: Map<number, number>,
  importOpeningCounts: Map<number, number>,
  importClosingCounts: Map<number, number>,
): string {
  // Insert wrappers against offsets in the original source. Dynamic imports
  // can nest, so rewriting one expression first would invalidate the lexer's
  // range for its containing import even when records are visited in reverse.
  let rewritten = "";
  let sourceOffset = 0;
  for (let position = 0; position <= source.length; position++) {
    const argumentOpeningCount = mapGet(argumentOpeningCounts, position) ?? 0;
    const argumentClosingCount = mapGet(argumentClosingCounts, position) ?? 0;
    const importOpeningCount = mapGet(importOpeningCounts, position) ?? 0;
    const importClosingCount = mapGet(importClosingCounts, position) ?? 0;
    if (
      argumentOpeningCount === 0 && argumentClosingCount === 0 &&
      importOpeningCount === 0 && importClosingCount === 0
    ) continue;
    rewritten += stringSlice(source, sourceOffset, position);
    for (let index = 0; index < importClosingCount; index++) rewritten += ")";
    for (let index = 0; index < argumentClosingCount; index++) rewritten += ")";
    for (let index = 0; index < importOpeningCount; index++) {
      rewritten += `${observerKey}.settle(`;
    }
    for (let index = 0; index < argumentOpeningCount; index++) {
      rewritten += `${observerKey}.resolve(`;
    }
    sourceOffset = position;
  }
  rewritten += stringSlice(source, sourceOffset);

  return rewritten;
}

export async function rewriteDynamicProjectConfigImports(
  source: string,
  observerKey: string,
  getConfigModuleLexer: () => Promise<ModuleLexer>,
): Promise<string> {
  const lexer = await getConfigModuleLexer();
  await lexer.init?.();

  const imports = lexer.parse(source);
  const argumentOpeningCounts = new IntrinsicMap<number, number>();
  const argumentClosingCounts = new IntrinsicMap<number, number>();
  const importOpeningCounts = new IntrinsicMap<number, number>();
  const importClosingCounts = new IntrinsicMap<number, number>();
  let hasDynamicImport = false;
  for (let index = 0; index < imports.length; index++) { // NOSONAR: lexer result traversal must not invoke project-controlled iterators.
    const imported = imports[index];
    if (!imported || imported.d < 0) continue;
    hasDynamicImport = true;
    mapSet(
      argumentOpeningCounts,
      imported.s,
      (mapGet(argumentOpeningCounts, imported.s) ?? 0) + 1,
    );
    mapSet(
      argumentClosingCounts,
      imported.e,
      (mapGet(argumentClosingCounts, imported.e) ?? 0) + 1,
    );
    mapSet(
      importOpeningCounts,
      imported.ss,
      (mapGet(importOpeningCounts, imported.ss) ?? 0) + 1,
    );
    mapSet(
      importClosingCounts,
      imported.se,
      (mapGet(importClosingCounts, imported.se) ?? 0) + 1,
    );
  }
  if (!hasDynamicImport) return source;

  const rewritten = rewriteDynamicConfigImportRanges(
    source,
    observerKey,
    argumentOpeningCounts,
    argumentClosingCounts,
    importOpeningCounts,
    importClosingCounts,
  );

  // The generated import binding is chosen absent from the authored source,
  // and its data module reads the real host global in its own lexical scope.
  // Authored declarations named `globalThis`, `Function`, or `eval` therefore
  // cannot shadow the observer reference used by the rewritten config.
  const serializedObserverKey = ReflectApply(JSONStringify, JSON, [observerKey]) as string;
  const bridgeSource = `export default globalThis[${serializedObserverKey}];\n`;
  const bridgeUrl = `data:text/javascript,${ReflectApply(EncodeURIComponent, undefined, [
    bridgeSource,
  ]) as string}`;
  const bridgeImport = `import ${observerKey} from ${ReflectApply(JSONStringify, JSON, [
    bridgeUrl,
  ]) as string};\n`;
  if (!stringStartsWith(rewritten, "#!")) return bridgeImport + rewritten;
  const hashbangEnd = stringIndexOf(rewritten, "\n");
  if (hashbangEnd < 0) return `${rewritten}\n${bridgeImport}`;
  return stringSlice(rewritten, 0, hashbangEnd + 1) + bridgeImport +
    stringSlice(rewritten, hashbangEnd + 1);
}
