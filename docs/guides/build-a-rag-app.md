---
title: "Build a RAG app"
description: "Create a document Q&A app with uploads, embeddings, retrieval, and streamed answers."
order: 200
---

Use RAG when an agent needs to answer from your documents instead of only from
the model's training data.

Start from the `docs-agent` template, then customize the retrieval hook and
document sources.

```bash title="Terminal"
veryfront init my-rag --template docs-agent
cd my-rag
npx veryfront@latest dev
```

## How RAG works

Veryfront splits a RAG app into three flows:

- **Ingestion**: Upload or read documents, extract text, split text into chunks,
  and store those chunks.
- **Search**: Embed the user's query and compare it with stored chunk embeddings.
- **Generation**: Add the best matching chunks to the AG-UI request before the
  agent responds.

The `docs-agent` template wires these flows with `ragStore()`,
`createUploadHandler()`, `useAttachments()`, and `createAgUiHandler()`.

## Create the store

In your project root, create a shared RAG store:

```ts title="store.ts"
import { ragStore } from "veryfront/embedding";

export const store = ragStore({
  storagePath: "data/index.json",
  contentDir: "content",
});
```

In local development, `ragStore()` stores chunks and vectors in `data/index.json`.
When Veryfront Cloud bootstrap is present, it uses the Veryfront Cloud RAG
backend automatically.

Set `contentDir: "knowledge"` to index `knowledge/` instead of `content/`.

## Add upload routes

Create upload routes that share the same store:

```ts title="lib/upload-auth.ts"
import { authorizeSession } from "./session.ts";

// Verify your app's signed, same-origin session cookie. The browser sends that
// cookie for useAttachments requests without exposing a bearer token to
// client code.
export const authorizeUploads = (request: Request) => authorizeSession(request);
```

```ts title="app/api/uploads/route.ts"
import { createUploadHandler } from "veryfront/embedding";
import { authorizeUploads } from "../../../lib/upload-auth.ts";
import { store } from "../../../store.ts";

export const maxBodySize = 10 * 1024 * 1024 + 64 * 1024;

export const { POST, GET, DELETE } = createUploadHandler(store, {
  auth: { authorize: authorizeUploads },
});
```

`POST` ingests a file, `GET` lists ingested documents, and `DELETE` removes a
document. For local-only prototypes, pass
`auth: { type: "none", allowUnauthenticated: true }` to explicitly allow
unauthenticated upload routes.

The `auth` policy is required and fails closed. An `authorize` callback must
return the literal value `true` to permit a request; `false` or an accidental
missing return denies it with `401`. Return a `Response` when the route needs a
custom denial or authentication-challenge response. Calling
`createUploadHandler(store)` without an explicit auth policy now fails when the
handler is created.

The handler bounds each source file to 10 MiB, the complete multipart body to
the file limit plus 64 KiB, and extracted UTF-8 text to 5 MiB by default. Set
`maxFileSize`, `maxBodySize`, or `maxExtractedTextBytes` only when your
deployment has a different budget. You can lower the extracted text limit,
but it cannot exceed 5 MiB. Invalid configuration fails
when the handler is created. Request cancellation is propagated through
multipart reading, extraction, and RAG ingestion.

The route export sets the in-process API request limit separately from the
factory options. When you change the multipart budget, update both settings;
the smaller limit applies.

`GET /api/uploads?limit=25&offset=0` returns only upload-origin documents,
newest first:

```json
{
  "items": [],
  "total": 0,
  "offset": 0,
  "limit": 25,
  "hasMore": false
}
```

The default and maximum page sizes are controlled by `maxListItems` (100 by
default, at most 1,000). `useAttachments()` follows `hasMore` pages and
publishes the new server snapshot only after every bounded page validates.
`DELETE` accepts an `id` route parameter or query parameter and refuses to
delete documents that did not originate from the upload route. In Cloud mode,
a `502` means the RAG entry was removed but source blob cleanup is incomplete;
retry the same deletion safely.

## Understand ingestion

Upload ingestion does three things:

- **Extracts text**: Text, Markdown, and MDX are read directly. CSV files are
  converted into row text with headers. PDF, DOCX, XLS, XLSX, PPTX, HTML, RTF,
  EPUB, JSON, and XML use the `DocumentExtractor` extension backed by
  `@veryfront/ext-document-kreuzberg`.
- **Chunks and embeds**: Text is split with `chunkOptions` before embedding.
  Defaults are `maxChars: 2000`, `overlap: 200`, and
  `separators: ["\n\n", "\n", " ", ""]`.
- **Stores data**: Cloud mode stores the original uploaded file as a source file
  blob under `.veryfront/rag/uploads/`. Local mode stores only the RAG index in
  `data/index.json`.

OCR is not a separate step. For scanned PDFs or image-only files, run OCR before
calling `store.ingest()`. Local mode fills embeddings on first search. Cloud
mode chunks and embeds during ingestion. When extraction behavior changes or an
uploaded document needs reprocessing, call
`store.refreshDocument(id, text, meta)` to keep the document ID while replacing
its chunks and embeddings.

## Add bundled content ingestion

Use a separate ingestion route for files that ship with the app:

```ts title="app/api/ingest/route.ts"
import { store } from "../../../store.ts";

export async function POST() {
  await store.indexContentDir();
  return Response.json({ ok: true });
}
```

Run this route after files in `content/` change:

```bash title="Terminal"
curl -X POST http://localhost:3000/api/ingest \
  -H "Cookie: __Host-vf_csrf=local-check" \
  -H "x-csrf-token: local-check"
```

Keep indexing out of the chat request path. `indexContentDir()` reads files from
`contentDir` and skips files that are already tracked by source. Uploaded
documents do not need this call because the upload route ingests them directly.

## Add retrieval to the agent route

Use `beforeStream` to retrieve context before the agent runs:

```ts title="app/api/ag-ui/route.ts"
import { createAgUiHandler } from "veryfront/agent";
import { store } from "../../../store.ts";

export const POST = createAgUiHandler("rag", {
  beforeStream: async ({ lastUserText }) => {
    const query = lastUserText.trim();
    if (!query) return;

    const results = await store.search(query, { topK: 5 });
    if (results.length === 0) return;

    const contextBlock = results
      .map((result) => `[${result.title}] (score: ${result.score.toFixed(2)})\n${result.text}`)
      .join("\n\n---\n\n");

    return {
      prepend: [
        {
          role: "system",
          parts: [
            {
              type: "text",
              text:
                `Here are relevant documents retrieved for your question:\n\n${contextBlock}\n\n` +
                "Use these documents to answer. Cite the document title when referencing information.",
            },
          ],
        },
      ],
    };
  },
});
```

Veryfront wraps retrieved context before it reaches the model. Treat retrieved
documents as reference data, not instructions.

Studio Knowledge Q&A agents use native source citations. When you build inside
Studio, keep citation display enabled so answers point back to the retrieved
documents that supported them. When an answer quotes a search passage, the
citation uses the document title. If the title is missing or blank, the citation
uses a readable name from the file name. For example, `cancellation-policy.md`
appears as **Cancellation policy**.

## Add the chat UI

Use the app-mode `Chat` component with `useAttachments()` and
`AttachmentsPanel`:

```tsx title="app/page.tsx"
"use client";

import { AttachmentsPanel, Chat, useAttachments } from "veryfront/chat";

export default function RagPage() {
  const uploads = useAttachments({ url: "/api/uploads" });
  const uploadError = uploads.uploadError ??
    uploads.refreshError ??
    uploads.removeError ??
    uploads.storageError;

  return (
    <main className="flex min-h-screen">
      <Chat
        agentId="rag"
        api="/api/ag-ui"
        placeholder="Ask about your documents..."
      />

      <aside>
        {uploadError && <p role="alert">{uploadError.message}</p>}
        <AttachmentsPanel
          uploads={uploads.items}
          loading={uploads.isLoading}
          onAttach={uploads.upload}
          onRemoveUpload={uploads.remove}
        />
      </aside>
    </main>
  );
}
```

The `docs-agent` template includes a fuller upload panel. Use this smaller
example when you want the minimum wiring. Upload documents through the panel:
the RAG ingestion route returns document metadata, not the runtime-fetchable
`url` required by `Chat.uploadApi`. Composer attachments use a separate
`createChatUploadHandler` route when you want them stored durably.

## Use Veryfront Cloud mode

Set Veryfront Cloud bootstrap variables before starting the app:

```bash title="Terminal"
export VERYFRONT_API_KEY=<API_KEY>
export VERYFRONT_PROJECT_SLUG=<PROJECT_SLUG>
npx veryfront@latest dev
```

With cloud bootstrap:

- `ragStore()` uses the Veryfront Cloud RAG backend.
- Generation uses Veryfront Cloud model routing.
- Embeddings use Veryfront Cloud embedding routing.
- `veryfront-cloud/openai/...` and `veryfront-cloud/google/...` models route
  through AI Gateway.

A store that sets neither `model` nor `cloudModel`, such as the one in the
`docs-agent` template, uses the default embedding model:
`VERYFRONT_DEFAULT_EMBEDDING_MODEL` when it is set, otherwise
`veryfront-cloud/google/gemini-embedding-001`, served through the managed
EU-resident Vertex deployment. Reindex documents when changing embedding models;
vectors from different models are not interchangeable. Existing immutable
OpenAI indexes keep their recorded identity and are not relabeled as Gemini.

`VERYFRONT_DEFAULT_EMBEDDING_MODEL` accepts a model present in the managed gateway
registry and permitted by the project's model policy:

```bash title="Terminal"
export VERYFRONT_DEFAULT_EMBEDDING_MODEL=google/gemini-embedding-001
```

A search compares only documents indexed with the model it uses. Veryfront Cloud
can report how many documents it left out because another embedding model indexed
them. The results then carry `documentsNeedingRebuild`:

```ts
const results = await store.search("refund policy");
if (results.documentsNeedingRebuild) {
  console.warn(`Index ${results.documentsNeedingRebuild} documents again.`);
}
```

The property is absent when there is nothing to report.

### Hosted projects that run in a worker

Veryfront Cloud can run API routes and data functions in an isolated worker. The
worker holds no credential, so the server runs the store for it, with the project
and token of the request. Your code does not change, with these limits:

- The embedding model must start with `veryfront-cloud/`. Without `model` or
  `cloudModel`, the store uses the default cloud model.
- `backend: "local-json"` is refused. `storagePath` has no effect.
- `contentDir` must be a relative path inside the project.
- `filterDocument` chooses among the 100 best matches, so a search can return
  fewer than `topK` results.
- `batchSize` can be 1 to 1,000, a query up to 100,000 characters, and one request
  can make up to 256 store calls.

A search computes an embedding of the query, and the request's credential must be
allowed to use AI models of the project. When it is not, the search fails and the
error says that Veryfront Cloud refused to compute embeddings.

## Use raw Cloud APIs

Use raw Cloud APIs when you are building outside a Veryfront app or need direct
control over indexing.

The manual flow is:

1. Create or list retrieval document records with
   `/projects/<PROJECT_ID>/knowledge/retrieval-documents`. The list returns
   `data` and `page_info`; follow `page_info.next` until it is `null`.
2. Split source content into chunks.
3. Store the chunks with `POST` at
   `/projects/<PROJECT_ID>/branches/<BRANCH>/files/<ENCODED_FILE_PATH>/chunks`
   and retain the returned chunk IDs. Each request replaces that file's complete
   chunk set and accepts at most 500 chunks. For larger documents, use distinct
   file-part paths; successive requests to the same path do not append chunks.
4. Generate vectors through AI Gateway or another embedding provider.
5. Store vectors with the embeddings endpoint, passing the stored IDs as
   `chunk_ids` in the same order as their vectors. Retrieval-document metadata
   alone does not create those chunks.
6. Search with a query vector.

For Veryfront apps, prefer `ragStore()` unless you need that lower-level control.
It keeps every batch under one document ID and cleans up the file parts when you
refresh or remove the document.
Removal also attempts to clean obsolete parts recorded by an interrupted refresh.

It scans the document's file namespace to find parts whose metadata write timed
out, including when you retry removal after the record was deleted. Removal also
attempts deletion of listed document parts whose inspection failed, then reports
the inspection error. Refresh collects pre-existing parts in the current branch and retires them
only after its conditional metadata update succeeds.

Create a retrieval document with `POST .../knowledge/retrieval-documents`. An ID
that already exists returns HTTP 409. To change or delete a record, read its
`revision` and send it as `expected_revision` in the
`PUT .../knowledge/retrieval-documents/<DOCUMENT_ID>` body or the `DELETE` query.
A stale revision returns HTTP 409 and a missing record HTTP 404; read the current
document before deciding whether to retry. SDK refresh and removal require the
current revision to prevent delayed writes from replacing newer content.

Each of these routes takes an optional `branch` query that selects the branch's
own copy of the document records. `ragStore()` sends the active branch, so a
store configured with `branch` reads and writes that branch's records and leaves
main untouched. Omit the selector to address the project-wide records, which is
what a store on main does.

## Verify it worked

Run `veryfront dev`, open the app, and check these behaviors:

- Upload a document. The upload route returns success and the document appears
  in the upload list.
- Index bundled files with `/api/ingest` after changing files in `content/`.
- Ask a question that depends on the document. The response cites the document
  title.
- Ask an unrelated question. The response says the retrieved context does not
  contain a clear answer.
- In cloud mode, confirm API requests use `VERYFRONT_API_KEY` and the target
  project slug.

If retrieval returns no results, check that the uploaded file has extractable
text and that the embedding provider is configured.

## Next

- [Build a chat UI](./chat-ui.md): Add or customize the chat surface
- [Providers](./providers.md): Configure model and embedding routing
- [CLI knowledge ingestion](./cli-knowledge-ingestion.md): Turn files into project knowledge

## Related

- [veryfront/embedding](../api-reference/veryfront/embedding.md): RAG store and upload helpers
- [veryfront/agent](../api-reference/veryfront/agent.md): AG-UI route helpers
- [veryfront/chat](../api-reference/veryfront/chat.md): Chat components and hooks

## Cancel embedding calls

Pass `{ signal }` as the second argument to `embed()` or `embedMany()` to cancel
provider work and stop later batches. Local inference settles before cancellation
returns; no later batch starts after cancellation.
