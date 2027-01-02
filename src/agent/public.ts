/**
 * AI agents with memory, tools, and multi-agent composition.
 *
 * @module agent
 *
 * @example Basic agent
 * ```ts
 * import { agent } from "veryfront/agent";
 *
 * const assistant = agent({
 *   system: "You are a helpful assistant.",
 * });
 * ```
 *
 * @example Agent with tools
 * ```ts
 * import { agent } from "veryfront/agent";
 * import { tool } from "veryfront/tool";
 * import { defineSchema } from "veryfront/schemas";
 *
 * const searchTool = tool({
 *   id: "search",
 *   description: "Search the knowledge base",
 *   inputSchema: defineSchema((v) =>
 *     v.object({
 *       query: v.string().describe("Knowledge base search query"),
 *     })
 *   )(),
 *   execute: async ({ query }) => ({ results: [] }),
 * });
 *
 * const assistant = agent({
 *   system: "You are a helpful assistant.",
 *   tools: { search: searchTool },
 *   maxSteps: 5,
 *   memory: { type: "conversation", maxMessages: 50 },
 * });
 * ```
 *
 * @example Agent with materialized runtime tools
 * ```ts
 * import { agent } from "veryfront/agent";
 * import { createRemoteMCPToolSource, loadRemoteToolsFromSource } from "veryfront/tool";
 *
 * const docsTools = createRemoteMCPToolSource({
 *   id: "docs-mcp",
 *   endpoint: "https://docs.example.com/mcp",
 *   headers: { Authorization: "Bearer <TOKEN>" },
 * });
 *
 * const runtimeTools = await loadRemoteToolsFromSource(docsTools, {
 *   context: { projectId: "proj_123" },
 *   toolNameAliases: { search_docs: "docs_search" },
 * });
 *
 * const assistant = agent({
 *   system: "Use the docs tools when the answer needs project documentation.",
 *   tools: runtimeTools,
 *   maxSteps: 5,
 * });
 * ```
 *
 * @example Agent with skills
 * ```ts
 * import { agent } from "veryfront/agent";
 *
 * const assistant = agent({
 *   system: "You are a support engineer. Use skills when relevant.",
 *   skills: ["incident-response", "repo-maintainer"], // omit for all visible skills
 *   tools: {
 *     Read: true,
 *     github__list_issues: true,
 *   },
 * });
 * ```
 *
 * @example Streaming API route
 * ```ts
 * // app/api/ag-ui/route.ts
 * import { agent, createAgUiHandler } from "veryfront/agent";
 *
 * const assistant = agent({
 *   system: "You are a helpful assistant.",
 * });
 *
 * export const POST = createAgUiHandler({ agent: assistant });
 * ```
 *
 * @example Multi-agent composition
 * ```ts
 * import { agent, registerAgent, getAgentsAsTools } from "veryfront/agent";
 *
 * const researcher = agent({ system: "Research topics thoroughly." });
 * const writer = agent({ system: "Write clear prose." });
 *
 * registerAgent("researcher", researcher);
 * registerAgent("writer", writer);
 *
 * const orchestrator = agent({
 *   system: "Coordinate research and writing.",
 *   tools: getAgentsAsTools(),
 *   maxSteps: 8,
 * });
 * ```
 */
export {
  agent,
  agentAsTool,
  BufferMemory,
  ConversationMemory,
  createAgUiHandler,
  createEphemeralAgent,
  createMemory,
  getAgent,
  getAgentsAsTools,
  getAllAgentIds,
  getAllAgents,
  InMemorySlotProvider,
  RedisSlotProvider,
  registerAgent,
  SummaryMemory,
  veryfrontApiMcpServer,
  veryfrontStudioMcpServer,
} from "./index.ts";
export type {
  Agent,
  AgentConfig,
  AgentContext,
  AgentGenerateInput,
  AgentMessage,
  AgentMiddleware,
  AgentOutputSchema,
  AgentResponse,
  AgentStatus,
  AgentStreamInput,
  AgentStreamResult,
  AgentSystem,
  AgUiHandlerConfigWithAgent,
  AgUiHandlerOptions,
  EdgeConfig,
  Memory,
  MemoryConfig,
  MemorySlot,
  MemorySlotProvider,
  MemorySlotsConfig,
  MemorySlotScope,
  MessagePart,
  ModelProvider,
  ModelString,
  RedisSlotClient,
  RedisSlotProviderConfig,
  ResolvedRuntimeState,
  RuntimeStateRequest,
  StreamToolCall,
  ToolCall,
} from "./index.ts";
