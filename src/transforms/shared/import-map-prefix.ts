/** Resolve slash prefixes without enumerating unrelated import-map entries. */
export function resolveImportMapPrefix(
  specifier: string,
  imports: Record<string, string>,
): string | null {
  // Data URLs carry inline content, not package paths. Exact mappings are
  // handled by callers before this prefix-only lookup.
  if (/^data:/i.test(specifier)) return null;

  // Prefix hashing copies a substring for every slash. Bound that work even
  // for a specifier made entirely of separators, without caching mutable maps.
  if (specifier.length > 8192) {
    throw new Error("Import specifier exceeds 8192 characters");
  }
  for (let end = specifier.lastIndexOf("/"); end >= 0; end = specifier.lastIndexOf("/", end - 1)) {
    const key = specifier.slice(0, end + 1);
    if (Object.hasOwn(imports, key)) return imports[key]! + specifier.slice(end + 1);
    if (end === 0) break;
  }
  return null;
}
