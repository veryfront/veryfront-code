/**
 * Import specifier query/hash suffix splitting.
 *
 * @module transforms/shared/specifier-suffix
 */

const ReflectApply = Reflect.apply;
const MathMin = Math.min;
const StringIndexOf = String.prototype.indexOf;
const StringSlice = String.prototype.slice;

function stringIndexOf(value: string, search: string): number {
  return ReflectApply(StringIndexOf, value, [search]) as number;
}

function stringSlice(value: string, start: number, end?: number): string {
  return ReflectApply(StringSlice, value, end === undefined ? [start] : [start, end]) as string;
}

/** A specifier split into its path and its trailing `?query` / `#hash`. */
export interface SplitSpecifier {
  readonly path: string;
  readonly suffix: string;
}

/**
 * Split at the first `?` or `#`. In `@/a#b?c` the question mark belongs to
 * the fragment. Splitting there would leave `#b` on the path and prevent
 * resolution. Alias, nested-import and HTTP-cache resolvers share this rule.
 */
export function splitSpecifierSuffix(specifier: string): SplitSpecifier {
  const queryStart = stringIndexOf(specifier, "?");
  const hashStart = stringIndexOf(specifier, "#");
  const suffixStart = queryStart === -1
    ? hashStart
    : hashStart === -1
    ? queryStart
    : MathMin(queryStart, hashStart);

  if (suffixStart === -1) return { path: specifier, suffix: "" };
  return {
    path: stringSlice(specifier, 0, suffixStart),
    suffix: stringSlice(specifier, suffixStart),
  };
}
