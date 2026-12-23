---
title: "Guides"
sidebarTitle: "Overview"
description: "Goal-based guides for building and running Veryfront Code projects."
order: 0
---

Guides are recipes for specific goals. Use them when you know what you want to
build, change, run, or verify.

For concepts and boundaries, see [Concepts](../concepts/index.md). For full API
details, see [API reference](../api-reference/index.md).

## Start a project

| Goal                          | Guide                                         |
| ----------------------------- | --------------------------------------------- |
| Understand where files belong | [Project structure](./project-structure.md)   |
| Configure project behavior    | [Configuration](./configuration.md)           |
| Choose the right primitive    | [Choose a primitive](./choose-a-primitive.md) |

## Build routes

| Goal                                            | Guide                                               |
| ----------------------------------------------- | --------------------------------------------------- |
| Add pages, layouts, and dynamic routes          | [Pages and routing](./pages-and-routing.md)         |
| Load data for pages                             | [Data fetching](./data-fetching.md)                 |
| Add HTTP endpoints                              | [API routes](./api-routes.md)                       |
| Call typed REST operations                      | [REST API SDK](./api-sdk.md)                        |
| Add CORS, auth checks, logging, or timeouts     | [Middleware](./middleware.md)                       |
| Protect application routes with login           | [Application authentication](./application-auth.md) |
| Allow Google Fonts or other third-party origins | [Security headers and CSP](./security-headers.md)   |
| Set page metadata and social previews           | [Head and SEO](./head-and-seo.md)                   |
| Send protected browser mutations | [CSRF requests](./csrf-requests.md) |

## Add AI behavior

| Goal                                              | Guide                                               |
| ------------------------------------------------- | --------------------------------------------------- |
| Add an agent                                      | [Agents](./agents.md)                               |
| Choose model providers and runtime defaults       | [Providers](./providers.md)                         |
| Connect a coding harness or SDK to the AI Gateway | [AI Gateway quickstart](./ai-gateway-quickstart.md) |
| Give an agent a typed capability                  | [Tools](./tools.md)                                 |
| Approve tool calls without Veryfront Cloud        | [Self-hosted approvals](./approvals-self-hosted.md) |
| Measure agent behavior with evals                 | [Evals](./evals.md)                                 |
| Emit app and eval dashboard metrics               | [Project metrics](./project-metrics.md)             |
| Investigate workflows and model calls | [Runtime dashboards](./runtime-dashboards.md) |
| Add memory or streamed responses                  | [Memory and streaming](./memory-and-streaming.md)   |
| Parse Agent Events Protocol frames                | [Agent Events Protocol](./agent-events.md)          |
| Build document Q&A with RAG                       | [Build a RAG app](./build-a-rag-app.md)             |
| Search source-controlled project knowledge        | [Project knowledge](./project-knowledge.md)         |
| Coordinate more than one agent                    | [Multi-agent](./multi-agent.md)                     |
| Package reusable agent instructions               | [Skills](./skills.md)                               |
| Compare eval runs | [Eval comparison](./eval-comparison.md) |
| Export eval reports | [Eval reporting](./eval-reporting.md) |

## Build chat

| Goal                                   | Guide                               |
| -------------------------------------- | ----------------------------------- |
| Build app UI with primitive components | [UI components](./ui-components.md) |
| Add a preset or custom chat interface  | [Build a chat UI](./chat-ui.md)     |
| Use headless chat state                | [Chat hooks](./chat-hooks.md)       |

## Run background work

| Goal                                       | Guide                                                   |
| ------------------------------------------ | ------------------------------------------------------- |
| Define reusable background work            | [Tasks](./tasks.md)                                     |
| Coordinate multi-step work                 | [Workflows](./workflows.md)                             |
| Add loops, large artifacts, or progress UI | [Workflows: advanced](./workflows-advanced.md)          |
| Run durable work                           | [Runs](./runs.md)                                       |
| Connect a local or self-hosted runtime     | [Connect a runtime](./connect-runtime.md)               |
| Know what a run stores as input and output | [Run input and output](./run-input-output.md)           |
| Ingest documents into project knowledge    | [CLI knowledge ingestion](./cli-knowledge-ingestion.md) |
| Run bounded workflow loops | [Workflow loops](./workflow-loops.md) |
| Build workflow controls and progress UI | [Workflow UI](./workflow-ui.md) |
| Remove terminal workflow runs | [Workflow retention](./workflow-retention.md) |

## Connect external systems

| Goal                                               | Guide                                                   |
| -------------------------------------------------- | ------------------------------------------------------- |
| Sign users in with OAuth                           | [OAuth](./oauth.md)                                     |
| Protect app users with OIDC                        | [Application authentication](./application-auth.md)     |
| Add connector-backed service tools                 | [Integrations](./integrations.md)                       |
| Set up GitHub                                      | [GitHub](./integrations/github.md)                      |
| Set up Jira                                        | [Jira](./integrations/jira.md)                          |
| Set up Salesforce                                  | [Salesforce](./integrations/salesforce.md)              |
| Recover denied, expired, or replaced connections   | [Integration recovery](./integrations/recovery.md)      |
| Choose integration credentials and scopes          | [Credentials and scopes](./integrations/credentials.md) |
| Expose tools, prompts, and resources to assistants | [MCP server](./mcp-server.md)                           |
| Connect coding agents to the dev server            | [Coding agents](./coding-agents.md)                     |
| Run isolated commands or file operations           | [Sandbox](./sandbox.md)                                 |

## Deploy and extend

| Goal                                    | Guide                                                            |
| --------------------------------------- | ---------------------------------------------------------------- |
| Run Veryfront in your own environment   | [Self-host Veryfront Code](./self-hosting.md)                    |
| Manage Veryfront Cloud deployments      | [Manage Cloud deployments](./deploying.md)                       |
| Configure Cloud environment access      | [Manage Cloud environment access](./cloud-environment-access.md) |
| Deploy a reviewed Git commit from CI    | [Deploy from CI](./deploy-from-ci.md)                            |
| Move an immutable Studio release to Git | [Move Studio changes into Git](./move-studio-changes-to-git.md)  |
| Review shipped UI components            | [Storybook UI workbench](./storybook-ui-workbench.md)            |
| Run agents as separate services         | [Agent service runtime](./agent-service-runtime.md)              |
| Enable reusable runtime infrastructure  | [Extensions](./extensions.md)                                    |
| Write, test, and package an extension   | [Author extensions](./extension-authoring.md)                    |

## Troubleshoot

| Goal                                 | Guide                          |
| ------------------------------------ | ------------------------------ |
| Look up an error slug you were shown | [Error reference](./errors.md) |
