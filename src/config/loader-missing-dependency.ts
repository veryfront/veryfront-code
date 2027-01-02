import { sanitizeUrlCredentials } from "#veryfront/utils/logger/redact.ts";
import { isValidServerExternalPackageName } from "./server-external-packages.ts";
import { parseBarePackageSpecifier } from "#veryfront/transforms/shared/package-specifier.ts";
import { NODE_BUILTINS } from "#veryfront/transforms/import-rewriter/node-builtins.ts";
import {
  IntrinsicSet,
  IntrinsicWeakSet,
  isIntrinsicError,
  readOwnDataString,
  ReflectApply,
  reflectGet,
  RegExpPrototypeExec,
  type RuntimeReflectionRecord,
  SetPrototypeHas,
  StringPrototypeIncludes,
  StringPrototypeSlice,
  StringPrototypeSplit,
  StringPrototypeStartsWith,
  StringPrototypeToLowerCase,
  StringPrototypeTrim,
  stringStartsWith,
  weakSetAdd,
  weakSetHas,
} from "./loader-intrinsics.ts";
import { CONTROL_CHARACTERS, replaceMatchesWithCapturedExec } from "./loader-cause-summary.ts";
import { isBunResolveMessageAccessorObject } from "./loader-bun-resolve-message.ts";

const NODE_BUILTIN_PACKAGE_NAMES: ReadonlySet<string> = new IntrinsicSet(NODE_BUILTINS);

export function isNodeBuiltinPackageName(specifier: string): boolean {
  return ReflectApply(SetPrototypeHas, NODE_BUILTIN_PACKAGE_NAMES, [specifier]) as boolean;
}

/**
 * Return an installable package root from a resolution failure.
 * Files, aliases, URI schemes, built-ins, reserved names, and subpaths are not
 * actionable installation targets and return `undefined`.
 */
export function missingPackageName(specifier: string): string | undefined {
  const hasNpmPrefix = ReflectApply(StringPrototypeStartsWith, specifier, ["npm:"]) as boolean;
  const hasJsrPrefix = ReflectApply(StringPrototypeStartsWith, specifier, ["jsr:"]) as boolean;
  const hasRuntimePrefix = hasNpmPrefix || hasJsrPrefix;
  const bare = hasRuntimePrefix
    ? ReflectApply(StringPrototypeSlice, specifier, [4]) as string
    : specifier;
  if (bare.length === 0) return undefined;
  if (ReflectApply(RegExpPrototypeExec, /^[./\\#]/, [bare]) !== null) return undefined;
  if (ReflectApply(StringPrototypeIncludes, bare, ["\\"]) as boolean) return undefined;
  if (ReflectApply(RegExpPrototypeExec, /^[a-zA-Z][a-zA-Z0-9+.-]*:/, [bare]) !== null) {
    return undefined;
  }

  const parsed = parseBarePackageSpecifier(bare);
  if (parsed === null) return undefined;

  // Plain specifiers with versions are invalid Node and Bun import syntax.
  if (!hasRuntimePrefix && parsed.version !== null) return undefined;

  // A missing subpath does not prove that the package root is absent.
  if (parsed.subpath !== null) return undefined;
  if (
    !hasRuntimePrefix &&
    isNodeBuiltinPackageName(parsed.packageName)
  ) {
    return undefined;
  }
  if (
    hasJsrPrefix
      ? !isValidServerExternalPackageName(parsed.packageName)
      : !isInstallableLegacyNpmPackageName(parsed.packageName)
  ) {
    return undefined;
  }
  const lowercasePackageName = ReflectApply(
    StringPrototypeToLowerCase,
    parsed.packageName,
    [],
  ) as string;
  if (lowercasePackageName === "node_modules" || lowercasePackageName === "favicon.ico") {
    return undefined;
  }

  const replaced = replaceMatchesWithCapturedExec(
    sanitizeUrlCredentials(parsed.packageName),
    CONTROL_CHARACTERS,
    " ",
  );
  const clean = ReflectApply(StringPrototypeTrim, replaced, []) as string;
  if (clean.length === 0) return undefined;
  return clean;
}

const LEGACY_NPM_PACKAGE_NAME_PATTERN =
  /^(?:[A-Za-z0-9-][A-Za-z0-9._-]*|@[A-Za-z0-9._-]+\/[A-Za-z0-9_-][A-Za-z0-9._-]*)$/;
const MAX_LEGACY_NPM_PACKAGE_NAME_LENGTH = 214;

/** Accept existing npm names without broadening server-external configuration. */
function isInstallableLegacyNpmPackageName(packageName: string): boolean {
  return packageName.length <= MAX_LEGACY_NPM_PACKAGE_NAME_LENGTH &&
    ReflectApply(
        RegExpPrototypeExec,
        LEGACY_NPM_PACKAGE_NAME_PATTERN,
        [packageName],
      ) !== null;
}

/** Bound wrapped and cyclic cause traversal. */
const MAX_CONFIG_LOAD_CAUSE_DEPTH = 8;
const BUN_RESOLVE_MESSAGE_MODULE_NOT_FOUND_CODE = "ERR_MODULE_NOT_FOUND";

/** A resolution failure an install could fix, as opposed to a present package rejecting the import. */
export function isMissingProjectModuleResolutionError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const record = error as RuntimeReflectionRecord;
  const code = readOwnDataString(record, "code");
  if (
    code === "MODULE_NOT_FOUND" || code === BUN_RESOLVE_MESSAGE_MODULE_NOT_FOUND_CODE
  ) {
    return true;
  }
  const message = readOwnDataString(record, "message");
  return message !== undefined &&
    (stringStartsWith(message, "Cannot find module") ||
      stringStartsWith(message, "Cannot find package"));
}

function readAccessorString(
  value: RuntimeReflectionRecord,
  key: PropertyKey,
): string | undefined {
  let accessorValue: unknown;
  try {
    accessorValue = reflectGet(value, key);
  } catch {
    return undefined;
  }
  return typeof accessorValue === "string" ? accessorValue : undefined;
}

function missingPackageNameFromBunResolveMessageObject(
  value: RuntimeReflectionRecord,
): string | undefined {
  const ownCode = readOwnDataString(value, "code");
  const ownMessage = readOwnDataString(value, "message");
  const hasBunResolveMessageAccessors = ownCode === undefined || ownMessage === undefined
    ? isBunResolveMessageAccessorObject(value)
    : false;
  const code = ownCode ??
    (hasBunResolveMessageAccessors ? readAccessorString(value, "code") : undefined);
  if (code !== BUN_RESOLVE_MESSAGE_MODULE_NOT_FOUND_CODE) return undefined;
  const message = ownMessage ??
    (hasBunResolveMessageAccessors ? readAccessorString(value, "message") : undefined);
  if (message === undefined) return undefined;
  const specifier = reportedMissingSpecifier(message);
  return specifier === undefined ? undefined : missingPackageName(specifier);
}

function missingPackageNameFromError(current: Error): string | undefined {
  let message: string | undefined;
  try {
    message = typeof current.message === "string" ? current.message : undefined;
  } catch {
    message = undefined;
  }
  const specifier = message === undefined ? undefined : reportedMissingSpecifier(message);
  return specifier === undefined ? undefined : missingPackageName(specifier);
}

/**
 * Name the package a config module imports that the runtime cannot resolve.
 *
 * A config file whose imports do not resolve is not a malformed config file:
 * the remedy is installing dependencies, not editing syntax. Classifying it as
 * a parse error sends the reader to inspect a file that is fine, while the
 * detail line already carries the real cause.
 *
 * Returns `undefined` for resolution failures an install cannot fix -- an
 * unknown subpath of a package that *is* installed resolves the package and
 * rejects the export, and its reported specifier (`./config`) is not bare, so
 * it stays with the parse-error family.
 */
export function unresolvedConfigDependency(error: unknown): string | undefined {
  let current: unknown = error;
  // Captured WeakSet, like the rest of this module: a trusted config can replace
  // `globalThis.Set` or poison its prototype before throwing, and a cycle guard
  // that invoked project code would leak that exception in place of the
  // classification. The walker only tracks objects, so a WeakSet fits.
  const seen = new IntrinsicWeakSet<object>();
  for (let depth = 0; depth < MAX_CONFIG_LOAD_CAUSE_DEPTH; depth += 1) {
    if (typeof current !== "object" || current === null) return undefined;
    if (weakSetHas(seen, current)) return undefined;
    weakSetAdd(seen, current);
    if (!isIntrinsicError(current)) {
      return missingPackageNameFromBunResolveMessageObject(
        current as RuntimeReflectionRecord,
      );
    }
    const packageName = missingPackageNameFromError(current);
    if (packageName !== undefined) return packageName;
    // `cause` on a config-thrown error can be a getter that throws. Reading it
    // defensively, as the sibling `errorChain` does, keeps a hostile accessor
    // from escaping in place of the classification.
    try {
      current = current.cause;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/**
 * The specifier a runtime says it could not resolve, or `undefined`.
 *
 * Anchored on purpose: a config author's own `Setup failed: Module not found
 * "db"` quotes a resolver phrase without being one, and classifying it as a
 * missing dependency would hand that reader the wrong remedy.
 *
 * Deno appends an ANSI-coloured `hint:` line and an `at <location>` line to its
 * resolution errors, so the real message is three lines where the pattern
 * expects one. The first line is retried rather than the anchors loosened.
 *
 * These formats are also recognised, for a different purpose, by
 * `reportedMissingSpecifier` in `src/extensions/first-party-import.ts`. That
 * module is a published export path whose generated API reference is
 * CI-checked, so its matcher is deliberately not exported; a runtime whose
 * phrasing changes needs updating in both places.
 */
function reportedMissingSpecifier(message: string): string | undefined {
  const firstLine = firstLineIfOnlyRuntimeTrailerFollows(message);
  const candidateCount = firstLine === undefined ? 1 : 2;

  for (let candidateIndex = 0; candidateIndex < candidateCount; candidateIndex += 1) {
    const line = candidateIndex === 0 ? message : firstLine ?? message;
    const specifier = missingImportSpecifier(line);
    if (specifier !== undefined) return specifier;
    for (
      let patternIndex = 0;
      patternIndex < MISSING_SPECIFIER_PATTERNS.length;
      patternIndex += 1
    ) {
      const pattern = MISSING_SPECIFIER_PATTERNS[patternIndex]!;
      // Captured intrinsics, like the rest of this module: a trusted config
      // executes in the shared host realm and can poison `String.prototype`
      // before throwing, and a classifier that threw would leave the caller
      // with the poisoned result instead of a VeryfrontError.
      const match = ReflectApply(RegExpPrototypeExec, pattern, [line]) as
        | RegExpExecArray
        | null;
      if (match?.[1] !== undefined) return match[1];
    }
  }
  return undefined;
}

/**
 * What an ANSI SGR sequence leaves behind once its ESC is gone.
 *
 * Deno colours its hint and location lines. Stripping the escape with the
 * existing {@link CONTROL_CHARACTERS} pass leaves `[36m`-shaped residue, which
 * would otherwise sit between the indent and the keyword and defeat the trailer
 * test below. Written without the control character itself so the regex stays
 * within `no-control-regex`; it only ever gates that test, never the specifier
 * that gets extracted.
 */
const SGR_RESIDUE = /\[[0-9;]*m/g;

/** The only Deno trailers this classifier may discard after a resolution error. */
const RUNTIME_HINT =
  /^\s*hint:\s+(?:If you want to use (?:the npm|a JSR) package, try running `deno add (?:npm|jsr):[^`]+`|try running `deno add`)$/;
const RUNTIME_LOCATION = /^\s*at\s+(?:file|https?|npm|jsr):\S+:\d+:\d+$/;

/**
 * The first line, but only when every line after it is a runtime trailer.
 *
 * Deno appends a `hint:` line and an `at <location>` line to its resolution
 * errors, so the real message is three lines where the patterns expect one.
 * Retrying on the first line unconditionally would defeat the end anchor for
 * *any* multi-line message: `new Error("Cannot find module 'db'\ninitialization
 * failed")` is an application error, and matching its first line would answer
 * an uninstalled dependency for it. Requiring the remainder to be trailers
 * keeps the anchor meaningful for everything else.
 */
function firstLineIfOnlyRuntimeTrailerFollows(message: string): string | undefined {
  const lines = ReflectApply(StringPrototypeSplit, message, ["\n"]) as string[];
  if (lines.length < 2) return undefined;
  for (let index = 1; index < lines.length; index += 1) {
    const stripped = replaceMatchesWithCapturedExec(lines[index]!, CONTROL_CHARACTERS, "");
    const line = replaceMatchesWithCapturedExec(stripped, SGR_RESIDUE, "");
    if ((ReflectApply(StringPrototypeTrim, line, []) as string).length === 0) continue;
    if (
      ReflectApply(RegExpPrototypeExec, RUNTIME_HINT, [line]) === null &&
      ReflectApply(RegExpPrototypeExec, RUNTIME_LOCATION, [line]) === null
    ) {
      return undefined;
    }
  }
  return lines[0];
}

// Node (`imported from <path>`) and Bun (`from '<path>'`, sometimes prefixed
// `ResolveMessage:`). The importer suffix is required so ordinary application
// errors like `Cannot find module 'db'` do not masquerade as resolver output.
const MISSING_IMPORT =
  /^(?:ResolveMessage:\s+)?(?:Cannot find package|Cannot find module)\s+["']([^"']+)["']\s+(\S[\s\S]*)$/;
const NODE_IMPORTER = /^imported\s+from\s+(?:file:|https?:|npm:|jsr:|\/|[A-Za-z]:|\\\\).+$/;
const BUN_IMPORTER = /^from\s+["'](?:file:|https?:|npm:|jsr:|\/|[A-Za-z]:|\\\\)[^"']+["']$/;

function missingImportSpecifier(line: string): string | undefined {
  const match = ReflectApply(RegExpPrototypeExec, MISSING_IMPORT, [line]) as RegExpExecArray | null;
  if (!match) return undefined;
  const importer = match[2];
  return ReflectApply(RegExpPrototypeExec, NODE_IMPORTER, [importer]) !== null ||
      ReflectApply(RegExpPrototypeExec, BUN_IMPORTER, [importer]) !== null
    ? match[1]
    : undefined;
}

/** Anchored resolution-failure formats, per runtime. */
const MISSING_SPECIFIER_PATTERNS: readonly RegExp[] = [
  // Deno's complete single-line form.
  /^Module not found\s+["']([^"']+)["']\.$/,
  // Deno, when the importer resolves out of the global npm cache.
  /^Could not find package\s+["']([^"']+)["']\s+from referrer\s+["'][^"']+["'](?:\s+\([^()]*\))?\.?$/,
  // Deno, for a specifier no import map or node_modules entry claims.
  /^Import\s+["']([^"']+)["']\s+not a dependency(?: and not in import map)?(?:\s+from\s+\S.*)?$/,
  /^Unable to resolve\s+["']([^"']+)["'](?:\s+from\s+\S.*)?$/,
  // Node CommonJS. Legitimately multi-line, so it is matched against the whole
  // message; the trailing lines are part of the pattern rather than noise after
  // it, which is why the first-line retry must not be what handles this form.
  /^Cannot find module\s+["']([^"']+)["']\nRequire stack:(?:\n- [^\r\n]+)+$/,
];
