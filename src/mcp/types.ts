import type { Schema } from "#veryfront/extensions/schema/index.ts";
import type { Tool, ToolDiscoveryMetadata } from "#veryfront/tool/types.ts";
import type { Resource } from "#veryfront/resource/types.ts";
import type { Prompt } from "#veryfront/prompt/types.ts";
export type { ToolAnnotations } from "./annotations.ts";
import type { ToolAnnotations } from "./annotations.ts";

/**
 * Generic MCP tool definition
 */
// deno-lint-ignore no-explicit-any -- generic erasure: interface must accept any concrete Tool instantiation
export interface MCPTool<TInput = any, TOutput = any> {
  name: string;
  description: string;
  inputSchema: Schema<TInput>;
  execute: (input: TInput) => Promise<TOutput>;
  title?: string;
  annotations?: ToolAnnotations;
}

/**
 * Wire format for a single tool in a tools/list response.
 *
 * @beta
 */
export interface ToolListEntry {
  name: string;
  description: string;
  inputSchema: unknown;
  /** Optional declared JSON Schema for the tool's structured output. */
  outputSchema?: unknown;
  title?: string;
  annotations?: ToolAnnotations;
  /** Veryfront extension metadata; discovery hints never grant execution authority. */
  _meta?: { "veryfront/tool-discovery"?: ToolDiscoveryMetadata };
}

export interface MCPRegistry {
  tools: Map<string, Tool>;
  // deno-lint-ignore no-explicit-any -- heterogeneous resources validate params through schemas
  resources: Map<string, Resource<any, any>>;
  prompts: Map<string, Prompt>;
}

// Re-export schema-based types
export type { MCPServerConfig, MCPStats } from "./schemas/index.ts";
