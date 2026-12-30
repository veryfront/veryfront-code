import { IMPORT_SPECIFIER_LIMIT } from "#veryfront/errors/error-registry/module.ts";

// Project code can modify built-ins before a later module is resolved.
const ReflectApply = Reflect.apply;
const RegExpExec = RegExp.prototype.exec;
const StringLastIndexOf = String.prototype.lastIndexOf;
const StringSlice = String.prototype.slice;
const ObjectHasOwn = Object.hasOwn;
const DATA_SCHEME = /^data:/i;

/** Resolve slash prefixes without enumerating unrelated import-map entries. */
export function resolveImportMapPrefix(
  specifier: string,
  imports: Record<string, string>,
): string | null {
  // Data URLs carry inline content, not package paths. Exact mappings are
  // handled by callers before this prefix-only lookup.
  if (ReflectApply(RegExpExec, DATA_SCHEME, [specifier])) return null;

  // Prefix hashing copies a substring for every slash. Bound that work even
  // for a specifier made entirely of separators, without caching mutable maps.
  if (specifier.length > 8192) {
    throw IMPORT_SPECIFIER_LIMIT.create();
  }
  let end = specifier.length;
  while (end > 0) {
    end = ReflectApply(StringLastIndexOf, specifier, ["/", end - 1]);
    if (end < 0) break;
    const key = ReflectApply(StringSlice, specifier, [0, end + 1]);
    if (ObjectHasOwn(imports, key)) {
      return imports[key]! + ReflectApply(StringSlice, specifier, [end + 1]);
    }
  }
  return null;
}
