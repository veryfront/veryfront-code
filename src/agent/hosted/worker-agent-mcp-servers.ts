/**
 * The `mcpServers` setting of an agent whose code runs in a project worker.
 *
 * Only fixed values leave the worker. The server connects with the same
 * transport, limits and tool policy as for any other agent.
 *
 * @module agent/hosted/worker-agent-mcp-servers
 */

import { defineSchema } from "#veryfront/schemas/index.ts";
import { getRuntimeAgentMcpToolApprovalPolicySchema } from "#veryfront/agent/runtime/agent-definition.ts";
import { VERYFRONT_API_MCP_SOURCE_ID } from "#veryfront/agent/runtime/mcp-server-tool-sources.ts";
import { getWorkerToolNamesSchema } from "./worker-agent-work-protocol.ts";

/** Servers one agent in a project worker may name. */
export const MAX_WORKER_MCP_SERVERS = 32;
const MAX_MCP_HEADERS = 64;
const MAX_MCP_VALUE_LENGTH = 16_384;

const getToolPolicySchema = defineSchema((v) =>
  v.object({
    allow: getWorkerToolNamesSchema().optional(),
    deny: getWorkerToolNamesSchema().optional(),
    approval: v.union([
      v.literal("never"),
      v.literal("always"),
      v.object({ tools: getWorkerToolNamesSchema() }).strict(),
    ]).optional(),
    approvalPolicy: getRuntimeAgentMcpToolApprovalPolicySchema().optional(),
  }).strict()
);

const getHeadersSchema = defineSchema((v) => {
  const text = () => v.string().max(MAX_MCP_VALUE_LENGTH);
  return v.union([
    v.array(v.array(text()).min(2).max(2)).min(1).max(MAX_MCP_HEADERS),
    v.record(v.string().max(1024), text()).refine(
      (headers) => {
        const count = Object.keys(headers).length;
        return count > 0 && count <= MAX_MCP_HEADERS;
      },
      { message: "Invalid number of headers" },
    ),
  ]);
});

/** The servers an agent may name as plain data. Any other form is refused. */
export const getWorkerAgentMcpServersSchema = defineSchema((v) => {
  const id = () => v.string().min(1).max(256);
  const value = () => v.string().max(MAX_MCP_VALUE_LENGTH);
  const toolPolicy = getToolPolicySchema().optional();
  return v.array(v.union([
    v.object({
      id: id(),
      kind: v.literal("http").optional(),
      transport: v.object({ type: v.literal("http"), url: value() }).strict(),
      auth: v.union([
        v.object({ type: v.literal("bearer"), token: value().regex(/\S/) }).strict(),
        v.object({ type: v.literal("headers"), headers: getHeadersSchema() }).strict(),
      ]).optional(),
      toolPolicy,
    }).strict(),
    v.object({
      kind: v.literal("veryfront-api"),
      // The run provides this server under its own id only.
      id: v.literal(VERYFRONT_API_MCP_SOURCE_ID).optional(),
      toolPolicy,
    }).strict(),
    v.object({
      kind: v.literal("veryfront-studio"),
      required: v.boolean().optional(),
      id: id().optional(),
      toolPolicy,
    }).strict(),
  ])).max(MAX_WORKER_MCP_SERVERS);
});
