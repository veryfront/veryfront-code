# Docs Agent

A chatbot that answers questions from your own documents using Retrieval-Augmented Generation (RAG).

## What's included

- Q&A agent with source citation
- Embedding-based semantic search with convention-based model selection
- Document upload supporting PDF, DOCX, XLSX, PPTX, CSV, HTML, RTF, EPUB, TXT, and Markdown
- `ragStore()` with local JSON storage by default, and Veryfront Cloud RAG when bootstrap is present
- Veryfront Cloud AI Gateway routing for generation and embeddings when bootstrap is present
- Original uploaded files stored in Veryfront Cloud project uploads when cloud bootstrap is present
- Sample content in `/content` indexed through a dedicated ingestion route

## Getting started

1. Set your Veryfront Cloud bootstrap vars:

   ```bash
   export VERYFRONT_API_KEY=vf_...
   export VERYFRONT_PROJECT_SLUG=my-project
   ```

2. Start the dev server:

   ```bash
   npx veryfront dev
   ```

3. Open `/uploads` and upload a sample document from `content/`.

4. Open the Chat tab and ask a question about your document.

The `/api/ingest` route indexes all bundled documents. Call it from your app
with `csrfMutationHeaders` from `veryfront/index.client`; a bare POST without the
CSRF cookie and matching header returns 403 in development and after deployment.

If you are using a self-hosted Veryfront API, also set `VERYFRONT_API_URL`.

## Document management access

The shared `authorize` function in `lib/authorize.ts` allows document uploads,
listing, deletion, and bundled ingestion only while `veryfront dev` runs locally.
It reads the runtime mode, not request headers. These routes return 403 with
`veryfront start` and after deployment.

This detects the running command, not the caller's location. Restrict access to
your dev server separately, including when you expose it through a tunnel.

Before enabling document management in a deployed project, replace `authorize`
with your application's access policy. Both `/api/uploads` and `/api/ingest`
use it. CSRF validation still applies to requests that change documents.

The chat route at `/api/ag-ui` has a separate policy and does not use this
function. Add an `authorize` callback to `createAgUiHandler` in
`app/api/ag-ui/route.ts` before deploying a chatbot whose answers need restricted
access.

## Cloud mode

With `VERYFRONT_API_KEY` and `VERYFRONT_PROJECT_SLUG` set, the template uses
Veryfront Cloud automatically:

- Agent generation routes through Veryfront Cloud model routing.
- Query and document embeddings route through Veryfront Cloud embedding routing.
- `veryfront-cloud/openai/...` and `veryfront-cloud/google/...` models use AI Gateway.
- RAG documents, chunks, and embeddings are stored in the target project.

`store.ts` names no embedding model, so the starter uses the default. In Cloud
mode that is `VERYFRONT_DEFAULT_EMBEDDING_MODEL` when it is set, otherwise
`veryfront-cloud/google/gemini-embedding-001`. Local inference keeps the
framework default. Set `cloudModel` in `store.ts` to choose the Cloud model, or
`model` to choose one model for both.

Keep the model used to create an existing index. Reindex documents before
switching embedding models.

## Architecture

RAG grounds LLM responses in your documents through three pipelines: **Ingestion**, **Query**, and **RAG**. These pipelines are orchestrated around a shared vector store.

```mermaid
flowchart LR
    ChatUI_L["Chat UI"]

    subgraph IngestionFlow["Ingestion Pipeline"]
        D["Documents"] --> EXT["Extraction"] --> DC["Chunking"] --> DE["Document\nEmbedding"] --> ING["Storage"]
    end

    subgraph QueryFlow["Query Pipeline"]
        Q["Query"] --> QE["Query\nEmbedding"] --> SS["Similarity\nSearch"]
    end

    subgraph RAGFlow["RAG Pipeline"]
        BF["beforeStream\nHook"] --> RET["Retrieval"] --> AUG["Augmentation"] --> AG["Agent"] --> GEN["Generation"]
    end

    EMB(("Embedding\nModel"))
    GEN_LLM(("Generative\nModel"))
    VS[("Vector\nStore")]
    ChatUI_R["Chat UI"]

    ChatUI_L --> D
    ChatUI_L --> Q

    QE -.- EMB
    DE -.- EMB

    SS --> VS
    ING --> VS

    Q --> BF
    VS --> RET
    AG -.- GEN_LLM
    GEN -.- GEN_LLM
    GEN --> ChatUI_R
```

### Pipelines

**Ingestion**: Documents are parsed into plain text via the built-in kreuzberg extraction engine (supporting PDF, DOCX, XLSX, PPTX, HTML, RTF, EPUB, and 76+ formats), split into overlapping chunks (~1000 chars, 200 char overlap), and stored in the default `ragStore()`. In local mode that means `data/index.json`; with Veryfront Cloud bootstrap it upgrades to the cloud RAG backend automatically. The original uploaded binary is also stored in the project's Veryfront Cloud uploads store so remote projects retain the source file, not just the extracted text. Uploaded files are ingested by the upload route. Bundled files in `content/` are ingested by the `/api/ingest` route.

**Query**: The user's query is embedded into the same vector space as the documents, then compared against all stored chunks using cosine similarity to find the top-*k* most relevant results.

**RAG**: The `beforeStream` hook in the AG-UI route intercepts each message before it reaches the agent. It searches the document store for relevant chunks, assembles them into context, and prepends them as retrieved reference data. The agent then generates a cited response streamed back to the user.

## Structure

```
store.ts                        RAG store config
lib/authorize.ts                Shared document access policy
agents/rag.ts                   Q&A agent with citation instructions
content/
  getting-started.md            Sample document
  architecture.md               Sample document
app/
  api/ag-ui/route.ts             AG-UI endpoint
  api/ingest/route.ts            Bundled content ingestion
  api/uploads/route.ts           Upload, list, and delete uploads
  uploads/page.tsx               Upload management panel
  page.tsx                       Chat UI
  layout.tsx                     Chat shell with sidebar and tabs
```

## Framework usage

| What | Framework | Template code |
|------|-----------|---------------|
| Chat UI + streaming | app-mode `Chat` | `page.tsx` |
| Upload management | `AttachmentsPanel`, `useAttachments` | `uploads/page.tsx` |
| Source display | Built into the `Chat` preset | `page.tsx` |
| Upload API route | `createUploadHandler` | 1 line in `route.ts` |
| AG-UI route | `createAgUiHandler` | 1 line in `route.ts` |
| Agent definition | `agent()` | Config object in `agents/rag.ts` |
| RAG retrieval | `beforeStream` hook | Context injection in `api/ag-ui/route.ts` |
| Vector store | `ragStore()` | Config in `store.ts` |

## Adding documents

- Drop files into `content/`, then call `/api/ingest` with `csrfMutationHeaders`
  from your app, as described in Getting started
- Or use the upload panel in the UI for PDF, DOCX, XLSX, PPTX, CSV, HTML, RTF, EPUB, TXT, and MD files

## Production notes

This is a starter template, not a production-ready setup. For production, consider:

- **Vector store**: Replace the default store with pgvector, Pinecone, or Qdrant for datasets beyond ~10k chunks
- **Reranking**: Add a cross-encoder reranker (e.g. Cohere Rerank) after retrieval to improve precision
- **Hybrid search**: Combine dense vectors with BM25 keyword matching for better recall
