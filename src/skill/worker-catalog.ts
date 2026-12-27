/**
 * Project skill catalog for an isolated project worker.
 *
 * The host discovers a project's skills and registers them in its own realm.
 * A project worker evaluates route and page modules in a separate realm whose
 * skill registry starts empty, so an agent constructed there could not resolve
 * a `skills: [...]` selector. The host therefore sends the catalog metadata
 * with each worker request, and the worker registers it before it loads a
 * project module. Selector resolution then gives the same answer in both
 * realms.
 *
 * The catalog carries identity and advertised metadata only. Skill files stay
 * on the host: a catalog skill has no readable files in the worker.
 *
 * @module skill/worker-catalog
 */

import type { FileSystemAdapter } from "#veryfront/platform/adapters/base.ts";
import { SKILL_SELECTOR_MAX_DEFINITIONS } from "./limits.ts";
import { skillRegistryInternal } from "./registry.ts";
import type { Skill } from "./types.ts";

/** One skill as the host describes it to a project worker. */
export interface WorkerSkillCatalogEntry {
  id: string;
  name: string;
  displayName?: string;
  description: string;
  allowedTools?: string[];
  ownerAgentId?: string;
  shortName?: string;
}

/** Skills visible in one project, ordered by id. */
export type WorkerSkillCatalog = readonly WorkerSkillCatalogEntry[];

/** Most skills one catalog may carry. */
export const WORKER_SKILL_CATALOG_MAX_ENTRIES = SKILL_SELECTOR_MAX_DEFINITIONS;
/** Combined UTF-8 size of every string in one catalog. */
export const WORKER_SKILL_CATALOG_MAX_UTF8_BYTES = 4 * 1024 * 1024;

const stringify = JSON.stringify;
const textEncoder = new TextEncoder();
const EMPTY_CATALOG_IDENTITY = "[]";

function compareIds(left: WorkerSkillCatalogEntry, right: WorkerSkillCatalogEntry): number {
  if (left.id < right.id) return -1;
  return left.id > right.id ? 1 : 0;
}

function toCatalogEntry(skill: Skill): WorkerSkillCatalogEntry {
  const { metadata } = skill;
  return {
    id: skill.id,
    name: metadata.name,
    ...(metadata.displayName === undefined ? {} : { displayName: metadata.displayName }),
    description: metadata.description,
    ...(metadata.allowedTools === undefined ? {} : { allowedTools: [...metadata.allowedTools] }),
    ...(skill.ownerAgentId === undefined ? {} : { ownerAgentId: skill.ownerAgentId }),
    ...(skill.shortName === undefined ? {} : { shortName: skill.shortName }),
  };
}

/**
 * A stable string for one catalog: equal catalogs give equal strings. Hosts
 * fold it into the worker's identity, so a worker only ever serves one catalog.
 */
export function workerSkillCatalogIdentity(catalog: WorkerSkillCatalog | undefined): string {
  return catalog === undefined || catalog.length === 0
    ? EMPTY_CATALOG_IDENTITY
    : stringify(catalog);
}

/**
 * Describe the skills registered for the current project scope, for a worker
 * request. Returns `undefined` when the project has no skills.
 */
export function snapshotWorkerSkillCatalog(): WorkerSkillCatalog | undefined {
  const skills = skillRegistryInternal.getAll();
  if (skills.size === 0) return undefined;
  if (skills.size > WORKER_SKILL_CATALOG_MAX_ENTRIES) {
    throw new RangeError(
      `A project may expose at most ${WORKER_SKILL_CATALOG_MAX_ENTRIES} skills to an isolated runtime`,
    );
  }

  const catalog: WorkerSkillCatalogEntry[] = [];
  for (const skill of skills.values()) catalog.push(toCatalogEntry(skill));
  catalog.sort(compareIds);
  if (textEncoder.encode(stringify(catalog)).byteLength > WORKER_SKILL_CATALOG_MAX_UTF8_BYTES) {
    throw new RangeError("Project skill metadata exceeds the isolated runtime limit");
  }
  return catalog;
}

function skillFilesUnavailable(): never {
  throw new Error("Skill files are not available in an isolated project runtime");
}

function rejectSkillFileAccess(): Promise<never> {
  return Promise.reject(new Error("Skill files are not available in an isolated project runtime"));
}

/** File access for catalog skills: every operation is refused. */
const CATALOG_SKILL_FILES: FileSystemAdapter = Object.freeze({
  symlinkSemantics: "none" as const,
  readFile: rejectSkillFileAccess,
  writeFile: rejectSkillFileAccess,
  exists: rejectSkillFileAccess,
  readDir: skillFilesUnavailable,
  stat: rejectSkillFileAccess,
  mkdir: rejectSkillFileAccess,
  remove: rejectSkillFileAccess,
  makeTempDir: rejectSkillFileAccess,
  watch: skillFilesUnavailable,
});

function toCatalogSkill(entry: WorkerSkillCatalogEntry, index: number): Skill {
  return {
    id: entry.id,
    metadata: {
      name: entry.name,
      ...(entry.displayName === undefined ? {} : { displayName: entry.displayName }),
      description: entry.description,
      ...(entry.allowedTools === undefined ? {} : { allowedTools: [...entry.allowedTools] }),
    },
    // A catalog skill has no files here; the root only names its slot.
    rootPath: `catalog/${index}`,
    fsAdapter: CATALOG_SKILL_FILES,
    ...(entry.ownerAgentId === undefined ? {} : { ownerAgentId: entry.ownerAgentId }),
    ...(entry.shortName === undefined ? {} : { shortName: entry.shortName }),
  };
}

let appliedIdentity = EMPTY_CATALOG_IDENTITY;
let appliedSkillIds: string[] = [];

/**
 * Make this realm's skill registry match `catalog`.
 *
 * Applying the catalog already in effect does nothing. A different catalog
 * replaces every skill a previous catalog registered, so a removed skill stops
 * resolving and an added one starts. Skills the project registered itself are
 * left alone unless the catalog names the same id.
 */
export function applyWorkerSkillCatalog(catalog: WorkerSkillCatalog | undefined): void {
  const identity = workerSkillCatalogIdentity(catalog);
  if (identity === appliedIdentity) return;

  for (const id of appliedSkillIds) skillRegistryInternal.delete(id);
  appliedSkillIds = [];
  // A failed registration leaves the catalog unapplied, so the next request
  // starts over instead of trusting a partial registry.
  appliedIdentity = "";

  const entries = catalog ?? [];
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]!;
    skillRegistryInternal.register(entry.id, toCatalogSkill(entry, index));
    appliedSkillIds.push(entry.id);
  }
  appliedIdentity = identity;
}
