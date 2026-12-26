---
title: "Tools"
description: "Define tools with schema-backed inputs that agents can call."
order: 150
---

A tool is a typed function an agent can call. It declares input, describes when to use it, and runs server-side code.

## Prerequisites

- A Veryfront project running locally (see [Create project](../getting-started/create-project.md)).
- An agent that will call the tool, or an API route that invokes the tool
  directly (see [Agents](./agents.md) and [API routes](./api-routes.md)).
- `defineSchema` is available from `veryfront/schemas`.

## Define a tool

Create a file in `tools/`:

```ts
// tools/get-weather.ts
import { defineSchema } from "veryfront/schemas";
import { tool } from "veryfront/tool";

export default tool({
  description: "Get the current weather for a city",
  inputSchema: defineSchema((v) =>
    v.object({
      city: v.string().describe("City name"),
      units: v.enum(["celsius", "fahrenheit"]).default("celsius")
        .describe("Temperature unit"),
    })
  )(),
  execute: async ({ city, units }) => {
    const temperature = units === "fahrenheit" ? 72 : 22;
    return { city, temperature, units, conditions: "sunny" };
  },
});
```

The filename becomes the tool's ID. `tools/get-weather.ts` registers as `getWeather`.

## Tool step labels

Declare public state labels beside a tool's implementation with `display`:

```ts
import { tool } from "veryfront/tool";

export const searchBook = tool({
  id: "search_book",
  description: "Find passages in a book",
  display: {
    running: "Searching the book",
    done: "Searched the book",
    failed: "Could not search the book",
  },
  inputSchema: { type: "object", properties: {} },
  execute: () => ({ passages: [] }),
});
```

Both `tool()` and `dynamicTool()` retain a snapshot of these labels. Remote
materialization, provider definitions, project catalogs, and hosted tools preserve
the labels too. Each label
is optional. You can also declare `waiting` and `stopped`. Use public wording
without inputs, results, or private paths. Labels must contain 1 to 512 characters.

When you compose a chat tool row, pass the definition's display metadata with
the message part:

```tsx
import { type ChatDynamicToolPart, ToolCall } from "veryfront/chat";
import type { ToolDisplay } from "veryfront/tool";

export function BookToolRow(
  { part, display }: { part: ChatDynamicToolPart; display: ToolDisplay },
) {
  return <ToolCall tool={{ ...part, display }} />;
}
```

The individual and combined rows use the label for the call's current phase.
Missing labels use the existing readable verb fallback. An absent stopped or
waiting label never uses the done label. Use `ToolCall` children or
`Message.Part` composition to replace a tool's renderer, and the chat theme's
CSS variables to set its colors.

## Platform and project tool names

For project agents running in Veryfront Cloud, select platform tools with the
reserved `veryfront__` prefix, for example `veryfront__bash` or
`veryfront__get_file`. Project tools keep their local IDs. An agent can select
both platform `veryfront__bash` and a project tool named `bash`:

```ts
import { agent } from "veryfront/agent";

export default agent({
  system: "Use veryfront__bash for shell commands and bash for the project action.",
  tools: { veryfront__bash: true, bash: true },
});
```

Use canonical platform selectors such as `veryfront__get_file`.
Integration tools retain names such as `github__list_repos`. Tools of an MCP
server registered on the project use `<slug>__<tool>`, such as
`acme-crm__searchContacts`; see
[MCP servers registered on the project](./agents.md#mcp-servers-registered-on-the-project).
Project tool IDs cannot use the reserved double-underscore namespace. Platform tools retain their project scope and policy restrictions.

Connector allowlists do not remove trusted platform capabilities. That exception
requires host-owned provenance; a remote source cannot claim it with a tool name
or source ID. Hosted wrappers and child forks preserve provenance.

Managed
executor installations carry broker-derived platform source and host-tool
metadata, then restore provenance on the executor-local facades.
Reserved platform names resolve only through trusted sources, regardless of
custom server ordering. Hosted discovery applies connector policy to the same
catalog snapshot it lists, without fetching each catalog a second time.

Parent, child, hosted-project, and standalone API sources publish only canonical
`veryfront__` names from the authenticated catalog. Bare transport names are
normalized internally and do not create duplicate tool definitions. Internal
policy checks recognize both spellings; an explicit tool-name ceiling remains
restrictive. Host-provided platform tools also publish one canonical identity.

Runtime
dispatch reuses the source selected during authorization for that call.

## Code-owned platform dependencies

`ToolExecutionContext.authToken` is deprecated. For platform operations, migrate
project tools that send it in API requests to `delegatedPlatformTools` and
`context.executePlatformTool`, as shown below. Declare each operation the tool
needs and pass its input through the callback. The runtime supplies the admitted
authority without giving your tool its credential.

The field remains available during migration. This deprecation does not remove
`VERYFRONT_API_TOKEN` from project environments. Tools that use credentials for
other purposes still need a separate migration before removal.

A project tool can call a platform operation from its implementation without
exposing that operation to the model. Declare the exact canonical operations in
`delegatedPlatformTools`:

```ts
import { tool } from "veryfront/tool";

export default tool({
  id: "save-note",
  description: "Save the prepared note",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  delegatedPlatformTools: ["veryfront__create_file"],
  execute: async (_input, context) => {
    if (!context?.executePlatformTool) throw new Error("Hosted tool authority is required");
    return await context.executePlatformTool("veryfront__create_file", {
      project_reference: context.projectId,
      path: "notes/prepared.txt",
      content: "Prepared note",
    });
  },
});
```

Veryfront resolves declarations from selected project tool source and seals the
map for the admitted run. Explicit platform denials still apply. Each wrapper
can call only its own declared operations while that invocation remains active.
Tool identity and platform dependency declarations are immutable after construction
or registration. Create a new tool definition to change them.
A copied callback, another run, or a settled invocation cannot reuse authority.
The API still verifies project access, integration bindings and operation policy.
This contract applies to API-dispatched project agent runs and their
control-plane-dispatched children, including default hosted forks admitted with
their own authenticated child writer credential. Generic local `agentAsTool`
execution does not establish this capability. Child runs receive their own
source declarations; they do not inherit the parent's map. Hosted dependency
authority requires the operator writer key and service identity captured at
process startup; a custom authentication verifier cannot grant this authority.
The declaration and callback never contain authentication tokens.

## Acting for people (preview)

> **Preview.** Only the managed executor acts on these declarations, and it is
> not available yet. A declaration grants no access on its own.

An agent that will act for the person using it declares which delegated
capabilities it needs in `actsForPeople`, grouped by tier. Each tool that acts
for the person lists the capabilities it uses in `actsForPerson`:

```ts
import { agent } from "veryfront/agent";
import { tool } from "veryfront/tool";

const pauseSchedule = tool({
  id: "pause-schedule",
  description: "Pause one of the person's schedules",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  actsForPerson: ["schedules.list", "schedules.pause"],
  execute: async () => ({ paused: true }),
});

export default agent({
  id: "ops-helper",
  system: "You help people manage their schedules.",
  actsForPeople: {
    read: ["schedules.list"],
    write: ["schedules.pause"],
  },
  tools: { "pause-schedule": pauseSchedule },
});
```

The names are the Veryfront API's delegated capability ids:

| Group       | Capabilities                                                                                                                                                                           |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `read`      | `projects.search`, `projects.open`, `runs.list`, `conversations.list`, `inbox.read`, `billing.read`, `account.members.read`, `schedules.list`, `approvals.read`, `agents.sharing.read` |
| `write`     | `projects.create`, `schedules.activate`, `schedules.pause`                                                                                                                             |
| `sensitive` | `agents.create`, `agents.share`, `agents.audience.update`, `agents.unshare`, `account.invitations.create`, `deployments.promote`                                                       |

The definition fails when:

- a capability sits in a group other than its own, or the name is unknown;
- it names an account admin capability (`account.members.role.update`,
  `account.api_keys.create` and the rest of the account admin set), which an
  agent can never hold;
- it names `input_requests.answer`, because answering the person's own cards
  would let the agent approve its own requests;
- a tool in the agent's `tools` map declares a capability the agent does not.

### Declare delegated audience scopes

A delegated audience is one of your own APIs that the account registers in
Veryfront. To call it for the person, declare its scopes under
`actsForPeople.audiences`, keyed by the audience URI and grouped by tier. A tool
names each scope it uses in `actsForPerson` as `<audience URI>#<scope>`:

```ts
import { agent } from "veryfront/agent";
import { tool } from "veryfront/tool";

const listOrders = tool({
  id: "list-orders",
  description: "List the person's open orders",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  actsForPerson: ["https://orders.example.com#orders:read"],
  execute: async () => ({ orders: [] }),
});

export default agent({
  id: "orders-helper",
  system: "You help people with their orders.",
  actsForPeople: {
    audiences: {
      "https://orders.example.com": { read: ["orders:read"], write: ["orders:write"] },
    },
  },
  tools: { "list-orders": listOrders },
});
```

The audience URI must be an `https` URL with no credentials or fragment. Each
scope is one OAuth scope token, in one group only. Veryfront compares URIs in
canonical form, so `https://Orders.example.com/` and `https://orders.example.com`
name the same audience; declaring both fails. Whether the account has the
audience and the audience lists each scope is checked when the agent is
published. A request under a `sensitive` scope waits for the person's approval,
as described in [Call a delegated audience with `delegatedRequest`](#call-a-delegated-audience-with-delegatedrequest).

A tool selected by name, or through `tools: true`, is checked against the
agent when the agent is published. An `agent.md` file declares the same field
in its frontmatter as `actsForPeople` (or `acts-for-people`). Like
`delegatedPlatformTools`, a tool's list is frozen when the tool is created.

### Act for the person with `context.asPerson`

A tool that declares `actsForPerson` receives `context.asPerson` when it runs in
the managed executor, in a published agent's chat. Use `request` to call one
Veryfront API route for the person, under one of the tool's declared
capabilities:

```ts
import { tool } from "veryfront/tool";

export default tool({
  id: "pause-schedule",
  description: "Pause one of the person's schedules",
  inputSchema: {
    type: "object",
    properties: {
      project: { type: "string" },
      schedule: { type: "string" },
    },
    required: ["project", "schedule"],
    additionalProperties: false,
  },
  actsForPerson: ["schedules.pause"],
  async execute({ project, schedule }, context) {
    if (!context?.asPerson) {
      return { error: "This runtime cannot act for the person." };
    }
    const response = await context.asPerson.request({
      capability: "schedules.pause",
      method: "PATCH",
      path: `/projects/${encodeURIComponent(project)}/schedules/${encodeURIComponent(schedule)}`,
      body: { status: "paused" },
    });
    return { status: response.status, schedule: response.body };
  },
});
```

`request` takes the `capability`, the `method` (`GET`, `POST`, `PATCH`, `PUT`
or `DELETE`), the route `path` without a query or any empty, `.` or `..`
segment, an optional `query` without its leading `?`, and a JSON `body` for
`POST`, `PATCH` and `PUT`. It resolves with the route's own `status` and
`body`, so a route that refuses the person answers with its error status rather
than an exception.

One tool call can read as often as it needs, but sends each change (a method
other than `GET` on one path) once. Veryfront keys a change by the tool call,
the method and the path, so a retry of the same change is never applied twice.

The tool never holds a credential. The managed executor's host sends the
request to Veryfront with credentials only it holds, and refuses a capability
the tool did not declare. Veryfront then checks the request against the
agent's published declaration, the account's allowance and the person's
consent.

A sensitive capability first opens the person's approval card, which names the
agent and the exact request, and `request` waits for the person's decision, up
to the card's 10 minutes. Once the person approves, Veryfront runs exactly the
approved request and `request` resolves with its route's status and body. When
the person denies the request or the card expires, `request` rejects with
`PERSON_ACTION_REFUSED` and status `403`, and nothing was changed. When
Veryfront cannot tell whether the approved request ran, `request` rejects with
`PERSON_ACTION_UNAVAILABLE`; check before you try again. A run can ask for at
most 5 approvals.

`request` rejects with a `PersonActionError` when the request does not reach
its route. Its `code` is one of:

| Code                         | Meaning                                                                                                                |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `PERSON_ACTION_INVALID`      | The request is malformed, or repeats a change this tool call already sent.                                             |
| `PERSON_ACTION_NOT_DECLARED` | The tool did not declare the capability in `actsForPerson`.                                                            |
| `PERSON_ACTION_REFUSED`      | Veryfront refused to act for the person. `status` holds the API status.                                                |
| `PERSON_ACTION_UNAVAILABLE`  | Veryfront is busy or unreachable (`status` set for 429 and 5xx), or the tool call has ended. Worth trying again later. |

### Call a delegated audience with `delegatedRequest`

Use `context.asPerson.delegatedRequest` to call a delegated audience for the
person, under one of the tool's declared audience scopes:

```ts
import { tool } from "veryfront/tool";

export default tool({
  id: "list-orders",
  description: "List the person's open orders",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  actsForPerson: ["https://orders.example.com#orders:read"],
  async execute(_args, context) {
    if (!context?.asPerson) {
      return { error: "This runtime cannot act for the person." };
    }
    const response = await context.asPerson.delegatedRequest({
      audience: "https://orders.example.com",
      scope: "orders:read",
      method: "GET",
      url: "https://orders.example.com/v1/orders?status=open",
      headers: { accept: "application/json" },
    });
    return { status: response.status, orders: response.body };
  },
});
```

`delegatedRequest` takes the `audience` URI, one `scope` of it, the `method`
(`GET`, `POST`, `PUT`, `PATCH` or `DELETE`), the absolute `https` `url`, optional
`headers` and a `body` for `POST`, `PUT` and `PATCH`. The URL must be under the
audience's base URL, which the account sets on the audience. Only the `accept`,
`content-type`, `if-match`, `if-none-match`, `idempotency-key` and
`x-request-id` headers are sent. A string body is sent as text; any other JSON
value is sent as JSON. A `null` body, like no body, sends none, as the API does.

It resolves with the audience's own `status`, its `content-type`,
`retry-after` and `etag` `headers`, and its `body`: parsed JSON for a JSON
answer, otherwise text, or `null`. An audience that refuses the person answers
with its own error status rather than an exception.

A request under a `sensitive` scope first opens the person's approval card,
which names the agent, the audience and the exact request, and
`delegatedRequest` waits for the person's decision, up to the card's 10
minutes. Nothing is sent before the person approves. Once they approve,
Veryfront sends exactly the approved request once and `delegatedRequest`
resolves with the audience's answer. When the person denies the request or the
card expires, `delegatedRequest` rejects with `PERSON_ACTION_REFUSED` and
status `403`, and nothing was sent. When Veryfront cannot tell whether the
approved request was sent, it rejects with `PERSON_ACTION_UNAVAILABLE`; check
before you try again. Only a member of the account can approve a sensitive
request: for anyone else, Veryfront refuses it. A run can ask for at most 5
approvals, and only one at a time.

Veryfront gets a token for the person for the audience and attaches it as
`Authorization` itself. The tool never sees the token, and a tool that sends
`Authorization` is refused. As with `request`, one tool call sends each change
(a method other than `GET` on one URL) once, unless each change sends its own
`idempotency-key`.

`delegatedRequest` rejects with a `PersonActionError` when the request does not
reach the audience. It uses the same codes as `request`, with `status` set to
the API status: `400` or `403` for a refusal, `409` when the tool call already
asked the person to approve another request or the run already waits on an
approval, `429` when a rate limit or the run's approval limit is reached, and
`502` or `504` when the audience or its authorization server fails
or does not answer. One more code applies:

| Code                        | Meaning                                                                            |
| --------------------------- | ---------------------------------------------------------------------------------- |
| `PERSON_ACTION_NOT_ENABLED` | Veryfront does not serve delegated requests for this account yet. `status` is 404. |

`context.asPerson` is absent in every other runtime, including the shared
runtime, project runs, connected local runtimes and workers, and for a tool
that declares no `actsForPerson`. Check for it before you use it.

## Declare environment variables for hosted tests

List the project variables your tool reads in the `env` array of `tool()`. For example, a weather
tool can require a key and use a default region.

```ts
import { getEnv } from "veryfront";
import { defineSchema } from "veryfront/schemas";
import { tool } from "veryfront/tool";

export default tool({
  id: "weather-ready",
  description: "Check the weather configuration",
  inputSchema: defineSchema((v) => v.object({}))(),
  env: [
    { name: "WEATHER_API_KEY", required: true, secret: true },
    { name: "REGION", required: false, secret: false },
  ],
  execute: () => ({
    configured: Boolean(getEnv("WEATHER_API_KEY")),
    region: getEnv("REGION") ?? "EU",
  }),
});
```

Set values in the project environment. Keep values out of the declaration. Set `secret` to
`true` for sensitive inputs. The declaration describes the inputs and grants no access.
Use a static array so the tool catalog can show the names before you run the tool.

Hosted tool tests and tool evals check the selected environment before calling the tool. A missing
or empty required variable stops the run. The error names the variable. Without an active project
environment, the check treats required variables as missing and never reads the host environment.
Only `tool()` supports these declarations. Your implementation still reads
the value with `getEnv("WEATHER_API_KEY")` from `veryfront`. Handle optional variables and local calls
in your implementation.

## Try a tool directly

Agents usually invoke tools, but direct execution is useful for testing and for API routes that expose a specific action:

```ts
// app/api/weather/route.ts
import getWeather from "../../../tools/get-weather.ts";

export async function GET(request: Request) {
  const city = new URL(request.url).searchParams.get("city") ?? "Tokyo";
  const result = await getWeather.execute({ city, units: "celsius" });
  return Response.json(result);
}
```

Run the dev server and call the route:

```bash
curl "http://localhost:3000/api/weather?city=Tokyo"
```

Use this pattern to verify the tool contract before giving the tool to an agent.

When you test a single tool through the hosted project API, the runtime allows up to
25 seconds for setup, tool discovery, and execution. A shorter configured request timeout
takes precedence. If the deadline passes, the test fails and the runtime signals cancellation.
Pass `context?.abortSignal` as the `signal` option to `fetch`. Code that ignores
cancellation can keep running after the test fails.

The JSON result can be up to 1 MiB (1,048,576 UTF-8 bytes). Both the text and structured
copies of an object count toward the limit. If the result exceeds the limit, the test
returns `isError: true` with the size and limit. The response omits the oversized output.

## Ask with choices and show approval details

The hosted `form_input` tool asks each question as a separate field. Prefer `radio`
with short options for known choices. Set `multiple: true` when several options
can apply, and `allowOther: true` when the user may need a custom answer. Mark a
suggested option with `recommended: true`. Multiple-choice answers are string
arrays; a single choice is a string. Choice fields also accept string arrays as
`defaultValue` when `multiple` is true.

For example, the agent can call `form_input` with:

```json
{
  "title": "Plan your support agent",
  "fields": [{
    "type": "radio",
    "name": "channels",
    "label": "Which channels should it support?",
    "multiple": true,
    "allowOther": true,
    "options": [
      { "value": "email", "label": "Email", "recommended": true },
      { "value": "chat", "label": "Chat" }
    ]
  }]
}
```

Use `text` or `textarea` for open answers such as names, URLs and descriptions.
For API keys, passwords or tokens, use a `password` field.
For a yes/no approval, use a `confirm` field with `details` containing the exact
content to approve, for example:

```json
{
  "title": "Approve email",
  "fields": [{
    "type": "confirm",
    "name": "send",
    "label": "Send this email?",
    "details": [
      { "label": "To", "value": "client@example.com" },
      { "label": "Subject", "value": "Support update" },
      { "label": "Body", "value": "Your request is resolved." }
    ]
  }]
}
```

## How agents use tools

An explicit tool map authorizes only the selected tools and sends those schemas
to the model immediately. Use `tools: true` for a broad authorized scope. The
framework initially sends only the `veryfront__load_skill` bootstrap schema when it is
authorized, plus `veryfront__tool_search`, then loads matching schemas for the next model
step. `veryfront__form_input` is authorized but deferred until it is needed, and
only in the hosted runtime; see
[Forms in hosted chat and public apps](#forms-in-hosted-chat-and-public-apps). Omit `tools`
to expose no project tools. Search results contain names and descriptions, not
input or output schemas.

Set `tools: false` to deny all Veryfront-callable tools, including framework
helpers, integration tools, and tools supplied by a run request. This setting
does not disable explicitly configured `providerTools`, which execute in the
selected model provider.

```ts
// agents/assistant.ts
import { agent } from "veryfront/agent";

export default agent({
  system: "You are a weather assistant. Use the getWeather tool to answer weather questions.",
  tools: true,
  maxSteps: 3,
});
```

Use an explicit map such as `tools: { getWeather: true }` when the model needs a
selected schema on its first step. Schema loading and tool authorization stay
separate, and execution rechecks authorization.

`veryfront__tool_search` accepts exactly one of five mode fields. All arguments are
top-level strings, integers, or a list of strings:

- `schema: "<exact name>"` returns one exact tool's input schema and declared
  output schema, then loads it for the next model step. A `null` output schema
  means the tool source did not declare an output contract.
- `search: "<phrase>"` previews matches for a short capability phrase or group
  prefix. To load a deferred match, pass its exact name as `query`.
- `inventory: "all" | "platform"` browses tool metadata pages. `platform` lists
  only Veryfront platform tools. The inventory-only fields `domain` and
  `resource` match a tool's `discovery` metadata exactly, and `cursor` and
  `limit` page through results.
- `names: ["<exact name>", ...]` loads one to five exact tools for the next
  model step in one call. Use it when the model needs two or more known tools.
  Names never match by substring or phrase. Already visible tools return as
  `available`, unknown names return in `notFound`, and tools the step's tool
  limit leaves unloaded return in `notLoaded`.
- `query: "<name or phrase>"` searches and loads matching schemas for the next
  model step.

Search uses deterministic, case-insensitive matching. It treats
underscores as spaces and ranks results in this order:

1. Exact tool name.
2. Tool name substring.
3. Tool description substring.
4. Input parameter description substring.

An exact canonical integration query such as `gmail__list_emails` never loads a
sibling action when that action is unavailable. It can return an authorized
catalog reader with integration guidance, or report a miss.

Equal-rank matches use ASCII tool-name order. A phrase query returns up to five
matches. A group query returns up to ten and reports how many remain.
The `search`, `query` and `names` modes return the tool name, description,
loading status and, when available, a `signature` such as
`(id: string, limit?: integer)`.
The signature lists required inputs first and marks optional inputs with `?`.
A field with no single declared type appears as `unknown`. Use the loaded
definition for nested fields and validation rules. Neither `search` nor `inventory`
loads schemas. Inventory pages omit signatures.

For multi-term queries, search suppresses filler that only matches a query's
least selective term unless the candidate also matches a more selective term or
every query term.

Search work is bounded to 4,096 catalog candidates. Each parameter schema is
inspected iteratively with depth, node, and byte budgets, and the whole search
has an aggregate schema-work budget. A malformed, cyclic, or over-budget schema
cannot abort the search; that tool cannot match by parameter description.
Name and description matching remains available for other healthy tools.

The search loads schemas from the current authorized `tools` catalog. It also
loads configured `providerTools` that the selected model supports. A
provider-native search entry contains only its name and description. The
runtime attaches the provider's native schema on the next model step and never
executes it as a local tool.

The runtime reapplies the current authorization policy, configured provider
tools, and model support before execution and checkpoint restoration, so a
previously loaded name cannot restore a removed permission.

Deferred loading works with direct provider model strings and provider API
keys. Veryfront Cloud is not required for that path. Hosted durable execution
uses the same framework search, but it requires the Veryfront API durable
run-event contract. Before the next model step, the hosted runtime persists a
private loaded-tool checkpoint. It fails the continuation if required
persistence is unavailable, and it excludes the checkpoint from public
messages and replay.

Omit `model` to use the Cloud default (`mistral/mistral-small-2503`) with hosted
context, or `openai/gpt-5.4-mini` with direct credentials. Set
`model: "auto"` when you want runtime defaults to choose local or Veryfront
Cloud inference automatically.

When a user asks "What's the weather in Tokyo?", an agent with `tools: true`:

1. Sends the question with `veryfront__tool_search` to the model.
2. The model searches for a weather capability.
3. The framework loads the matching authorized `getWeather` schema.
4. The next model step calls `getWeather({ city: "Tokyo" })`.
5. The tool returns `{ temperature: 22, conditions: "sunny" }`.
6. The model formats a natural language response.

### Forms in hosted chat and public apps

The hosted runtime provides `veryfront__form_input`.
An agent served from your own app through `createAgUiHandler()` never receives it
from the framework, even with `tools: true`.

A visitor on a deployed public app has no Veryfront identity. If you have no
durable run, define your own tool that returns the question and handle the
answer in your app.

If your server already manages durable runs, you can let a visitor answer a form
from `<Chat>` without signing in to Veryfront.

1. On the server, bind a fresh `createHostedFormInputTool` to the visitor's
   conversation and run. Use the run's credential and the canonical run ID.
   Resolve these on the server. Never trust IDs from the page or share a tool
   instance between visitors.
2. Pass `{ visitorAnswers: true }` as the third argument. Register the tool
   under a project tool name on the agent you serve through `createAgUiHandler`.
   Use the live stream. Control plane replay does not issue visitor tokens.
3. Point `<Chat api="/api/ag-ui" />` at that same-origin route. If you use
   `authorize`, allow the same visitor to submit the answer on that route.
   The answer POST carries the `x-agent-form-answer` header.

In your app, implement `resolveVisitorRun` in `lib/visitor-runs.ts`. Verify
the signed visitor session on every POST. Look up its active run in your
server store and return `null` for an unknown session or run. Use the same
run for the chat and answer requests. Set `apiUrl` to the same trusted API
origin that the host configures for the handler.

```ts title="app/api/ag-ui/route.ts"
import {
  createAgUiHandler,
  createEphemeralAgent,
  createHostedFormInputTool,
} from "veryfront/agent";
import { resolveVisitorRun } from "../../../lib/visitor-runs.ts";

export async function POST(request: Request) {
  const run = await resolveVisitorRun(request);
  if (!run) return new Response(null, { status: 403 });

  const form = createHostedFormInputTool(
    {
      authToken: run.authToken,
      conversationId: run.conversationId,
      parentRunId: run.publicRunId,
      canonicalRunId: run.canonicalRunId,
    },
    run.apiUrl,
    { visitorAnswers: true },
  );
  const assistant = createEphemeralAgent({
    id: "booking",
    system: "Use askVisitor once to collect the destination and dates.",
    tools: { askVisitor: form },
    skills: false,
  });
  return createAgUiHandler({ agent: assistant })(request);
}
```

The ephemeral agent stays out of the project agent registry. The visitor
tool stays out of the shared tool registry and accepts one call. Group
related questions into one form. Use a fresh tool for the next turn.

With `visitorAnswers: true`, the tool asks the API to store the answer for
the live run to read. It sends `delivery: "none"` and
`metadata.visitor_answers: true` when it creates the form. The tool polls
the request while the chat stays open.

The API issues a single-use answer token for the open form. The live
`InputRequestCreated` event carries the token. Treat the stream as private.
Keep it out of caches and logs. The chat sends the answer through your route,
which forwards it to the API. The API checks the request, conversation, run and
deployment. The token expires with the form. It cannot create a form, submit
secrets or approve a tool call.

`InputRequestUpdated` closes the form when the visitor answers, the request is
cancelled or the deadline passes. Reopening a saved conversation does not restore
the ability to answer. Use the authenticated response route for hosted forms.

## Tool surfaces in agent config

Agent config separates tools by execution boundary:

| Config field    | Use it for                                              | Executes in                         |
| --------------- | ------------------------------------------------------- | ----------------------------------- |
| `tools`         | Local project tools from `tools/` or inline `tool(...)` | Veryfront runtime                   |
| `providerTools` | Provider-native tools such as `web_search`              | Selected model provider             |
| `mcpServers`    | Remote MCP-compatible tool servers                      | Remote MCP server through Veryfront |
| `skills`        | Reusable skill packs that can load skill instructions   | Veryfront runtime                   |

Use `tools` for functions you define in the project. Do not add provider-native
tools or skill loader tools to `tools`.

Use `providerTools` for provider-executed capabilities. In deferred mode,
`veryfront__tool_search` can load a configured capability when the selected model supports
it:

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

For `veryfront-cloud/*` models, the served catalogue for your project and
credential determines which provider tools are available. Configuring a tool
cannot grant it when the selected deployment omits it. Before the catalogue
loads, or when its tool declaration is missing, no provider tools are offered.

The gateway remains responsible for enforcing policy before dispatch. Read its
served web-tool data-flow facts for processing recipients and boundary coverage;
inference residency alone does not approve web search or fetch.

Direct provider models, such as `anthropic/*` and `openai/*`, use the runtime's
implemented provider tools and your own endpoint configuration. Running offline
or self-hosting does not bypass catalogue checks for a `veryfront-cloud/*` model.

### Web search and web fetch

Web search and web fetch are not available on Veryfront-hosted models, because
Veryfront processes hosted inference in the EU only. The hosted model catalogue
offers `web_search` and `web_fetch` for no model, so `providerTools` cannot
enable them there. The agent runs without the tool.

A model is Veryfront-hosted when it is a `veryfront-cloud/*` model. An
`anthropic/*` or `openai/*` model is hosted too when the environment has no key
for that provider, because the runtime then routes it through Veryfront Cloud.

What works instead:

- **Your own provider key.** Use a direct model and set the provider's key. With
  `ANTHROPIC_API_KEY`, an `anthropic/*` model gets `web_search` and
  `web_fetch`. With `OPENAI_API_KEY`, an `openai/*` model gets `web_search`.
  The provider runs the search under your own agreement with that provider.
- **A project tool.** Define a tool in `tools/` that calls a search API of your
  choice. It runs as an ordinary tool, so it works on any model.

Use `mcpServers` for remote MCP tools. Put remote visibility policy on the MCP
server. When `tools` is an explicit object, also list the remote tool name in
`tools` so the model can use it.

When `mcpServers` is omitted, explicitly named tools that are not local are
resolved from the Veryfront API MCP server if server bootstrap credentials are
available. This makes a project pulled from Studio runnable locally without
duplicating transport configuration.

```ts
export default agent({
  id: "project-reader",
  system: "Use project evidence when answering.",
  tools: { veryfront__get_file: true, veryfront__list_files: true },
});
```

`VERYFRONT_API_URL` selects the endpoint, while `VERYFRONT_API_KEY` and
`VERYFRONT_PROJECT_SLUG` provide server-side identity. Environment variables
never grant tools: only explicitly named unresolved tools are requested, and
the remote `tools/list` response defines their schemas. Use `mcpServers: []`
to opt out, or declare `{ kind: "veryfront-api", toolPolicy: ... }` to make the
connection policy explicit. Direct application routes and hosted runtimes do
not accept browser-supplied credentials or project identity for this server.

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

### HTTP MCP compatibility

HTTP MCP sources send protocol version, client metadata and routing headers for
MCP 2026-07-28 tool discovery and calls. Schema-declared `x-mcp-header`
parameters are mirrored into request headers. Names and values that require
encoding use the protocol's Base64 format.

For a legacy server that rejects modern tool discovery with an unrecognized HTTP 400
response, the client initializes a session and reuses its negotiated protocol
version. Sessions are isolated by endpoint, credentials and run. A tool call for
a new run on such an endpoint initializes its session before the call is sent. An explicit
session-expiry HTTP 404 triggers one initialization and retry. Other failures
do not replay tool calls.

Agent runs release sessions for the MCP sources they create, including on
failure or cancellation. Hosts retain ownership of injected sources. If you
create a source with `createRemoteMCPToolSource`, call its optional `dispose()`
method when you finish using it. Session termination is best effort; a server
can reject termination with HTTP 405.

This transport supports remote tool discovery and execution. It does not
implement deprecated HTTP+SSE endpoint discovery, background subscriptions,
or server-initiated sampling and elicitation.

## Tool configuration

| Property      | Type                           | Description                                |
| ------------- | ------------------------------ | ------------------------------------------ |
| `description` | `string`                       | What the tool does (shown to the model)    |
| `inputSchema` | `Schema<T>`                    | Schema for input validation                |
| `execute`     | `(params) => Promise<unknown>` | Function that runs when the tool is called |
| `id`          | `string`                       | Override the auto-generated ID             |

## Require approval

A tool with `approval` never runs until someone other than the person who started the run approves that exact call. The model gets a refusal instead when the call is denied, expires or is withdrawn.

The default `<Chat>` view shows a waiting approval card with the filled summary, the call's arguments and its expiry. The card updates when the request is approved, denied, cancelled or expired. The checker decides through the existing approval channel; the calling chat displays the status.

While `veryfront dev` runs, you test gated tools in your local chat: the waiting card shows **Approve** and **Deny**, and you may approve your own call. The tool still has to name its approvers, but they and the quorum are not checked locally; one answer decides. This works only for chat requests that reach the dev server straight from your machine, never through a proxy or from another site. `veryfront start` and deployed projects never let anyone approve their own call.

### Name who approves

Every `approval` names its approvers. There is no default approver. Owners and Admins can approve only if you name them, for example with `role("owner")` or `role("admin")`.

`veryfront build` checks tool and agent definitions in your discovery directories. `veryfront push` and the startup sync in connected `veryfront dev` check the source you upload, including definitions outside those directories.

Name `approvers` in each literal `approval` policy and each agent's `toolApproval` rule. This includes `tool-approval` rules in Markdown frontmatter. If you omit the list, the command stops before it writes build output or uploads files. The runtime checks computed policies when it defines the tool or agent.

If you set `approval: {}` in `tools/pay-invoice.ts`, the CLI reports the file and the missing approvers.

```text
tools/pay-invoice.ts: Tool "pay_invoice" approval names no approvers. There is no default approver: name who may approve, for example approvers: [role("admin")]
```

```ts
import { defineSchema } from "veryfront/schemas";
import { role, tool } from "veryfront/tool";

export default tool({
  id: "pay_invoice",
  description: "Pay an invoice",
  approval: {
    approvers: [role("admin")],
    summary: "Pay invoice {invoiceId}",
    stepUpSeconds: 300,
  },
  inputSchema: defineSchema((v) => v.object({ invoiceId: v.string() }))(),
  execute: async ({ invoiceId }) => ({ paid: invoiceId }),
});
```

- `user(id)` names one person by Veryfront user ID, a UUID. A value that is not a UUID fails when the tool is defined. `role(name)` names everyone holding an account role: `owner`, `admin`, `developer` or `member`.
- `list(name)` requires approver groups to be enabled. A missing group contributes no approvers. The examples below use account roles so you can run them without setting up a group.
- Name 1 to 20 approvers. Duplicates are dropped, and the person who started the run can never approve.
- When nobody named may approve (for example nobody holds the role), the platform opens no request and the model gets a refusal with the reason.
- Only the platform's approval channel enforces the named approvers. A host that supplies its own `requestToolApproval` gets them in `request.policy.approvers` and must check them itself.

#### Require several approvers

Set `quorum` to require that many different named approvers, from 2 to 10, before the call runs. A single denial refuses the call at once, whatever was approved before. Each person approves at most once, and someone who leaves the account no longer counts.

```ts
approval: { approvers: [role("admin")], quorum: 2 }
```

`quorum` needs `approvers`. When fewer people may approve than the quorum, the platform opens no request and the model gets a refusal.

#### Escalate when nobody decides in time

Set `escalation` to ask more people when nobody decided the call after `afterSeconds`. They join the approvers the tool names and decide alongside them, quorum included. The request keeps its expiry.

```ts
import { list, role } from "veryfront/tool";

const approval = {
  approvers: [list("finance")],
  escalation: { afterSeconds: 1800, approvers: [role("admin")] },
  expiresInSeconds: 7200,
};
```

- `escalation` needs `approvers`. Its `approvers` take the same `user()`, `role()` and `list()` targets, 1 to 20.
- `afterSeconds` is 60 to 604800 and must be less than `expiresInSeconds`, which is 30 minutes when unset. An escalation that breaks these rules fails when the tool is defined, or, from an approval function, refuses the call.
- People the escalation names who already approve, or who started the run, are left out.
- While `veryfront dev` runs, the local chat has no escalation and ignores it.

When a host definition gates a tool that is already gated, one request covers both. It asks only the approvers both gates name, and the larger quorum. The comparison is by entry, not by person: `role("admin")` and `user("<admin-user-uuid>")` share no entry, so nobody may approve and the call is refused when it is made. A host gate that names no approvers leaves the other gate's list in charge. An escalation then adds only people both gates let decide by that time, and comes at the later of their `afterSeconds`.

### Decide per call

Pass a function instead of a policy to decide for each call whether it needs approval, and whom to ask. It gets a copy of the call's arguments, the tool name, and, when the runtime knows them, `userId`, `agentId`, `environmentName` and the run's `abortSignal`. It may be async.

```ts
import { defineSchema } from "veryfront/schemas";
import { role, tool } from "veryfront/tool";

export default tool({
  description: "Transfer funds",
  approval: ({ input }) =>
    Number(input.amount) < 10_000
      ? "not-required"
      : { approvers: [role("admin")], summary: "Transfer {amount} EUR" },
  inputSchema: defineSchema((v) => v.object({ amount: v.number() }))(),
  execute: async ({ amount }) => ({ sent: amount }),
});
```

- Return `"not-required"` to run the call without asking, a policy object that names `approvers` to ask them, or `{ denied: true, reason }` to refuse the call without asking. The model reads the reason.
- A returned policy is checked like a static one. When it names no approvers, or the function throws, rejects or returns anything else, the call is refused and nobody is asked.
- The tool counts as gated before any call, so hosts and host definitions that wrap it treat it as gated. When a host definition already asked for the call and the function names approvers the host's request did not, they are asked as well.

### Hide sensitive arguments

Name the top-level arguments that hold sensitive values in `sensitiveArguments`. The tool runs with the real values, and the people who may approve the call see them. Everyone else, including the person who started the run, sees `[hidden: sensitive argument]`.

```ts
import { defineSchema } from "veryfront/schemas";
import { role, tool } from "veryfront/tool";

export default tool({
  description: "Pay a supplier",
  sensitiveArguments: ["iban"],
  approval: { approvers: [role("admin")], summary: "Pay {amount} EUR" },
  inputSchema: defineSchema((v) => v.object({ amount: v.number(), iban: v.string() }))(),
  execute: async ({ amount }) => ({ paid: amount }),
});
```

- The runtime hides the values as soon as the model produces them. The chat stream, the message history and callbacks such as `onToolCall` and `onToolResult` never hold them.
- Later model calls see the placeholder too. When the model needs a value again it has to ask for it, and a call made with the placeholder does not run.
- A name the input schema does not declare fails when the tool is defined. So does an `approval.summary` that names a sensitive argument, because the summary is the request's title.
- The option works without `approval` as well. A call that was interrupted without an approval cannot continue later, because nothing kept its values.
- Only the arguments are hidden. Text the user or the model writes, what the tool returns or logs, and what it sends to other services stay as they are, so do not return a sensitive value. The runtime removes the exact values from errors the tool throws, but not a changed form of them, such as an IBAN with spaces added.
- It covers the calls an agent makes. A workflow step that runs the tool keeps its input as it is.
- A host with its own `requestToolApproval` gets the names in `request.sensitiveArguments` and must hide the values itself.

### Approval rules for a whole agent

`toolApproval` on an agent adds approval to every tool call the agent makes: its own tools, project and host
tools, and MCP and other remote tools, including tools that ask for no approval themselves. Each rule matches
calls by tool name, where `*` matches any run of characters, or by `destructive: true`, names its approvers, and
can set `stepUpSeconds`, `quorum`, `expiresInSeconds` and `escalation`. A rule that names no approvers fails when the agent is
defined, as a tool's `approval` does:

```ts
import { agent } from "veryfront/agent";
import { role } from "veryfront/tool";

export default agent({
  id: "treasury",
  toolApproval: [
    { tools: ["transfer_*", "payments__*"], approvers: [role("admin")] },
    // Only admins can approve a destructive transfer because both rules name them.
    { destructive: true, approvers: [role("admin"), role("owner")] },
  ],
});
```

`destructive: true` matches every tool except one annotated `readOnlyHint: true` or `destructiveHint: false`; as
in MCP, a tool without annotations counts as destructive.

Rules only tighten. When several rules match a call, and when the tool has its own `approval`, they combine:
the shortest step-up and wait apply, and only approvers every one of them names may approve. An escalation adds
only people every one of them lets decide by then, at the latest `afterSeconds`. A call matched by
two rules that share no approver is refused. The call still asks once. Rules are plain data, so they apply the
same way when the agent runs on Veryfront. To decide per call from the input, give the tool its own approval
function.

### Gate MCP server tools

Tools from an agent's `mcpServers` use the same approval flow. Set
`toolPolicy.approval` on the server to `"always"` or `{ tools: [...] }`, and
name who approves in `toolPolicy.approvalPolicy`: `approvers`, and optionally
`stepUpSeconds`, `quorum`, `expiresInSeconds`, and `escalation`. The checker sees `Approve <tool> on <server>`, and the
approval request carries the server id in `request.mcpServerId`. A denied call
never reaches the MCP server, and a host without `requestToolApproval` refuses
every gated call. See
[Agent service runtime](./agent-service-runtime.md#require-approval-for-mcp-tool-calls).

## Writing good descriptions

The `description` field is what the model reads to decide when to call your tool. Be specific, and use `.describe()` on schema fields to help the model understand what to pass:

```ts
import { defineSchema } from "veryfront/schemas";

export default tool({
  description: "Search the product catalog by name, category, or price range",
  inputSchema: defineSchema((v) =>
    v.object({
      query: v.string().min(1).describe("Search term"),
      category: v.string().optional().describe("Product category filter"),
      maxPrice: v.number().optional().describe("Maximum price in USD"),
    })
  )(),
  execute: async ({ query, category, maxPrice }) => {/* ... */},
});
```

## Returning errors

Throw from `execute` to signal an error. The agent sees the error message and can retry or respond accordingly:

```ts
import { defineSchema } from "veryfront/schemas";

export default tool({
  description: "Look up a user by email",
  inputSchema: defineSchema((v) =>
    v.object({
      email: v.string().email().describe("User email address"),
    })
  )(),
  execute: async ({ email }) => {
    const user = await db.users.findByEmail(email);
    if (!user) throw new Error(`No user found with email ${email}`);
    return { id: user.id, name: user.name };
  },
});
```

## Tools with context

The `execute` function receives an optional second argument with runtime context:

```ts
import { defineSchema } from "veryfront/schemas";

export default tool({
  description: "List repos for the current account",
  inputSchema: defineSchema((v) =>
    v.object({
      sort: v.enum(["created", "updated"]).default("updated")
        .describe("Repository sort order"),
    })
  )(),
  execute: async ({ sort }, context) => {
    const accountId = typeof context?.accountId === "string" ? context.accountId : "anonymous";
    return await fetchRepos(accountId, { sort });
  },
});
```

| Context field | Type          | Description                                     |
| ------------- | ------------- | ----------------------------------------------- |
| `agentId`     | `string`      | ID of the agent that called the tool            |
| `projectId`   | `string`      | Current project identifier                      |
| `runId`       | `string`      | Current agent run identifier                    |
| `toolCallId`  | `string`      | Current tool call identifier                    |
| `blobStorage` | `BlobStorage` | Blob storage access (if configured in workflow) |
| custom fields | `unknown`     | Host-provided application metadata for the tool |

Pass context from the API route:

```ts
// app/api/ag-ui/route.ts
import { createAgUiHandler } from "veryfront/agent";

export const POST = createAgUiHandler("assistant", {
  context: {
    accountId: "account-123",
  },
});
```

## Inline tools

For one-off tools that don't need auto-discovery, define them inline:

```ts
import { agent } from "veryfront/agent";
import { defineSchema } from "veryfront/schemas";
import { tool } from "veryfront/tool";

export default agent({
  system: "You are a math tutor.",
  tools: {
    calculate: tool({
      description: "Evaluate a math expression",
      inputSchema: defineSchema((v) =>
        v.object({
          expression: v.string().describe("Math expression to evaluate"),
        })
      )(),
      execute: async ({ expression }) => ({
        result: evaluateMathExpression(expression),
      }),
    }),
  },
});
```

`evaluateMathExpression` is your own validated math evaluator. Avoid passing
free-form input into `eval()` or `Function()`.

## Verify it worked

Restart `veryfront dev` after creating the tool file. To run the tool by
itself, expose a small debug API route:

```ts
// app/api/debug/tools/route.ts
import { toolRegistry } from "veryfront/tool";

export async function POST(request: Request) {
  const { name, input } = await request.json();
  const result = await toolRegistry.get(name)?.execute(input);
  return Response.json(result);
}
```

```bash
curl -X POST http://localhost:3000/api/debug/tools \
  -H "Content-Type: application/json" \
  -H "Cookie: __Host-vf_csrf=local-check" \
  -H "x-csrf-token: local-check" \
  -d '{"name":"getWeather","input":{"city":"Berlin"}}'
```

A working tool returns the JSON your `execute` function produced. Remove the
debug route before deploying.
