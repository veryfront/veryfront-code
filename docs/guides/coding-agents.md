---
title: "Coding agents"
description: "Connect Claude Code, Cursor, Codex, and other MCP-aware coding agents to the Veryfront dev server."
order: 470
---

Connect Claude Code, Cursor, Codex, or any MCP-aware coding agent to your Veryfront dev server. The agent gets a focused dev toolset: live errors and logs, route listing, route preview, scaffolding, test and lint runners.

This is the CLI's built-in MCP server. It is separate from the application-facing MCP server (see [MCP server](./mcp-server.md)), which exposes _your_ tools to MCP clients. The CLI MCP exposes _Veryfront dev tools_ to your coding agent.

The CLI MCP server is development-only. `veryfront start` does not expose
`vf_*` tools in production.

## Run the starter without a browser on the CLI machine

Use Veryfront 0.1.1293 or later for the sign-in and model options below.
From an empty directory, choose how the starter gets a model.

- For **Veryfront Cloud**, run `npx veryfront@latest login --no-browser`.
  Open the URL on a trusted device, sign in and approve the code from your CLI.
  Skip login if the CLI is already signed in or CI provides
  `VERYFRONT_API_KEY` or `VERYFRONT_API_TOKEN`.
- To use **your own key**, set `OPENAI_API_KEY` in your environment and replace
  `--cloud` with `--no-cloud` on `init` and `dev`. You can skip sign-in.

Create the starter and check the CLI version installed in the project.

```bash
npx veryfront@latest init starter --template ai-agent --cloud
cd starter
npx veryfront --version
```

On Veryfront 0.1.1293 or earlier, [test the HTTP route](#test-the-http-route)
to get your first reply. These versions do not include `chat`.

On Veryfront 0.1.1294 or later, ask the assistant directly from `starter`.
You can leave the dev server off.

```bash
npx veryfront chat assistant "What is two plus two?"
```

The `chat` command prints the reply and exits. Expect an answer of 4.
Add `--json` to inspect the reply in `data.text` and the calculator call
in `data.toolCalls`.

### Test the HTTP route

Use this path if your CLI reports `chat` as an unknown command or you want
to test streaming. From the same `starter` directory, start the dev server.
Connected dev syncs your source to the Cloud preview.

```bash
npm run dev -- --cloud
```

When dev prints `App ready`, leave it running and send the message from
another process. Use the port dev printed if it differs from 3000.

```bash
csrf_token="local-check"
curl -N http://localhost:3000/api/ag-ui \
  -H "Content-Type: application/json" \
  --cookie "__Host-vf_csrf=${csrf_token}" \
  -H "x-csrf-token: ${csrf_token}" \
  -d '{"messages":[{"id":"1","role":"user","parts":[{"type":"text","text":"What is two plus two?"}]}]}'
```

Look for the assistant's answer in the streamed text events.

## Prerequisites

- A Veryfront project (see [Create project](../getting-started/create-project.md)).
- An MCP-aware coding agent such as Claude Code, Cursor, or any client that
  speaks Model Context Protocol over HTTP or stdio.

## Project instructions

Starter templates include `AGENTS.md` at the project root. Coding agents should
read that file first. It explains Veryfront folders, the developer loop, the MCP
bootstrap step, inference setup, and when to use https://veryfront.com/docs.

For older projects, add the same guide with:

```bash
veryfront install --target agents
```

Tool-specific files are still available:

```bash
veryfront install --target claude-code
veryfront install --target cursor
veryfront install --target copilot
veryfront install --target windsurf
```

Running `veryfront install` without `--target` opens an interactive picker
instead, preselecting the tools it detects in the project. Without a TTY (in CI,
behind a pipe, or from a coding agent) there is no prompt: the detected tools
are installed immediately, and a project with nothing to detect gets `SKILL.md`.
Always pass `--target` in non-interactive environments.

Use `AGENTS.md` as the shared source of truth when multiple coding agents work
in the same project.

## Example: add an agent

Use the `ai-agent` template for the shortest runnable path. It creates a chat
page, an AG-UI route, an agent, a tool, and `AGENTS.md`.
The research-agent names below are examples. Use names that match your app
domain and workflow.

```bash
veryfront init research-agent --template ai-agent --runtime deno
cd research-agent
veryfront login
```

If you do not have the CLI installed globally, use the package-manager entry:

```bash
npm create veryfront -- research-agent --template ai-agent --runtime deno
cd research-agent
veryfront login
```

Add the project primitives for the research capability:

```bash
veryfront generate agent research-agent
veryfront generate tool search-docs
veryfront generate skill research
```

Edit the generated agent, tool, and skill for your research workflow. To expose
the new agent through the starter chat route, update `app/api/ag-ui/route.ts` to
use `createAgUiHandler("research-agent")`.

With MCP connected, a coding agent can perform the same file generation with:

```text
vf_bootstrap()
vf_get_conventions({ topic: "ai" })
vf_scaffold({ type: "agent", name: "research-agent" })
vf_scaffold({ type: "tool", name: "search-docs" })
vf_scaffold({ type: "skill", name: "research" })
vf_get_errors()
vf_run_lint()
```

Run `veryfront dev` after credentials are configured. The app needs model access
through `veryfront login`, `VERYFRONT_API_KEY`, or provider keys such as
`OPENAI_API_KEY` or `ANTHROPIC_API_KEY`.

## Choose a transport

The CLI MCP server supports two transports. Prefer stdio for editor setup that stays stable across dev restarts.

| Transport | When to use it                                                    | How to start                        |
| --------- | ----------------------------------------------------------------- | ----------------------------------- |
| HTTP      | Your agent supports remote MCP URLs (Claude Code, Cursor, Codex). | Auto-starts with `veryfront dev`.   |
| stdio     | Your agent can launch a local MCP command.                        | Run `veryfront mcp` from the agent. |

When you run `veryfront dev`, the HTTP MCP server listens two ports above the
port the dev server bound (default `3002`). The endpoint is always `/mcp`.

```
http://localhost:3002/mcp        # dev
```

Each dev session saves its connection settings in the user configuration
folder, under `veryfront/mcp/<MCP_PORT>.json` (using `XDG_CONFIG_HOME` when
set). The record contains `url` and `headers`. Copy both into your HTTP
client configuration. For an existing URL-only configuration, add the current
`headers` before reconnecting.
Reload the settings after restarting `veryfront dev`; the credential changes
on each start. Keep the record private and out of source control.

Use stdio (`veryfront mcp`) for clients that should reconnect without updating
HTTP settings. Browser integrations must use the MCP endpoint's own origin.

## Connect Claude Code

Add an `mcpServers` entry in `~/.claude.json`:

```json
{
  "mcpServers": {
    "veryfront": {
      "command": "veryfront",
      "args": ["mcp"]
    }
  }
}
```

Restart Claude Code, then run `veryfront dev` in your project. Claude Code discovers the Veryfront tools and prefixes them with `mcp__veryfront__` in its tool list.

## Connect Cursor

Open Cursor settings, find the **Model Context Protocol** section, and add a new server with:

- **Name:** `veryfront`
- **Command:** `veryfront`
- **Arguments:** `mcp`
- **Transport:** stdio

Save and reload. Cursor's agent can now call Veryfront tools while you edit.

## Connect Codex (or any other MCP-aware client)

Configure Codex or another MCP client to launch the stdio command:

```bash
veryfront mcp
```

For HTTP clients, copy both `url` and `headers` from the current connection record.

Stdio connects to the dev server on port `3000` by default. For another bound
port, set the command arguments to `mcp --port <BOUND_PORT>`. If `veryfront dev`
falls forward to a free port, use that bound port, not the requested port.

The stdio transport reads JSON-RPC requests on `stdin` and writes responses on `stdout`. Agents that only accept a command path can use the binary that `npm install -g veryfront` puts on `PATH`.

The HTTP transport also offers `vf_preview_route`, `vf_list_routes`,
`vf_list_local_projects`, `vf_list_templates`,
`vf_list_integrations` and `vf_create_project`. These discovery tools are not
available through the standalone stdio command.

## What the agent can do

The CLI MCP exposes a focused toolset for the development loop. The names below are stable and prefix-namespaced with `vf_`:

| Tool                     | What it does                                                 |
| ------------------------ | ------------------------------------------------------------ |
| `vf_get_errors`          | Read live compile, runtime, bundle, HMR, and module errors.  |
| `vf_get_logs`            | Read dev-server logs with level, source, and pattern filter. |
| `vf_get_status`          | Inspect dev-server uptime, ports, and active features.       |
| `vf_list_routes`         | List every route the dev server has registered.              |
| `vf_preview_route`       | Render a route's HTTP response without opening a browser.    |
| `vf_scaffold`            | Generate routes, components, and AI primitives.              |
| `vf_run_tests`           | Run the project's test suite.                                |
| `vf_run_lint`            | Run the linter.                                              |
| `vf_trigger_hmr`         | Force a browser refresh after an external file change.       |
| `vf_list_templates`      | Browse the templates `veryfront init` supports.              |
| `vf_list_integrations`   | Browse the available integration connectors.                 |
| `vf_create_project`      | Bootstrap a new project from a template.                     |
| `vf_list_local_projects` | Find Veryfront projects on the filesystem.                   |

Use `tools/list` to inspect the tools exposed by the active MCP connection. Use
`vf_get_schema` from the agent, or `veryfront schema --json` from your shell,
when you need the CLI command schema.

At the start of a coding-agent session, ask the agent to call `vf_bootstrap`.
Then use `vf_get_conventions` before adding files, `vf_scaffold` for new files,
`vf_get_errors` after edits, and `vf_run_tests` or `vf_run_lint` for
verification. Use https://veryfront.com/docs when local files, MCP tools, and
CLI schema do not answer a Veryfront API or convention question.

For existing apps that need login, ask the agent to scaffold `type: "auth"` and
name the provider, for example Authelia or generic OIDC. The auth scaffold
writes config and environment placeholders only; it does not rewrite
application routes. Review the diff against
[Application authentication](./application-auth.md).

## Verify it worked

Start the dev server:

```bash
veryfront dev
```

Smoke-test the MCP endpoint with a `tools/list` request:

```bash
curl -s -X POST http://localhost:3002/mcp \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer <TOKEN>" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}' | head -c 500
```

The JSON-RPC response's `result.tools` array includes `vf_get_errors` and
`vf_scaffold`. If the connection is refused, ensure the dev server is running
and use its actual port plus two for MCP.

From inside a connected coding agent, ask it to "list routes" or "show recent dev errors". It calls the matching `vf_*` tool and streams the result back as text.

## Troubleshooting

### The agent does not see Veryfront tools

The dev server must be running. The HTTP MCP only listens while `veryfront dev`
is active.

### Port already in use

The dev MCP port is always two above the port the dev server bound, so a dev server that bound `4000` serves MCP at `http://localhost:4002/mcp`. When the port you requested is already in use, the dev server falls forward to the next free one and MCP moves with it. Take the port from the URL the dev server printed rather than the `--port` you passed, then update the URL in your agent config to match.

### CORS error from a browser-based agent

Browser integrations must use the exact MCP endpoint origin, including its port,
and the current connection headers. Use stdio for editor integrations that launch
a local process.
