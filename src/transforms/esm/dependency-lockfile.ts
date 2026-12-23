/****
 * The renderer's read path for server-resolved dependency pins.
 *
 * `/dependencies/resolve` resolves every declared range to an exact version.
 * Those pins used to reach the renderer only by being written back into the
 * project's own `package.json`, a file the developer owns and syncs, which is
 * the root cause behind veryfront-issue-inbox#1456 and #1557. The pins belong
 * in a server-authored lockfile next to the manifest instead.
 *
 * Reading that lockfile here produces the same dependency map the write-back
 * used to leave behind, so bare-import rewriting keeps pinning projects whose
 * `package.json` carries nothing but the ranges their developer wrote. A
 * project with no lockfile, and every project with dependency pinning off,
 * reads the manifest exactly as before.
 */

import { isExactSemver } from "#veryfront/platform/compat/semver.ts";
import { isNotFoundError } from "#veryfront/platform/compat/not-found-error.ts";
import { rendererLogger } from "#veryfront/utils";

const logger = rendererLogger.component("dependency-lockfile");

/** Name of the resolved-pin lockfile, which sits next to the project's package.json. */
export const DEPENDENCY_LOCKFILE_NAME = "veryfront.dependencies.lock";

const SUPPORTED_LOCKFILE_VERSION = 1;

export function getDependencyLockfilePath(projectDir: string): string {
  return `${projectDir}/${DEPENDENCY_LOCKFILE_NAME}`;
}

function dependencyMap(): Record<string, string> {
  return Object.create(null) as Record<string, string>;
}

function malformed(detail: string): Error {
  return new Error(`${DEPENDENCY_LOCKFILE_NAME} ${detail}`);
}

/**
 * Parse the pins of a lockfile, or throw when the file cannot be trusted to
 * describe them. Pins are returned on a prototype-free map because the names
 * come from a file, so `__proto__` must stay an ordinary dependency name.
 */
export function parseDependencyLockfilePins(content: string): Record<string, string> {
  const parsed: unknown = JSON.parse(content);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw malformed("root must be an object");
  }

  const lockfile = parsed as Record<string, unknown>;
  if (lockfile.version !== SUPPORTED_LOCKFILE_VERSION) {
    throw malformed(`version must be ${SUPPORTED_LOCKFILE_VERSION}`);
  }

  const pins = dependencyMap();
  if (lockfile.pins === undefined) return pins;
  if (
    lockfile.pins === null || typeof lockfile.pins !== "object" || Array.isArray(lockfile.pins)
  ) {
    throw malformed("pins must be an object");
  }

  for (const [name, version] of Object.entries(lockfile.pins)) {
    if (typeof version !== "string") throw malformed(`pins.${name} must be a string`);
    // A range would silently unpin the package it names: the overlay below
    // would replace one inexact declaration with another.
    if (!isExactSemver(version)) throw malformed(`pins.${name} must be an exact version`);
    pins[name] = version;
  }
  return pins;
}

/**
 * Merge resolved pins over the manifest's declarations, on the rule the server
 * applied while it still wrote `package.json`: an exact version the developer
 * declared stays, and anything else takes the pin. The result is the map the
 * manifest would have parsed back to right after that write landed.
 */
export function overlayDependencyLockfilePins(
  declarations: Readonly<Record<string, string>>,
  pins: Readonly<Record<string, string>> | undefined,
): Record<string, string> {
  const merged = dependencyMap();
  for (const [name, declaration] of Object.entries(declarations)) {
    merged[name] = declaration;
  }
  if (!pins) return merged;

  for (const [name, version] of Object.entries(pins)) {
    const declared = merged[name];
    if (declared === undefined || !isExactSemver(declared)) merged[name] = version;
  }
  return merged;
}

export interface DependencyLockfileSource {
  readonly path: string;
  readonly readFile: (path: string) => Promise<string>;
}

/**
 * Read a project's resolved pins, or report none when the project has no
 * lockfile. A lockfile that cannot be read or parsed reports none too: the
 * manifest still declares every dependency, so the render continues unpinned
 * rather than failing on a file the developer did not write.
 */
export async function readDependencyLockfilePins(
  source: DependencyLockfileSource,
): Promise<Record<string, string> | undefined> {
  let content: string;
  try {
    content = await source.readFile(source.path);
  } catch (error) {
    if (!isNotFoundError(error)) {
      logger.warn("Failed to read dependency lockfile", {
        path: source.path,
        error: String(error),
      });
    }
    return undefined;
  }

  try {
    return parseDependencyLockfilePins(content);
  } catch (error) {
    logger.warn("Ignoring malformed dependency lockfile", {
      path: source.path,
      error: String(error),
    });
    return undefined;
  }
}
