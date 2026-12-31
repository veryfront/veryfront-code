/**
 * Import Rewriting Utilities for SSR Module Loader
 *
 * Pure functions that rewrite import specifiers in transformed code
 * to use hashed temp file paths (file:// URLs).
 *
 * @module module-system/react-loader/ssr-module-loader/import-rewriter
 */

import { sourceModulePath } from "#veryfront/transforms/import-rewriter/url-builder.ts";
import { replaceSpecifiers } from "#veryfront/transforms/esm/lexer.ts";

const reflectApply = Reflect.apply;
const arrayJoin = Array.prototype.join;
const mapConstructor = Map;
const mapForEach = Map.prototype.forEach;
const mapGet = Map.prototype.get;
const mapSet = Map.prototype.set;
const regexpTest = RegExp.prototype.test;
const stringEndsWith = String.prototype.endsWith;
const stringLastIndexOf = String.prototype.lastIndexOf;
const stringReplace = String.prototype.replace;
const stringRepeat = String.prototype.repeat;
const stringSplit = String.prototype.split;
const stringStartsWith = String.prototype.startsWith;
const stringSubstring = String.prototype.substring;

function startsWithString(value: string, prefix: string): boolean {
  return reflectApply(stringStartsWith, value, [prefix]) as boolean;
}

function substringString(value: string, start: number, end?: number): string {
  return reflectApply(
    stringSubstring,
    value,
    end === undefined ? [start] : [start, end],
  ) as string;
}

function splitNonEmpty(value: string): string[] {
  const parts = reflectApply(stringSplit, value, ["/"]) as string[];
  const nonEmpty: string[] = [];
  for (let index = 0; index < parts.length; index++) {
    const part = parts[index];
    if (part) nonEmpty[nonEmpty.length] = part;
  }
  return nonEmpty;
}

function getMapValue(map: Map<string, string>, key: string): string | undefined {
  return reflectApply(mapGet, map, [key]) as string | undefined;
}

function setMapValue(map: Map<string, string>, key: string, value: string): void {
  reflectApply(mapSet, map, [key, value]);
}

// Cross-project SSR imports retain their authored spelling. Resolve them
// together so that an earlier compatibility alias cannot consume a later import.
export function rewriteCrossProjectImports(
  transformed: string,
  paths: Map<string, string>,
): Promise<string> {
  return rewriteMaterializedImports(transformed, paths, (specifier) => ({
    exact: [specifier],
    aliases: [toJsExtension(specifier)],
  }));
}

/**
 * Rewrite local imports to use hashed temp paths.
 * This ensures each content version uses its own cached module file.
 */
export async function rewriteLocalImports(
  transformed: string,
  localImportPaths: Map<string, string>,
  fromFilePath: string,
  projectDir: string,
): Promise<string> {
  const normalizedProjectDir = reflectApply(stringReplace, projectDir, [/\/$/, ""]) as string;
  const lastSlash = reflectApply(stringLastIndexOf, fromFilePath, ["/"]) as number;
  const fromFileDir = substringString(fromFilePath, 0, lastSlash);
  const fromRelativeDir = startsWithString(fromFileDir, normalizedProjectDir)
    ? substringString(fromFileDir, normalizedProjectDir.length + 1)
    : fromFileDir;

  return await rewriteMaterializedImports(
    transformed,
    localImportPaths,
    (path) => buildImportPatterns(path, fromRelativeDir, normalizedProjectDir),
  );
}

interface ImportPatterns {
  exact: string[];
  aliases: string[];
}

// An empty value records an ambiguous spelling. Diagnose it only when the
// transformed code uses that spelling and has no stronger match.
function recordPath(paths: Map<string, string>, key: string, value: string): void {
  const prior = getMapValue(paths, key);
  setMapValue(paths, key, prior === undefined || prior === value ? value : "");
}

async function rewriteMaterializedImports(
  transformed: string,
  paths: Map<string, string>,
  patterns: (path: string) => ImportPatterns,
): Promise<string> {
  const replacements = new mapConstructor<string, string>();
  const legacy = new mapConstructor<string, string>();
  let hasImports = false;
  reflectApply(mapForEach, paths, [
    (tempPath: string, path: string) => {
      const { exact, aliases } = patterns(path);
      const replacement = `file://${tempPath}`;
      for (let i = 0; i < exact.length; i++) {
        recordPath(replacements, exact[i]!, replacement);
        hasImports = true;
      }
      for (let i = 0; i < aliases.length; i++) {
        const alias = aliases[i]!;
        // A qualified address belongs exclusively to the named source.
        if (sourceModulePath(alias) === alias) recordPath(legacy, alias, replacement);
      }
    },
  ]);

  if (!hasImports) return transformed;
  return await replaceSpecifiers(transformed, (specifier) => {
    const match = getMapValue(replacements, specifier) ?? getMapValue(legacy, specifier);
    if (match === "") throw new Error("Ambiguous module import during SSR");
    return match;
  });
}

function buildImportPatterns(
  specifierOrPath: string,
  fromRelativeDir: string,
  projectDir: string,
): ImportPatterns {
  if (startsWithString(specifierOrPath, "file://")) {
    return { exact: [specifierOrPath], aliases: [] };
  }

  if (startsWithString(specifierOrPath, "@/")) {
    return buildAliasImportPatterns(specifierOrPath, fromRelativeDir);
  }

  let relativePath = specifierOrPath;
  if (startsWithString(specifierOrPath, "/") || startsWithString(specifierOrPath, projectDir)) {
    const path = startsWithString(specifierOrPath, projectDir)
      ? substringString(specifierOrPath, projectDir.length + 1)
      : substringString(specifierOrPath, 1);
    const lastSlash = reflectApply(stringLastIndexOf, path, ["/"]) as number;
    relativePath = computeRelativePath(
      fromRelativeDir,
      substringString(path, 0, lastSlash),
      substringString(path, lastSlash + 1),
    );
  } else if (
    !startsWithString(specifierOrPath, "./") && !startsWithString(specifierOrPath, "../")
  ) {
    return { exact: [], aliases: [] };
  }

  const jsPath = toJsExtension(relativePath);
  const aliases = [jsPath];
  if (!(reflectApply(stringEndsWith, jsPath, [".js"]) as boolean)) {
    aliases[aliases.length] = `${jsPath}.js`;
  }
  return { exact: [sourceModulePath(relativePath)], aliases };
}

function buildAliasImportPatterns(specifier: string, fromRelativeDir: string): ImportPatterns {
  const aliasPath = substringString(specifier, 2);
  const depth = splitNonEmpty(fromRelativeDir).length;
  const relativePrefix = depth === 0 ? "./" : reflectApply(stringRepeat, "../", [depth]) as string;
  const paths = (path: string) => [
    `${relativePrefix}${path}`,
    `/_vf_modules/${path}`,
    `_vf_modules/${path}`,
  ];
  const exact = paths(sourceModulePath(aliasPath));
  exact[exact.length] = specifier;
  const compiledAliasPath = reflectApply(regexpTest, /\.(tsx?|jsx|mdx)$/, [aliasPath]) as boolean
    ? toJsExtension(aliasPath)
    : `${aliasPath}.js`;
  return { exact, aliases: paths(compiledAliasPath) };
}

/**
 * Compute relative path from source directory to target file.
 */
function computeRelativePath(fromDir: string, toDir: string, fileName: string): string {
  const fromParts = splitNonEmpty(fromDir);
  const toParts = splitNonEmpty(toDir);

  let commonPrefixLen = 0;
  while (
    commonPrefixLen < fromParts.length &&
    commonPrefixLen < toParts.length &&
    fromParts[commonPrefixLen] === toParts[commonPrefixLen]
  ) {
    commonPrefixLen++;
  }

  const upCount = fromParts.length - commonPrefixLen;
  const downParts: string[] = [];
  for (let index = commonPrefixLen; index < toParts.length; index++) {
    downParts[downParts.length] = toParts[index]!;
  }

  if (upCount === 0 && downParts.length === 0) return `./${fileName}`;
  const downPath = reflectApply(arrayJoin, downParts, ["/"]) as string;
  if (upCount === 0) return `./${downPath}/${fileName}`;

  const upPath = reflectApply(stringRepeat, "../", [upCount]) as string;
  return `${upPath}${downParts.length > 0 ? `${downPath}/` : ""}${fileName}`;
}

/**
 * Convert TypeScript/JSX extension to .js
 */
function toJsExtension(path: string): string {
  return reflectApply(stringReplace, path, [/\.(tsx?|jsx|mdx)$/, ".js"]) as string;
}
