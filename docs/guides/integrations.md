---
title: "Integrations"
description: "Agent-declared tools with optional source and project policy, first-use OAuth, and remote execution."
order: 400
---

Veryfront integrations let applications and agents call third-party services on
behalf of users. An integration has four parts: a catalog, a connection, tools,
and transport surfaces.

## The four parts

- **Catalog:** Provider metadata, setup requirements, available tools, input
  schemas, and side-effect information.
- **Connection:** The authenticated provider account used by managed execution.
  A connection can be personal to a user or shared with a project. Local
  connector credentials are resolved by the host for account-free execution and
  are not recorded in connection inventory.
- **Tools:** Provider operations such as `gmail__list_emails` or
  `salesforce__find_customer`. The catalog defines their names and schemas;
  managed connections supply provider access, while local tools use host-
  resolved credentials.
- **Transport:** REST, GraphQL, MCP, the TypeScript client, and the Veryfront
  CLI all list connections and call the same hosted tools. GraphQL and MCP
  support tool discovery, connect session creation, connection status, and
  connection deletion. REST, the TypeScript client, and the CLI can start OAuth
  directly.

The hosted API flow is `discover → connect → status → call`. No integration
policy setup is required. Every surface can select an exact connection when a
project has multiple accessible accounts. Framework tool calls inside an agent
run use the connection selected by the hosted runtime, and a `connection_id`
passed inside tool arguments is provider input rather than an account selector.

## Connector tool kinds

Connector tools can declare an optional `kind`: `read`, `write`, `payment`, or
`payment_adjacent`. Declare `payment` for actions that charge, capture, refund,
collect, authorize a payment, create a payment link or checkout, or approve pay.
Use `payment_adjacent` for actions that set a price or buy an item billed to the
account, such as a shipping label. These tools still set `requiresWrite: true`.
Writing an invoice or payment record without moving money remains `write`.

The packaged catalog preserves the declared kind. If you add or rename a payment
tool, keep its kind in `connector.json` with its endpoint and other metadata.

## Google permissions

Gmail requests `gmail.modify` for reading, drafts, sending, labels, and reversible
Trash. Permanent message and thread deletion is not exposed. Existing broader
grants remain active until the user revokes access and reconnects. Configure the
Google Cloud consent screen for the scopes your integration requests.

List and get Gmail filters with `gmail.modify`. Creating and deleting filters
require the additional `gmail.settings.basic` scope. Add it to the Google Cloud
consent screen. In a scaffolded app, set `GMAIL_FILTER_WRITES_ENABLED=true`
and restart the app. The option defaults to `false`. Hosted projects request
the scope when their tool policy allows either filter write. Reconnect Gmail
to grant the additional scope before using either tool.

To archive incoming newsletters, call
`gmail__create_filter` with these arguments.

```json
{
  "criteria": { "from": "news@example.com" },
  "action": { "removeLabelIds": ["INBOX"] }
}
```

## Calendar result pages

The endpoints for `calendar__list_events` and `calendar__list_calendars` return
a provider page object with an `items` array. If `nextPageToken` is present, pass it as
`pageToken` on the next call with the other query arguments unchanged. An empty
page can still have a continuation token. Stop when the token is absent.

Earlier versions returned only the item array. Read `items` on the page object
instead. The number of items is the current page size, not a total count.
Page-size defaults are unchanged, and free/busy results are unchanged.

The hosted tool layer may compact Calendar pages to `events` or `calendars`, with the continuation token under `pagination.nextPageToken`. Both the native page and this compact result retain their cursor in chat history.

## Make your first call

This walkthrough reads one Gmail message summary with `gmail__list_emails` and
the arguments `{"q":"in:inbox","maxResults":1}`. Each surface below runs the
same tool with the same arguments against the same connection, so you can pick
the one that fits your application. The tool is read-only.

For other failures and non-OAuth connectors, see
[Recover integration connections](./integrations/recovery.md) and
[Integration credentials and scopes](./integrations/credentials.md).

### Before you start

You need three things. None of them is created implicitly:

- **A platform credential.** A Veryfront API key or login token for a user who
  can read the project. It authenticates you to Veryfront, not to Gmail. Keep
  it server-side and never place it in prompts, tool arguments, or URLs.
- **A project.** Pass the project slug or UUID on every request. Veryfront never
  picks a project for you.
- **The API origin.** Use `https://api.veryfront.com`, or your own API origin
  for a self-hosted deployment. Use HTTPS unless the API is on a private
  network you control.

The shell examples use `curl` and `jq` and share these variables. The first line
keeps an API origin you already exported:

```bash
export VERYFRONT_API_URL="${VERYFRONT_API_URL:-https://api.veryfront.com}"
export VERYFRONT_API_KEY="<API_KEY>"
export VERYFRONT_PROJECT="<PROJECT_SLUG>"
AUTH="Authorization: Bearer $VERYFRONT_API_KEY"
PROJECT="x-veryfront-project-slug: $VERYFRONT_PROJECT"
```

For a local or private HTTP API, export `VERYFRONT_API_URL` before starting
TypeScript clients or the CLI. Only that exact origin and port are allowed;
project `.env` files and later writes cannot enable it. No broad internal-egress
override is needed, and other outbound requests keep their existing restrictions.

### Discover the tool

Use `veryfront integration get gmail --project "$VERYFRONT_PROJECT"` to read
its description, category, setup step titles, environment variable names and tool count.
When the response includes connection counts, it also prints separate project and
user summaries with connected, expired and disconnected counts.
Add `--json` for full catalog details, including setup instructions and tool metadata.

Tool discovery works before any connection exists. The response lists each
tool's `name`, `description`, and `inputSchema`. Its `x-veryfront-project-id`
header carries the project UUID that Veryfront resolved from the slug; the
second command keeps it for the call precondition:

```bash
curl -sS "$VERYFRONT_API_URL/integration-tools?integration=gmail&name=gmail__list_emails" \
  -H "$AUTH" -H "$PROJECT"
PROJECT_ID=$(curl -sS -o /dev/null -D - \
  "$VERYFRONT_API_URL/integration-tools?integration=gmail&name=gmail__list_emails" \
  -H "$AUTH" -H "$PROJECT" |
  awk 'tolower($1) == "x-veryfront-project-id:" { print $2 }' | tr -d '\r')
```

In the CLI, search the catalog by name, then use the integration name from
`data.integrations` to list its tools. Without `--json`, `integration list` and
`integration get` show the category in parentheses after the name when available. To filter by one category, run
`veryfront integration list --category communication`. You can combine
`--category` with `--search`. If no integrations match `--category`, readable output
lists the available categories from the full catalog in sorted order. JSON output
remains unchanged.

```bash
veryfront integration list --search gmail --project "$VERYFRONT_PROJECT" --json
veryfront integration tools gmail --project "$VERYFRONT_PROJECT" --json
```

Without `--json`, `integration tools` prints one line per tool before and after you
connect. Each line shows the catalog summary and any required argument names.
If the catalog has no summary, the CLI uses the tool's own description. If you see
`(requires labelId)`, include `labelId` in the JSON object you pass to
`integration call` with `--args`. Use `--json` for the full input schema.

The CLI appends `[write]` to tools classified as changing data. Read tools remain
unmarked. Tools without catalog classification, including registered MCP server tools, show
`[unknown]`. Use `--kind read` or `--kind write` to list only tools with that catalog
classification:

```bash
veryfront integration tools github --kind write
veryfront integration tools github --kind read --json
```

Both filters exclude tools without a classification, including registered MCP
server tools without a catalog entry. For connected integrations, readable output
reports how many unclassified tools were excluded. JSON output filters `data.tools`
and adds `data.excluded_unclassified` when the excluded count is above zero. Without
`--kind`, or when no tools are excluded, that key is absent. Before connection,
JSON output filters `data.catalog_tools` without adding an exclusion count. An empty
filtered array does not prove that unclassified tools are read-only.
List tools without `--kind` to see all discovery rows, or use
`integration get <integration> --json` to inspect catalog write flags.

Before you connect an integration, readable output lists the catalog tools with
the same read/write markers, followed by the command to connect. The `--kind`
filter excludes unclassified tools from `catalog_tools` and leaves `connected`
and `next_step` unchanged. Combine `--kind` with `--search` to search within the
requested kind.

Before you connect Gmail, `integration tools gmail --json` returns `tools: []` under `data`
because the project lists only tools from connected integrations. Look for
`connected: false`, read the tool definitions in `catalog_tools`, and follow
`next_step` to connect Gmail and run the command again.

The CLI omits these three extra fields if it cannot read the connections or
catalog entry, or if the integration uses project credentials.

### Connect the provider account

The first call without a connection returns a tool result with `isError: true`,
`structuredContent.error` set to `authentication_required`, and a
`structuredContent.connectUrl`. No provider request is sent. Provider consent is
a separate login to Gmail and always needs a person in a browser:

- **Local chat:** In a linked project running `veryfront dev` on localhost,
  select **Connect** on the latest message. Approve access in the default browser
  on the development machine. Once Veryfront confirms the connection, the chat
  reruns that turn in the same conversation. If the browser cannot open or
  confirmation fails, run the command on the card and select **Try again**.
- **CLI:** Run `veryfront integration connect gmail --project "$VERYFRONT_PROJECT"`.
  It opens the browser, waits at most `--timeout` seconds (default 300), and
  confirms the new connection from inventory. Add `--scope project` to create a
  shared connection instead of a personal one.
- **REST:** Call the tool without a connection selector, as shown below, and
  open `connectUrl` in a browser that is signed in to Veryfront.
- **Studio:** Use the connect card that appears in the run, or the project's
  integration settings.

The REST call below keeps `connectUrl` only when the result is
`authentication_required`. If an accessible account is already connected, the
call runs the read instead and `CONNECT_URL` stays empty. The URL is single-use
and expires, so do not log or share it:

```bash
CONNECT_URL=$(curl -sS -X POST "$VERYFRONT_API_URL/integration-tools/gmail__list_emails/run" \
  -H "$AUTH" -H "$PROJECT" -H "x-veryfront-expected-project-id: $PROJECT_ID" \
  -H "Content-Type: application/json" \
  --data '{"arguments":{"q":"in:inbox","maxResults":1}}' |
  jq -r 'if .structuredContent.error == "authentication_required"
    then .structuredContent.connectUrl else empty end')
```

The call is not retried for you. After consent, read the connection inventory
and call again. If consent is denied, cancelled, or expires, see
[Recover integration connections](./integrations/recovery.md).

### Select the connection and check readiness

Read the project's Gmail connections. Each row has an `id`, a `scope` (`user` or
`project`), a `status` (`connected`, `expired`, or `disconnected`), and a
`connection_generation_id` that changes when the account is reconnected:

```bash
curl -sS "$VERYFRONT_API_URL/projects/$VERYFRONT_PROJECT/connections?integration=gmail&limit=100" \
  -H "$AUTH"
```

The inventory is paginated. While `page_info.next` is not `null`, repeat the
request with `cursor` set to that value, so that you see every row before you
choose. `veryfront integration connections` and the TypeScript client follow
every page for you.

Copy the `id` and `connection_generation_id` of the `connected` row you want
to use:

```bash
CONNECTION_ID="<CONNECTION_ID>"
CONNECTION_GENERATION_ID="<CONNECTION_GENERATION_ID>"
```

Readiness reports whether that selection can run the tool. It reads metadata
only and never contacts Gmail:

```bash
curl -sS -G "$VERYFRONT_API_URL/projects/$VERYFRONT_PROJECT/integrations/gmail/readiness" \
  --data-urlencode "tool_name=gmail__list_emails" \
  --data-urlencode "connection_id=$CONNECTION_ID" \
  --data-urlencode "expected_connection_generation_id=$CONNECTION_GENERATION_ID" \
  -H "$AUTH" | jq '{selection: .selection.state, local: .local_eligibility.state, blockers: .local_eligibility.blockers}'
```

Continue when `selection` is `selected` and `local` is `eligible`. A `stale`
selection means the account was reconnected after you read inventory: read
inventory again rather than choosing another account.

### Call with REST

Send provider arguments in `arguments`. `connection_id` selects the account and
`expected_connection_generation_id` rejects the call before any provider request
if that account was replaced. `x-veryfront-expected-project-id` rejects the call
if the slug now resolves to a different project. All three are optional in the
API, but keep them: they make the call fail instead of running against an
account, generation, or project you did not inspect.

```bash
curl -sS -X POST "$VERYFRONT_API_URL/integration-tools/gmail__list_emails/run" \
  -H "$AUTH" -H "$PROJECT" \
  -H "x-veryfront-expected-project-id: $PROJECT_ID" \
  -H "Content-Type: application/json" \
  --data @- <<JSON | jq '{isError, fields: (.structuredContent | keys)}'
{
  "arguments": { "q": "in:inbox", "maxResults": 1 },
  "connection_id": "$CONNECTION_ID",
  "expected_connection_generation_id": "$CONNECTION_GENERATION_ID"
}
JSON
```

### Call with GraphQL

Use `projectConnections` to list Gmail connections. Pass the project slug or
UUID as `projectReference`.

```bash
QUERY=$(cat <<'GRAPHQL'
query GmailConnections($input: ProjectConnectionsInput!) {
  projectConnections(input: $input) {
    data { id connectionGenerationId scope displayName status }
    pageInfo { endCursor }
  }
}
GRAPHQL
)
jq -n --arg query "$QUERY" --arg project "$VERYFRONT_PROJECT" \
  '{query: $query, variables: {input: {projectReference: $project, integration: "gmail", cursor: null}}}' |
  curl -sS "$VERYFRONT_API_URL/graphql" -H "$AUTH" -H "Content-Type: application/json" --data @- |
  jq '{errors, connections: .data.projectConnections}'
```

If `connections.pageInfo.endCursor` is set, replace `null` in `variables.input.cursor`
with that quoted cursor and run the query again for the next page. Choose a
`connected` row from `connections.data` and copy both values from that row.

```bash
CONNECTION_ID="<CONNECTION_ID>"
CONNECTION_GENERATION_ID="<CONNECTION_GENERATION_ID>"
```

Check the selected connection with `integrationReadiness` before calling
`runIntegrationTool`.

```bash
QUERY=$(cat <<'GRAPHQL'
query GmailReadiness($project: String!, $connection: ID, $generation: ID) {
  integrationReadiness(
    projectReference: $project
    name: "gmail"
    toolName: "gmail__list_emails"
    connectionId: $connection
    expectedConnectionGenerationId: $generation
  ) {
    selection { state connectionId connectionGenerationId }
    localEligibility { state blockers }
  }
}
GRAPHQL
)
jq -n --arg query "$QUERY" --arg project "$VERYFRONT_PROJECT" \
  --arg connection "$CONNECTION_ID" --arg generation "$CONNECTION_GENERATION_ID" \
  '{query: $query, variables: {project: $project, connection: $connection,
    generation: $generation}}' |
  curl -sS "$VERYFRONT_API_URL/graphql" -H "$AUTH" -H "Content-Type: application/json" --data @- |
  jq '{errors, readiness: .data.integrationReadiness}'

MUTATION=$(cat <<'GRAPHQL'
mutation ListOneEmail($input: ExecuteIntegrationToolInput!) {
  runIntegrationTool(input: $input) {
    isError
    structuredContent
  }
}
GRAPHQL
)
jq -n --arg query "$MUTATION" --arg project "$VERYFRONT_PROJECT" \
  --arg connection "$CONNECTION_ID" --arg generation "$CONNECTION_GENERATION_ID" \
  '{query: $query, variables: {input: {projectReference: $project,
    toolName: "gmail__list_emails", connectionId: $connection,
    expectedConnectionGenerationId: $generation,
    args: {q: "in:inbox", maxResults: 1}}}}' |
  curl -sS "$VERYFRONT_API_URL/graphql" -H "$AUTH" -H "Content-Type: application/json" --data @- |
  jq '{errors, isError: .data.runIntegrationTool.isError, fields: (.data.runIntegrationTool.structuredContent | keys?)}'
```

`runIntegrationTool` is a mutation because it can run write tools. A
read-only tool needs only read access to the project. Tool failures return
`isError: true`; request failures such as a stale generation return GraphQL
`errors`.

### Call with TypeScript

`createIntegrationClient` from `veryfront/integrations` takes every credential
explicitly and never reads them from the environment. It sends the project
precondition headers for you. Replace the placeholders with the same values as
the shell variables:

```ts
import { createIntegrationClient, type IntegrationClientConnection } from "veryfront/integrations";

const client = await createIntegrationClient({
  apiUrl: "<API_BASE_URL>",
  authToken: "<TOKEN>",
  projectReference: "<PROJECT_SLUG>",
});

const selectedConnectionId = "<CONNECTION_ID>";
let selected: IntegrationClientConnection | undefined;
for await (const connection of client.listConnections("gmail")) {
  if (connection.id === selectedConnectionId) {
    selected = connection;
    break;
  }
}
if (!selected || selected.status !== "connected") {
  throw new Error("Connect Gmail and select a connected account before calling.");
}

const selection = {
  connectionId: selected.id,
  expectedConnectionGenerationId: selected.connection_generation_id,
};
const readiness = await client.checkReadiness("gmail__list_emails", selection);
if (readiness.selection.state !== "selected" || readiness.local_eligibility.state !== "eligible") {
  throw new Error(
    `Not ready: ${readiness.selection.state}, ${readiness.local_eligibility.blockers.join(", ")}`,
  );
}

const outcome = await client.runTool(
  "gmail__list_emails",
  { q: "in:inbox", maxResults: 1 },
  selection,
);
console.log(outcome.status, Object.keys(outcome.result.structuredContent ?? {}));
```

To run the script with Node.js 22.18+, 23.6+ or 24 and later, which run `.ts`
files without flags, create an ES module project.
Recent npm versions write `"type": "commonjs"` in `npm init -y`, and Node then
rejects the script's `import` with
`SyntaxError: Cannot use import statement outside a module`:

```bash
mkdir first-call && cd first-call
npm init -y
npm pkg set type=module
npm install veryfront
```

Save the script as `first-call.ts` in that directory and run it:

```bash
node first-call.ts
```

If you keep the project as CommonJS, name the file `first-call.mts` and run
`node first-call.mts` instead. With Deno, run
`deno run --allow-net first-call.ts` from the same directory.

`client.connect("gmail", { redirectUri })` starts the same OAuth handoff as the
CLI and returns a one-time `connect_url` with an `expires_at` deadline.
`client.createConnectSession("gmail", { scope, redirectUri })` creates the same
one-time link as a connect session with `connectUrl` and `expiresAt`.
`client.getConnectionStatus("gmail", scope)` reads whether the scope is
connected, and `client.deleteConnection("gmail", connectionId, scope)` removes
one connection and reports `providerRevoked`.

### Call with the CLI

The CLI uses your `veryfront login` session or `VERYFRONT_API_KEY`, and
`VERYFRONT_API_URL` when it is set in your shell:

```bash
veryfront integration connections gmail --project "$VERYFRONT_PROJECT" --json
veryfront integration status gmail --project "$VERYFRONT_PROJECT" \
  --tool gmail__list_emails --connection "$CONNECTION_ID" \
  --expected-generation "$CONNECTION_GENERATION_ID" --json
veryfront integration call gmail__list_emails --project "$VERYFRONT_PROJECT" \
  --connection "$CONNECTION_ID" --expected-generation "$CONNECTION_GENERATION_ID" \
  --args '{"q":"in:inbox","maxResults":1}' --json
```

Without `--json`, `veryfront integration connect` prints the integration, scope,
and connection outcome, followed by a next command. Setup requirements are reported
without claiming a connection. Text output excludes consent URLs and credential
details. An OAuth `--no-browser --redirect-uri` handoff requires `--json` before a
connect session is created. Use `--json` to receive the one-time URL. JSON output
retains the complete envelope.

`veryfront integration connections` lists all visible connections by default.
Use `--search "Platform team"` to match text in the integration name, connection
display name, provider account name, project name or project slug. The search
ignores case. In TypeScript, use
`client.listConnections("gmail", { search: "Platform team" })`.

Combine `--search` with `--status` and `--scope` to narrow the results.

Readable rows show the ID, scope, status and connection generation ID, followed by the display name
when available. Use `--json` for the complete connection rows.
Use `--status expired,disconnected` to list only those states. The server applies
both search and status filters before pagination. Accepted status values are `connected`, `expired` and
`disconnected`, separated by commas. The TypeScript client accepts the same list
as `client.listConnections("gmail", { status: "expired,disconnected" })`.
Use `--scope user` or `--scope project` to list only that scope in either output format.

Without `--json`, the command prints one line per connection
with its ID, scope (`user` or `project`), status (`connected`, `expired`, or
`disconnected`), and connection generation ID. An empty list without a search or status filter
points you to `veryfront integration connect`. A list containing expired connections ends with
one connect command per expired scope to reconnect them. In `--json` output, `data.next_step`
contains the connect command for an empty list without search, status or scope filters, or one command
per expired scope separated by newlines. The field is absent otherwise; `data.connections` keeps the
complete connection rows.

To remove one connection, use the ID and scope from `integration connections`.

```bash
veryfront integration disconnect gmail --project "$VERYFRONT_PROJECT" \
  --connection "$CONNECTION_ID" --scope user
```

Disconnect prints the integration, connection ID, scope, and deletion outcome.
If the provider does not confirm revocation, the CLI warns you on the same line.
Check access in your provider account. Use `--json` for the result envelope,
which reports the provider confirmation in `providerRevoked`.

Without `--json`, a successful `integration call` prints readable fields,
record rows, and text content. A failed call prints the error message, available
condition details, tool error content, and a recovery command when one is available. Use `--json` to
retain the complete result envelope for scripts.

To avoid shell quoting, save the JSON object in a UTF-8 file named
`args.json`.

```json
{ "q": "in:inbox", "maxResults": 1 }
```

Use `--args-file args.json` in place of `--args`. To read the same object
from standard input, use `--args-file -`.

```bash
veryfront integration call gmail__list_emails --project "$VERYFRONT_PROJECT" \
  --connection "$CONNECTION_ID" --expected-generation "$CONNECTION_GENERATION_ID" \
  --args-file args.json --json
```

Use only one argument source per call. The input and the complete serialized
request must each fit within 4 MiB.

`--expected-generation` requires `--connection`. `status --tool` rejects
`--scope` because the selected connection determines its scope.

Run `veryfront integration status github` to see whether GitHub is connected
for your user. Use `--scope project` to check the project instead. Without
`--tool`, the CLI prints the status for that scope, one line per visible
connection, and the selected ID if you pass `--connection`.

When the requested scope has no active OAuth connection, the CLI prints the
next step on its own line. It names the connect command for the resolved
project, for example `veryfront integration connect github --project "<PROJECT_SLUG>"`.
For project scope, the command includes `--scope project`.
Connectors configured through project environment variables get no connect hint.
Status still exits 0 when disconnected. Use `--json` for `status`, `connections`,
and any `selected_connection` and `next_step` fields.

Run `veryfront integration status github --tool github__get_current_user`
to check local eligibility. The CLI shows the tool's selection state and any
connection ID, scope and recorded account name. Each blocker and pending check
appears on its own line. This check uses stored metadata and does not contact
GitHub. Use `--json` for the full `selected_readiness` result.

### Call with MCP

Point MCP clients at the project endpoint `/projects/<PROJECT_SLUG>/mcp`. The
unscoped `/mcp` endpoint serves platform tools but cannot call integration tools
because it has no project. Integration tools are listed by their canonical
names. Call `veryfront__list_project_connections` with `{"integration":"gmail"}`
to list the project’s connections. While `structuredContent.page_info.next`
is set, repeat the call with `cursor` set to that value. Copy the `id` and
`connection_generation_id` from the same connected row in `structuredContent.data`.
Select a connection with `_meta`, not with tool arguments. The
example requests protocol revision `2025-11-25`, which the API supports, and
sends it as `MCP-Protocol-Version` on every request. When `initialize` returns
an `Mcp-Session-Id` header, send it on later requests, and send
`notifications/initialized` before other requests:

```bash
MCP_URL="$VERYFRONT_API_URL/projects/$VERYFRONT_PROJECT/mcp"
MCP_SESSION=""
mcp() {
  curl -sS -X POST "$MCP_URL" -H "$AUTH" -H "Content-Type: application/json" \
    -H "Accept: application/json, text/event-stream" -H "MCP-Protocol-Version: 2025-11-25" \
    ${MCP_SESSION:+-H "Mcp-Session-Id: $MCP_SESSION"} "$@"
}

MCP_SESSION=$(mcp -D - -o /dev/null --data '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"integration-example","version":"1.0.0"}}}' |
  awk 'tolower($1) == "mcp-session-id:" { print $2 }' | tr -d '\r')
mcp --data '{"jsonrpc":"2.0","method":"notifications/initialized"}' >/dev/null
mcp --data '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}' |
  jq '[.result.tools[].name | select(. == "gmail__list_emails")]'
mcp --data "$(jq -n --arg connection "$CONNECTION_ID" --arg generation "$CONNECTION_GENERATION_ID" \
  '{jsonrpc: "2.0", id: 3, method: "tools/call", params: {name: "gmail__list_emails",
    arguments: {q: "in:inbox", maxResults: 1},
    _meta: {connection_id: $connection, expected_connection_generation_id: $generation}}}')" |
  jq '{isError: .result.isError, fields: (.result.structuredContent | keys?)}'
```

An MCP client configuration uses the same URL and bearer token:

```json
{
  "mcpServers": {
    "veryfront": {
      "url": "https://api.veryfront.com/projects/<PROJECT_SLUG>/mcp",
      "headers": { "Authorization": "Bearer <TOKEN>" }
    }
  }
}
```

### Read the result

Every surface carries the same native tool result: `content`,
`structuredContent`, `isError`, and optional `_meta`. For `gmail__list_emails`,
`structuredContent` has `messages`, `pagination`, and `summary`. Each surface
places that result at a different path:

| Surface    | Tool result                                                                                                                            |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| REST       | The response body                                                                                                                      |
| GraphQL    | `data.runIntegrationTool`, limited to the fields you select                                                                            |
| MCP        | The JSON-RPC `result`                                                                                                                  |
| TypeScript | `outcome.result`, with `outcome.status` set to `success` or `tool_error`                                                               |
| CLI        | `data.result` with `success: true`; a tool failure exits 1 with `error.code` set to `INTEGRATION_TOOL_ERROR` and the outcome in `data` |

A CLI tool failure with condition slug `provider-not-connected` also includes a
top-level `next_step` with the connect command for the resolved project, such as
`veryfront integration connect github --project "<PROJECT_SLUG>"`. The failed
call exits 1 and keeps the outcome in `data` without replaying the tool call.

A tool failure keeps the native result and sets `isError: true`, with a code in
`structuredContent.error`:

| Code                         | Provider effect                                | Next step                                                          |
| ---------------------------- | ---------------------------------------------- | ------------------------------------------------------------------ |
| `authentication_required`    | None. No provider request was sent.            | Connect the account, then call again.                              |
| `reconnect_required`         | None. The stored grant expired or was revoked. | Reconnect the same account, then call again.                       |
| `provider_permission_denied` | None. The provider refused the request.        | Check the account's provider permissions and granted scopes.       |
| `rate_limited`               | None. The provider refused the request.        | Wait `retryAfter` seconds before one new attempt.                  |
| `execution_outcome_unknown`  | Unknown. A write tool may have changed data.   | Inspect the provider before repeating. Never replay automatically. |

Selection and precondition failures, such as a stale generation or a connection
that belongs to another project, are request errors: REST returns an HTTP
problem, GraphQL returns `errors`, and MCP returns an `isError` result with
`_meta.condition.slug`. They fail before credentials are read. See
[Recover integration connections](./integrations/recovery.md) for each case.

## Connection generation preconditions

`local_eligibility.state === "eligible"` means the evaluated local metadata checks
passed. It does not establish provider permission. Key presence cannot prove usable
credential values, and recorded shared-account metadata is not provider-verified
identity. Inspect `pending_checks` and `blockers`; `provider_verification.state`
remains `not_checked`. A later tool call still requires current authorization.

A reconnect can replace a generation between inventory and execution. The API
rejects a mismatched generation before reading credentials or calling the provider.
A generation match does not establish provider permission or prevent a later
provider-side revocation. The selected account and generation are metadata, not a
reusable grant.

The TypeScript client requires the API deployment to advertise generation
precondition support in `x-veryfront-tool-preconditions`. If it does not, the
client throws `IntegrationApiError` with `kind === "unsupported_precondition"` and
`outcomeUnknown === false` before sending the call. If support is no longer
confirmed on a successful call response, the error has `outcomeUnknown === true`:
the operation may already have run.

Inspect the provider outcome before retrying.
The client never automatically replays the call. A missing or malformed readiness
projection, or a response for another project, tool, or connection, throws
`IntegrationApiError` with `kind === "invalid_response"`.

Changing project or
platform credentials requires a new bound client. See the
[integration API reference](../api-reference/veryfront/integrations.md) for the
public types.

## Run account-free local integration tools

Use the catalog-backed local source to call supported REST integrations from a
local or self-hosted project without a Veryfront account or project token:

```ts
import { agent } from "veryfront/agent";
import { createLocalIntegrationToolSource } from "veryfront/integrations";
import { loadRemoteToolsFromSource } from "veryfront/tool";

const source = createLocalIntegrationToolSource({
  tools: ["salesforce__find_customer"],
});
const integrationTools = await loadRemoteToolsFromSource(source);

export default agent({
  system: "Use Salesforce when the user asks about a customer.",
  tools: integrationTools,
});
```

The exact canonical IDs passed to `tools` are the source's capability grant.
Source configuration is monotonic: integrations.allow only narrows that grant
when the source runs inside a Veryfront project runtime. It never enables
another tool or selects a credential. The runtime resolves each credential
immediately before the request and never sends local credentials to Veryfront,
the model, tool arguments, logs, or request URLs.

The host must explicitly allow local credential use. Set
`VERYFRONT_HOST_ALLOW_LOCAL_INTEGRATION_CREDENTIALS=1` on a local or dedicated
self-hosted runtime. Leave it unset on shared, hosted, and proxy runtimes.
Project environment variables cannot grant this host-owned capability.
Veryfront does not infer the deployment shape. Setting the exact host variable
authorizes local credential use for the current non-proxy process.

By default, the source reads the credential environment variables declared by
the connector catalog from the active project environment. An application can
instead pass a `credentialProvider` that resolves those names from its own
secret manager. The provider receives credential names only.

This first local execution path supports fixed HTTPS REST endpoints with
header API keys, Basic authentication, OAuth 2.0 client credentials, and the
Salesforce service-account specialization. It rejects authorization-code OAuth,
query-string credentials, GraphQL, response enrichment, multipart bodies, raw
bodies, dynamic endpoint origins, and tools outside the exact grant. Use managed
execution for per-user OAuth and other unsupported connector features.

For local passthrough uploads, a declared `Content-Type` input takes precedence
over the endpoint default. For example, `text/csv` sends the supplied string
with its quotes and line breaks intact. `application/json` and media types
ending in `+json` encode the value as JSON.

For unattended Outlook mail access, use `createOutlookServiceAccountToolSource`.
It reads one configured mailbox with Microsoft Entra app-only credentials. See
[Run Outlook integration tools locally](./self-hosting.md#run-outlook-integration-tools-locally).

## Prerequisites for agent tools

- A Veryfront project with a configured agent (see [Agents](./agents.md)).
- The integration tool names the agent needs.
- For managed execution, a project token or hosted runtime that can reach the
  Veryfront integration tool endpoints.
- For local execution, provider credentials in the project environment.
- Project environment credentials only for static-credential connectors or an
  explicitly selected custom OAuth app override (see [OAuth](./oauth.md)).

## Declare agent tool access

List integration tools alongside the agent's other tools:

```md
---
name: Knowledge assistant
tools:
  - confluence__search_content
  - confluence__list_spaces
---

Search Confluence when the user asks about internal documentation.
```

The agent source is the capability declaration. Its tool list determines which
remote integration tools the agent can call. Removing a tool from agent source
removes it from that agent without changing project-wide policy or credentials.

Tools of an MCP server registered on the project are selected the same way, by
their `<slug>__<tool>` name. See
[MCP servers registered on the project](./agents.md#mcp-servers-registered-on-the-project).

## Narrow capabilities in source configuration

`veryfront.config.ts` can apply an optional allowlist to every agent running
from that exact source target:

```ts
// veryfront.config.ts
import { defineConfig } from "veryfront";

export default defineConfig({
  integrations: {
    allow: {
      // Keep every Confluence tool declared by an agent eligible.
      confluence: {},

      // Keep only these connector-local GitHub tool IDs eligible.
      github: { allowedTools: ["list_repos", "get_repo"] },
    },
  },
});
```

Omitting `integrations` applies no source-level restriction. An empty
`integrations.allow` map denies every integration tool while leaving local
project tools unchanged. A listed integration with no `allowedTools` value
keeps all of its tools eligible; an empty array keeps none. Integration keys
must be canonical connector names, and tool entries are exact connector-local
IDs. A registered MCP server's slug is not a connector name, so a restricted
source denies the tools of registered MCP servers. The `integration__tool` namespace is reserved for integration tools, so
restricted runs treat every name in that namespace as an integration even when
the running framework build does not yet know its connector.

This policy is source-qualified and monotonic. The runtime loads it from the
same branch, release, or environment as the agent and intersects it with the
agent declaration, connector catalog, and control-plane policy. It cannot
enable an integration, select a credential scope, create a connection, or
override a control-plane restriction. The removed `scope`, `perUser`, and
`tools` fields are rejected rather than normalized or silently ignored. Source
policy intentionally has no credential, provider-configuration, or execution-mode
fields because those values do not have a generic monotonic merge rule.

The project runtime establishes this restriction once per request. Direct
`agent.generate`, `agent.stream`, and `agent.respond` calls made by project
routes inherit it, as do AG-UI handlers and in-process agent delegation. Hosted
or durable child processes receive the already-narrowed manifest explicitly at
their execution boundary. A standalone `agent()` invoked outside a Veryfront
project runtime has no project source configuration to load.

## Project policy and connection state

Project integration policy is an optional control-plane guardrail. Use Studio
or the integration policy API when a project must restrict an integration to a
scope or tool subset. An absent policy means there is no extra project-level
override. Deleting a policy returns it to that absent state.

These are four independent contracts:

- Agent source controls which tools belong to an agent.
- Source configuration can narrow integrations and tools for an exact source target.
- Project policy can narrow scope, tools, configuration, or execution mode.
- Connection inventory records which project or user has authenticated.

Adding a tool does not create policy or credentials. Connecting OAuth does not
rewrite agent source, source configuration, or project policy.

## Authentication flow

When an agent calls an OAuth integration tool and no valid connection exists:

1. The tool returns an `authentication_required` result with a connect URL.
2. The agent surfaces the connect action to the user.
3. The user completes provider consent and the OAuth callback.
4. The control plane stores the connection for the selected project or user scope.
5. The run retries the tool with the new connection.
6. Later calls reuse or refresh that connection according to provider policy.

OAuth connection happens during use. Adding a tool to agent source does not
require a connection in advance. A call that failed with any other error is not
retried automatically. See [Recover integration connections](./integrations/recovery.md).

### Managed OAuth and custom app overrides

Managed OAuth connectors do not require project OAuth client credentials. Set
client ID and client secret environment variables only when the connector
supports and the project selects a custom OAuth app override:

```dotenv
GITHUB_CLIENT_ID=<GITHUB_CLIENT_ID>
GITHUB_CLIENT_SECRET=<GITHUB_CLIENT_SECRET>
```

The integration catalog metadata identifies these variables as OAuth client
overrides and reports whether managed OAuth is available.

### Credential-based integrations

Some connectors use static credentials instead of interactive OAuth. Store
those credentials in project environment variables named by the connector
metadata:

```dotenv
STRIPE_SECRET_KEY=<STRIPE_SECRET_KEY>
TELEGRAM_BOT_TOKEN=<TELEGRAM_BOT_TOKEN>
PERSONIO_CLIENT_ID=<PERSONIO_CLIENT_ID>
PERSONIO_CLIENT_SECRET=<PERSONIO_CLIENT_SECRET>
```

No OAuth connect step is shown for these connectors. The integration runtime
resolves their credentials during tool execution; agents do not receive raw
secrets. See [Integration credentials and scopes](./integrations/credentials.md)
for the setup of each authentication type and where each one runs.

## Test without provider access

Keep local tests and evals provider-free by supplying explicit mock tools. The
mock map replaces the live integration for that run; it does not create a
connection or change hosted behavior. See [mock tools for local evals](./evals.md#mock-tools-for-local-agent-evals).

## Set up a provider

Use a provider guide when a connector needs provider-specific installation,
permissions, OAuth configuration, or service-account credentials.

| Provider   | Guide                                             |
| ---------- | ------------------------------------------------- |
| GitHub     | [Set up GitHub](./integrations/github.md)         |
| Jira       | [Set up Jira](./integrations/jira.md)             |
| Salesforce | [Set up Salesforce](./integrations/salesforce.md) |

For credential types, scopes, and recovery that apply to every provider, see
[Integration credentials and scopes](./integrations/credentials.md) and
[Recover integration connections](./integrations/recovery.md).

## Available integrations

Browse the built-in connector catalog to find supported integrations. Whether you can use one
depends on its package release and runtime configuration.

| State               | Meaning                                                                                 | Decided by                            |
| ------------------- | --------------------------------------------------------------------------------------- | ------------------------------------- |
| Package-declared    | The package ships the connector template and lists its name.                            | The `veryfront` package version       |
| Environment-enabled | The running process publishes the connector in its catalog, CLI, and MCP catalog tools. | Environment variables of that process |

### Package-declared

Each `veryfront` release declares a fixed set of connector names. A declared
name is not visible until the environment enables it.

### Environment-enabled

A declared connector is enabled in one of three ways:

- **Default.** The supported set is enabled everywhere:
  `airtable`, `asana`, `calendar`, `confluence`, `docs-google`, `drive`,
  `figma`, `github`, `gitlab`, `gmail`, `harvest`, `hubspot`, `jira`, `linear`,
  `notion`, `onedrive`, `outlook`, `sentry`, `sharepoint`, `sheets`, `slack`,
  and `teams`.
- **Experimental.** `VERYFRONT_EXPERIMENTAL_INTEGRATIONS` enables other
  declared connectors. Set it to a comma-separated list such as `stripe,adyen`,
  or to `all`.
- **Host adapter.** `box`, `clickup`, `freshdesk`, `intercom`, `mailchimp`,
  `monday`, `pipedrive`, `quickbooks`, `salesforce`, `shopify`, `trello`, and
  `xero` need a provider adapter.
  The experimental flag never enables them, including `all`. A host that drives
  one with its own client names it in `VERYFRONT_HOST_ADAPTER_INTEGRATIONS`,
  which exposes the connector definitions for catalog lookup only. Scaffolding
  still refuses them, because generated routes run on the generic runtime.

### Hosted and local limits

| Connector or auth family                                    | Hosted Veryfront API                                                                                        | Local or self-hosted Veryfront Code                                                                         |
| ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Default connectors                                          | Published                                                                                                   | Published                                                                                                   |
| `activecampaign`, `persona`, `sap`, `servicenow`, `zendesk` | Published by default                                                                                        | Experimental: enable with `VERYFRONT_EXPERIMENTAL_INTEGRATIONS`                                             |
| `salesforce`                                                | Published; the API drives it as a host adapter                                                              | Not scaffolded; use [`createSalesforceServiceAccountToolSource`](./integrations/salesforce.md)              |
| Other host-adapter connectors                               | Not published                                                                                               | Not scaffolded                                                                                              |
| Other experimental connectors                               | Published only where the deployment enables them with `VERYFRONT_EXPERIMENTAL_INTEGRATIONS`                 | Enable with `VERYFRONT_EXPERIMENTAL_INTEGRATIONS`                                                           |
| OAuth authorization code                                    | Per-user or project connection; a managed OAuth app where Veryfront provides one, otherwise your own client | Not supported by the local source; use managed execution                                                    |
| OAuth client credentials, API key, Basic                    | Project environment variables, resolved at execution                                                        | [Local integration tools](#run-account-free-local-integration-tools) with a host-approved credential source |

### Connection advice

Connection advice covers connectors published by default in the hosted API,
including Salesforce. A catalog entry alone does not prove that your deployment
publishes an experimental or host-adapter connector, so those entries do not
produce startup connection advice. This does not change which catalog tool
definitions are available to agents. Catalog fallback requires successful
authenticated API tool discovery. Skipped discovery does not advertise tools.

Studio links use the known Studio origin for the API or `STUDIO_URL` exported
before the process starts. Project `.env` values and later environment changes
do not change those links.

## Text exports

Drive document exports return readable UTF-8 text with its content type. Use `text/plain` for Docs or `text/csv` for Sheets. The `drive__download_file` tool uses a separate byte-safe binary response contract and is not enabled in the Drive catalog agent.

## Verify it worked

1. Confirm the integration tool name is present in the agent source.
2. Start a new agent run and request an action that uses the tool.
3. If an OAuth connection is absent, complete the connect action and callback.
4. Confirm the run retries the tool and receives a non-error result.
5. Reload the project and confirm connection inventory still reports the
   connection independently of agent source and both policy layers.

## Next

- [Recover integration connections](./integrations/recovery.md)
- [Integration credentials and scopes](./integrations/credentials.md)

## Related

- [veryfront/integrations](../api-reference/veryfront/integrations.md): Connector catalog and helper API.
