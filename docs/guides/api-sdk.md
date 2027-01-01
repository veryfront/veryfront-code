---
title: "REST API SDK"
description: "Call typed REST operations from generated domain modules."
order: 65
---

## Call the REST API from a domain module

The generated API modules provide typed methods for the REST operation contracts.
Import the domain you need, for example `veryfront/api/projects` or
`veryfront/api/runs-automation`. Methods use the operation IDs in the API reference.
The higher-level Runs client continues to work.

Each public operation belongs to the same area as in the API reference:
`accounts-access`, `agents`, `ai-gateway`, `billing-usage`, `chat`, `deploy`,
`integrations`, `observability`, `projects` or `runs-automation`. Import the area's
factory, such as `createAccountsAccessApi` or `createRunsAutomationApi`.

The older `identity-access`, `deployments`, `execution`, `runtime`, `platform`,
`evaluations`, `knowledge` and `mcp` API modules are removed. Find each method in
its reference area. For example, conversation methods move to `chat`, sandbox and
run methods to `runs-automation`, and environment methods to `projects`.

## Field names

Objects returned directly by the API keep the API field spelling, such as
`page_info`. Hand-written SDK options and results use camelCase. For example,
`IntegrationOAuthHandoff` exposes `projectId`, `connectUrl` and `expiresAt`.
The higher-level `veryfront/runs` client retains its existing field names.

## Supply a host transport

Your host supplies an API transport that owns the API origin, credentials,
permissions, error handling and response decoding. Keep credentials in the host.
The generated methods construct relative paths and do not read credentials or
choose an API origin.

Create the configuration in your host with the API origin and a credential. Pass
`authToken` as a string, or as a function that returns the current token.
`createApiConfig` supplies both JSON and raw response transports. It disables
automatic retries for every method, because a repeated write can duplicate work
when the operation has no idempotency key. Custom transports must choose their
retry policy explicitly. The canonical transport retries network failures, 429
and 5xx responses for any method when retries are enabled.

This setup reads a project without storing credentials in generated code:

```ts
import { type ApiConfig, createApiConfig } from "veryfront/api/client";
import { createProjectsApi } from "veryfront/api/projects";

export function configureApi(apiUrl: string, authToken: () => string): ApiConfig {
  return createApiConfig({ apiUrl, authToken });
}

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
are omitted. For `listEmbeddings` and `getChunkEmbedding`, explicit
`branch_id: null` selects current main by sending `environment=PREVIEW` when no
environment is supplied. Omitting all selectors retains project-wide reads.

For `listEnvironments`, set `query.name` to match a name exactly, including case.
Several environments can share a name. If the response includes `page_info.next`,
pass it as `query.cursor` and keep the same `query.name` on the next request.

The second argument accepts `signal`, `timeoutMs`, `maxResponseBytes` and
`onHeaders`. For operations with non-JSON responses, it also accepts `accept`.
Read `ETag` with `onHeaders` before passing it as the required
`If-Match` header to `updateRun`. The same callback exposes `Location` after
`createRun`:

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

## Display the agent on a conversation

In the chat API, `createConversation`, `getConversation`, `updateConversation`
and the records returned by `listConversations` omit `type` and `responding_agent_id`.
Use `conversation.agent?.id` to identify the displayed agent. The agent can be
`null`. Read the sender on a message to identify its author. A `type` key in
`conversation.metadata` remains part of your application data.

## Read the requester on an agent run

In the runs and automation API, `listScheduleAgentRunSummaries`,
`listConversationChildAgentRunSummaries` and
`listAllConversationChildAgentRunSummaries` return a `requested_by_user_id` on
each summary. Its value is a user UUID or `null` when the run has no on-behalf
user. Check for `null` before looking up a user. The schedule creator can differ
from the requester.

## Handle a failed call

When the API returns an error response, the transport from `createApiConfig`
throws an error without logging the response. Pass the error to
`readVeryfrontApiProblem` to get the server's slug, title, detail and status.
It returns `undefined` if the response has no recognized problem.

This example returns `undefined` for a missing agent and rethrows other errors.

```ts
import type { ApiConfig } from "veryfront/api/client";
import { readVeryfrontApiProblem } from "veryfront/api/client";
import { createAgentsApi } from "veryfront/api/agents";

export async function findAgentSource(
  config: ApiConfig,
  projectReference: string,
  agentId: string,
) {
  try {
    return await createAgentsApi(config).getAgentSource({
      path: { project_reference: projectReference, agent_id: agentId },
    });
  } catch (error) {
    if (readVeryfrontApiProblem(error)?.slug !== "resource-not-found") throw error;
    return undefined;
  }
}
```

## Read streams and binary responses

Operations with a non-JSON success response require `config.responseTransport`.
This transport returns a `Response` and must enforce the same origin, credentials,
permissions and error policy as the JSON transport. The caller owns consumption
and cancellation of its body. The generated method fails before sending a request
if this transport is absent. This also applies when an operation can return either
JSON or a non-JSON representation. These operations send the first contracted
success media type as `Accept` by default. Select another supported representation
with the `accept` option. For example, `getUpload` defaults to JSON metadata;
`{ accept: "application/octet-stream" }` selects file bytes. Both calls return a
`Response`. Credential-bearing redirects remain disabled.

For non-JSON request bodies, pass a `BodyInit` value in `body` and select the
contract's media type in `contentType`. For a wildcard contract such as `*/*`,
supply a concrete type such as `text/javascript`. JSON bodies default to the contract's JSON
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
