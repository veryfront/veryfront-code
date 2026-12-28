import { createFileSystem } from "veryfront/internal/platform";
import { inspectOkfDocument } from "veryfront/knowledge";
import { computeHash } from "veryfront/internal/utils";
import {
  chunkWithOffsets,
  chunkWithPages,
  type Embedding,
  embedding,
  type PagedTextChunk,
} from "veryfront/embedding";
import type { ApiClient } from "#cli/shared/config";
import type { PublishedFileReceipt } from "../files/command.ts";

export interface CanonicalKnowledgeIndexReceipt {
  file_id: string;
  version_id: string;
  path: string;
  checksum: string;
  indexed_chunk_count: number;
  model: { name: string; provider: string; dimension: number } | null;
}

export interface IndexKnowledgeDocumentInput {
  client: ApiClient;
  projectSlug: string;
  branch: string;
  published: PublishedFileReceipt;
  localPath: string;
  signal?: AbortSignal;
  embedder?: Embedding;
  /** Only the immutable existing-version path may accept a legacy null API checksum. */
  checksumAcknowledgement?: "legacy-null";
  /**
   * Accept the platform's own index when the gateway refuses the login, looking
   * this long and this often. Only for a caller outside the platform: the hosted
   * ingest task builds that index, so it must report the refusal at once.
   */
  platformIndexWait?: { timeoutMs: number; intervalMs: number };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Mirrors the API's chunk cap for one atomic canonical index request. */
export const MAX_INDEX_CHUNKS = 750;
// Mirrors the API's MAX_CANONICAL_INDEX_BYTES for one canonical index request.
export const MAX_INDEX_BYTES = 32 * 1024 * 1024;

/**
 * The chunks one atomic index request covers for a canonical document body.
 *
 * Only documents parsed from a PDF carry generated page markers; extraction
 * escapes marker-shaped text in the PDF. Other knowledge is authored text.
 * Callers that decide how to split a source must use this exact plan, so that a
 * part they produce indexes with the chunk count they counted.
 */
export async function planKnowledgeDocumentChunks(
  body: string,
  sourceType: unknown,
): Promise<PagedTextChunk[]> {
  const paged = typeof sourceType === "string" && sourceType.trim().toLowerCase() === "pdf"
    ? await chunkWithPages(body)
    : (await chunkWithOffsets(body)).map((part) => ({
      ...part,
      page: undefined,
      pageText: part.content,
    }));
  return paged.filter((part) => part.content.trim().length > 0);
}

interface KnowledgeIndexStatusItem {
  path: string;
  file_id: string;
  file_version_id: string;
  index_ready: boolean;
  /** The platform's index run failed, so waiting longer cannot make the file ready. */
  index_failed: boolean;
}

interface KnowledgeIndexStatusResponse {
  data: KnowledgeIndexStatusItem[];
}

interface BranchListItem {
  id: string;
  name: string;
}

interface ListBranchesResponse {
  data: BranchListItem[];
  page_info?: { next?: string };
}

interface PublishedCanonicalVersion {
  path: string;
  file_id: string;
  version_id: string;
  checksum?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseKnowledgeIndexStatusResponse(value: unknown): KnowledgeIndexStatusResponse {
  if (!isRecord(value) || !Array.isArray(value.data)) {
    throw new Error("Knowledge index status response was invalid.");
  }
  const data: KnowledgeIndexStatusItem[] = [];
  for (const item of value.data) {
    if (!isRecord(item)) throw new Error("Knowledge index status response was invalid.");
    const { path, file_id, file_version_id, index_ready } = item;
    if (
      typeof path !== "string" || typeof file_id !== "string" ||
      typeof file_version_id !== "string" || typeof index_ready !== "boolean"
    ) {
      throw new Error("Knowledge index status response was invalid.");
    }
    const index_failed = isRecord(item.index) && item.index.state === "failed";
    data.push({ path, file_id, file_version_id, index_ready, index_failed });
  }
  return { data };
}

function parseListBranchesResponse(value: unknown): ListBranchesResponse {
  if (!isRecord(value) || !Array.isArray(value.data)) {
    throw new Error("Branch lookup response was invalid.");
  }
  const data: BranchListItem[] = [];
  for (const item of value.data) {
    if (!isRecord(item)) throw new Error("Branch lookup response was invalid.");
    const { id, name } = item;
    if (typeof id !== "string" || typeof name !== "string") {
      throw new Error("Branch lookup response was invalid.");
    }
    data.push({ id, name });
  }
  const next = isRecord(value.page_info) && typeof value.page_info.next === "string"
    ? value.page_info.next
    : undefined;
  return { data, ...(next ? { page_info: { next } } : {}) };
}

async function findBranchIdByName(input: IndexKnowledgeDocumentInput): Promise<string | undefined> {
  let cursor: string | undefined;
  let match: BranchListItem | undefined;
  do {
    const response = parseListBranchesResponse(
      await input.client.get<unknown>(
        `/projects/${encodeURIComponent(input.projectSlug)}/branches`,
        {
          search: input.branch,
          limit: "100",
          ...(cursor ? { cursor } : {}),
        },
        input.signal ? { signal: input.signal, retryPolicy: "none" } : undefined,
      ),
    );
    input.signal?.throwIfAborted();
    const exact = response.data.filter((branch) => branch.name === input.branch);
    if (exact.length > 1 || (match && exact.length > 0)) {
      throw new Error(
        "Branch lookup returned multiple exact matches for empty canonical indexing.",
      );
    }
    match = exact[0] ?? match;
    cursor = response.page_info?.next;
  } while (cursor);
  if (!match) return undefined;
  if (!UUID.test(match.id)) {
    throw new Error("Branch lookup returned an invalid branch id for empty canonical indexing.");
  }
  return match.id;
}

async function buildPreviewBranchLookupTarget(input: IndexKnowledgeDocumentInput) {
  const branch = input.branch;
  if (branch === "main") return { kind: "preview_branch", branch_id: null };
  const namedBranchId = await findBranchIdByName(input);
  if (namedBranchId) return { kind: "preview_branch", branch_id: namedBranchId };
  if (UUID.test(branch)) return { kind: "preview_branch", branch_id: branch };
  throw new Error(
    "Branch lookup did not return the requested branch for empty canonical indexing.",
  );
}

function requirePublishedCanonicalVersion(
  published: PublishedFileReceipt,
): PublishedCanonicalVersion {
  if (
    !published.file_id || !UUID.test(published.file_id) ||
    !published.version_id || !UUID.test(published.version_id)
  ) {
    throw new Error(
      "Canonical publication did not return file_id and version_id; update the API before indexing knowledge.",
    );
  }
  return {
    path: published.path,
    file_id: published.file_id,
    version_id: published.version_id,
    ...(published.checksum ? { checksum: published.checksum } : {}),
  };
}

type PreviewBranchLookupTarget = Awaited<ReturnType<typeof buildPreviewBranchLookupTarget>>;

/** The index status of the published version, or undefined when the branch now holds another version. */
async function readPublishedIndexStatus(
  input: IndexKnowledgeDocumentInput,
  published: PublishedCanonicalVersion,
  lookup_target: PreviewBranchLookupTarget,
): Promise<KnowledgeIndexStatusItem | undefined> {
  const { signal } = input;
  const result = parseKnowledgeIndexStatusResponse(
    await input.client.post<unknown>(
      `/projects/${encodeURIComponent(input.projectSlug)}/knowledge/index-status`,
      {
        paths: [published.path],
        lookup_target,
      },
      signal ? { signal, retryPolicy: "none" } : undefined,
    ),
  );
  signal?.throwIfAborted();
  return result.data.find((item) =>
    item.path === published.path && item.file_id === published.file_id &&
    item.file_version_id === published.version_id
  );
}

async function readEmptyCanonicalIndexReceipt(
  input: IndexKnowledgeDocumentInput,
  published: PublishedCanonicalVersion,
  source: string,
): Promise<CanonicalKnowledgeIndexReceipt> {
  const lookup_target = await buildPreviewBranchLookupTarget(input);
  const current = await readPublishedIndexStatus(input, published, lookup_target);
  if (!current?.index_ready) {
    throw new Error(
      "Empty canonical index readiness does not match the published document version.",
    );
  }
  const checksum = await computeHash(source);
  if (published.checksum !== undefined && published.checksum !== checksum) {
    throw new Error(
      "Empty canonical index readiness requires the verified complete source checksum.",
    );
  }
  return {
    file_id: published.file_id,
    version_id: published.version_id,
    path: published.path,
    checksum: published.checksum ?? checksum,
    indexed_chunk_count: 0,
    model: null,
  };
}

export const PLATFORM_INDEX_WAIT = { timeoutMs: 5 * 60_000, intervalMs: 3_000 };

/** The Veryfront gateway refused this login. A provider's own 401 does not count. */
function isGatewayLoginRefusal(error: unknown): boolean {
  return isRecord(error) && error.status === 401 && error.viaVeryfrontGateway === true;
}

async function waitFor(ms: number, signal: AbortSignal): Promise<void> {
  await new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
  signal.throwIfAborted();
}

/**
 * Wait until the platform has indexed the published version itself.
 *
 * The login of a sandbox command may write project files but not call models.
 * The platform indexes a saved knowledge file on its own, so that index is the
 * proof of success. Every other outcome keeps the gateway's refusal as the
 * failure: a login the API refuses too, a newer version, a failed index run
 * or no index in time.
 */
async function waitForPlatformIndex(
  input: IndexKnowledgeDocumentInput,
  published: PublishedCanonicalVersion,
  refusal: unknown,
  { timeoutMs, intervalMs }: { timeoutMs: number; intervalMs: number },
): Promise<void> {
  // One signal bounds the requests and the pauses, so a stalled request cannot outlast the wait.
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout;
  const bounded = { ...input, signal };
  try {
    const lookup_target = await buildPreviewBranchLookupTarget(bounded);
    let current = await readPublishedIndexStatus(bounded, published, lookup_target);
    while (current && !current.index_ready && !current.index_failed) {
      await waitFor(intervalMs, signal);
      current = await readPublishedIndexStatus(bounded, published, lookup_target);
    }
    if (current?.index_ready) return;
  } catch {
    input.signal?.throwIfAborted();
  }
  throw refusal;
}

/**
 * Index the exact published canonical version, never a synthetic RAG document.
 *
 * Returns undefined when `platformIndexWait` is set, the gateway refused this login and the platform
 * indexed the version itself: there is then no receipt for a committed request.
 */
export async function indexKnowledgeDocument(
  input: IndexKnowledgeDocumentInput,
): Promise<CanonicalKnowledgeIndexReceipt | undefined> {
  const { published, signal } = input;
  signal?.throwIfAborted();
  if (!published.path.startsWith("knowledge/") || !/\.md$/i.test(published.path)) {
    throw new Error("Canonical indexing requires a knowledge Markdown file.");
  }
  const canonicalVersion = requirePublishedCanonicalVersion(published);
  const source = await createFileSystem().readTextFile(input.localPath);
  signal?.throwIfAborted();
  const sourceChecksum = await computeHash(source);
  if (canonicalVersion.checksum !== undefined && sourceChecksum !== canonicalVersion.checksum) {
    throw new Error("Canonical indexing requires the verified complete source checksum.");
  }
  if (
    input.checksumAcknowledgement === "legacy-null" &&
    (!canonicalVersion.checksum || sourceChecksum !== canonicalVersion.checksum)
  ) {
    throw new Error("Legacy canonical indexing requires the verified complete source checksum.");
  }
  const inspected = inspectOkfDocument(canonicalVersion.path, source);
  const body = inspected.body;
  const parts = await planKnowledgeDocumentChunks(body, inspected.metadata.source_type);
  const texts = parts.map((part) => part.content);
  // Stored content must equal its source span, so a chunk that starts mid-page
  // carries its page in the embedded text and in `metadata.page` instead.
  const embeddedTexts = parts.map((part) => part.pageText);
  if (texts.length === 0) {
    return readEmptyCanonicalIndexReceipt(input, canonicalVersion, source);
  }
  if (texts.length > MAX_INDEX_CHUNKS) {
    throw new Error(
      `Knowledge document requires ${texts.length} chunks; the atomic index limit is ${MAX_INDEX_CHUNKS}. Split the source into smaller documents and retry.`,
    );
  }
  signal?.throwIfAborted();
  const embedder = input.embedder ?? embedding({});
  let vectors: number[][];
  try {
    vectors = await embedder.embedMany(embeddedTexts, { signal });
  } catch (error) {
    signal?.throwIfAborted();
    if (!input.platformIndexWait || !isGatewayLoginRefusal(error)) throw error;
    await waitForPlatformIndex(input, canonicalVersion, error, input.platformIndexWait);
    return undefined;
  }
  signal?.throwIfAborted();
  const dimension = vectors[0]?.length ?? 0;
  function validateEmbeddingModel() {
    if (
      ![768, 1024, 1536, 3072, 4096].includes(dimension) ||
      vectors.length !== texts.length ||
      vectors.some((vector) =>
        vector.length !== dimension || vector.some((value) => !Number.isFinite(value))
      )
    ) {
      throw new Error(
        "Embedding provider returned an invalid count, dimension, or non-finite vector.",
      );
    }
    const normalizedModel = embedder.model.startsWith("veryfront-cloud/")
      ? embedder.model.slice("veryfront-cloud/".length)
      : embedder.model;
    const separator = normalizedModel.indexOf("/");
    if (separator <= 0 || separator === normalizedModel.length - 1) {
      throw new Error("Embedding model must identify its provider and model name.");
    }
    const model = {
      provider: normalizedModel.slice(0, separator),
      name: normalizedModel.slice(separator + 1),
      dimension,
    };
    return model;
  }
  const model = validateEmbeddingModel();
  const bodyOffset = source.length - body.length;
  const chunks = parts.map(({ content, startOffset: start, endOffset: end, page }, chunk_index) => {
    if (body.slice(start, end) !== content) {
      throw new Error("Knowledge chunk does not match its canonical source position.");
    }
    return {
      chunk_index,
      content,
      start_offset: bodyOffset + start,
      end_offset: bodyOffset + end,
      token_count: Math.max(1, Math.ceil(content.length / 4)),
      metadata: {
        source: published.path,
        document_id: canonicalVersion.file_id,
        file_version_id: canonicalVersion.version_id,
        title: inspected.metadata.title ?? published.path,
        okf_metadata: inspected.metadata,
        ...(page === undefined ? {} : { page }),
      },
      vector: vectors[chunk_index]!,
    };
  });
  const payload = { expected_version_id: canonicalVersion.version_id, chunks, model };
  if (new TextEncoder().encode(JSON.stringify(payload)).byteLength > MAX_INDEX_BYTES) {
    throw new Error(
      `Knowledge index exceeds the ${
        MAX_INDEX_BYTES / 1024 / 1024
      } MiB atomic request limit. Split the source into smaller documents and retry.`,
    );
  }
  signal?.throwIfAborted();
  const result = await input.client.post<
    Omit<CanonicalKnowledgeIndexReceipt, "checksum"> & { checksum: string | null }
  >(
    `/projects/${encodeURIComponent(input.projectSlug)}/branches/${
      encodeURIComponent(input.branch)
    }/files/${encodeURIComponent(published.path)}/index`,
    payload,
    signal ? { signal, retryPolicy: "none" } : undefined,
  );
  signal?.throwIfAborted();
  function acknowledgedSourceChecksum(): string | undefined {
    if (typeof result.checksum === "string" && result.checksum) return result.checksum;
    if (input.checksumAcknowledgement === "legacy-null" && result.checksum === null) {
      return canonicalVersion.checksum;
    }
    return undefined;
  }
  const acknowledgedChecksum = acknowledgedSourceChecksum();
  if (
    result.file_id !== canonicalVersion.file_id ||
    result.version_id !== canonicalVersion.version_id ||
    result.path !== published.path || typeof acknowledgedChecksum !== "string" ||
    !acknowledgedChecksum ||
    (canonicalVersion.checksum !== undefined &&
      acknowledgedChecksum !== canonicalVersion.checksum) ||
    result.indexed_chunk_count !== texts.length ||
    result.model?.name !== model.name || result.model?.provider !== model.provider ||
    result.model?.dimension !== dimension
  ) {
    throw new Error(
      "Canonical index acknowledgement does not match the published document version and model.",
    );
  }
  return { ...result, checksum: acknowledgedChecksum };
}
