/**
 * Finished source checks of a release, for its other pages.
 *
 * Pages of one release share most of their files, and every build checks each file it bundles.
 * A check reads nothing but the text and its parse options, so the same text in the same release
 * has the same result. The key also holds the kind of file and whether it is a project's own.
 *
 * @module routing/api/module-loader/source-check-store
 */

import { computeHash } from "#veryfront/utils";
import type { SourceCheckReuse } from "./http-validator.ts";
import type { SourceCapabilityAnalysis, SourceParseOptions } from "./source-capability-analyzer.ts";

interface SourceCheckStoreOptions {
  maxProjectBytes: number;
  maxTotalBytes: number;
}

/** The release a build reads. */
export interface CheckedRelease {
  readonly projectId: string;
  readonly releaseId: string;
}

/** What a build knows about a file besides its text. */
export interface CheckedFile {
  /** The ending of its name, which decides how the bundler reads it. */
  readonly kind: string;
  /** The project's own file, not one of an installed package. */
  readonly own: boolean;
}

interface ProjectChecks {
  /** Oldest use first. */
  readonly results: Map<string, string>;
  bytes: number;
}

/** What an entry takes besides its text: two strings and a place in the map. */
const ENTRY_OVERHEAD = 128;

/** Text in memory takes up to two bytes per code unit. */
const sizeOf = (key: string, result: string) => (key.length + result.length) * 2 + ENTRY_OVERHEAD;

async function keyOf(
  releaseId: string,
  file: CheckedFile,
  task: "analyze" | "patterns",
  source: string,
  options: SourceParseOptions,
): Promise<string> {
  const { commonJS = null, javaScript = null } = options;
  return JSON.stringify([
    releaseId,
    file.kind,
    file.own,
    task,
    commonJS,
    javaScript,
    await computeHash(source),
  ]);
}

/**
 * Keeps results as text, so that no build can change what another one gets. Each project has its
 * own limit. When all of them together need too much, the project that waited longest goes first.
 */
export class SourceCheckStore {
  /** Oldest use first. */
  readonly #projects = new Map<string, ProjectChecks>();
  #bytes = 0;

  constructor(private readonly options: SourceCheckStoreOptions) {}

  get bytes(): number {
    return this.#bytes;
  }

  clear(): void {
    this.#projects.clear();
    this.#bytes = 0;
  }

  /** Reuses the results that `release` has for a text of this file. */
  reuse({ projectId, releaseId }: CheckedRelease, file: CheckedFile): SourceCheckReuse {
    return async (task, source, options, signal, check) => {
      // The hash can't tell apart two texts that are not valid Unicode.
      if (!source.isWellFormed()) return await check();
      const key = await keyOf(releaseId, file, task, source, options);
      const kept = this.#get(projectId, key);
      if (kept !== undefined) {
        // It can have been aborted since the lookup began.
        signal.throwIfAborted();
        return kept;
      }
      const result = await check();
      // Nothing tells why there is no result, and a module can reach a limit only once.
      if (result !== null && result.tooComplex !== true) this.#set(projectId, key, result);
      return result;
    };
  }

  #get(projectId: string, key: string): SourceCapabilityAnalysis | undefined {
    const project = this.#projects.get(projectId);
    const result = project?.results.get(key);
    if (!project || result === undefined) return undefined;
    project.results.delete(key);
    project.results.set(key, result);
    this.#projects.delete(projectId);
    this.#projects.set(projectId, project);
    return JSON.parse(result) as SourceCapabilityAnalysis;
  }

  #set(projectId: string, key: string, analysis: SourceCapabilityAnalysis): void {
    const result = JSON.stringify(analysis);
    const size = sizeOf(key, result);
    const { maxProjectBytes, maxTotalBytes } = this.options;
    if (size > maxProjectBytes) return;
    const project = this.#projects.get(projectId) ?? { results: new Map(), bytes: 0 };
    this.#projects.delete(projectId);
    this.#projects.set(projectId, project);
    this.#remove(project, key);
    project.results.set(key, result);
    project.bytes += size;
    this.#bytes += size;
    for (const oldest of project.results.keys()) {
      if (project.bytes <= maxProjectBytes) break;
      this.#remove(project, oldest);
    }
    for (const [id, { bytes }] of this.#projects) {
      if (this.#bytes <= maxTotalBytes || id === projectId) break;
      this.#projects.delete(id);
      this.#bytes -= bytes;
    }
  }

  #remove(project: ProjectChecks, key: string): void {
    const result = project.results.get(key);
    if (result === undefined) return;
    project.results.delete(key);
    project.bytes -= sizeOf(key, result);
    this.#bytes -= sizeOf(key, result);
  }
}
