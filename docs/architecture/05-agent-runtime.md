# Agent runtime

This page describes the agent execution boundary: agent definitions, message
preparation, tool inventory, streamed model execution, hosted run state, child
runs, and the AI primitives (tools, prompts, resources, skills) that agents
consume. It does not cover provider request transport, AG-UI browser encoding,
MCP JSON-RPC dispatch, or workflow DAG execution.

## Responsibility

The agent runtime turns an agent definition, messages, tools, project context,
and runtime options into streamed model execution. The hosted runtime extends
that execution into Veryfront-hosted conversation flows with durable run state
and child-run tools. Tool, prompt, resource, and skill code define the reusable
primitives the runtime executes and exposes.

Primary source areas:

- [`src/agent/runtime/`](../../src/agent/runtime/)
- [`src/agent/factory.ts`](../../src/agent/factory.ts)
- [`src/agent/types.ts`](../../src/agent/types.ts)
- [`src/agent/hosted/`](../../src/agent/hosted/)
- [`src/agent/conversation/`](../../src/agent/conversation/)
- [`src/agent/child-run/`](../../src/agent/child-run/)
- [`src/agent/project/`](../../src/agent/project/)
- [`src/agent/artifacts/`](../../src/agent/artifacts/)
- [`src/tool/`](../../src/tool/)
- [`src/prompt/`](../../src/prompt/)
- [`src/resource/`](../../src/resource/)
- [`src/skill/`](../../src/skill/)

## Runtime flow

```mermaid
sequenceDiagram
  participant Handler as Route or service handler
  participant Runtime as Agent runtime
  participant Tools as Tool inventory
  participant Provider as Provider runtime
  participant Stream as Stream encoder

  Handler->>Runtime: Agent definition, messages, context, options
  Runtime->>Tools: Resolve tools, skills, prompts, resources
  Tools-->>Runtime: Normalized inventory
  Runtime->>Provider: Provider-neutral request
  Provider-->>Runtime: Provider stream events
  Runtime->>Stream: Text, tool, data, and final chunks
  Stream-->>Handler: Response stream
```

1. Agent definitions declare instructions, model preferences, tools, and runtime
   behavior.
2. Runtime preparation normalizes messages, project files, skills, tool
   inventory, and provider options.
3. Provider compatibility logic converts tools and messages into the selected
   provider transport shape.
4. Streaming handlers emit text, tool events, data stream chunks, and final
   response state.
5. Runtime errors are converted to Veryfront error shapes before reaching public
   handlers.

## Model access in isolated API routes

When an isolated API route calls `generate()` or `stream()` on an agent, the
agent loop and its project tools run in the worker. This applies whether the
route creates the agent or imports it from `agents/`.

For Veryfront Cloud models, the worker asks the host to resolve the model and
make the provider calls in the project's request context. The host keeps the
platform credentials. It returns the result to the worker or, for a stream,
delivers one frame each time the worker asks for more. The host closes any
remaining model streams when the request ends.

Model resolution stays in the worker for `local/` models and agents with a
`resolveModelTransport` hook. The worker also contacts a provider directly
when it can use the project's own key or registered runtime.

## Message schema compatibility

Agent message parts use the canonical tool-call shape with a `tool-` prefixed
`type` and either `args` or `input`. The schema also accepts the legacy inline
shape `{ type: "tool-call", toolCallId, toolName, args }` for stored messages
and older runtime clients.

That legacy branch is compatibility-retained. Do not remove it as part of a
decomposition refactor. Removal requires a planned breaking release, migration
guidance for saved messages, and regression coverage that proves old stored
messages are either backfilled or rejected through an explicit migration path.
The code-level policy lives in
`AGENT_SCHEMA_LEGACY_TOOL_CALL_PART_POLICY` next to `getMessagePartSchema()`.

## Hosted runs

Hosted agent run code adapts agent runtime execution to Veryfront-hosted
conversation flows, project steering, child-run tools, durable mirrors,
terminal state, and cloud runtime services.

1. Hosted request parsing validates incoming chat, AG-UI, or runtime invocation
   input.
2. Runtime preparation resolves project steering, remote tool sources, MCP
   server configs, and cloud runtime instructions.
3. Hosted stream execution mirrors chunks into durable conversation state.
4. Child-run helpers create fork tools, invoke child agents, summarize results,
   and persist execution snapshots.
5. Lifecycle helpers finalize messages, terminal state, and trace attributes.

Hosted state is separate from provider-neutral agent runtime streaming.
Child-run tools are a hosted runtime feature, not a workflow DAG primitive.

## AI primitives

Tool, prompt, and resource code define reusable AI primitives, validate their
schemas, register project-scoped definitions, and adapt definitions for agent
and MCP runtime use.

```mermaid
flowchart TD
  project[Project primitive files] --> discovery[Discovery and module loading]
  discovery --> factory[Factory helpers]
  factory --> schema[Schema normalization and validation]
  schema --> registry[Project-scoped registries]

  registry --> agent[Agent runtime inventory]
  registry --> mcp[MCP runtime surface]
  remote[Remote tool sources] --> agent
  agent --> execute[Tool execution]
  mcp --> load[Prompt or resource loading]
```

1. Discovery imports project files and identifies tool, prompt, and resource
   exports.
2. Factory helpers normalize ids, schemas, execution functions, generated
   content, and resource loaders.
3. Registry facades store project-scoped primitives for runtime lookup.
4. The agent runtime consumes tool definitions and executes selected tools.
5. The MCP runtime can expose tools, prompts, and resources through protocol
   handlers; see [MCP runtime](./10-mcp-runtime.md).
6. Remote tool sources materialize project-scoped or MCP-backed tools without
   global registration.

## Skills

Skill code turns `SKILL.md` directories into agent-usable instruction packs
with metadata validation, optional reference files, and optional executable
scripts. A skill never widens or narrows the tools a run can call.

```mermaid
flowchart TD
  skillDir[Skill directory] --> parse[Parse SKILL.md frontmatter and content]
  parse --> validate[Validate metadata]
  validate --> registry[Register skill]
  registry --> manifest[Build skill manifest prompt]
  manifest --> agent[Agent runtime]
  agent --> load[veryfront__load_skill]
  load --> active[Active skill context]
  active --> reference[veryfront__load_skill_reference]
  active --> script[veryfront__execute_skill_script]
  active --> gate[Gate skill reference and script tools]
  reference --> safety[Path safety checks]
  script --> executor[Local or cloud script executor]
```

1. Skill discovery reads `SKILL.md`, parses frontmatter, and validates metadata.
2. Registry helpers store project-scoped skills for lookup.
3. Prompt augmentation summarizes available skills for agent planning.
4. Built-in skill tools load instructions, read reference files, and execute
   scripts.
5. Skill tool availability gates `veryfront__load_skill_reference` and
   `veryfront__execute_skill_script` on the files the active skill advertises.
6. Path-safety helpers reject traversal and symlink escapes before reading
   skill files.
7. Script execution selects local subprocess execution or cloud sandbox
   execution based on runtime credentials.

Skills provide instruction packs. They are not workflows,
runs, or local tool definitions. Skills are configured through project
discovery and `agent({ skills })`; parser, registry, and tool helpers are
available from the public `veryfront/skill` package subpath.

## Boundaries

- Provider and model resolution belong in
  [provider runtime](./07-provider-runtime.md).
- Browser AG-UI encoding belongs in [AG-UI transport](./06-ag-ui-transport.md).
- Control-plane transport routing belongs in
  [control-plane channels](./11-control-plane-channels.md).
- MCP transport and protocol response shapes belong in
  [MCP runtime](./10-mcp-runtime.md).
- Workflow DAG execution belongs in [workflow runtime](./08-workflow-runtime.md).
- Sandbox session and shell-tool execution belong in
  [sandbox runtime](./17-sandbox-runtime.md).
- Skill discovery paths are part of
  [discovery and registries](./16-discovery-and-registries.md).

## Change checks

- Keep tool inventory construction separate from provider transport adapters.
- Keep streamed runtime chunks separate from durable hosted run state.
- Treat provider body-read transport failures as non-fatal only after hosted
  finalization has durable assistant output; empty output and semantic provider
  errors remain terminal failures.
- Add focused tests next to [`src/agent/runtime/`](../../src/agent/runtime/) when
  changing message normalization, tool conversion, streaming, or provider
  compatibility.
- Add tests for durable mirror behavior when changing run event normalization.
- Keep child-run result snapshots stable when changing child fork execution.
- Redact project and user data in hosted logs and thrown errors.
- Add factory and registry tests when changing primitive shape, id generation,
  schema normalization, or project scoping.
- Add executor tests when changing tool context, errors, result markers, or
  tracing.
- Add remote-source tests when changing remote tool filtering, materialization,
  or project id hydration.
- Add prompt and resource tests when changing interpolation, loader behavior,
  params validation, or registry lookup.
- Add skill parser tests when changing frontmatter shape, validation, defaults,
  or metadata limits.
- Add skill tool availability tests when changing which skill infrastructure
  tools a loaded skill exposes.
- Add path-safety tests when changing reference, asset, or script file access.
- Add skill executor tests when changing local execution, cloud execution,
  timeout handling, or environment forwarding.

## Related guides

- [Agents](../guides/agents.md)
- [Tools](../guides/tools.md)
- [Skills](../guides/skills.md)
- [Multi-agent](../guides/multi-agent.md)
- [Memory and streaming](../guides/memory-and-streaming.md)

## Related reference

- [`veryfront/agent`](../api-reference/veryfront/agent.md)
- [`veryfront/agent/tooling`](../api-reference/veryfront/agent.md)
- [`veryfront/agent/hosted-lifecycle`](../api-reference/veryfront/agent.md)
- [`veryfront/agent/conversation-control-plane`](../api-reference/veryfront/agent.md)
- [`veryfront/agent/runtime/ag-ui`](../api-reference/veryfront/agent.md)
- [`veryfront/tool`](../api-reference/veryfront/tool.md)
- [`veryfront/prompt`](../api-reference/veryfront/prompt.md)
- [`veryfront/resource`](../api-reference/veryfront/resource.md)

## Stream Lifecycle ownership

The active runtime path is `Provider Adapter -> Stream Lifecycle -> Live
Adapter`. `processStream()` in `src/agent/runtime/chat-stream-handler.ts` is a
compatibility Adapter over `runStreamLifecycle()`
(`src/agent/streaming/lifecycle/runner.ts`); the rollout mode
(`VF_STREAM_LIFECYCLE_MODE`: `legacy | shadow | active`, default `legacy`)
selects the legacy reader, a read-only shadow comparison, or the lifecycle
runner. Setting the mode back to `legacy` restores the compatibility reader as
the rollout rollback path without a provider redeploy.

Provider idle time accrues only while one provider read is pending: the
first-progress, semantic-idle, tool-input-idle, and commit-grace budgets pause
while a part is being reduced or while the consumer holds a yielded frame, and
resume with their remaining duration. The absolute stream-attempt limit and
external cancellation never pause and can settle the Stream Outcome while the
consumer holds a frame. Tool-input status cadence is synthesized by the
lifecycle phase scheduler; status telemetry cannot satisfy a provider read or
extend any semantic deadline.

Through Gate 4, hosted durable and AG-UI production still consume
compatibility UI chunks. The version 2 projection Adapters exist and are
tested but have no production caller until the Phase 5 Stream Delivery design
adds a mixed lifecycle/runtime object channel and backend idempotency.

Control-plane checkpoint consumers import `AgentPauseCheckpoint`,
`getAgentPauseCheckpointSchema` and `parseAgentPauseCheckpoint` from
`veryfront/internal/agent/pause-checkpoint`. Configure the schema validator before parsing,
as with the other Veryfront schemas. This entrypoint exposes the native
continuation parser and type; private host pause capabilities stay in the runtime.

### Managed recovery host configuration

Set these variables on the trusted runtime host before the process starts. The
runtime captures them before it loads project environment files or project code.
Project settings cannot enable recovery or replace the source identity.

| Variable                                           | Value                                                                                                                  |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `VERYFRONT_MANAGED_RECOVERY_ENABLED`               | `true` enables the recovery factory. Omit it or use `false` to disable it. Other values fail configuration validation. |
| `VERYFRONT_MANAGED_RECOVERY_DIRECTORY`             | Absolute path to an existing durable directory. The directory must not be a symbolic link.                             |
| `VERYFRONT_MANAGED_RECOVERY_SOURCE_PROJECT_ID`     | UUID of the project that owns the immutable source.                                                                    |
| `VERYFRONT_MANAGED_RECOVERY_SOURCE_ENVIRONMENT_ID` | UUID of its environment.                                                                                               |
| `VERYFRONT_MANAGED_RECOVERY_SOURCE_RELEASE_ID`     | UUID of its immutable release.                                                                                         |

When you enable recovery, configure all five variables. If any directory or source
binding variable is present, the runtime validates the complete source binding and
absolute directory path even when recovery is disabled. With recovery enabled, it
also checks that the directory exists and is a directory rather than a symbolic
link. Mount storage that survives replacement of the runtime process. An
in-memory or disposable directory cannot preserve checkpoints after host loss.

The transport selects the captured `VERYFRONT_API_BASE_URL`, then
`VERYFRONT_API_URL`, then `https://api.veryfront.com`. Set the staging API origin
explicitly on staging hosts. Restart the runtime process after changing host boot
configuration.

These settings configure storage and source identity. Execution still requires a
valid signed admission and current generation ownership. The control plane must
verify ownership before it accepts events or effects from a replacement owner.

### Hosted docs origin

Hosted agent instructions can name the Veryfront docs with the exact token
`{{veryfront_docs_origin}}`, for example
`{{veryfront_docs_origin}}/docs/code/llms.txt`. The hosted runtime replaces the
token when it builds the system messages, on the agent service and in the
executor. It does not change project agent files or other text.

Set `VERYFRONT_DOCS_ORIGIN` on the runtime host to choose the origin. The runtime
captures it at boot, like the variables above. Use a bare `https` origin with no
path, query or trailing slash, such as `https://veryfront.org`. Any other value
stops the service at startup. When the variable is unset, the token renders as
`https://veryfront.com`.

### Recovery snapshot consumer contract

Use `parseManagedRecoverySnapshotV1` from
`veryfront/internal/runtime/managed-recovery-snapshot` after configuring the schema
validator. Its input is untrusted snapshot data; its output is a validated
version-one release recovery snapshot. Invalid version, source or run bindings,
acknowledgement cursors, replay state, tool receipts, or inconsistent continuation
state fail validation. Do not treat successful parsing as an ownership grant. The control plane must
separately verify current generation ownership and derive acknowledgement cursors
from its committed rows.

For sealed execution-source recovery, use `parseNativeRecoverySnapshotV2` and
`NativeRecoverySnapshotV2` from `veryfront/internal/runtime/native-recovery-snapshot`.
Version two retains the sealed execution snapshot identity and the originating
physical installation binding. It uses the same continuation validation as
version one. It does not convert an execution snapshot into a release identity.
The runtime separately joins the original signed admission, protected boot
projections and a current paired API ownership observation before using the
snapshot. Parsing snapshot data alone cannot establish that custody.

Pin an SDK release that exports the required entrypoint in every consuming service.
Qualify the API consumer and runtime host together before enabling recovery on
staging. Staging acceptance must prove automatic lease replacement, rejection of
obsolete owners, cancellation that stops effects, and pause/resume without
repeating an acknowledged effect. Local crash-restore tests do not replace these
staging checks.
