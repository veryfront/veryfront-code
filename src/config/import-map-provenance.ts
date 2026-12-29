/** Defaults remain useful for browser delivery, but are not authored package overrides. */
const inheritedImports = new WeakMap<object, Readonly<Record<string, string>>>();

/**
 * Keep the imports object when passing merged configuration to a build.
 * Cloning or serializing it drops provenance and makes every entry explicit.
 */
export function recordDefaultImports(
  imports: Record<string, string>,
  defaults: Readonly<Record<string, string>>,
  authored: Readonly<Record<string, string>> = {},
): void {
  const explicit = authoredImports(authored);
  inheritedImports.set(
    imports,
    Object.fromEntries(Object.entries(defaults).filter(([key]) => !Object.hasOwn(explicit, key))),
  );
}

/** Retain explicit overrides, including an override equal to the framework default. */
export function authoredImports(
  imports: Record<string, string> = {},
): Record<string, string> {
  const defaults = inheritedImports.get(imports);
  if (!defaults) return imports;
  return Object.fromEntries(
    Object.entries(imports).filter(([key, value]) => defaults[key] !== value),
  );
}
