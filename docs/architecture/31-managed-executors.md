# Managed executors

This internal reference describes how a Veryfront host composes brokers and
isolated executors. Projects cannot supply their own isolated executors: the
`veryfront/internal/*` entry points named here can change in any release.
To deploy an agent yourself, see
[Agent service runtime](../guides/agent-service-runtime.md).

## Primary source areas

- [Executor runtime entry point](../../src/agent/hosted/executor-runtime-entrypoint.ts)
- [Managed broker](../../src/agent/service/managed-broker.ts)
- [Isolated HTTP](../../src/server/isolated-http/index.ts)

## Managed executor startup

`startExecutorRuntimeEntrypoint` is available from
`veryfront/internal/agent/executor-runtime`. It starts the executor side of a managed
broker/executor deployment on Node.js 22 or newer. Your trusted image launcher
calls `initializeExecutorRuntimeContracts()` from the same export to initialize
the first-party schema validator, bundler, module lexer, and Skill document
parser, then supplies the Operator allocation environment and image
manifest. Missing runtime contracts fail startup.

The executor accepts one authenticated `runtime.install` message bound to its
allocation, invocation, generation, owner, and immutable source. Discovery remains
unavailable until installation succeeds. The trusted image launcher selects the
profile at startup; channel messages cannot change it.

### Installation profiles

| Startup `mode`      | Installation data                                                                      | Operations after installation                                                                               |
| ------------------- | -------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `runtime` (default) | Runtime grant, capability IDs, optional host-tool aliases                              | `discovery.describe`, `agent.describe`, `runtime.prepare`, `agent.stream`                                   |
| `project-tools`     | Fixed agent/project/run context, canonical tool allowlist, call and concurrency limits | `discovery.describe`, `agent.describe`, `project.tool-aliases`, `tool.sources`, `tool.list`, `tool.execute` |

The full-runtime profile uses a separate bounded stream for initial checkpoint
state, so durable replay state can exceed the installation message limit.

The project-tools profile is selected by
`startExecutorRuntimeEntrypoint({ mode: "project-tools" })`. Its installation has
the following shape; the broker supplies the actual allocation and source identities:

```json
{
  "version": 1,
  "mode": "project-tools",
  "binding": {
    "allocationId": "allocation-example",
    "generation": 1,
    "invocationId": "invocation-example"
  },
  "owner": { "scopeKind": "project", "projectId": "project-example" },
  "source": { "type": "release", "releaseId": "release-example" },
  "root": "project",
  "context": {
    "agentId": "assistant",
    "projectId": "project-example",
    "runId": "run-example"
  },
  "allowedToolNames": ["inspect"],
  "maxCalls": 32,
  "maxConcurrent": 2
}
```

`allowedToolNames` contains unique canonical names, with at most 1024 entries.
`maxCalls` is an integer from 1 to 4096; `maxConcurrent` is an integer from 1 to 32.
The fixed context binds tool calls to the admitted canonical run. Correlation IDs,
cancellation and progress use the authenticated channel. This payload accepts no
runtime grants, private credentials or host capability IDs, and rejects unknown
fields. This profile exposes neither runtime preparation nor agent streaming;
the trusted broker owns the agent loop and privileged operations.

For a project with a canonical run, the host opts in to console output with
`project.tool-console`. The executor sends redacted `console` frames on the
corresponding `tool.execute` stream, separately from progress events. The host
derives the project, run and tool from the admitted call. It shares the
project's line limit with worker and server output; lines below the log level
are kept under a smaller budget and logged at the lowest enabled level. The host
ignores console frames past the progress-event limit for a call, and output that
a tool produces after it settles is dropped. A peer without console support can
still execute tools.

The fixed context also accepts optional `userId` and `projectSlug` from the approved
execution grant. Project tools receive those captured values; caller conflicts fail.
A signed invocation with `requestedByUserId: null` requires the canonical broker,
a durable admission cursor, and explicit delegation denial. It must use its own
project and omit personal claims, parent run and publication binding. The broker
consumes live API admission before allocating an executor and omits `userId`
from tool and execution contexts. User-dependent hosted and legacy stream paths
refuse this invocation.
For canonical execution using a globally owned source, `context.projectId` may be
explicitly `null`.

The tool receives no project ID, while its canonical run ID
remains bound. A projectless context must not include a project slug, and a
project-owned source still requires a project ID. Omitting `projectId` does not
select global execution.

Global steering may be provided as an explicit granted
capability; it is not inferred from a placeholder project. This support does not
enable ephemeral execution or project transitions in the trusted broker.
An explicitly enabled project source can receive the current call's `activeSkillId`
and bounded `activeSkillToolAvailability`.

Omitted skill fields clear prior values.
Credentials and other caller context fields do not cross the project channel.
Unknown startup `mode` values fail before bootstrap configuration or artifact access.

Selected inline tools and discovered tools are combined under the exact project
source policy, including metadata access and later execution. Framework-generated
agent runtime tools are excluded from the project-only catalog, even when their
names appear in a grant.
The full-runtime profile applies the same source-policy scope while extracting
inline tools and reading their metadata during preparation.

The optional installation `limits` object contains every field below. Each value
is a positive integer no greater than its default. Omission selects the defaults;
partial overrides are accepted by the trusted broker's `tools.limits` option,
which normalizes a complete object for installation.

| Field                    | Default ceiling |
| ------------------------ | --------------: |
| `maxSources`             |              32 |
| `maxToolsPerSource`      |            1024 |
| `maxTotalTools`          |            4096 |
| `maxMetadataBytes`       |         8388608 |
| `maxDescriptorBytes`     |          262144 |
| `maxArgumentBytes`       |          262144 |
| `maxResultBytes`         |         1046400 |
| `maxProgressEvents`      |            1024 |
| `maxProgressBytes`       |         1048576 |
| `maxProgressEventBytes`  |           65536 |
| `maxQueuedProgress`      |              16 |
| `maxQueuedProgressBytes` |          262144 |

`maxCalls` counts source enumeration, listing and execution, including admitted
failures. The trusted broker shares call and concurrency accounting across host
and project tools. Cancellation holds an admitted slot until original work settles.
`maxMetadataBytes` includes the validated project alias frame plus the combined
host and project source/definition frames. Repeated listings keep consuming the
same invocation budget.
An ordinary project-tool failure releases its shared slot after the failure frame
and normal channel end are confirmed. Cancellation, malformed or incomplete
responses, and unknown transport failures retain that slot until allocation
retirement, even when the caller's cancellation signal remains live.

### Broker composition

The hosted service's `DELETE /api/runs/:runId` route requires verified
cancellation authority for that run. The default runtime verifies the signed
bearer with its configured public key. A user token without a matching run claim
or a development callback that only decodes a token is insufficient. Custom route sets must
supply `verifyRunCancellationToken`; omission returns HTTP 403. Request-owned
AG-UI streams also support cancellation through their request signal.

`createAgUiCancelHandler` and `createAgUiResumeHandler` require an
`authorizeRunControl` decision. Authority applies only to the approved run and
operation; do not use project middleware as a substitute.

Resume is served at `POST /api/control-plane/runs/:runId/resume` and
`POST /api/runs/:runId/resume`. Both require a valid run-bound bearer before
changing the waiting run. Projectless resume is unsupported. Custom route sets
must supply `verifyRunResumeToken`; omission returns HTTP 403.

Resume and cancel handlers enforce a 1 MiB body limit before authentication,
run-ID resolution or authorization. Oversized declared or chunked bodies return
HTTP 413 and cancel the remaining stream. Authentication receives a separate
request with the bounded original body, so reading JSON does not consume the
handler's input. Cancellation without a body remains supported.

Cancellation claims and request bindings must be own data properties. These
checks do not isolate arbitrary project code in the service process. Use a
separate trusted broker process for that boundary.

The broker owns HTTP authentication, credentials, model and tool authorization,
and durable persistence. Executor facades call these capabilities through the
authenticated channel. Closing a runtime revokes its facades; admission remains
held until the original work and cleanup settle. This entrypoint requires the
broker and isolation infrastructure to be configured separately.

Use `veryfront/internal/agent/managed-broker` for the broker composition and signed
control-plane HTTP adapter. `createManagedDurableBrokerHandler` handles direct
`POST /api/runs` requests with detached execution and requires run-event token
verification and output persistence. `createManagedAgUiBrokerHandler` handles
direct `POST /api/ag-ui` requests with request-owned SSE. Its ingress must supply
`verifyProjectAccess` for requests containing a project ID. Without that verifier,
project requests return HTTP 403 before preparation or allocation; projectless
requests can still proceed.

For signed canonical project runs, `createCanonicalManagedBrokerHandler` combines
the signed ingress with API lifecycle reads, exact-run persistence, and immutable
project steering. It requires the admission's signed canonical UUID and append
cursors and an independent terminal credential. Missing admission state and
terminal runs are refused before executor preparation. Source reads use the
source credential and captured release; event and completion writes use the
consuming run's separate authority. Tool-call admission and runtime observations
remain explicit deployment opt-ins.

The deployment must still supply `prepareExecutor` with its trusted executor
image, allocator, model and tool grants, initial checkpoints and execution
lifetime. The adapter checks source owner, selected entrypoint, agent, run,
conversation, message, project and actor bindings before allocation. It preserves
the signed resume decision and owns persistence cleanup. This adapter alone does
not register a serving process or advertise the publication protocol.
SSE output is persisted before forwarding each chunk, and its terminal event
waits for canonical finalization. Persistence failures cannot acknowledge success.
Terminal ownership is reserved before request acceptance and retained through
cancellation or executor expiry, so retirement cannot skip finalization.

Account-agent publication chats are off by default. A run whose agent comes
from its own project keeps the project scope, as before. A publication dispatch
(another project's release selected by exact entrypoint) is refused unless the
deployment sets `accountAgentPublications: true`. With it, each publication run
must carry the API's signed `accountAgentPublication` binding, and the broker
serves it only in the consuming account's execution home, for the exact
publication access, source project, release, agent and person the binding
names. A missing, malformed or mismatched binding is refused before the
lifecycle read, the single-use admission claim and executor preparation.
`prepareExecutor` receives the resulting `runScope`; it is broker data, never
executor data. Source and release reads use only the source credential. The run,
writer and terminal credentials stay in the broker, and the executor appends
events through the broker's opaque persistence handle.

The scope is enforced at admission only. It is not yet recorded in run events
or passed to the executor; the deployment's `prepareExecutor` may use it.

A publication run's tools can act for its person through `context.asPerson`
(preview) when the broker also has `readBrokerCredential` and
`toolCallAdmissions`. A tool's request reaches the broker on its own tool
stream. The broker refuses a capability the tool did not declare, then calls
`POST /runs/{run_id}/delegated-actions` with the run's writer token, its workload
credential and the tool call's admission receipt, and returns only the route's
status and body to the tool. A delegated request (`asPerson.delegatedRequest`)
goes the same way to `POST /runs/{run_id}/delegated-requests`, where the API
attaches the person's token for the audience; the broker returns only the
audience's status, its `content-type`, `retry-after` and `etag` headers, and its
body. A sensitive delegated request opens the person's approval card first: the
broker waits for the decision on the run's approval status route and, once the
person approves, sends the same request once more. No credential or token
reaches the executor. Project runs,
and brokers without the credential or tool-call admissions, give tools no
`asPerson`.

`createInstalledCanonicalAgentService` takes the same `accountAgentPublications`
option. Without it, its capabilities report omits `account_agent_publications`,
so the API never selects it for a publication chat. With it, the report
advertises `account_agent_publications` version 3: version 2's single-use
admission plus the signed binding. An API that only speaks version 2 does not
select the broker. Enable the option only once the API signs the binding into
publication dispatches. The option also turns on tool-call admissions, so with
`readBrokerCredential` a publication run's declared tools get `asPerson`.
Without the option, the service records no tool-call admissions.

Configure each direct
adapter's owner in trusted service configuration; project owners reject requests
for other projects before preparation or allocation. Their `prepare` callbacks
receive private broker authority and bounded executor data separately. Resolve
immutable sources and capabilities in the broker before returning the executor
start input. For runs that need `trustedRuntime`, construct the broker with
`createTrustedManagedExecutorBroker` from `veryfront/internal/agent/trusted-broker`.
Its start contract requires `trustedRuntime`; the ordinary
`createManagedExecutorBroker` rejects that configuration. The trusted broker
process must not load project-authored modules or callbacks.

For signed control-plane invocations, this configuration enables framework
knowledge retrieval while keeping its credential and API origin outside executor
data. Without it, managed framework knowledge is denied.

These adapters share admission, duplicate handling, and retirement
with the signed adapter.

The broker installs invocation grants, describes
the selected agent, and prepares the executor before accepting a run. It keeps
model and tool execution unavailable during preparation. Configure detached
202 responses or request-owned SSE responses in trusted service configuration.
Signed, direct durable, and direct AG-UI ingress reject application strings or property
names containing a known broker credential, including credentials embedded in messages
or attachment URLs.
Detached runs require output persistence callbacks; their finalization remains
part of the session's owned work until all writes settle.

Canonical runs must pass the persistence adapter's `bindSessionOwnedWork`
callback in `ManagedExecutorStartInput`. The broker binds it after reserving a
session and before installation or preparation. Scheduled, retry, and explicit
event-queue writes use that session owner. A persistence timeout can return
promptly while pool capacity stays reserved until the original write settles.

`createManagedBrokerPersistenceFromCapability` accepts the opaque writer returned
by managed ingress's `createRunEventWriterCapability`, the canonical run projection,
and an opaque `terminal` capability created by `createManagedBrokerTerminal`.
The writer pins event append to its run, API endpoint and transport. The terminal
factory takes independent completion credentials, the run projection, model and
provider resolution, and trusted API transport. It keeps the run binding and
completion operation in private state. Relabeled, cloned, fabricated, and
other-run terminal handles are rejected before writes.

An event-writer token cannot authenticate the API's `/complete` route. The terminal
factory uses that route with independent application authority; it does not accept
arbitrary completion callbacks or implement the detached-completion protocol.

The raw-token `createManagedBrokerPersistence` constructor requires both
`runEventToken` and a distinct `completionAuthToken` accepted by the API completion
route. Existing callers must add that completion credential; the constructor
rejects omission or reuse of the append token. Provider resolution is called without
exposing private adapter options as its receiver. Both constructors require the
same session binding and cleanup. Tokens and terminal capabilities remain in the broker.

`startNodeManagedAgentBroker` binds the signed stream, durable start, AG-UI,
and cancel/resume handlers to a Node server. Supply every handler, the broker
pool, and a readiness check explicitly. It preserves `/liveness` and
`/readiness`; shutdown stops admission before waiting for handlers and broker
work to retire. This server adapter does not configure product policy,
registration, credentials, or executor images.

Managed run routes return HTTP 400 with `BROKER_INGRESS_TARGET_MISMATCH` when
a run ID contains malformed URL encoding or fails the canonical run ID schema
after decoding. Run IDs contain 1 to 128 ASCII letters, digits, underscores,
or hyphens. Valid encoded run IDs are decoded before the handler receives them.
Signed stream requests must sign the original encoded request path.

To verify the packaged broker and executor locally, use Node.js 22.3.0 or newer:

```bash
deno task build:npm
deno task test:e2e:managed-broker
```

This suite installs the built packages and exercises signed HTTP ingress, a
separate executor over TLS, model and tool calls, SSE and detached responses,
executor termination, client cancellation, delayed terminal persistence, and
steering refresh with provider-native tools. Empty replay snapshots remain valid
when provider replay is disabled.
Project-controlled hooks use synthetic credential canaries with positive
controls. The npm smoke jobs run the suite on the minimum supported Node version
and the current CI version. These checks use local synthetic services. Verify
the deployed artifact and isolation configuration separately before traffic cutover.

## Project state in a managed broker

Managed brokers can use `createManagedBrokerProjectState()` from
`veryfront/internal/agent/managed-broker` for project instructions and skill catalogs.
Release-bound reads use immutable release-file routes with the source credential;
they do not use draft file routes with a release query parameter.
Directory prefixes remain literal even when their names contain glob characters.
The client filters release results exactly while preserving page, byte and entry bounds.
The executor sends its effective tool selection on each steering refresh. The
broker validates that selection against the installed grant before constructing
instructions, and includes skills only when `veryfront__load_skill` remains available.
Refreshes without a tool selection omit the skill catalog.

Managed broker ingress checks application strings and property names for known
credentials after URI decoding. Malformed escapes do not suppress checks on valid
encoded segments. Decoding is limited to 16 passes; ingress rejects strings that
still require decoding after that limit. Keep credentials out of executor data,
including encoded URLs and metadata.

Closing the managed broker handler or aborting its service signal returns 503
`BROKER_UNAVAILABLE` for pending admission. Request-only cancellation returns 499
`BROKER_INGRESS_ABORTED`.

## Mount managed agents in the production proxy

`startProductionServer` accepts a deployment-owned `managedAgents` option with
`signedStream`, `durableStart`, `agUi`, `cancel`, and `resume` handlers plus a
readiness callback. Its optional `capabilities` handler must verify the signed
metadata request and advertise only a qualified execution profile. Omitting
that handler refuses capability requests; mounting routes does not enable
account chat or advertise a protocol.

This option requires proxy mode with host project execution disabled. It handles
only the fixed managed-agent routes, before application proxy source resolution.
Each handler retains its own authentication and exact-run authorization. Request
credentials remain in the private ingress credential store, not restored to
headers or passed to project code. Application HTTP and health routes retain
their existing handlers. Agent response bodies remain in the server shutdown
drain until consumption or cancellation; the deployment still owns broker
shutdown and settlement.

Use `createCanonicalManagedBrokerService` when mounting canonical execution and
its control handlers together. Its canonical `handle`, `cancel` and `resume`
handlers share one bounded run owner. Construct the service once per deployment,
not once per request. The preparation callback receives the owned signal and a
host-only `waitForToolResult` callback; neither belongs in executor JSON. Service
cleanup retires that exact owner, so a stale callback cannot attach to a resumed
run. Stop confirmation is withheld until persistence and executor cleanup settle.
The API's JSON `confirmStopped` flag and the legacy query flag use the same stop
receipt contract. Call service `close` during process shutdown, and retain the
allocator-pool shutdown and settlement described above.

The option supplies routing, not deployment policy. Configure the canonical
preparation handler, trusted immutable image selection, allocator, model and tool
authority, cancellation/resume handlers and their lifecycle before enabling
traffic. The separate signed project `execute` path also needs its own serving
qualification; it is not converted into an agent stream by this mount.

## Isolated HTTP broker composition

For a deployment that supplies isolated HTTP executors, compose `createInstalledHttpBroker` and `createRuntimeSourceAuthorizer` from `veryfront/internal/server/http-broker`. The host-owned registry binds each project, named environment and immutable release to its independently admitted source-built image digest and project configuration snapshot. The authorizer first checks the caller’s exact-release read grant, then checks the active environment through the existing project API with a host-owned read-only project credential. Both checks use the fixed HTTPS origin before allocation. Source credentials remain on the broker. They are never copied into executor configuration. Set the broker’s `requestLifetimeMs` to cover the configured host request timeout and supported response streams, including preparation. It defaults to 75 seconds and accepts 1 millisecond through 24 hours; allocator lifetime policy can impose a stricter limit.

Pass the returned `hostedHttp` option to `startProductionServer` in proxy mode with host project execution disabled. Retire the production server and await the broker's shutdown and settlement when stopping the process. The deployment must supply the authenticated broker Pod identity, the existing scoped allocator client and authenticated executor transport. It must independently qualify image provenance and the selected runtime's isolation. Configuration or library tests alone do not establish deployed isolation.

### Installed Production agents

Use `createInstalledCanonicalAgentService` from `veryfront/internal/server/http-broker` for
API-signed agent runs backed by installed project releases. It composes dispatch
admission, source discovery, model/tool policy, persistence and authenticated run
control. A shared agent executes from its source project's selected Production
release; the consuming project's identity still owns the conversation, billing
and run records. Consumers do not receive source-project membership or credentials.

To identify the managed executor at admission, mount a short-lived service
account token only in the broker container. Set `readBrokerCredential` to an
async function that reads the current token on each claim and honors the
supplied abort signal. Keep the token and the reader out of project settings,
executors and logs. The broker sends the token only to the HTTPS admission
endpoint. A failed read stops preparation. Omit the reader for a deployment
without broker identity verification.

Configure `MANAGED_EXECUTOR_BROKER_TRUST` on the API for the issuing cluster,
audience and broker service account. Without trust, the API can admit a run
without recording its execution mode. Check the recorded service and dispatch
nonce before relying on broker identity. Identity alone grants no file access.

Supply the same host-owned `installations`, allocator and authenticated transport
used by the isolated HTTP broker. Each registry entry must bind a source project
ID, environment ID and immutable release ID to a digest-pinned image. Names and
slugs identify the namespace but cannot replace those bindings. The host must
also supply API signature verification, fixed API/inference/MCP destinations and
explicit model/tool budgets. Do not load those settings from agent metadata.

For a deployment that already owns its model/tool composition, the lower-level
`createInstalledProjectAgentSessionResolver` uses that same registry:

```ts
import {
  createInstalledProjectAgentSessionResolver,
  type InstalledProjectAgentSessionOptions,
} from "veryfront/internal/server/http-broker";

function createSourceSessions(source: InstalledProjectAgentSessionOptions) {
  return createInstalledProjectAgentSessionResolver({
    ...source,
    lifetimeMs: 300_000,
    preparationMs: 30_000,
  });
}
```

The resolver exposes `resolveBoundSource` for the authenticated ingress metadata
lookup. Call the resolver itself only with verified ingress after live dispatch
admission. It returns session configuration, not permission to execute: the
canonical authorizer must still validate the writer, terminal authority and
consuming run. Missing, ambiguous or mismatched source bindings fail closed.

`lifetimeMs` is the run's budget. A published agent's run that acts for its
person can wait on the person's approval card for up to ten minutes, and on
Veryfront running an approved action for up to six minutes more. A run can also
wait for a checker to approve a call to a project tool declared with `approval`.
Neither wait counts toward the budget, up to a cap: each wait pauses the budget
for at most ten minutes and fifteen seconds (plus six minutes for an approved
action to run). A tool approval that stays open longer, such as one with the
default 30-minute expiry, spends the budget after that. For runs that can wait,
the allocation reaches at most one such wait (sixteen minutes and fifteen
seconds) past the budget, and never past the run's own deadline or the
executor's 24-hour limit. A run with no wait still ends at its budget.

A wait never runs into the end of the run. If the run would stop first, for
example because its own deadline is shorter, the wait ends a minute before the
run stops, and a wait that starts with less than a minute of budget left ends at
once. A tool approval that ends this way is withdrawn. The tool then answers that the approval did not settle in time, so
the agent can tell the person instead of the run being cut off.
HTTP application variables are not forwarded to the agent executor.

The default allocation lifetime is five minutes and preparation defaults to thirty
seconds. Both are bounded by the signed run deadline; preparation is also bounded
by the whole allocation lifetime. Expired requests are rejected before dispatch
admission. Retire the composed service with `close()` and await `settled` during
shutdown. The API's publication and audience checks remain required; exposing this
entry point alone does not enable account agents or prove a deployed image's
isolation. Qualify matching source images and the real deployment before activation.

## Migrate custom durable child event writers

This migration applies to custom hosted runtimes that call the lower-level
durable child helpers. Framework-managed
`startNodeVeryfrontCloudAgentService()` runtimes create and scope writer
capabilities internally.

Raw `authToken`, `apiUrl`, and `runEventAppendToken` fields no longer grant
durable child event-writer authority. The parsed hosted request also excludes
the writer credential. Keep the credential inside trusted ingress and replace
the removed fields with an opaque `HostedRunEventWriterCapability`.

Apply the change at every integration point your custom runtime implements:

| Integration point                                                                                     | Migration action                                                                                   |
| ----------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `ParsedHostedChatRequest` / `ParsedAgentServiceChatRequest`                                           | Stop reading `runEventAppendToken`; verified ingress retains it privately.                         |
| `PrepareHostedConversationRootRunContextInput` / `PrepareAgentServiceConversationRootRunContextInput` | Remove `runEventAppendToken`; keep the exact-root capability in trusted host composition.          |
| `ExecuteHostedDurableChildForkInput`                                                                  | Pass the exact-parent capability; this helper mints the exact-child capability after persistence.  |
| `DefaultHostedInvokeAgentToolOptions`                                                                 | Pass the current run's exact-parent capability.                                                    |
| `ExecuteHostedChildForkWithPreparedToolsInput` / `ExecuteHostedChildForkToolInputOptions`             | Pass a capability bound to `durableChildRun.childRunId`.                                           |
| `HostedDurableChildForkRunContextInput`                                                               | Remove `authToken` and `apiUrl`; pass the exact-child capability.                                  |
| `HostedDurableRunStartExecutionInput`                                                                 | Accept the required application-facing `rawRequest` in the starter callback.                       |
| `HostedAgentServiceDetachedExecutionInput` / `AgentServiceDetachedExecutionInput`                     | Accept the required application-facing `rawRequest`; internal control headers are already removed. |

The generated [`veryfront/agent` reference](../api-reference/veryfront/agent.md#type-reference)
lists the complete properties for these contracts.

1. After trusted ingress verifies an exact root-run append credential, create
   the root capability. Do not pass a general user API token.

   ```ts
   import {
     createHostedRunEventWriterCapability,
     executeHostedChildForkWithPreparedTools,
     executeHostedDurableChildFork,
   } from "veryfront/internal/agent";

   const rootWriter = createHostedRunEventWriterCapability({
     apiUrl,
     runId: durableRootRun.runId,
     runEventAppendToken: verifiedRunEventAppendToken,
   });
   ```

2. Pass that exact-parent capability to helpers that own child persistence and
   capability delegation. Do not pre-mint for these helpers.

   ```ts
   const result = await executeHostedDurableChildFork({
     ...input,
     runEventWriterCapability: rootWriter,
   });
   ```

3. For lower-level helpers that receive an already-persisted `durableChildRun`,
   mint and pass an exact-child capability:

   ```ts
   const childWriter = await rootWriter.mintChildRunEventWriterCapability(
     durableChildRun.childRunId,
     abortSignal,
   );

   const result = await executeHostedChildForkWithPreparedTools({
     ...input,
     durableChildRun,
     runEventWriterCapability: childWriter,
   });
   ```

4. Update detached starter callbacks to accept the isolated request:

   ```ts
   const startDetachedExecution = async ({
     execution,
     abortSignal,
     rawRequest,
   }: HostedAgentServiceDetachedExecutionInput<Execution>) => {
     await host.start({ execution, abortSignal, request: rawRequest });
   };
   ```

A durable execution without authority bound to the expected run fails before
provider dispatch. Token exchange failures are bounded, sanitized, and fail
closed; callers must not retry by falling back to a user API token.

## Hosted workflow child-run startup

Every listed run must be a direct child of the waiting workflow run. When the child runs are
created, set their `parentRunId` to that workflow run's ID and `nodeId` to
the parent node that starts them. The request requires that parent's scoped
execution credential; a project API token cannot assert parent authority.

Run the following script only within the trusted parent execution. Its runtime
must supply the current parent credential as `PARENT_WORKFLOW_EXECUTION_TOKEN`
and replace the project and workflow-run placeholders. This application-defined
environment variable is not a credential the SDK creates or discovers:

```ts title="scripts/start-release-check.ts"
import { createRunsClient } from "veryfront/runs";

const parentToken = process.env.PARENT_WORKFLOW_EXECUTION_TOKEN;
if (!parentToken) throw new Error("Set the current parent execution credential");
const runs = createRunsClient({ authToken: parentToken });
const workflowRunId = "<WORKFLOW_RUN_ID>"; // ID of the waiting parent workflow run
const child = await runs.createTaskRun({
  projectId: "<PROJECT_ID>",
  parentRunId: workflowRunId,
  nodeId: "start-children", // Must match the executing parent node
  target: "task:release-check",
});
```

## Accept detached dispatch once

Executors accept a detached dispatch once through the HTTP heartbeat endpoint.
Configure the SDK transport to use the issued execution renewal credential,
and disable retries for this one-shot request:

```ts
import { createRunsApiTransport, createRunsSdk } from "veryfront/runs/target";

const executionRenewalToken = process.env.EXECUTION_RENEWAL_TOKEN!;
const executorSdk = createRunsSdk({
  transport: createRunsApiTransport({
    apiUrl: "<RUNS_API_ORIGIN>",
    authToken: () => executionRenewalToken,
    retry: { maxRetries: 0, initialDelay: 0, maxDelay: 0 },
  }),
});

await executorSdk.createRunHeartbeat({
  path: { run_id: "11111111-1111-4111-8111-111111111111" },
  headers: { "x-veryfront-run-dispatch-acceptance": "true" },
  body: { lease_duration_seconds: 60 },
});
```

A lost response leaves acceptance uncertain. Do not retry the acceptance request.
A duplicate acceptance returns 409. Ordinary heartbeats omit this header.
User tokens and project API keys do not grant heartbeat execution authority.
Dispatch acceptance is HTTP bootstrap metadata; GraphQL and MCP retain ordinary
heartbeat behavior.

## Index Knowledge on a local development host

For a local signed renderer talking to a loopback API, run Ollama on
`http://127.0.0.1:11434` with `nomic-embed-text:latest` installed. At renderer startup set
`APP_ENVIRONMENT=local`, `KNOWLEDGE_LOCAL_EMBEDDING_MODEL=ollama/nomic-embed-text` and
`VERYFRONT_DEFAULT_EMBEDDING_MODEL=ollama/nomic-embed-text`. Include the Ollama origin in
`VERYFRONT_HOST_ALLOWED_INTERNAL_PROVIDER_ORIGINS` alongside the existing internal origins.
Enable the same Knowledge model on the development API with a local database.

Only signed Knowledge indexing uses this path. It sends document chunks with the Nomic
`search_document:` prefix and no run credentials. The index stores 768-dimensional vectors.
Use the same model with `search_query:` for retrieval. Reindex after replacing the model.
