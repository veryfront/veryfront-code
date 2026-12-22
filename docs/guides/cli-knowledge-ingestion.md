---
title: "CLI-first knowledge ingestion"
description: "Turn uploads and local documents into project knowledge files with one command."
order: 350
---

`veryfront knowledge ingest` is the primary CLI workflow for getting documents
into a project's knowledge base. It finds a source file, parses it, and writes
generated Markdown back into the project. Generated and imported concept documents
are indexed automatically with searchable chunks and embeddings tied to the
published canonical file version. Imported bytes, metadata, and authored links
remain intact. Reserved index/log documents and referenced companion artifacts
are preserved without becoming searchable concepts.

Indexing uses the existing Cloud embedding default, including
`VERYFRONT_DEFAULT_EMBEDDING_MODEL` overrides. A missing provider credential,
provider failure, or stale-version conflict fails that source instead of reporting
it ready. Failed-source results retain the canonical publication receipt so you
can inspect the persisted document and retry. A source is successful only after
its complete index commits on the destination branch.

Atomic indexing accepts at most 750 chunks and a 32 MiB request. With the
default 3,072-dimension model a document near 750 chunks can reach the byte limit first; wider embeddings reach it sooner.
Content is never truncated to fit the limit.

Ingest reserves space for full-precision vectors up to the largest supported
embedding dimension, text and repeated document metadata. A source that exceeds
that byte allowance or the chunk cap is ingested as several part documents.
Smaller embeddings can therefore produce parts below the request limits.
Part 1 keeps the document name the source would have taken, and each later part takes a `-part-N` name next to it. Every
part is an ordinary canonical document: it indexes on its own, keeps the page
markers of its span, and searches like any other knowledge document. Each part
is reported in the `ingested` list of `--json` output with its `part` and
`partCount`, so `ingested_count` counts documents and not requested sources.
Parts split at a page boundary when the source carries page markers, so no page
spans two documents. A source that would need more than 100 parts fails with a
useful error.

One canonical document belongs to one source identity, so each later part takes
a resource of its own: the source's resource with a `#part-N` fragment. Part 1
keeps the source's resource unchanged. Ingesting the same source again finds
each part by its own identity and updates it in place.

Ingesting a shorter version of a split source retires the parts it no longer
needs. Once the last part publishes, ingest looks up the next position by its
`#part-N` identity and deletes every part beyond the ones the new version fills,
including all of them when the source fits in one document again. Each retired
document is reported as `Retired knowledge/<name>-part-3.md (source now needs 2
parts)`, and in `--json` output under `retired` on the source's last entry. A
document is retired only when it carries the part's own resource and source key,
so a file you wrote by hand that happens to be named `<name>-part-3.md` is left
alone. After finding all obsolete parts, ingest checks that the first document
still matches the version it published. If another run replaced that document,
cleanup stops before deleting any parts. Each delete also checks the part's
version to protect later updates. A conflict or failed delete fails that
source's ingest. Published documents stay in place. Ingest the source again
to retry.

Before writing each later part, ingest checks that the first document still
belongs to this run. If another run replaced it, ingest stops the older
publication and reports an upload error. If a new part was already being
created, ingest checks again before indexing and removes only the version
it just created. Updates require the previous part to still exist at the
expected version.

For a local source, later ingests keep the resource recorded in its canonical
document, including when you change whether originals are uploaded. Part
identities stay stable, so a shorter version can retire the previous parts.

Finding the parts to retire relies on a split having no hole in it, so a part
whose original upload, publication or indexing fails stops that source at that
position: its later
parts are not published, the source is reported as failed, and the other sources
of the run are ingested as usual. Without that, a part published past the failed
one would be invisible to the next, shorter ingest, which stops looking at the
first position the source has no document for. Ingest the source again to
publish the parts the failure left out.

An OKF bundle document and a binary asset keep the exact document they publish,
so a bundle document over the chunk cap still fails. Split it by hand and retry.

Ingest one uploaded file:

```bash
veryfront knowledge ingest uploads/contracts/q1.pdf --json
```

Ingest an exact list of uploaded files:

```bash
veryfront knowledge ingest uploads/contracts/a.pdf uploads/contracts/b.pdf uploads/contracts/c.pdf --json
```

Studio knowledge-ingest runs write generated files to their admitted preview branch.
Main-branch runs keep writing to main. The destination comes from the signed run
target, not ingestion task configuration. Select main or a preview branch for
knowledge ingestion. Environment-target runs fail before ingestion starts.

## Select the destination branch

CLI ingestion writes to main when `--branch` is omitted. Select an existing
preview branch with `--branch` or `-b`:

```bash
veryfront knowledge ingest ./contracts/q1.pdf --project my-project --branch review-contracts --json
```

The branch must already exist. An unknown branch fails instead of falling back
to main. The selector applies to every generated file, including documents and
companions imported with `--okf-bundle`:

```bash
veryfront knowledge ingest --path ./bundle --all --okf-bundle --project my-project -b review-contracts --json
```

## Prerequisites

Authenticate with the CLI and set the target project:

```bash
export VERYFRONT_API_KEY=<API_KEY>
export VERYFRONT_PROJECT_SLUG=my-project
```

Or log in interactively:

```bash
veryfront login
```

`veryfront knowledge ingest` parses PDF, Office, EPUB, HTML, and RTF sources
through the Kreuzberg document extension. The standalone binary includes it.
The `veryfront` npm package does not: install
`@veryfront/ext-document-kreuzberg` at the same version as `veryfront`, with your
project's package manager. For npm:

```bash
npm install veryfront @veryfront/ext-document-kreuzberg
```

For a `veryfront` installed globally with npm, install the extension the same way
(with another package manager, use its global install command):

```bash
npm install -g veryfront @veryfront/ext-document-kreuzberg
```

With npx, outside a project that already installs `veryfront`, add both packages:

```bash
npx -p veryfront -p @veryfront/ext-document-kreuzberg veryfront knowledge ingest ./book.pdf --json
```

Plain text, Markdown, JSON, CSV, TSV, and common code files are converted
directly by the CLI and need no extra package.

## Import an OKF bundle

Preserve an existing bundle rather than converting its documents:

```bash
veryfront knowledge ingest --path ./bundle --all --okf-bundle
```

Bundle mode requires an explicit root and `--all`; it does not accept positional
sources. Documents retain their metadata, Markdown, links and relative paths,
including files in hidden directories. Bundle walks skip `node_modules` and VCS
metadata directories (`.git`, `.hg`, `.svn`, and `.bzr`). Document envelopes are validated before
upload. A root index envelope declares only `okf_version`; nested indexes contain no frontmatter.
Referenced resource, source, computation, executor and attester companions are preserved with
their relative paths, regardless of filename extension. Unreferenced viewer artifacts are excluded.
Companion references are resolved relative to the referencing document when that file exists.
Leading-slash references resolve from the bundle root.

For legacy bundles whose nested documents use root bundle paths without a leading slash, bundle
mode preserves the existing root file when no document-relative file exists. This compatibility
behavior preserves bytes during ingestion and does not rewrite OKF graph semantics.

Project pull writes referenced UTF-8 companions returned for a branch proof without adding their extensions to ordinary push or prune source sync.
Referenced non-text binary companions use immutable raw-byte asset storage. Each asset is limited to 8 MiB.
Publication resolves the selected branch name or UUID, then sends a SHA-256 digest and an absent-file precondition.
A retry reuses an existing binary asset only after verifying its exact scoped path, immutable version, digest and bytes. Different content produces a conflict; ingestion does not overwrite it or blindly repeat an ambiguous write.
Asset edits require the expected current version UUID. This capability requires a compatible API release.
Referenced Markdown companions preserve their bytes even when their contents resemble
malformed YAML frontmatter. Successfully parsed OKF type or version declarations and reserved index/log
files retain document validation and classification. Unreferenced Markdown remains subject to document
diagnostics.
IDs, labels and descriptions in companion objects remain metadata;
only their `path` and `resource` fields reference files. The same rules apply to a bundle under `uploads/...`.

Markdown documents and existing text companion formats (including code, JSON, YAML, CSV, XML and notebooks) must be valid UTF-8 and retain their authored bytes through text publication. UTF-8 extensionless executors also use text storage. Invalid UTF-8 in these referenced files fails preflight before bundle publication. Other companions retain raw bytes. Mixed binary bundles are parsed completely before their first publication. Custom `--knowledge-path` destinations use the same portable project path validation and scoped binary publication.
Binary assets do not use ordinary text project uploads. Native bundle export verifies scoped immutable
versions and content digests before returning bytes; source-only project pull retains its existing scope.
Ordinary conversion retains its informational `source`
field and records standardized provenance only when a usable absolute HTTP(S)
source URL is available.

## Single-file examples

### Ingest a remote upload

Use `uploads/...` to reference a file from the project's remote uploads store:

```bash
veryfront knowledge ingest uploads/contracts/q1.pdf --json
```

### Ingest a local file

Use a local path to ingest a file that already exists on disk:

```bash
veryfront knowledge ingest ./contracts/q1.pdf --json
```

Inside a sandbox, use a local relative path when the upload is already present
in the workspace:

```bash
veryfront knowledge ingest ./uploads/contracts/q1.pdf --json
```

## Exact-file batch ingestion

To ingest a specific list of files without ingesting the entire folder:

```bash
veryfront knowledge ingest uploads/contracts/a.pdf uploads/contracts/b.pdf uploads/contracts/c.pdf --json
```

The command preserves input order in the JSON `ingested` array. Agent workflows
can match each output back to the original source path.

## Batch ingestion

To ingest every supported file under a remote uploads prefix:

```bash
veryfront knowledge ingest --path uploads/contracts --all --json
```

To recurse through a local directory:

```bash
veryfront knowledge ingest --path ./contracts --all --recursive --json
```

Each source becomes a Markdown document. Its title comes from the first top-level H1 (a `#` heading or Setext underline) outside code and HTML blocks, with the filename as the fallback. An empty authored H1 keeps the filename title without adding another heading. In canonical knowledge
directories, a new document is named after its source file, with a `-2`,
`-3`, ... suffix when another source already holds that name. The source identity
is stored in the document's metadata, so re-ingesting that source updates its
existing document after a title change.
Automatic custom destinations use a bounded source-derived prefix and the full
source identity hash: `<SOURCE_STEM>-source-<SOURCE_HASH>.md`. This path stays
stable when other documents are added or removed. Re-ingestion retains an
existing custom path when its metadata identifies one owner and its current
version is available. Local files and uploads have separate source identities;
temporary Studio upload batch prefixes do not change the uploaded source identity.
Automatic local ingestion resolves the source path against the working directory
for its identity and, in canonical knowledge directories, its resource. Relative and absolute paths to the same
source share an identity; the same relative path in different directories does
not. The ingestion result retains the source path you supplied. Native OKF bundle
ingestion preserves authored resources and document bytes.
Pass `--slug` to set the path for a single source yourself.

Use `--path ... --all` only when you want everything under that uploads prefix
or local directory. For an exact file list, pass the file paths as positional
arguments instead.

For local output, re-ingesting a source reuses its existing generated document,
even when its title changes. Other programs must not change the output directory
during ingestion. Compatible CLI writers coordinate through output reservations;
start a new ingestion run after external changes. An older generated document
with a relative local source key, a relative source without a key, or an untyped
relative resource has no recorded working directory. For a local source that
could match it, automatic allocation refuses to guess its owner. A staged upload
does not adopt an untyped relative resource merely because their names match;
it receives a separate output.
Verify that document, then use `--slug` to select its existing local output name
for a one-time migration. Keep that output directory for automatic reuse of the
custom destination. With a fresh output directory, select the verified destination
with `--slug` again.

On Linux and macOS, the CLI can recover an abandoned reservation only when it
can prove that its owner process has exited on the same host and boot. A
reservation never expires merely because it is old. Older reservations and
reservations from an unverifiable host or platform remain busy. Before inspecting
or manually recovering reservation metadata, stop all writers sharing that
output directory. If you cannot establish that every writer has stopped, leave
the reservation in place.

## What the JSON output looks like

With `--json`, the command returns a machine-readable run result with
`ingested`, `skipped`, and `failed` arrays:

```json
{
  "kind": "knowledge_ingest",
  "version": 1,
  "metadata": {
    "requested_count": 1,
    "source_mode": "explicit_sources",
    "knowledge_path": "knowledge",
    "okf_bundle": false,
    "pending_acceptance": []
  },
  "summary": {
    "requested_count": 1,
    "ingested_count": 1,
    "skipped_count": 0,
    "failed_count": 0
  },
  "ingested": [
    {
      "source": "uploads/demo/notes.txt",
      "localSourcePath": "<LOCAL_SOURCE_PATH>",
      "outputPath": "<OUTPUT_PATH>",
      "remotePath": "knowledge/notes.md",
      "slug": "notes",
      "sourceType": "txt",
      "summary": "Converted document to markdown (87 chars).",
      "stats": {
        "characters": 87,
        "lines": 3
      },
      "warnings": []
    }
  ],
  "skipped": [],
  "failed": []
}
```

The exact `stats` shape varies by source type, but the top-level result fields
are stable.

The command exits `1` when `failed` has at least one entry, with or without
`--json`, including when other sources in the same run were ingested. It prints
the result first, so the output still names every source. Skipped sources do not
change the exit code. A failed entry with a `published` receipt means the
document was written before a later step failed.

`metadata.okf_bundle` is `true` when you use `--okf-bundle`; otherwise it is
`false`. `metadata.pending_acceptance` lists acceptance checks that the command
does not verify. It is empty for ordinary ingestion. In bundle mode, it contains
`job_retry_idempotence`, `derived_link_index`, `provider_file_flow`, and
`full_okf_import_export_roundtrip`. A successful ingestion result does not prove
that those checks passed.

## Path rules

The source path determines how the command behaves:

- `uploads/...` means a remote project upload
- `./uploads/...` means a local file or directory relative to the current
  working directory
- multiple explicit sources are passed as positional arguments:
  `veryfront knowledge ingest <source...> --json`

That distinction matters because `uploads/...` triggers the remote upload
download step, while local paths skip it.

## Supported file types

`veryfront knowledge ingest` supports these source formats:

- `pdf`
- `csv`
- `tsv`
- `docx`
- `xlsx`
- `xls`
- `pptx`
- `html`
- `htm`
- `txt`
- `json`
- `md`
- `mdx`

## Troubleshooting

### Custom destination ownership conflicts

The CLI stops rather than overwriting a document or creating a second copy when
it cannot establish a unique source owner. This includes incomplete path
listings, multiple matching documents, missing version information, and older
upload documents without a typed source identity. A filename or an upload-shaped
path alone does not prove that a document came from an upload.

Inspect the conflicting documents and verify their original sources before
removing duplicates or migrating metadata. Do not assign an upload identity to a
local document. If the bounded historical lookup is incomplete, narrow the
custom destination or migrate the verified documents before retrying. An
explicit `--slug` pins the single-source destination you specify.

### `Unknown command: knowledge`

Your installed CLI is older than the branch or release that added the command.
Update the CLI or run the current source tree directly with:

```bash
cd veryfront-code
deno run -A cli/main.ts knowledge ingest uploads/contracts/q1.pdf --json
```

### `authentication-required`

Set `VERYFRONT_API_KEY`, run `veryfront login`, or use a local CLI config with
a saved token.

### `No project is linked to this folder`

The folder has no `.veryfront/project.json` link and no project in
`veryfront.json` or `VERYFRONT_PROJECT_SLUG`. The CLI does not use the folder
name as the project. Pass the project explicitly:

```bash
veryfront knowledge ingest uploads/contracts/q1.pdf --project my-project --json
```

Or link the folder to the project once with `veryfront pull my-project`.

### `Could not determine project slug`

Set `VERYFRONT_PROJECT_SLUG` or pass the project explicitly:

```bash
veryfront knowledge ingest uploads/contracts/q1.pdf --project my-project --json
```

### Document extraction errors

Use a supported document type and ensure the source file is readable. Rich
document formats use the Kreuzberg document extension. If the error says
`@veryfront/ext-document-kreuzberg` is missing, run the install command the
error prints; it uses your project's package manager and the running
`veryfront` version. Text-like formats are converted directly by the CLI.

## Verify it worked

After ingesting a source, the command writes one or more markdown files under
the project's `knowledge/` directory:

```bash
ls knowledge/
```

A working ingestion lists the new `knowledge/<name>.md` entry. Open the
generated markdown and confirm the parsed content matches the original.

For automation, capture the JSON output of the command directly:

```bash
veryfront knowledge ingest uploads/sample.pdf --json | jq '.ingested'
```

The `ingested` array names every file the command wrote. If the array is empty
or the command exited non-zero, check `skipped`, `failed`, and the command
output for the reason.

Next, use [Project knowledge](./project-knowledge.md) to search the generated
paths, frontmatter, and text, retrieve an exact Markdown document, or index the files
for semantic retrieval.
