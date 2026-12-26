---
title: "Agent service runtime"
description: "Run Veryfront agents as separately deployed services."
order: 550
---

An agent service runs your agent as its own process, independent of the app server. Use it when you need a separate process boundary, direct control-plane registration, remote MCP tools, or deployment-owned service telemetry. Use a normal in-app route for everything else.

Veryfront Cloud can invoke a push runtime directly against an agent service, which is the main reason to deploy one even when the app and the agent share a host.

Shared and managed dedicated servers use the framework-owned `veryfront serve`
runtime instead. That runtime discovers all project agents and tools, then routes
each signed control-plane request by `agentId`. Projects on a managed dedicated
server do not require a `service.ts` entrypoint. Add one only when you
intentionally run the standalone Agent Service process described in this guide.

Managed runtimes can execute a connected agent from another project's immutable
release. The consuming project owns conversations, runs, tools and billing. The
source project supplies agent definitions. Registration alone does not authorize
cross-project access.

Source selection and execution placement are independent.
`sourceTargetEnvironmentId` and `sourceTargetBranchId` select source separately
from the `runtimeTarget*` execution selectors. Keep the immutable release ID
when selecting an execution target for a release. A branch source executing on
an environment must set `sourceTargetBranchId` to its branch ID or `null` for
the root branch; omission is rejected on that path. Release sources need neither
source-target ID. Legacy invocations retain their matching environment or preview
selection. Upgrade the runtime before enabling independent selectors.

Connected execution uses the consuming run's credentials for tools and inference.
Source reads use a separate read-only source credential, sent in the `x-veryfront-source-token` header. The source project's environment
variables and runtime token are not passed to the run. Child agents inherit the
authorized connection.

For repeated connected runs on a dedicated runtime, configure graceful process
recycling to bound retained modules. The managed shared runtime provides this
policy; dedicated deployments must provide their own.

Connected agents and their child agent runs are supported. Starting, resuming or
retrying a source-defined durable workflow from connected execution is rejected.
Same-project workflows and calls to the consuming project's APIs remain supported.

## Runtime identity

Accepted authenticated service invocations report the receiving process through
`x-veryfront-runtime-id`, `x-veryfront-runtime-name`, and
`x-veryfront-runtime-mode: service` response headers. The ID remains the same for
the process lifetime. Each replica and restarted process has a different ID, even
when several replicas share one service URL.

Set `VERYFRONT_RUNTIME_NAME` in the trusted service environment to override the
hostname used as the display name. The trimmed name must contain at most 128
UTF-16 code units, valid Unicode, and no control characters. The name header uses
`encodeURIComponent` encoding. These headers identify the accepting process;
they do not grant access. Existing runtime-owner URL headers remain unchanged.

Signed managed agent streams report the same host-owned process identity on
HTTP 200 SSE responses. Error responses omit it.

## Prerequisites

- At least one agent in `agents/` that the service should expose (see
  [Agents](./agents.md)).
- A deployment target you can run a long-running Node process on.
- For Veryfront Cloud registration: `VERYFRONT_API_KEY`,
  `VERYFRONT_PROJECT_ID` or `VERYFRONT_PROJECT_SLUG`, and a publicly
  reachable `VERYFRONT_AGENT_SERVICE_URL`. See
  [Configuration](./configuration.md) for the full list.
- For an installation whose API gives the service its own login: set
  `VERYFRONT_AGENT_SERVICE_CLIENT_ID` and
  `VERYFRONT_AGENT_SERVICE_CLIENT_SECRET` instead of a key or token.
- Immutable deployment metadata for `runtimeSource` when the control plane
  invokes the service.
- An immutable deployment artifact tag when release qualification needs the
  service to report the exact running artifact.

## Create a service entrypoint

Create a process entrypoint that starts the default Veryfront Cloud agent
service runtime:

```ts
// service.ts
import { startNodeVeryfrontCloudAgentService } from "veryfront/agent";

await startNodeVeryfrontCloudAgentService();
```

`startNodeVeryfrontCloudAgentService()` starts the runtime from the environment
that is already loaded. It does not load local `.env` files or initialize
process-wide telemetry. Load standalone service environment files through the
trusted deployment wrapper before it imports `service.ts`. Project modules
cannot mutate the shared process environment through the public agent API.

Initialize service-level OpenTelemetry in the trusted deployment wrapper before
it loads `service.ts`. Do not let project code select process-wide exporters,
trace hooks, or application-error reporters. The framework-owned
`veryfront serve` runtime owns this setup on shared and managed dedicated
servers.

The service discovers the same project primitives as the app runtime:

- `agents/`
- `tools/`
- `skills/`
- `resources/`
- `prompts/`
- `workflows/`
- `tasks/`

When exactly one code or markdown agent is discovered, that agent becomes the
default for direct `/api/runs` requests. Pass `agentId` when the service exposes
multiple agents and direct requests need a predictable default.

## Keep agent behavior in project files

Define the agent in `agents/` and keep service startup separate from agent
behavior:

```ts
// agents/support.ts
import { agent } from "veryfront/agent";

export default agent({
  id: "support",
  system: "You help users resolve support issues.",
  tools: {
    searchDocs: true,
  },
});
```

Markdown agents use the file path as the agent id:

```md
---
name: Support
description: Helps users resolve support issues
max-steps: 6
---

You help users resolve support issues. Ask for missing details before acting.
```

For non-standard project layouts, configure discovery paths in
`veryfront.config.ts` under `ai.<primitive>.discovery.paths`.

## Configure registration

Control-plane registration is convention-first. In `auto` mode, the service
registers only when `VERYFRONT_API_KEY` and
`VERYFRONT_AGENT_SERVICE_URL` are present, or when `VERYFRONT_AGENT_SERVICE_URL`
and both `VERYFRONT_AGENT_SERVICE_CLIENT_ID` and
`VERYFRONT_AGENT_SERVICE_CLIENT_SECRET` are present. With the client ID and
secret, the service gets its own token from `/auth/token`, renews it before it
expires, and ignores `VERYFRONT_API_KEY`. Setting only one of the two is a
startup error. Leave `VERYFRONT_API_TOKEN_FILE`
unset: when it is set, even to an empty value, the service does not read
`VERYFRONT_API_KEY`, so `auto` mode skips registration and `enabled` mode fails
at startup. Registration also requires the immutable `runtimeSource` binding
described below.

Registration creates an agent push runtime service for the service URL, and
the service sends its heartbeats to it. The push runtime service is one of the
project's agent runtimes, so Studio lists it on the project's Runtimes tab.

```bash
VERYFRONT_API_URL=https://api.example.com
VERYFRONT_API_KEY=<API_KEY>
VERYFRONT_PROJECT_ID=<PROJECT_ID>
VERYFRONT_AGENT_SERVICE_URL=https://agent.example.com
VERYFRONT_AGENT_SERVICE_REGISTRATION=auto
```

With the service's own login instead of a key:

```bash
VERYFRONT_API_URL=https://api.example.com
VERYFRONT_AGENT_SERVICE_CLIENT_ID=<CLIENT_ID>
VERYFRONT_AGENT_SERVICE_CLIENT_SECRET=<CLIENT_SECRET>
VERYFRONT_AGENT_SERVICE_URL=https://agent.example.com
VERYFRONT_AGENT_SERVICE_REGISTRATION=auto
```

When an agent service keeps control-plane traffic on an internal HTTP service
URL, set `VERYFRONT_PUBLIC_API_BASE_URL` to the environment's HTTPS API origin.
Run-scoped inference credentials use that public origin for provider gateway
requests and never travel over the internal HTTP connection.

Use `VERYFRONT_AGENT_SERVICE_REGISTRATION=enabled` when startup must fail if the
service cannot register. Use `disabled` when the service must run without
control-plane registration.

Initial registration retries transport failures and HTTP 5xx responses up to
three attempts, with 250 ms and 500 ms backoff. Each request carries a five-second
abort deadline. Retries retain the same service key and source binding. Client
errors and malformed successful responses fail immediately. Exhausted failures
retain the configured `enabled` or `auto` startup behavior.

The service name resolves from `VERYFRONT_AGENT_SERVICE_NAME`, then the nearest
`package.json` or `deno.json` `name`, then `veryfront-agent-service`. Pass
`serviceName` only when code should override that convention.

## Bind control-plane runs to the deployed source

A standalone agent service discovers one local project snapshot at startup. It
cannot select another project branch or release for an individual request. Bind
the service to deployment-owned immutable metadata when it accepts signed
control-plane runtime invocations:

```ts
import { startNodeVeryfrontCloudAgentService } from "veryfront/agent";

const environmentName = process.env.DEPLOYED_ENVIRONMENT_NAME;
const releaseId = process.env.DEPLOYED_RELEASE_ID;
if (!environmentName || !releaseId) {
  throw new Error("Missing immutable agent service deployment identity");
}

await startNodeVeryfrontCloudAgentService({
  runtimeSource: {
    type: "environment",
    environmentName,
    releaseId,
  },
});
```

The service accepts a control-plane invocation only when its `agentSource`
exactly matches `runtimeSource`. An unbound service returns
`CONTROL_PLANE_AGENT_SOURCE_UNBOUND`. A different release or environment
returns `CONTROL_PLANE_AGENT_SOURCE_MISMATCH`. Branch sources are mutable and
return `CONTROL_PLANE_AGENT_SOURCE_UNSUPPORTED`.

Do not resolve `runtimeSource` from the latest deployment at request time. Pass
the environment and release identifiers that produced the running service
artifact. Direct `/api/runs` requests do not select project source and do not
require this binding.

## Report the deployed service artifact

Pass `deploymentArtifact` when the deployment wrapper knows the immutable
artifact tag for the running service. The value must use a 14-digit
timestamp, a hyphen, and 12 to 40 lowercase hex characters, for example
`20261007183045-a1b2c3d4e5f6`. Pass `null` when the artifact is
unknown. Mutable labels such as `latest`, branch names,
or npm dist tags are rejected during startup.

```ts
import { startNodeVeryfrontCloudAgentService } from "veryfront/agent";

const deploymentArtifact = process.env.VERYFRONT_DEPLOYMENT_ARTIFACT ?? null;
const environmentName = process.env.DEPLOYED_ENVIRONMENT_NAME;
const releaseId = process.env.DEPLOYED_RELEASE_ID;
if (!environmentName || !releaseId) {
  throw new Error("Missing immutable agent service deployment identity");
}

await startNodeVeryfrontCloudAgentService({
  runtimeSource: {
    type: "environment",
    environmentName,
    releaseId,
  },
  deploymentArtifact,
});
```

The service exposes a public `GET /version` endpoint before authenticated agent
routes. The response is never cached and has this shape:

```json
{ "artifact": "20261007183045-a1b2c3d4e5f6" }
```

When `deploymentArtifact` is `null` or omitted, the response is:

```json
{ "artifact": null }
```

Use this endpoint for release qualification checks that must prove which
service artifact served a request. Do not derive `deploymentArtifact` from a
mutable source at request time.

## Add remote MCP tools

Use `mcpServers` when the service needs remote tools. Use
`veryfrontApiMcpServer()` and `veryfrontStudioMcpServer()` for
Veryfront-owned control-plane MCP servers and normal MCP server config objects
for third-party servers.

This service startup config uses `endpoint` and `headers`. Per-agent config in
`agent({ mcpServers })` uses `transport`, `auth`, and `toolPolicy`.

An agent exposes every tool of its MCP server that the server's `toolPolicy`
allows. To use some of a server's tools, name them in `tools`. The agent then
exposes only the named tools of that server. Set a name to `false` to exclude
it, or set `tools: false` to turn off every tool.

```ts
import { agent } from "veryfront/agent";

export default agent({
  id: "wiki-assistant",
  system: "Answer questions about open source projects.",
  mcpServers: [
    { id: "deepwiki", transport: { type: "http", url: "https://mcp.deepwiki.com/mcp" } },
  ],
});
```

```ts
import {
  startNodeVeryfrontCloudAgentService,
  veryfrontApiMcpServer,
  veryfrontStudioMcpServer,
} from "veryfront/agent";

await startNodeVeryfrontCloudAgentService({
  serviceName: "support-agent",
  mcpServers: [
    veryfrontApiMcpServer(),
    veryfrontStudioMcpServer(),
    {
      id: "linear",
      endpoint: process.env.LINEAR_MCP_URL,
      headers: {
        Authorization: ["Bearer", "<TOKEN>"].join(" "),
      },
      toolPolicy: {
        allow: ["search_issues", "create_issue"],
        approval: "never",
      },
    },
  ],
});
```

### Require approval for MCP tool calls

Use `toolPolicy.approval` to make calls to a server's tools wait for a person
to approve them, the same maker-checker flow as a local tool with `approval`.
It applies to HTTP MCP servers, `veryfrontApiMcpServer()`,
`veryfrontStudioMcpServer()`, and generic servers in the service startup
config.

| Value              | Behavior                                                    |
| ------------------ | ----------------------------------------------------------- |
| omitted, `"never"` | No call waits for approval. This is the default.            |
| `"always"`         | Every call to the server's tools waits for approval.        |
| `{ tools: [...] }` | Calls to the named tools wait. Other tools run without one. |

```ts
import { agent } from "veryfront/agent";
import { role } from "veryfront/tool";

export default agent({
  id: "crm-assistant",
  system: "Help with customer records.",
  mcpServers: [{
    id: "crm",
    transport: { type: "http", url: "https://crm.example.com/mcp" },
    auth: { type: "bearer", token: "<TOKEN>" },
    toolPolicy: {
      deny: ["export_all_contacts"],
      approval: { tools: ["update_contact", "delete_contact"] },
      approvalPolicy: { approvers: [role("admin")], stepUpSeconds: 300 },
    },
  }],
});
```

`deny` and `allow` decide first: a denied tool is refused, never sent for
approval. Approval does not change which tools the agent lists. A gated
tool's declared result also admits the refusal it returns when a checker
denies the call.

`approvalPolicy` names who approves, and is required whenever `approval`
gates calls: there is no default approver. It takes `approvers`,
`stepUpSeconds`, `quorum`, `expiresInSeconds`, and `escalation` with the same
rules as a local tool's `approval`. Build approvers with `user()`, `role()`, or `list()` from
`veryfront/tool`, or write the same objects in markdown frontmatter. A gating
`approval` without `approvalPolicy.approvers` fails when the server is
configured, naming the server and the fix. The checker sees
`Approve <tool> on <server>`.

A gated call reaches the MCP server only after a checker approves it, and it
runs once with the approved arguments. A denied, expired, or withdrawn call
returns a `not_approved` result to the model and never reaches the server.

The host must provide an approval channel. Veryfront Cloud runs provide one.
A standalone runtime without one refuses every gated call with a
`PERMISSION_DENIED` error that says the runtime has no approval channel, and
the call never reaches the server. To run gated tools standalone, pass a
`requestToolApproval` gate in the tool execution context, for example one
built with `createInputRequestApprovalGate()` from `veryfront/tool`.

If `mcpServers` is omitted, the Veryfront Cloud preset includes
`veryfrontApiMcpServer()` by default. Pass `mcpServers: []` to run without
remote MCP tools.

`veryfrontStudioMcpServer()` requires a usable Studio MCP transport. If the
same service artifact should also run for clients or environments where Studio
is unavailable, use the literal optional Studio server config:

```ts
import { startNodeVeryfrontCloudAgentService, veryfrontApiMcpServer } from "veryfront/agent";

await startNodeVeryfrontCloudAgentService({
  mcpServers: [
    veryfrontApiMcpServer(),
    { kind: "veryfront-studio", required: false },
  ],
});
```

With `required: false`, the service keeps Studio tools when the request has an
eligible Studio client profile and `VERYFRONT_STUDIO_MCP_URL` is configured.
Otherwise it omits those tools and continues running. Configured Studio
transport and authentication failures still fail setup.

### Reach trusted deployment-local MCP servers

The default remote MCP source uses guarded outbound networking. Keep that
default for third-party, request-derived, and tenant-configured endpoints.

A separately deployed agent service may need to reach a trusted MCP server on
a private cluster address. In that case, capture the host transport and the
exact allowed endpoints once at startup. Use the host transport only for those
immutable endpoints and preserve the guarded source for everything else:

```ts
import {
  startNodeVeryfrontCloudAgentService,
  veryfrontApiMcpServer,
  veryfrontStudioMcpServer,
} from "veryfront/agent";
import { createRemoteMCPToolSourceFactoryWithTransport } from "veryfront/tool";

function requiredUrl(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}

const hostFetch = globalThis.fetch.bind(globalThis);
const createRemoteToolSource = createRemoteMCPToolSourceFactoryWithTransport({
  trustedEndpoints: [
    requiredUrl("VERYFRONT_MCP_URL"),
    requiredUrl("VERYFRONT_STUDIO_MCP_URL"),
  ],
  requestFetch: hostFetch,
});

await startNodeVeryfrontCloudAgentService({
  createRemoteToolSource,
  mcpServers: [
    veryfrontApiMcpServer(),
    veryfrontStudioMcpServer(),
  ],
});
```

The framework rejects invalid allowlist entries at startup and uses the host
transport only for an exact normalized URL match. Unmatched, invalid, and
resolver-based endpoints retain guarded outbound networking. `http:` is
appropriate only for private deployment-local networking; use `https:` for
public networks. Never put a callback endpoint or a per-request URL in the
trusted endpoint list.

### Build platform sources with your own factory

`createRemoteToolSource` replaces the default source factory. Inside a hosted
tool call, only platform sources send the run's writer token and the tool
call's admission receipt to the Veryfront API MCP endpoint. Sources from
`createRemoteMCPToolSource` and `createRemoteMCPToolSourceFactoryWithTransport`
never send them, including the sources in the previous example.

To build platform sources with your own factory, claim the platform factory
once at startup, before you start the service, and build those sources with it:

```ts
import { startNodeVeryfrontCloudAgentService, veryfrontApiMcpServer } from "veryfront/agent";
import { claimPlatformRemoteMCPToolSourceFactory } from "veryfront/tool";

const createPlatformSource = claimPlatformRemoteMCPToolSourceFactory();

await startNodeVeryfrontCloudAgentService({
  createRemoteToolSource: (config) => createPlatformSource(config),
  mcpServers: [veryfrontApiMcpServer()],
});
```

The claim works once. A second claim, or a claim after the service starts,
throws.

## Refresh runtime state

Use `resolveRuntimeState` when a long-lived service run must refresh
instructions, context, or available tools at a model step boundary.

```ts
import { agent } from "veryfront/agent";

export default agent({
  id: "support",
  system: "You are a support assistant.",
  resolveRuntimeState: async ({ step }) => {
    if (step === 0) return;

    return {
      system: "Use the latest project instructions and tool inventory.",
    };
  },
});
```

Services that use Veryfront Cloud project steering can reuse
`fetchDefaultAgentServiceProjectSteering()` for the initial fetch and
`createDefaultAgentServiceProjectSteeringRefresh()` for step-boundary refresh.

## Bound model stream progress

Set `VERYFRONT_MODEL_STREAM_FIRST_PROGRESS_TIMEOUT_MS` and
`VERYFRONT_MODEL_STREAM_SEMANTIC_IDLE_TIMEOUT_MS` in the service environment to
bound how long each streamed agent model call waits for semantic output. The first
budget covers the wait for the first text, reasoning, or tool output, with a
default of `60000`. The second covers the gap between outputs once progress
begins, with a default of `15000`.

```bash
VERYFRONT_CHAT_STREAM_IDLE_TIMEOUT_MS=120000
VERYFRONT_MODEL_STREAM_FIRST_PROGRESS_TIMEOUT_MS=30000
VERYFRONT_MODEL_STREAM_SEMANTIC_IDLE_TIMEOUT_MS=10000
```

Both budgets must stay below `VERYFRONT_CHAT_STREAM_IDLE_TIMEOUT_MS` (default
`150000`), because the watchdog would otherwise fire first and report a generic
stall instead of the fixed `FIRST_PROGRESS_TIMEOUT` code. The effective
first-progress budget counts twice, because a stream that times out before any
output can be replayed once. In the example, `30000` uses a `60000` window. The
service rejects an explicitly set budget at or above that watchdog when it
creates the chat runtime, and the error names both variables and their
effective values. When a variable is unset and its default does not fit, for
example with the watchdog pinned to the previous `120000` default, the service
uses the largest budget that fits while leaving at least 1 second or 10% of
the watchdog for the retry (`54000` for first progress) and logs a one-time
warning instead of rejecting requests.

Delegated child agents inherit a budget only when its window is shorter than
the child stream watchdog (`45000`). A longer budget leaves that child on the
framework default. See
[Configuration](./configuration.md#model-stream-progress-budgets) for every
related variable.

## Keep inference authority separate

Signed runtime invocations may carry an optional inference credential in the
`x-veryfront-inference-token` header, beside the broader
`credentials.authToken` in the body. The inference credential is bound to the
exact run and agent and is intended only for attributed Veryfront Cloud model
requests. It is size-bounded to 16 KB and uses visible ASCII token characters.
The runtime removes the header before project code runs. It refuses an
invocation whose body carries `credentials.inferenceAuthToken` or
`credentials.sourceAuthToken`.

Treat this as trusted-host authority. Do not copy it into project context,
tools, logs, durable request payloads, or a general API client. Framework-managed
agent services bind it only after the signed invocation and run-event credential
have been verified, bypass project model overrides for Veryfront Cloud models,
and send it only to an HTTPS (or loopback development) gateway. Custom runtime
adapters should follow the same boundary: use `authToken` for project and
control-plane operations, and expose the inference credential only to the model
subprocess's Veryfront Cloud gateway configuration.

## Use lower-level helpers

Use `startNodeVeryfrontCloudAgentService()` for the standard service shape.
Use lower-level helpers only when the service needs a custom server adapter,
custom execution preparation, or custom infrastructure.

| Helper                                             | Use                                                                                  |
| -------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `defineAgentService()`                             | Normalize one or more agents into a service registry contract.                       |
| `startNodeAgentService()`                          | Start a Node service around a request-native runtime.                                |
| `prepareVeryfrontCloudAgentServiceChatExecution()` | Prepare Veryfront Cloud chat execution with model, steering, and durable-run wiring. |
| `createAgentServiceProjectSteering()`              | Bind markdown agent definitions to project steering and skill refresh.               |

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
   } from "veryfront/agent";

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

## Verify it worked

Start the service entrypoint and call the run route directly. The default
port is `3001`; override with `PORT` if needed.

```bash
node service.ts &
curl -N http://localhost:3001/api/runs \
  -H "Content-Type: application/json" \
  -d '{"agentId":"support","messages":[{"id":"1","role":"user","parts":[{"type":"text","text":"ping"}]}]}'
```

A working service streams AG-UI events back. If Veryfront Cloud registration
is enabled, the service should also appear in the cloud dashboard's agent
service list after the first heartbeat
(`VERYFRONT_AGENT_SERVICE_HEARTBEAT_INTERVAL_MS`).
