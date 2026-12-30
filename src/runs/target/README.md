# Runs target SDK transport

The typed target SDK uses the host's canonical Veryfront API transport. Configure
the API origin, credentials, retry policy and outbound authorization once, on the
transport, rather than supplying a second fetch implementation to the SDK.

```ts
import { createRunsApiTransport, createRunsSdk } from "veryfront/runs/target";

const token = Deno.env.get("VERYFRONT_API_KEY");
if (!token) throw new Error("Set VERYFRONT_API_KEY");
const apiUrl = Deno.env.get("VERYFRONT_API_URL");
if (!apiUrl) throw new Error("Set VERYFRONT_API_URL to your API origin");
const transport = createRunsApiTransport({ apiUrl, authToken: () => token });
const sdk = createRunsSdk({ transport });
const runs = await sdk.listProjectRuns({
  path: { project_reference: "<PROJECT_ID>" },
});
```

Replace the former `baseUrl`, `transport: fetch` and `credential` SDK options with
one canonical transport object. For execution-token requests, use a transport
whose `authToken` supplies that execution token. For project API keys, set
`authMode: "api-key"` and return the API key as `authToken`. The host then sends only `X-API-Key`, not
a bearer header. Use `"none"` for public anonymous operations. Direct transport
configuration accepts the same `authMode` values. Credential selection stays in
the host transport rather than the SDK.

`onHeaders` receives captured success headers after the transport attempt ends,
so a caller callback failure cannot retry an already successful mutation.
JSON success bodies and Problem error bodies use the bounded decoder and
attempt deadline. `maxResponseBytes` can set a per-call success-body limit. SSE
uses the same request path and response hook, then yields bounded frames rather
than buffering the entire event stream. The host's transport owns tracing,
metrics, retry decisions, redirect protection and outbound origin authorization.

`validateRunsResponse(name, body)` checks a response body against the pinned contract
component, for example `"Run"`, `"InputRequest"` or `"RunStreamFrame"`. It returns
`{ ok: true, value }` typed as that component, or `{ ok: false, issues }` with a JSON
Pointer per violation. The SDK does not call it for you, so existing calls behave as before.
Input request and list validation supplies the contract's default `required: false` on omitted form field flags.
Use `ListRunEventsResponse` for native history and `TargetRunEventsResponse` for the target history page envelope. Use the existing event parsers to validate the payloads of alternate event representations.
An input request's `can_respond` is the server's answer to whether the caller may respond.

`sdk.readRunArtifact({ path: { run_id, artifact_id } })` downloads a file a run
produced, using an `artifact_id` from `run.artifacts`, and resolves with a `Blob`. Its
size is bounded by `maxResponseBytes` like a JSON body.

List operations return `{ data, page_info }`. `page_info.next` is an opaque
cursor: pass it back unchanged as `query.cursor`, with the same filters and
ordering, and do not parse or build it. `sdk.paginate(operationId, input)`
follows it for you.

An error response rejects with a `VeryfrontError`; `runsProblemOf(error)` returns
its Problem body. Each normalized `RUN_*` code maps to one shared error kind: `RUN_INVALID_INPUT` is `invalid_input`, `RUN_UNAUTHENTICATED` is
`unauthenticated`, `RUN_FORBIDDEN` is `forbidden`, `RUN_NOT_FOUND` and `RUN_GONE`
are `not_found`, `RUN_CONFLICT` is `conflict`, `RUN_SNAPSHOT_LIMIT_EXCEEDED` is
`limit_exceeded`, `RUN_EVENT_IDENTITY_PENDING` is `not_ready`, and
`RUN_INTERNAL_ERROR` and `RUN_ERROR` are `internal`. Other server codes in a valid
Problem, such as `IDEMPOTENCY_KEY_REUSED`, pass through unchanged, so handle
unknown codes by the Problem `status`. An error response without a
Problem body (empty, HTML or malformed JSON) yields a Problem built from the HTTP
status with the code `UNEXPECTED_RESPONSE`. The
[Runs guide](../../../docs/guides/runs.md#error-codes) describes each code.

The target routes remain gated by the consumer integration work in issue #2239;
fixture replay does not establish deployed five-surface parity.

Contract fixtures exercise the real host HTTP stack in
`tests/integration/integrations/runs-target-sdk/client.test.ts`, included in the
existing client-coverage job. Transport boundary regressions and the real
redirect test live under `tests/integration/semantic-unit-boundary/src/runs/target/`.

### Canonical-v1 compatible event reads

Select `sdk.canonicalEventsV1` to read the versioned compatibility union. Calls to existing methods keep their previous representations and return types. Install `@veryfront/ext-schema-zod` and register its schema validator before decoding these values:

```ts
import { registerEventSchemaValidator } from "veryfront/events";
import { createZodAdapter } from "@veryfront/ext-schema-zod";

registerEventSchemaValidator(createZodAdapter());

const page = await sdk.canonicalEventsV1.list("<RUN_ID>", {
  limit: 20,
  sort_order: "asc",
});
for (const member of page.entries) {
  if (member.kind === "canonical") console.log(member.event.type);
  else console.log(member.reason, member.legacy.event_type);
}
const sameRecord = await sdk.canonicalEventsV1.get("<RUN_ID>", "42");
const supported = await sdk.canonicalEventsV1.discover();
for await (const member of sdk.canonicalEventsV1.stream("<RUN_ID>", "42")) {
  // Only persisted members have a durable resume position.
  if (member.kind !== "transient") console.log(member.metadata.event_id);
}
```

The decoder validates the selected public or diagnostic schema and producing identity. Legacy payloads remain caller-visible opaque JSON. A legacy source type can contain arbitrary JSON String characters. It never becomes an SSE event name. Derived history is available through list/get and cannot enter durable streams. Stream error frames throw `CanonicalEventsV1StreamError`; they do not appear as a successful end of history. Keep the last persisted member ID when resuming. Keepalive controls and transient members do not advance it.

`next_cursor` identifies the last returned member only when the server reports qualifying lookahead. A page can also have no entries, `has_more: true` and a `next_cursor`: the server stopped scanning before it found a match, and the cursor resumes after the events it scanned. Keep reading until `has_more` is `false`. The SDK refuses an empty page whose cursor does not move past the requested position. Retain the same filters, sort order and descendants setting between pages.
