import { parseBarePackageSpecifier } from "#veryfront/transforms/shared/package-specifier.ts";
import {
  ArrayIsArray,
  DecodeURIComponent,
  getOwnPropertyDescriptor,
  IntrinsicSet,
  ownKeys,
  ReflectApply,
  RegExpPrototypeExec,
  SetPrototypeAdd,
  SetPrototypeHas,
  stringEndsWith,
  stringIncludes,
  stringIndexOf,
  StringPrototypeReplaceAll,
  StringPrototypeSplit,
  StringPrototypeToLowerCase,
  stringSlice,
  stringStartsWith,
} from "./loader-intrinsics.ts";

/** Build the ESM export conditions a project package may match. */
export function createProjectEsmExportConditions(includeModuleSync: boolean): ReadonlySet<string> {
  const conditions = new IntrinsicSet(["deno", "node", "import"]);
  if (includeModuleSync) ReflectApply(SetPrototypeAdd, conditions, ["module-sync"]);
  return conditions;
}

export class InvalidProjectPackageTargetError extends TypeError {}

export function ownDataValue(
  value: Record<PropertyKey, unknown>,
  key: PropertyKey,
): { present: boolean; value?: unknown } {
  const descriptor = getOwnPropertyDescriptor(value, key);
  if (!descriptor || !("value" in descriptor)) return { present: false };
  return { present: true, value: descriptor.value };
}

export function isRecord(value: unknown): value is Record<PropertyKey, unknown> {
  return typeof value === "object" && value !== null && !ArrayIsArray(value);
}

/** Matches Node's array-index check for conditional export and import keys. */
function isArrayIndexPropertyKey(key: string): boolean {
  const numeric = +key;
  return `${numeric}` === key && numeric >= 0 && numeric < 4_294_967_295;
}

/** Select a local package target using Deno's active ESM export conditions. */
function selectConditionalProjectExport( // NOSONAR: package export resolver mirrors Node branching and is test-locked.
  conditions: ReadonlySet<string>,
  value: unknown,
  wildcard: string | undefined,
  allowExternal = false,
): string | null | undefined {
  if (value === null) return null;
  if (typeof value === "string") {
    return wildcard === undefined
      ? value
      : ReflectApply(StringPrototypeReplaceAll, value, ["*", wildcard]) as string;
  }
  if (ArrayIsArray(value)) {
    for (let index = 0; index < value.length; index++) { // NOSONAR: config-owned arrays may have poisoned iterators.
      let selected: string | null | undefined;
      try {
        selected = selectConditionalProjectExport(
          conditions,
          value[index],
          wildcard,
          allowExternal,
        );
      } catch (error) {
        if (error instanceof InvalidProjectPackageTargetError) continue;
        throw error;
      }
      if (typeof selected !== "string") continue;
      if (stringStartsWith(selected, "./")) {
        try {
          assertSafeProjectPackageTarget(selected, "array target");
          return selected;
        } catch (error) {
          if (error instanceof InvalidProjectPackageTargetError) continue;
          throw error;
        }
      }
      if (allowExternal && isExternalProjectPackageImportTarget(selected)) return selected;
    }
    return undefined;
  }
  if (!isRecord(value)) {
    throw new InvalidProjectPackageTargetError("Package export target is invalid");
  }

  const keys = ownKeys(value);
  // Node and Bun reject conditional maps whose keys are array indices before
  // matching any condition, so surface the invalid package configuration
  // instead of silently skipping the numeric key and selecting another branch.
  for (let index = 0; index < keys.length; index++) { // NOSONAR: ownKeys traversal must not invoke iterator hooks from package data.
    const key = keys[index];
    if (typeof key === "string" && isArrayIndexPropertyKey(key)) {
      throw new TypeError(
        "Package export conditions cannot contain numeric property keys",
      );
    }
  }
  for (let index = 0; index < keys.length; index++) { // NOSONAR: ownKeys traversal must not invoke iterator hooks from package data.
    const key = keys[index];
    if (typeof key !== "string") continue;
    if (
      key !== "default" &&
      ReflectApply(SetPrototypeHas, conditions, [key]) !== true
    ) continue;
    const candidate = ownDataValue(value, key);
    if (!candidate.present) continue;
    const selected = selectConditionalProjectExport(
      conditions,
      candidate.value,
      wildcard,
      allowExternal,
    );
    if (selected !== undefined) return selected;
  }
  return undefined;
}

/** Match a root, exact subpath, or wildcard package export without evaluating it. */
export function selectProjectPackageExport( // NOSONAR: native package-pattern selection is intentionally branch-explicit and covered.
  conditions: ReadonlySet<string>,
  exportsValue: unknown,
  subpath: string,
): string | null | undefined {
  if (!isRecord(exportsValue)) {
    return subpath === "."
      ? selectConditionalProjectExport(conditions, exportsValue, undefined)
      : undefined;
  }

  const keys = ownKeys(exportsValue);
  let hasSubpathMap = false;
  let hasConditionKey = false;
  for (let index = 0; index < keys.length; index++) { // NOSONAR: ownKeys traversal must not invoke iterator hooks from package data.
    const key = keys[index];
    if (typeof key !== "string") continue;
    if (stringStartsWith(key, ".")) hasSubpathMap = true;
    else hasConditionKey = true;
  }
  if (!hasSubpathMap) {
    return subpath === "."
      ? selectConditionalProjectExport(conditions, exportsValue, undefined)
      : undefined;
  }
  if (hasConditionKey) {
    throw new TypeError("Package exports cannot mix conditions and subpaths");
  }

  const exact = ownDataValue(exportsValue, subpath);
  if (exact.present) return selectConditionalProjectExport(conditions, exact.value, undefined);

  let bestKey: string | undefined;
  let bestWildcard: string | undefined;
  let bestPrefixLength = -1;
  for (let index = 0; index < keys.length; index++) { // NOSONAR: native wildcard precedence uses reverse-free indexed scanning.
    const key = keys[index];
    if (typeof key !== "string") continue;
    const star = stringIndexOf(key, "*");
    if (star < 0 || stringIndexOf(key, "*", star + 1) >= 0) continue;
    const prefix = stringSlice(key, 0, star);
    const suffix = stringSlice(key, star + 1);
    if (!stringStartsWith(subpath, prefix) || !stringEndsWith(subpath, suffix)) continue;
    // Native pattern matching requires a nonempty capture: "./feature*" must
    // not match "./feature" itself.
    if (subpath.length <= prefix.length + suffix.length) continue;
    if (
      prefix.length > bestPrefixLength ||
      (prefix.length === bestPrefixLength && key.length > (bestKey?.length ?? -1))
    ) {
      bestKey = key;
      bestPrefixLength = prefix.length;
      bestWildcard = stringSlice(subpath, prefix.length, subpath.length - suffix.length);
    }
  }
  if (bestKey === undefined || bestWildcard === undefined) return undefined;
  assertSafeProjectPackageWildcard(bestWildcard, subpath);
  const pattern = ownDataValue(exportsValue, bestKey);
  return pattern.present
    ? selectConditionalProjectExport(conditions, pattern.value, bestWildcard)
    : undefined;
}

export function selectProjectPackageImport( // NOSONAR: native package-import pattern selection is intentionally branch-explicit and covered.
  conditions: ReadonlySet<string>,
  importsValue: unknown,
  specifier: string,
): string | null | undefined {
  if (!isRecord(importsValue)) return undefined;
  const exact = ownDataValue(importsValue, specifier);
  if (exact.present) {
    return selectConditionalProjectExport(conditions, exact.value, undefined, true);
  }

  const keys = ownKeys(importsValue);
  let bestKey: string | undefined;
  let bestWildcard: string | undefined;
  let bestPrefixLength = -1;
  for (let index = 0; index < keys.length; index++) { // NOSONAR: native wildcard precedence uses reverse-free indexed scanning.
    const key = keys[index];
    if (typeof key !== "string" || !stringStartsWith(key, "#")) continue;
    const star = stringIndexOf(key, "*");
    if (star < 0 || stringIndexOf(key, "*", star + 1) >= 0) continue;
    const prefix = stringSlice(key, 0, star);
    const suffix = stringSlice(key, star + 1);
    if (!stringStartsWith(specifier, prefix) || !stringEndsWith(specifier, suffix)) continue;
    // Native pattern matching requires a nonempty capture: "#feature*" must
    // not match "#feature" itself.
    if (specifier.length <= prefix.length + suffix.length) continue;
    if (
      prefix.length > bestPrefixLength ||
      (prefix.length === bestPrefixLength && key.length > (bestKey?.length ?? -1))
    ) {
      bestKey = key;
      bestPrefixLength = prefix.length;
      bestWildcard = stringSlice(specifier, prefix.length, specifier.length - suffix.length);
    }
  }
  if (bestKey === undefined || bestWildcard === undefined) return undefined;
  assertSafeProjectPackageWildcard(bestWildcard, specifier);
  const pattern = ownDataValue(importsValue, bestKey);
  return pattern.present
    ? selectConditionalProjectExport(conditions, pattern.value, bestWildcard, true)
    : undefined;
}

export function isExternalProjectPackageImportTarget(target: string): boolean {
  if (stringStartsWith(target, "node:")) return true;
  if (stringStartsWith(target, "#")) return false;
  // Native package-imports resolution rejects a dot-relative target such as
  // "../outside.js" as an invalid target; parseBarePackageSpecifier would
  // otherwise classify it as package "..", and the fallback resolver would
  // load a file outside the package as if it were an external dependency.
  if (stringStartsWith(target, ".")) return false;
  const parsed = parseBarePackageSpecifier(target);
  return parsed?.version === null &&
    isValidProjectPackageSpecifier(parsed);
}

const ENCODED_PACKAGE_PATH_SEPARATOR = /%2f|%5c/i;

/**
 * Match Node's package-name and subpath validation: a dot-prefixed name, a
 * name containing "%" or "\\", and a subpath with an encoded separator are
 * rejected before any manifest lookup, so staging never loads a
 * `node_modules` entry the original project resolver would have refused.
 */
export function isValidProjectPackageSpecifier(
  parsed: Readonly<{ packageName: string; subpath: string | null }>,
): boolean {
  if (
    stringStartsWith(parsed.packageName, ".") ||
    stringIncludes(parsed.packageName, "%") ||
    stringIncludes(parsed.packageName, "\\") ||
    stringIncludes(parsed.packageName, "?") ||
    stringIncludes(parsed.packageName, "#")
  ) {
    return false;
  }
  return parsed.subpath === null ||
    ReflectApply(RegExpPrototypeExec, ENCODED_PACKAGE_PATH_SEPARATOR, [parsed.subpath]) === null;
}

/**
 * Match native pattern-match validation: a wildcard capture whose decoded
 * segments are dot, dot-dot, or `node_modules` makes the specifier
 * invalid, so staging must refuse it instead of resolving a target native
 * package resolution would never load. A capture may span `/` -- each
 * segment is validated on its own.
 */
function assertSafeProjectPackageWildcard(capture: string, specifier: string): void {
  const portableCapture = ReflectApply(StringPrototypeReplaceAll, capture, [
    "\\",
    "/",
  ]) as string;
  const segments = ReflectApply(StringPrototypeSplit, portableCapture, ["/"]) as string[];
  for (let index = 0; index < segments.length; index++) { // NOSONAR: decoded path validation must avoid project-controlled iterators.
    const segment = segments[index];
    if (segment === undefined || segment === "") continue;
    let decoded: string;
    try {
      decoded = ReflectApply(DecodeURIComponent, undefined, [segment]) as string;
    } catch {
      throw new TypeError(`Package import "${specifier}" contains an invalid path segment`);
    }
    const normalized = ReflectApply(StringPrototypeToLowerCase, decoded, []) as string;
    if (
      normalized === "." || normalized === ".." || normalized === "node_modules" ||
      stringIncludes(decoded, "/") || stringIncludes(decoded, "\\")
    ) {
      throw new TypeError(`Package import "${specifier}" contains a forbidden path segment`);
    }
  }
}

export function assertSafeProjectPackageTarget(target: string, specifier: string): void {
  const suffixStart = (() => {
    const query = stringIndexOf(target, "?");
    const fragment = stringIndexOf(target, "#");
    if (query < 0) return fragment;
    if (fragment < 0) return query;
    return Math.min(query, fragment);
  })();
  const path = suffixStart < 0 ? target : stringSlice(target, 0, suffixStart);
  const portablePath = ReflectApply(StringPrototypeReplaceAll, stringSlice(path, 2), [
    "\\",
    "/",
  ]) as string;
  const segments = ReflectApply(StringPrototypeSplit, portablePath, ["/"]) as string[];
  for (let index = 0; index < segments.length; index++) { // NOSONAR: decoded path validation must avoid project-controlled iterators.
    const segment = segments[index];
    if (segment === undefined) continue;
    let decoded: string;
    try {
      decoded = ReflectApply(DecodeURIComponent, undefined, [segment]) as string;
    } catch {
      throw new InvalidProjectPackageTargetError(
        `Package import "${specifier}" contains an invalid path segment`,
      );
    }
    const normalized = ReflectApply(StringPrototypeToLowerCase, decoded, []) as string;
    if (
      normalized === "." || normalized === ".." || normalized === "node_modules" ||
      stringIncludes(decoded, "/") || stringIncludes(decoded, "\\")
    ) {
      throw new InvalidProjectPackageTargetError(
        `Package import "${specifier}" contains a forbidden path segment`,
      );
    }
  }
}
