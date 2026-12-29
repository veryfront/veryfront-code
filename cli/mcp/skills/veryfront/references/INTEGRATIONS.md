# Integrations

Call provider tools such as `gmail__list_emails` through a connected account.
Full guide: https://veryfront.com/docs/code/guides/integrations

## Two separate logins

- **Platform login** (`veryfront login`, `VERYFRONT_API_KEY`) authenticates
  you to Veryfront. It never connects a provider.
- **Provider consent** (`veryfront integration connect "<NAME>" --project "<PROJECT_SLUG>"`) authorizes one
  provider account for one project. It needs a person in a browser and an
  existing platform credential: a login session or `VERYFRONT_API_KEY`.

Never ask for, print, or store provider passwords, OAuth tokens, API keys, or
the Veryfront token in prompts, tool arguments, files, or logs.

## Find an integration

Search the catalog before choosing `<NAME>`:

```bash
veryfront integration list --search "<TEXT>" --json
```

Use a provider name or short keyword for `<TEXT>`. Take `<NAME>` from a
matching catalog row. To narrow the catalog by category, use
`veryfront integration list --category "<CATEGORY>" --json`. Take `<CATEGORY>`
from the `category` field in `integration list --json` rows. Category values
use lowercase letters, digits, and hyphens.

## Procedure

Always pass the project explicitly. Never let Veryfront or yourself pick a
different project or account. This procedure is for OAuth connectors
(`credential_requirement.mode` is `oauth_connection` in
`veryfront integration get "<NAME>" --project "<PROJECT_SLUG>" --json`). For
project-credentials connectors, see [Non-OAuth connectors](#non-oauth-connectors).

`<NAME>` is the integration, such as `gmail`, and `<TOOL>` is a canonical tool
name from `integration tools`, such as `gmail__list_emails`. Build `<ARGS_JSON>`
from that tool's input schema, for example `{"q":"in:inbox","maxResults":1}` for
`gmail__list_emails`:

```bash
veryfront integration tools "<NAME>" --project "<PROJECT_SLUG>" --kind read --json
veryfront integration connections "<NAME>" --project "<PROJECT_SLUG>" --status connected --json
veryfront integration status "<NAME>" --project "<PROJECT_SLUG>" \
  --tool "<TOOL>" --connection "<CONNECTION_ID>" \
  --expected-generation "<CONNECTION_GENERATION_ID>" --json
veryfront integration call "<TOOL>" --project "<PROJECT_SLUG>" \
  --connection "<CONNECTION_ID>" --expected-generation "<CONNECTION_GENERATION_ID>" \
  --args '<ARGS_JSON>' --json
```

Use inline `--args` for small arguments. For large or nested arguments, save the
JSON object in a UTF-8 file named `args.json` to avoid shell quoting:

```bash
veryfront integration call "<TOOL>" --project "<PROJECT_SLUG>" \
  --connection "<CONNECTION_ID>" --expected-generation "<CONNECTION_GENERATION_ID>" \
  --args-file args.json --json
```

To read the JSON object from standard input, use `--args-file -`:

```bash
cat args.json | veryfront integration call "<TOOL>" --project "<PROJECT_SLUG>" \
  --connection "<CONNECTION_ID>" --expected-generation "<CONNECTION_GENERATION_ID>" \
  --args-file - --json
```

`--args` and `--args-file` are mutually exclusive. Use only one per call.

1. Discover read tools and their input schemas with `integration tools --kind read --json`.
   The filter uses catalog classification and excludes unclassified tools. For a
   requested write, use `--kind write`; omit `--kind` to inspect all tools.
   When `connected` is `false`, inspect `catalog_tools` and `next_step`.
   `--kind` filters `catalog_tools` and excludes catalog tools with no classification.
   Omit `--kind` to show every catalog tool. An empty `tools` list does not prove
   that no tools exist.
2. Read `integration connections --status connected --json`. If several rows
   qualify, ask the person which account to use. If no row qualifies, run
   `integration connections --json` without `--status`, with the same name
   and project. For an `expired` or `disconnected` row, ask the person to
   reconnect the same account in the same scope. Connect a new account only
   when no row exists.
3. Check readiness with `integration status --tool`. Continue only when
   `selection.state` is `selected` and `local_eligibility.state` is `eligible`.
4. Call once with `--connection` and `--expected-generation` from that row.
   Pass small arguments with `--args '<ARGS_JSON>'`, or use `--args-file args.json`
   for a file and `--args-file -` for standard input. Never combine `--args` and
   `--args-file`.

When no connection exists, ask the person to run
`veryfront integration connect "<NAME>" --project "<PROJECT_SLUG>"` (add
`--scope project` only for a shared connection). The command waits at most
`--timeout` seconds and confirms the new row. Do not poll in a loop yourself.

On MCP, use the connection tools instead of copying URLs from tool errors:

- `create_connection_session` with `project_reference`, `name`, `scope`, and
  `redirect_uri` returns a one-time `connect_url`. Give the link to the person
  and ask them to open it before `expires_at`.
- `check_connection_status` with `project_reference`, `name`, and `scope` reports
  `connected` and the `connection_id`. Not connected is a result, not an error.
- `delete_connection` with `project_reference`, `name`, `connection_id`,
  `scope`, and `confirm: true` disconnects one connection. Run it only when the
  person asks.

REST serves the same operations under
`/projects/<PROJECT_SLUG>/integrations/<NAME>`: `POST .../connect-sessions`,
`GET .../connection-status?scope=<SCOPE>`, and
`DELETE .../connections/<CONNECTION_ID>?scope=<SCOPE>`.

Other surfaces call the same tools:

- REST: `POST /integration-tools/<name>__<tool>/run` with `arguments`,
  `connection_id`, and `expected_connection_generation_id`.
- GraphQL: the `runIntegrationTool` mutation with `projectReference`,
  `toolName`, `connectionId`, `expectedConnectionGenerationId`, and `args`.
- MCP: `https://api.veryfront.com/projects/<PROJECT_SLUG>/mcp`, `tools/call`
  with the canonical tool name, `_meta.connection_id`, and
  `_meta.expected_connection_generation_id`. The unscoped `/mcp`
  endpoint cannot call integration tools.
- TypeScript: `createIntegrationClient` from `veryfront/integrations`.

## Disconnect a connection

Run disconnect only when the person asks to remove a connection. Read the
connection ID and scope (`user` or `project`) from the intended row in
`integration connections --json`, then pass both explicitly:

```bash
veryfront integration connections "<NAME>" --project "<PROJECT_SLUG>" --json
veryfront integration disconnect "<NAME>" --project "<PROJECT_SLUG>" \
  --connection "<CONNECTION_ID>" --scope "<SCOPE>"
```

Disconnect requires an explicit `--connection` and removes that connection in the
selected scope. The result line prints the integration, connection ID, scope,
and deletion outcome. `Provider revocation unconfirmed. Check access in your
provider account.` means the provider has not confirmed revocation. Check access
in your provider account before treating it as revoked. Use `--json` for the
result envelope, including `providerRevoked`.

## Recovery

| Signal                                           | Provider effect | Do this                                                                      |
| ------------------------------------------------ | --------------- | ---------------------------------------------------------------------------- |
| `authentication_required`                        | None            | Ask the person to connect, then call once.                                   |
| `reconnect_required`                             | None            | Ask the person to reconnect the same account in the same scope.              |
| `integration-consent-denied`                     | None            | Stop. Ask whether they want to connect.                                      |
| `integration-connect-unconfirmed` or expired URL | None            | Inspect `integration connections`, then start a new connect if needed.       |
| `integration-connection-stale` (409)             | None            | Re-read inventory, confirm the same `id`, call once with the new generation. |
| `execution_outcome_unknown` or `outcomeUnknown`  | Unknown         | Never repeat a write. Ask the person to check the provider.                  |

Retry only after a failure that says no provider request ran. Never switch to a
different account to make a call succeed.

## Non-OAuth connectors

`veryfront integration connect "<NAME>" --project "<PROJECT_SLUG>"` returns `setup_required` for connectors
with `credential_requirement.mode: "project_credentials"`. The person sets the
variables in `mandatory_env_vars` as project environment variables. Do not
accept those values in chat. Call these tools with `--project` only: they have no connection
inventory, and the API rejects `--connection` for them.
