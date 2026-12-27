import { inspectOkfDocument } from "veryfront/knowledge";
import { getErrorMessage } from "veryfront/errors";
import type { PublishedFileReceipt } from "../files/command.ts";
import { readKnowledgeIngestSourceKey } from "./command-helpers.ts";
import { buildPartResource, buildPartSourceKey, MAX_SOURCE_PARTS } from "./source-parts.ts";

/** A part document a previous ingest published that this source no longer needs. */
export interface ObsoleteKnowledgePart {
  /** Its position in the previous split, counted from 1. */
  part: number;
  remotePath: string;
  /**
   * The version the document carried when its identity was confirmed. A delete
   * is refused when the document has moved on from it, so a part another run
   * republished in the meantime is never deleted as obsolete.
   */
  versionId: string;
}

/** Resolves the current document of one ingest identity in the writable scope. */
export type FindKnowledgeIngestSource = (input: {
  rootPath: string;
  resource: string;
  legacySource: string;
  sourceKey: string;
}) => Promise<{ path: string; versionId: string } | undefined>;

export interface ObsoleteKnowledgePartsInput {
  rootPath: string;
  /** The source's own identity, without a part fragment. Part 1 carries it. */
  resource: string;
  legacySource: string;
  sourceKey: string;
  /** How many parts the source needs now; 1 when it indexes as one document. */
  partCount: number;
  findSource: FindKnowledgeIngestSource;
  /** Reads a published document back, to confirm the identity it carries. */
  readRemoteFile: (
    remotePath: string,
  ) => Promise<{ content: string; versionId?: string } | undefined>;
  signal?: AbortSignal;
}

/** Reads the established resource only from the source's own canonical document. */
export async function readPublishedKnowledgeResource(
  input: Omit<ObsoleteKnowledgePartsInput, "partCount">,
): Promise<string | undefined> {
  const found = await input.findSource(input);
  if (!found) return undefined;
  if (
    !found.path.startsWith(`${input.rootPath}/`) ||
    found.path.split("/").some((segment) => segment === "." || segment === "..") ||
    found.path.includes("\\") || !found.path.endsWith(".md")
  ) throw new Error("Source lookup returned a path outside the requested Markdown scope");
  const document = await input.readRemoteFile(found.path);
  input.signal?.throwIfAborted();
  if (!document) return undefined;
  const metadata = inspectOkfDocument(found.path, document.content).metadata;
  return readKnowledgeIngestSourceKey(metadata) === input.sourceKey &&
      typeof metadata.resource === "string" && metadata.resource.length > 0
    ? metadata.resource
    : undefined;
}

/**
 * The identity one part of this source carries, or `undefined` when the source
 * has no canonical key to derive one from.
 *
 * Splitting requires a canonical key, so a source without one has never
 * published a part document and has nothing to retire. Reporting that as a
 * failure would fail the ingest of a source that only ever published once.
 */
function buildPartIdentity(
  resource: string,
  sourceKey: string,
  part: number,
): { resource: string; sourceKey: string } | undefined {
  const partResource = buildPartResource(resource, part);
  try {
    return { resource: partResource, sourceKey: buildPartSourceKey(sourceKey, partResource, part) };
  } catch {
    return undefined;
  }
}

/** Whether a document carries exactly the identity of the part being retired. */
function carriesPartIdentity(
  remotePath: string,
  content: string,
  resource: string,
  sourceKey: string,
): boolean {
  let metadata: Record<string, unknown>;
  try {
    metadata = inspectOkfDocument(remotePath, content).metadata;
  } catch {
    // A document that does not parse as canonical knowledge cannot prove it
    // belongs to this source, so it is not a candidate.
    return false;
  }
  return metadata.resource === resource &&
    readKnowledgeIngestSourceKey(metadata) === sourceKey;
}

/**
 * Finds the part documents a previous ingest of this source published beyond the
 * `partCount` parts it needs now.
 *
 * A split numbers its parts without gaps, so the search stops at the first
 * position this source has no document for. Each candidate is found by its own
 * ingest identity — the source's resource with a `#part-K` fragment — and then
 * read back to confirm the document carries that identity, so a hand-written
 * file that merely holds a part's name is never a candidate.
 */
export async function planObsoleteKnowledgeParts(
  input: ObsoleteKnowledgePartsInput,
): Promise<ObsoleteKnowledgePart[]> {
  const obsolete: ObsoleteKnowledgePart[] = [];
  for (let part = input.partCount + 1; part <= MAX_SOURCE_PARTS; part++) {
    input.signal?.throwIfAborted();
    const identity = buildPartIdentity(input.resource, input.sourceKey, part);
    if (!identity) return obsolete;
    const { resource, sourceKey } = identity;
    const found = await input.findSource({
      rootPath: input.rootPath,
      resource,
      legacySource: buildPartResource(input.legacySource, part),
      sourceKey,
    });
    if (!found) return obsolete;
    input.signal?.throwIfAborted();
    const document = await input.readRemoteFile(found.path);
    if (!document || !carriesPartIdentity(found.path, document.content, resource, sourceKey)) {
      // The document at the matched path does not carry this part's identity,
      // so retiring it would delete something this source never published.
      return obsolete;
    }
    obsolete.push({
      part,
      remotePath: found.path,
      versionId: document.versionId ?? found.versionId,
    });
  }
  return obsolete;
}

interface SourcePublication {
  rootPath: string;
  resource: string;
  legacySource: string;
  sourceKey: string;
  findSource: FindKnowledgeIngestSource;
  firstPublication: PublishedFileReceipt;
}

async function isCurrentPublication(input: SourcePublication): Promise<boolean> {
  const { path, version_id } = input.firstPublication;
  const current = await input.findSource(input);
  return Boolean(version_id) && current?.path === path && current.versionId === version_id;
}

/**
 * Check after claiming the target, before each write. An update requires the
 * claimed version, so it cannot recreate a part removed by another run. A
 * create can land after cleanup passed an absent position. Check it again
 * before indexing and undo only this write, never a subsequent replacement.
 */
export async function guardQueuedPart(
  input: SourcePublication,
  created?: {
    receipt: PublishedFileReceipt;
    deleteRemoteFile: (path: string, expected: { versionId: string }) => Promise<void>;
  },
): Promise<void> {
  if (await isCurrentPublication(input)) return;
  if (created) {
    const { path, version_id } = created.receipt;
    if (!version_id) throw new Error(`Cannot remove superseded part ${path} without a version.`);
    await created.deleteRemoteFile(path, { versionId: version_id });
  }
  throw new Error(
    `Stopped publishing parts of ${input.firstPublication.path}: the published source is no longer current.`,
  );
}

/**
 * Retires the part documents this source no longer needs, last position first.
 *
 * Deleting from the last position down keeps the remaining parts contiguous, so
 * a delete that fails leaves a run the next ingest of this source finds and
 * retries from. The forward order would strand every later part behind the gap
 * it opens, because the search stops at the first absent position.
 *
 * Each delete carries the version the plan confirmed the part's identity at, so
 * the content API refuses it with a conflict when the document has moved on. A
 * concurrent ingest of the same source publishing a longer version would
 * otherwise lose the part it had just written. The document is also read again
 * immediately before the delete, which names that conflict precisely and passes
 * over a part another run has already retired.
 *
 * A failed delete throws, so the caller fails this source's ingest. The parts
 * the run published stay published: the source answers from its current content
 * and one obsolete part, which is the state the run started from.
 */
export async function retireObsoleteKnowledgeParts(
  input: ObsoleteKnowledgePartsInput & {
    firstPublication: PublishedFileReceipt;
    deleteRemoteFile: (remotePath: string, expected: { versionId: string }) => Promise<void>;
    onRetired?: (retired: ObsoleteKnowledgePart) => void;
  },
): Promise<ObsoleteKnowledgePart[]> {
  const obsolete = await planObsoleteKnowledgeParts(input);
  if (!obsolete.length) return [];

  // Every ingest writes part 1 before any later part. Check it *after* collecting
  // all candidate versions, or discovery could adopt a newer run's own parts.
  // Subsequent replacements are protected by the conditional deletes below.
  input.signal?.throwIfAborted();
  if (!await isCurrentPublication(input)) {
    const { path } = input.firstPublication;
    throw new Error(
      `Refused to retire parts of ${path}: the published source is no longer current.`,
    );
  }

  const retired: ObsoleteKnowledgePart[] = [];
  for (let index = obsolete.length - 1; index >= 0; index--) {
    const part = obsolete[index]!;
    input.signal?.throwIfAborted();
    const current = await input.readRemoteFile(part.remotePath);
    // Another run retiring the same split already removed it. Nothing is lost.
    if (!current) continue;
    if ((current.versionId ?? part.versionId) !== part.versionId) {
      throw new Error(
        `Refused to retire ${part.remotePath}, which this source no longer needs: ` +
          "another run published it while this one was retiring it.",
      );
    }
    input.signal?.throwIfAborted();
    try {
      await input.deleteRemoteFile(part.remotePath, { versionId: part.versionId });
    } catch (error) {
      throw new Error(
        `Failed to retire ${part.remotePath}, which this source no longer needs: ${
          getErrorMessage(error)
        }`,
        { cause: error },
      );
    }
    input.onRetired?.(part);
    retired.push(part);
  }
  // Report the retired parts in the order they were published.
  return retired.reverse();
}
