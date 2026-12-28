# Pinned Runs contract fixtures

`pin.json` records the released 0.8.9 base and maintained revisions. These are not published contract releases:

- `taskInputEvents` records the two event discriminants and four payload schemas from API #6512.
- `agentFinalization` records [API #6952](https://github.com/veryfront/veryfront-api/pull/6952), which retains optional completed output and adds authoritative runtime `final_text`, including an empty filtered answer. Explicit null output remains valid; owner finalization cannot supply `final_text`.
- `toolApproval` records [API #7291](https://github.com/veryfront/veryfront-api/pull/7291), which adds `kind`, `delivery`, `responder_rules` and `tool_call` to input requests so a tool approval is an ordinary form request.
- `toolApprovers` records [API #8376](https://github.com/veryfront/veryfront-api/pull/8376), which adds `approvers` to `CreateInputRequestResponderRules` and `InputRequestResponderRules`: up to 20 people, account roles or approver lists a gated tool's code names, who alone decide the request (`approvers_from` is `code`). An input request lists those people in `approvers`.

- `providerOptionsCapture` records the API source for the complete bounded JSON provider options record in exact model call requests, plus the matching canonical control resource hash.
- `appendableEventTypes` records the API source whose append request lists only producer-writable event types. The API records `RUN_STARTED`, `RUN_FINISHED`, `RUN_ERROR` and `MODEL_CALL_COMPLETED` itself and only streams `RUN_PARKED` and `STREAM_HEARTBEAT_EMITTED`, so it rejects all six on append. Read and stream unions keep them.
- `asciiRanges` records the API source whose descriptions write ranges in ASCII ("10 to 15", "1 to 500"). Contract copy contains no en or em dash, as a character or a JSON escape; `tests/integration/contracts/runs-target-types.test.ts` enforces this for every file in this directory.
- `toolResultContentOnly` records [API #8402](https://github.com/veryfront/veryfront-api/pull/8402), after which a tool call result carries its output in `content` only. `ToolCallResultPayload` no longer declares `result`, and run event type catalog entries no longer declare `legacy_types`.
- `namedToolChoiceCapture` records [API #8433](https://github.com/veryfront/veryfront-api/pull/8433), in which an exact model call request may record `toolChoice` `{ type: "tool", toolName }`, the one tool the call forced, plus the matching canonical control resource hash.
- `noToolChoiceCapture` records [API #8755](https://github.com/veryfront/veryfront-api/pull/8755), in which an exact model call request may also record `toolChoice` `"none"`: the call let the model call no tool. The canonical control resource matches.

- `toolTargets` records [API #9612](https://github.com/veryfront/veryfront-api/pull/9612).
  Copy the `RunTarget` and `HistoricalRunTarget` type enums and update the create operation description.
  Keep the matching blocks from the API generator. The REST SDK also carries the `CreatedRunTarget`
  enum from that revision in its own pin.

- `studioParity` records veryfront-api main at `55ca1d9e57fb`, which staging served on 2026-12-28. `Run` gains `runtime_completed_at`, `content_redacted` and the execution assignment (`execution.id`, `execution.runtime_instance`). `InputRequest`, `RunStreamFrame` and every component either references match the source, which adds `can_respond`, `answer_refused`, `delegated_action` and the stream frame's span and origin fields. `Run` keeps its `run_id`-free shape and gains no message references.

Each revision records its exact source commit and OpenAPI hash. The newer released base remains intact.

`runs-api.generated.ts` is generated from the resulting OpenAPI document with the API's `renderRunsTargetArtifacts(document)` generator (openapi-typescript 7.13.0).

For a released contract update, copy both artifacts from the same kit and update the release and archive hash. For the maintained event revision, export the source document from the API commit and path in `taskInputEvents`, then run:

```sh
deno run --allow-read --allow-write scripts/generate-runs-task-input-contract.ts <API_OPENAPI_FILE>
```

The generator verifies the source hash before applying the event definitions. Regenerate the TypeScript artifact with the API's `renderRunsTargetArtifacts(document)`, passing this checkout's updated `openapi.target.json` as `document`; retain its `runs-api.types.ts` output as `runs-api.generated.ts`. This preserves request input-shape generation and the newer base contract instead of replacing it with the companion branch's older base.

For the finalization revision, copy only `FinalizeRunRequest`'s completed `output` description and optionality plus the optional `final_text` property from the source recorded in `agentFinalization`. Regenerate the TypeScript artifact against this checkout's document with the same API generator. Do not replace the document with the API branch's older base.

For the tool approval revision, copy only the `CreateInputRequestRequest` and `InputRequest` properties and examples that the source recorded in `toolApproval` adds, with its three new component schemas.

For the tool approvers revision, copy only the source's `InputRequestApprover` and `InputRequestNamedApprover` schemas, the `approvers` property of `CreateInputRequestResponderRules`, `InputRequestResponderRules` and `InputRequest`, and `approvers_from` of `InputRequestResponderRules`. Copy the matching type blocks from the source's `runs-api.types.ts`.

For the provider options revision, copy only the nested model call request `providerOptions` properties from the OpenAPI source recorded in `providerOptionsCapture`. Regenerate against this maintained document and retain the three affected model call context component type blocks. Copy the canonical control resource from the recorded canonical source path and verify its hash.

For the appendable event types revision, remove only the six payload references from `AppendRunEventsRequest` and the matching members of its `events` union in `runs-api.generated.ts`. Do not replace the document with the source's.

For the tool result content revision, remove only the `result` property from `ToolCallResultPayload` and the `legacy_types` property from `ListRunEventTypesResponse`, with the matching members in `runs-api.generated.ts`. Do not replace the document with the source's.

For the Studio parity revision, copy from the source recorded in `studioParity` the `execution`, `runtime_completed_at` and `content_redacted` properties of `Run`, plus `InputRequest`, `RunStreamFrame` and every component schema referenced by them or by the source's `Run` (without `run_id`, `input_message` and `output_message`). Render the TypeScript artifact for the document before and after with the source's `renderRunsTargetArtifacts`, and replace or add only the `components.schemas` blocks that differ.

`runs-response-schemas.generated.ts` holds the response schemas that `validateRunsResponse` checks (`Run`, `ListRunsResponse`, `RunStreamFrame`, `RunWait`, `InputRequest`, `ListInputRequestsResponse`, `InputResponse` and every component they reference), without documentation keywords. The fixtures task regenerates it from `openapi.target.json`.

Regenerate the SDK fixtures and verify the pin:

```sh
deno task contracts:runs:fixtures
deno task test:file scripts/generate-runs-fixtures.test.ts
deno task test:file tests/integration/integrations/runs-target-sdk/client.test.ts tests/integration/contracts/runs-target-types.test.ts tests/integration/contracts/runs-task-input-types.test.ts
```

The generator selects the first named request and success response example for
each operation, uses parameter examples for the input and URL, and applies
request schema defaults required by the generated types. It updates the generated-type, OpenAPI source
and fixture hashes in `pin.json`. The SDK, integration and CLI tests share the
generated fixture table through `client.test-helpers.ts`.

The contract integration test checks the pinned hashes and compares freshly
extracted fixtures with the table consumed by the SDK. Compatible example changes
therefore require regeneration and cannot leave the table stale.

The released base is contract 0.8.9. Heartbeat renews execution authority across
REST, GraphQL and MCP. Dispatch acceptance is an HTTP executor bootstrap option:
use the literal `"true"` value in `x-veryfront-run-dispatch-acceptance` with the
issued execution credential. It does not grant ordinary user or API-key access.
The CLI exposes this option as `project runs heartbeat --accept-dispatch`.
