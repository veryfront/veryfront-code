import type { MCPRegistry, MCPStats } from "./types.ts";
import type { Tool } from "#veryfront/tool";
import type { Resource } from "#veryfront/resource";
import type { Prompt } from "#veryfront/prompt";
import { toolRegistry } from "#veryfront/tool/registry.ts";
import { resourceRegistry } from "#veryfront/resource/registry.ts";
import { promptRegistry } from "#veryfront/prompt/registry.ts";
import { ProjectScopedRegistryManager } from "#veryfront/registry/project-scoped-registry-manager.ts";
import { INITIALIZATION_ERROR } from "#veryfront/errors";
import type { DiscoveryResult } from "#veryfront/discovery/types.ts";

const discoveryFailures = new ProjectScopedRegistryManager<Error>("mcp-discovery-failure");
type MCPDiscoveryKind = "resource" | "prompt";
const resultFailures = new WeakMap<DiscoveryResult, Partial<Record<MCPDiscoveryKind, Error>>>();

/** Publish discovery failures with the same source scope and transaction as the registries. */
export function recordMCPDiscoveryFailure(
  result: DiscoveryResult,
  kind: MCPDiscoveryKind,
  error: Error | undefined,
): void {
  if (error === undefined) discoveryFailures.delete(kind);
  else {
    resultFailures.set(result, { ...resultFailures.get(result), [kind]: error });
    discoveryFailures.register(kind, error);
  }
}

/** A partial registry may serve other primitives but cannot answer MCP inventory or reads. */
export function assertMCPDiscoveryAvailable(
  kind: MCPDiscoveryKind,
  result?: DiscoveryResult,
): void {
  const cause = result ? resultFailures.get(result)?.[kind] : discoveryFailures.get(kind);
  if (cause) throw INITIALIZATION_ERROR.create({ detail: `MCP ${kind} discovery failed`, cause });
}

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
  discoveryFailures.clear();
}
