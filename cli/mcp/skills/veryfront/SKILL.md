---
name: veryfront
description: >-
  Use for any work with Veryfront: building, running, deploying or debugging apps and agents with
  Veryfront Code, Studio, Cloud, the Veryfront Agent, the AI Gateway, sandboxes or the Veryfront MCP
  server. Triggers: a veryfront.json, veryfront.config.ts or Veryfront AGENTS.md in the project;
  `npm create veryfront`; `npx veryfront`; the `veryfront` package; api.veryfront.com; veryfront.com.
license: Apache-2.0
metadata:
  author: veryfront
  version: "0.5.4"
  homepage: https://veryfront.com
  docs: https://veryfront.com/docs
---

# Veryfront

The docs are the source of truth. Read the page for the task before you act: the CLI, the models
and the docs change every week, so do not work from memory.

## Find the page

1. Start at the index you need, not the whole site. Framework files (agents, tools, skills, memory,
   workflows, evals in code): https://veryfront.com/docs/code/llms.txt. CLI commands, MCP tools,
   REST and the SDK: https://veryfront.com/docs/reference/llms.txt. Anything else, such as Studio
   and Cloud: https://veryfront.com/docs/llms.txt, which lists the guides and links every index.
2. Read the page as Markdown: add `.md` to its URL. Do its "Before you start" steps first.
3. In a Veryfront project, read `AGENTS.md` at the project root first.
4. If the guides do not answer it, open the Code or API Reference index before you answer. If the
   docs still do not cover it, say so. Do not fill the gap from memory.

## Choose how to act

- **You have a terminal:** use the CLI, `npx veryfront <command>`. `npx veryfront doctor` and
  `npx veryfront whoami` show where you stand.
- **No terminal:** use the Veryfront MCP server, https://api.veryfront.com/mcp. An app's tools
  (Gmail, Notion…) are only on the project's server, `https://api.veryfront.com/projects/<project ID or slug>/mcp`.
- **Code the user ships** calls Veryfront through the `veryfront` packages or the AI Gateway, as the
  page shows.
- **Live state** (projects, agents, runs, connections, models) comes from the CLI or MCP, never from
  the docs or memory.

## Rules

1. Prompts never reach you: pass every choice as a flag (`--template ai-agent`, `pull --yes`). If a
   choice has no flag, ask the user.
2. An app needs a model: `npx veryfront login` (the AI Gateway) or a provider key such as
   `OPENAI_API_KEY`. Signed in, the gateway is used unless the agent names a `<provider>/<model>`
   you hold a key for. With neither, the app starts and chat fails.
3. Take model ids from the live catalog.
4. Connect apps the way the user works: in a terminal, `npx veryfront integration connect <app>
   --project <slug>`, then the user approves in the browser; in a chat, the Connect card. Never tell a
   chat user to run a command.
5. Only a person can sign in, approve access, connect an app, buy credits, invite people or revoke
   access. Ask once, then wait. Never work around it.
6. The API key goes in `VERYFRONT_API_KEY` (and the SDK's base URL in `VERYFRONT_API_URL`).
   `VERYFRONT_API_TOKEN` is deprecated: do not set it or tell users to.
7. Cloud commands and gateway evals need a linked project: `pull` or `push` writes
   `.veryfront/project.json`, or set `VERYFRONT_PROJECT_SLUG`. `veryfront.json` is legacy.
8. Verify before you report: run it and report only what you saw. There is no way yet to ask a local
   agent a question without a browser; until there is, say what you could not check. Never
   invent a key, id or URL.
