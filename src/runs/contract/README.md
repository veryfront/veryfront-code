# Pinned Runs contract fixtures

`pin.json` records the maintained API main commit and hashes of its OpenAPI document
and `runs-api.types.ts` from `renderRunsTargetArtifacts`. The SDK vendors these
files byte for byte. The maintained source supersedes the earlier released kit
and its local revision stack.

To update the pin, retrieve both artifacts from the same API main commit. Compare
the contract with staging OpenAPI, including run list and detail, input requests,
waits, and event representation parameters. Update the source metadata and hashes
in `pin.json`, then regenerate the fixtures and validation schemas.

```sh
deno task contracts:runs:fixtures
deno task test:file scripts/generate-runs-fixtures.test.ts
deno task test:file tests/integration/integrations/runs-target-sdk/client.test.ts tests/integration/contracts/runs-target-types.test.ts tests/integration/contracts/runs-task-input-types.test.ts
```

The fixture generator selects the first named request and success response
examples for the operations implemented by the SDK. It requires examples and
checks their types. The complete generated contract also exposes API operations
that the SDK does not implement. The generator updates the fixture and response
schema hashes in `pin.json`.

`runs-response-schemas.generated.ts` holds the response schemas used by
`validateRunsResponse`, including run lists and detail, native stream frames,
event history, waits and input requests. The generator applies the same
failed-run condition to `Run` and `CreatedRun` so metadata-only failures can
omit error details (veryfront/veryfront-issue-inbox#6963).

## Browser response coverage

Pass these component names to `validateRunsResponse` from `veryfront/runs/contract`.
Use `RunsResponseOf<Name>` for the corresponding generated type.

| Studio flow                                              | Pinned components                                                                                                           |
| -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Create a run or replay an admission                      | `CreateRunResult` accepts `CreatedRun` or `RunCreationReceipt`                                                              |
| Read, update, cancel, pause or resume a run              | `Run`, with `RunWait` for wait details                                                                                      |
| List runs or children by project, conversation or parent | `ListRunsResponse` (the served API calls the page `RunsPage`)                                                               |
| Delete a run                                             | `OkResponse`                                                                                                                |
| Read event history and individual events                 | `ListRunEventsResponse`, `RunEvent`, `TargetRunEventsResponse`, `TargetRunEvent`, `ExactRunEventsResponse`, `ExactRunEvent` |
| Read snapshots, summaries and event types                | `RunEventSnapshot`, `RunEventSummary`, `ListRunEventTypesResponse`                                                          |
| Read stream data                                         | `RunStreamFrame` for native frames, `TargetRunEvent` for run-events-v1                                                      |
| List, read, update, answer or cancel input requests      | `ListInputRequestsResponse`, `InputRequest`, `InputResponse` for the nested answer                                          |

Use the existing canonical-v1 parsers for canonical-v1 pages, members and
stream data. The pinned document has no separate response components for
that representation.
