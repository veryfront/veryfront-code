const CREATED_AT = "2027-01-01T00:00:00.000Z";

/** One request the fake Veryfront Cloud API received. */
export interface FakeCloudRequest {
  method: string;
  path: string;
  /** Bearer or Google API key the host sent. */
  credential: string | null;
  body: Record<string, unknown> | undefined;
}

export interface FakeMatch {
  documentId: string;
  title: string;
  text: string;
  filePath?: string;
  /** Source of the indexed text, when it differs from the listed document's. */
  source?: string;
  /** Content indexed outside the store: searchable, but no store document. */
  unlisted?: boolean;
  /** Text of a store document that is removed or not committed yet. */
  uncommitted?: boolean;
}

export interface FakeCloudRagApiOptions {
  /** What a search finds, by project slug. */
  matches?: Record<string, FakeMatch[]>;
  documentsNeedingRebuild?: number;
  /** Status the AI gateway answers an embedding call with. */
  embeddingStatus?: number;
  /** Runs when a request arrives, before it is answered. May change `documents`. */
  onRequest?: (request: FakeCloudRequest, documents: FakeDocuments) => void;
}

/** Document records by project slug. */
export type FakeDocuments = Map<string, Array<Record<string, unknown>>>;

/** The record the fake API keeps for the document of a match. */
export function fakeDocument({ documentId, title }: FakeMatch): Record<string, unknown> {
  return {
    id: documentId,
    title,
    source: `upload:${title}`,
    type: "txt",
    created_at: CREATED_AT,
    metadata: {},
    revision: "a".repeat(64),
  };
}

function countEmbeddingInputs(body: Record<string, unknown> | undefined): number {
  const inputs = body?.requests ?? body?.input;
  return Array.isArray(inputs) ? inputs.length : 1;
}

/** One answer that both the OpenAI and the Google embedding clients can read. */
function answerEmbedding(request: FakeCloudRequest, status: number | undefined): Response {
  if (status) return Response.json({ error: "refused" }, { status });
  const values = Array.from({ length: 768 }, () => 0.5);
  const vectors = Array.from({ length: countEmbeddingInputs(request.body) }, () => values);
  return Response.json({
    object: "list",
    model: "test",
    data: vectors.map((embedding, index) => ({ object: "embedding", index, embedding })),
    embedding: { values },
    embeddings: vectors.map((vector) => ({ values: vector })),
    usage: { prompt_tokens: 1, total_tokens: 1 },
  });
}

function toSearchHit(match: FakeMatch): Record<string, unknown> {
  return {
    score: 0.9,
    chunk: {
      content: match.text,
      file_path: match.unlisted
        ? match.documentId
        : match.filePath ?? `.veryfront/rag/documents/${match.documentId}.txt`,
      metadata: {
        ...(match.unlisted ? {} : { document_id: match.documentId }),
        title: match.title,
        source: match.source ?? `upload:${match.title}`,
        type: "txt",
      },
    },
  };
}

function answerSearch(
  request: FakeCloudRequest,
  matches: FakeMatch[],
  documentsNeedingRebuild: number | undefined,
): Response {
  return Response.json({
    data: matches.map(toSearchHit),
    ...(request.body?.document_scope ? { document_scope_version: 1 } : {}),
    ...(documentsNeedingRebuild === undefined
      ? {}
      : { documents_needing_rebuild: documentsNeedingRebuild }),
  });
}

function answerDocuments(
  { method, body }: FakeCloudRequest,
  stored: Array<Record<string, unknown>>,
): Response {
  if (method !== "POST") return Response.json({ data: stored, page_info: { next: null } });
  const document = { ...body, created_at: CREATED_AT, revision: "b".repeat(64) };
  stored.push(document);
  return Response.json(document);
}

function answerDocument(
  { method, path, body }: FakeCloudRequest,
  stored: Array<Record<string, unknown>>,
): Response {
  const id = path.slice(path.lastIndexOf("/") + 1);
  const index = stored.findIndex((document) => document.id === id);
  if (index < 0) return Response.json({ message: "Not found" }, { status: 404 });
  if (method === "DELETE") {
    stored.splice(index, 1);
    return new Response(null, { status: 204 });
  }
  stored[index] = { ...stored[index], ...body };
  return Response.json(stored[index]);
}

function answerChunks({ method, body }: FakeCloudRequest): Response {
  if (method === "DELETE") return new Response(null, { status: 204 });
  if (method === "GET") return Response.json({ data: [], page_info: { next: null } });
  const chunks = body?.chunks as Array<{ chunk_index: number }>;
  return Response.json({
    chunks: chunks.map(({ chunk_index }) => ({ id: `chunk-${chunk_index}`, index: chunk_index })),
  });
}

/**
 * The Veryfront Cloud routes the RAG store uses: embeddings on the AI gateway,
 * and the document, chunk, vector and search routes of a project.
 */
export function createFakeCloudRagApi(options: FakeCloudRagApiOptions = {}) {
  const requests: FakeCloudRequest[] = [];
  const documents: FakeDocuments = new Map();
  for (const [slug, matches] of Object.entries(options.matches ?? {})) {
    documents.set(
      slug,
      matches.filter((match) => !match.unlisted && !match.uncommitted).map(fakeDocument),
    );
  }

  function answer(request: FakeCloudRequest): Response {
    const { method, path } = request;
    if (path.includes("/ai/")) return answerEmbedding(request, options.embeddingStatus);

    const slug = /\/projects\/([^/]+)\//.exec(path)?.[1] ?? "";
    const stored = documents.get(slug) ?? [];
    documents.set(slug, stored);
    if (path.endsWith("/search")) {
      return answerSearch(request, options.matches?.[slug] ?? [], options.documentsNeedingRebuild);
    }
    if (path.endsWith("/retrieval-documents")) return answerDocuments(request, stored);
    if (path.includes("/retrieval-documents/")) return answerDocument(request, stored);
    if (path.endsWith("/chunks")) return answerChunks(request);
    if (path.endsWith("/embeddings")) return Response.json({});
    if (path.endsWith("/files")) {
      return Response.json({
        data: [{ path: "content/guide.md", content: "Published guide." }],
        page_info: { next: null },
      });
    }
    return Response.json({ message: `Unexpected ${method} ${path}` }, { status: 404 });
  }

  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    const text = request.method === "GET" ? "" : await request.text();
    const received: FakeCloudRequest = {
      method: request.method,
      path: decodeURIComponent(new URL(request.url).pathname),
      credential: request.headers.get("authorization")?.replace(/^Bearer /, "") ??
        request.headers.get("x-goog-api-key"),
      body: text ? JSON.parse(text) as Record<string, unknown> : undefined,
    };
    requests.push(received);
    options.onRequest?.(received, documents);
    request.signal.throwIfAborted();
    return answer(received);
  };

  return { fetch: fetch as typeof globalThis.fetch, requests };
}
