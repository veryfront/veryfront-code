---
title: "veryfront/knowledge"
description: "Project knowledge retrieval helpers."
order: 18
status: stable
---

## Import

```ts
import { createSearchKnowledgeTool, inspectOkfDocument, knowledge } from "veryfront/knowledge";
```

## Examples

```ts
import { knowledge } from "veryfront/knowledge";

const docs = knowledge();
await docs.index();
const result = await docs.retrieve("SSO login failure");
```

## Exports

### Functions

| Name                        | Description                                                                                           | Source                                                                                        |
| --------------------------- | ----------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `createSearchKnowledgeTool` | Create a project-authored knowledge tool with a configurable ID and hosted-compatible response shape. | [source](https://github.com/veryfront/veryfront-code/blob/main/src/knowledge/knowledge.ts)    |
| `inspectOkfDocument`        | Inspect OKF metadata, trust, lifecycle and diagnostics without changing the source.                   | [source](https://github.com/veryfront/veryfront-code/blob/main/src/knowledge/okf-document.ts) |
| `knowledge`                 | Create a project knowledge helper backed by the configured RAG store.                                 | [source](https://github.com/veryfront/veryfront-code/blob/main/src/knowledge/knowledge.ts)    |

### Types

| Name                               | Description                                                                        | Source                                                                                        |
| ---------------------------------- | ---------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `CreateSearchKnowledgeToolOptions` |                                                                                    | [source](https://github.com/veryfront/veryfront-code/blob/main/src/knowledge/knowledge.ts)    |
| `Knowledge`                        | Helper for indexing and retrieving project knowledge.                              | [source](https://github.com/veryfront/veryfront-code/blob/main/src/knowledge/knowledge.ts)    |
| `KnowledgeConfig`                  | Configuration for project knowledge indexing and retrieval.                        | [source](https://github.com/veryfront/veryfront-code/blob/main/src/knowledge/knowledge.ts)    |
| `KnowledgeLookupFrontmatterField`  |                                                                                    | [source](https://github.com/veryfront/veryfront-code/blob/main/src/knowledge/knowledge.ts)    |
| `KnowledgeLookupInput`             |                                                                                    | [source](https://github.com/veryfront/veryfront-code/blob/main/src/knowledge/knowledge.ts)    |
| `KnowledgeLookupItem`              |                                                                                    | [source](https://github.com/veryfront/veryfront-code/blob/main/src/knowledge/knowledge.ts)    |
| `KnowledgeLookupOutput`            |                                                                                    | [source](https://github.com/veryfront/veryfront-code/blob/main/src/knowledge/knowledge.ts)    |
| `KnowledgeLookupPageInfo`          |                                                                                    | [source](https://github.com/veryfront/veryfront-code/blob/main/src/knowledge/knowledge.ts)    |
| `KnowledgeLookupShard`             |                                                                                    | [source](https://github.com/veryfront/veryfront-code/blob/main/src/knowledge/knowledge.ts)    |
| `KnowledgeResult`                  | Result returned from project knowledge retrieval.                                  | [source](https://github.com/veryfront/veryfront-code/blob/main/src/knowledge/knowledge.ts)    |
| `KnowledgeRetrieveOptions`         | Per-call options for project knowledge retrieval.                                  | [source](https://github.com/veryfront/veryfront-code/blob/main/src/knowledge/knowledge.ts)    |
| `KnowledgeScopeSelector`           |                                                                                    | [source](https://github.com/veryfront/veryfront-code/blob/main/src/knowledge/knowledge.ts)    |
| `OkfDocumentDiagnostic`            | An OKF or Veryfront error or warning for a knowledge file.                         | [source](https://github.com/veryfront/veryfront-code/blob/main/src/knowledge/okf-document.ts) |
| `OkfDocumentInspection`            | Lossless source plus decoded metadata; inspection does not serialize or edit YAML. | [source](https://github.com/veryfront/veryfront-code/blob/main/src/knowledge/okf-document.ts) |
| `SearchKnowledgeTool`              |                                                                                    | [source](https://github.com/veryfront/veryfront-code/blob/main/src/knowledge/knowledge.ts)    |
