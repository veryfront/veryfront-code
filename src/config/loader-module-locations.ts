import { extname, isAbsolute, toFileUrl } from "#veryfront/compat/path/index.ts";
import {
  ArrayIsArray,
  JSONParse,
  JSONStringify,
  ReflectApply,
  StringPrototypeIndexOf,
  StringPrototypeSlice,
  StringPrototypeStartsWith,
} from "./loader-intrinsics.ts";
import { configCodeLiteral } from "./loader-resolve-error.ts";

export function isLocalProjectConfigSpecifier(specifier: string): boolean {
  return specifier === "." || specifier === ".." ||
    ReflectApply(StringPrototypeStartsWith, specifier, ["./"]) as boolean ||
    ReflectApply(StringPrototypeStartsWith, specifier, ["../"]) as boolean ||
    isAbsolute(specifier);
}

function configSpecifierSuffixStart(query: number, fragment: number): number {
  if (query < 0) return fragment;
  if (fragment < 0) return query;
  if (query < fragment) return query;
  return fragment;
}

export function resolveConfigImportMetaUrl(specifier: string, moduleUrl: string): string | null {
  const query = ReflectApply(StringPrototypeIndexOf, specifier, ["?"]) as number;
  const fragment = ReflectApply(StringPrototypeIndexOf, specifier, ["#"]) as number;
  const suffixStart = configSpecifierSuffixStart(query, fragment);
  const path = suffixStart < 0
    ? specifier
    : ReflectApply(StringPrototypeSlice, specifier, [0, suffixStart]) as string;
  if (isAbsolute(path)) {
    const suffix = suffixStart < 0
      ? ""
      : ReflectApply(StringPrototypeSlice, specifier, [suffixStart]) as string;
    const href = ReflectApply(StringPrototypeStartsWith, path, ["/"]) as boolean
      ? new URL(path, "file://").href
      : toFileUrl(path).href;
    return `${href}${suffix}`;
  }
  if (
    isLocalProjectConfigSpecifier(specifier) ||
    /^[A-Za-z][A-Za-z\d+.-]*:/.test(specifier)
  ) {
    try {
      return new URL(specifier, moduleUrl).href;
    } catch {
      return null;
    }
  }
  return null;
}

export function configSourceLoader(path: string): "js" | "jsx" | "ts" | "tsx" {
  switch (extname(path)) {
    case ".tsx":
      return "tsx";
    case ".ts":
    case ".mts":
    case ".cts":
      return "ts";
    case ".jsx":
      return "jsx";
    default:
      return "js";
  }
}

export function configRequireModulePath(specifier: string, modulePath: string): string {
  return JSONStringify([specifier, toFileUrl(modulePath).href]);
}

export function configRequireModuleSource(path: string): string {
  const binding = JSONParse(path);
  if (
    !ArrayIsArray(binding) || binding.length !== 2 ||
    typeof binding[0] !== "string" || typeof binding[1] !== "string"
  ) {
    throw new TypeError("Staged CommonJS require binding is invalid");
  }
  return [
    'import { createRequire as __veryfrontCreateRequire } from "node:module";',
    `module.exports = __veryfrontCreateRequire(${configCodeLiteral(binding[1])})(${
      configCodeLiteral(binding[0])
    });`,
  ].join("\n");
}

export function isConfigSourceModule(path: string): boolean {
  switch (extname(path)) {
    case ".cjs":
    case ".cts":
    case ".js":
    case ".jsx":
    case ".mjs":
    case ".mts":
    case ".ts":
    case ".tsx":
      return true;
    default:
      return false;
  }
}
