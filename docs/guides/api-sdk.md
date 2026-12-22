---
title: "REST API SDK"
description: "Call typed REST operations from generated domain modules."
order: 65
---

## Call the REST API from a domain module

The generated API modules provide typed methods for the REST operation contracts.
Import the domain you need, for example `veryfront/api/projects` or
`veryfront/api/execution`. Methods use the operation IDs in the API reference.
Existing Veryfront clients and the Runs SDK continue to work.

## Supply a host transport

Your host supplies an API transport that owns the API origin, credentials,
permissions, error handling and response decoding. Keep credentials in the host.
The generated methods construct relative paths and do not read credentials or
choose an API origin.

This function accepts your host configuration and reads a project:

```ts
import type { ApiConfig } from "veryfront/api/client";
import { createProjectsApi } from "veryfront/api/projects";

export async function readProject(config: ApiConfig, projectReference: string) {
  const projects = createProjectsApi(config);
  return await projects.getProject({
    path: { project_reference: projectReference },
  });
}
```

Pass parameters in `path`, `query` and `headers`, using the API's names. Pass a
JSON request in `body`. The method signature requires the fields that the contract
requires. Path values are encoded as single URL segments. Query arrays use the
contract's repeated or comma-separated representation. Optional null query values
are omitted.

The second argument accepts `signal`, `timeoutMs` and `maxResponseBytes`:

```ts
import type { ApiConfig } from "veryfront/api/client";
import { createProjectsApi } from "veryfront/api/projects";

export async function readProjectWithCancellation(
  config: ApiConfig,
  projectReference: string,
  signal: AbortSignal,
) {
  return await createProjectsApi(config).getProject(
    { path: { project_reference: projectReference } },
    { signal, maxResponseBytes: 1024 * 1024 },
  );
}
```

JSON methods return their contract success body. Errors pass through from the host
transport. Empty successful responses return `undefined` when the host transport
uses the canonical decoder.

## Read streams and binary responses

Operations with a non-JSON success response require `config.responseTransport`.
This transport returns a `Response` and must enforce the same origin, credentials,
permissions and error policy as the JSON transport. The caller owns consumption
and cancellation of its body. The generated method fails before sending a request
if this transport is absent. This also applies when an operation can return either
JSON or a non-JSON representation.

For non-JSON request bodies, pass a `BodyInit` value in `body` and select the
contract's media type in `contentType`. JSON bodies default to the contract's JSON
media type. Unsupported media types fail before dispatch.

## Contract coverage

Each generated domain module accounts for every eligible public operation in the
pinned contract kit. Browser redirects and endpoints owned by standard protocol
clients retain the API kit's explicit exclusions. Component-internal operations
are generated separately and have no public import.

The resource and receiver names in contract metadata do not change these method
names. Higher-level resource clients remain separate from this operation-ID API.

## Verify it worked

Inspect the request in your host transport. A project read sends `GET` to
`/projects/<PROJECT_ID>`. Verify that cancellation and response limits reach your
transport, and that your host decodes the project response.

## Related guides

See [Runs](./runs.md) for the higher-level Runs client.
