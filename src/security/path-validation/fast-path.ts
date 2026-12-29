/**************************************************
 * Physical Validation Fast Path
 * @module security/path-validation/fast-path
 *
 * `validatePath()` admits a path by resolving it physically: it lstats the
 * target, realPaths the target (walking up through every missing component),
 * realPaths the base, lstats every segment below the base, and finally stats
 * the target when existence is required. For a missing file under a
 * no-follow policy that is about eight filesystem calls and six thrown
 * NotFound errors, most of which cannot change the answer.
 *
 * The fast path issues only the calls that decide the result:
 *
 * - the segment-by-segment lstat walk below the base (the same walk
 *   `pathTraversesSymlink` performs), which also finds the first missing
 *   segment and covers the terminal lstat;
 * - one realPath of the deepest existing path (the target itself on a hit),
 *   which is exactly the value the general path derives its canonical path
 *   from;
 * - one realPath of the base, as the general path does.
 *
 * It answers only the outcomes it can reproduce exactly and returns
 * `undefined` for everything else (a symlink below the base, `.`/`..` or
 * other non-canonical segments, a missing base, unexpected I/O errors), so
 * the general path still produces every rejection it produced before.
 *
 * It runs only for no-follow policies, on POSIX hosts, and only on the
 * built-in native filesystem adapters (exact-object provenance, see
 * native-file-system-provenance.ts) or a SecureFs snapshot that forwards to one.
 * Those adapters' realPath throws NotFound for a missing path and their lstat
 * reports every link as a symlink, which the equivalence relies on. Wrappers,
 * virtual and remote filesystems never qualify. Rollout is controlled
 * by `VERYFRONT_PATH_VALIDATION_FAST_PATH`:
 *
 * - `off` (default): never used.
 * - `shadow`: computed alongside the general path; any difference is
 *   reported and the general result is returned.
 * - `on`: its result is returned.
 **************************************************/

import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import { isNotFoundError } from "#veryfront/platform/compat/fs.ts";
import { getEnv } from "#veryfront/platform/compat/process.ts";
import { isNativeFileSystemAdapter } from "#veryfront/platform/adapters/native-file-system-provenance.ts";
import { runtimeUsesWindowsPaths } from "#veryfront/platform/compat/path/portable.ts";
import { join } from "#veryfront/compat/path/index.ts";
import { serverLogger } from "#veryfront/utils/logger/logger.ts";

import { isWithinDirectory, normalizeSeparators, resolvePathSegments } from "./normalization.ts";
import { validateAllowedDirs } from "./canonical.ts";
import { PathValidationError, type ValidationResult } from "./types.ts";

export type PathValidationFastPathMode = "off" | "shadow" | "on";

/** Details of a shadow-mode disagreement. Paths are never included. */
export interface PathValidationFastPathMismatch {
  fast: { valid: boolean; code?: string };
  general: { valid: boolean; code?: string };
  canonicalPathDiffers: boolean;
}

type MismatchReporter = (mismatch: PathValidationFastPathMismatch) => void;

let modeOverride: PathValidationFastPathMode | undefined;
let cachedEnvMode: PathValidationFastPathMode | undefined;
const logger = serverLogger.component("path-validation");

const defaultMismatchReporter: MismatchReporter = (mismatch) => {
  logger.warn("Path validation fast path disagreed with the general path", { ...mismatch });
};

let mismatchReporter: MismatchReporter | undefined = defaultMismatchReporter;
let answeredCount = 0;

/** @internal How many validations the fast path has answered in this process. */
export function __fastPathAnswerCountForTests(): number {
  return answeredCount;
}

function answered(result: ValidationResult): ValidationResult {
  answeredCount++;
  return result;
}

function parseMode(value: string | undefined): PathValidationFastPathMode {
  return value === "on" || value === "shadow" ? value : "off";
}

/** The active rollout mode. The environment is read once per process. */
export function getPathValidationFastPathMode(): PathValidationFastPathMode {
  if (modeOverride !== undefined) return modeOverride;
  if (cachedEnvMode === undefined) {
    let raw: string | undefined;
    try {
      raw = getEnv("VERYFRONT_PATH_VALIDATION_FAST_PATH");
    } catch {
      raw = undefined;
    }
    cachedEnvMode = parseMode(raw);
  }
  return cachedEnvMode;
}

/** Receive shadow-mode disagreements. Pass undefined to restore the default warning log. */
export function setPathValidationFastPathMismatchReporter(
  reporter: MismatchReporter | undefined,
): void {
  mismatchReporter = reporter ?? defaultMismatchReporter;
}

/** @internal Force a mode in tests. Pass undefined to return to the environment. */
export function __setPathValidationFastPathModeForTests(
  mode: PathValidationFastPathMode | undefined,
): void {
  modeOverride = mode;
  cachedEnvMode = undefined;
}

const IntrinsicWeakSet = WeakSet;
const ReflectApply = Reflect.apply;
const ObjectPrototypeHasOwnProperty = Object.prototype.hasOwnProperty;
const WeakSetPrototypeAdd = IntrinsicWeakSet.prototype.add;
const WeakSetPrototypeHas = IntrinsicWeakSet.prototype.has;

// Filesystem snapshots that SecureFs built over a native adapter and that
// forward lstat and realPath to it unchanged. Exact-object membership: a copy
// or any other wrapper never qualifies.
/** The part of a filesystem the fast path calls: lstat and realPath. */
type PathResolver = Partial<Pick<RuntimeAdapter["fs"], "lstat" | "realPath">>;

const nativePathForwarders = new IntrinsicWeakSet<PathResolver>();

function isRegisteredForwarder(fs: PathResolver): boolean {
  return ReflectApply(WeakSetPrototypeHas, nativePathForwarders, [fs]) as boolean;
}

/**
 * @internal Record that `forwarder` passes lstat and realPath through to
 * `source` unchanged. Registration happens only when `source` is a built-in
 * native adapter or a forwarder already registered this way.
 */
export function registerNativePathForwarder(
  forwarder: PathResolver,
  source: RuntimeAdapter["fs"],
): void {
  if (!isUnpatchedNativeAdapter(source) && !isRegisteredForwarder(source)) return;
  ReflectApply(WeakSetPrototypeAdd, nativePathForwarders, [forwarder]);
}

function hasOwn(fs: RuntimeAdapter["fs"], key: "lstat" | "realPath" | "stat"): boolean {
  return ReflectApply(ObjectPrototypeHasOwnProperty, fs, [key]) as boolean;
}

/**
 * A built-in native adapter whose lstat, realPath and stat are still the
 * class's own methods. Adapter instances are not frozen, so an
 * instance-level override (a test double, a wrapper patched in place) keeps
 * the adapter's provenance while dropping the native semantics the fast path
 * relies on. stat is included because the fast path stands in for the
 * general path's existence check. SecureFs snapshots forward all three
 * unchanged, so checking the source covers them as well.
 */
function isUnpatchedNativeAdapter(fs: RuntimeAdapter["fs"]): boolean {
  try {
    return isNativeFileSystemAdapter(fs) && !hasOwn(fs, "lstat") && !hasOwn(fs, "realPath") &&
      !hasOwn(fs, "stat");
  } catch {
    return false;
  }
}

function hasNativePathSemantics(fs: RuntimeAdapter["fs"]): boolean {
  if (typeof fs.lstat !== "function" || typeof fs.realPath !== "function") return false;
  return isUnpatchedNativeAdapter(fs) || isRegisteredForwarder(fs);
}

/** Whether the fast path may answer for this policy and filesystem. */
export function isFastPathEligible(
  adapter: RuntimeAdapter,
  level: "normal" | "strict",
  followSymlinks: boolean,
): boolean {
  if (level !== "strict" && followSymlinks) return false;
  try {
    return !runtimeUsesWindowsPaths() && hasNativePathSemantics(adapter.fs);
  } catch {
    return false;
  }
}

function isCanonicalForm(path: string): boolean {
  return path.length > 0 && !path.includes("\\") && resolvePathSegments(path) === path;
}

type PathResolverFs = RuntimeAdapter["fs"] & {
  lstat: NonNullable<RuntimeAdapter["fs"]["lstat"]>;
  realPath: NonNullable<RuntimeAdapter["fs"]["realPath"]>;
};

/** Where the lstat walk ended: the deepest existing path and the first missing segment. */
interface WalkResult {
  existingPath: string;
  missingIndex: number;
}

/**
 * The segments of `targetPath` below `baseDir`, or undefined unless both are
 * plain absolute paths with the target strictly inside the base. `.`/`..`,
 * repeated or trailing separators and backslashes take the general path,
 * which resolves them physically.
 */
function segmentsBelowBase(
  targetPath: string,
  baseDir: string,
): { normalizedBase: string; segments: string[] } | undefined {
  if (!isCanonicalForm(targetPath) || !targetPath.startsWith("/")) return undefined;
  const normalizedBase = resolvePathSegments(normalizeSeparators(baseDir));
  if (!normalizedBase.startsWith("/")) return undefined;
  if (normalizedBase === targetPath || !isWithinDirectory(normalizedBase, targetPath)) {
    return undefined;
  }
  const prefix = normalizedBase === "/" ? "/" : `${normalizedBase}/`;
  if (!targetPath.startsWith(prefix)) return undefined;
  return { normalizedBase, segments: targetPath.slice(prefix.length).split("/") };
}

/**
 * Walk below the base exactly like pathTraversesSymlink. The first missing
 * segment ends the walk; a symlink or an unexpected error returns undefined,
 * so the general path reports it with its own ordering.
 */
async function walkBelowBase(
  fs: PathResolverFs,
  normalizedBase: string,
  segments: readonly string[],
): Promise<WalkResult | undefined> {
  let existingPath = normalizedBase;
  for (let index = 0; index < segments.length; index++) {
    const candidate = join(existingPath, segments[index]!);
    try {
      if ((await fs.lstat(candidate)).isSymlink) return undefined;
    } catch (error) {
      return isNotFoundError(error) ? { existingPath, missingIndex: index } : undefined;
    }
    existingPath = candidate;
  }
  return { existingPath, missingIndex: -1 };
}

/**
 * Canonical target and base: realPath of the deepest existing path plus the
 * missing suffix (what resolveThroughExistingAncestor computes after its
 * failing realPath calls on the missing components), and realPath of the
 * base. Undefined on a missing base or an unexpected error.
 */
async function canonicalize(
  fs: PathResolverFs,
  walk: WalkResult,
  segments: readonly string[],
  baseDir: string,
): Promise<{ canonicalPath: string; canonicalBaseDir: string } | undefined> {
  try {
    const canonicalExisting = normalizeSeparators(await fs.realPath(walk.existingPath));
    const suffix = walk.missingIndex === -1 ? "" : segments.slice(walk.missingIndex).join("/");
    const canonicalPath = resolvePathSegments(
      suffix ? join(canonicalExisting, suffix) : canonicalExisting,
    );
    const canonicalBaseDir = normalizeSeparators(await fs.realPath(baseDir));
    return { canonicalPath, canonicalBaseDir };
  } catch {
    return undefined;
  }
}

function hasPathResolvers(fs: RuntimeAdapter["fs"]): fs is PathResolverFs {
  return typeof fs.lstat === "function" && typeof fs.realPath === "function";
}

/**
 * Validate a no-follow physical path with the minimum filesystem calls, or
 * return undefined to defer to the general implementation.
 */
export async function tryFastPhysicalValidation(
  targetPath: string,
  baseDir: string,
  allowedDirs: string[] | undefined,
  checkExists: boolean,
  adapter: RuntimeAdapter,
): Promise<ValidationResult | undefined> {
  const fs = adapter.fs;
  if (!hasPathResolvers(fs)) return undefined;
  const below = segmentsBelowBase(targetPath, baseDir);
  if (below === undefined) return undefined;
  const walk = await walkBelowBase(fs, below.normalizedBase, below.segments);
  if (walk === undefined) return undefined;
  const canonical = await canonicalize(fs, walk, below.segments, baseDir);
  if (canonical === undefined) return undefined;

  const allowResult = validateAllowedDirs(
    canonical.canonicalPath,
    canonical.canonicalBaseDir,
    allowedDirs,
  );
  if (!allowResult.valid) return answered(allowResult);

  // No symlink below the base was found. An existing target's terminal lstat
  // was not a symlink, so it exists for stat as well.
  if (checkExists && walk.missingIndex !== -1) {
    return answered({
      valid: false,
      error: "Path does not exist",
      code: PathValidationError.FILE_NOT_FOUND,
    });
  }

  return answered({ valid: true, canonicalPath: canonical.canonicalPath });
}

function summarize(result: ValidationResult): { valid: boolean; code?: string } {
  return result.code === undefined
    ? { valid: result.valid }
    : { valid: result.valid, code: result.code };
}

/** Report a shadow-mode disagreement without ever throwing. */
export function compareFastPathResult(
  fast: ValidationResult,
  general: ValidationResult,
): boolean {
  const same = fast.valid === general.valid && fast.code === general.code &&
    fast.error === general.error && fast.canonicalPath === general.canonicalPath;
  if (!same && mismatchReporter) {
    try {
      mismatchReporter({
        fast: summarize(fast),
        general: summarize(general),
        canonicalPathDiffers: fast.canonicalPath !== general.canonicalPath,
      });
    } catch {
      // Observability must never change the validation result.
    }
  }
  return same;
}
