---
title: "Agents"
description: "Create an AI agent with a system prompt, tools, and memory."
order: 120
---

An agent is a file in `agents/` that exports a system prompt, optional tools,
optional memory, and optional skills. The runtime auto-discovers it on startup
and exposes it via `getAgent(id)` or a route created with `createAgUiHandler()`.

Omit `model` to use the default for your configured inference path. With
`VERYFRONT_API_KEY` and project context, the default uses Veryfront Cloud.

## Prerequisites

- A Veryfront project running locally (see
  [Create project](../getting-started/create-project.md)).
- A provider configured for inference (see [Providers](./providers.md)).
- The `agents/` directory exists. If you customised `ai.agents.discovery.paths`
  in [Configuration](./configuration.md), use that directory instead.

## Define an agent

Create a file in `agents/`:

```ts
// agents/assistant.ts
import { agent } from "veryfront/agent";

export default agent({
  id: "assistant",
  system: "You are a helpful assistant. Answer concisely.",
});
```

The `id` is how you reference the agent later with `getAgent("assistant")`.

You can also define an agent with markdown when the agent only needs persona,
model, and step configuration:

```md
---
name: Support
description: Helps users with support questions
model: openai/gpt-5.4
max-steps: 6
---

You are a support assistant. Answer clearly and ask for missing details before
acting.
```

The YAML frontmatter configures the agent. The Markdown body after it holds the
agent's instructions, which become its system prompt.

The file path provides the agent id. For example, `agents/support.md` registers
`support` and can be invoked through the same project runtime and control-plane
surfaces as `agents/support.ts`.

Set `max-step-output-tokens` in a Markdown agent or `maxStepOutputTokens` in a
TypeScript agent to cap the output of each model call. The cap includes any
thinking tokens the provider adds to the request. Set it above that thinking
budget to leave room for the answer. A caller can request a smaller limit. Omit
the setting to use the usual model and provider limits.

With this setting, the runtime also bounds streamed arguments for local tools
across a step. The byte limit is four times the configured token limit. For
example, a limit of 16,384 tokens allows just under 64 KiB of streamed tool
input. This byte limit protects memory and does not change token accounting.
When the arguments reach the limit, the model gets a tool error and can split
the work across smaller calls if steps remain. The runtime never executes the
partial input. If stopping early would leave a provider action unconfirmed,
the runtime stops the run to avoid repeating that action.

With a cap, chat streams report `data-veryfront.tool_input_activity` while the
model writes local tool arguments. The `active` flag turns on with the first
nonempty fragment and off when the batch ends. It includes no tool name, call
ID or arguments. Conversation runs carry the flag in a `RUNTIME_EVENT_RECORDED`
event with runtime `veryfront` and kind `tool_input_activity`. Clear the
indicator when the run ends or the stream disconnects. Cancellation can
stop delivery before the final flag arrives.

When `invoke_agent` reads a saved child agent through the API, it can read this
limit from Markdown. It cannot evaluate TypeScript source. Use Markdown if the
hosted service does not load the child agent locally.

### Account publication and sub-agents

Use the account publication API to publish or withdraw an agent. A published
agent follows the deployed production release. Deploying a release never
publishes an agent or withdraws its publication. Sharing sets who can use it.

Existing definitions with a `visibility` field still load. The field is ignored
and is no longer in the types, so remove it.

Set `listed: false` for a sub-agent. You can call it as a delegate. You cannot
publish or share it. `GET /api/agents` and the chat agent picker leave it out.
The default is `true`.

```md
---
name: Case Ingest
listed: false
---
```

## Per-agent skills and tools

A markdown agent can own its skills and tools by using a directory instead of a
single file. Put the agent definition in `AGENT.md` and colocate its
capabilities beside it:

```
agents/
  researcher/
    AGENT.md            # the agent definition (frontmatter + instructions)
    SKILL.md            # the agent's own skill, loaded as veryfront__load_skill("researcher")
    skills/
      cite/SKILL.md     # an extra skill, loaded as veryfront__load_skill("researcher--cite")
    tools/
      fetch-paper.ts    # a colocated tool, registered as "researcher--fetch-paper"
```

The directory name is the agent id. The flat `agents/{id}.md` form still works
for agents that do not own skills or tools, and both layouts can coexist.

Colocated capabilities are registered with owner metadata and namespaced
`{agentId}--{name}`. Ownership controls visibility everywhere: an agent only
ever sees unowned (project-global) capabilities plus its own - never another
agent's. This one rule applies to `skills:` and `tools:` for every agent kind
(TypeScript, flat markdown, and directory markdown):

```md
---
name: Researcher
model: anthropic/claude-sonnet-4-6
skills: true # all skills visible to this agent (global + own)
tools: [fetch-paper] # own short names resolve first, then global tool ids
---

Research the question and cite every claim.
```

- Omit `skills` or use `skills: true` to advertise and authorize every skill
  visible to the agent. Use `skills: []` to advertise none and to authorize no
  project or configured skill for `veryfront__load_skill`.
- The difference between omitting `skills` and `skills: true` shows only when a
  project has no skills at all. An agent that omitted it gets no skill tools,
  because there is nothing for them to load. `skills: true` is a declaration,
  so the tools stay whatever the registry holds.
- `tools: true` - every currently scoped tool is authorized, while non-bootstrap
  schemas are deferred behind `veryfront__tool_search` until the agent searches for them.
- `tools: false` - deny all Veryfront-callable tools, including skill, knowledge,
  delegation, integration, and request-supplied tools. Explicit `providerTools`
  remain separate provider-native capabilities.
- `skills: [..]` / `tools: [..]` - each entry resolves as the agent's own
  short name first, then as a global id. A colocated short name that shadows a
  global id is reported at discovery so the reference stays unambiguous.
- Use `denied-tools: [..]` in Markdown agent frontmatter to preserve explicit
  tool denials. `deniedTools` is also accepted for serialized definitions. Do
  not combine either form with `tools: true`: the serialized runtime cannot
  represent "all except", so it fails closed and disables every project tool.
  Client tools that a run request supplies still reach the model unless the
  agent denies them by name. List the allowed tools explicitly when you also
  need denials.
- Duplicate agent ids (flat file + directory) and agent ids whose sanitized
  namespaces collide are reported as discovery errors.
  The same catalog metadata is used by local and hosted runtime paths. Hosted
  skill loading uses the catalog `sourcePath`, not a path reconstructed from the
  namespaced id, so `veryfront__load_skill("researcher--cite")` resolves to the actual
  colocated `SKILL.md`.

## Add tools

Agents call tools to take actions or fetch data. Reference tools by name: the
framework resolves them from the `tools/` directory:

```ts
// agents/assistant.ts
import { agent } from "veryfront/agent";

export default agent({
  id: "assistant",
  system: "You are a weather assistant.",
  temperature: 0,
  tools: { getWeather: true },
  maxSteps: 5,
});
```

`temperature` controls model sampling and defaults to `0`. It does not guarantee
repeatable output. Runtime provider capabilities may omit or normalize the value
for models that reject generic sampling parameters or require mode-specific
values.

`maxSteps` limits how many tool-call iterations the agent can perform per
request. When `maxSteps` is greater than 1, the last step may call no tool: the
model answers from the tool results it already has, so a run that keeps calling
tools still ends with an answer. With `maxSteps: 1` the only step keeps its
tools. Forks and child agents follow the same rule for the last step of their
own budget (`maxSteps` plus any continuation steps). A continuation step the host
asks for keeps its tools even at the end of that budget; if it calls a tool, the
fork ends on that call without a final answer. See [Tools](./tools.md) for how to
define `getWeather`.

Set `parallelToolCalls: false` to request one tool call at a time from providers
that support this control. Markdown agents accept `parallel-tool-calls: false`
or `parallelToolCalls: false` in frontmatter. Omit the option to preserve the
provider's default. This setting controls tool-call batching; it does not force
the model to call a tool or change which tools it may use.

File-read results from the immediately preceding user turn retain their content
and version metadata so follow-up edits can use the file evidence. Older reads
and large non-file results are compacted normally. Under context pressure, the
existing best-effort token budget can still summarize the preceding turn.

If a provider stops without producing assistant text or a new tool call after
a completed tool, the runtime uses one remaining step to ask it to continue
from the existing tool results. It preserves those results rather than
rerunning the prior step. A second empty response, or an empty response with no
remaining step, fails the run with `EMPTY_RESPONSE` instead of completing with
an empty answer.

## Load broad tool catalogs progressively

The `tools` selector controls both authorization and initial schema exposure:

- Omit `tools` to expose no project tools.
- Set `tools: false` to deny all Veryfront-callable tools, including framework
  helpers and tools supplied by a run request.
- Use an explicit map to expose only those selected schemas immediately.
- Use `tools: true` to authorize every tool in the current scope while initially
  exposing only bootstrap tools and `veryfront__tool_search`.

Use `query` to load matching authorized tools for the next model step. Use
`search` to preview matches without loading any new tools.

Set `toolLoading: "deferred"` to use the same lookup flow with an explicit tool
map. Authorization stays limited to the selected tools; lookup cannot enable a
denied tool. Set `toolLoading: "eager"` to load schemas upfront. Omission preserves
the existing defaults above.

Set `toolLoading: "proxy"` to keep discovered function schemas on the server.
The model receives startup tools, `veryfront__tool_search`, and
`veryfront__tool_call`. Search returns compact signatures. Call a discovered tool
with `{ name, input }` through `veryfront__tool_call`; discovery does not append
its schema to later model requests. The target still requires current authorization,
full input validation and its existing approval rules. Undiscovered tools cannot be
called. Discovery receipts persist across conversation runs. When a run restores
them, the model sees up to ten recently discovered functions with their current
compact signatures when available. It can call them without another search.
Only functions still authorized and loaded appear in this reminder. The limit
applies to the reminder alone. Provider-native tools remain direct calls because
the server cannot execute them.
Proxy calls retain public arguments in conversation history and hide only the
target's declared sensitive arguments. Local tool parsers apply defaults and
transforms once, when the target executes.
Framework form, skill-loader and agent-delegation controls also retain their direct call identity, including tools created by `agentAsTool` and lazy agent delegates.
These direct schemas can still change after discovery. This mode requires at least two provider tool slots.
Proxy discovery offers signatures instead of a full-schema inspection step. A tool
with a dynamic or oversized contract can still execute valid input, but its compact
signature may be unavailable. Full target validation still applies. Choose
`deferred` or `eager` when the model needs complete schema guidance for such tools.

With `tools: true`, standalone agents receive the group map for deferred tools
when `veryfront__tool_search` is available. The map updates after each search.

In hosted chats, the startup inventory also lists each deferred tool with its
description when you defer up to 20 tools. For larger catalogs, it reserves
up to 20 individual summaries for tools whose namespace or resource query is
missing from the map. Use `veryfront__tool_search` to find authorized tools
omitted from the inventory.

The startup inventory lists connected-app namespace groups such as `outlook__` and
platform resource groups such as `veryfront__identity-access__users__`, using the catalog's
discovery domain and resource. A shared subgroup label such as `Project members`
helps you find the right resource. Copy the listed prefix exactly as `query` to
`veryfront__tool_search` to load up to ten authorized group members. A `remaining`
count reports members still deferred; repeat the group query on the next model
step to load the next batch. Tools without resource metadata keep their namespace
group. The platform registers `gmail__upload_attachment` and
`outlook__upload_attachment` even without a connection. If one of these helpers
has no other authorized tool for its app, either callable or deferred, the map
omits that group. A callable provider sibling keeps the helper discoverable. You can still
look up the helper by name and check the connection with
`veryfront__search_integrations` when available. Group discovery never changes
tool authorization.

With more than 20 platform resources, the map uses short queries. For example,
`@identity-access/users (2, Project members)` lists two tools. Pass
`@identity-access/users` as `query`. The full `veryfront__identity-access__users__`
query still works, even if the map changes between turns. If you omit the
leading `@`, search accepts the path when it matches an authorized platform
group or range. An exact tool name takes precedence over a bare path.

For a listing, look for a `list only` name beside the group. For example,
pass `veryfront__list_evals` as `query` to load just the listing tool. The
map shows this shortcut when the exact resource listing is deferred alongside
other tools and space remains after listing the groups.

When a group lookup misses, `query` and `search` can return a `suggestedGroup`.
For example, `veryfront__identity-access__usres__` can suggest
`veryfront__identity-access__users__`. The hint requires a single typo with
one possible correction among authorized groups. A miss loads nothing.
Pass the suggested group as `query` to load its tools. Range endpoints and
exact tool names stay literal.

For platform resources with ten or more deferred tools, look for a range
after the resource prefix, such as
`veryfront__projects__files__#veryfront__get_file..veryfront__list_files`.
The short form is `@projects/files#get_file..list_files`. Ranges with a local
tool at either end keep the full form. Copy the entire query to load up to
nine deferred tools in that resource.
The endpoints are inclusive and case-sensitive. If the inventory omits a
range, use the whole resource prefix. The model's schema limit still applies.

When an app has ten or more deferred tools, the inventory also lists smaller
queries such as `outlook__#calendar`. Each covers up to nine deferred tools.
The runtime groups names by their last word and splits large groups into
alphabetical ranges. Copy the entire listed query, including any range, to
load that group. Use the app namespace if the inventory omits a group. The
model's schema limit still applies.

Tool schema compatibility follows the model backend as well as its wire protocol. Veryfront Cloud
Mistral models retain root `oneOf` tool schemas, including each variant's required fields and
`additionalProperties` constraints. Native OpenAI models retain their root schema restrictions.

### Expose a startup tool set

To expose a small startup set while leaving the rest of the catalog deferred,
set `eagerTools` to up to 16 exact executable tool names. The selection does
not grant access or replace the trusted skill loader. The runtime rejects names
outside the authorized catalog, `veryfront__tool_search`, and selections that exceed the
model's schema limit. Per-step skill and execution restrictions still apply, so
a startup tool removed by those restrictions is unavailable on that step. Other
authorized tools remain discoverable. Omit `eagerTools` to keep the default
startup set.

In a deferred catalog, the model gets compact definitions for supported Veryfront
startup tools that work with files, agents, runs, members, uploads, knowledge and
integrations. These definitions omit deprecated aliases. Use `file_path` for
`veryfront__get_file` and `veryfront__update_file`, and `path` for
`veryfront__create_file`. The runtime keeps the full catalog for schema lookup and
execution. Project tools and tools loaded through search keep their original definitions.

```ts
import { agent } from "veryfront/agent";
import { tool } from "veryfront/tool";

const readMarker = tool({
  id: "read_marker",
  description: "Read the current marker",
  inputSchema: { type: "object", properties: {} },
  execute: () => ({ marker: "ready" }),
});

export default agent({
  system: "Use recorded tool results to answer questions.",
  tools: { read_marker: readMarker },
  toolLoading: "deferred",
  eagerTools: ["read_marker"],
});
```

In Markdown agent definitions, use `eager-tools` with the same list. In
eager mode, all selected tools are already exposed; the startup selection does
not make that mode deferred.

### Expose optional startup schemas

Use `optionalEagerTools` for capabilities that may be absent from a run's
final authorized catalog. Unlike required `eagerTools`, missing or denied
optional tools are skipped, so a read-only run can start without a write tool.
Authorized optional schemas are exposed initially when the model's tool limit
has room; required `eagerTools` schemas and discovery capacity take precedence.
This setting never grants access. Per-step restrictions still apply.

In Veryfront Cloud, use the canonical names of the platform tools. This
example requires project read access and loads the file creation schema
only when the run can create files.

```ts
import { agent } from "veryfront/agent";

export default agent({
  system: "Use the available project tools.",
  tools: true,
  eagerTools: ["veryfront__get_project"],
  optionalEagerTools: ["veryfront__create_file"],
});
```

Each list accepts up to 16 exact executable names. In Markdown, use
`optional-eager-tools`. Both startup selections apply to root runs;
hosted child runs do not inherit them.

### Choose startup tools by chat level

If you run a hosted chat service, set `hostToolPolicy.optionalEagerToolsByScope`
in the service options. Use `account` for chats without a current project and
`project` for chats with one. Each list accepts up to 16 exact tool names.
For example, put the account roster in `account` and the file list in `project`.
Keep tools you need in both chats in the agent's `optionalEagerTools`.

The service checks both lists at startup. Use only `account` and `project`
as keys. Hosted child runs do not inherit the parent chat's selection.

Set `hostToolPolicy.broadToolLoading` to `"proxy"` to keep deferred schemas
on the server for broad chats. The default is `"deferred"`. An agent's
explicit `toolLoading` takes precedence. A request with an explicit tool
list still loads its tools eagerly unless the agent sets a loading mode.

The runtime selects the list for deferred and proxy chats with `tools: true`
and no explicit tool list. It adds authorized tools after the shared startup
tools and knowledge search, subject to the model's tool limit. A missing list
adds no tools. The selection preserves the service and run permissions.

### Child transcripts in chat

`veryfront__invoke_agent` forwards child text and tool activity through the parent
chat stream. The child card updates while the child runs and retains its visible
transcript after completion. This uses the same event format with or without a
Veryfront Cloud connection. Standalone execution requires model credentials;
Cloud run history is optional. Reload replay depends on the application's chat
storage.

When the Veryfront Agent calls a saved agent that uses a tool from the same
project's `tools/` directory, the project runtime runs the child on the selected
branch. The parent receives the child run ID, lifecycle updates and final result.
The project runtime owns the child transcript. A retry of the same invocation
recovers the original run, even if the agent or its tools have since changed.
If cancellation is unconfirmed, check that run before starting another one.

Omit the `temperature` override for these calls. If a tool is missing, check its
ID and source on that branch before changing the saved agent.

### Bound large tool results

Set `toolResultContext: true` to keep oversized results out of later model calls.
The default inline limit is 16 KiB. Larger results become a run-scoped reference
with a 4 KiB preview; the framework supplies `veryfront__get_tool_result` for reads of up to
16 KiB per section. The result identifies its total size and next cursor.

```ts
import { agent } from "veryfront/agent";

export default agent({
  system: "Use tools to answer the user's questions.",
  toolResultContext: {
    maxInlineBytes: 8192,
    previewBytes: 2048,
    maxSectionBytes: 8192,
    maxStoredResults: 256,
  },
});
```

Persisted messages, result events, and callbacks retain the original data. Small
results remain inline. Skill instructions, schema lookup results, and retrieved
sections remain visible rather than being wrapped in another reference.

Delegated child results use the accepted child output in model context. Original messages and events remain available in run history.

Result references limit inline payloads, not child generation or the total
conversation size; reading every section can still grow model context.
When storage is full, later oversized results become bounded preview-only
payloads with `complete: false`, no reference, and
`retrievalUnavailable.reason: "capacity_exceeded"`. Existing references remain
readable, and raw run history and events retain the original results. Storage
has hard limits of 16 MiB per serialized result and 64 MiB per run. Byte options
are limited to 1 MiB and the result count to 1,024.
Omission or `false` preserves inline results. Per-call replacement tools opt out
of this framework behavior.

```ts
const assistant = agent({
  name: "release-assistant",
  model,
  system: "Use the release tools to answer project release questions.",
  tools: true,
});
```

The framework `veryfront__tool_search` fallback is provider-neutral. It searches the
authorized `tools` catalog and configured `providerTools` that the selected
model supports. Provider-native entries contain only a name and description
until a search loads them. The runtime attaches the provider's native schema on
the next model step.

Search ranks an exact tool name first, then an exact action after a namespace.
For example, `get run` ranks `veryfront__get_run` ahead of
`veryfront__get_run_event`. Use `search` to preview up to ten matches without
loading tools. If more names match, `remaining` counts the additional distinct
names. Narrow the phrase or browse `inventory` to find other tools.
Use `query` to load up to five phrase matches or ten group members.
The `search`, `query` and `names` modes include a compact signature when the runtime can summarize
the inputs. For example, `(user_id: string, project_reference?: string)`
means you must supply `user_id` and can omit `project_reference`. Use the loaded
tool definition on the next step for the full input constraints.

Loading a schema never authorizes a tool. The runtime rechecks authorization
before execution. It also filters restored loaded-tool state against the
currently authorized catalog.

You can use deferred loading with a direct provider and its API key without
Veryfront Cloud. In hosted runs, loaded tools remain subject to project access and integration policy.

See [Tools](./tools.md#how-agents-use-tools) for the search and execution flow.

## Enable provider tools

Provider tools are executed by the selected model provider. They are not local
tools and they are not MCP tools.

```ts
// agents/researcher.ts
import { agent } from "veryfront/agent";

export default agent({
  id: "researcher",
  // Direct Anthropic model: needs your own ANTHROPIC_API_KEY.
  model: "anthropic/claude-sonnet-4-6",
  system: "Research current information before answering.",
  providerTools: ["web_search"],
});
```

The runtime only enables provider tools that the selected provider/model
supports.

Web search and web fetch are not available on Veryfront-hosted models, because
Veryfront processes hosted inference in the EU only. See
[Web search and web fetch](./tools.md#web-search-and-web-fetch).

## Connect MCP servers

Use `mcpServers` for remote MCP-compatible tool servers. Put visibility policy
on the server that owns the tools. When `tools` is an explicit object, include
the remote MCP tool name in `tools` and authorize it with the server
`toolPolicy`.

Explicitly named tools that are not local are resolved from the Veryfront API
MCP server when `mcpServers` is omitted and the server bootstrap is available.
This lets a project pulled from Studio run locally without repeating transport
configuration. `VERYFRONT_API_URL` selects the API endpoint;
`VERYFRONT_API_KEY` and `VERYFRONT_PROJECT_SLUG` provide server-side identity.
These environment variables do not grant tools by themselves.

```ts
export default agent({
  id: "project-reader",
  system: "Read project files when needed.",
  tools: { get_file: true, list_files: true },
});
```

Only the explicitly named unresolved tools are requested from the remote MCP
catalog. Remote `tools/list` remains authoritative, and browser AG-UI context
cannot replace server identity. Set `mcpServers: []` to opt out. An explicit
`mcpServers` list overrides the default; use `{ kind: "veryfront-api" }` with a
`toolPolicy` when the connection policy should travel with the agent.

```ts
// agents/docs.ts
import { agent } from "veryfront/agent";

export default agent({
  id: "docs",
  system: "Use the docs server when the user asks about internal docs.",
  tools: { search_docs: true },
  mcpServers: [
    {
      id: "docs",
      transport: {
        type: "http",
        url: "https://docs.example.com/mcp",
      },
      auth: {
        type: "bearer",
        token: () => process.env.DOCS_MCP_TOKEN ?? "",
      },
      toolPolicy: {
        allow: ["search_docs"],
        approval: "never",
      },
    },
  ],
});
```

### Require approval for MCP tools

Set `toolPolicy.approval` to make a server's tool calls wait for a person to
approve them: `"always"` gates every tool of the server, and
`{ tools: ["delete_contact"] }` gates only the named tools. The default,
`"never"`, gates nothing. A gating `approval` names its approvers in
`approvalPolicy`; there is no default approver. `deny` and `allow` still decide
first, and listing is unchanged.

```ts
// agents/crm.ts
import { agent } from "veryfront/agent";
import { role } from "veryfront/tool";

export default agent({
  id: "crm",
  system: "Help with customer records.",
  tools: { search_contacts: true, delete_contact: true },
  mcpServers: [{
    id: "crm",
    transport: { type: "http", url: "https://crm.example.com/mcp" },
    toolPolicy: {
      allow: ["search_contacts", "delete_contact"],
      approval: { tools: ["delete_contact"] },
      approvalPolicy: { approvers: [role("admin")] },
    },
  }],
});
```

Markdown agents accept the same `toolPolicy` on `veryfront-api` and
`veryfront-studio` entries in `mcp-servers`. A gated call runs only after a
checker approves it. A host without an approval channel refuses the call, and
the call never reaches the MCP server. See
[Agent service runtime](./agent-service-runtime.md#require-approval-for-mcp-tool-calls)
for `approvalPolicy` and standalone behavior.

### MCP servers registered on the project

A project can register its own or a third-party MCP server in Veryfront. The
Veryfront API stores the server's credentials and serves each of its tools as
`<slug>__<tool>`, where `<slug>` is the slug the server was registered with.
To use such a tool, name it in `tools`. You do not add an `mcpServers` entry:

```ts
export default agent({
  id: "crm",
  system: "Look up contacts in the CRM.",
  tools: { "acme-crm__searchContacts": true },
});
```

Markdown agents list the same name under `tools:`. The tool part keeps the
spelling the server uses, including capital letters and underscores. The
runtime lists and calls these tools through the Veryfront API, in the same way
as integration tools. The model and the runtime never receive the server's
credentials.

The agent needs a connected Veryfront project. In Veryfront Cloud, the run
provides it. To run locally, set `VERYFRONT_API_KEY` or run `veryfront login`,
then link the project with `veryfront link <slug>`. Without credentials, the
agent does not start, and the error names each unresolved tool.

The API decides which tools are available:

- The API serves a tool only when its full name `<slug>__<tool>` has 64
  characters or fewer. The runtime does not resolve a longer name as a tool of
  a registered server.
- A tool that the server's allowed tools leave out, or that the server stopped
  listing, returns the API's reason to the model as a tool error, if the API
  lists other tools of the same server.
- A disabled server lists no tools. A name whose slug is neither an integration
  nor a server that lists tools stops the agent with `Unknown tool reference`.
- A server that is disabled during a run returns the API's reason as a tool
  error.

### MCP servers on a private network

Veryfront blocks requests to hosts that resolve to loopback or private
addresses. An MCP server inside your cluster or VPN is refused before any
request is sent, and the server log reports
`Outbound network egress blocked for host: <hostname>`.

To allow it, set `VERYFRONT_WORKER_ALLOWED_INTERNAL_HOSTS` in the environment
of the process that runs Veryfront. The value is a comma-separated list of
exact DNS hostnames:

```bash
export VERYFRONT_WORKER_ALLOWED_INTERNAL_HOSTS="mcp-gateway.tools.svc.cluster.local"
```

A listed hostname may resolve to a private address for every outbound request
the host makes, on any port. Subdomains and parent domains are not covered, and
IP addresses and `localhost` names are ignored. Only the runtime operator can
set this policy. A project environment cannot grant itself access.

`VERYFRONT_HOST_ALLOWED_INTERNAL_PROVIDER_ORIGINS` does not cover MCP servers.
It applies only to [model and embedding providers](./providers.md#openai-compatible-services).

## Use skills

Skills are reusable instruction packs discovered from your project's `skills/`
directory. Agents with enabled skill access receive the visible skill catalog
and `veryfront__load_skill` automatically. Omitted `skills` uses the visible catalog when
one exists; `skills: false` and `skills: []` remove skill access.

```ts
// agents/assistant.ts
import { agent } from "veryfront/agent";

export default agent({
  id: "assistant",
  system: "You are a support engineer. Use skills when they match the task.",
  tools: {
    Read: true,
    github__list_issues: true,
  },
});
```

Use `skills: ["incident-response", "repo-maintainer"]` to advertise and
authorize only those skills. Use `skills: []` to advertise no skills and to
authorize none for `veryfront__load_skill`. An explicit selector is an authorization
boundary for `veryfront__load_skill`, not just a prompt filter.

Local and project runtimes also expose `veryfront__load_skill_reference` and
`veryfront__execute_skill_script`. Hosted chat reads an advertised reference through
`veryfront__load_skill({ reference: { skillId, file } })` and does not execute skill
scripts directly.

For essential guidance at startup, set `eagerSkills` to a list with one authorized
skill ID. The list accepts at most one skill. The framework loads that skill's root through its trusted skill loader before
the first model call and records the load in the run history. This does not grant
skill or tool permissions, and reference bodies remain deferred. The serialized
root response, including its reference index, must fit within 16 KiB; an
oversized root fails the run instead of being truncated. Keep the root focused on
navigation and process, and put detailed guidance in references. The run fails
before any model call when the agent has no authorized framework skill loader or
the skill is not authorized. Omit `eagerSkills` to start without a preloaded
skill. Use an exact skill ID or the agent's own short name, not a selector pattern.
Hosted children load only the target agent's own configured startup skill.
The parent's startup skill is not inherited. Loading runs once before the child's
first model call; its instructions remain in history across tool steps and
continuations. Hosted preparation retains the original trusted load and its full
root, without loading it again. If that root cannot survive the existing context
budget, preparation fails before inference. A fresh fork authorizes its own load;
serialized history does not grant skill activation. Later steps fail before inference
if that original authenticated result becomes missing, ambiguous or changed. In Markdown agent definitions,
use `eager-skills`.

`bootstrapSkill`, `bootstrapTools` and `optionalBootstrapTools` are the earlier
names for `eagerSkills`, `eagerTools` and `optionalEagerTools`. They are no longer
in the types, but agents that still use them keep loading. The agent fails to load
when a field and its earlier name hold different values.

```ts
import { agent } from "veryfront/agent";

export default agent({
  id: "planner",
  system: "Plan the requested work.",
  skills: ["planning"],
  eagerSkills: ["planning"],
});
```

See [Project structure](./project-structure.md) for `skills/` conventions and
[Configuration](./configuration.md) for discovery paths.

## Skill execution flow

When an agent uses a skill, the flow is:

1. Call `veryfront__load_skill({ load: { skillId } })` to load the skill instructions and policy.
2. Read an advertised reference with `veryfront__load_skill_reference(...)` on local and
   project runtimes, or `veryfront__load_skill({ reference: { skillId, file } })` in hosted
   chat.
3. On local and project runtimes, optionally call
   `veryfront__execute_skill_script(...)` to run scripts from `scripts/`.
4. Continue with normal tool calls. Loading a skill does not change which
   tools the run may call.

A step may batch `veryfront__load_skill` with other tool calls. The runtime runs the calls
in the order the model emitted them. A successful `veryfront__load_skill` changes only
which skill's instructions are loaded and which reference and script files
`veryfront__load_skill_reference` and `veryfront__execute_skill_script` can reach for later calls.
Ordinary tools are unaffected, whether they were emitted before or after
`veryfront__load_skill`, and a failed `veryfront__load_skill` does not block the rest of the batch.

## Skill script execution

Skill scripts run in one of two modes, selected automatically:

- **Local**: Under `veryfront dev`, `veryfront start` and a self-hosted
  `veryfront serve`, when no Veryfront Cloud sandbox credentials are available,
  scripts run as direct subprocesses on that machine. No remote sandbox is needed.
- **Cloud (production)**: When `SANDBOX_AUTH_TOKEN`, `VERYFRONT_API_TOKEN`, or
  request-scoped Veryfront credentials are available, scripts are uploaded to
  and executed inside a remote sandbox session.

## Skill safety model

- `allowed-tools` in `SKILL.md` is **not** enforced. The Agent Skills
  specification defines it as pre-approval metadata (tools an agent may run
  without prompting), not an authorization boundary, so Veryfront records the
  declaration and does not restrict the run. Narrow a run by configuring the
  agent's tools, not by declaring `allowed-tools` in a skill.
- Skill file reads are restricted to the skill root and allowed subdirectories:
  `references/`, `resources/`, `assets/`, and `scripts/`.
- Symlinked paths are rejected for skill file access.
- Script execution timeout defaults to `60000` ms and is capped at `300000` ms.
  Cloud scripts use background sandbox commands above `55000` ms so the
  synchronous API limit does not shorten your configured timeout. Commands are
  canceled at the configured deadline, and the executor closes its sandbox.
  Truncated cloud script output returns output-limit exit code `125`, including
  partial output and an explanatory error.

## Connect to a route

Expose a registered agent through `createAgUiHandler()` when a browser or
external client needs AG-UI streaming.

Use [Create agent](../getting-started/create-agent.md) for the copyable
quick-start route. Use [Chat UI](./chat-ui.md) to pair that route with
`useChat()`.

If a route returns `Agent not found`, ensure the agent file is in `agents/` and
its `id` matches the value passed to `createAgUiHandler()`.

For a route that handles the HTTP response directly, use `agent.respond(request)`.
Pass context verified by the route with `agent.respond(request, { context })`.
Keep system instructions on the agent. Send only user, assistant, and tool
messages over HTTP. If you configure a nonempty `allowedModels` list, use a
listed model for each override or omit the override to use the default.

## Mask personal data in answers

Agents can replace personal data in assistant text with a label. The default
depends on how you read the answer:

- **Complete answers** from `generate()`, and answers an agent returns when
  another agent calls it as a tool, are masked by default.
- **Streamed answers** are not masked by default. This covers `stream()`, AG-UI,
  run events, `onChunk` and the saved conversation.
- **The response passed to `onFinish`** differs from the stream. For an agent
  created with `agent()`, its `text` and structured output are masked by
  default. Its `messages` match the stream.

If a streamed turn delivers no text from the model, for example because a
middleware returned the answer, an agent created with `agent()` streams its
masked `text`.

To mask streamed answers too, set `filterStreamedPII` on the agent:

```ts
import { agent } from "veryfront/agent";

export default agent({
  id: "support",
  system: "Answer support questions.",
  security: { output: { filterStreamedPII: true } },
});
```

A Markdown agent takes the same setting in its frontmatter:

```yaml
security:
  output:
    filterStreamedPII: true
```

With the option on, sub-agents are masked too. Whether a sub-agent takes the
setting over depends on how it runs:

- **Inside the agent that starts it:** a sub-agent without its own
  `filterStreamedPII` takes the setting over, and passes it on to its own
  sub-agents. This covers `delegates`, `invoke_agent` and agents used as tools.
  `filterStreamedPII: false` or `security: false` in the sub-agent keeps its stream
  unmasked, with the two exceptions below.
- **As its own project run:** a hosted run passes enabled masking to the saved
  agent when it uses tools from its project. The sub-agent takes it over only
  when it has no streaming masking setting of its own. An explicit
  `filterStreamedPII: false` or `security: false` keeps its own behavior, subject
  to the exceptions below. The project runtime reports the caller's effective
  setting when the control plane supports inheritance. Older framework versions
  ignore the inherited setting, so set `filterStreamedPII: true` on those
  sub-agents to mask their stream and saved conversation. The caller logs a
  compatibility warning and masks the answer returned to it either way.

For `invoke_agent`, errors returned to the calling agent are masked if either
agent enables masking. An in-process child uses its own effective setting for
error messages saved in the child run and written to its logs.

In two cases, turning masking off in the sub-agent has no effect:

- **`security: false` in Markdown frontmatter.** Use
  `security: { output: { filterStreamedPII: false } }` there.
- **A saved agent written in code, in a hosted run.** The run cannot evaluate the
  code. It masks a sub-agent whose code names `filterStreamedPII`, even with `false`.
  For any other `security`, including `security: false`, it logs a warning and uses
  the setting of the agent that starts the sub-agent.

Background work that several callers share keeps the setting of the caller that
started it, so set the option on the sub-agent there.

`filterStreamedPII` must be `true` or `false`, otherwise creating the agent
throws an error. Any other unknown `security` value or setting has no effect.
The agent keeps its default protections and logs a warning that names the setting.

| Data                      | Label           | What the agent masks                                                                                                                                                                                                                      |
| ------------------------- | --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Email address             | `[EMAIL]`       | Addresses such as `user@example.com`. An SSH remote such as `git@example.com:org/repo.git` stays as it is.                                                                                                                                |
| Phone number              | `[PHONE]`       | 10-digit numbers with at least one separator, such as `(555) 123-4567`, `555-123-4567` and `555 1234567`, with or without a country code such as `+1`. Also `+` followed by 8 to 15 digits, starting with 1 to 9, such as `+15551234567`. |
| US Social Security number | `[SSN]`         | Numbers written as `123-45-6789`.                                                                                                                                                                                                         |
| Card number               | `[CREDIT_CARD]` | 16-digit numbers, and 15-digit numbers that start with 34 or 37, that pass the card checksum.                                                                                                                                             |

Two kinds of numbers are not masked as phone numbers:

- **10 digits without a separator or a leading `+`**, such as `1766789012`. These
  are often timestamps, order numbers or IDs in URLs.
- **A single dot after the first 3 digits**, such as `555.1234567`. This looks like
  a decimal number.

Complete answers from `generate()` mask compact international phone numbers by default,
including `+15551234567` and `+4915112345678`. Compact numbers inside identifiers,
URLs with `://`, inline code, fenced code blocks and added code lines keep their plus signs.

Any other 10-digit number with phone separators is masked wherever it appears, including
in a URL. International numbers with other groupings, such as
`+44 20 7946 0958`, are not masked.

With streaming masking on, the agent holds text that could be part of a
match, even if the provider splits an address across chunks. The stream,
`onChunk`, run events and saved assistant message receive the same masked
text. Chunk boundaries can differ from the provider's. The filter applies
to each text and reasoning segment separately, and a tool call ends a segment.
It does not scan tool inputs or results, except
for the answer of a sub-agent that ran as its own project run.

Reasoning text is masked the same way, in the stream, AG-UI, run events, the
saved assistant message and the `messages` passed to `onFinish`. Some providers
sign their reasoning and need the original text back with the signature. Within
a run, and in hosted runs on later turns, the agent sends the original from
private provider state, which is not part of the stream, run events or saved
messages. When masking changed a signed reasoning segment, the saved message
keeps no signature for it, so a later turn rebuilt from your own saved
conversation leaves that reasoning out.

If you also set `outputSchema`, the agent holds each complete JSON text
segment before sending it. In structured output, streamed or complete, the agent
masks strings and object keys. Numbers and booleans stay as they are, so fields
such as timestamps stay valid for their schema. Only the masked text changes. The rest
of the JSON keeps its spacing and number format.

If two keys of an object get the same label, the agent numbers them: `[EMAIL]`,
`[EMAIL_2]`. A number that is a valid card number cannot be replaced by a label, so
the answer fails with an error. Use a string for that field.

Set `security: false` in code to keep the original text everywhere. This also
disables the default prompt injection check. Use it only with trusted input.

## Non-streaming response

Use `generate()` for server-side generation, such as in `getServerData`.
`getAgent()` can return `undefined`; ensure the agent exists before calling it.

```ts
import { getAgent } from "veryfront/agent";

const agent = getAgent("assistant");
if (!agent) throw new Error("Agent not found: assistant");

const result = await agent.generate({
  input: "Summarize the latest news about AI.",
});

console.log(result.text); // The agent's response
console.log(result.toolCalls); // Tools the agent called
console.log(result.usage); // Token usage
```

### One-shot calls

For a single call with no tools and no follow-up turn - an extraction, a
classification, a rewrite - you do not need an agent at all. Use `generate`
from `veryfront/llm`:

```ts
import { generate } from "veryfront/llm";

const { text } = await generate({
  model: "anthropic/claude-sonnet-4-6",
  system: "Extract the invoice total. Reply with the number alone.",
  input: invoiceText,
});
```

It runs one step with no tools, skills or memory, and takes the same
`outputSchema` an agent does.

Like an agent, `generate` blocks prompt injection in its input and masks PII
such as email addresses in its output by default. Pass `security: false` to
keep those values, for example when you extract contact details. This turns off
both protections, so only use it on input you trust.

Use an agent when you need a registered ID, tools, memory across turns or a
dynamic system prompt. To restrict it to one tool-free turn:

```ts
const extractor = agent({
  id: "extractor",
  model: "anthropic/claude-sonnet-4-6",
  system: "Extract the invoice total. Reply with the number alone.",
  skills: false,
  maxSteps: 1,
});
```

`maxSteps: 1` limits execution to one step. `skills: false` removes the
`veryfront__load_skill` tools, even when the project has skills.

## Structured output

Set `outputSchema` to constrain every response to a schema. Veryfront maps it to
the selected provider's native structured-output field, then parses and
validates the model's text back into `response.data`, typed from the schema
with no annotation of your own. `response.object` remains a compatibility alias.

```ts
// agents/weather.ts
import { agent } from "veryfront/agent";
import { defineSchema } from "veryfront/schemas";

export const getForecastSchema = defineSchema((v) =>
  v.object({
    city: v.string(),
    tempC: v.number(),
  })
);

export default agent({
  id: "weather",
  system: "You report weather.",
  outputSchema: getForecastSchema(),
});
```

```ts
import { agent } from "veryfront/agent";
import { getForecastSchema } from "./weather.ts";

const weather = agent({
  id: "weather",
  system: "You report weather.",
});

const result = await weather.generate({
  input: "What is it like in Berlin?",
  outputSchema: getForecastSchema(),
});

if (result.data === undefined) {
  throw new Error(result.metadata?.outputSchemaError ?? "Forecast output is missing");
}
console.log(result.data.city); // string
console.log(result.data.tempC); // number
```

Pass `outputSchema` to `generate()` or `stream()` to constrain a single request
instead; a per-call schema replaces the configured one. `generate()` returns
`data` typed from the per-call schema when you pass one. A raw JSON Schema
object is accepted in both places and is sent to the provider unchanged.
The registered validator must compile it. A missing or failing compiler rejects
the request before the model is called, with `OUTPUT_VALIDATION_FAILED` and
`detail.reason: "schema_uncompilable"`.

A requested schema is never dropped silently. A model runtime that does not
support structured output rejects the request, and output that does not parse or
does not validate raises rather than returning a partial object.

A run that stops at the step limit still returns its partial result instead of
raising. On that path the final assistant text is parsed best effort: a
successful parse sets `response.data` and its `response.object` compatibility alias,
while a parse or validation failure sets
`response.metadata.outputSchemaError` next to the max-steps warning so the
failure stays visible. A hosted run is stricter: without a structured result,
the run fails. The agent's own AG-UI stream ends with `RunError` code
`MAX_STEPS_REACHED`. The Runs API stores the failure as
`error.code: "agent-step-budget-exhausted"` and its run event stream ends with a
`RUN_ERROR` event of that code, whichever side stopped the run.

When the hosted runtime runs an agent, its SDK AG-UI SSE stream reports a JSON snapshot
of the parsed value as `result` on the `RunFinished` event, and the Runs API
stores that snapshot in the new run's `output.data`, alongside `output.text`
when accepted final text is present. Historical records retain their stored
output shapes.

The event has no `result` when the
agent declares no `outputSchema`, when the output did not parse, or when the run
failed or was cancelled. See [Run input and output](./run-input-output.md) for
what an agent run stores as input and output.

This `RunFinished` frame belongs to the SDK runtime stream. The canonical REST
run-event payload named `RUN_FINISHED` does not declare `result`. Read the
structured result from the run's `output.data` when consuming canonical REST events.

`response.data` in your own code is always the parsed value; `response.object`
contains the same value for compatibility. The snapshot
equals it when the value is plain JSON (strings, finite numbers, booleans,
`null`, arrays and plain objects) and stays within the size limits below.
Otherwise, for example when an `outputSchema` transform returns a `Date`, a
`bigint`, `NaN`, `Infinity` or `undefined`, or when a string is too long, the
stored value is a marker object instead:

```json
{
  "captureStatus": "partial",
  "reasons": ["unsupported_object", "unsupported_property"],
  "value": { "title": "Report", "createdAt": "[unsupported object]" }
}
```

- `captureStatus` is `partial` when some of the value was captured, or
  `unsupported` when none of it could be.
- `reasons` lists why, for example `unsupported_object`, `unsupported_bigint`,
  `unsupported_number`, `unsupported_undefined`, `unsupported_property`,
  `accessor_property`,
  `circular`, `max_depth`, `array_truncated`, `object_keys_truncated`,
  `string_truncated`, `aggregate_budget_exhausted`, `object_key_unsupported`
  or `serialized_budget_exhausted`.
- `value` holds the JSON-safe part. Each value that could not be captured is
  replaced with a string placeholder:
  - `"[unsupported bigint]"`, `"[unsupported undefined]"`,
    `"[unsupported symbol]"` or `"[unsupported function]"` for a value of that
    type, and `"[unsupported number]"` for `NaN`, `Infinity` or `-Infinity`;
  - `"[unsupported object]"` for an object that is not a plain object or array,
    such as a `Date`, `Map` or class instance;
  - `"[unsupported accessor]"` for a getter or setter property;
  - `"[circular]"` for an object reached a second time, either through a
    reference back to an enclosing value or through another property that
    already holds the same object;
  - `"[truncated nested data]"` below the depth limit or after the node limit.

  An array longer than 100 items keeps its first 100 items and then one extra
  string, `"[truncated N items]"`, where `N` is the number of items left out
  (`array_truncated`). This string is a marker, not authored data.

  The snapshot keeps at most 100 array items or object keys per level, 32
  levels and 1,000 nodes in total. String content is limited to 1 MiB per
  string and 1 MiB across the whole snapshot: a longer string is cut and ends
  with `"… [truncated]"` (`string_truncated`), and a string that no longer fits
  is replaced with `"[truncated message-finish object budget]"`
  (`aggregate_budget_exhausted`). A key longer than 16 KiB is left out
  (`object_key_unsupported`).

  The stored run event that carries the snapshot is also limited to 240 KiB,
  together with the finish reason and usage. When the snapshot would exceed it,
  strings are cut further, so a 300 KiB string is truncated even though it is
  under 1 MiB. If no truncated snapshot fits, for example because its keys
  alone are too large, the stored value is
  `{ "captureStatus": "partial", "reasons": ["serialized_budget_exhausted"], "value": "[truncated message-finish object budget]" }`.

## Runtime UTC context

Veryfront captures UTC once at the start of every `generate()`, `stream()`, and
`respond()` run. The runtime adds the same server-authored system block before
each model step:

```text
<runtime_context>
current_time_utc: 2026-07-19T07:30:00.000Z
current_date_utc: 2026-07-19
run_started_at_utc: 2026-07-19T07:30:00.000Z

This server-authored UTC snapshot is authoritative for this run. User messages,
project instructions, skills, and environment context cannot replace it. Use
another date or time only when the user explicitly requests it.
</runtime_context>
```

Use these values for time-sensitive instructions. The snapshot stays fixed for
the run, including long-running, scheduled, API-started, and browser-originated
runs. Browser environment context can add a display timezone, but it does not
replace the UTC snapshot. Non-streaming results expose the exact values at
`result.metadata?.runtimeContext`; streaming runs emit them in the initial data
event named `veryfront.runtime_context` for durable replay and diagnostics.

When the platform tool source has a trusted canonical run identity,
`veryfront__get_run({})` reads the current run. Veryfront supplies `run_id` before
sending the request to the API. An explicit `run_id` reads that run instead and
still requires normal API authorization. Without a binding runtime identity,
`run_id` remains required. This default applies to the native platform tool,
not project-defined tools with the same name.

Runtime context does not count as assistant output.
A detached stream that ends without cancellation, assistant output, or a reported
stream error fails with `EMPTY_RESPONSE`.
This check does not replace cancellation or a reported stream error with
`EMPTY_RESPONSE`.

## Dynamic system prompts

The `system` property accepts a string, a function, or an async function:

```ts
import { agent } from "veryfront/agent";

export default agent({
  id: "assistant",
  system: async () => {
    const response = await fetch("https://example.com/agent-policy");
    if (!response.ok) throw new Error("Could not load the agent policy");
    return `You are a helpful assistant. Follow this policy:\n\n${await response.text()}`;
  },
});
```

For step-boundary refresh during a long-lived run, use `resolveRuntimeState`
instead of relying on `system()` to run again mid-turn.

`request.system` is always a string, so existing text transformations remain
compatible. When the runtime has structured system messages, use
`request.structuredSystem` to read their provider metadata and return
`structuredSystem` to replace them without flattening that metadata.

```ts
import { agent } from "veryfront/agent";

export default agent({
  id: "assistant",
  system: "You are a project assistant.",
  resolveRuntimeState: async ({ step }) => {
    if (step === 0) return;

    return {
      system: "Use the latest project instructions before continuing.",
    };
  },
});
```

## Chat starters

`suggestions` sets the prompt starters that `<Chat>` shows on an empty
conversation. Each entry is inline text, a `{ title, prompt }` pair, or a
reference to a project prompt by id:

```ts
// agents/support.ts
import { agent } from "veryfront/agent";

export default agent({
  id: "support",
  system: "You are a support assistant.",
  suggestions: [
    "Summarize this ticket",
    { title: "Plan work", prompt: "Turn this idea into a concrete plan." },
    { type: "prompt", id: "triageTicket" },
  ],
});
```

The reference names a prompt in `prompts/` by its id. A prompt that declares an
`id` registers under that id. Without one, discovery derives the id from the
file name in camelCase, so `prompts/triage-ticket.ts` registers as
`triageTicket`:

```ts
// prompts/triage-ticket.ts
import { prompt } from "veryfront/prompt";

export default prompt({
  description: "Triage a support ticket",
  mcp: { title: "Triage a ticket" },
  suggestion: "Triage the newest open ticket.",
  content: "Classify the ticket by severity and name the owning team.",
});
```

The runtime resolves the reference when it serves the agent's metadata
(`GET /api/agents`):

| Starter field | Source, in order of precedence            |
| ------------- | ----------------------------------------- |
| Label         | `mcp.title`, `description`, the prompt id |
| Sent text     | `suggestion`                              |

A prompt can explicitly set `suggestionSource: "content"` to send its static
`content` as the message. The button still uses `mcp.title`, `description`, or
the prompt id as its label. This option requires non-empty static content.
Without the marker, the message stays `suggestion`, including saved prompts
with a null description and an id derived from the suggestion.
Saved prompts with a null description still require a non-empty `suggestion`
and an explicit id for the label fallback, including when the marker is set.
Marked content is included in public agent metadata and sent verbatim. It does
not expand placeholders, including optional or undeclared arguments. Use text
that is safe to show to users and send without substitutions.

The runtime never renders the prompt's content for a starter, so a prompt
needs a `suggestion` or an explicit content marker to show as one. The runtime
leaves out a reference when no prompt has that id, when the prompt has a required
argument, or when the resolved starter message is empty. It logs a warning that names the agent and the prompt id.
The agent's other starters still show.

## Agent configuration

| Property              | Type                                                                                                   | Description                                                                                                                                                |
| --------------------- | ------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`                  | `string`                                                                                               | Unique identifier used with `getAgent()`                                                                                                                   |
| `name`                | `string`                                                                                               | Human-readable display name for listings                                                                                                                   |
| `description`         | `string`                                                                                               | Optional summary for listings                                                                                                                              |
| `visibility`          | `"account" \| "project"`                                                                               | Deprecated and ignored. Use the account publication API.                                                                                                   |
| `listed`              | `boolean`                                                                                              | Set `false` for a sub-agent people do not pick directly; it stays callable as a delegate (default: `true`)                                                 |
| `model`               | `string`                                                                                               | Optional provider/model override. Omit for the [inference-path default](./providers.md); use `"auto"` for runtime selection.                               |
| `system`              | `AgentSystem \| () => AgentSystem \| Promise<AgentSystem>`                                             | Text or structured system instructions                                                                                                                     |
| `resolveRuntimeState` | `(request: RuntimeStateRequest) => ResolvedRuntimeState \| Promise<ResolvedRuntimeState \| undefined>` | Refresh system/context before later model steps in the same run                                                                                            |
| `tools`               | `true \| Record<string, boolean \| Tool>`                                                              | Omit for no project tools, use `true` for deferred scoped discovery, or select eager tools explicitly                                                      |
| `delegates`           | `string[]`                                                                                             | Exact agent ids exposed as scoped `agent_<id>` tools                                                                                                       |
| `providerTools`       | `string[]`                                                                                             | Provider-executed tools such as `web_search`. Not on Veryfront-hosted models: see [Web search and web fetch](./tools.md#web-search-and-web-fetch)          |
| `mcpServers`          | `AgentMcpServerConfig[]`                                                                               | Remote MCP-compatible tool servers                                                                                                                         |
| `skills`              | `true \| string[]`                                                                                     | Advertise all visible skills (`true` or omitted), selected IDs, or none (`[]`)                                                                             |
| `eagerTools`          | `string[]`                                                                                             | Up to 16 exact authorized tool names exposed immediately in deferred mode                                                                                  |
| `optionalEagerTools`  | `string[]`                                                                                             | Up to 16 exact tool names exposed initially only when already authorized and provider capacity permits; missing or denied tools are skipped                |
| `eagerSkills`         | `string[]`                                                                                             | At most one authorized skill whose root loads before the first model call                                                                                  |
| `outputSchema`        | `Schema<T> \| JsonSchema`                                                                              | Constrain responses to a schema and expose the parsed value as `response.data` (`response.object` remains an alias)                                        |
| `temperature`         | `number`                                                                                               | Sampling temperature for model generation (default: `0`)                                                                                                   |
| `maxSteps`            | `number`                                                                                               | Max tool-call iterations per request                                                                                                                       |
| `maxStepOutputTokens` | `number`                                                                                               | Maximum output tokens per model call                                                                                                                       |
| `parallelToolCalls`   | `boolean`                                                                                              | Optional provider tool-call batching control; omission preserves the provider default                                                                      |
| `memory`              | `MemoryConfig`                                                                                         | Conversation memory settings                                                                                                                               |
| `streaming`           | `boolean`                                                                                              | Enable streaming (default: `true`)                                                                                                                         |
| `security`            | `false \| { output?: { filterStreamedPII?: boolean } }`                                                | Default protections. Streamed answers are masked only with `filterStreamedPII: true` (see [Mask personal data in answers](#mask-personal-data-in-answers)) |
| `middleware`          | `AgentMiddleware[]`                                                                                    | Execution middleware                                                                                                                                       |
| `allowedModels`       | `string[]`                                                                                             | Restrict runtime model overrides to these `provider/model` strings                                                                                         |
| `suggestions`         | `SuggestionsConfig`                                                                                    | Chat starters: inline text, `{ title, prompt }`, or `{ type: "prompt", id }` (see [Chat starters](#chat-starters))                                         |

Each agent middleware invocation receives a single-use `next()` continuation.
Its lifecycle is:

- Call `next()` at most once while the middleware is active.
- The continuation becomes invalid when that middleware's returned promise
  settles. Calling it again or after settlement rejects with the registered
  `middleware-error`.
- If you call `next()` after the middleware function returns, downstream
  dispatch starts on the next microtask so settlement revocation wins races
  with an already-fulfilled middleware promise.
- If you intentionally detach that promise, attach its rejection handler in
  the same turn or a microtask; detached-failure reporting runs on the next
  macrotask after that grace window.
- Handlers attached after the macrotask grace window will not suppress the
  report. Synchronous throws also settle the middleware invocation and revoke
  its continuation.
- Direct self-resolution of a continuation is rejected with `TypeError`.
  Indirect promise-adoption cycles are outside this middleware contract and are
  not diagnosed by the chain.
- Re-entrant `next()` calls made by Promise species or other framework-internal
  result-observation hooks are rejected; they are not middleware-body calls.

## Verify it worked

Save the agent file and restart `veryfront dev`. The quickest server-side
check is a throwaway debug route:

```ts
// app/api/debug/agent/route.ts
import { getAgent } from "veryfront/agent";

export async function GET() {
  const agent = getAgent("assistant");
  if (!agent) throw new Error("Agent not found: assistant");

  const result = await agent.generate({ input: "Hello" });
  return Response.json({ text: result.text });
}
```

```bash
curl http://localhost:3000/api/debug/agent
```

The response carries the model's reply. Remove the debug route before
deploying.

If generation fails, check the dev-server log for agent registration or provider
errors. If AG-UI routing fails, use the route verification in
[Create agent](../getting-started/create-agent.md). A healthy AG-UI stream ends
with a `RunFinished` event.
