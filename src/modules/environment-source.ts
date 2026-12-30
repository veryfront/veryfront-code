/**
 * Gives loaded project modules their own place for each project environment.
 *
 * A module keeps what it read from the environment while it loaded, and a runtime keeps
 * every loaded module. So modules are only used again with the same variables.
 *
 * @module modules/environment-source
 */

import {
  isProjectEnvUnavailable,
  type ProjectEnvSnapshot,
} from "#veryfront/platform/compat/process/project-env-contract.ts";
import { getTrustedProjectEnvSnapshot } from "#veryfront/platform/compat/process/env.ts";
import { arePackagesSeparate, setPackageCopy } from "./package-copies.ts";
import { rendererLogger } from "#veryfront/utils";
import { cacheNamespaceSegment } from "#veryfront/utils/hash-utils.ts";

const logger = rendererLogger.component("module-environment");
// Taken before any project module can change them.
const { hasOwn, keys } = Object;
const SEPARATOR = ".env-";
const MANY_COPIES = 10;

/** What modules were loaded with: variables, none of a project's own, or not known. */
type Variables = Readonly<Record<string, string>> | "host" | "unknown";

interface Source {
  copies: Variables[];
  /** Copies by snapshot, so that most requests compare no values. */
  known: WeakMap<ProjectEnvSnapshot, number>;
}

// Never shortened: the runtime keeps the modules, too, so a place can't be given out again.
const sources = new Map<string, Source>();
/** The folder names of every numbered place, each with the name for the plain source. */
const plainFolders = new Map<string, string>();
/** How a source is written as a folder name, on disk and in a file address. */
const folderNames = [
  cacheNamespaceSegment,
  encodeURIComponent,
  (sourceId: string) => encodeURIComponent(encodeURIComponent(sourceId)),
];

function hasSameVariables(a: Variables, b: Variables): boolean {
  if (typeof a === "string" || typeof b === "string") return a === b;
  const names = keys(a);
  if (names.length !== keys(b).length) return false;
  for (let index = 0; index < names.length; index++) {
    const name = names[index]!;
    if (!hasOwn(b, name) || a[name] !== b[name]) return false;
  }
  return true;
}

function readVariables(snapshot: ProjectEnvSnapshot | undefined): Variables {
  if (snapshot === undefined) return "host";
  return isProjectEnvUnavailable(snapshot) ? "unknown" : { ...snapshot };
}

function getCopy(projectId: string, sourceId: string, warnsOfMany = true): number {
  const key = JSON.stringify([projectId, sourceId]);
  let source = sources.get(key);
  if (!source) {
    source = { copies: [], known: new WeakMap() };
    sources.set(key, source);
  }
  const snapshot = getTrustedProjectEnvSnapshot();
  const known = snapshot && source.known.get(snapshot);
  if (known !== undefined) return known;

  const variables = readVariables(snapshot);
  const { copies } = source;
  let copy = 1;
  while (copy <= copies.length && !hasSameVariables(copies[copy - 1]!, variables)) copy++;
  if (copy > copies.length) {
    copies[copy - 1] = variables;
    if (warnsOfMany && copy >= MANY_COPIES) {
      logger.warn("Project modules are loaded for many environments", {
        projectId,
        copies: copy,
      });
    }
  }
  if (snapshot) source.known.set(snapshot, copy);
  return copy;
}

/**
 * Whether a content source has a number. Each server counts on its own, so a numbered
 * source never goes into a cache that servers share.
 */
export function isNumberedModuleSource(sourceId: string | undefined): boolean {
  return sourceId?.includes(SEPARATOR) === true;
}

/** The content source without the number that a copy has. */
export function getPlainModuleSource(sourceId: string): string {
  return sourceId.replace(/\.env-\d+$/, "");
}

/** The text with the plain source in place of each numbered one. */
function namePlainSources(text: string): string {
  if (plainFolders.size === 0) return text;
  return text.replaceAll(/[^/\\]+/g, (folder) => plainFolders.get(folder) ?? folder);
}

/** Removes the number of a copy from the texts of an error, which a page can show. */
export function nameNoCopy(error: unknown): void {
  for (
    let part = error, depth = 0;
    part instanceof Error && depth < 8;
    part = part.cause, depth++
  ) {
    for (const field of ["message", "stack", "detail"]) {
      const text: unknown = Reflect.get(part, field);
      if (typeof text !== "string") continue;
      const clean = namePlainSources(text);
      if (clean !== text) Reflect.set(part, field, clean);
    }
  }
}

/** Loads a module of a content source. An error names the plain source. */
export async function loadFromModuleSource<T>(
  sourceId: string | undefined,
  load: () => Promise<T>,
): Promise<T> {
  try {
    return await load();
  } catch (error) {
    if (sourceId && isNumberedModuleSource(sourceId)) nameNoCopy(error);
    throw error;
  }
}

/**
 * The content source under which modules load for the environment of this request. The
 * first environment has the plain one, and each other set of variables gets a number.
 */
export function getModuleSourceId<T extends string | undefined>(projectId: string, sourceId: T): T {
  if (sourceId === undefined) return sourceId;
  const copy = getCopy(projectId, sourceId);
  // A source that has such an ending itself always gets a number, so no two share a place.
  const numbered = copy > 1 || sourceId.includes(SEPARATOR);
  const place = numbered ? `${sourceId}${SEPARATOR}${copy}` : sourceId;
  if (numbered && !plainFolders.has(encodeURIComponent(place))) {
    for (const encode of folderNames) plainFolders.set(encode(place), encode(sourceId));
  }
  if (arePackagesSeparate()) {
    // Releases and branches with the same variables share packages. Preview code stays apart.
    const kind = getPlainModuleSource(sourceId).startsWith("preview") ? "preview" : "published";
    const packages = JSON.stringify([
      projectId,
      kind,
      getCopy(projectId, `packages:${kind}`, false),
    ]);
    setPackageCopy(projectId, place, packages);
  }
  return place as T;
}
