import {
  basename,
  dirname,
  isAbsolute,
  relative,
  resolve as resolvePath,
  sep as PATH_SEP,
} from "node:path";

const apply = Reflect.apply;
const NativeError = Error;
const NativeNotFound = typeof Deno === "undefined"
  ? class extends NativeError {}
  : Deno.errors.NotFound;
const denoRealPath = typeof Deno === "undefined"
  ? async (_path: string | URL): Promise<string> => {
    throw new NativeError("Project filesystem access requires Deno");
  }
  : Deno.realPath.bind(Deno);
const functionHasInstance = Function.prototype[Symbol.hasInstance];
const stringStartsWith = String.prototype.startsWith;
const arrayPush = Array.prototype.push;

/** True when `child` is the same as, or nested under, `root`. Cross-platform. */
function isContained(root: string, child: string): boolean {
  if (child === root) return true;
  const rel = relative(root, child);
  return rel !== "" &&
    rel !== ".." &&
    !apply(stringStartsWith, rel, [`..${PATH_SEP}`]) &&
    !isAbsolute(rel);
}

export function isNativeNotFound(error: unknown): boolean {
  return apply(functionHasInstance, NativeNotFound, [error]) as boolean;
}

async function realPathIfExisting(path: string): Promise<string | null> {
  try {
    return await denoRealPath(path);
  } catch (error) {
    if (isNativeNotFound(error)) return null;
    throw new NativeError("Unable to canonicalize project path");
  }
}

async function realPathThroughExistingAncestor(path: string): Promise<string> {
  const unresolvedSegments: string[] = [];
  let candidate = path;

  while (true) {
    const realCandidate = await realPathIfExisting(candidate);
    if (realCandidate !== null) {
      let resolved = realCandidate;
      for (let index = unresolvedSegments.length - 1; index >= 0; index--) {
        resolved = resolvePath(resolved, unresolvedSegments[index]!);
      }
      return resolved;
    }

    const parent = dirname(candidate);
    if (parent === candidate) {
      throw new NativeError("Unable to canonicalize project path");
    }
    const segment = basename(candidate);
    if (!segment || segment === "." || segment === "..") {
      throw new NativeError("Unable to canonicalize project path");
    }
    apply(arrayPush, unresolvedSegments, [segment]);
    candidate = parent;
  }
}

/**
 * Build a path guard that confines filesystem access to `projectDir`.
 *
 * Worker permissions restrict direct Deno filesystem reads to an explicit
 * allow-list, and this read-only `ctx.fs` adapter further confines framework
 * filesystem access to the project directory. The guard is both:
 *  - cross-platform (uses `relative()`, not a hard-coded `/` separator), and
 *  - symlink-safe (canonicalizes via `Deno.realPath` so a symlink inside the
 *    project that points outside it is rejected, not followed).
 */
export function makeProjectPathGuard(projectDir: string): (path: string) => Promise<string> {
  const root = resolvePath(projectDir);
  let realRootPromise: Promise<string> | null = null;

  return async (path: string): Promise<string> => {
    const resolved = resolvePath(root, path);

    // Lexical containment first — cheap, and catches plain `../` traversal
    // even when the target doesn't exist yet.
    if (!isContained(root, resolved)) {
      throw new NativeError(`Path escapes project directory: ${path}`);
    }

    // Canonicalize through the nearest existing ancestor so a missing target
    // beneath an existing symlink cannot escape through a lexical fallback.
    realRootPromise ??= (async () => {
      try {
        return await denoRealPath(root);
      } catch {
        throw new NativeError("Unable to canonicalize project root");
      }
    })();
    const realRoot = await realRootPromise;
    const realResolved = await realPathThroughExistingAncestor(resolved);
    if (!isContained(realRoot, realResolved)) {
      throw new NativeError(`Path escapes project directory: ${path}`);
    }

    return realResolved;
  };
}
