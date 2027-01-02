/** One project's documents behind a fake Veryfront Cloud API. */
export interface FakeCloudRequest {
  method: string;
  path: string;
  /** Bearer or Google API key the host sent. */
  credential: string | null;
  body: Record<string, unknown> | undefined;
}

interface FakeMatch {
  documentId: string;
  title: string;
  text: string;
  /** Content indexed outside the store: searchable, but not a listed document. */
  unlisted?: boolean;
}

export interface FakeCloudRagApiOptions {
  /** What a search finds, by project slug. */
  matches?: Record<string, FakeMatch[]>;
  documentsNeedingRebuild?: number;
  /** Status the AI gateway answers an embedding call with. */
  embeddingStatus?: number;
}

/**
 * The Veryfront Cloud routes the RAG store uses: embeddings on the AI gateway,
 * and the document, chunk, vector and search routes of a project.
 */
export function createFakeCloudRagApi(options: FakeCloudRagApiOptions = {}) {
  const requests: FakeCloudRequest[] = [];
  const documents = new Map<string, Array<Record<string, unknown>>>();
  for (const [slug, matches] of Object.entries(options.matches ?? {})) {
    documents.set(
      slug,
      matches.filter((match) => !match.unlisted).map(({ documentId, title }) => ({
        id: documentId,
        title,
        source: `upload:${title}`,
        type: "txt",
        created_at: "2027-01-01T00:00:00.000Z",
        metadata: {},
        revision: "a".repeat(64),
      })),
    );
  }

  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const text = request.method === "GET" ? "" : await request.text();
    const body = text ? JSON.parse(text) as Record<string, unknown> : undefined;
    const path = decodeURIComponent(url.pathname);
    requests.push({
      method: request.method,
      path,
      credential: request.headers.get("authorization")?.replace(/^Bearer /, "") ??
        request.headers.get("x-goog-api-key"),
      body,
    });

    if (path.includes("/ai/")) {
      if (options.embeddingStatus) {
        return Response.json({ error: "refused" }, { status: options.embeddingStatus });
      }
      const count = Array.isArray(body?.requests)
        ? body.requests.length
        : Array.isArray(body?.input)
        ? body.input.length
        : 1;
      const values = Array.from({ length: 768 }, () => 0.5);
      return Response.json({
        object: "list",
        model: "test",
        data: Array.from(
          { length: count },
          (_, index) => ({ object: "embedding", index, embedding: values }),
        ),
        embedding: { values },
        embeddings: Array.from({ length: count }, () => ({ values })),
        usage: { prompt_tokens: 1, total_tokens: 1 },
      });
    }

    const slug = path.match(/\/projects\/([^/]+)\//)?.[1] ?? "";
    const stored = documents.get(slug) ?? [];
    documents.set(slug, stored);
    if (path.endsWith("/search")) {
      return Response.json({
        data: (options.matches?.[slug] ?? []).map((match) => ({
          score: 0.9,
          chunk: {
            content: match.text,
            file_path: `files/${match.documentId}`,
            metadata: {
              document_id: match.documentId,
              title: match.title,
              source: "s",
              type: "txt",
            },
          },
        })),
        ...(body?.document_scope ? { document_scope_version: 1 } : {}),
        ...(options.documentsNeedingRebuild === undefined
          ? {}
          : { documents_needing_rebuild: options.documentsNeedingRebuild }),
      });
    }
    if (path.endsWith("/retrieval-documents")) {
      if (request.method === "POST") {
        stored.push({ ...body, created_at: "2027-01-01T00:00:00.000Z", revision: "b".repeat(64) });
        return Response.json(stored.at(-1));
      }
      return Response.json({ data: stored, page_info: { next: null } });
    }
    if (path.endsWith("/chunks") && request.method === "POST") {
      const chunks = body!.chunks as Array<{ chunk_index: number }>;
      return Response.json({
        chunks: chunks.map(({ chunk_index }) => ({
          id: `chunk-${chunk_index}`,
          index: chunk_index,
        })),
      });
    }
    if (path.endsWith("/embeddings")) return Response.json({});
    if (path.endsWith("/files")) {
      return Response.json({
        data: [{ path: "content/guide.md", content: "Published guide." }],
        page_info: { next: null },
      });
    }
    return Response.json({ message: `Unexpected ${request.method} ${path}` }, { status: 404 });
  };

  return { fetch: fetch as typeof globalThis.fetch, requests };
}
