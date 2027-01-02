---
title: "veryfront/agent"
description: "AI agents with memory, tools, and multi-agent composition."
order: 2
status: stable
---

## Import

```ts
import {
  agent,
  createMemory,
  getAgent,
  getAgentsAsTools,
  getAllAgents,
  registerAgent,
} from "veryfront/agent";
```

## Examples

### Basic agent

```ts
import { agent } from "veryfront/agent";

const assistant = agent({
  system: "You are a helpful assistant.",
});
```

### Agent with tools

```ts
import { agent } from "veryfront/agent";
import { tool } from "veryfront/tool";
import { defineSchema } from "veryfront/schemas";

const searchTool = tool({
  id: "search",
  description: "Search the knowledge base",
  inputSchema: defineSchema((v) =>
    v.object({
      query: v.string().describe("Knowledge base search query"),
    })
  )(),
  execute: async ({ query }) => ({ results: [] }),
});

const assistant = agent({
  system: "You are a helpful assistant.",
  tools: { search: searchTool },
  maxSteps: 5,
  memory: { type: "conversation", maxMessages: 50 },
});
```

### Agent with materialized runtime tools

```ts
import { agent } from "veryfront/agent";
import { createRemoteMCPToolSource, loadRemoteToolsFromSource } from "veryfront/tool";

const docsTools = createRemoteMCPToolSource({
  id: "docs-mcp",
  endpoint: "https://docs.example.com/mcp",
  headers: { Authorization: "Bearer <TOKEN>" },
});

const runtimeTools = await loadRemoteToolsFromSource(docsTools, {
  context: { projectId: "proj_123" },
  toolNameAliases: { search_docs: "docs_search" },
});

const assistant = agent({
  system: "Use the docs tools when the answer needs project documentation.",
  tools: runtimeTools,
  maxSteps: 5,
});
```

### Agent with skills

```ts
import { agent } from "veryfront/agent";

const assistant = agent({
  system: "You are a support engineer. Use skills when relevant.",
  skills: ["incident-response", "repo-maintainer"], // omit for all visible skills
  tools: {
    Read: true,
    github__list_issues: true,
  },
});
```

### Streaming API route

```ts
// app/api/ag-ui/route.ts
import { agent, createAgUiHandler } from "veryfront/agent";

const assistant = agent({
  system: "You are a helpful assistant.",
});

export const POST = createAgUiHandler({ agent: assistant });
```

### Multi-agent composition

```ts
import { agent, getAgentsAsTools, registerAgent } from "veryfront/agent";

const researcher = agent({ system: "Research topics thoroughly." });
const writer = agent({ system: "Write clear prose." });

registerAgent("researcher", researcher);
registerAgent("writer", writer);

const orchestrator = agent({
  system: "Coordinate research and writing.",
  tools: getAgentsAsTools(),
  maxSteps: 8,
});
```

## API

### `agent(config)`

Agent helper.

| Property                 | Type                                                                                                | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Source                                                                             |
| ------------------------ | --------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `id?`                    | `string`                                                                                            | Unique identifier (auto-generated if omitted)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/types.ts) |
| `name?`                  | `string`                                                                                            | Human-readable display name for registry and control-plane listings.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/types.ts) |
| `avatarUrl?`             | `string`                                                                                            | Absolute avatar URL for registry, Studio, and chat identity surfaces.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/types.ts) |
| `description?`           | `string`                                                                                            | Optional summary shown in registry and control-plane listings.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/types.ts) |
| `listed?`                | `boolean`                                                                                           | Set `false` for a sub-agent that people do not pick directly. It stays callable as a delegate. Defaults to `true`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/types.ts) |
| `model?`                 | `ModelString`                                                                                       | Optional model string in "provider/model" format.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/types.ts) |
| `system`                 | <code>AgentSystem &#124; (() =&gt; AgentSystem) &#124; (() =&gt; Promise&lt;AgentSystem&gt;)</code> | System instructions as text or structured messages. Structured messages preserve provider-specific metadata such as prompt-cache breakpoints.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/types.ts) |
| `projectContext?`        | <code>&#123; projectId: string; branchId?: string &#124; null &#125;</code>                         | Project this agent runs against. Rendered as a `<project_context>` block so the agent knows the project reference and branch instead of asking for them. Hosts that already compose a full call context (the hosted chat runtime, project-runtime agent runs) supply it at that layer instead.                                                                                                                                                                                                                                                                                                                                                | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/types.ts) |
| `environmentContext?`    | `string`                                                                                            | Use this property for host-supplied browser display facts rendered in an `<environment_context>` block. It cannot replace the server-authored UTC `<runtime_context>` snapshot for a run.                                                                                                                                                                                                                                                                                                                                                                                                                                                     | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/types.ts) |
| `tools?`                 | <code>boolean &#124; Record&lt;string, Tool &#124; boolean&gt;</code>                               | Project tools available to this agent.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/types.ts) |
| `toolLoading?`           | `"eager" \| "deferred" \| "proxy"`                                                                  | Load schemas immediately (eager), after discovery (deferred), or keep discovered function schemas server-side and call through veryfront__tool_call (proxy). Proxy retains direct schemas for bootstrap and provider-native tools.                                                                                                                                                                                                                                                                                                                                                                                                            | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/types.ts) |
| `eagerTools?`            | `string[]`                                                                                          | Expose up to 16 exact authorized tool schemas immediately in deferred or proxy mode. Other tools stay discoverable through `veryfront__tool_search`. In eager mode these tools are kept when a provider's schema limit caps the catalog. This does not grant tool access or replace the trusted skill loader. Applies to root runs; hosted `invoke_agent` child runs do not apply it. Omit to keep the runtime startup defaults.                                                                                                                                                                                                              | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/types.ts) |
| `optionalEagerTools?`    | `string[]`                                                                                          | Best-effort initial schemas for up to 16 exact tool names. Only tools in the final authorized, provider-visible catalog are exposed; missing or denied tools are ignored. Does not grant access or displace required `eagerTools` schemas when the model's tool limit is reached. Root runs only.                                                                                                                                                                                                                                                                                                                                             | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/types.ts) |
| `toolResultContext?`     | `boolean \| ToolResultContextLimits`                                                                | Return references for oversized model-facing tool results, with bounded veryfront__get_tool_result reads. Raw results remain available to events and callbacks. Omit or false to preserve inline result behavior.                                                                                                                                                                                                                                                                                                                                                                                                                             | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/types.ts) |
| `knowledge?`             | <code>boolean &#124; string &#124; string[] &#124; Record&lt;string, boolean&gt;</code>             | Enable framework knowledge retrieval and select project-relative files. true selects all knowledge; strings and arrays select paths or globs; map entries grant or exclude paths, with exclusions taking precedence. Omission, false, and empty selections do not enable the framework tool. Where the framework reads the knowledge manifest, a path or glob that matches no knowledge file fails the agent's knowledge search, naming the agent and the entry; exclusions that match nothing are allowed. A native hosted agent stream resolves its scope in Veryfront Cloud's search endpoint, which validates the selector there instead. | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/types.ts) |
| `knowledgeSearchFirst?`  | `boolean`                                                                                           | With knowledge enabled, the first model step of each user turn must call the knowledge search tool, so an answer rests on a search made in that run. Later steps choose freely. Not forced when the turn has one step left, or when the model rejects a forced tool (Anthropic with thinking, Kimi). Default true; false lets the model decide.                                                                                                                                                                                                                                                                                               | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/types.ts) |
| `delegates?`             | `string[]`                                                                                          | Exact registered agent ids this agent may call through scoped `agent_<id>` tools. Each delegate keeps its own model, skills, and tools.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/types.ts) |
| `sandbox?`               | `object`                                                                                            | Optional sandbox selection for runtime-owned sandbox tools such as `bash`. `id` attaches to an existing sandbox session and detaches on run cleanup. When omitted, sandbox tools lazily create a request/project-scoped session.                                                                                                                                                                                                                                                                                                                                                                                                              | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/types.ts) |
| `providerTools?`         | `string[]`                                                                                          | Provider-native tools executed by the selected model provider, such as Anthropic `web_search` and `web_fetch`. Web search and web fetch are not available on Veryfront-hosted models, because Veryfront processes hosted inference in the EU only. See the Tools guide, "Web search and web fetch".                                                                                                                                                                                                                                                                                                                                           | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/types.ts) |
| `mcpServers?`            | `AgentMcpServerConfig[]`                                                                            | Remote MCP servers available to this agent.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/types.ts) |
| `toolApproval?`          | `readonly AgentToolApprovalRule[]`                                                                  | Approval rules for every tool call this agent makes: its own tools, host and project tools, and MCP and other remote tools. A matching call asks for approval even when the tool does not; every matching rule and the tool's own policy combine, each strictness winning, and the call asks once. Every rule names its approvers. `[{ tools: ["transfer_*"], approvers: [role("admin")] }, { destructive: true, approvers: [role("admin"), role("owner")] }]`.                                                                                                                                                                               | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/types.ts) |
| `actsForPeople?`         | `ActsForPeopleDeclaration`                                                                          | Preview, not yet active: the delegated capabilities this agent may use to act for the person a run acts for, grouped by tier. Each tool lists the ones it uses in its own `actsForPerson`. Admin capabilities and `input_requests.answer` are refused. A declaration grants nothing: an account admin and then the person still have to allow it. `audiences` declares scopes of the account's delegated audiences by audience URI, in the same tiers; a tool names one as `<audience URI>#<scope>`. `{ read: ["projects.search"], write: ["schedules.pause"] }`.                                                                             | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/types.ts) |
| `maxSteps?`              | `number`                                                                                            | Max tool-call iterations per request                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/types.ts) |
| `maxStepOutputTokens?`   | `number`                                                                                            | Maximum output tokens for each model call, including additive thinking tokens.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/types.ts) |
| `answers?`               | `readonly string[]`                                                                                 | The answers a workflow step asks this agent for, such as `["Urgent", "Normal", "Low"]`. A step that runs the agent gets one of them as `object.answer`, which a later step or condition reads. Only workflow steps ask: the agent answers chat and API callers in its own words. Ignored when the agent declares an `outputSchema`.                                                                                                                                                                                                                                                                                                           | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/types.ts) |
| `outputSchema?`          | <code>Schema&lt;TOutput&gt; &#124; JsonSchema</code>                                                | Constrain every response to a schema, produced via `defineSchema((v) => …)` (or any `SchemaValidator`-backed builder), or a raw JSON Schema object.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/types.ts) |
| `temperature?`           | `number`                                                                                            | Sampling temperature for model generation. Defaults to 0.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/types.ts) |
| `parallelToolCalls?`     | `boolean`                                                                                           | Allow parallel provider tool calls. Omit to retain the provider default.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/types.ts) |
| `thinking?`              | `RuntimeAgentThinkingConfig`                                                                        | Provider-neutral reasoning / thinking configuration for hosted runtimes.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/types.ts) |
| `streaming?`             | `boolean`                                                                                           | Enable streaming responses                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/types.ts) |
| `memory?`                | `MemoryConfig`                                                                                      | Conversation memory persisted across `stream()` / `generate()` calls on this instance. Omit for the stateless default: every call runs in isolation, which keeps concurrent fan-out on a shared instance correct. When set, the instance accumulates one shared conversation, so reuse it sequentially, not across concurrent independent runs (use a separate instance per run for that). Set `enabled: false` to force the stateless behavior explicitly.                                                                                                                                                                                   | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/types.ts) |
| `middleware?`            | `AgentMiddleware[]`                                                                                 | Execution middleware pipeline                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/types.ts) |
| `edge?`                  | `EdgeConfig`                                                                                        | Edge runtime configuration                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/types.ts) |
| `multimodal?`            | <code>&#123; vision?: boolean; audio?: boolean &#125;</code>                                        | Enable vision and/or audio                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/types.ts) |
| `allowedModels?`         | `ModelString[]`                                                                                     | Restrict runtime model overrides to these "provider/model" strings.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/types.ts) |
| `resolveModelTransport?` | `ModelTransportResolver`                                                                            | Optional request-aware hook for overriding the resolved model runtime and provider transport options on a per-call basis.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/types.ts) |
| `resolveRuntimeState?`   | `RuntimeStateResolver`                                                                              | Optional step-boundary hook for refreshing the runtime system prompt and host-owned context during a long-lived run.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/types.ts) |
| `onToolResult?`          | `ToolExecutionResultHandler`                                                                        | Optional hook invoked after the runtime executes a configured local, registry, integration, or remote tool and before the tool result is persisted or streamed back to callers.                                                                                                                                                                                                                                                                                                                                                                                                                                                               | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/types.ts) |
| `skills?`                | `SkillSelector`                                                                                     | Select visible skill IDs or this agent's own skill short names advertised in this agent's system prompt and authorized for `veryfront__load_skill`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/types.ts) |
| `eagerSkills?`           | `string[]`                                                                                          | Load an authorized skill root through the framework skill loader before the first model call. Accepts at most one entry: an exact skill ID or the agent's own short name. Skill references remain deferred. Hosted children load only their own configured skill, never the parent's startup skill. Omit or pass an empty list to start without a preloaded skill.                                                                                                                                                                                                                                                                            | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/types.ts) |
| `suggestions?`           | `SuggestionsConfig`                                                                                 | Prompt starters shown on an empty chat.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/types.ts) |
| `security?`              | `false \| AgentSecurityConfig`                                                                      | Default protections: prompt injection blocking, and masking of personal data in complete answers. Set to `false` to disable them. Streamed answers are masked only with `{ output: { filterStreamedPII: true } }`. Sub-agents that have no own setting take that option over. Older frameworks running a separate project run need an explicit setting. With the option on, reasoning text is masked too.                                                                                                                                                                                                                                     | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/types.ts) |

**Returns:** <code>Agent&lt;InferAgentOutputSchema&lt;TOutputSchema&gt;&gt;</code>

### `agent.generate(input)`

Run the agent and return a complete response. Pass an object whose `input` is a string or message array, such as `agent.generate({ input: "Hello" })`.

**Returns:** <code>Promise&lt;AgentResponse&lt;InferAgentOutputSchema&lt;TOutputSchema&gt;&gt;&gt;</code>

### `agent.generate(input)`

Run the agent and return a complete response. Pass an object whose `input` is a string or message array, such as `agent.generate({ input: "Hello" })`.

**Returns:** <code>Promise&lt;AgentResponse&lt;TOutput&gt;&gt;</code>

### `agent.stream(input)`

Run the agent and stream the response. Returns a result with `.toDataStreamResponse()` for API routes.

**Returns:** <code>Promise&lt;AgentStreamResult&gt;</code>

### `agent.respond(request, options)`

Stream a `Response` from HTTP messages. Pass optional route context with `agent.respond(request, { context })`.

**Returns:** <code>Promise&lt;Response&gt;</code>

### `agent.getMemory()`

Get the agent's memory instance.

**Returns:** <code>Memory&lt;Message&gt;</code>

### `agent.getMemoryStats()`

Get memory usage statistics (message count, estimated tokens, type).

**Returns:** <code>Promise&lt;&#123; totalMessages: number; estimatedTokens: number; type: string &#125;&gt;</code>

### `agent.clearMemory()`

Clear all stored messages from memory.

**Returns:** <code>Promise&lt;void&gt;</code>

## Exports

### Functions

| Name                       | Description                                                       | Source                                                                                                            |
| -------------------------- | ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `agent`                    | Agent helper.                                                     | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/factory.ts)                              |
| `agentAsTool`              |                                                                   | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/composition/composition.ts)              |
| `createAgUiHandler`        | Handler for create AG-UI.                                         | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/ag-ui/handler.ts)                        |
| `createEphemeralAgent`     | Build an agent runtime without adding it to the project registry. | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/factory.ts)                              |
| `createMemory`             | Create memory.                                                    | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/memory/memory.ts)                        |
| `getAgent`                 | Return agent.                                                     | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/composition/composition.ts)              |
| `getAgentsAsTools`         | Return agents as tools.                                           | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/composition/composition.ts)              |
| `getAllAgentIds`           | Return all agent IDs.                                             | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/composition/composition.ts)              |
| `getAllAgents`             | Return the visible agents as an ID-keyed snapshot.                | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/composition/composition.ts)              |
| `registerAgent`            | Registers agent.                                                  | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/composition/composition.ts)              |
| `veryfrontApiMcpServer`    | Veryfront API MCP server helper.                                  | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/hosted/veryfront-cloud-agent-service.ts) |
| `veryfrontStudioMcpServer` | Veryfront Studio MCP server helper.                               | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/hosted/veryfront-cloud-agent-service.ts) |

### Classes

| Name                   | Description                                                                 | Source                                                                                          |
| ---------------------- | --------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `BufferMemory`         | Implement buffer memory.                                                    | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/memory/memory.ts)      |
| `ConversationMemory`   | Implement conversation memory.                                              | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/memory/memory.ts)      |
| `InMemorySlotProvider` | Keep slots in this provider instance for reuse across conversations.        | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/memory/slots.ts)       |
| `RedisSlotProvider`    | Keep slots in Redis for reuse across conversations, restarts and instances. | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/memory/redis-slots.ts) |
| `SummaryMemory`        | Implement summary memory.                                                   | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/memory/memory.ts)      |

### Types

| Name                         | Description                                                                                                                                                                                                                                                                         | Source                                                                                               |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `Agent`                      | Public API contract for agent.                                                                                                                                                                                                                                                      | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/types.ts)                   |
| `AgentConfig`                | Configuration used by agent.                                                                                                                                                                                                                                                        | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/types.ts)                   |
| `AgentContext`               | Context for agent.                                                                                                                                                                                                                                                                  | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/schemas/agent.schema.ts)    |
| `AgentGenerateInput`         | Request payload accepted by `Agent.generate`.                                                                                                                                                                                                                                       | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/types.ts)                   |
| `AgentMessage`               | Message exchanged with an agent.                                                                                                                                                                                                                                                    | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/schemas/agent.schema.ts)    |
| `AgentMiddleware`            | Public API contract for agent middleware. You must call `next` at most once during one middleware invocation. The continuation becomes invalid when the middleware's returned promise settles. Calling it again or after settlement rejects with the registered `middleware-error`. | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/types.ts)                   |
| `AgentOutputSchema`          | Schema accepted by `outputSchema`, in either supported form.                                                                                                                                                                                                                        | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/types.ts)                   |
| `AgentResponse`              | Response payload for agent.                                                                                                                                                                                                                                                         | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/schemas/agent.schema.ts)    |
| `AgentStatus`                | Public API contract for agent status.                                                                                                                                                                                                                                               | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/schemas/agent.schema.ts)    |
| `AgentStreamInput`           | Request payload accepted by `Agent.stream`.                                                                                                                                                                                                                                         | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/types.ts)                   |
| `AgentStreamResult`          | Result returned from agent stream.                                                                                                                                                                                                                                                  | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/types.ts)                   |
| `AgentSystem`                | System instructions accepted by an agent runtime.                                                                                                                                                                                                                                   | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/types.ts)                   |
| `AgUiHandlerConfigWithAgent` | Public API contract for AG-UI handler config with agent.                                                                                                                                                                                                                            | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/ag-ui/handler.ts)           |
| `AgUiHandlerOptions`         | Options accepted by AG-UI handler.                                                                                                                                                                                                                                                  | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/ag-ui/handler.ts)           |
| `EdgeConfig`                 | Configuration used by edge.                                                                                                                                                                                                                                                         | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/schemas/agent.schema.ts)    |
| `Memory`                     | Public API contract for memory.                                                                                                                                                                                                                                                     | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/memory/memory-interface.ts) |
| `MemoryConfig`               | Configuration used by memory.                                                                                                                                                                                                                                                       | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/schemas/agent.schema.ts)    |
| `MemorySlot`                 | One named text value in a scope.                                                                                                                                                                                                                                                    | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/memory/slots.ts)            |
| `MemorySlotProvider`         | Store named values independently of conversation history.                                                                                                                                                                                                                           | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/memory/slots.ts)            |
| `MemorySlotsConfig`          | Recall a scope before inference and optionally select a value after a completed turn.                                                                                                                                                                                               | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/memory/slots.ts)            |
| `MemorySlotScope`            | A namespace selected by application code for a set of named values.                                                                                                                                                                                                                 | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/memory/slots.ts)            |
| `MessagePart`                | Public API contract for message part.                                                                                                                                                                                                                                               | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/schemas/agent.schema.ts)    |
| `ModelProvider`              | Public API contract for model provider.                                                                                                                                                                                                                                             | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/schemas/agent.schema.ts)    |
| `ModelString`                | Model configuration string format: "provider/model-name" Examples: "openai/gpt-4", "anthropic/claude-3-5-sonnet"                                                                                                                                                                    | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/types.ts)                   |
| `RedisSlotClient`            | A connected Redis client that can run scripts: an ioredis or a node-redis client.                                                                                                                                                                                                   | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/memory/redis-slots.ts)      |
| `RedisSlotProviderConfig`    | Configuration used by `RedisSlotProvider`.                                                                                                                                                                                                                                          | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/memory/redis-slots.ts)      |
| `ResolvedRuntimeState`       | State for resolved runtime.                                                                                                                                                                                                                                                         | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/types.ts)                   |
| `RuntimeStateRequest`        | Request payload for runtime state.                                                                                                                                                                                                                                                  | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/types.ts)                   |
| `StreamToolCall`             | Public API contract for stream tool call.                                                                                                                                                                                                                                           | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/schemas/agent.schema.ts)    |
| `ToolCall`                   | Public API contract for tool call.                                                                                                                                                                                                                                                  | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/schemas/agent.schema.ts)    |

## Deep imports

These import paths group focused functionality under this module. Each is a separate barrel; import only what you need.

### `veryfront/agent/service`

**Beta:** this import path can change in a minor release.

Run agents in your own service, and connect a runtime that you host.

```ts
import {
  createExternalAgentWorkerClient,
  createHostedFormInputTool,
  startNodeVeryfrontCloudAgentService,
} from "veryfront/agent/service";
```

#### Functions

| Name                                  | Description                                | Source                                                                                                            |
| ------------------------------------- | ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------- |
| `createExternalAgentWorkerClient`     | Create external agent worker client.       | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/service/external-worker-client.ts)       |
| `createHostedFormInputTool`           | Create hosted form input tool.             | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/hosted/form-input-tool.ts)               |
| `startNodeVeryfrontCloudAgentService` | Starts node Veryfront Cloud agent service. | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/hosted/veryfront-cloud-agent-service.ts) |

#### Classes

| Name                                   | Description                                                                    | Source                                                                                                      |
| -------------------------------------- | ------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------- |
| `ConversationRunEventEncoder`          |                                                                                | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/conversation/run-events.ts)        |
| `ExternalAgentWorkerRunLeaseLostError` | A session update was refused because the worker no longer holds the run lease. | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/service/external-worker-client.ts) |

#### Types

| Name                                              | Description                                                                                            | Source                                                                                                            |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------- |
| `ConversationRunEventEncoderOptions`              | Options accepted by the conversation run event encoder.                                                | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/conversation/run-events.ts)              |
| `ExternalAgentWorkerClient`                       | Public API contract for external agent worker client.                                                  | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/service/external-worker-client.ts)       |
| `ExternalAgentWorkerClientOptions`                | Options accepted by external agent worker client.                                                      | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/service/external-worker-client.ts)       |
| `HostedFormInputToolContext`                      | Context for hosted form input tool.                                                                    | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/hosted/form-input-tool.ts)               |
| `NodeVeryfrontCloudAgentServiceOptions`           | Options accepted by node Veryfront Cloud agent service, including deploymentArtifact for GET /version. | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/hosted/veryfront-cloud-agent-service.ts) |
| `NodeVeryfrontCloudAgentServicePreparedExecution` | Full type of a prepared cloud agent chat execution, ready to stream or detach.                         | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/hosted/cloud-agent-chat-execution.ts)    |
| `StartNodeAgentServiceResult`                     | Result returned from start node agent service.                                                         | [source](https://github.com/veryfront/veryfront-code/blob/main/src/agent/service/runtime.ts)                      |
