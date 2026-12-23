/** Server-resolved versions are scoped to the declarations used to resolve them. */
import { isExactSemver, versionAdmission } from "#veryfront/platform/compat/semver.ts";
import { isNotFoundError } from "#veryfront/platform/compat/not-found-error.ts";
import { rendererLogger } from "#veryfront/utils";

const logger = rendererLogger.component("dependency-lockfile");
export const DEPENDENCY_LOCKFILE_NAME = "veryfront.dependencies.lock";

export function getDependencyLockfilePath(projectDir: string): string {
  return `${projectDir}/${DEPENDENCY_LOCKFILE_NAME}`;
}

interface DependencyPin {
  /** null identifies an import that was undeclared at resolution time. */
  readonly declared: string | null;
  readonly version: string;
}

type Pins = Record<string, DependencyPin>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function parseDependencyLockfilePins(content: string): Pins {
  const parsed: unknown = JSON.parse(content);
  if (!isRecord(parsed) || !Object.hasOwn(parsed, "version") || parsed.version !== 1) {
    throw new Error("Expected a version 1 dependency lockfile");
  }
  const pins: Pins = Object.create(null);
  if (!Object.hasOwn(parsed, "pins")) return pins;
  if (!isRecord(parsed.pins)) throw new Error("Expected a dependency pin map");

  for (const [name, pin] of Object.entries(parsed.pins)) {
    if (
      !isRecord(pin) || !Object.hasOwn(pin, "declared") || !Object.hasOwn(pin, "version") ||
      (pin.declared !== null && typeof pin.declared !== "string") ||
      typeof pin.version !== "string" || !isExactSemver(pin.version)
    ) throw new Error("Invalid dependency pin");
    pins[name] = { declared: pin.declared, version: pin.version };
  }
  return pins;
}

export function overlayDependencyLockfilePins(
  declarations: Readonly<Record<string, string>>,
  pins: Readonly<Pins> | undefined,
): Record<string, string> {
  const merged: Record<string, string> = Object.assign(Object.create(null), declarations);
  if (!pins) return merged;

  for (const [name, { declared, version }] of Object.entries(pins)) {
    // Editing or deleting a declaration must reopen resolution, even if the
    // old version happens to satisfy the new range.
    if ((merged[name] ?? null) !== declared) continue;
    if (
      declared !== null &&
      (isExactSemver(declared) || versionAdmission(version, declared) === false)
    ) continue;
    merged[name] = version;
  }
  return merged;
}

export interface DependencyLockfileSource {
  readonly path: string;
  readonly readFile: (path: string) => Promise<string>;
}

/** Optional adapter reads can report an HTTP miss directly. */
export function isDependencyFileMissing(error: unknown): boolean {
  return isNotFoundError(error) || (error instanceof Error && error.name === "NotFound") ||
    (typeof error === "object" && error !== null &&
      Object.getOwnPropertyDescriptor(error, "status")?.value === 404);
}

export class DependencyLockfileReadError extends Error {
  constructor() {
    super("Failed to read dependency lockfile");
  }
}

export async function readDependencyLockfilePins(
  source: DependencyLockfileSource,
): Promise<Pins | undefined> {
  let content: string;
  try {
    content = await source.readFile(source.path);
  } catch (error) {
    if (isDependencyFileMissing(error)) return undefined;
    // A transient failure cannot establish a verified, unpinned snapshot.
    // Adapter exceptions can include private paths and response bodies.
    logger.warn("Failed to read dependency lockfile");
    throw new DependencyLockfileReadError();
  }

  try {
    return parseDependencyLockfilePins(content);
  } catch {
    logger.warn("Ignoring malformed dependency lockfile");
    return undefined;
  }
}
