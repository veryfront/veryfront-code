---
title: "Project knowledge"
description: "Search source-controlled knowledge by path, frontmatter, and document text, or by semantic similarity."
order: 210
---

Use `veryfront/knowledge` when an agent, tool, or route needs files from the
project's `knowledge/` directory. Choose one of two paths:

- Manifest lookup searches canonical paths, YAML frontmatter, and document
  text without embeddings. It is deterministic and can retrieve one exact
  document.
- RAG retrieval indexes document bodies, performs semantic search, and formats
  the matches as prompt-ready context.

For turning PDFs, Office documents, and uploads into Markdown first, see
[CLI-first knowledge ingestion](./cli-knowledge-ingestion.md).

## Give an agent controlled access

Select knowledge in the TypeScript agent definition. The framework supplies
`veryfront__search_knowledge`; no separate `tools` binding is required.
Use `knowledge`, not `tools: { "veryfront__search_knowledge": true }`: a
`veryfront__` tool name loads only where a Veryfront platform tool source
exists (Veryfront Studio, or a server-side Veryfront API token). A deployed or
local app without one fails the run with an error that names each tool it
cannot load.

In the default chat view, the built-in search shows “Searching documents”
while it runs and “Searched documents” when it finishes. The labels omit
the query, matching passages, and file paths.

```ts
import { agent } from "veryfront/agent";

export default agent({
  id: "support",
  system: "Use knowledge as evidence when answering support questions.",
  skills: { "support-*": true, "support-internal": false },
  knowledge: { "knowledge/support/**": true, "knowledge/support/private/**": false },
  toolResultContext: true,
});
```

`knowledge: true` grants the project's knowledge directory. A string or array
selects project-relative paths or globs. A boolean map grants positive matches
and subtracts exclusions. Omission, `false`, empty selections, and exclusion-only
maps disable the framework capability. A selection limits browsing, search,
counts, and exact document reads; guessing an excluded path does not grant access.
Broad filesystem tools remain separate capabilities.

Every path or glob the selection names must match a knowledge file. Where the
framework reads the knowledge manifest itself, an entry that matches none fails
the agent's knowledge search with an error naming the agent and the entry,
rather than searching an empty scope. That covers a local `projectDir`, the
request-scoped hosted project content described below, and a shared agent's
pinned source release. This catches a selector that holds document text instead
of a path, and a path left behind by a renamed or deleted knowledge file.
Exclusions that match nothing stay allowed, so a map can subtract a path that
does not exist yet.

The error reaches the model and the persisted conversation, so it quotes an
unmatched entry only when the entry is built from path and glob characters. An
entry holding prose is named by its position and length instead, because that
text can carry customer data or a private prompt.

Hosted search validates selectors when the agent searches. A successful local selector check does not establish access to hosted documents.
With deferred tool loading, `veryfront__search_knowledge` is visible from the
first step, so the agent can search knowledge without a tool search first.

The first model step of each user turn must call `veryfront__search_knowledge`,
so an answer rests on a search made in that run. Later steps choose freely. Set
`knowledgeSearchFirst: false` (`knowledge-search-first: false` in Markdown) to
let the model decide.

The step stays unforced, and the model decides, when:

- the turn has only one step left, so the search would leave no step to answer;
- the model rejects a forced tool: Anthropic models while thinking is on, and
  Kimi models. The request carries an unsupported-setting warning.

For `knowledge: true`, the framework tool accepts `query`, `limit`, `cursor`,
`shard_count`, and `shard_index`. It returns compact result pages with a
default limit of 8 and a maximum of 12. It does not expose a model-controlled
project or exact-document target. Use the public lookup helper below for exact document
reads.

In AG-UI chat, the model receives the search results. The client receives
tool progress and the number of matches on the current page in `count`.
In `browse` mode, `count` is zero even when the page lists files.
The framework tool tells the model to distinguish these listings from matching
passages. If you ask for answers based only on matches, the tool instructs the
model to report missing matches without quoting earlier messages.
For follow-up questions, the tool tells the model to use chat history to
understand the request and to describe current results using only evidence
returned during this turn. It asks the model to leave out earlier results
unless you ask to recall or compare them. When you request a citation, the tool
asks the model to quote a supporting sentence if one is available.
Search arguments, raw hits and error details stay on the server.
When the answer quotes a passage,
the `DocumentCited` event carries the document title, passage and available page
number so the reader can check it without opening a project file.

An exact path lookup returns the document body. If the answer quotes it,
the runtime can cite a short excerpt from the body. The index holds up to 32,768
characters per document and 65,536 characters per run, excluding frontmatter.
A matching search passage takes priority because it can include a page number.

Use `createAgUiHandler` or `createAgUiRuntimeHandler` for app chat. Each
withholds tool arguments and results when a resumed stream has no tool name.
The lower-level `createAgUiChunkEncoderBridge` and
`mapRuntimeStreamEventToAgUiEvents` preserve the full trace. Keep their output
on the server. A follow-up turn using only client history can refer to the
cited passage and can search again for other passages.

Hosted search applies the knowledge selection of the running agent. Missing or inaccessible source documents fail the lookup.

The initial prompt does not include document bodies or the full file catalog.
Search returns compact pages that match paths, frontmatter, and document text;
an item whose text matched carries `passages`, the text around its best
matches. The public lookup helper and custom-selector framework tools also
support exact document lookup.
Collection selectors are not supported yet. Manifest lookup filters the selected
scope before pagination. Hosted semantic retrieval sends the configured document
scope to Veryfront Cloud, which filters candidates before ranking. The SDK rejects
scoped responses without the server's scope acknowledgement. The API enforces
persisted runtime authorization; the SDK selector only narrows the request.
For scoped semantic searches, the SDK requests up to `topK` matches from
Veryfront Cloud, capped at 100. The local store filters documents before
ranking their chunks.

Scoped local searches exclude links to files outside the selection before
ranking documents or quoting passages. Direct reads of selected files preserve
the original Markdown. For npm installations, use the matching version of
`@veryfront/ext-content-mdx` to search scoped Markdown with link syntax.
The standalone CLI includes the parser.

## Add knowledge files

Create Markdown files under `knowledge/`.

Knowledge files target [Open Knowledge Format v0.3](https://github.com/open-knowledge-format/open-knowledge-format/blob/527e81aff55992be21507e97004286789126f88c/SPEC.md).
Agent configuration stays in TypeScript. Veryfront requires a non-empty
`type` in the YAML frontmatter of each concept. The root `index.md` can
declare `okf_version`, `title`, `description`, `license` and extension keys.
Keep frontmatter out of nested indexes and every `log.md`.

Run `veryfront knowledge ingest --path ./bundle --all --okf-bundle --json`
to preserve the original bytes and paths. The CLI rejects documents with
`severity: error` for either `rule: okf` or `rule: veryfront`. Warnings allow
import. For example, an unknown `status` produces a warning and the concept
is not current. An unreadable `stale_after` counts as stale.

Use `inspectOkfDocument` from `veryfront/knowledge` to check a file before
import. Its `trust` tier counts verifications at or after `generated.at`.
Date-only values start at midnight UTC. Paths such as `superseded_by`
resolve from the file's directory. A leading slash starts at the bundle
root. Pass `availablePaths` and the root index's `bundleVersion` to check
legacy paths. Only bundles declaring 0.2 or earlier or omitting the version
fall back to the bundle root when a relative target is missing.

Write YAML frontmatter as a mapping:

```md
---
type: Playbook
title: SSO recovery
description: Restore access after an identity-provider configuration change.
owner: support-platform
---

# SSO recovery

Verify the issuer, audience, callback URL, and current signing key.
```

A file whose frontmatter fails to parse stays listed without searchable
metadata; its path and document text stay searchable. An explicit
`lookup_target` still returns its original content. Keep frontmatter a valid
YAML mapping so metadata search works too.

Use `inspectOkfDocument(path, source)` from `veryfront/knowledge` to check the
document envelope without changing it. Pass a bundle-relative path. For a
canonical lookup path such as `knowledge/index.md`, use
`inspectOkfDocument(path, source, { bundleRoot: "knowledge" })`; use the actual
bundle root for custom locations. The result retains the exact source,
Markdown body, and unknown metadata fields. `envelopeConforms` checks the
leading YAML mapping and required concept `type`; reserved `index.md` and
`log.md` files are distinguished from concepts. Diagnostics explain missing or
malformed frontmatter and invalid types. Existing files remain readable and
are never rewritten automatically.

Envelope inspection does not validate every optional provenance or computation
contract, resolve links, or establish full bundle conformance. Preserve authored
Markdown links during edits and exports. Relative links resolve from the source
document; a leading `/` refers to the bundle root. External and unresolved links
must remain distinguishable from resolved document relationships. Relationships
are directed Markdown links, without invented typed-edge metadata.

## Search paths, frontmatter, and text

Create one helper and call `lookup()`:

```ts
import { knowledge } from "veryfront/knowledge";

const docs = knowledge({ projectDir: "." });
const page = await docs.lookup({
  query: "SSO recovery",
  limit: 8,
});

for (const item of page.data) {
  console.log(item.path, item.matched_fields, item.frontmatter, item.passages);
}
```

Manifest search matches paths, frontmatter keys, frontmatter values, and
document text. Text matching skips the leading frontmatter block and common
stop words, and compares whole words. Each result includes up to six compact
frontmatter fields, with `title`, `name`, `description`, `summary`, `source`,
`source_type`, and `added` prioritized and long values truncated.

`matched_fields` lists what matched: `path`, frontmatter keys, and `content`
for document text. When the text matched, the result also carries `passages`:

```ts
[
  { text: "Verify the issuer, audience, callback URL, and current signing key.", page: 4 },
];
```

- Each passage comes from one paragraph: the 300-character window around the
  most query words, carried on to the end of the sentence that holds the last
  of them, at most 600 characters.
- A result carries up to 3 passages, best first: the exact query phrase, then
  the most query words, then document order.
- `page` is the page the passage starts on. It is present only for paged
  documents, such as PDFs ingested with `<!-- page N -->` markers.

Ordinary queries never return the whole document; use an exact lookup for
`content`.

Inspect `page.mode` before treating results as evidence:

- `search` means at least one path, frontmatter field, or passage of document
  text matched.
- `browse` means nothing matched. The returned data is a deterministic browse
  page, not an answer to the query.

This explicit browse mode lets an interactive agent discover available
knowledge without representing unrelated files as matches.

## Continue with a cursor

Pass the opaque `page_info.next` cursor back with the same query and pagination
options:

```ts
const first = await docs.lookup({
  query: "incident",
  limit: 8,
  shard_count: 4,
  shard_index: 0,
});

const second = first.page_info.next
  ? await docs.lookup({
    query: "incident",
    cursor: first.page_info.next,
    limit: 8,
    shard_count: 4,
    shard_index: 0,
  })
  : null;
```

Do not decode, edit, or persist a cursor as application data. A cursor binds
the query, offset, page size, and shard selection. An invalid cursor, or a
cursor combined with a different query, fails with a validation error instead
of returning unrelated results.

For local lookups, start a new search when you change the project, folder,
branch, or knowledge selection. A child run starts its own search. A shared
agent must also restart pagination when its source release or signed selection
changes. After upgrading, restart searches that used an older cursor format.

The `search_knowledge` tool leaves `page_info.next` out when there are no more
results, so a model has no cursor to copy or imitate. A cursor it writes itself
fails with an error that says there are no further pages.

## Retrieve one exact document

Use `lookup_target` when the caller already knows the canonical path:

```ts
const result = await docs.lookup({
  lookup_target: { path: "knowledge/support/sso.md" },
});

const document = result.data[0];
if (document) {
  console.log(document.content);
}
```

Exact lookup is the only manifest operation that returns `content`. A missing
path returns an empty `data` array.

## Expose the lookup as a tool

Create a project-authored `search_knowledge` tool when an agent should
choose queries and cursors:

```ts
import { createSearchKnowledgeTool } from "veryfront/knowledge";

export default createSearchKnowledgeTool({
  id: "search_knowledge",
  description: "Search the project's reviewed support knowledge.",
});
```

The tool validates its input, accepts the same query, cursor, limit, and shard
options as `lookup()`, and returns the same compact response shape as
Veryfront Cloud's hosted `veryfront__search_knowledge` tool.

The tool's input schema has these fields. Each one carries a description the
model reads:

| Field               | Type    | Meaning                                                                                                                  |
| ------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------ |
| `query`             | string  | Words to find in paths, frontmatter, and document text. Required unless `cursor` or `lookup_target` is set.              |
| `cursor`            | string  | `page_info.next` from the previous response, copied exactly.                                                             |
| `lookup_target`     | object  | `{ path }` naming one knowledge file. Returns that file with its full `content` instead of searching.                    |
| `limit`             | integer | Entries per page, from 1 to 12. Defaults to 8.                                                                           |
| `shard_count`       | integer | Splits the knowledge base into this many shards. Search every `shard_index` from 0 to `shard_count - 1` when you set it. |
| `shard_index`       | integer | Zero-based shard to search. Use only with `shard_count`.                                                                 |
| `project_reference` | string  | Accepted so calls written for the hosted tool also work. The local tool ignores it.                                      |

The local `lookup_target` differs from the hosted tool's. Veryfront Cloud's
`lookup_target` selects a source to search: a preview branch, an environment,
or a release. The local tool reads the project on disk, so its
`lookup_target` names a file by `path`, project-relative, such as
`knowledge/support/sso.md`. A path that matches no file returns an empty
`data` array, and `lookup_target` is ignored when `cursor` is set. The tool
keeps the `search_knowledge` id.

## Use hosted project content

When no local `projectDir` is configured and the lookup runs with an
authenticated request context (a request credential plus a project slug or
ID), it reads the request-scoped project source through the Veryfront API
instead of local files.

Production requests read release-backed content: an immutable release ID takes
precedence, then the environment name. Non-production requests read the
request branch, defaulting to `main`. Configuring `projectDir` keeps the
lookup on local files.

## Index and retrieve semantically

Indexing is an explicit setup or deployment operation. Keep it out of a chat
request path:

```ts
import { knowledge } from "veryfront/knowledge";

const docs = knowledge({
  projectDir: ".",
  contentDir: "knowledge",
  storagePath: "data/knowledge-index.json",
  topK: 5,
});

await docs.index();
```

Retrieve semantic matches and formatted context later:

```ts
const result = await docs.retrieve("How do I restore SSO?", {
  topK: 5,
  threshold: 0.65,
});

console.log(result.matches);
console.log(result.context);
```

`search()` returns the raw RAG matches. `retrieve()` returns the normalized
query, matches, and a deterministic context block. Treat retrieved text as
untrusted source material: require citations or another application-level
evidence policy rather than letting document text override system policy.

Both results carry `documentsNeedingRebuild` when Veryfront Cloud reports
documents that it left out because another embedding model indexed them. Index
those documents again to include them.

## Work within the limits

- Queries are normalized before search: whitespace collapses to single spaces
  and text beyond 500 characters is dropped. Set `maxQueryChars` to change the
  bound.
- A manifest lookup requires a non-empty query or a lookup target.
- A lookup page contains at most 12 results; `limit` is clamped to the 1-12
  range and defaults to 8.
- `shard_count` must be at least 1 and `shard_index` must be inside the shard
  range; out-of-range values fail with a validation error.
- Each result carries at most 6 frontmatter fields, and each value is
  truncated to 240 characters.
- Semantic search defaults to the top 3 matches; set `topK` per helper or per
  call.

## Verify it worked

Test all three outcomes your application uses:

1. A metadata query returns `mode: "search"` and the expected canonical path.
2. An unrelated query returns `mode: "browse"` and is not treated as evidence.
3. An exact target returns the expected content.

For semantic retrieval, index a fixture, search for text that appears only in
that fixture, and assert its source path.

## Related

- [Build a RAG app](./build-a-rag-app.md): Add uploads, embeddings, and
  generated answers
- [CLI-first knowledge ingestion](./cli-knowledge-ingestion.md): Convert source
  documents into project knowledge
- [veryfront/knowledge](../api-reference/veryfront/knowledge.md): Full API
  reference
