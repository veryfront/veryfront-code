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

function hasSameVariables(a: Variables, b: Variables): boolean {
  if (typeof a === "string" || typeof b === "string") return a === b;
  const names = Object.keys(a);
  return names.length === Object.keys(b).length &&
    names.every((name) => Object.hasOwn(b, name) && a[name] === b[name]);
}

function readVariables(snapshot: ProjectEnvSnapshot | undefined): Variables {
  if (snapshot === undefined) return "host";
  return isProjectEnvUnavailable(snapshot) ? "unknown" : { ...snapshot };
}

function getCopy(projectId: string, sourceId: string): number {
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
  let copy = source.copies.findIndex((other) => hasSameVariables(other, variables)) + 1;
  if (copy === 0) {
    copy = source.copies.push(variables);
    if (copy >= MANY_COPIES) {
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

/** Names the plain source in the text of an error, which a page can show. */
export function withPlainModuleSource(error: unknown, sourceId: string | undefined): unknown {
  if (!(error instanceof Error) || !sourceId || !isNumberedModuleSource(sourceId)) return error;
  const plain = getPlainModuleSource(sourceId);
  const clean = (text: string) =>
    [cacheNamespaceSegment, encodeURIComponent].reduce(
      (result, encode) => result.replaceAll(encode(sourceId), encode(plain)),
      text,
    );
  try {
    const stack = error.stack;
    error.message = clean(error.message);
    if (stack) error.stack = clean(stack);
    return error;
  } catch {
    return new Error(clean(error.message));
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
  const place = copy === 1 && !sourceId.includes(SEPARATOR)
    ? sourceId
    : `${sourceId}${SEPARATOR}${copy}`;
  if (arePackagesSeparate()) {
    // Releases and branches with the same variables share packages. Preview code stays apart.
    const kind = getPlainModuleSource(sourceId).startsWith("preview") ? "preview" : "published";
    const packages = JSON.stringify([projectId, kind, getCopy(projectId, `packages:${kind}`)]);
    setPackageCopy(projectId, place, packages);
  }
  return place as T;
}
