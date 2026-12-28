import { resolveImportMapPrefix } from "#veryfront/transforms/shared/import-map-prefix.ts";
import type { ImportMapConfig } from "./types.ts";
import { resolveEsmShThroughImportMap } from "#veryfront/transforms/shared/esm-sh-import-map.ts";

export function resolveImport(
  specifier: string,
  importMap: ImportMapConfig,
  scope?: string,
): string {
  const scopedImports = scope ? importMap.scopes?.[scope] : undefined;

  const scopedExact = scopedImports?.[specifier];
  if (scopedExact) return scopedExact;

  const esmShMapping = resolveEsmShThroughImportMap(
    specifier,
    scopedImports,
    undefined,
  );
  if (esmShMapping) return esmShMapping;

  const globalExact = importMap.imports?.[specifier];
  if (globalExact) return globalExact;

  const globalEsmShMapping = resolveEsmShThroughImportMap(
    specifier,
    undefined,
    importMap.imports,
  );
  if (globalEsmShMapping) return globalEsmShMapping;

  if (specifier.endsWith(".js") || specifier.endsWith(".mjs") || specifier.endsWith(".cjs")) {
    const base = specifier.replace(/\.(m|c)?js$/, "");
    const mapped = importMap.imports?.[base];
    if (mapped) return mapped;
  }

  const prefix = resolveImportMapPrefix(specifier, importMap.imports ?? {});
  if (prefix !== null) return prefix;

  return specifier;
}
