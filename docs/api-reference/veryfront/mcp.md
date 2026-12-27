---
title: "veryfront/mcp"
description: "MCP server exposing tools, prompts, and resources. Resource-template captures are percent-decoded exactly once; malformed escapes are not found, and resources with `mcp.enabled: false` are omitted from both lists and reads. Object output schemas that compile are included in discovery. Calls to those tools validate output and return its snapshot as structured content and serialized text. Validators without JSON Schema compilation omit output contracts; native schemas still validate results, and raw schemas retain text-only results. Contracts without a root object type retain text-only results but are still validated. Contracts that do not compile are omitted from discovery; native schemas still validate text-only results, and raw schemas fail calls with a generic error."
order: 21
status: stable
---

## Import

```ts
import {
  buildFormElicitation,
  buildUrlElicitation,
  createMCPServer,
  registerPrompt,
  registerResource,
  registerTool,
} from "veryfront/mcp";
```

## Examples

```ts
import { createMCPServer } from "veryfront/mcp";
import { tool } from "veryfront/tool";
import { defineSchema } from "veryfront/schemas";

// Tools auto-register with MCP when defined
tool({
  id: "search",
  description: "Search docs",
  inputSchema: defineSchema((v) => v.object({ query: v.string() }))(),
  execute: async ({ query }) => ({ results: [] }),
});

// Start MCP server - registered tools are exposed automatically.
// `auth` is required: use bearer for production, or the explicit
// `{ type: "none", allowUnauthenticated: true }` opt-in for local dev only.
const server = createMCPServer({
  enabled: true,
  auth: { type: "none", allowUnauthenticated: true },
});
```

## API

### `createMCPServer(config)`

Create mcpserver.

**Returns:** `MCPServer`

## Exports

### Functions

| Name                    | Description                                                                                                                                        | Source                                                                                 |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `buildFormElicitation`  | Builds form elicitation.                                                                                                                           | [source](https://github.com/veryfront/veryfront-code/blob/main/src/mcp/elicitation.ts) |
| `buildUrlElicitation`   | Builds URL elicitation.                                                                                                                            | [source](https://github.com/veryfront/veryfront-code/blob/main/src/mcp/elicitation.ts) |
| `clearMCPRegistry`      | **Beta.** Clear MCP registry.                                                                                                                      | [source](https://github.com/veryfront/veryfront-code/blob/main/src/mcp/registry.ts)    |
| `createMCPServer`       | Create mcpserver.                                                                                                                                  | [source](https://github.com/veryfront/veryfront-code/blob/main/src/mcp/server.ts)      |
| `formatSSEEvent`        | **Beta.**                                                                                                                                          | [source](https://github.com/veryfront/veryfront-code/blob/main/src/mcp/sse.ts)         |
| `formatSSEPrimingEvent` | **Beta.** Format an SSE priming event.                                                                                                             | [source](https://github.com/veryfront/veryfront-code/blob/main/src/mcp/sse.ts)         |
| `formatSSERetry`        | **Beta.** Formats sseretry.                                                                                                                        | [source](https://github.com/veryfront/veryfront-code/blob/main/src/mcp/sse.ts)         |
| `getMCPRegistry`        | **Beta.** Return MCP registry.                                                                                                                     | [source](https://github.com/veryfront/veryfront-code/blob/main/src/mcp/registry.ts)    |
| `getMCPStats`           | **Beta.** Return MCP stats.                                                                                                                        | [source](https://github.com/veryfront/veryfront-code/blob/main/src/mcp/registry.ts)    |
| `registerPrompt`        | Registers prompt.                                                                                                                                  | [source](https://github.com/veryfront/veryfront-code/blob/main/src/mcp/registry.ts)    |
| `registerResource`      | Registers a schema-backed resource. MCP reads decode URI captures exactly once before validation; `mcp.enabled: false` hides list and read access. | [source](https://github.com/veryfront/veryfront-code/blob/main/src/mcp/registry.ts)    |
| `registerTool`          | Registers tool.                                                                                                                                    | [source](https://github.com/veryfront/veryfront-code/blob/main/src/mcp/registry.ts)    |

### Classes

| Name             | Description                     | Source                                                                                |
| ---------------- | ------------------------------- | ------------------------------------------------------------------------------------- |
| `MCPServer`      | Implement mcpserver.            | [source](https://github.com/veryfront/veryfront-code/blob/main/src/mcp/server.ts)     |
| `SessionManager` | **Beta.**                       | [source](https://github.com/veryfront/veryfront-code/blob/main/src/mcp/session.ts)    |
| `TaskStore`      | **Beta.** Implement task store. | [source](https://github.com/veryfront/veryfront-code/blob/main/src/mcp/task-store.ts) |

### Types

| Name                     | Description                                                                                                 | Source                                                                                        |
| ------------------------ | ----------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `ElicitationRequest`     | Request payload for elicitation.                                                                            | [source](https://github.com/veryfront/veryfront-code/blob/main/src/mcp/elicitation.ts)        |
| `FormElicitationOptions` | Options accepted by form elicitation.                                                                       | [source](https://github.com/veryfront/veryfront-code/blob/main/src/mcp/elicitation.ts)        |
| `MCPServerConfig`        | Configuration used by mcpserver.                                                                            | [source](https://github.com/veryfront/veryfront-code/blob/main/src/mcp/schemas/mcp.schema.ts) |
| `MCPStats`               | **Beta.** Public API contract for MCP stats.                                                                | [source](https://github.com/veryfront/veryfront-code/blob/main/src/mcp/schemas/mcp.schema.ts) |
| `MCPTool`                | Generic MCP tool definition                                                                                 | [source](https://github.com/veryfront/veryfront-code/blob/main/src/mcp/types.ts)              |
| `Task`                   | **Beta.** Public API contract for task.                                                                     | [source](https://github.com/veryfront/veryfront-code/blob/main/src/mcp/task-store.ts)         |
| `ToolAnnotations`        | Behavioral hints for MCP clients (MCP 2025-11-25). Guides auto-approval, confirmation prompts, and caching. | [source](https://github.com/veryfront/veryfront-code/blob/main/src/mcp/annotations.ts)        |
| `ToolListEntry`          | **Beta.** Wire format for a single tool in a tools/list response.                                           | [source](https://github.com/veryfront/veryfront-code/blob/main/src/mcp/types.ts)              |
| `UrlElicitationOptions`  | Options accepted by URL elicitation.                                                                        | [source](https://github.com/veryfront/veryfront-code/blob/main/src/mcp/elicitation.ts)        |
