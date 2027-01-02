import {
  ArrayIsArray,
  ObjectGetOwnPropertyDescriptor,
  ReflectApply,
  ReflectOwnKeys,
  RegExpPrototypeExec,
  StringPrototypeIndexOf,
  StringPrototypeSlice,
  StringPrototypeStartsWith,
} from "./loader-intrinsics.ts";

export const CONFIG_PACKAGE_TARGET_NO_MATCH = Symbol("config-package-target-no-match");
export const CONFIG_PACKAGE_TARGET_INVALID = Symbol("config-package-target-invalid");
export const CONFIG_PACKAGE_TARGET_INVALID_CONFIG = Symbol("config-package-target-invalid-config");
const CONFIG_PACKAGE_TARGET_URL_SCHEME = /^[A-Za-z][A-Za-z\d+.-]*:/;
const CONFIG_PACKAGE_INTEGER_INDEX_KEY = /^(?:0|[1-9]\d{0,9})$/;
const CONFIG_PACKAGE_TARGET_ENCODED_SEPARATOR = /%2f|%5c/i;
const CONFIG_PACKAGE_TARGET_INVALID_SEGMENT =
  /(^|\\|\/)((\.|%2e)(\.|%2e)?|(n|%6e|%4e)(o|%6f|%4f)(d|%64|%44)(e|%65|%45)(_|%5f)(m|%6d|%4d)(o|%6f|%4f)(d|%64|%44)(u|%75|%55)(l|%6c|%4c)(e|%65|%45)(s|%73|%53))(\\|\/|$)/i;

export type ConfigPackageTarget =
  | string
  | null
  | typeof CONFIG_PACKAGE_TARGET_NO_MATCH
  | typeof CONFIG_PACKAGE_TARGET_INVALID
  | typeof CONFIG_PACKAGE_TARGET_INVALID_CONFIG;

function isConfigPackageIntegerIndexKey(key: string): boolean {
  if (
    ReflectApply(RegExpPrototypeExec, CONFIG_PACKAGE_INTEGER_INDEX_KEY, [key]) === null
  ) return false;
  return key.length < 10 || (key.length === 10 && key < "4294967295");
}

function configPackageSuffixIndex(queryIndex: number, fragmentIndex: number): number {
  if (queryIndex < 0) return fragmentIndex;
  if (fragmentIndex < 0) return queryIndex;
  if (queryIndex < fragmentIndex) return queryIndex;
  return fragmentIndex;
}

export function isValidConfigPackageTargetString(target: string): boolean {
  const queryIndex = ReflectApply(StringPrototypeIndexOf, target, ["?"]) as number;
  const fragmentIndex = ReflectApply(StringPrototypeIndexOf, target, ["#"]) as number;
  const suffixIndex = configPackageSuffixIndex(queryIndex, fragmentIndex);
  const targetPath = suffixIndex < 0
    ? target
    : ReflectApply(StringPrototypeSlice, target, [0, suffixIndex]) as string;
  if (ReflectApply(RegExpPrototypeExec, CONFIG_PACKAGE_TARGET_ENCODED_SEPARATOR, [targetPath])) {
    return false;
  }
  if (ReflectApply(StringPrototypeStartsWith, target, ["./"]) as boolean) {
    return ReflectApply(RegExpPrototypeExec, CONFIG_PACKAGE_TARGET_INVALID_SEGMENT, [
      ReflectApply(StringPrototypeSlice, target, [2]) as string,
    ]) === null;
  }
  return !(ReflectApply(StringPrototypeStartsWith, target, ["../"]) as boolean) &&
    !(ReflectApply(StringPrototypeStartsWith, target, ["/"]) as boolean) &&
    ReflectApply(RegExpPrototypeExec, CONFIG_PACKAGE_TARGET_URL_SCHEME, [target]) === null;
}

function isConfigPackageConditionActive(
  condition: string,
  conditions: readonly string[],
): boolean {
  if (condition === "default") return true;
  for (let index = 0; index < conditions.length; index += 1) {
    if (conditions[index] === condition) return true;
  }
  return false;
}

function configPackageArrayTarget(
  entry: readonly unknown[],
  conditions: readonly string[],
): ConfigPackageTarget {
  if (entry.length === 0) return null;
  let fallback: ConfigPackageTarget = CONFIG_PACKAGE_TARGET_NO_MATCH;
  for (let index = 0; index < entry.length; index += 1) {
    const target = configPackageTarget(entry[index], conditions);
    if (target === CONFIG_PACKAGE_TARGET_NO_MATCH) continue;
    if (target === CONFIG_PACKAGE_TARGET_INVALID_CONFIG) return target;
    if (target === CONFIG_PACKAGE_TARGET_INVALID || target === null) {
      fallback = target;
      continue;
    }
    return target;
  }
  return fallback;
}

function hasConfigPackageIntegerIndex(keys: readonly PropertyKey[]): boolean {
  for (const key of keys) {
    if (typeof key === "string" && isConfigPackageIntegerIndexKey(key)) {
      return true;
    }
  }
  return false;
}

export function configPackageTarget(
  entry: unknown,
  conditions: readonly string[],
): ConfigPackageTarget {
  if (typeof entry === "string") {
    return isValidConfigPackageTargetString(entry) ? entry : CONFIG_PACKAGE_TARGET_INVALID;
  }
  if (entry === null) return null;
  if (ArrayIsArray(entry)) {
    return configPackageArrayTarget(entry, conditions);
  }
  if (typeof entry !== "object") return CONFIG_PACKAGE_TARGET_INVALID;
  const keys = ReflectOwnKeys(entry);
  if (hasConfigPackageIntegerIndex(keys)) return CONFIG_PACKAGE_TARGET_INVALID_CONFIG;
  for (const key of keys) {
    if (typeof key !== "string" || !isConfigPackageConditionActive(key, conditions)) {
      continue;
    }
    const descriptor = ObjectGetOwnPropertyDescriptor(entry, key);
    if (!descriptor || !("value" in descriptor)) continue;
    const target = configPackageTarget(descriptor.value, conditions);
    if (target !== CONFIG_PACKAGE_TARGET_NO_MATCH) return target;
  }
  return CONFIG_PACKAGE_TARGET_NO_MATCH;
}

/** @internal */
export function __resolveNodeConfigPackageTargetForTests(
  entry: unknown,
  conditions: readonly string[],
): string | null {
  const target = configPackageTarget(entry, conditions);
  return typeof target === "string" ? target : null;
}
