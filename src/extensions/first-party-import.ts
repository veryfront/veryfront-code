/**
 * Resolve first-party extension implementations without making the root npm
 * package statically depend on every extension dependency.
 *
 * Source and compiled-binary builds can load the workspace extension sources.
 * npm builds should load the separate @veryfront/ext-* packages installed by
 * the consuming service or app.
 */

export { firstPartyVersions } from "./first-party-versions.ts";

const SOURCE_EXTENSION_ROOT = "../../extensions";

const FIRST_PARTY_ENTRY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/;
const FIRST_PARTY_SOURCE_DIRECTORY_PATTERN = /^ext-[a-z0-9]+(?:-[a-z0-9]+)*$/;
const FIRST_PARTY_PACKAGE_PATTERN = /^@veryfront\/ext-[a-z0-9]+(?:-[a-z0-9]+)*$/;
const FIRST_PARTY_PACKAGE_SPECIFIER_PATTERN =
  /^@veryfront\/ext-[a-z0-9]+(?:-[a-z0-9]+)*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)*)?$/;
const SAFE_RELATIVE_PATH_FRAGMENT_PATTERN =
  /^[A-Za-z0-9_-][A-Za-z0-9._-]*(?:\/[A-Za-z0-9_-][A-Za-z0-9._-]*)+$/;
const ReflectApply = Reflect.apply;
const RegExpPrototypeExec = RegExp.prototype.exec;
const StringPrototypeReplaceAll = String.prototype.replaceAll;
const StringPrototypeSlice = String.prototype.slice;
const StringPrototypeSplit = String.prototype.split;
const StringPrototypeTrim = String.prototype.trim;

/** Optional non-root entry point for a first-party extension import. */
export interface FirstPartyExtensionImportOptions {
  /**
   * Workspace source entry below the extension's `src/` directory, without
   * an extension. Supply it together with `packageSubpath`; both values must
   * name the same relative entry. When both are omitted, the workspace
   * `index` entry and npm package root are used.
   */
  readonly sourceEntry?: string;
  /**
   * Published npm package subpath, without a leading `./` or `/`.
   * Supply it together with `sourceEntry` using the same value. When both are
   * omitted, the package root is used.
   */
  readonly packageSubpath?: string;
}

function regexpMatches(pattern: RegExp, value: string): boolean {
  pattern.lastIndex = 0;
  return ReflectApply(RegExpPrototypeExec, pattern, [value]) !== null;
}

type CapturedFirstPartyExtensionImportOptions = Readonly<{
  hasSourceEntry: boolean;
  hasPackageSubpath: boolean;
  sourceEntry: unknown;
  packageSubpath: unknown;
}>;

export function firstPartyExtensionSourceSpecifiers(
  sourceDirectory: string,
  sourceEntry = "index",
): string[] {
  assertValidSourceDirectory(sourceDirectory);
  assertValidEntry("source entry", sourceEntry);
  const sourceRoot = `${SOURCE_EXTENSION_ROOT}/${sourceDirectory}/src/${sourceEntry}`;
  return [`${sourceRoot}.ts`, `${sourceRoot}.js`];
}

export async function importFirstPartyExtensionModule<TModule>(
  sourceDirectory: string,
  packageName: string,
  options: FirstPartyExtensionImportOptions = {},
): Promise<TModule> {
  assertValidSourceDirectory(sourceDirectory);
  assertValidPackageName(packageName);
  if (packageName !== `@veryfront/${sourceDirectory}`) {
    throw new TypeError(
      "First-party extension source directory and package name must identify the same extension",
    );
  }
  const capturedOptions = captureImportOptions(options);
  if (
    capturedOptions.hasSourceEntry !== capturedOptions.hasPackageSubpath ||
    (capturedOptions.hasSourceEntry &&
      capturedOptions.sourceEntry !== capturedOptions.packageSubpath)
  ) {
    throw new TypeError(
      "First-party extension source entry and package subpath must be supplied together and match",
    );
  }
  const sourceEntry = capturedOptions.hasSourceEntry ? capturedOptions.sourceEntry : "index";
  const packageSubpath = capturedOptions.hasPackageSubpath
    ? capturedOptions.packageSubpath
    : undefined;
  assertValidEntry("source entry", sourceEntry);
  if (packageSubpath !== undefined) {
    assertValidEntry("package subpath", packageSubpath);
  }

  const packageSpecifier = packageSubpath === undefined
    ? packageName
    : `${packageName}/${packageSubpath}`;
  let sourceError: unknown;

  for (
    const sourceSpecifier of firstPartyExtensionSourceSpecifiers(
      sourceDirectory,
      sourceEntry,
    )
  ) {
    try {
      return await import(sourceSpecifier) as TModule;
    } catch (error) {
      const expectedSourceSpecifier = new URL(
        sourceSpecifier,
        import.meta.url,
      ).href;
      if (
        !isMissingFirstPartyExtensionModule(error, [expectedSourceSpecifier])
      ) {
        throw error;
      }
      sourceError ??= error;
    }
  }

  try {
    // Supported Node versions have synchronous ESM resolution, which DNT
    // preserves. require.resolve would miss import-only extension exports.
    if (typeof import.meta.resolve === "function") {
      const resolved = import.meta.resolve(packageSpecifier);
      const { checkResolvedExtensionVersion } = await import("./package-version.ts");
      await checkResolvedExtensionVersion(packageName, resolved);
    }
    return await import(packageSpecifier) as TModule;
  } catch (error) {
    const expectedPackageSpecifiers = packageSubpath === undefined
      ? [packageName]
      : [packageSpecifier, packageName];
    if (!isMissingFirstPartyExtensionModule(error, expectedPackageSpecifiers)) {
      throw error;
    }
    throw withMissingExtensionInstallHint(
      error,
      sourceDirectory,
      packageName,
      packageSpecifier,
      sourceError,
    );
  }
}

function captureImportOptions(
  options: unknown,
): CapturedFirstPartyExtensionImportOptions {
  if (
    typeof options !== "object" || options === null || Array.isArray(options)
  ) {
    return throwInvalidImportOptions();
  }

  let prototype: object | null;
  let keys: PropertyKey[];
  try {
    prototype = Object.getPrototypeOf(options);
    keys = Reflect.ownKeys(options);
  } catch {
    return throwInvalidImportOptions();
  }
  if (prototype !== Object.prototype && prototype !== null) {
    return throwInvalidImportOptions();
  }

  let sourceEntryDescriptor: PropertyDescriptor | undefined;
  let packageSubpathDescriptor: PropertyDescriptor | undefined;
  try {
    for (const key of keys) {
      if (key !== "sourceEntry" && key !== "packageSubpath") {
        return throwInvalidImportOptions();
      }
      const descriptor = Object.getOwnPropertyDescriptor(options, key);
      if (
        descriptor === undefined ||
        descriptor.enumerable !== true ||
        !Object.prototype.hasOwnProperty.call(descriptor, "value")
      ) {
        return throwInvalidImportOptions();
      }
      if (key === "sourceEntry") {
        sourceEntryDescriptor = descriptor;
      } else {
        packageSubpathDescriptor = descriptor;
      }
    }
  } catch {
    return throwInvalidImportOptions();
  }

  return Object.freeze({
    hasSourceEntry: sourceEntryDescriptor?.value !== undefined,
    hasPackageSubpath: packageSubpathDescriptor?.value !== undefined,
    sourceEntry: sourceEntryDescriptor?.value,
    packageSubpath: packageSubpathDescriptor?.value,
  });
}

function throwInvalidImportOptions(): never {
  throw new TypeError("Invalid first-party extension import options");
}

function assertValidSourceDirectory(
  sourceDirectory: unknown,
): asserts sourceDirectory is string {
  if (
    typeof sourceDirectory !== "string" ||
    !regexpMatches(FIRST_PARTY_SOURCE_DIRECTORY_PATTERN, sourceDirectory)
  ) {
    throw new TypeError(
      "Invalid first-party extension source directory",
    );
  }
}

function assertValidPackageName(
  packageName: unknown,
): asserts packageName is string {
  if (
    typeof packageName !== "string" ||
    !regexpMatches(FIRST_PARTY_PACKAGE_PATTERN, packageName)
  ) {
    throw new TypeError(
      "Invalid first-party extension package name",
    );
  }
}

function assertValidEntry(
  label: string,
  entry: unknown,
): asserts entry is string {
  if (
    typeof entry !== "string" ||
    !regexpMatches(FIRST_PARTY_ENTRY_PATTERN, entry)
  ) {
    throw new TypeError(`Invalid first-party extension ${label}`);
  }
}

// Stable runtime error codes for unresolvable modules (preferred over message
// text, which runtimes reword between releases).
const MISSING_MODULE_ERROR_CODES = new Set([
  "ERR_MODULE_NOT_FOUND", // Node ESM
  "MODULE_NOT_FOUND", // Node CJS interop
  "ERR_PACKAGE_PATH_NOT_EXPORTED", // Node package exports
]);

/**
 * Classify a dynamic-import failure as "the extension module itself is not
 * installed" as opposed to a real load failure inside an installed extension.
 *
 * Checks the stable `error.code` first and falls back to message patterns,
 * walking the `cause` chain so wrapped errors classify like their root cause.
 *
 * When `expectedSpecifierFragments` is provided, package specifiers and
 * absolute/file paths match exactly. Safe relative multi-segment path
 * fragments match only as complete path suffixes, with an optional emitted
 * `.ts` or `.js` extension. Every recognized missing-module error in the
 * cause chain must agree. This keeps a broken transitive dependency (e.g.
 * `Cannot find package 'jose'` thrown while loading an installed
 * @veryfront/ext-auth-jwt) from being misread as "extension not installed".
 */
export function isMissingFirstPartyExtensionModule(
  error: unknown,
  expectedSpecifierFragments?: string[],
): boolean {
  const chain = errorChain(error);
  const missing = chain.filter(isMissingModuleError);
  if (missing.length === 0) return false;
  if (!expectedSpecifierFragments || expectedSpecifierFragments.length === 0) {
    return true;
  }

  let matched = false;
  for (const entry of missing) {
    const message = errorMessage(entry);
    const missingSpecifier = message === undefined ? undefined : reportedMissingSpecifier(message);
    if (missingSpecifier === undefined) return false;
    if (
      !expectedSpecifierFragments.some((expected) =>
        matchesExpectedSpecifier(missingSpecifier, expected)
      )
    ) {
      return false;
    }
    matched = true;
  }
  return matched;
}

/**
 * The specifier a runtime says it could not resolve, or `undefined`.
 *
 * Every pattern is anchored. An ordinary error that merely quotes a resolver
 * phrase -- `Setup failed: Module not found "db"` -- must not be mistaken for
 * one, because the caller acts on the answer.
 */
function reportedMissingSpecifier(message: string): string | undefined {
  const whole = matchReportedMissingSpecifier(message);
  if (whole !== undefined) return whole;
  // Deno appends a `hint:` line and an `at <location>` line to its resolution
  // errors, so the real-world message is three lines where the pattern expects
  // one. Retrying on the first line keeps every pattern anchored -- loosening
  // the anchors instead would let an ordinary error that merely quotes a
  // resolver phrase (`Setup failed: Module not found "db"`) be read as one.
  // Tried second so the genuinely multi-line Require-stack form still wins.
  const firstLine = firstLineIfOnlyRuntimeTrailerFollows(message);
  if (firstLine === undefined) return undefined;
  return matchReportedMissingSpecifier(firstLine);
}

/** What an ANSI SGR sequence leaves behind once its ESC is stripped. */
const SGR_RESIDUE = /\[[0-9;]*m/g;

/**
 * The ESC that opens an ANSI sequence.
 *
 * Removed by split/join rather than a regex: a character class naming it is a
 * `no-control-regex` violation, and this repository forbids suppressions.
 */
const ESCAPE_CHARACTER = String.fromCharCode(27);

/** The only Deno trailers this classifier may discard after a resolution error. */
const RUNTIME_TRAILER_LINE =
  /^\s*(?:hint:\s+(?:If you want to use (?:the npm|a JSR) package, try running `deno add (?:npm|jsr):[^`]+`|try running `deno add`)|at\s+(?:file|https?|npm|jsr):\S+:\d+:\d+)$/;

/**
 * The first line, but only when every line after it is a runtime trailer.
 *
 * Retrying on the first line unconditionally would defeat the end anchor for
 * any multi-line message: an extension or bundler can throw
 * `Cannot find module 'x'` followed by its own diagnostic, and matching the
 * first line alone would report the extension as absent and hide the real
 * failure. Deno colours its `hint:` and `at` lines, so the escape is stripped
 * before the shape is tested.
 */
function firstLineIfOnlyRuntimeTrailerFollows(
  message: string,
): string | undefined {
  const lines = ReflectApply(StringPrototypeSplit, message, ["\n"]) as string[];
  if (lines.length < 2) return undefined;
  for (let index = 1; index < lines.length; index += 1) {
    const withoutEscape = ReflectApply(
      StringPrototypeReplaceAll,
      lines[index]!,
      [
        ESCAPE_CHARACTER,
        "",
      ],
    ) as string;
    const line = removeSgrResidue(withoutEscape);
    if ((ReflectApply(StringPrototypeTrim, line, []) as string).length === 0) {
      continue;
    }
    if (
      ReflectApply(RegExpPrototypeExec, RUNTIME_TRAILER_LINE, [line]) === null
    ) {
      return undefined;
    }
  }
  return lines[0];
}

function removeSgrResidue(value: string): string {
  let result = "";
  let offset = 0;
  SGR_RESIDUE.lastIndex = 0;
  while (true) {
    const match = ReflectApply(RegExpPrototypeExec, SGR_RESIDUE, [value]) as
      | RegExpExecArray
      | null;
    if (!match) break;
    result += ReflectApply(StringPrototypeSlice, value, [
      offset,
      match.index,
    ]) as string;
    offset = match.index + match[0].length;
  }
  SGR_RESIDUE.lastIndex = 0;
  return result +
    (ReflectApply(StringPrototypeSlice, value, [offset]) as string);
}

/** Scan manifest boundaries once; a valid importer suffix accepts the remaining single line. */
function reportedManifestPath(value: string): string | undefined {
  const importer = /\s+imported from\s+\S/y;
  const acceptsTail = (index: number): boolean => {
    if (index === value.length) return true;
    importer.lastIndex = index;
    return ReflectApply(RegExpPrototypeExec, importer, [value]) !== null;
  };
  if (value[0] === '"' || value[0] === "'") {
    const quoted = ReflectApply(RegExpPrototypeExec, /^["']([^"']+)["']/, [value]) as
      | RegExpExecArray
      | null;
    const path = quoted?.[1];
    return path && path.length > 13 && regexpMatches(/[/\\]package\.json$/, path) &&
        acceptsTail(quoted![0].length)
      ? path
      : undefined;
  }
  const boundary = /[/\\]package\.json/g;
  let match: RegExpExecArray | null;
  while ((match = ReflectApply(RegExpPrototypeExec, boundary, [value]) as RegExpExecArray | null)) {
    if (match.index > 0 && acceptsTail(boundary.lastIndex)) {
      return ReflectApply(StringPrototypeSlice, value, [0, boundary.lastIndex]) as string;
    }
  }
  return undefined;
}

/**
 * The specifier named by a single, complete resolver message.
 *
 * Split out from `reportedMissingSpecifier` so the first-line retry can reuse
 * the same anchored patterns instead of loosening them. Each branch is one
 * runtime's real wording; the `exports`-shaped branches rebuild the subpath
 * the importer asked for, because the runtime reports only the package and
 * the subpath separately.
 */
function matchReportedMissingSpecifier(message: string): string | undefined {
  for (
    const prefix of [
      "[ERR_PACKAGE_PATH_NOT_EXPORTED] ",
      "[ERR_MODULE_NOT_FOUND] ",
    ]
  ) {
    if (message.startsWith(prefix)) {
      message = message.slice(prefix.length);
      break;
    }
  }

  const unknownExport = ReflectApply(
    RegExpPrototypeExec,
    /^Unknown export\s+["'](\.\/[^"']+)["']\s+for\s+["']([^"']+)["']$/,
    [message],
  ) as RegExpExecArray | null ?? ReflectApply(
    RegExpPrototypeExec,
    /^Unknown export\s+["'](\.\/[^"']+)["']\s+for\s+["']([^"']+)["']\.\n {2}Package exports:(?:\n \* [^\r\n]+)+(?:\n {4}at [^\r\n]+\n?)?$/,
    [message],
  ) as RegExpExecArray | null;
  if (unknownExport) {
    return `${unknownExport[2]}/${unknownExport[1]!.slice(2)}`;
  }

  const packageSubpath = regexpMatches(/[\r\n\u2028\u2029]/, message) ? null : ReflectApply(
    RegExpPrototypeExec,
    /^Package subpath\s+["'](\.\/[^"']+)["']\s+is not defined by\s+["']exports["']\s+in\s+(\S.*)$/,
    [message],
  ) as RegExpExecArray | null;
  if (packageSubpath) {
    const manifest = reportedManifestPath(packageSubpath[2]!);
    const packageName = manifest === undefined ? undefined : packageNameFromManifestPath(manifest);
    if (packageName) return `${packageName}/${packageSubpath[1]!.slice(2)}`;
  }

  // Deno reports an import of an absent absolute file as a filesystem loader
  // failure instead of its usual `Cannot find module` resolver wording. Keep
  // the complete error shape anchored so only the requested file can match;
  // callers still compare the captured path exactly with the expected source.
  const denoFilesystemLoad = ReflectApply(
    RegExpPrototypeExec,
    /^Unable to load ([^\r\n]+)\r?\n {2}Caused by:\r?\n {4}(?:(?:No such file or directory|The system cannot find the file specified\.?) \(os error 2\)|The system cannot find the path specified\.? \(os error 3\))$/,
    [message],
  ) as RegExpExecArray | null;
  if (denoFilesystemLoad) return denoFilesystemLoad[1];

  // Bun 1.4 reports an unquoted importer after "imported from". Both forms
  // need the importer to resolve relative paths before matching the source.
  const bunResolveMessage = ReflectApply(
    RegExpPrototypeExec,
    /^(?:ResolveMessage:\s+)?Cannot find module\s+["']([^"']+)["']\s+from\s+["']([^"']+)["']$/,
    [message],
  ) as RegExpExecArray | null ?? ReflectApply(
    RegExpPrototypeExec,
    /^(?:ResolveMessage:\s+)?Cannot find module\s+["']([^"']+)["']\s+imported from\s+(\/.+)$/,
    [message],
  ) as RegExpExecArray | null;
  if (bunResolveMessage) {
    const specifier = bunResolveMessage[1]!;
    const importer = bunResolveMessage[2]!;
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      importer.startsWith("/")
    ) {
      try {
        return canonicalFilePath(
          new URL(specifier, new URL(".", `file://${importer}`)).href,
        );
      } catch {
        return undefined;
      }
    }
    return specifier;
  }

  for (
    const pattern of [
      /^Cannot find module\s+["']([^"']+)["']\nRequire stack:(?:\n- [^\r\n]+)+$/,
      /^(?:Cannot find package|Cannot find module)\s+["']([^"']+)["']\s+imported from\s+["']?(?:file:|https?:|npm:|jsr:|\/|[A-Za-z]:|\\\\).+$/,
      /^Module not found\s+["']([^"']+)["']\.$/,
      // Deno, when the importer itself resolves out of the npm cache. The
      // trailing parenthetical names the owning package when the referrer
      // lives in the global Deno npm cache (`deno add npm:veryfront`).
      /^Could not find package\s+["']([^"']+)["']\s+from referrer\s+["'][^"']+["'](?:\s+\([^()]*\))?\.?$/,
      /^Import\s+["']([^"']+)["']\s+not a dependency(?: and not in import map)?(?:\s+from\s+\S.*)?$/,
      /^Unable to resolve\s+["']([^"']+)["'](?:\s+from\s+\S.*)?$/,
    ]
  ) {
    const match = ReflectApply(RegExpPrototypeExec, pattern, [message]) as
      | RegExpExecArray
      | null;
    if (match) return match[1];
  }
  return undefined;
}

function packageNameFromManifestPath(path: string): string | undefined {
  const normalized = path.replaceAll("\\", "/");
  const marker = "/node_modules/";
  const markerIndex = normalized.lastIndexOf(marker);
  if (markerIndex < 0) return undefined;
  const segments = normalized.slice(markerIndex + marker.length).split("/");
  if (segments[0]?.startsWith("@")) {
    return segments[0] && segments[1] ? `${segments[0]}/${segments[1]}` : undefined;
  }
  return segments[0] || undefined;
}

function matchesExpectedSpecifier(
  reportedSpecifier: string,
  expectedSpecifier: unknown,
): boolean {
  if (typeof expectedSpecifier !== "string") return false;

  const expectedFilePath = canonicalFilePath(expectedSpecifier);
  const reportedFilePath = canonicalFilePath(reportedSpecifier);
  if (expectedFilePath !== undefined) {
    return reportedFilePath === expectedFilePath;
  }

  if (regexpMatches(FIRST_PARTY_PACKAGE_SPECIFIER_PATTERN, expectedSpecifier)) {
    return regexpMatches(
      FIRST_PARTY_PACKAGE_SPECIFIER_PATTERN,
      reportedSpecifier,
    ) &&
      reportedSpecifier === expectedSpecifier;
  }

  const relativeFragment = expectedSpecifier.replaceAll("\\", "/");
  if (!regexpMatches(SAFE_RELATIVE_PATH_FRAGMENT_PATTERN, relativeFragment)) {
    return false;
  }
  const normalizedReportedSpecifier = reportedSpecifier.replaceAll("\\", "/");
  if (
    reportedFilePath === undefined &&
    !normalizedReportedSpecifier.startsWith("./") &&
    !normalizedReportedSpecifier.startsWith("../")
  ) {
    return false;
  }
  const reportedPath = reportedFilePath ?? normalizedReportedSpecifier;
  const suffixes = relativeFragment.endsWith(".ts") ||
      relativeFragment.endsWith(".js")
    ? [relativeFragment]
    : [
      relativeFragment,
      `${relativeFragment}.ts`,
      `${relativeFragment}.js`,
    ];
  for (
    const suffix of suffixes
  ) {
    if (reportedPath === suffix || reportedPath.endsWith(`/${suffix}`)) {
      return true;
    }
  }
  return false;
}

function canonicalFilePath(specifier: string): string | undefined {
  if (regexpMatches(/^file:/i, specifier)) {
    try {
      const url = new URL(specifier);
      if (
        url.protocol !== "file:" ||
        url.username !== "" ||
        url.password !== "" ||
        url.port !== "" ||
        url.search !== "" ||
        url.hash !== "" ||
        regexpMatches(/%2f|%5c/i, url.pathname)
      ) {
        return undefined;
      }
      const host = url.hostname === "localhost" ? "" : url.hostname;
      let path = decodeURIComponent(url.pathname).replaceAll("\\", "/");
      if (regexpMatches(/^\/[A-Za-z]:\//, path)) path = path.slice(1);
      return host ? `//${host.toLowerCase()}${path}` : normalizeAbsoluteFilePath(path);
    } catch {
      return undefined;
    }
  }

  const normalized = specifier.replaceAll("\\", "/");
  if (
    !normalized.startsWith("/") &&
    !normalized.startsWith("//") &&
    !regexpMatches(/^[A-Za-z]:\//, normalized)
  ) {
    return undefined;
  }
  return normalizeAbsoluteFilePath(normalized);
}

function normalizeAbsoluteFilePath(path: string): string {
  if (regexpMatches(/^[A-Za-z]:\//, path)) {
    return `${path[0]!.toLowerCase()}${path.slice(1)}`;
  }
  const uncPath = ReflectApply(RegExpPrototypeExec, /^\/\/([^/]+)(\/.*)$/, [
    path,
  ]) as
    | RegExpExecArray
    | null;
  return uncPath ? `//${uncPath[1]!.toLowerCase()}${uncPath[2]}` : path;
}

function isMissingModuleError(error: unknown): boolean {
  let code: unknown;
  try {
    code = (error as { code?: unknown } | null)?.code;
  } catch {
    return false;
  }
  const message = errorMessage(error);
  if (message === undefined) return false;
  if (typeof code === "string" && MISSING_MODULE_ERROR_CODES.has(code)) {
    return true;
  }

  return reportedMissingSpecifier(message) !== undefined;
}

function errorChain(error: unknown): unknown[] {
  const chain: unknown[] = [];
  let current: unknown = error;
  while (current !== undefined && current !== null && chain.length < 8) {
    if (chain.includes(current)) break;
    chain.push(current);
    try {
      current = current instanceof Error ? current.cause : undefined;
    } catch {
      break;
    }
  }
  return chain;
}

function errorMessage(error: unknown): string | undefined {
  try {
    if (error instanceof Error) {
      return typeof error.message === "string" ? error.message : undefined;
    }
    if (typeof error === "object" && error !== null) {
      const message = (error as { message?: unknown }).message;
      return typeof message === "string" ? message : undefined;
    }
    return typeof error === "string" ? error : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Both the workspace source and the npm package are missing. Surface the
 * package-resolution error (its message names the installable @veryfront/ext-*
 * package) instead of the internal workspace source path, and append an
 * explicit install hint for npm consumers.
 */
function withMissingExtensionInstallHint(
  error: unknown,
  sourceDirectory: string,
  packageName: string,
  packageSpecifier: string,
  sourceError: unknown,
): unknown {
  const message = errorMessage(error);
  if (message === undefined) return error;
  const hint = packageSpecifier === packageName
    ? ` First-party extension "${sourceDirectory}" is not installed; install ${packageName} alongside veryfront to enable it.`
    : ` First-party extension entry "${packageSpecifier}" is unavailable; install or update ${packageName} alongside veryfront to enable it.`;
  const cause = sourceError !== undefined && sourceError !== error
    ? new AggregateError([error, sourceError], message)
    : error;
  return new Error(`${message}${hint}`, { cause });
}
