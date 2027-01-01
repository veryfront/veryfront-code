/**
 * Define tools with schema-backed inputs for agents and MCP. `getTool` reads
 * the local registry. To manage the tool files of a hosted project, use the
 * tools operations of the Veryfront API.
 *
 * @module tool
 *
 * @example Basic tool
 * ```ts
 * import { tool } from "veryfront/tool";
 * import { defineSchema } from "veryfront/schemas";
 *
 * const convertLength = tool({
 *   id: "convert_length",
 *   description: "Convert meters to feet",
 *   inputSchema: defineSchema((v) =>
 *     v.object({
 *       meters: v.number().nonnegative().describe("Length in meters"),
 *     })
 *   )(),
 *   execute: ({ meters }) => {
 *     return { feet: meters * 3.28084 };
 *   },
 * });
 * ```
 *
 * @example Use with an agent
 * ```ts
 * import { agent } from "veryfront/agent";
 * import { tool } from "veryfront/tool";
 * import { defineSchema } from "veryfront/schemas";
 *
 * const convertLength = tool({
 *   id: "convert_length",
 *   description: "Convert meters to feet",
 *   inputSchema: defineSchema((v) =>
 *     v.object({
 *       meters: v.number().nonnegative().describe("Length in meters"),
 *     })
 *   )(),
 *   execute: ({ meters }) => {
 *     return { feet: meters * 3.28084 };
 *   },
 * });
 *
 * const assistant = agent({
 *   system: "You answer unit-conversion questions.",
 *   tools: { convert_length: convertLength },
 *   maxSteps: 5,
 * });
 * ```
 *
 * @example Load remote tools for an agent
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
 *   system: "Use the docs tools when a question needs project documentation.",
 *   tools: runtimeTools,
 *   maxSteps: 5,
 * });
 *
 * const result = await assistant.generate({
 *   input: "Find the deployment guide for this project.",
 * });
 * ```
 */
export {
  assertFourEyes,
  createCallbackApprovalGate,
  createContext7ToolSource,
  createInputRequestApprovalGate,
  createRemoteMCPToolSource,
  createRemoteMCPToolSourceFactoryWithTransport,
  createSleepTool,
  dynamicTool,
  executeTool,
  getAllTools,
  getTool,
  isErroredToolExecutionResult,
  list,
  loadRemoteToolsFromSource,
  PersonActionError,
  registerTool,
  requireToolApproval,
  role,
  sleepTool,
  tool,
  user,
} from "./index.ts";
export type {
  ActsForPeopleAudienceDeclaration,
  ActsForPeopleDeclaration,
  ActsForPeopleReadCapability,
  ActsForPeopleSensitiveCapability,
  ActsForPeopleWriteCapability,
  ActsForPersonCapability,
  ActsForPersonName,
  ApproverAccountRole,
  ApproverTarget,
  AudienceScopeReference,
  CallbackApprovalAnswer,
  CallbackApprovalGateOptions,
  CallbackApprovalTicket,
  Context7ToolSourceConfig,
  CreateSleepToolOptions,
  DelegatedRequest,
  DelegatedRequestHeaderName,
  DelegatedRequestMethod,
  DelegatedRequestResponse,
  DynamicToolConfig,
  FourEyesParties,
  InputRequestApprovalGateOptions,
  JsonSchema,
  NamedToolApprovalPolicy,
  PersonActionErrorCode,
  PersonActionMethod,
  PersonActionRequest,
  PersonActionResponse,
  PersonActions,
  RemoteMCPToolSourceConfig,
  RemoteMCPToolSourceTransportOptions,
  RemoteToolMaterializationOptions,
  RemoteToolSource,
  SleepToolInput,
  SleepToolOutput,
  SleepToolWait,
  Tool,
  ToolApproval,
  ToolApprovalContext,
  ToolApprovalDecision,
  ToolApprovalEscalation,
  ToolApprovalFunction,
  ToolApprovalGate,
  ToolApprovalPolicy,
  ToolApprovalRefusal,
  ToolApprovalRequest,
  ToolApprovalStatus,
  ToolConfig,
  ToolDefinition,
  ToolDiscoveryMetadata,
  ToolDisplay,
  ToolExecutionContext,
  ToolExecutionDataEvent,
  ToolSet,
} from "./index.ts";
