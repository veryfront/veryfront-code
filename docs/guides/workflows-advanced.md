---
title: "Extend a workflow"
description: "Find the guide for repeated steps, large artifacts, and workflow progress interfaces."
order: 310
---

Add loops, store large artifacts or show workflow progress in React.

## Prerequisites

- A working workflow defined and runnable per [Workflows](./workflows.md).
- For React hooks: a client page that can render React components and an API
  route that matches the hook's `apiBase`.

## Loops

[Repeat workflow steps](./workflow-loops.md) with a condition, a fixed iteration count, or one step per collection item.

## Blob storage

For large workflow artifacts (uploaded files, generated reports, intermediate
datasets), pass a storage adapter as `executor.blobStorage`:

```ts title="lib/workflows.ts"
import { createWorkflowClient } from "veryfront/workflow";
import { LocalBlobStorage } from "veryfront/workflow/blob";

export const workflows = createWorkflowClient({
  executor: { blobStorage: new LocalBlobStorage(".veryfront/blobs") },
});
```

`LocalBlobStorage` keeps files on one machine. For several machines, use an
adapter for shared storage, such as S3 or GCS.

Without `blobStorage`, large values still flow through step inputs and outputs
in memory, which becomes the bottleneck once individual artifacts exceed a few
hundred kilobytes.

## React hooks

[Show workflow progress in React](./workflow-ui.md) covers authenticated handler routes, run summaries, approvals, CORS, and event streams.

### Understand run summaries

See [Understand run summaries](./workflow-ui.md#understand-run-summaries) for the shared handler response shape.

## Verify it worked

Use the verification in the selected guide. For blob storage, run a workflow with a large artifact and confirm the host adapter stores it and the step result carries its handle.

## Next

- [Remove old workflow runs](./workflow-retention.md): Set a retention period for terminal execution records.
