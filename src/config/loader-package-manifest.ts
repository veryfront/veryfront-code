import { dirname, join } from "#veryfront/compat/path/index.ts";
import { isNotFoundError } from "#veryfront/platform/compat/fs.ts";
import {
  ArrayIsArray,
  JSONParse,
  ObjectGetOwnPropertyDescriptor,
  ReflectApply,
  ReflectOwnKeys,
  type RuntimeReflectionRecord,
  StringPrototypeEndsWith,
  StringPrototypeIndexOf,
  StringPrototypeReplaceAll,
  StringPrototypeSlice,
  StringPrototypeStartsWith,
} from "./loader-intrinsics.ts";
import {
  CONFIG_PACKAGE_TARGET_INVALID,
  CONFIG_PACKAGE_TARGET_INVALID_CONFIG,
  CONFIG_PACKAGE_TARGET_NO_MATCH,
  type ConfigPackageTarget,
  configPackageTarget,
  isValidConfigPackageTargetString,
} from "./loader-package-target.ts";

interface ConfigPackageScope {
  readonly directory: string;
  readonly manifest: RuntimeReflectionRecord;
}

type ConfigPackageReadFileSync = (path: string, encoding: "utf8") => string;

export function configPackageOwnValue(record: RuntimeReflectionRecord, key: string): unknown {
  const descriptor = ObjectGetOwnPropertyDescriptor(record, key);
  return descriptor && "value" in descriptor ? descriptor.value : undefined;
}

export function stripConfigPackageManifestBom(source: string): string {
  return (ReflectApply(StringPrototypeStartsWith, source, ["\uFEFF"]) as boolean)
    ? ReflectApply(StringPrototypeSlice, source, [1]) as string
    : source;
}

export function findConfigPackageScope(
  modulePath: string,
  readFileSync: ConfigPackageReadFileSync,
): ConfigPackageScope | null {
  let current = dirname(modulePath);
  while (true) {
    try {
      const manifest = JSONParse(
        stripConfigPackageManifestBom(readFileSync(join(current, "package.json"), "utf8")),
      );
      if (typeof manifest !== "object" || manifest === null || ArrayIsArray(manifest)) {
        throw new TypeError("Config package manifest must contain a JSON object");
      }
      return { directory: current, manifest };
    } catch (error) {
      if (!isNotFoundError(error)) throw error;
    }
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

export function configPackageMapTarget(
  map: unknown,
  specifier: string,
  conditions: readonly string[],
): ConfigPackageTarget {
  if (typeof map !== "object" || map === null || ArrayIsArray(map)) {
    return CONFIG_PACKAGE_TARGET_NO_MATCH;
  }
  const exact = ObjectGetOwnPropertyDescriptor(map, specifier);
  if (exact && "value" in exact) return configPackageTarget(exact.value, conditions);

  let bestKey: string | undefined;
  let bestPrefixLength = -1;
  const considerPatternKey = (key: string): void => {
    const star = ReflectApply(StringPrototypeIndexOf, key, ["*"]) as number;
    if (star < 0) return;
    if ((ReflectApply(StringPrototypeIndexOf, key, ["*", star + 1]) as number) >= 0) return;
    const prefix = ReflectApply(StringPrototypeSlice, key, [0, star]) as string;
    const suffix = ReflectApply(StringPrototypeSlice, key, [star + 1]) as string;
    if (!(ReflectApply(StringPrototypeStartsWith, specifier, [prefix]) as boolean)) return;
    if (!(ReflectApply(StringPrototypeEndsWith, specifier, [suffix]) as boolean)) return;
    if (
      specifier.length < key.length ||
      prefix.length < bestPrefixLength ||
      (prefix.length === bestPrefixLength && bestKey !== undefined && key.length <= bestKey.length)
    ) {
      return;
    }
    bestKey = key;
    bestPrefixLength = prefix.length;
  };
  for (const key of ReflectOwnKeys(map)) {
    if (typeof key !== "string") continue;
    considerPatternKey(key);
  }
  if (bestKey === undefined) return CONFIG_PACKAGE_TARGET_NO_MATCH;

  const star = ReflectApply(StringPrototypeIndexOf, bestKey, ["*"]) as number;
  const suffixLength = bestKey.length - star - 1;
  const captured = ReflectApply(StringPrototypeSlice, specifier, [
    star,
    suffixLength === 0 ? undefined : -suffixLength,
  ]) as string;
  const pattern = ObjectGetOwnPropertyDescriptor(map, bestKey);
  if (!pattern || !("value" in pattern)) return CONFIG_PACKAGE_TARGET_NO_MATCH;
  const target = configPackageTarget(pattern.value, conditions);
  if (typeof target !== "string") return target;
  const substituted = ReflectApply(StringPrototypeReplaceAll, target, ["*", captured]) as string;
  return isValidConfigPackageTargetString(substituted)
    ? substituted
    : CONFIG_PACKAGE_TARGET_INVALID;
}

export function configPackageExportsTarget(
  exports: unknown,
  subpath: string,
  conditions: readonly string[],
): ConfigPackageTarget {
  if (exports !== null && typeof exports === "object" && !ArrayIsArray(exports)) {
    let hasSubpathKey = false;
    let hasConditionKey = false;
    const classifyExportKeys = (): void => {
      for (const key of ReflectOwnKeys(exports)) {
        if (typeof key !== "string") continue;
        if (ReflectApply(StringPrototypeStartsWith, key, ["."]) as boolean) {
          hasSubpathKey = true;
        } else {
          hasConditionKey = true;
        }
      }
    };
    classifyExportKeys();
    if (hasSubpathKey && hasConditionKey) return CONFIG_PACKAGE_TARGET_INVALID_CONFIG;
    if (hasSubpathKey) return configPackageMapTarget(exports, subpath, conditions);
  }
  return subpath === "."
    ? configPackageTarget(exports, conditions)
    : CONFIG_PACKAGE_TARGET_NO_MATCH;
}

export function configPackageResolutionError(
  specifier: string,
  code: "ERR_PACKAGE_IMPORT_NOT_DEFINED" | "ERR_PACKAGE_PATH_NOT_EXPORTED",
): Error & { code: string } {
  const error = new Error(`Config package resolution escaped its package for "${specifier}"`) as
    & Error
    & { code: string };
  error.code = code;
  return error;
}

export function configPackageInvalidTarget(specifier: string): Error & { code: string } {
  const error = new Error(`Invalid ESM package import target for "${specifier}"`) as Error & {
    code: string;
  };
  error.code = "ERR_INVALID_PACKAGE_TARGET";
  return error;
}

export function configPackageInvalidConfig(specifier: string): Error & { code: string } {
  const error = new Error(`Invalid ESM package configuration for "${specifier}"`) as Error & {
    code: string;
  };
  error.code = "ERR_INVALID_PACKAGE_CONFIG";
  return error;
}

export function configPackageInvalidSpecifier(specifier: string): Error & { code: string } {
  const error = new TypeError(`Invalid package import specifier "${specifier}"`) as TypeError & {
    code: string;
  };
  error.code = "ERR_INVALID_MODULE_SPECIFIER";
  return error;
}

export function isInvalidConfigPackageImportSpecifier(specifier: string): boolean {
  return specifier === "#" ||
    (ReflectApply(StringPrototypeStartsWith, specifier, ["#/"]) as boolean) ||
    (ReflectApply(StringPrototypeEndsWith, specifier, ["/"]) as boolean);
}

export function readConfigPackageRootImportTarget(
  specifier: string,
  moduleScope: ConfigPackageScope | null,
  conditions: readonly string[],
): { target: string; directory: string } {
  if (isInvalidConfigPackageImportSpecifier(specifier)) {
    throw configPackageInvalidSpecifier(specifier);
  }
  const imports = moduleScope ? configPackageOwnValue(moduleScope.manifest, "imports") : undefined;
  const target = configPackageMapTarget(
    imports,
    specifier,
    conditions,
  );
  if (target === CONFIG_PACKAGE_TARGET_INVALID_CONFIG) {
    throw configPackageInvalidConfig(specifier);
  }
  if (target === CONFIG_PACKAGE_TARGET_INVALID) throw configPackageInvalidTarget(specifier);
  if (moduleScope === null || target === null || target === CONFIG_PACKAGE_TARGET_NO_MATCH) {
    throw configPackageResolutionError(specifier, "ERR_PACKAGE_IMPORT_NOT_DEFINED");
  }
  return { target, directory: moduleScope.directory };
}
