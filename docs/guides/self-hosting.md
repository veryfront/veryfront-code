---
title: "Self-host Veryfront Code"
description: "Build and run a Veryfront project in your own environment."
order: 490
---

Self-host Veryfront Code in your own cloud, private network, or on-premises
environment. Self-hosting does not require a Veryfront account.

Self-hosted projects can use OIDC application auth with the same declarative
`security.auth.oidc` config used in Cloud. If a reverse proxy already
authenticates users, use `security.auth.trustedProxy` only when the runtime
origin is reachable solely from trusted peers and the proxy strips incoming
identity headers before setting its own. See
[Application authentication](./application-auth.md).

## Prerequisites

- A project that passes the [Local quickstart](../getting-started/quickstart.md).
- Inference available from a provider API, an OpenAI-compatible service, or a
  built-in local model. See [Providers](./providers.md).
- A host that supports the current Node.js LTS, Deno, Bun, or containers.

Set `VERYFRONT_API_URL` before startup to use your own API. HTTP works only
for that configured origin and port. Project `.env` files and later writes cannot
enable it. Use HTTPS unless the API is on a private network you control.

## Check capability support

Choose substitutes for managed capabilities before you deploy.

| Capability                                 | Self-hosted support                     | Requirement                                                               |
| ------------------------------------------ | --------------------------------------- | ------------------------------------------------------------------------- |
| Pages, API routes, AG-UI, tools, and MCP   | Supported                               | Run the project with `veryfront serve`.                                   |
| Direct provider inference                  | Supported                               | Set the selected provider key or configure an OpenAI-compatible endpoint. |
| Local agent delegation with `delegates`    | Supported                               | Delegates run in the application process.                                 |
| Workflows                                  | Supported                               | Use the in-memory backend or configure Redis for shared durable state.    |
| Source-controlled project knowledge        | Supported                               | Use the local project directory and the project knowledge tools.          |
| Integration tools                          | Supported subset                        | Use a local catalog source or a managed backing API.                      |
| Sandbox sessions                           | Requires a backing API or service layer | Configure authenticated sandbox session APIs.                             |
| Your own isolated executors                | Not supported                           | Run each project as its own deployment to separate projects.              |
| Veryfront Cloud routing, storage, and runs | Requires Veryfront Cloud                | These capabilities depend on project and control-plane context.           |

## Configure local integrations

Allow local integration credentials in the host process before you materialize
any local source, including the catalog source and the Salesforce and Outlook
service-account sources below:

```dotenv title=".env"
VERYFRONT_HOST_ALLOW_LOCAL_INTEGRATION_CREDENTIALS=1
```

This is a host-owned capability. Project environment overlays cannot enable it.
Leave it unset on shared or proxy runtimes. Without it, both sources refuse to
list or execute a tool. If you already run a local source, set this variable
before you upgrade, or discovery starts failing. Veryfront does not infer the
deployment shape. Setting this exact variable authorizes the current non-proxy
process.

Local integration credentials are unavailable inside an effective isolated
worker. The `WORKER_ISOLATION_ENABLED=1` master switch enables no surface by
itself, but an enabled isolation surface runs its project worker with the Deno
`env` permission denied. That worker cannot read this grant or any host
credential. Run local integration sources outside effective isolated worker
surfaces.

A server in proxy mode that does not run project code itself needs
`WORKER_ISOLATION_PROCESS=1` when an isolation surface is on, and does not start
without it. The project worker then runs in a process of its own. This works on
the Deno and compiled servers.

On such a compiled server, set `VERYFRONT_MODULE_LOAD_GUARD=report` to log each
module outside the server release that the server process imports, requires or
starts as a worker. Set it to `block` to refuse those modules. It is off by
default, and `block` stops startup where it cannot apply.

With `WORKER_ISOLATION_API=1`, API routes run in the project worker, but the
project's agents stay registered in the host process. A route that serves an
agent by id, such as `createAgUiHandler("assistant")`, resolves its `context`
and runs its `beforeStream` in the worker. It then hands the request to the
host, which runs the agent and streams the AG-UI response. The `onComplete` and
`runtimeRestrictions` options, and injected tools with a `sessionManager`, are
not supported there. An isolated route that uses them answers `501`.

The `context` value and the result of `beforeStream` must be plain data, or the
route answers `500`. `beforeStream` can return text, tool, image and file message
parts. The 10 MiB limit includes messages edited in place. The host checks
the agent and requested model before the worker calls the `context` function
or `beforeStream`. It checks the request again before starting the agent.

A server that many projects share runs such an agent only with
`WORKER_ISOLATION_AGENTS=1` and in a process of the project's own, as described
below. Without them the route answers `503`. An agent with settings the project
worker cannot provide answers `501`, and the host's log names them.
Of the route's `context`, and of a `context` that `beforeStream` returns, only
`userId` reaches the run there; the server sets everything else.

With `WORKER_ISOLATION_AGENTS=1`, the project worker evaluates agent, tool and
prompt modules. The host runs the agent loop, model calls and tool approvals.
Each project tool call starts a fresh worker. Allow for startup time on every
call. Module-level counters, caches and connection pools do not carry over.

Concurrent calls share the project's worker and CPU limits. On a server with
one CPU and the default limits, the calls run one at a time. Queue time counts
toward the 30-minute tool deadline. A full queue rejects the call. The run can
cancel a queued call before it starts. On cancellation, a running tool has up
to `WORKER_STREAM_CANCEL_GRACE_MS` to finish cleanup before the worker stops.

An agent run fails with an error that names the setting when the agent,
one of its tools or an agent it delegates to
uses something the worker cannot provide yet: `resolveModelTransport`, a sandbox
endpoint, an invalid `delegatedIntegrationTools` list, or `securityMiddleware`
with `input` rules inside `middleware`.

Tools can call the integration tools they name in `delegatedIntegrationTools`
with `runRemoteIntegrationTool`, and list them with
`getRemoteIntegrationToolDiscovery`. The host sends each call as the run that
made the tool call. It uses the host's record of the run, project and agent,
and ignores ids that the tool passes in the call's context. The integration API
decides whether the run may use the tool and whether the call is approved, as
it does without project workers. The host sends each call once.

Unless its `retryIf` allows it, a workflow step that runs a tool is not retried
when:

- a call of that tool was sent, may have run, and failed with an error that the
  tool does not handle;
- the tool's process stops after the tool sent a call that the integration API
  did not refuse; or
- the step times out during a call.

An agent step that times out can be retried, and the agent can then send the
call again, as without project workers.

Two things differ from code that runs without project workers:

- A tool can only call the names in its own `delegatedIntegrationTools`. Any
  other name is refused, with an error that names the tool and this setting.
- Only the code of a tool that an agent calls, or that a workflow step names by
  its id, such as `tool: "report"`, can use integration tools this way. A tool
  object in a step runs with the workflow's code. In tasks, workflow code,
  evals, tool tests, hooks, agent middleware, prompts, resources, `approval` functions and
  functions in `mcpServers`, a call fails with an error that says so,
  `getRemoteIntegrationToolDiscovery` returns the status `unavailable`, and
  `getRemoteIntegrationToolDefinitions` returns an empty list.

A call whose context has an `authToken` of the project's own does not go through
the host.

`mcpServers` works with the URL, headers, bearer token and `toolPolicy` of up to
32 servers. The host connects to them, so the rules for
[MCP servers on a private network](./agents.md#mcp-servers-on-a-private-network)
apply. One page of a server's tool list can be up to 2 MiB, and the whole list up
to 4 million characters. A `veryfront-api` entry cannot set its own `id`. An empty
list turns the default Veryfront API tools off.

Use a function for a token, header or URL that comes from an environment variable:
`token: () => getEnv("DOCS_TOKEN") ?? ""`. Environment variables are not available
while a module loads, so a fixed value read from one is missing. The run fails if a
fixed `auth`, token or header value is `undefined`, or if `auth` has an empty token
or no headers. A missing value inside a template string is not detected:
`Bearer ${token}` becomes the text `Bearer undefined`.

The host calls the functions of all servers together when it lists their tools, and
those of one server when it calls a tool there. Before a call, it lists the tools
again to find the server. Each of these requests starts one fresh worker, so a token
that a function keeps in a variable is not there the next time. Name few servers in
an agent that calls many tools. A function receives the `context` that a hook
receives, and what it returns must meet the rules for fixed values.

A function has 10 seconds. The functions of one listing have 60 seconds in total,
with the wait for a free worker. One that never yields, such as an endless loop, also
stops the other functions of its listing. Such a worker is stopped after 20 seconds.

When a function fails, gives an empty token or gives another value that is refused,
its server is unavailable. The same happens with a fixed token or header that cannot
be sent, such as one with a line break. A listing leaves the server's tools out and
the run goes on. A call of a tool looks through the servers in their order, so it
fails when a server before the tool's own is unavailable. The host's log names the
server and the setting. It leaves out the value and the error of the function,
because they can contain a credential.

A tool's `approval` function works. The host calls it in a fresh worker for each
call, before the tool starts. It may take up to 60 seconds, after a wait of up to 60
seconds for a free worker. It receives what it receives elsewhere: see
[Tools](./tools.md). The host checks the answer and asks the approvers. Rules of the
agent and the platform apply as well. The call is refused when the function fails,
takes too long or gives no valid answer. A tool that replaces the `execute` function
that `tool()` made still cannot use an `approval` function.

`sandbox` can name an existing sandbox by `id`, and the agent's own project by
`projectId`. The setting applies to hosted runs of an agent that selects the
`bash` tool. The host looks the sandbox up with the credential of the run when
such a run starts. The run fails if the sandbox belongs to another project, is
private to one person or cannot be found. In any other run the setting has no
effect, and nothing is looked up.

`memory`, `edge`, `projectContext` and `environmentContext` work when their
values are valid plain data. The run fails with the same error for any other
value, such as an unknown `memory` type.

`onToolResult`, `resolveRuntimeState` and `outputSchema` work. Each call of a hook
and each check of an answer starts a fresh worker, and may take up to 60 seconds.
What a hook or a schema returns must have a JSON form and stay within the size
limits of other results. For example, a schema whose transform returns a `Date`
fails the run.

A hook receives the request without credentials. Its `context` holds the fields a
tool receives. It does not hold other fields a caller added, nor the `threadId`,
`state`, `context` and `forwardedProps` of an AG-UI run. Fields that
`resolveRuntimeState` adds to `context` reach the later hooks and tools of the run.
The run fails with an error that names the field when the hook changes a field the
server sets, such as `userId` or `projectId`, or sets one of the AG-UI fields that
the run already has. Return new state instead
of changing the messages, the tool result or a value in `context` in place: such a
change fails the hook. A tool gets a copy of the added fields, so its changes to
them do not reach the run.

`middleware` works. All middleware of an agent runs in the project worker for the
whole turn, in its order. The host goes on with the turn when it calls `next()`, and
runs the model and the tools. These limits apply:

- The input, the messages and the response must have a JSON form of at most 10 MiB.
  A message the middleware changes counts as a new message.
- `context.data` holds the fields a hook receives. Reading another field of the caller
  fails the turn with an error. So does copying all of `context.data` while the caller
  added such a field. A copy leaves out the fields the server sets and does not send,
  without an error.
- Change the input before you call `next()`. A later change gives no error, and does not
  reach the model or the memory.
- Changing `context.data` in place fails the turn with an error. A change made after the
  call of `next()` gives no error, and does not reach the tools. To pass a value to
  later middleware, replace `context.data`. As in one process, the model and the tools
  do not get the replacement.
- If the host cannot take the input that middleware changed, the turn fails, also when
  the middleware catches the error of `next()`.
- `securityMiddleware` with `input` rules is refused. Use the agent's `security`
  setting, or check `context.input` in your own middleware.
- The middleware may run for 60 seconds in a turn, with the wait for its worker and
  without the time `next()` takes.
- An error the middleware throws keeps its name and message, not its class or its
  other fields. An error of the turn that it does not catch stays the same.
- The middleware has to wait while `next()` runs. If a worker uses more than five
  seconds of CPU time within a minute although all its turns wait, the server stops it,
  and those turns fail. Short work of other turns does not count. Without `WORKER_ISOLATION_PROCESS=1` the server cannot measure this,
  and only stops a worker whose code never gives way, such as an endless loop without
  `await`.
- Middleware can answer before its `next()` does, for example after a timeout of its
  own. The answer counts, and the server stops the model and the tools. In one process
  they would go on. The server waits up to ten seconds for a tool that does not stop.
  As in one process, a stream that already sent text of the model does not get the
  text of this answer.
- In one answer, the messages and values that the middleware changed can have up to
  100,000 JSON values together. A short text message has about seven.
- If the worker stops during a turn, the model and the tools stop and the run fails.
  The turn is not repeated, because a tool may already have acted.

Turns on one server share the state of their middleware, such as the counters of
`rateLimitMiddleware` and `costTrackingMiddleware` and the answers of
`cacheMiddleware`. Tools, hooks and routes do not see that state. It is lost when no
turn used it for five minutes, when the server needs the room, when the worker stops
and when a new version of the project is deployed. Without `WORKER_ISOLATION_PROCESS=1`
it is also lost when the worker reaches its limit of age or requests. Don't rely on
it for a hard limit over hours or a day, such as the `daily` limit of
`costTrackingMiddleware`.

If an agent names an unknown tool, check the server log for the available tool
names. Visitors receive a general configuration error in the AG-UI stream.

Use project-specific names such as `lookup.progress` for tool data events.
The worker rejects event types and names reserved for the server, including
`veryfront.*`, AG-UI run events and native event names such as `tool-call-status`.
Put model details in the payload of a named event. The server uses the
top-level `model` field of unnamed events for run metadata.

Knowledge search and the sandbox API work in a tool: the host sends their
requests with the credential of the run. Output of a sandbox command arrives
when the command ends. A tool cannot open a direct connection to a sandbox.
A tool can use `createIntegrationClient` with a credential of its own. When the
tool call was approved, the host names that call on the integration calls the
tool makes while it runs.
In a run of a deployed project, an approved call of a project tool runs only
after the platform confirms its start. Without that confirmation, for example
from a platform that does not support it, the call fails and the tool does not
run.

Set `CONFIRM_APPROVED_TOOL_STARTS=1` to require the same confirmation for
approved calls that run in the server, without `WORKER_ISOLATION_AGENTS`. It is
off by default. Turn it on only with a platform that supports confirmed starts.
Calls approved in the local chat of `veryfront dev` or through your own approval
store need no confirmation.

When an approved start cannot be confirmed, the agent receives a warning that
the call may already have run. Check the outcome before requesting another
approval.

Project environment variables are available while a tool, a `system` function, an
`approval` function, a middleware or a function in `mcpServers` runs, not while a
module loads.

The host lists agents, and shows the metadata of one, from what the worker
describes. When the worker cannot describe an agent or prompt module, these
requests answer `503` instead of leaving it out. A module whose own code fails
to load is left out, as it is without the setting. A prompt's content cannot be
read while the setting is on; the `suggestion` of a prompt is still shown.

A direct run of one tool checks its visibility, its required environment
variables and its approval in the host before the worker runs it. It is not
repeated when the worker stops before it answers, because the tool may already
have acted. A call that needs an approval is refused, because a direct run cannot
ask for one. A channel message to an agent that the worker cannot run is refused
with an error that names the setting.

With `WORKER_ISOLATION_MIDDLEWARE=1`, a server that may not run project code
itself runs the project's root `middleware.ts` in the project worker, in a
process of its own. Without it, such a server answers `503` for a project that
has middleware. The middleware behaves as it does elsewhere, with these limits:

- It must start reading the request body before it calls `next()`.
- It can read at most 10 MiB of a body, and return at most 10 MiB of its own. A
  body it passes on has no limit.
- A response body it transforms is sent when it is complete, not as a stream.
- It may run for 30 seconds, without the time `next()` takes.
- A response it clones is read in full, so the size and time limits apply to it.
  Don't clone an event stream.
- If a handler behind `next()` fails and the middleware catches the error, the
  error has a general message. An error it does not catch stays the same.
- Values in its memory, such as counters, are lost when its worker is replaced.
- A request counts against the project's limit of active middleware requests
  until `next()` answers.
- If the worker stops or runs out of time, the server answers `503`.

`WORKER_MAX_POOL_SIZE` applies once to all middleware and once to all other work, so
a server holds at most twice as many regular workers, or three with a size of 1. Root middleware and agent
middleware share their part:

- Agent middleware gets at most half of it, rounded up. Root middleware gets at most
  all but one.
- One project gets at most one worker less than each of these limits, and one less than
  both groups together have, so that other projects can run. In each group it also gets
  no more than `WORKER_MAX_PER_PROJECT`. With a size of 1 or 2 one project can take
  them all.
- Each group always has one worker, also with a `WORKER_MAX_POOL_SIZE` of 1.

| `WORKER_MAX_POOL_SIZE` | Agent middleware | For one project | Root middleware | For one project | All middleware |
| ---------------------- | ---------------- | --------------- | --------------- | --------------- | -------------- |
| 5                      | 3                | 2               | 4               | 3               | 5              |
| 20 (default)           | 10               | 4               | 19              | 4               | 20             |

API routes behind middleware also need `WORKER_ISOLATION_API=1`.

A turn of an agent with middleware counts against the project's limit of active
requests (`WORKER_MAX_ACTIVE_PER_PROJECT`, 8 by default) until it ends, apart from the
tool calls of the turn. An agent it delegates to needs a place of its own if it has
middleware too. A turn that finds no place within ten seconds fails as overloaded
before any of it runs. While a worker finishes the turns of an earlier release, new
turns need a second one. So use a `WORKER_MAX_POOL_SIZE` of at least 5 and a
`WORKER_MAX_PER_PROJECT` of at least 2.

When all regular slots are busy, the pool can start one extra process to describe
agent modules for waiting routes. All projects share this slot. Agent runs and tool
calls use the regular limits.

The project worker also runs the project's tasks. A module's tasks are listed
without the project's environment variables, so which tasks it exports cannot
depend on them. The host starts their child
runs, sends their knowledge and sandbox requests, and records their steps. In
the worker, `ctx.dataDir` is not set, and a task that calls a Veryfront Cloud
model through an agent fails with an error that names the reason. Use
`ctx.runChild` to run an agent from a task.
One server runs up to eight tasks of a project at a time, and fewer when they
come from different releases or environments. A run that finds no room within ten
seconds fails and can be retried. A task that waits for its child runs keeps its
place.

The project worker runs the project's evals too: it loads their datasets and
runs their metrics and checks. The host calls the eval's agent or tool and the
models of judges, reads dataset files, and stores the report. A dataset file
must be inside the project and not a link. The file, and the recorded result of
each case, may hold up to 10 MiB, and all results of a run up to 32 MiB: the
case that goes over a limit ends the run. Evals are listed without the project's
environment variables, as tasks are. An eval whose own code calls a Veryfront Cloud model through an
agent fails with an error that names the reason. Use an eval of that agent.
A tool that calls such an agent fails the same way.

With `WORKER_ISOLATION_WORKFLOWS=1`, which also needs
`WORKER_ISOLATION_AGENTS=1`, the project worker runs the code of the project's
workflows: their schemas, inline tools and functions. The host keeps the state
of a run, decides which step comes next, and handles waits, approvals and
retries. Workflows are listed without the project's environment variables, so
their ids cannot depend on them. These limits apply:

- What a function receives and returns must be plain data. Dates and other
  objects arrive as their JSON form.
- One call of a function carries at most about 10 MiB, including the context of
  the run. A long loop adds the results of all its iterations to that context.
- The runs of a project share half of `WORKER_MAX_ACTIVE_PER_PROJECT` calls to
  the worker at a time, which is four by default. More wait for their turn, also while the
  project's workers are busy. That time counts towards the timeout of a step.
- A check of a run's input or of an approval waits for up to five minutes. Then
  the run can be started again, or the approval answered again.
- A function must not wait for another workflow run of the project. It holds its
  call while it waits, and the other run may need it.
- If the worker stops during a call, the call may already have had an effect,
  so it is not repeated and the run fails. An approval stays open when its
  answer could not be checked.
- `introspect` has no effect on a workflow whose steps are a function.

A server that many projects share lists agents, runs single tools, and runs tasks,
evals and workflows only in a process of the project's own: also set
`WORKER_ISOLATION_PROCESS=1` and `WORKER_ISOLATION_PROCESS_LAUNCHER`. Without
them, these requests fail with an error that names the settings.

The host evaluates no other project primitive while `WORKER_ISOLATION_AGENTS` is
on: runs of workflows fail with an error unless `WORKER_ISOLATION_WORKFLOWS` is
on too, and resources, schedules and webhooks are not found.

For supported fixed REST tools, create a local source with the exact canonical
tool IDs the application grants:

```ts
import { createLocalIntegrationToolSource } from "veryfront/integrations";
import { loadRemoteToolsFromSource } from "veryfront/tool";

const source = createLocalIntegrationToolSource({
  tools: ["salesforce__find_customer"],
});
const integrationTools = await loadRemoteToolsFromSource(source);
```

Pass `integrationTools` to an agent's `tools` option. The source resolves
credentials from the project environment by default and never sends them to
Veryfront. Managed per-user OAuth and connector features outside the supported
local subset still require the configured API layer.

## Run Salesforce integration tools locally

[Set up Salesforce](./integrations/salesforce.md#use-a-service-account) covers credentials and the complete local agent example.

The Salesforce service account source runs the catalog's fixed Salesforce
REST tools without a backing API.

Use a dedicated Salesforce integration user and External Client App with the
OAuth client credentials flow. Existing Connected Apps remain supported. Set
these values in the project environment used by the self-hosted runtime:

```dotenv title=".env"
SALESFORCE_SERVICE_ACCOUNT_CLIENT_ID=<CLIENT_ID>
SALESFORCE_SERVICE_ACCOUNT_CLIENT_SECRET=<CLIENT_SECRET>
SALESFORCE_SERVICE_ACCOUNT_LOGIN_URL=https://<MY_DOMAIN>.my.salesforce.com
```

The login URL must be the target org's My Domain HTTPS origin. Generic
`login.salesforce.com` and `test.salesforce.com` endpoints are rejected.

Create one materialized tool map for each agent boundary and enumerate the
exact tools that agent can use:

```ts title="lib/case-ingest-salesforce-tools.ts"
import { createSalesforceServiceAccountToolSource } from "veryfront/integrations";
import { loadRemoteToolsFromSource } from "veryfront/tool";

const salesforceSource = createSalesforceServiceAccountToolSource({
  allowedTools: [
    "salesforce__get_case",
    "salesforce__list_case_activity",
    "salesforce__list_cases",
  ],
});

export const salesforceTools = await loadRemoteToolsFromSource(salesforceSource);
```

Pass the materialized tools through the agent's public `tools` field:

```ts title="agents/case-ingest.ts"
import { agent } from "veryfront/agent";
import { salesforceTools } from "../lib/case-ingest-salesforce-tools.ts";

export default agent({
  id: "case-ingest",
  name: "Case ingest",
  model: "openai/gpt-5",
  system: "Read and normalize Salesforce cases.",
  tools: salesforceTools,
});
```

Credentials stay in the local runtime process. Tool discovery exposes only tool names,
descriptions, and input schemas. Credential resolution happens when a tool
executes, and requests go directly to the configured Salesforce org through
an origin-bound outbound transport. Credentials do not enter prompts, tool
metadata, URLs, logs, or project files.

The source does not implement interactive user OAuth. Use the managed backing
API when each tool call must use an individual user's Salesforce connection.

## Run Outlook integration tools locally

Outlook supports two access modes outside Veryfront Cloud. App-only access is
the preferred mode:

- **App-only access** uses Microsoft Entra client credentials and reads one
  configured mailbox. Use it for unattended ingestion, scheduled runs, and
  other project-owned automation.
- **Delegated access** signs in a user with your own Entra app through the
  scaffolded Outlook OAuth template. Use it when each action must run as that
  user.

For app-only access, register an Entra app in the target tenant and grant it
the Microsoft Graph **application** permissions for the tools you list. Grant
only what those tools need:

| Tools                                                                | Application permission      |
| -------------------------------------------------------------------- | --------------------------- |
| Read mail, such as `outlook__list_emails` and `outlook__get_email`   | `Mail.Read`                 |
| Change mail, such as `outlook__move_email` and `outlook__flag_email` | `Mail.ReadWrite`            |
| Send mail, such as `outlook__send_email` and `outlook__reply_email`  | `Mail.Send`                 |
| Read calendars, such as `outlook__list_events`                       | `Calendars.Read`            |
| Change calendars, such as `outlook__create_event`                    | `Calendars.ReadWrite`       |
| Read categories, such as `outlook__list_categories`                  | `MailboxSettings.Read`      |
| Change categories, such as `outlook__create_category`                | `MailboxSettings.ReadWrite` |

An administrator must grant consent for application permissions. Restrict the
app to the configured mailbox with Exchange Online RBAC for Applications or an
application access policy, because an unrestricted application permission
covers every mailbox in the tenant.

Set these values in the project environment used by the self-hosted runtime:

```dotenv title=".env"
OUTLOOK_SERVICE_ACCOUNT_CLIENT_ID=<CLIENT_ID>
OUTLOOK_SERVICE_ACCOUNT_CLIENT_SECRET=<CLIENT_SECRET>
OUTLOOK_SERVICE_ACCOUNT_TENANT_ID=<TENANT_ID>
OUTLOOK_SERVICE_ACCOUNT_MAILBOX=intake@example.com
```

The tenant must be a tenant ID or verified domain. Multi-tenant aliases such as
`common` are rejected. The mailbox must be its user principal name or Entra
user ID. Graph does not resolve an SMTP address that differs from the user
principal name. A missing or invalid value fails with an error that names the
variable, before any request is sent.

Create a source with the exact Outlook tools the agent can use:

```ts title="lib/mail-intake-outlook-tools.ts"
import { createOutlookServiceAccountToolSource } from "veryfront/integrations";
import { loadRemoteToolsFromSource } from "veryfront/tool";

const outlookSource = createOutlookServiceAccountToolSource({
  allowedTools: [
    "outlook__list_emails",
    "outlook__get_email",
    "outlook__list_attachments",
    "outlook__get_attachment",
  ],
});

export const outlookTools = await loadRemoteToolsFromSource(outlookSource);
```

Every Microsoft Graph request targets `/users/<MAILBOX>`, never `/me`. Catalog
tools whose path is `/users/{mailbox}/...`, such as
`outlook__list_shared_mailbox_emails`, are bound to the configured mailbox and
take no `mailbox` input. Other tools that let the caller choose another
mailbox, including the free/busy tools `outlook__get_schedule` and
`outlook__find_free_time`, are rejected, and so are delegated-only operations
such as `outlook__find_meeting_times`. Tools that change
mailbox or calendar state, such as `outlook__move_email`, are rejected unless
you also pass `allowWrites: true`. `allowWrites` covers every listed write
tool, including `outlook__send_email`, which sends mail as the mailbox. List
only the write tools the project needs.

Each tool request and response is limited to 4 MiB in total, which fits base64
attachment content up to the 3 MB Microsoft Graph inline limit. Larger content
fails with `local-integration-request-invalid` on upload, or
`local-integration-response-invalid` from `outlook__get_attachment`. Agent runs
on the managed hosted executor still limit each whole tool result to just under
1 MiB, so there `outlook__get_attachment` returns attachments up to about 750 KB.

To read a larger attachment in project code, call `readAttachment` on the
source. It requires `outlook__get_attachment` or
`outlook__get_shared_mailbox_attachment` in `allowedTools`, and returns the raw
bytes from Graph `/$value` instead of base64 JSON, up to 32 MiB. A larger
attachment fails with `local-integration-response-invalid`; it is never
truncated. Pass the bytes to `planFileParts`, which reports every file it
leaves out:

```ts title="lib/read-attachment.ts"
import { createOutlookServiceAccountToolSource } from "veryfront/integrations";
import { planFileParts } from "veryfront/llm";

const outlookSource = createOutlookServiceAccountToolSource({
  allowedTools: ["outlook__get_attachment"],
});

export async function attachmentParts(messageId: string, attachmentId: string, filename: string) {
  const content = await outlookSource.readAttachment({ messageId, attachmentId });
  return planFileParts({
    files: [{ bytes: content.bytes, filename, mediaType: content.contentType }],
    maxFileBytes: 10 * 1024 * 1024,
  });
}
```

The source exchanges the client secret at
`login.microsoftonline.com/<TENANT_ID>` for a Graph token and keeps that token
in process memory until shortly before it expires. It stores no refresh token
and writes nothing to disk. Changing any credential variable mints a new token,
so rotate the client secret in Entra and then update the project environment.
Concurrent tool calls share one token request. When Graph rejects a token with
HTTP 401, the source drops it and retries the call once with a new token. A
rejected token request fails with an error that names the credential
variables.
Requests go only to Microsoft origins and never to Veryfront APIs.

This source runs only in your own process. In a run on Veryfront Cloud, use
the hosted `outlook__upload_attachment` tool for a large attachment instead. It
returns an upload reference, not bytes: the API downloads the attachment with
the project's Outlook connection, saves it to project uploads, and returns
`upload_id`, `file_name`, `content_type` and `size`. Delegated connections and
app-only access to the configured mailbox both work. Attachments up to 25 MiB
fit; a larger one fails with an error that names the size and the limit. Pass
`project_reference`, `message_id`, `attachment_id`, and the destination upload
path as `file_path`. An existing upload at that path is returned as is, without
a new download. The tool needs `outlook__get_attachment` enabled for the
project, and the caller needs write access to project uploads.

## Build the project

```bash
veryfront build
```

The build writes browser assets to `dist/`. API routes, agents, workflows, and
tasks remain in the project source.

## Test the production server

```bash
veryfront serve
```

Open [http://localhost:3000](http://localhost:3000) and confirm the app works
with the production build.

To use the Veryfront Cloud AI Gateway with `serve`, set both the credential and
project in the server environment:

```bash
export VERYFRONT_API_KEY="<API_KEY>"
export VERYFRONT_PROJECT_SLUG="<PROJECT_SLUG>"
veryfront serve
```

`VERYFRONT_API_TOKEN` remains supported and takes precedence over
`VERYFRONT_API_KEY`. `serve` does not load the stored login or local project
link that `veryfront dev` uses. A direct provider key, such as
`OPENAI_API_KEY`, does not need a Cloud project. See [Providers](./providers.md).

## Create a container

You must ship the whole project directory, not just `dist/`. Add a
`.dockerignore` so local dependencies, credentials, and build state stay out of
the image:

```text title=".dockerignore"
.env
.env.*
!.env.example
.git
.veryfront
node_modules
```

Add this `Dockerfile`:

```dockerfile
FROM node:22-slim

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build

EXPOSE 3000
CMD ["npm", "start"]
```

`npm ci` installs the project-local Veryfront CLI from the lockfile before the
image builds the app. Copying the package files first also lets Docker reuse the
dependency layer when only application code changes.

Create `.env` with the runtime credentials. Do not commit this file:

```dotenv title=".env"
OPENAI_API_KEY=<API_KEY>
```

Replace `<API_KEY>` with your OpenAI API key before you run the container or
Kubernetes commands.

Build and run the image:

```bash
docker build -t veryfront-app .
docker run --rm -p 3000:3000 --env-file .env veryfront-app
```

Set provider credentials and other secrets through the host environment. The
`.dockerignore` keeps `.env` files out of the image.

## Deploy to Kubernetes

Tag and push the image to a registry that your cluster can read:

```bash
docker tag veryfront-app <REGISTRY>/veryfront-app:<TAG>
docker push <REGISTRY>/veryfront-app:<TAG>
```

Create a namespace and a Secret from the same uncommitted `.env` file:

```bash
kubectl create namespace veryfront-app --dry-run=client -o yaml | kubectl apply -f -
kubectl create secret generic provider-credentials \
  --namespace veryfront-app \
  --from-env-file=.env \
  --dry-run=client -o yaml | kubectl apply -f -
```

Add `k8s.yaml`. Replace the image placeholder with the immutable tag you
pushed:

```yaml title="k8s.yaml"
apiVersion: apps/v1
kind: Deployment
metadata:
  name: veryfront-app
  namespace: veryfront-app
spec:
  replicas: 1
  selector:
    matchLabels:
      app: veryfront-app
  template:
    metadata:
      labels:
        app: veryfront-app
    spec:
      containers:
        - name: app
          image: <REGISTRY>/veryfront-app:<TAG>
          ports:
            - name: http
              containerPort: 3000
          envFrom:
            - secretRef:
                name: provider-credentials
          startupProbe:
            tcpSocket:
              port: http
            periodSeconds: 5
            failureThreshold: 30
          readinessProbe:
            tcpSocket:
              port: http
            initialDelaySeconds: 5
            periodSeconds: 5
          livenessProbe:
            tcpSocket:
              port: http
            initialDelaySeconds: 15
            periodSeconds: 10
---
apiVersion: v1
kind: Service
metadata:
  name: veryfront-app
  namespace: veryfront-app
spec:
  selector:
    app: veryfront-app
  ports:
    - name: http
      port: 80
      targetPort: http
```

Apply the resources and wait for the Deployment:

```bash
kubectl apply -f k8s.yaml
kubectl -n veryfront-app rollout status deployment/veryfront-app
```

When you change `.env`, rerun the Secret command above, then restart the
Deployment so new Pods read the updated values:

```bash
kubectl -n veryfront-app rollout restart deployment/veryfront-app
kubectl -n veryfront-app rollout status deployment/veryfront-app
```

Open a local tunnel to the Service:

```bash
kubectl -n veryfront-app port-forward service/veryfront-app 3000:80
```

Open [http://localhost:3000](http://localhost:3000). Add an Ingress or service
load balancer according to your cluster platform after the local tunnel works.
Keep TLS and public access policy at that boundary.

### Reach in-cluster services

Veryfront blocks outbound requests to hosts that resolve to private addresses,
which includes every Service in the cluster. Set these variables on the
Deployment, not in the project environment:

| Destination                             | Variable                                           | Value                                         |
| --------------------------------------- | -------------------------------------------------- | --------------------------------------------- |
| Model or embedding provider             | `VERYFRONT_HOST_ALLOWED_INTERNAL_PROVIDER_ORIGINS` | Exact origins, such as `http://llm:8080`      |
| Veryfront API host served over HTTPS    | `VERYFRONT_HOST_ALLOWED_INTERNAL_PROVIDER_ORIGINS` | Exact origins, such as `https://api.internal` |
| Remote MCP server or other host request | `VERYFRONT_WORKER_ALLOWED_INTERNAL_HOSTS`          | Exact DNS hostnames                           |

Both values are comma-separated. See
[OpenAI-compatible services](./providers.md#openai-compatible-services) and
[MCP servers on a private network](./agents.md#mcp-servers-on-a-private-network).

## Verify it worked

Open [http://localhost:3000](http://localhost:3000) and send a message to the
agent. Confirm the page, API route, and inference provider behave as they did
under `veryfront serve`.

Deploy the same container to any environment that can run it. The runtime does
not require Veryfront Cloud.

For production server options, see the
[Server reference](../api-reference/veryfront/server.md).
