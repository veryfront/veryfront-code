import type { MCPRegistry, MCPStats } from "./types.ts";
import type { Tool } from "#veryfront/tool";
import type { Resource } from "#veryfront/resource";
import type { Prompt } from "#veryfront/prompt";
import { toolRegistry } from "#veryfront/tool";
import { resourceRegistry } from "#veryfront/resource";
import { promptRegistry } from "#veryfront/prompt";

/**
 * Return MCP registry.
 *
 * @beta
 */
export function getMCPRegistry(): MCPRegistry {
  return {
    tools: toolRegistry.getAll(),
    resources: resourceRegistry.getAll(),
    prompts: promptRegistry.getAll(),
  };
}

/** Registers tool. */
export function registerTool(id: string, tool: Tool): void {
  toolRegistry.register(id, tool);
}

/**
 * Registers a schema-backed resource. MCP reads decode URI captures exactly
 * once before validation; `mcp.enabled: false` hides list and read access.
 */
// deno-lint-ignore no-explicit-any -- the public registry accepts resources with independent parameter and result schemas
export function registerResource(id: string, resource: Resource<any, any>): void {
  resourceRegistry.register(id, resource);
}

/** Registers prompt. */
export function registerPrompt(id: string, prompt: Prompt): void {
  promptRegistry.register(id, prompt);
}

/**
 * Return MCP stats.
 *
 * @beta
 */
export function getMCPStats(): MCPStats {
  const tools = toolRegistry.getAll().size;
  const resources = resourceRegistry.getAll().size;
  const prompts = promptRegistry.getAll().size;

  return { tools, resources, prompts, total: tools + resources + prompts };
}

/**
 * Clear MCP registry.
 *
 * @beta
 */
export function clearMCPRegistry(): void {
  toolRegistry.clear();
  resourceRegistry.clear();
  promptRegistry.clear();
}
